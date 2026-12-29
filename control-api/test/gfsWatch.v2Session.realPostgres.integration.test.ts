import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { registryTestDatabase } from './helpers/gfsWatchRegistryEnv.js'
import type { RegistryHarness } from './helpers/gfsWatchRegistryHarness.js'
import { loadHelpers } from './helpers/gfsWatchRegistryLoad.js'
import './realPostgres.requirement.ts'

// Scenarios of a watch stream bound to a V2 session that need one exact order.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

describeRealPostgres('GFS watch of a V2 session', () => {
  let adminPool: Pool | undefined
  let h: RegistryHarness
  let authority: typeof import('../src/gfs/externalAuthority.js')
  let linking: boolean

  beforeAll(async () => {
    const helpers = await loadHelpers()
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${helpers.quoteIdent(registryTestDatabase)}`)
    h = await helpers.createRegistryHarness(adminUrl!)
    authority = await import('../src/gfs/externalAuthority.js')
    linking = h.modules.config.config.desktopGfsOperatorLinkingEnabled
    h.modules.config.config.desktopGfsOperatorLinkingEnabled = true
  }, 120_000)
  afterAll(async () => {
    try {
      if (h) h.modules.config.config.desktopGfsOperatorLinkingEnabled = linking
      await h?.teardown()
      await adminPool?.query(`DROP DATABASE IF EXISTS "${registryTestDatabase}" WITH (FORCE)`)
    } finally {
      await adminPool?.end()
    }
  })

  /** A hint no write caused: NOTIFY needs no privilege. */
  const hint = (userId: string, version: number) =>
    h.writer.query(`SELECT pg_notify('gfs_watch_session', $1)`, [`${userId}:active:${version}`])

  const outcomeOf = (o: { kind: string; status?: number; code?: string }) =>
    o.kind === 'reply' ? `${o.status} ${o.code}` : o.kind

  it('refuses an open whose token was superseded before its observation, without revoking', async () => {
    const b = await h.build({ wall0: Date.now() })
    const s = await h.v2.issue(await h.createUser())
    b.gates.observe.mode = 'hold'
    const o = b.open(s, [])
    await b.settle(() => b.gates.observe.held.length === 1)
    await h.v2.rotate(s, true)
    b.gates.observe.mode = 'pass'
    b.gates.observe.releaseAll()
    expect(outcomeOf(await o.outcome)).toBe('401 session_invalid')
    expect(outcomeOf(await b.open(s, []).outcome)).toBe('stream')
    await b.stop()
  })

  it('a logout before the observation refuses the open; after it, only a key makes it reopen', async () => {
    const file = await h.tree.add('file')
    const at = async (moment: 'before' | 'after', keys: boolean) => {
      let s!: Awaited<ReturnType<typeof h.v2.issue>>
      const b = await h.build({
        wall0: Date.now(),
        resolveAuthority: async a => {
          if (moment === 'after') await h.v2.end(s, 'logout')
          return authority.resolveExternalGfsAuthorityForSession(a)
        },
      })
      s = await h.v2.issue(await h.createUser())
      await h.barrier()
      await b.advance(300)
      await b.settle()
      b.gates.observe.mode = 'hold'
      const o = b.open(s, keys ? [h.key('file', file)] : [])
      await b.settle(() => b.gates.observe.held.length === 1)
      if (moment === 'before') await h.v2.end(s, 'logout')
      b.gates.observe.mode = 'pass'
      b.gates.observe.releaseAll()
      const outcome = outcomeOf(await o.outcome)
      await b.stop()
      return outcome
    }
    expect(await at('before', false)).toBe('401 session_invalid')
    expect(await at('after', true)).toBe('503 watch_reauthorize')
    expect(await at('after', false)).toBe('stream')
  })

  it.each([
    ['every session is closed', (userId: string) => h.lifecycle.revokeAll(userId)],
    ['the user is retired and keeps its row', (userId: string) => h.lifecycle.retire(userId, true)],
  ])('leaves no stream open when %s between the observation and ready', async (_, write) => {
    // Without keys nothing is signed after the observation, so only the hint can stop the open.
    const s = await h.v2.issue(await h.createUser())
    let phaseAtWrite: string | undefined
    const b = await h.build({
      wall0: Date.now(),
      resolveAuthority: async a => {
        const resolved = await authority.resolveExternalGfsAuthorityForSession(a)
        phaseAtWrite = [...b.registry.state.byConnId.values()][0]?.phase
        await write(s.userId)
        await h.barrier()
        return resolved
      },
    })
    const o = b.open(s, [])
    const outcome = outcomeOf(await o.outcome)
    expect([phaseAtWrite, b.gates.observe.calls]).toEqual(['opening', 1])
    await b.advance(300)
    await b.settle()
    expect(b.connOf(o.socket)?.phase).toBe('closed')
    expect(o.socket.framesOf('ready')).toEqual([])
    expect(outcome).toBe('503 watch_reauthorize')
    await b.stop()
  })

  it.each([
    ['confirmed before ready', true, 'stream'],
    ['still unconfirmed at ready', false, '503 watch_reauthorize'],
  ])('a false hint on a live session, %s, does not end it', async (_, confirmed, expected) => {
    const s = await h.v2.issue(await h.createUser())
    let first = true
    const b = await h.build({
      wall0: Date.now(),
      resolveAuthority: async a => {
        const resolved = await authority.resolveExternalGfsAuthorityForSession(a)
        if (!first) return resolved
        first = false
        await hint(s.userId, 999)
        await h.barrier()
        if (confirmed) {
          await b.advance(300)
          await b.settle(() => b.gates.session.done === 1 && b.registry.state.holdUsers.size === 0)
        }
        return resolved
      },
    })
    const o = b.open(s, [])
    expect(outcomeOf(await o.outcome)).toBe(expected)
    await b.advance(300)
    await b.settle()
    expect(b.gates.session.done).toBe(1)
    expect(b.connOf(o.socket)?.phase).toBe(confirmed ? 'ready' : 'closed')
    expect(outcomeOf(await b.open(s, []).outcome)).toBe('stream')
    await b.stop()
  })

  it.each([
    ['every session is closed', (userId: string) => h.lifecycle.revokeAll(userId)],
    ['a false hint', (userId: string) => hint(userId, 999)],
  ])('reopens the stream when the confirmation fails after: %s', async (_, write) => {
    const s = await h.v2.issue(await h.createUser())
    const b = await h.build({ wall0: Date.now() })
    const o = b.open(s, [])
    expect(outcomeOf(await o.outcome)).toBe('stream')
    b.gates.session.failWith = () => new Error('Connection terminated unexpectedly')
    b.gates.session.mode = 'fail'
    await write(s.userId)
    await h.barrier()
    await b.advance(300)
    await b.settle()
    expect(b.connOf(o.socket)?.phase).toBe('closed')
    expect(o.socket.framesOf('stream.closing').map(f => f.reason)).toEqual(['reauthorize'])
    await b.stop()
  })

  it('takes a command sent during a confirmation, without answering it on the stream', async () => {
    const file = await h.tree.add('file')
    const route = await h.mountPut()
    const s = await h.v2.issue(await h.createUser())
    const b = await h.build({ wall0: Date.now() })
    const o = b.open(s, [])
    expect(outcomeOf(await o.outcome)).toBe('stream')
    const conn = b.connOf(o.socket)!
    const put = (seq: number) =>
      route.put(s.token, randomUUID(), { connId: conn.connId, seq, keys: [h.key('file', file)] })
    await hint(s.userId, 1)
    await h.barrier()
    expect(b.registry.state.holdUsers.size).toBe(1)
    expect(await put(1)).toBe(202)
    await b.settle()
    await b.advance(300)
    await b.settle()
    expect([conn.phase, conn.lastSeq]).toEqual(['ready', 1])
    expect([...conn.keys.values()].map(k => k.state)).toEqual(['accepted'])
    expect(o.socket.framesOf('subscriptions')).toEqual([])
    expect(await put(2)).toBe(202)
    await b.settle()
    expect(o.socket.last('subscriptions')).toMatchObject({
      seq: 2,
      accepted: [h.key('file', file)],
    })
    await b.stop()
    await route.close()
  })

  it('drops a command that names the session without its version', async () => {
    const file = await h.tree.add('file')
    const s = await h.v2.issue(await h.createUser())
    const b = await h.build({ wall0: Date.now() })
    const o = b.open(s, [])
    expect(outcomeOf(await o.outcome)).toBe('stream')
    const { connId, binding } = b.connOf(o.socket)!
    const command = h.commandPayload({
      c: connId,
      s: 1,
      u: s.userId,
      sid: s.sid,
      sv: binding.sv!,
      r: randomUUID() as typeof s.userId,
      keys: new Set([h.key('file', file)]),
    })
    await h.notifyForgedCmd({ ...command, sv: undefined })
    await b.settle()
    expect(o.socket.framesOf('subscriptions')).toEqual([])
    await h.notifyForgedCmd(command)
    await b.settle()
    expect(o.socket.last('subscriptions')?.accepted).toHaveLength(1)
    await b.stop()
  })

  it('a command that overtakes a logout adds no key, except for a linked operator', async () => {
    const file = await h.tree.add('file')
    const route = await h.mountPut()
    const b = await h.build({ wall0: Date.now() })
    for (const operator of [false, true]) {
      const user = await h.createUser()
      if (operator) await h.authz.link(user.userId, await h.authz.createAdmin())
      const s = await h.v2.issue(user)
      await h.barrier()
      await b.advance(1_000)
      await b.settle()
      const o = b.open(s, [])
      expect(outcomeOf(await o.outcome)).toBe('stream')
      const status = await route.put(
        s.token,
        randomUUID(),
        { connId: b.connOf(o.socket)!.connId, seq: 1, keys: [h.key('file', file)] },
        () => h.v2.end(s, 'logout')
      )
      await b.settle()
      expect(status).toBe(202)
      if (operator) expect(o.socket.last('subscriptions')?.accepted).toHaveLength(1)
      else expect(o.socket.last('stream.closing')?.reason).toBe('reauthorize')
    }
    await b.stop()
    await route.close()
  })
})

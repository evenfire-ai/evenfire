/**
 * Session catalog publisher scenarios. The host side is real (manager, SQLite
 * store, dispatcher, outbox); the far side is the control-api model, whose
 * parsing and answers come from the shared contract. Each test names the
 * window/event it covers; assertions are on what control-api ends up holding
 * and on what stays in the outbox.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_TITLE_BYTES,
  buildBindingMismatchError,
  buildIngestResponse,
  buildInvalidBatchError,
  buildStaleEpochError,
  parseHostEpoch,
} from '@clerum/session-catalog-contract'
import { createSessionTitleRedactor } from '../../core/safety/sessionTitleRedaction'
import type { CatalogMetaSnapshot, CatalogOutboxBatch } from '../../db/worker/protocol'
import { logger } from '../../logger'
import {
  sessionCatalogDrainHoldSeconds,
  sessionCatalogPendingConnectDroppedTotal,
  sessionCatalogRegressionTotal,
} from '../metrics'
import { SessionCatalogPublisher, type SessionCatalogPublisherOptions } from '../publisher'
import {
  type CatalogHarness,
  HOST,
  USER_A,
  USER_B,
  catalogHarness,
  connectApprovalFor,
  openRpcSession,
  outboxCount,
  outboxRow,
} from './catalogTestHelpers'
import { ControlApiModel, bodyEpoch, bodyVersions, fakeCatalogFetch } from './controlApiModel'
import { gatewayCatchAll403 } from './gatewayCatchAll'

const SECRET = { name: 'TITLE_FIXTURE_SECRET', value: 'fake-secret-value-for-titles' }

interface Rig {
  h: CatalogHarness
  model: ControlApiModel
  net: ReturnType<typeof fakeCatalogFetch>
  publisher: SessionCatalogPublisher
  refresh: ReturnType<typeof vi.fn>
  clock: { now: number }
  cycle: () => Promise<void>
  meta: () => Promise<CatalogMetaSnapshot>
  seq: () => Promise<number>
  dbId: () => Promise<string>
}

const rigs: Rig[] = []

function rig(overrides: Partial<SessionCatalogPublisherOptions> = {}, h = catalogHarness()): Rig {
  const model = new ControlApiModel(HOST)
  const net = fakeCatalogFetch(model)
  const clock = { now: 1_000_000 }
  let token = 'access-fixture-1'
  const refresh = vi.fn(async () => {
    token = 'access-fixture-2'
  })
  const publisher = new SessionCatalogPublisher({
    hostRef: HOST,
    gatewayBaseUrl: 'https://gateway.example',
    runOp: op => h.handle.persistQueue.enqueueSync(op),
    getAccessToken: () => token,
    refreshOnUnauthorized: refresh,
    redactTitle: createSessionTitleRedactor(() => [SECRET]),
    fetchImpl: net.fetch,
    now: () => clock.now,
    ...overrides,
  })
  const meta = () =>
    h.handle.persistQueue.enqueueSync<CatalogMetaSnapshot>({ kind: 'catalog_meta_read' })
  const parsed = async () => {
    const result = parseHostEpoch((await meta()).hostEpoch)
    if (!result.ok) throw new Error('invalid epoch')
    return result
  }
  const r: Rig = {
    h,
    model,
    net,
    publisher,
    refresh,
    clock,
    cycle: () => publisher.flushNow({ timeoutMs: 60_000 }),
    meta,
    seq: async () => (await parsed()).epochSeqNumber,
    dbId: async () => (await parsed()).dbId,
  }
  rigs.push(r)
  return r
}

/** Cycles until the outbox has nothing sendable left (bounded). */
async function drain(r: Rig): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    const batch = await r.h.handle.persistQueue.enqueueSync<CatalogOutboxBatch>({
      kind: 'catalog_outbox_batch',
      limit: 100,
    })
    if (batch.rows.length === 0) return
    await r.cycle()
  }
  throw new Error('outbox did not drain')
}

async function droppedCount(reason: string): Promise<number> {
  const metric = await sessionCatalogPendingConnectDroppedTotal.get()
  return metric.values.find(v => v.labels.reason === reason)?.value ?? 0
}

function modelRow(r: Rig, userId: string, chatId: string) {
  return r.model.rows.get(`${userId}:${chatId}`)
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const r of rigs.splice(0)) {
    await r.publisher.stop()
    await r.h.shutdown()
  }
})

describe('SessionCatalogPublisher', () => {
  it('delivers the outbox in one POST and acks it; no POST when nothing is pending', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-1')
    await openRpcSession(r.h, USER_B, 'chat-2')
    await r.cycle()

    expect(r.net.bodies).toHaveLength(1)
    expect(bodyVersions(r.net.bodies[0]!)).toEqual([1, 2])
    expect(modelRow(r, USER_A, 'chat-1')?.event.state).toBe('idle')
    expect(outboxCount(r.h.db)).toBe(0)
    expect(r.publisher.getState()).toMatchObject({ pendingCount: 0, pendingSince: null })

    await r.cycle()
    expect(r.net.bodies).toHaveLength(1)
  })

  it('S-H1: a change landing while the POST is in flight survives the ack and goes out next', async () => {
    const r = rig()
    const { conv, key } = await openRpcSession(r.h, USER_A, 'chat-h1')
    let fired = false
    r.net.beforeRespond = async () => {
      if (fired) return
      fired = true
      r.h.manager.setTitle(conv, 'renamed mid-flight')
      await r.h.handle.persistQueue.drainSessionKey(key)
    }
    await r.cycle()
    expect(modelRow(r, USER_A, 'chat-h1')?.event.title).toBeNull()
    expect(outboxRow(r.h.db, conv.id)?.version).toBe(2)
    expect(r.publisher.getState().pendingCount).toBe(1)

    await r.cycle()
    expect(modelRow(r, USER_A, 'chat-h1')?.event.title).toBe('renamed mid-flight')
    expect(outboxCount(r.h.db)).toBe(0)
  })

  it('S-H3: a pod that dies before the ack resends; control-api ignores what it already has', async () => {
    const h = catalogHarness()
    const first = rig({}, h)
    const { conv } = await openRpcSession(h, USER_A, 'chat-h3')
    first.net.responders.push(body => {
      first.model.handle(body)
      return 'network'
    })
    await first.cycle()
    expect(outboxRow(h.db, conv.id)).toBeDefined()
    expect(modelRow(first, USER_A, 'chat-h3')).toBeDefined()

    // A new process on the same state.db, against the same control-api.
    await first.publisher.stop()
    const second = rig({ fetchImpl: fakeCatalogFetch(first.model).fetch }, h)
    await second.cycle()
    expect(outboxCount(h.db)).toBe(0)
    expect(first.model.rows.get(`${USER_A}:chat-h3`)?.version).toBe(1)
  })

  it('S-H4: a row an older validator rejects is quarantined alone; the rest is delivered and the gate releases', async () => {
    const r = rig()
    r.model.poison = event => event.chatId === 'chat-poison'
    await openRpcSession(r.h, USER_A, 'chat-ok-1')
    const poisoned = await openRpcSession(r.h, USER_A, 'chat-poison')
    await openRpcSession(r.h, USER_A, 'chat-ok-2')
    await r.cycle()

    expect(modelRow(r, USER_A, 'chat-ok-1')).toBeDefined()
    expect(modelRow(r, USER_A, 'chat-ok-2')).toBeDefined()
    expect(modelRow(r, USER_A, 'chat-poison')).toBeUndefined()
    expect(await r.meta()).toMatchObject({ pending: 0, quarantined: 1 })
    expect(outboxRow(r.h.db, poisoned.conv.id)).toBeDefined()
    expect(r.publisher.wantsHold(r.clock.now)).toBe(false)
  })

  it('S-H4b: bisection resolves the lower half in full before the upper one, one POST at a time', async () => {
    const r = rig()
    for (let i = 0; i < 6; i += 1) await openRpcSession(r.h, USER_A, `chat-b${i}`)
    r.model.poison = event => event.chatId === 'chat-b4'
    await r.cycle()

    const posts = r.net.bodies.map(bodyVersions)
    expect(posts[0]).toEqual([1, 2, 3, 4, 5, 6])
    expect(posts[1]).toEqual([1, 2, 3])
    expect(r.net.maxConcurrent).toBe(1)
    // Accepted POSTs never go back in version.
    let highest = 0
    for (const versions of posts.slice(1)) {
      if (versions.includes(5)) continue
      expect(Math.min(...versions)).toBeGreaterThan(highest)
      highest = Math.max(highest, ...versions)
    }
    expect([...r.model.rows.keys()].sort()).toEqual(
      ['chat-b0', 'chat-b1', 'chat-b2', 'chat-b3', 'chat-b5'].map(c => `${USER_A}:${c}`).sort()
    )
  })

  it('S-H3c: an envelope 400 backs off: no bisection, no quarantine, no ack', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-env-1')
    await openRpcSession(r.h, USER_A, 'chat-env-2')
    r.net.responders.push(() => ({
      status: 400,
      body: buildInvalidBatchError({ reason: 'events_empty' }),
    }))
    await r.cycle()

    expect(r.net.bodies).toHaveLength(1)
    expect(await r.meta()).toMatchObject({ pending: 2, quarantined: 0 })
  })

  it('a 413 bisects like a per-event rejection and still delivers every event', async () => {
    const r = rig()
    for (let i = 0; i < 4; i += 1) await openRpcSession(r.h, USER_A, `chat-413-${i}`)
    r.net.responders.push(() => ({
      status: 413,
      body: buildInvalidBatchError({ reason: 'body_too_large' }),
    }))
    await r.cycle()
    expect(r.net.bodies.map(bodyVersions)).toEqual([
      [1, 2, 3, 4],
      [1, 2],
      [3, 4],
    ])
    expect(r.model.rows.size).toBe(4)
    expect(await r.meta()).toMatchObject({ pending: 0, quarantined: 0 })
  })

  it('a 5xx backs off without bisecting: control-api is down, no event is at fault', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-5xx-1')
    await openRpcSession(r.h, USER_A, 'chat-5xx-2')
    r.net.responders.push(() => ({ status: 500, body: {} }))
    await r.cycle()
    expect(r.net.bodies).toHaveLength(1)
    expect(await r.meta()).toMatchObject({ pending: 2, quarantined: 0 })
  })

  it('a redactor that throws drops the title instead of sending it raw', async () => {
    const r = rig({
      redactTitle: () => {
        throw new Error('redactor broke')
      },
    })
    const { conv, key } = await openRpcSession(r.h, USER_A, 'chat-redactor')
    r.h.manager.setTitle(conv, 'raw title')
    await r.h.handle.persistQueue.drainSessionKey(key)
    await r.cycle()
    expect(modelRow(r, USER_A, 'chat-redactor')?.event.title).toBeNull()
    expect(r.net.bodies.join('')).not.toContain('raw title')
  })

  it('PR2-DEC-5: a binding 403 (token of another host) backs off; nothing is quarantined and a fixed token delivers all', async () => {
    const r = rig()
    r.model.tokenHostRef = 'other-host'
    for (let i = 0; i < 8; i += 1) await openRpcSession(r.h, USER_A, `chat-token-${i}`)
    const errors = vi.spyOn(logger, 'error')
    await r.cycle()

    expect(r.net.bodies).toHaveLength(1)
    expect(await r.meta()).toMatchObject({ pending: 8, quarantined: 0 })
    expect(JSON.stringify(errors.mock.calls)).toContain('catalog_host_binding_mismatch')

    r.model.tokenHostRef = HOST
    await r.cycle()
    expect(r.model.rows.size).toBe(8)
    expect(await r.meta()).toMatchObject({ pending: 0, quarantined: 0 })
  })

  it('H39: a 409 on the lower half stops the bisection; the upper half is never sent', async () => {
    const r = rig()
    for (let i = 0; i < 4; i += 1) await openRpcSession(r.h, USER_A, `chat-h39-${i}`)
    r.net.responders.push(
      () => ({ status: 400, body: buildInvalidBatchError({ eventIndex: 3, reason: 'skew' }) }),
      () => ({ status: 409, body: buildStaleEpochError(5) })
    )
    await r.cycle()
    expect(r.net.bodies.map(bodyVersions)).toEqual([
      [1, 2, 3, 4],
      [1, 2],
    ])
    expect(await r.meta()).toMatchObject({ pending: 4, quarantined: 0 })
    expect(await r.seq()).toBe(6)
  })

  it('sends only the fields the contract defines, whatever else the outbox row carries', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-extra')
    r.h.db
      .prepare(
        "UPDATE session_catalog_outbox SET payload = json_set(payload, '$.internalColumn', 'host-only')"
      )
      .run()
    await r.cycle()
    expect(r.net.bodies).toHaveLength(1)
    expect(r.net.bodies[0]).not.toContain('internalColumn')
    expect(r.net.bodies[0]).not.toContain('host-only')
    expect(modelRow(r, USER_A, 'chat-extra')).toBeDefined()
  })

  it('stop waits for the cycle in flight and a cycle that outlives it logs no failure', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-stop')
    let release: () => void = () => undefined
    r.net.beforeRespond = () => new Promise<void>(resolve => (release = resolve))
    const errors = vi.spyOn(logger, 'error')
    void r.cycle()
    await vi.waitFor(() => expect(r.net.bodies).toHaveLength(1))

    let stopped = false
    const stopping = r.publisher.stop({ timeoutMs: 60_000 }).then(() => (stopped = true))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(stopped).toBe(false)
    release()
    await stopping
    expect(outboxCount(r.h.db)).toBe(0)

    // A cycle still running when the store closes fails quietly.
    const late = rig()
    await openRpcSession(late.h, USER_A, 'chat-late')
    late.net.beforeRespond = () => new Promise<void>(resolve => (release = resolve))
    const cycle = late.cycle()
    await vi.waitFor(() => expect(late.net.bodies).toHaveLength(1))
    await late.publisher.stop({ timeoutMs: 1 })
    await late.h.shutdown()
    release()
    await cycle
    expect(JSON.stringify(errors.mock.calls)).not.toContain('catalog_cycle_failed')
  })

  describe('stop() while a flush reads the local count', () => {
    /** Holds the first catalog_meta_read until released (resolved or rejected). */
    function holdFirstMetaRead(h: CatalogHarness) {
      let release: (fail: boolean) => void = () => undefined
      let held = false
      const runOp: SessionCatalogPublisherOptions['runOp'] = async op => {
        if (op.kind === 'catalog_meta_read' && !held) {
          held = true
          const fail = await new Promise<boolean>(resolve => (release = resolve))
          if (fail) throw new Error('db worker closed')
        }
        return h.handle.persistQueue.enqueueSync(op)
      }
      return { runOp, release: (fail: boolean) => release(fail), isHeld: () => held }
    }

    it('sends nothing once the read returns', async () => {
      const h = catalogHarness()
      const gate = holdFirstMetaRead(h)
      const r = rig({ runOp: gate.runOp }, h)
      await openRpcSession(h, USER_A, 'chat-stop-read')
      const flushing = r.cycle()
      await vi.waitFor(() => expect(gate.isHeld()).toBe(true))
      await r.publisher.stop()
      gate.release(false)
      await flushing
      expect(r.net.bodies).toHaveLength(0)
      expect(await r.meta()).toMatchObject({ pending: 1 })
    })

    it('logs nothing when the read fails because the store closed', async () => {
      const h = catalogHarness()
      const gate = holdFirstMetaRead(h)
      const r = rig({ runOp: gate.runOp }, h)
      const warns = vi.spyOn(logger, 'warn')
      const flushing = r.cycle()
      await vi.waitFor(() => expect(gate.isHeld()).toBe(true))
      await r.publisher.stop()
      gate.release(true)
      await flushing
      expect(JSON.stringify(warns.mock.calls)).not.toContain('catalog_meta_read_failed')
      expect(r.net.bodies).toHaveLength(0)
    })
  })

  it('S-H3b: a status nobody listed backs off without ack', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-418')
    r.net.responders.push(() => ({ status: 418, body: {} }))
    await r.cycle()
    expect(r.net.bodies).toHaveLength(1)
    expect(await r.meta()).toMatchObject({ pending: 1, quarantined: 0 })
  })

  it('S-H3d: a sub-POST whose 200 reveals a regression stops the bisection; confirmed halves keep their ack', async () => {
    const r = rig()
    const sessions = []
    for (let i = 0; i < 4; i += 1) sessions.push(await openRpcSession(r.h, USER_A, `chat-d${i}`))
    r.model.poison = event => event.chatId === 'chat-d3'
    r.net.responders.push(
      () => undefined,
      () => undefined,
      () => ({
        status: 200,
        body: buildIngestResponse({ appliedThroughVersion: 4, lastAppliedVersion: 50 }),
      })
    )
    await r.cycle()

    expect(r.net.bodies.map(bodyVersions)).toEqual([
      [1, 2, 3, 4],
      [1, 2],
      [3, 4],
    ])
    expect(outboxRow(r.h.db, sessions[0]!.conv.id)).toBeUndefined()
    expect(outboxRow(r.h.db, sessions[1]!.conv.id)).toBeUndefined()
    expect(outboxRow(r.h.db, sessions[2]!.conv.id)).toBeDefined()
    expect(outboxRow(r.h.db, sessions[3]!.conv.id)).toBeDefined()
    expect(await r.seq()).toBe(2)
  })

  it('S-H13c: a stale epoch after a rotation in flight resends under the new epoch without jumping', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-rot')
    const dbId = await r.dbId()
    r.net.responders.push(() => {
      r.model.adopt(dbId, 2)
      return { status: 409, body: buildStaleEpochError(2) }
    })
    r.net.beforeRespond = async () => {
      r.net.beforeRespond = undefined
      await r.h.handle.persistQueue.enqueueSync({ kind: 'catalog_rebuild_begin' })
    }
    await r.cycle()
    expect(await r.seq()).toBe(2)
    expect(outboxCount(r.h.db)).toBe(1)

    await r.cycle()
    expect(bodyEpoch(r.net.bodies[1]!)).toBe(`${dbId}.2`)
    expect(await r.seq()).toBe(2)
    expect(modelRow(r, USER_A, 'chat-rot')?.epoch).toBe(`${dbId}.2`)
    expect(outboxCount(r.h.db)).toBe(0)
  })

  it('S-H13d: a stale epoch with the local epoch unchanged jumps above control-api and resends without ack', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-behind')
    // control-api already follows seq 5 of this database: a restore took it back to 1.
    r.model.adopt(await r.dbId(), 5)
    await r.cycle()
    expect(await r.seq()).toBe(6)
    expect(outboxCount(r.h.db)).toBe(1)

    await r.cycle()
    expect(r.model.seq).toBe(6)
    expect(r.model.needsRebuild).toBe(true)
    expect(modelRow(r, USER_A, 'chat-behind')).toBeDefined()
    expect(outboxCount(r.h.db)).toBe(0)
  })

  it('S-H13f: a 200 reporting more than this database ever assigned is not acked; the epoch jumps', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-reused')
    r.model.adopt(await r.dbId(), 1)
    r.model.lastApplied = 50
    r.model.maxKnown = 50
    await r.cycle()
    expect(outboxCount(r.h.db)).toBe(1)
    expect(await r.seq()).toBe(2)

    await r.cycle()
    expect(bodyEpoch(r.net.bodies[1]!)).toMatch(/\.2$/)
    expect(modelRow(r, USER_A, 'chat-reused')).toBeDefined()
    expect(outboxCount(r.h.db)).toBe(0)
  })

  it('S-H13i: after a crash that lost sent commits, live writes during the POST do not hide the regression', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-after-crash')
    // control-api applied up to v5 of this epoch before the node crash lost them.
    r.model.adopt(await r.dbId(), 1)
    r.model.lastApplied = 5
    r.model.maxKnown = 5
    const regressionsBefore =
      (await sessionCatalogRegressionTotal.get()).values.find(v => v.labels.signal === 'applied')
        ?.value ?? 0
    let live = 0
    r.net.beforeRespond = async () => {
      if (live > 0) return
      // Live traffic after the restart takes the lost versions again, past v5,
      // while the first batch (read at v1) is in flight.
      for (live = 1; live <= 6; live += 1) await openRpcSession(r.h, USER_B, `chat-live-${live}`)
    }
    await r.cycle()

    const meta = await r.meta()
    expect(meta.watermark).toBeGreaterThan(5)
    expect(await r.seq()).toBe(2)
    expect(
      (await sessionCatalogRegressionTotal.get()).values.find(v => v.labels.signal === 'applied')
        ?.value ?? 0
    ).toBe(regressionsBefore + 1)
    expect(
      outboxRow(r.h.db, (await openRpcSession(r.h, USER_A, 'chat-after-crash')).conv.id)
    ).toBeDefined()
  })

  it('S-H18: a 404 marks the endpoint absent and releases the gate; a later 2xx clears it', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-404')
    r.net.responders.push(() => ({ status: 404, body: {} }))
    await r.cycle()
    expect(r.publisher.getState()).toMatchObject({ endpointAbsent: true, pendingCount: 1 })
    expect(r.publisher.wantsHold(r.clock.now)).toBe(false)

    await r.cycle()
    expect(r.publisher.getState()).toMatchObject({ endpointAbsent: false, pendingCount: 0 })
  })

  it("S-H18b: the gateway's catch-all 403 (no catalog route yet) is an absent endpoint: no hold, one warning, no error", async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-old-gateway')
    const errors = vi.spyOn(logger, 'error')
    const warns = vi.spyOn(logger, 'warn')
    try {
      r.net.responders.push(gatewayCatchAll403, gatewayCatchAll403)
      await r.cycle()
      await r.cycle()
      expect(r.publisher.getState()).toMatchObject({ endpointAbsent: true, pendingCount: 1 })
      expect(r.publisher.wantsHold(r.clock.now)).toBe(false)
      expect(errors).not.toHaveBeenCalled()
      const absent = warns.mock.calls.filter(
        ([fields]) => (fields as { code?: string }).code === 'catalog_endpoint_absent'
      )
      expect(absent).toHaveLength(1)
    } finally {
      errors.mockRestore()
      warns.mockRestore()
    }

    // The route lands: the next answer clears the state and delivers.
    await r.cycle()
    expect(r.publisher.getState()).toMatchObject({ endpointAbsent: false, pendingCount: 0 })
  })

  it("a 403 with control-api's binding error still backs off, not absent", async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-binding')
    r.net.responders.push(() => ({ status: 403, body: buildBindingMismatchError(0) }))
    await r.cycle()
    // The batch was really sent and refused: an idle publisher has the same state.
    expect(r.net.bodies).toHaveLength(1)
    expect(bodyVersions(r.net.bodies[0])).toHaveLength(1)
    expect(r.publisher.getState()).toMatchObject({ endpointAbsent: false, pendingCount: 1 })
    expect(r.publisher.wantsHold(r.clock.now)).toBe(true)
  })

  it('refreshes the token once on a 401 and retries with the new one', async () => {
    const r = rig()
    await openRpcSession(r.h, USER_A, 'chat-401')
    r.net.responders.push(() => ({ status: 401, body: {} }))
    await r.cycle()
    expect(r.refresh).toHaveBeenCalledTimes(1)
    expect(r.net.authorizations).toEqual(['Bearer access-fixture-1', 'Bearer access-fixture-2'])
    expect(outboxCount(r.h.db)).toBe(0)
  })

  it('S-H21 (live): titles are redacted; one that outgrows the cap travels absent and the session is kept', async () => {
    const r = rig()
    const short = await openRpcSession(r.h, USER_A, 'chat-title-ok')
    r.h.manager.setTitle(short.conv, `plan ${SECRET.value}`)
    const long = await openRpcSession(r.h, USER_A, 'chat-title-long')
    // Under the cap at rest, over it once the secret becomes [REDACTED:<name>].
    const filler = 'x'.repeat(MAX_TITLE_BYTES - SECRET.value.length - 1)
    r.h.manager.setTitle(long.conv, `${filler} ${SECRET.value}`)
    await r.h.handle.persistQueue.drain()
    await r.cycle()

    expect(modelRow(r, USER_A, 'chat-title-ok')?.event.title).toBe(`plan [REDACTED:${SECRET.name}]`)
    const kept = modelRow(r, USER_A, 'chat-title-long')
    expect(kept).toBeDefined()
    expect(kept?.event.title).toBeNull()
    expect(r.net.bodies.join('')).not.toContain(SECRET.value)
    expect(await r.meta()).toMatchObject({ pending: 0, quarantined: 0 })
  })

  it('S-H23 (live): a pendingConnect the contract drops travels absent, the title is kept, nothing is quarantined', async () => {
    const r = rig()
    const { conv } = await openRpcSession(r.h, USER_A, 'chat-bad-connect')
    r.h.manager.setTitle(conv, `plan ${SECRET.value}`)
    await r.h.manager.startTurn(conv, 'do it', 'task-1')
    // Within the SQL length bounds, but a format character the contract rejects.
    await r.h.manager.suspendForApproval(conv, connectApprovalFor('git\u200bhub'))
    await r.h.handle.persistQueue.drain()
    const dropped = await droppedCount('invalid_pending_connect_server')
    await r.cycle()

    const held = modelRow(r, USER_A, 'chat-bad-connect')
    expect(held?.event).toMatchObject({
      title: `plan [REDACTED:${SECRET.name}]`,
      pendingApproval: true,
      pendingConnect: null,
      pendingConnectDropped: null,
    })
    expect(r.net.bodies.join('')).not.toContain('pendingConnect')
    expect(await droppedCount('invalid_pending_connect_server')).toBe(dropped + 1)
    expect(await r.meta()).toMatchObject({ pending: 0, quarantined: 0 })
  })

  it('H32: a row bound to another host never leaves and does not keep the gate on', async () => {
    const r = rig()
    const foreign = await openRpcSession(r.h, USER_A, 'chat-foreign', 'other-host')
    await r.cycle()

    expect(r.net.bodies).toHaveLength(0)
    expect(outboxRow(r.h.db, foreign.conv.id)).toBeDefined()
    expect(await r.meta()).toMatchObject({ pending: 0, quarantined: 1 })
    expect(r.publisher.wantsHold(r.clock.now)).toBe(false)
  })

  it('quarantines an unparseable payload logging only a fixed code and its identifiers', async () => {
    const r = rig()
    const { conv } = await openRpcSession(r.h, USER_A, 'chat-corrupt')
    r.h.db
      .prepare('UPDATE session_catalog_outbox SET payload = ? WHERE session_id = ?')
      .run('{"sessionKey":"leaked-fragment', conv.id)
    const errors = vi.spyOn(logger, 'error')
    await r.cycle()

    expect(r.net.bodies).toHaveLength(0)
    expect(await r.meta()).toMatchObject({ pending: 0, quarantined: 1 })
    const logged = JSON.stringify(errors.mock.calls)
    expect(logged).toContain('catalog_payload_unparseable')
    expect(logged).not.toContain('leaked-fragment')
    expect(errors.mock.calls[0]?.[0]).toEqual({
      hostRef: HOST,
      version: 1,
      kind: 'upsert',
      code: 'catalog_payload_unparseable',
    })
  })

  it('splits a batch by body bytes in ascending order and delivers every part', async () => {
    const r = rig({ maxBodyBytes: 1_200 })
    for (let i = 0; i < 5; i += 1) await openRpcSession(r.h, USER_A, `chat-size-${i}`)
    await drain(r)

    expect(r.net.bodies.length).toBeGreaterThan(1)
    for (const body of r.net.bodies) expect(Buffer.byteLength(body)).toBeLessThanOrEqual(1_200)
    expect(r.net.bodies.flatMap(bodyVersions)).toEqual([1, 2, 3, 4, 5])
    expect(r.model.rows.size).toBe(5)
  })

  it('S5: the gate holds from the first cycle that saw a backlog until the ceiling, never longer', async () => {
    const r = rig({ drainHoldMs: 120_000 })
    await openRpcSession(r.h, USER_A, 'chat-hold')
    r.net.responders.push(
      () => ({ status: 503, body: {} }),
      () => ({ status: 503, body: {} })
    )
    await r.cycle()
    const since = r.publisher.getState().pendingSince
    expect(since).toBe(r.clock.now)
    expect(r.publisher.wantsHold(r.clock.now)).toBe(true)

    r.clock.now += 60_000
    await r.cycle()
    expect(r.publisher.getState().pendingSince).toBe(since)
    expect(r.publisher.wantsHold(r.clock.now)).toBe(true)
    expect((await sessionCatalogDrainHoldSeconds.get()).values[0]?.value).toBe(60)
    expect(r.publisher.wantsHold(since! + 120_000)).toBe(false)
    expect((await sessionCatalogDrainHoldSeconds.get()).values[0]?.value).toBe(0)

    await r.cycle()
    expect(r.publisher.wantsHold(r.clock.now)).toBe(false)
    expect(r.publisher.getState().pendingSince).toBeNull()
  })
})

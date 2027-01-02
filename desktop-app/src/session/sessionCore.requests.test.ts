import { describe, expect, it } from 'vitest'
import {
  KIB,
  MIB,
  MIN,
  SessionScenario,
  flush,
  outcomeOf,
} from '../../testSupport/session/sessionScenario.js'
import { SessionUnavailableError } from './sessionCore.js'

const signedIn = SessionScenario.signedIn
const sendable = async () => 'sent' as const

describe('sending a request', () => {
  it('calls it with the token and the URL of that very step', async () => {
    const s = await signedIn()
    const seen: unknown[] = []
    const sent = s.core.send(async access => seen.push(access))
    expect(seen).toEqual([{ token: s.credential.token, restBaseUrl: 'http://rest-0.test' }])
    await sent
  })

  it('waits for the renewal on its way and leaves with the new token', async () => {
    const s = await signedIn()
    const old = s.credential
    await s.toDeadline()
    const sent = outcomeOf(s.desktop.send())
    await flush()
    expect(s.count('protected')).toBe(0)
    await s.world.settle()
    expect(sent.value).toBe('ok')
    expect(s.requests('protected')[0]!.jti).not.toBe(old.jti)
  })

  it('waits for the renewal that began while it was waiting for another one', async () => {
    const s = await signedIn()
    await s.toDeadline()
    // Resumes at the end of the first renewal, before the request, and starts the second one.
    const first = s.world.desktop.core
    const started = outcomeOf(first.onRefused(s.credential.token))
    const sent = outcomeOf(s.desktop.send({ bodyBytes: 300 * KIB, bytesPerSecond: 20_000 }))
    await s.world.run(MIN)
    expect(started.value).toBe('alive')
    expect(sent.value).toBe('ok')
    expect(s.requests('protected')[0]!.jti).toBe(s.credential.jti)
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('renews an expired token first, so no 401 comes back', async () => {
    const s = await signedIn()
    await s.world.sleep(70 * MIN)
    const sent = outcomeOf(s.desktop.send())
    await s.world.settle()
    expect(sent.value).toBe('ok')
    expect(s.requests('protected').map(l => l.status)).toEqual([200])
  })

  it('goes with the last token when, for a clock an hour ahead, every one looks expired', async () => {
    const s = await signedIn()
    s.world.skew(70 * MIN)
    const sent = outcomeOf(s.desktop.send())
    await s.world.advance(20_000)
    expect(sent.value).toBe('ok')
    expect(s.count('renew')).toBe(3)
  })

  it('without a session, sends nothing', async () => {
    const s = new SessionScenario()
    await expect(s.core.send(sendable)).rejects.toMatchObject({ reason: 'ended' })
    await expect(s.core.sendInCommit(sendable)).rejects.toMatchObject({ reason: 'ended' })
    await expect(s.core.ready()).rejects.toBeInstanceOf(SessionUnavailableError)
  })

  it('made without a session does not wait for the next one', async () => {
    const s = await signedIn()
    const release = await s.holdQueue()
    s.world.wake() // a renewal waits for the queue, behind the sign-out
    s.core.clear()
    const sent = outcomeOf(s.desktop.send())
    const ready = outcomeOf(s.core.ready())
    s.core.install(s.world.network.servers[0].issue('u2'), {
      envKey: 'env-0',
      restBaseUrl: 'http://rest-0.test',
    })
    release()
    await s.world.settle()
    expect(sent.value).toBe('ended')
    expect(ready.error).toMatchObject({ reason: 'ended' })
    expect(s.count('protected')).toBe(0)
  })

  it('sends nothing for another session or another user', async () => {
    const s = await signedIn()
    const { sid, userId } = s.credential
    const own = { sid, userId }
    expect(await s.core.send(sendable, own)).toBe('sent')
    expect(await s.core.sendInCommit(sendable, own)).toBe('sent')
    for (const other of [
      { ...own, sid: 'other' },
      { ...own, userId: 'other' },
    ]) {
      const error = { reason: 'other-session' }
      await expect(s.core.send(sendable, other)).rejects.toMatchObject(error)
      await expect(s.core.sendInCommit(sendable, other)).rejects.toMatchObject(error)
    }
  })

  for (const next of ['nobody', 'u1', 'u2'])
    it(`is not sent if the session is over by the time it could be, and ${next} signed in`, async () => {
      const s = await signedIn()
      await s.world.sleep(70 * MIN)
      const release = await s.holdQueue()
      if (next === 'nobody') s.world.logout()
      else s.world.login(next)
      await s.world.settle()
      const sent = outcomeOf(s.desktop.send())
      await flush()
      release()
      await s.world.run(5_000)
      expect(sent.value).toBe(next === 'nobody' ? 'ended' : 'other-session')
      expect(s.count('protected')).toBe(0)
    })

  it('never gives a flow the token of the next session, whenever that one starts', async () => {
    // With the clock 70 min ahead every token looks expired, so each request renews several times.
    for (let at = 0; at < 12; at += 1) {
      const s = new SessionScenario()
      s.world.skew(70 * MIN)
      s.world.login('u1')
      await s.world.settle()
      const { sid } = s.credential
      const sent = outcomeOf(s.desktop.send({ sid }))
      await s.world.scheduler.waitNext(at)
      s.world.login('u2')
      await s.world.run(10_000)
      expect(['ok', 'other-session']).toContain(sent.value)
      expect(s.requests('protected').every(l => l.sid === sid)).toBe(true)
    }
  })

  it('does not take the token to the server of another environment', async () => {
    const s = await signedIn()
    s.world.switchEnvironment()
    await s.scheduler.release('configuration') // the URL has changed; the session is still there
    expect(s.core.credential).not.toBeNull()
    const error = { reason: 'other-environment' }
    await expect(s.core.send(sendable)).rejects.toMatchObject(error)
    await expect(s.core.sendInCommit(sendable)).rejects.toMatchObject(error)
    const verdict = outcomeOf(s.core.checkSession())
    await flush()
    expect(verdict.value).toBe('inconclusive')
    expect(s.count('me')).toBe(0)
    await s.world.settle()
    expect(s.core.credential).toBeNull()
  })

  it('names why nothing was sent without a word that the window reads as a lost session', () => {
    for (const reason of ['ended', 'other-session', 'other-environment', 'suspended'] as const)
      expect(new SessionUnavailableError(reason).message).not.toMatch(
        /401|403|unauth|not authenticated|forbidden/i
      )
  })
})

describe('whether a flow has to wait for its token', () => {
  it('is a no only while the token can be sent as it is', async () => {
    const s = await signedIn()
    expect(s.core.isReady).toBe(true)
    await s.toDeadline()
    expect(s.core.isReady).toBe(false)
    await s.world.settle()
    expect(s.core.isReady).toBe(true)
    await s.world.sleep(70 * MIN)
    expect(s.core.isReady).toBe(false)
    s.core.clear()
    expect(s.core.isReady).toBe(false)
  })

  it('is a yes while a session that stopped being renewed looks fresh again', async () => {
    const s = await signedIn()
    s.world.fault({ databaseDown: true })
    await s.world.advanceTo(s.credential.expiresAtMs, 10_000)
    s.world.clock.clientSkewMs = -30 * MIN
    expect(s.core.isReady).toBe(false)
  })
})

describe('a request with a large body', () => {
  it('is counted in the step that sends it: a renewal asked for right then finds it', async () => {
    const s = await signedIn()
    void s.core.send(
      ({ token }) => {
        void s.core.onRefused(token) // the refusal of another request lands here
        return s.world.network.request(s.desktop.process, {
          route: 'protected',
          token,
          restBaseUrl: 'http://rest-0.test',
          bodyBytes: 2 * MIB,
          bytesPerSecond: 60_000,
        })
      },
      { bodyBytes: 2 * MIB }
    )
    await s.world.run(MIN)
    expect(s.count('renew')).toBe(0)
    expect(s.reuses).toEqual([])
  })

  it('sent with the queue held is counted until it ends, although the queue is free', async () => {
    const s = await signedIn()
    await s.toDeadline(-1_000)
    const saved = outcomeOf(s.desktop.editorSave(2.8 * MIB, 60_000))
    await flush()
    expect(s.desktop.queueDepth).toBe(0)
    await s.world.run(40_000)
    expect(s.count('renew')).toBe(0)
    await s.world.run(20_000)
    expect(saved.value).toBe('ok')
    expect(s.count('renew')).toBe(1)
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('counts nothing when it throws or is never sent', async () => {
    const s = await signedIn()
    const bodyBytes = 2 * MIB
    const broken = () => {
      throw new Error('cannot build the request')
    }
    await expect(s.core.send(broken, { bodyBytes })).rejects.toThrow('cannot build')
    await expect(s.core.sendInCommit(broken, { bodyBytes })).rejects.toThrow('cannot build')
    await expect(s.core.send(sendable, { bodyBytes, sid: 'other' })).rejects.toThrow()
    await s.toDeadline(3_000)
    expect(s.count('renew')).toBe(1)
  })
})

describe('ending the wait of one request', () => {
  for (const when of ['before', 'during'] as const)
    it(`by an abort ${when} the wait: it is not sent, and the renewal goes on for the rest`, async () => {
      const s = await signedIn()
      await s.world.sleep(70 * MIN)
      const abort = new AbortController()
      if (when === 'before') abort.abort()
      const cut = outcomeOf(s.core.send(sendable, { signal: abort.signal }))
      const other = outcomeOf(s.desktop.send())
      await flush()
      abort.abort()
      await flush()
      expect(cut.error).toBe(abort.signal.reason)
      expect(other).toEqual({})
      await s.world.settle()
      expect(other.value).toBe('ok')
      expect(s.count('renew')).toBe(1)
    })

  it('by an abort that lands with the end of the renewal: it is not sent either', async () => {
    const s = await signedIn()
    await s.toDeadline()
    const abort = new AbortController()
    let sent = false
    // It waited first, so it hears of the end of the renewal first.
    void s.core.ready().then(() => abort.abort())
    const cut = outcomeOf(
      s.core.send(
        async () => {
          sent = true
        },
        { signal: abort.signal }
      )
    )
    await s.world.settle()
    expect(sent).toBe(false)
    expect(cut.error).toBe(abort.signal.reason)
  })

  it('lets a section that holds the queue wait for an upload that waits for a token', async () => {
    const s = await signedIn()
    const release = await s.holdQueue()
    await s.world.sleep(70 * MIN)
    s.desktop.startUpload('part', 1, 560_000, 0) // waits for a renewal, which waits for the queue
    await s.world.settle()
    s.world.logout()
    release()
    await s.world.run(MIN)
    expect(s.core.credential).toBeNull()
    expect(s.desktop.queueDepth).toBe(0)
    expect(s.requests('protected')).toEqual([])
    expect(s.oracle.atRest()).toEqual([])
  })

  it('lets the end of a session wait for an upload that waits for that very verdict', async () => {
    const s = await signedIn()
    const { sid } = s.credential
    s.world.endSessionElsewhere()
    s.desktop.startUpload('part', 1, 560_000, 0)
    await s.world.run(MIN)
    expect(s.core.credential).toBeNull()
    expect(s.timesEnded(sid)).toBe(1)
    expect(s.desktop.queueDepth).toBe(0)
  })
})

describe('sending with the commit queue held', () => {
  it('sends the token as it is, waits for nothing, and leaves the check of its 401 behind', async () => {
    const s = await signedIn()
    const { sid, jti } = s.credential
    const release = await s.holdQueue()
    const sent = outcomeOf(s.desktop.sendHoldingQueue())
    await s.world.sleep(70 * MIN) // the token expires while the flow waits for its turn
    release()
    await s.world.settle()
    expect(sent.value).toBe('refused')
    expect(s.requests('protected').map(l => l.jti)).toEqual([jti])
    expect(s.desktop.queueDepth).toBe(0)
    expect(s.count('renew')).toBe(1)
    expect(s.credential.sid).toBe(sid)
    expect(s.oracle.atTheEnd()).toEqual([])
  })

  it('learns from its 401 that the session is over', async () => {
    const s = await signedIn()
    const { sid } = s.credential
    s.world.endSessionElsewhere()
    const sent = outcomeOf(s.desktop.sendHoldingQueue())
    await s.world.settle()
    expect(sent.value).toBe('refused')
    expect(s.core.credential).toBeNull()
    expect(s.timesEnded(sid)).toBe(1)
  })

  it('waits for the token before it takes the queue', async () => {
    const s = await signedIn()
    await s.world.sleep(70 * MIN)
    const sent = outcomeOf(s.desktop.sendHoldingQueue())
    await s.world.settle()
    expect(sent.value).toBe('ok')
  })

  for (const next of ['nobody', 'u2'])
    it(`sends nothing if by then ${next} is signed in`, async () => {
      const s = await signedIn()
      const release = await s.holdQueue()
      if (next === 'nobody') s.world.logout()
      else s.world.login(next)
      await s.world.settle()
      const sent = outcomeOf(s.desktop.sendHoldingQueue())
      await flush()
      release()
      await s.world.settle()
      expect(sent.value).toBe(next === 'nobody' ? 'ended' : 'other-session')
      expect(s.count('protected')).toBe(0)
    })

  it('sends nothing while the session is suspended', async () => {
    const s = await signedIn()
    s.world.fault({ databaseDown: true })
    await s.world.advanceTo(s.credential.expiresAtMs, 10_000)
    await s.world.settle()
    expect(s.core.isReady).toBe(false)
    await expect(s.core.sendInCommit(sendable)).rejects.toMatchObject({ reason: 'suspended' })
  })
})

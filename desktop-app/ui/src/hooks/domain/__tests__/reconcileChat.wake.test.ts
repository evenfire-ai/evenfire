// @vitest-environment jsdom
/**
 * Wake-aware reconcile (C4) over the REAL host wake store and the REAL error
 * classifiers, with errors built by the real main-process producers. Only the
 * IPC calls (`loadSessionMessages`, `wakeHost`, `getHostStatus`) are stubbed;
 * the wake answers are typed by main's `WakeHostResult` union.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import {
  isAuthorizationError,
  isConfirmedHostAccessRevoked,
  isHostAvailabilityError,
  isHttp404,
  isNetworkError,
} from '@lib/format'
import { createHostWakeStore } from '@lib/hostWakeStore'
import { SessionUnconfirmedError } from '../../../../../src/sessionUnconfirmed'
import type { SessionMessagesResult, WakeHostResult } from '../../../../../src/types'
import {
  type ReconcileChatDeps,
  createReconcileChat,
  createReconcileWakeDeps,
} from '../reconcileChat'
import { createSessionFsmStore } from '../sessionFsm'
import {
  ipcGenericForbidden,
  ipcHostAccessRevoked,
  ipcHostWaking,
  ipcHttpError,
} from './__fixtures__/ipcErrors'

const AGENT = 'agent-x'
const CHAT = 'chat-1'
const KEY = makeTaskKey(AGENT, CHAT)

const idle = (): SessionMessagesResult => ({ agent: AGENT, chatId: CHAT, state: 'idle', turns: [] })

const wakeAnswer = (result: WakeHostResult) => async () => result

async function statusBadGateway(): Promise<Error> {
  return ipcHttpError('rpc:getHostStatus', 500, 'Internal Server Error', {
    error: 'Internal Server Error',
  })
}

function setup(options: {
  load: ReconcileChatDeps['loadSessionMessages']
  wakeHost?: () => Promise<WakeHostResult>
  getHostStatus?: () => Promise<unknown>
  blocked?: () => boolean
  settleIdle?: ReconcileChatDeps['settleIdle']
}) {
  let clock = 10_000
  const wakeHost = vi.fn(options.wakeHost ?? wakeAnswer({ status: 'wake-requested', ageMs: 0 }))
  const getHostStatus = vi.fn(
    options.getHostStatus ??
      (async () => {
        throw await statusBadGateway()
      })
  )
  const store = createHostWakeStore({
    wakeHost,
    getHostStatus,
    isHostAccessBlocked: options.blocked ?? (() => false),
    now: () => clock,
  })
  const spentOpenings = new Set<symbol>()
  const fsm = createSessionFsmStore()
  const load = vi.fn(options.load)
  const deps: ReconcileChatDeps = {
    fsm,
    loadSessionMessages: load,
    attachLiveTask: vi.fn(async () => 'reconcile_rejoined' as const),
    settleIdle: vi.fn(options.settleIdle ?? (async () => 'noop' as const)),
    revokeAccess: vi.fn(),
    holdAccess: vi.fn(),
    isNetworkError,
    isHostAvailabilityError,
    isHttp404,
    isAuthorizationError,
    isConfirmedHostAccessRevoked,
    telemetry: vi.fn(),
    networkRetryBackoffMs: [0, 0, 0],
    wake: createReconcileWakeDeps({ store: () => store, getHostStatus, spentOpenings }),
  }
  const reconcile = createReconcileChat(deps)
  return {
    store,
    fsm,
    load,
    wakeHost,
    getHostStatus,
    deps,
    reconcile,
    spentOpenings,
    advance: (ms: number) => {
      clock += ms
    },
  }
}

const opening = () => Symbol('opening')

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('reconcileChat — wake-aware branches (C4)', () => {
  const unconfirmed = () =>
    new Error(
      `Error invoking remote method 'rpc:loadSessionMessages': ${new SessionUnconfirmedError()}`
    )

  it('a read refused for the session is read again at once, and wakes nobody', async () => {
    let refuse = true
    const t = setup({
      load: async () => {
        if (!refuse) return { agent: AGENT, chatId: 'chat-1', state: 'idle', turns: [] } as never
        refuse = false
        throw unconfirmed()
      },
    })
    const result = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    expect(result.settled).toBe(true)
    expect(t.wakeHost).not.toHaveBeenCalled()
    expect(t.reconcile.takeAwaitingSession()).toEqual([])
    t.store.dispose()
  })

  it.each([true, false])(
    'a chat that no confirmed session can read goes offline, wakes nobody and is handed over once (wake-aware: %s)',
    async wakeAware => {
      const t = setup({
        load: async () => {
          throw unconfirmed()
        },
      })
      const token = opening()
      const result = await t.reconcile.detailed(KEY, {
        reason: 'switch_to_chat',
        ...(wakeAware ? { wakeAware, opening: token } : {}),
      })
      expect(result.outcome).toBe('offline')
      expect(t.fsm.getState(KEY)?.phase).toBe('offline')
      expect(t.wakeHost).not.toHaveBeenCalled()
      expect(t.getHostStatus).not.toHaveBeenCalled()
      expect(t.spentOpenings.has(token)).toBe(false)
      expect(t.reconcile.takeAwaitingSession()).toEqual([KEY])
      expect(t.reconcile.takeAwaitingSession()).toEqual([])
      t.store.dispose()
    }
  )

  it('a waking host + host_waking is not retried in-run and yields waking with WENT_OFFLINE', async () => {
    const t = setup({
      load: async () => {
        throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
      },
    })
    await t.store.requestWake(AGENT, { reason: 'intent' })
    expect(t.store.hostWakePhase(AGENT)).toBe('waking')
    const token = opening()
    const result = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: token,
    })
    expect(result.outcome).toBe('waking')
    expect(t.load).toHaveBeenCalledTimes(1)
    expect(t.fsm.getState(KEY)?.phase).toBe('offline')
    // The waking branch does not spend the opening's availability wake.
    expect(t.spentOpenings.has(token)).toBe(false)
    t.store.dispose()
  })

  it('L6: a non-wake-aware run retries host_waking and settles without WENT_OFFLINE', async () => {
    let calls = 0
    const t = setup({
      load: async () => {
        calls += 1
        if (calls < 3) throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
        return idle()
      },
    })
    const result = await t.reconcile.detailed(KEY, { reason: 'stream_lost' })
    expect(t.load).toHaveBeenCalledTimes(3)
    expect(result.settled).toBe(true)
    expect(t.fsm.getState(KEY)?.phase).not.toBe('offline')
    expect(t.wakeHost).not.toHaveBeenCalled()
    t.store.dispose()
  })

  it('an idle host asks one fresh availability wake; a 202 re-reads as waking', async () => {
    const t = setup({
      load: async () => {
        throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
      },
    })
    const token = opening()
    const result = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: token,
    })
    expect(t.wakeHost).toHaveBeenCalledTimes(1)
    expect(t.wakeHost).toHaveBeenCalledWith(AGENT, { fresh: true })
    expect(result.outcome).toBe('waking')
    expect(t.store.hostWakePhase(AGENT)).toBe('waking')
    expect(t.fsm.getState(KEY)?.phase).toBe('offline')
    t.store.dispose()
  })

  it('the availability wake is spent once per opening; the next run of it goes offline', async () => {
    const t = setup({
      load: async () => {
        throw await ipcHttpError('rpc:loadSessionMessages', 504, 'Gateway Timeout', {
          error: 'upstream timeout',
        })
      },
      // The CR is active but the forward keeps failing for this chat.
      wakeHost: wakeAnswer({ status: 'active', ageMs: 0 }),
      getHostStatus: async () => ({ ok: true }),
    })
    const token = opening()
    const first = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: token,
    })
    expect(first.outcome).toBe('waking')
    // The host proves alive (deadline probe, another chat): phase back to idle.
    t.store.noteHostAlive(AGENT, t.store.scopeGeneration())
    const second = await t.reconcile.detailed(KEY, {
      reason: 'wake_retry',
      wakeAware: true,
      opening: token,
    })
    expect(second.outcome).toBe('offline')
    expect(t.wakeHost).toHaveBeenCalledTimes(1)
    expect(t.fsm.getState(KEY)?.phase).toBe('offline')
    // A new opening has its own wake.
    await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    expect(t.wakeHost).toHaveBeenCalledTimes(2)
    t.store.dispose()
  })

  it('an unavailable availability wake is failed at once, with WENT_OFFLINE', async () => {
    const t = setup({
      load: async () => {
        throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
      },
      wakeHost: wakeAnswer({ status: 'unavailable', ageMs: 0, reason: 'http-error' }),
    })
    const result = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    expect(result.outcome).toBe('failed')
    expect(t.store.hostWakePhase(AGENT)).toBe('failed')
    expect(t.fsm.getState(KEY)?.phase).toBe('offline')
    t.store.dispose()
  })

  it('not-stateless leaves the host idle and the chat offline', async () => {
    const t = setup({
      load: async () => {
        throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
      },
      wakeHost: wakeAnswer({ status: 'not-stateless', ageMs: 0 }),
    })
    const result = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    expect(result.outcome).toBe('offline')
    expect(t.store.hostWakePhase(AGENT)).toBe('idle')
    expect(t.fsm.getState(KEY)?.phase).toBe('offline')
    t.store.dispose()
  })

  it('a wake discarded by a proof of life during its flight buys one more read, which settles', async () => {
    let releaseWake!: () => void
    let calls = 0
    const t = setup({
      load: async () => {
        calls += 1
        if (calls === 1) throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
        return idle()
      },
      wakeHost: () =>
        new Promise<WakeHostResult>(resolve => {
          releaseWake = () => resolve({ status: 'wake-requested', ageMs: 50 })
        }),
    })
    const token = opening()
    const pending = t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: token,
    })
    await vi.waitFor(() => expect(t.wakeHost).toHaveBeenCalledTimes(1))
    // Another chat of the host answered while the wake was in flight.
    t.advance(100)
    t.store.noteHostAlive(AGENT, t.store.scopeGeneration())
    releaseWake()
    const result = await pending
    expect(t.load).toHaveBeenCalledTimes(2)
    expect(result.settled).toBe(true)
    expect(t.store.hostWakePhase(AGENT)).toBe('idle')
    expect(t.fsm.getState(KEY)?.phase).not.toBe('offline')
    t.store.dispose()
  })

  it('the read bought by a proof of life also waits for a session that is not confirmed', async () => {
    let releaseWake!: () => void
    let calls = 0
    const t = setup({
      load: async () => {
        calls += 1
        throw calls === 1 ? ipcHostWaking('rpc:loadSessionMessages', AGENT) : unconfirmed()
      },
      wakeHost: () =>
        new Promise<WakeHostResult>(resolve => {
          releaseWake = () => resolve({ status: 'wake-requested', ageMs: 50 })
        }),
    })
    const pending = t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    await vi.waitFor(() => expect(t.wakeHost).toHaveBeenCalledTimes(1))
    t.advance(100)
    t.store.noteHostAlive(AGENT, t.store.scopeGeneration())
    releaseWake()
    expect((await pending).outcome).toBe('offline')
    expect(t.reconcile.takeAwaitingSession()).toEqual([KEY])
    t.store.dispose()
  })

  it.each([
    ['revoked', 'revokeAccess', () => ipcHostAccessRevoked('rpc:getTaskResult')],
    ['authority_unverified', 'holdAccess', () => ipcGenericForbidden('rpc:getTaskResult')],
  ] as const)(
    'an authorization rejection while settling the read after a discarded wake ends %s',
    async (expected, accessDep, rejection) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const denial = await rejection()
      let releaseWake!: () => void
      let calls = 0
      const t = setup({
        load: async () => {
          calls += 1
          if (calls === 1) throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
          return idle()
        },
        wakeHost: () =>
          new Promise<WakeHostResult>(resolve => {
            releaseWake = () => resolve({ status: 'wake-requested', ageMs: 50 })
          }),
        // The idle settle's durable task-result fallback is what the Host denies.
        settleIdle: async () => {
          throw denial
        },
      })
      const pending = t.reconcile.detailed(KEY, {
        reason: 'switch_to_chat',
        wakeAware: true,
        opening: opening(),
        taskIdHint: 'task-1',
      })
      await vi.waitFor(() => expect(t.wakeHost).toHaveBeenCalledTimes(1))
      t.advance(100)
      t.store.noteHostAlive(AGENT, t.store.scopeGeneration())
      releaseWake()
      const result = await pending
      expect(t.load).toHaveBeenCalledTimes(2)
      expect(result.outcome).toBe(expected)
      expect(t.deps[accessDep]).toHaveBeenCalledWith(KEY)
      // The entry is torn down like on the first read's rejection, not left
      // showing a transcript the Host just refused.
      expect(t.fsm.getState(KEY)).toBeUndefined()
      t.store.dispose()
    }
  )

  it('a host_access_revoked answer of the wake revokes the host', async () => {
    const revoked = await ipcHostAccessRevoked('rpc:wakeHost')
    const t = setup({
      load: async () => {
        throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
      },
      wakeHost: async () => {
        throw revoked
      },
    })
    const result = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    expect(result.outcome).toBe('revoked')
    expect(t.deps.revokeAccess).toHaveBeenCalledWith(KEY)
    t.store.dispose()
  })

  it('a 404 while waking probes; a 200 proves the host alive and the chat goes offline', async () => {
    const t = setup({
      load: async () => {
        throw await ipcHttpError('rpc:loadSessionMessages', 404, 'Not Found', {
          error: 'session not found',
        })
      },
      getHostStatus: async () => ({ ok: true }),
    })
    await t.store.requestWake(AGENT, { reason: 'intent' })
    const result = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    expect(t.getHostStatus).toHaveBeenCalledTimes(1)
    expect(result.outcome).toBe('offline')
    expect(t.store.hostWakePhase(AGENT)).toBe('idle')
    expect(t.fsm.getState(KEY)?.phase).toBe('offline')
    t.store.dispose()
  })

  it('a 404 while waking with a failed probe stays waking', async () => {
    const t = setup({
      load: async () => {
        throw await ipcHttpError('rpc:loadSessionMessages', 404, 'Not Found', {
          error: 'session not found',
        })
      },
    })
    await t.store.requestWake(AGENT, { reason: 'intent' })
    const result = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    expect(result.outcome).toBe('waking')
    expect(t.store.hostWakePhase(AGENT)).toBe('waking')
    t.store.dispose()
  })

  it('a 404 on an idle host goes offline without waking it', async () => {
    const t = setup({
      load: async () => {
        throw await ipcHttpError('rpc:loadSessionMessages', 404, 'Not Found', {
          error: 'session not found',
        })
      },
    })
    const result = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    expect(result.outcome).toBe('offline')
    expect(t.wakeHost).not.toHaveBeenCalled()
    t.store.dispose()
  })

  it('a failed phase yields failed with WENT_OFFLINE and no new wake', async () => {
    const t = setup({
      load: async () => {
        throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
      },
      wakeHost: wakeAnswer({ status: 'unavailable', ageMs: 0, reason: 'timeout' }),
    })
    await t.store.requestWake(AGENT, { reason: 'availability' })
    expect(t.store.hostWakePhase(AGENT)).toBe('failed')
    const result = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    expect(result.outcome).toBe('failed')
    expect(t.wakeHost).toHaveBeenCalledTimes(1)
    expect(t.fsm.getState(KEY)?.phase).toBe('offline')
    t.store.dispose()
  })

  it('a 500 of a wake-aware read is error with WENT_OFFLINE; a background one keeps the base', async () => {
    const serverError = await ipcHttpError(
      'rpc:loadSessionMessages',
      500,
      'Internal Server Error',
      {
        error: 'boom',
      }
    )
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const t = setup({
      load: async () => {
        throw serverError
      },
    })
    const aware = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    expect(aware.outcome).toBe('error')
    expect(t.fsm.getState(KEY)?.phase).toBe('offline')

    const other = setup({
      load: async () => {
        throw serverError
      },
    })
    const background = await other.reconcile.detailed(KEY, { reason: 'stream_lost' })
    expect(background.outcome).toBe('error')
    expect(other.fsm.getState(KEY)?.phase).not.toBe('offline')
    t.store.dispose()
    other.store.dispose()
  })

  it('a local failure persisting the answer is error without WENT_OFFLINE', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const t = setup({
      load: async () => idle(),
      settleIdle: async () => {
        throw new Error('disk full')
      },
    })
    const result = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    expect(result.outcome).toBe('error')
    expect(result.settled).toBe(false)
    expect(t.fsm.getState(KEY)?.phase).not.toBe('offline')
    t.store.dispose()
  })

  it('a host held during the read ends the opening without a wake request or offline (relevance as the controller passes it)', async () => {
    let held = false
    const t = setup({
      load: async () => {
        held = true
        throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
      },
      blocked: () => held,
    })
    const result = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
      // useAgentChatController's isOpeningActive starts with !isHostAccessBlocked.
      isRelevant: () => !held,
    })
    expect(result.outcome).toBe('noop')
    expect(t.wakeHost).not.toHaveBeenCalled()
    expect(t.fsm.getState(KEY)?.phase).not.toBe('offline')
    t.store.dispose()
  })

  it('defensive: a caller whose relevance ignores the hold gets a noop, still without a wake request', async () => {
    let held = false
    const t = setup({
      load: async () => {
        held = true
        throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
      },
      blocked: () => held,
    })
    const result = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    expect(result.outcome).toBe('noop')
    expect(t.wakeHost).not.toHaveBeenCalled()
    t.store.dispose()
  })

  it('a scope change during the availability wake drops the run without WENT_OFFLINE', async () => {
    let releaseWake!: () => void
    const t = setup({
      load: async () => {
        throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
      },
      wakeHost: () =>
        new Promise<WakeHostResult>(resolve => {
          releaseWake = () => resolve({ status: 'wake-requested', ageMs: 0 })
        }),
    })
    const pending = t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    await vi.waitFor(() => expect(t.wakeHost).toHaveBeenCalledTimes(1))
    t.store.resetScope()
    releaseWake()
    const result = await pending
    expect(result.outcome).toBe('stale_drop')
    expect(t.fsm.getState(KEY)?.phase).not.toBe('offline')
    expect(t.store.hostWakePhase(AGENT)).toBe('idle')
    t.store.dispose()
  })
})

describe('reconcileChat — per-caller projection of one run (C4)', () => {
  it('a background caller joined to a wake-aware run sees offline, not waking', async () => {
    let fail!: () => void
    const t = setup({
      load: () =>
        new Promise<SessionMessagesResult>((_resolve, reject) => {
          fail = () => reject(ipcHostWaking('rpc:loadSessionMessages', AGENT))
        }),
    })
    await t.store.requestWake(AGENT, { reason: 'intent' })
    const token = opening()
    const first = t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: token,
    })
    const joinedBackground = t.reconcile.detailed(KEY, { reason: 'stream_lost' })
    const joinedSame = t.reconcile.detailed(KEY, {
      reason: 'wake_retry',
      wakeAware: true,
      opening: token,
    })
    fail()
    expect(await first).toMatchObject({ outcome: 'waking', joined: false, sameOpening: true })
    expect(await joinedBackground).toMatchObject({
      outcome: 'offline',
      joined: true,
      sameOpening: false,
    })
    expect(await joinedSame).toMatchObject({ outcome: 'waking', joined: true, sameOpening: true })
    expect(t.load).toHaveBeenCalledTimes(1)
    t.store.dispose()
  })

  it('a wake-aware caller without an opening, joined to a wake-aware run, sees offline as its own run would', async () => {
    let fail!: () => void
    const t = setup({
      load: () =>
        new Promise<SessionMessagesResult>((_resolve, reject) => {
          fail = () => reject(ipcHostWaking('rpc:loadSessionMessages', AGENT))
        }),
    })
    await t.store.requestWake(AGENT, { reason: 'intent' })
    const first = t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    const joinedWithoutOpening = t.reconcile.detailed(KEY, {
      reason: 'wake_retry',
      wakeAware: true,
    })
    fail()
    expect(await first).toMatchObject({ outcome: 'waking', joined: false })
    expect(await joinedWithoutOpening).toMatchObject({
      outcome: 'offline',
      joined: true,
      sameOpening: false,
    })
    t.store.dispose()
  })

  it('a wake-aware caller joined to a background run is told it did not settle and is another opening', async () => {
    let calls = 0
    const t = setup({
      load: async () => {
        calls += 1
        throw ipcHostWaking('rpc:loadSessionMessages', AGENT)
      },
    })
    const background = t.reconcile.detailed(KEY, { reason: 'system_resume' })
    const joined = t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    expect(await background).toMatchObject({ outcome: 'offline', settled: false })
    expect(await joined).toMatchObject({
      outcome: 'offline',
      joined: true,
      sameOpening: false,
      settled: false,
    })
    // The background run kept its mode: three in-run attempts and no wake.
    expect(calls).toBe(3)
    expect(t.wakeHost).not.toHaveBeenCalled()
    t.store.dispose()
  })

  it('settled is true when the run handed a host answer to settleIdle, also with a noop outcome', async () => {
    const t = setup({ load: async () => idle() })
    const result = await t.reconcile.detailed(KEY, {
      reason: 'switch_to_chat',
      wakeAware: true,
      opening: opening(),
    })
    expect(result).toMatchObject({ outcome: 'noop', settled: true })
    t.store.dispose()
  })
})

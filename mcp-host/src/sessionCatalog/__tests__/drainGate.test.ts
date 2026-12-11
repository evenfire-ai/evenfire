/**
 * Soft drain gate (catalogSync): the real heartbeat with the real publisher.
 * The verdicts follow HCC's rules (`hccVerdict`), so a hold shows as what it
 * really is: the beat that carries catalogSync in activeWork cancels the drain,
 * the host goes back to active, and it drains again once the hold ends.
 * What is asserted is the sequence of states the heartbeat reports.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type HeartbeatFetch,
  type HeartbeatLogger,
  StatelessHeartbeat,
} from '../../lifecycle/statelessHeartbeat'
import { catalogSyncHold } from '../drainGate'
import { SessionCatalogPublisher } from '../publisher'
import { SessionCatalogRebuilder } from '../rebuilder'
import {
  type CatalogHarness,
  HOST,
  USER_A,
  catalogHarness,
  openRpcSession,
} from './catalogTestHelpers'
import { ControlApiModel, fakeCatalogFetch } from './controlApiModel'
import { ControlApiRebuildModel, fakeRebuildNet } from './controlApiRebuildModel'
import { gatewayCatchAll403 } from './gatewayCatchAll'

const HOLD_MS = 120_000
const INTERVAL_MS = 30_000

/**
 * HCC's verdict for a stateless Host that is idle by the clock, has no wake
 * pending and is under its uptime ceiling. A drained report is suspended and
 * answered drain: true. Any other beat goes through the idle gate: drain only
 * without active work; a beat with active work is answered drain: false, and
 * one that arrives while the Host is draining reverts the drain to active.
 */
function hccVerdict(payload: { state: string; activeWork: boolean }): { drain: boolean } {
  if (payload.state === 'drained') return { drain: true }
  return { drain: !payload.activeWork }
}

const heartbeatAnswer: HeartbeatFetch = async (_url, init) => {
  const payload = JSON.parse(init.body) as { state: string; activeWork: boolean }
  return { ok: true, status: 200, json: async () => hccVerdict(payload) }
}

describe('catalogSync drain gate', () => {
  let h: CatalogHarness
  let heartbeat: StatelessHeartbeat | undefined
  let publisher: SessionCatalogPublisher | undefined
  let beats: Array<Record<string, unknown>>
  let logger: HeartbeatLogger & { warn: ReturnType<typeof vi.fn<(message: string) => void>> }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    h = catalogHarness()
    beats = []
    logger = {
      info: vi.fn<(message: string) => void>(),
      warn: vi.fn<(message: string) => void>(),
      error: vi.fn<(message: string, err?: unknown) => void>(),
    }
  })

  afterEach(async () => {
    heartbeat?.stop()
    void publisher?.stop()
    heartbeat = undefined
    publisher = undefined
    vi.useRealTimers()
    await h.shutdown()
  })

  function wire(
    opts: { withFlushCatalog?: boolean; net?: ReturnType<typeof fakeCatalogFetch> } = {}
  ) {
    const net = opts.net ?? fakeCatalogFetch(new ControlApiModel(HOST))
    publisher = new SessionCatalogPublisher({
      hostRef: HOST,
      gatewayBaseUrl: 'https://gateway.example',
      runOp: op => h.handle.persistQueue.enqueueSync(op),
      getAccessToken: () => 'runtime-access',
      redactTitle: title => title,
      fetchImpl: net.fetch,
      drainHoldMs: HOLD_MS,
    })
    const p = publisher
    const fetchImpl: HeartbeatFetch = async (url, init) => {
      beats.push(JSON.parse(init.body) as Record<string, unknown>)
      return heartbeatAnswer(url, init)
    }
    heartbeat = new StatelessHeartbeat({
      enabled: true,
      hostRef: HOST,
      podUid: 'pod-uid-fixture',
      gatewayBaseUrl: 'https://gateway.example',
      intervalMs: INTERVAL_MS,
      getAccessToken: () => 'runtime-access',
      getConditions: () => ({
        activeTask: false,
        awaitingApproval: false,
        pendingResults: false,
        activeCronSchedules: false,
        catalogSync: p.wantsHold(Date.now()),
      }),
      flushFinalCheckpoint: () => h.handle.persistQueue.drain(),
      ...(opts.withFlushCatalog === false
        ? {}
        : { flushCatalog: () => p.flushNow({ timeoutMs: 10_000 }) }),
      fetchImpl,
      logger,
    })
    return { net, publisher: p, heartbeat }
  }

  /** The states the heartbeat reported, beat by beat. */
  function states(): string[] {
    return beats.map(beat => String(beat.state))
  }

  /** First beat gets drain:true; the next one runs the drained transition. */
  async function beatTwice(): Promise<void> {
    heartbeat!.start()
    await vi.advanceTimersByTimeAsync(INTERVAL_MS)
    expect(heartbeat!.getState()).toBe('draining')
    await vi.advanceTimersByTimeAsync(INTERVAL_MS / 4)
  }

  it('S-H5: a change left by the last writes is counted before the drained re-check, and holds', async () => {
    const net = fakeCatalogFetch(new ControlApiModel(HOST))
    net.responders.push(() => ({ status: 503, body: {} }))
    const { publisher: p } = wire({ net })
    // The publisher last saw an empty outbox; the final writes land after that.
    await p.flushNow({ timeoutMs: 1_000 })
    expect(p.getState().pendingCount).toBe(0)
    await openRpcSession(h, USER_A, 'chat-last-write')

    await beatTwice()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("'catalogSync'"))
    // The aborted transition reports draining with the hold in activeWork, and
    // HCC cancels the drain: the host is active again, never drained.
    expect(beats.at(-1)).toMatchObject({ state: 'draining', activeWork: true })
    expect(heartbeat!.getState()).toBe('active')
    expect(states()).not.toContain('drained')

    // Once the hold ends the host drains again and the next flush delivers.
    await vi.advanceTimersByTimeAsync(HOLD_MS + 2 * INTERVAL_MS)
    expect(heartbeat!.getState()).toBe('drained')
    expect(p.getState().pendingCount).toBe(0)
  })

  it('S-H5 control: without the extra catalog cycle the stale count reports drained', async () => {
    const net = fakeCatalogFetch(new ControlApiModel(HOST))
    net.responders.push(() => ({ status: 503, body: {} }))
    const { publisher: p } = wire({ net, withFlushCatalog: false })
    await p.flushNow({ timeoutMs: 1_000 })
    await openRpcSession(h, USER_A, 'chat-last-write')

    await beatTwice()
    expect(heartbeat!.getState()).toBe('drained')
  })

  it('S-H6b: with control-api hung the last writes are still counted and the gate holds', async () => {
    const net = fakeCatalogFetch(new ControlApiModel(HOST))
    net.beforeRespond = () => new Promise<void>(() => undefined)
    const { publisher: p } = wire({ net })
    expect(p.getState().pendingCount).toBe(0)
    await openRpcSession(h, USER_A, 'chat-hung')

    heartbeat!.start()
    await vi.advanceTimersByTimeAsync(INTERVAL_MS)
    expect(heartbeat!.getState()).toBe('draining')
    // Next beat: final checkpoint, then the catalog flush times out at 10 s.
    await vi.advanceTimersByTimeAsync(INTERVAL_MS / 4 + 10_000 + 1)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("'catalogSync'"))
    expect(beats.at(-1)).toMatchObject({ state: 'draining', activeWork: true })
    expect(heartbeat!.getState()).toBe('active')
    expect(states()).not.toContain('drained')
  })

  it('S-H6: with control-api down the gate cancels and re-drains until the ceiling, then the host drains', async () => {
    const net = fakeCatalogFetch(new ControlApiModel(HOST))
    for (let i = 0; i < 50; i += 1) net.responders.push(() => ({ status: 503, body: {} }))
    wire({ net })
    await openRpcSession(h, USER_A, 'chat-down')

    await beatTwice()
    expect(beats.at(-1)).toMatchObject({
      state: 'draining',
      activeWork: true,
      conditions: { catalogSync: true },
    })
    expect(heartbeat!.getState()).toBe('active')

    // Active beats carry the hold and HCC keeps the host up; past the ceiling
    // the hold lets go, HCC drains, and the drained transition goes through
    // although nothing was delivered.
    await vi.advanceTimersByTimeAsync(HOLD_MS + 2 * INTERVAL_MS)
    expect(heartbeat!.getState()).toBe('drained')
    expect(beats.at(-1)).toMatchObject({
      state: 'drained',
      activeWork: false,
      conditions: { catalogSync: false },
    })
    expect(
      states().filter((state, i, all) => state === 'active' && all[i - 1] === 'draining')
    ).not.toHaveLength(0)
  })

  it('a delivered backlog releases the gate at once', async () => {
    wire()
    await openRpcSession(h, USER_A, 'chat-healthy')
    await beatTwice()
    expect(heartbeat!.getState()).toBe('drained')
  })

  it("S-H18: an absent endpoint (the gateway's catch-all 403) never holds the drain", async () => {
    const net = fakeCatalogFetch(new ControlApiModel(HOST))
    for (let i = 0; i < 10; i += 1) net.responders.push(gatewayCatchAll403)
    wire({ net })
    await openRpcSession(h, USER_A, 'chat-old-gateway')
    await beatTwice()
    expect(heartbeat!.getState()).toBe('drained')
  })

  it('S-H19: publishing is not activity; lastActivityTs stays where intake left it', async () => {
    const { publisher: p } = wire()
    p.start()
    await openRpcSession(h, USER_A, 'chat-idle')
    heartbeat!.start()
    await vi.advanceTimersByTimeAsync(INTERVAL_MS)
    const first = beats[0]!.lastActivityTs
    await vi.advanceTimersByTimeAsync(5 * 1_000)
    await openRpcSession(h, USER_A, 'chat-idle-2')
    await vi.advanceTimersByTimeAsync(INTERVAL_MS)
    expect(p.getState().lastSuccessAt).not.toBeNull()
    expect(beats.map(b => b.lastActivityTs)).toEqual(beats.map(() => first))
  })

  it('S-H12: a running rebuild holds activeWork, so HCC does not drain the host until it ends', async () => {
    const model = new ControlApiRebuildModel(new ControlApiModel(HOST))
    const rebuildNet = fakeRebuildNet(model)
    await openRpcSession(h, USER_A, 'chat-rebuild')
    // The publisher has nothing pending: only the rebuild can hold.
    const { publisher: p } = wire({ net: fakeCatalogFetch(model.ingest) })
    await p.flushNow({ timeoutMs: 1_000 })
    const rebuilder = new SessionCatalogRebuilder({
      hostRef: HOST,
      gatewayBaseUrl: 'https://gateway.example',
      runOp: op => h.handle.persistQueue.enqueueSync(op),
      getAccessToken: () => 'runtime-access',
      redactTitle: title => title,
      getLifecycleState: () => heartbeat!.getState(),
      fetchImpl: rebuildNet.fetch,
    })
    let release!: () => void
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    rebuildNet.beforeRespond = async (method, body) => {
      if (method === 'POST' && body?.includes('"phase":"rows"')) await held
    }
    model.register('261202010101-aaaa0001')
    const run = rebuilder.pollNow()
    // The heartbeat decides with the same composition main.ts wires.
    const conditions = heartbeatConditions(() => catalogSyncHold(p, rebuilder, Date.now()))

    heartbeat!.stop()
    heartbeat = conditions
    heartbeat.start()
    await vi.advanceTimersByTimeAsync(2 * INTERVAL_MS)
    expect(beats.at(-1)).toMatchObject({
      state: 'active',
      activeWork: true,
      conditions: { catalogSync: true },
    })
    expect(heartbeat.getState()).toBe('active')

    release()
    await run
    expect(model.get('261202010101-aaaa0001')?.status).toBe('completed')
    // Without the hold the next active beat is answered drain: true, and the
    // beat after it runs the drained transition and reports drained.
    await vi.advanceTimersByTimeAsync(INTERVAL_MS + INTERVAL_MS / 4)
    expect(heartbeat.getState()).toBe('drained')
    expect(states().slice(-2)).toEqual(['active', 'drained'])
    expect(beats.at(-2)).toMatchObject({ activeWork: false })
    await rebuilder.stop()
  })

  /** A heartbeat like `wire`'s whose catalogSync comes from `hold`. */
  function heartbeatConditions(hold: () => boolean): StatelessHeartbeat {
    return new StatelessHeartbeat({
      enabled: true,
      hostRef: HOST,
      podUid: 'pod-uid-fixture',
      gatewayBaseUrl: 'https://gateway.example',
      intervalMs: INTERVAL_MS,
      getAccessToken: () => 'runtime-access',
      getConditions: () => ({
        activeTask: false,
        awaitingApproval: false,
        pendingResults: false,
        activeCronSchedules: false,
        catalogSync: hold(),
      }),
      flushFinalCheckpoint: () => h.handle.persistQueue.drain(),
      fetchImpl: async (url, init) => {
        beats.push(JSON.parse(init.body) as Record<string, unknown>)
        return heartbeatAnswer(url, init)
      },
      logger,
    })
  }
})

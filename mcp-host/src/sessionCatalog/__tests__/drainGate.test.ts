/**
 * Soft drain gate (catalogSync): the real heartbeat with the real publisher.
 * The heartbeat's `drain: true` verdict comes from a fake control-api; what is
 * asserted is the state the heartbeat reports and its activeWork.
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
    const fetchImpl: HeartbeatFetch = async (_url, init) => {
      beats.push(JSON.parse(init.body) as Record<string, unknown>)
      return { ok: true, status: 200, json: async () => ({ drain: true }) }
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
    expect(heartbeat!.getState()).toBe('draining')
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("'catalogSync'"))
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
    expect(heartbeat!.getState()).toBe('draining')
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("'catalogSync'"))
  })

  it('S-H6: with control-api down the gate holds activeWork up to the ceiling, then the host drains', async () => {
    const net = fakeCatalogFetch(new ControlApiModel(HOST))
    for (let i = 0; i < 50; i += 1) net.responders.push(() => ({ status: 503, body: {} }))
    wire({ net })
    await openRpcSession(h, USER_A, 'chat-down')

    await beatTwice()
    expect(heartbeat!.getState()).toBe('draining')
    expect(beats.at(-1)).toMatchObject({ activeWork: true, conditions: { catalogSync: true } })

    await vi.advanceTimersByTimeAsync(HOLD_MS + INTERVAL_MS)
    expect(heartbeat!.getState()).toBe('drained')
    expect(beats.at(-1)).toMatchObject({ activeWork: false, conditions: { catalogSync: false } })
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

  it('S-H12: a running rebuild holds activeWork through the drain until it ends', async () => {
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
    await beatTwice()
    expect(heartbeat.getState()).toBe('draining')
    expect(beats.at(-1)).toMatchObject({ activeWork: true, conditions: { catalogSync: true } })

    release()
    await run
    expect(model.get('261202010101-aaaa0001')?.status).toBe('completed')
    await vi.advanceTimersByTimeAsync(INTERVAL_MS)
    expect(heartbeat.getState()).toBe('drained')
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
      fetchImpl: async (_url, init) => {
        beats.push(JSON.parse(init.body) as Record<string, unknown>)
        return { ok: true, status: 200, json: async () => ({ drain: true }) }
      },
      logger,
    })
  }
})

/**
 * Publisher timing: idle and pending cadence, exponential backoff with its cap,
 * the 5 min retry while the endpoint is absent, the bounded nudge and the
 * bounded flushNow. Real store and outbox, fake timers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerOp } from '../../db/worker/protocol'
import {
  SESSION_CATALOG_ABSENT_RETRY_MS,
  SESSION_CATALOG_IDLE_INTERVAL_MS,
  SESSION_CATALOG_MAX_BACKOFF_MS,
  SESSION_CATALOG_PENDING_INTERVAL_MS,
  SessionCatalogPublisher,
} from '../publisher'
import {
  type CatalogHarness,
  HOST,
  USER_A,
  catalogHarness,
  openRpcSession,
} from './catalogTestHelpers'
import { ControlApiModel, fakeCatalogFetch } from './controlApiModel'

describe('SessionCatalogPublisher cadence', () => {
  let h: CatalogHarness
  let publisher: SessionCatalogPublisher | undefined
  const cycleStarts: number[] = []

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    h = catalogHarness()
    cycleStarts.length = 0
  })

  afterEach(async () => {
    void publisher?.stop()
    publisher = undefined
    vi.useRealTimers()
    await h.shutdown()
  })

  function start(net: ReturnType<typeof fakeCatalogFetch>): SessionCatalogPublisher {
    publisher = new SessionCatalogPublisher({
      hostRef: HOST,
      gatewayBaseUrl: 'https://gateway.example',
      runOp: <T>(op: WorkerOp) => {
        if (op.kind === 'catalog_outbox_batch') cycleStarts.push(Date.now())
        return h.handle.persistQueue.enqueueSync<T>(op)
      },
      getAccessToken: () => 'runtime-access',
      redactTitle: title => title,
      fetchImpl: net.fetch,
    })
    publisher.start()
    return publisher
  }

  /** Gaps between consecutive cycle starts. */
  function gaps(): number[] {
    return cycleStarts.slice(1).map((t, i) => t - cycleStarts[i]!)
  }

  it('runs at once on start, then every 10 s while idle', async () => {
    start(fakeCatalogFetch(new ControlApiModel(HOST)))
    await vi.advanceTimersByTimeAsync(3 * SESSION_CATALOG_IDLE_INTERVAL_MS)
    expect(cycleStarts).toHaveLength(4)
    expect(gaps()).toEqual([
      SESSION_CATALOG_IDLE_INTERVAL_MS,
      SESSION_CATALOG_IDLE_INTERVAL_MS,
      SESSION_CATALOG_IDLE_INTERVAL_MS,
    ])
  })

  it('backs off exponentially on failures up to 60 s, and resets after a success', async () => {
    await openRpcSession(h, USER_A, 'chat-backoff')
    const net = fakeCatalogFetch(new ControlApiModel(HOST))
    for (let i = 0; i < 9; i += 1) net.responders.push(() => ({ status: 503, body: {} }))
    start(net)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(gaps().slice(0, 9)).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000,
    ])
    expect(gaps()[9]).toBe(SESSION_CATALOG_IDLE_INTERVAL_MS)
    expect(Math.max(...gaps())).toBe(SESSION_CATALOG_MAX_BACKOFF_MS)
  })

  it('retries every 5 min while the endpoint is absent and ignores nudges meanwhile', async () => {
    await openRpcSession(h, USER_A, 'chat-absent')
    const net = fakeCatalogFetch(new ControlApiModel(HOST))
    net.responders.push(
      () => ({ status: 404, body: {} }),
      () => ({ status: 404, body: {} })
    )
    const p = start(net)
    await vi.advanceTimersByTimeAsync(1)
    p.nudge()
    await vi.advanceTimersByTimeAsync(2 * SESSION_CATALOG_ABSENT_RETRY_MS)
    expect(gaps().slice(0, 2)).toEqual([
      SESSION_CATALOG_ABSENT_RETRY_MS,
      SESSION_CATALOG_ABSENT_RETRY_MS,
    ])
  })

  it('a nudge brings an idle cycle forward, never closer than 1 s to the previous one', async () => {
    const p = start(fakeCatalogFetch(new ControlApiModel(HOST)))
    await vi.advanceTimersByTimeAsync(200)
    p.nudge()
    await vi.advanceTimersByTimeAsync(SESSION_CATALOG_PENDING_INTERVAL_MS)
    expect(gaps()[0]).toBe(SESSION_CATALOG_PENDING_INTERVAL_MS)

    await vi.advanceTimersByTimeAsync(5_000)
    p.nudge()
    await vi.advanceTimersByTimeAsync(1)
    expect(gaps()[1]).toBeLessThan(SESSION_CATALOG_IDLE_INTERVAL_MS)
  })

  it('flushNow returns within its timeout even when the POST hangs', async () => {
    await openRpcSession(h, USER_A, 'chat-hang')
    const net = fakeCatalogFetch(new ControlApiModel(HOST))
    net.beforeRespond = () => new Promise(() => undefined)
    publisher = new SessionCatalogPublisher({
      hostRef: HOST,
      gatewayBaseUrl: 'https://gateway.example',
      runOp: op => h.handle.persistQueue.enqueueSync(op),
      getAccessToken: () => 'runtime-access',
      redactTitle: title => title,
      fetchImpl: net.fetch,
    })
    let settled = false
    void publisher.flushNow({ timeoutMs: 10_000 }).then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toBe(true)
  })
})

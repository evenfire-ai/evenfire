/**
 * The persist queue tells the catalog publisher when a write committed (its
 * worker ACK), and only for writes: reads and failed writes do not nudge.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseSessionCatalogDrainHoldMs } from '../../config'
import { createInProcessWorker } from '../../core/conversation/persistence/__tests__/testHelpers'
import { PersistQueue, type WorkerLike } from '../../core/conversation/persistence/persistQueue'
import type { WorkerMessage, WorkerReply } from '../../db/worker/protocol'

describe('PersistQueue onWriteAcked', () => {
  const queues: PersistQueue[] = []
  afterEach(async () => {
    for (const q of queues.splice(0)) await q.close()
  })

  function queue(onWriteAcked: () => void): PersistQueue {
    const worker = createInProcessWorker()
    const q = new PersistQueue(worker.worker, {
      syncTimeoutMs: 2_000,
      asyncTimeoutMs: 5_000,
      stallTimeoutMs: 30_000,
      onWriteAcked,
    })
    queues.push(q)
    return q
  }

  it('fires after an acked write, not after a read or a rejected write', async () => {
    const acked = vi.fn()
    const q = queue(acked)
    await q.enqueueSync({ kind: 'catalog_meta_read' })
    expect(acked).not.toHaveBeenCalled()
    await q.enqueueSync({ kind: 'catalog_epoch_raise', minSeq: 2 })
    expect(acked).toHaveBeenCalledTimes(1)
    await expect(q.enqueueSync({ kind: 'catalog_epoch_raise', minSeq: 0 })).rejects.toThrow()
    expect(acked).toHaveBeenCalledTimes(1)
  })

  it('a listener that throws stays out of the worker message handler', async () => {
    // A bare worker: with a real worker_threads Worker an exception thrown
    // from its 'message' listener is uncaught and takes the process down.
    let onMessage: ((reply: WorkerReply) => void) | undefined
    const posted: WorkerMessage[] = []
    const worker: WorkerLike = {
      postMessage: msg => posted.push(msg),
      on: ((event: string, listener: (reply: WorkerReply) => void) => {
        if (event === 'message') onMessage = listener
      }) as WorkerLike['on'],
      terminate: () => undefined,
    }
    const q = new PersistQueue(worker, {
      syncTimeoutMs: 2_000,
      asyncTimeoutMs: 5_000,
      stallTimeoutMs: 30_000,
      onWriteAcked: () => {
        throw new Error('listener bug')
      },
    })
    const write = q.enqueueSync({ kind: 'catalog_epoch_raise', minSeq: 2 })
    expect(posted).toHaveLength(1)
    expect(() =>
      onMessage!({ id: posted[0]!.id, ok: true, result: { hostEpoch: 'x.2' } })
    ).not.toThrow()
    await expect(write).resolves.toEqual({ hostEpoch: 'x.2' })
  })
})

describe('MCP_HOST_SESSION_CATALOG_DRAIN_HOLD_MS', () => {
  it('defaults to 120 s and accepts plain positive digits only', () => {
    expect(parseSessionCatalogDrainHoldMs(undefined)).toBe(120_000)
    expect(parseSessionCatalogDrainHoldMs('')).toBe(120_000)
    expect(parseSessionCatalogDrainHoldMs('30000')).toBe(30_000)
    for (const bad of ['0', '-1', '1e5', '12.5', 'abc', '2147483648']) {
      expect(() => parseSessionCatalogDrainHoldMs(bad)).toThrow(/DRAIN_HOLD_MS/)
    }
  })
})

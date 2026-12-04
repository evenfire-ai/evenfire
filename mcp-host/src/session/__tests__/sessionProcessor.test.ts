import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import type { Task } from '../../queue/types'
import { type SessionHold, SessionProcessor } from '../sessionProcessor'

function createTask(id: string, sender: string = 'user-1'): Task {
  return {
    id,
    source: 'channel',
    sourceMessage: {
      sender,
      content: `msg-${id}`,
      channelType: 'telegram',
      channelId: 'chat-1',
      messageId: `mid-${id}`,
      timestamp: new Date().toISOString(),
      hostRef: 'test',
    },
    priority: 'normal',
    status: 'pending',
    conversationHistory: [{ role: 'user', content: `msg-${id}`, timestamp: new Date() }],
    createdAt: new Date(),
  }
}

describe('SessionProcessor', () => {
  let processor: SessionProcessor
  let executedTasks: string[]
  let executor: (task: Task) => Promise<SessionHold | false>
  let lifecycle: TaskLifecycle

  beforeEach(() => {
    executedTasks = []
    lifecycle = new TaskLifecycle()
    executor = async (task: Task): Promise<SessionHold | false> => {
      executedTasks.push(task.id)
      return false
    }
    processor = new SessionProcessor({ maxConcurrent: 3, executor, lifecycle })
  })

  it('should process a single task', async () => {
    const lc = new TaskLifecycle()
    const done = new Promise<void>(resolve => {
      executor = async (task): Promise<SessionHold | false> => {
        executedTasks.push(task.id)
        resolve()
        return false
      }
      processor = new SessionProcessor({ maxConcurrent: 3, executor, lifecycle: lc })
    })

    const task = createTask('t1')
    lc.register(task)
    processor.enqueue('session-1', task)
    await done

    expect(executedTasks).toEqual(['t1'])
  })

  it('should serialize tasks within the same session', async () => {
    const lc = new TaskLifecycle()
    const order: string[] = []
    let resolveT2!: () => void
    const t2Done = new Promise<void>(r => {
      resolveT2 = r
    })

    executor = async (task): Promise<SessionHold | false> => {
      order.push(`start:${task.id}`)
      if (task.id === 't1') {
        await new Promise(r => setTimeout(r, 50))
      }
      order.push(`end:${task.id}`)
      if (task.id === 't2') resolveT2()
      return false
    }
    processor = new SessionProcessor({ maxConcurrent: 3, executor, lifecycle: lc })

    const t1 = createTask('t1')
    const t2 = createTask('t2')
    lc.register(t1)
    lc.register(t2)
    processor.enqueue('session-1', t1)
    processor.enqueue('session-1', t2)

    await t2Done

    expect(order).toEqual(['start:t1', 'end:t1', 'start:t2', 'end:t2'])
  })

  it('should run different sessions concurrently', async () => {
    const lc = new TaskLifecycle()
    const running: string[] = []
    let maxConcurrent = 0
    let completed = 0
    let resolveAll!: () => void
    const allDone = new Promise<void>(r => {
      resolveAll = r
    })

    executor = async (task): Promise<SessionHold | false> => {
      running.push(task.id)
      maxConcurrent = Math.max(maxConcurrent, running.length)
      await new Promise(r => setTimeout(r, 50))
      running.splice(running.indexOf(task.id), 1)
      completed++
      if (completed === 2) resolveAll()
      return false
    }
    processor = new SessionProcessor({ maxConcurrent: 3, executor, lifecycle: lc })

    const t1 = createTask('t1', 'alice')
    const t2 = createTask('t2', 'bob')
    lc.register(t1)
    lc.register(t2)
    processor.enqueue('session-1', t1)
    processor.enqueue('session-2', t2)

    await allDone

    expect(maxConcurrent).toBe(2)
  })

  it('should respect maxConcurrent limit', async () => {
    const lc = new TaskLifecycle()
    const running: string[] = []
    let maxConcurrent = 0
    let completed = 0
    let resolveAll!: () => void
    const allDone = new Promise<void>(r => {
      resolveAll = r
    })

    executor = async (task): Promise<SessionHold | false> => {
      running.push(task.id)
      maxConcurrent = Math.max(maxConcurrent, running.length)
      await new Promise(r => setTimeout(r, 30))
      running.splice(running.indexOf(task.id), 1)
      completed++
      if (completed === 4) resolveAll()
      return false
    }
    processor = new SessionProcessor({ maxConcurrent: 2, executor, lifecycle: lc })

    const tasks = ['t1', 't2', 't3', 't4'].map(id => createTask(id))
    tasks.forEach(t => lc.register(t))
    processor.enqueue('s1', tasks[0])
    processor.enqueue('s2', tasks[1])
    processor.enqueue('s3', tasks[2])
    processor.enqueue('s4', tasks[3])

    await allDone

    expect(maxConcurrent).toBeLessThanOrEqual(2)
    expect(completed).toBe(4)
  })

  it('should continue processing after task failure', async () => {
    const lc = new TaskLifecycle()
    let completed = 0
    let resolveAll!: () => void
    const allDone = new Promise<void>(r => {
      resolveAll = r
    })

    executor = async (task): Promise<SessionHold | false> => {
      if (task.id === 't1') throw new Error('boom')
      completed++
      if (completed === 1) resolveAll()
      return false
    }
    processor = new SessionProcessor({ maxConcurrent: 3, executor, lifecycle: lc })

    const t1 = createTask('t1')
    const t2 = createTask('t2')
    lc.register(t1)
    lc.register(t2)
    processor.enqueue('s1', t1)
    processor.enqueue('s1', t2)

    await allDone

    expect(completed).toBe(1)
  })

  it('should report active session count', () => {
    expect(processor.activeCount).toBe(0)
    expect(processor.pendingSessionCount).toBe(0)
  })
})

describe('SessionProcessor dispatch spacing', () => {
  afterEach(() => vi.useRealTimers())
  it('spaces dispatches without blocking concurrency or resetting the pending timer', async () => {
    vi.useFakeTimers()
    const lifecycle = new TaskLifecycle()
    const started: string[] = []
    const processor = new SessionProcessor({
      maxConcurrent: 3,
      taskDelayMs: 100,
      lifecycle,
      executor: async task => {
        started.push(task.id)
        return false
      },
    })
    for (const id of ['a', 'b']) {
      const task = createTask(id)
      lifecycle.register(task)
      processor.enqueue(id, task)
    }
    expect(started).toEqual(['a'])
    await vi.advanceTimersByTimeAsync(50)
    const task = createTask('c')
    lifecycle.register(task)
    processor.enqueue('c', task)
    await vi.advanceTimersByTimeAsync(50)
    expect(started).toEqual(['a', 'b'])
    await vi.advanceTimersByTimeAsync(100)
    expect(started).toEqual(['a', 'b', 'c'])
    expect(vi.getTimerCount()).toBe(0)
  })
  it('does not dispatch a task cancelled during the delay', async () => {
    vi.useFakeTimers()
    const lifecycle = new TaskLifecycle()
    const execute = vi.fn(async (): Promise<SessionHold | false> => false)
    const processor = new SessionProcessor({
      maxConcurrent: 2,
      taskDelayMs: 100,
      lifecycle,
      executor: execute,
    })
    const a = createTask('a'),
      b = createTask('b')
    lifecycle.register(a)
    lifecycle.register(b)
    processor.enqueue('a', a)
    processor.enqueue('b', b)
    lifecycle.transition(b.id, 'cancelled', 'user_requested')
    await vi.advanceTimersByTimeAsync(100)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('SessionProcessor session holds', () => {
  function held(processor: SessionProcessor, key: string): boolean {
    return (processor as unknown as { suspendedSessions: Set<string> }).suspendedSessions.has(key)
  }

  /** Drains the microtask queue (and one macrotask turn). */
  async function drain(): Promise<void> {
    await new Promise(resolve => setImmediate(resolve))
  }

  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void
    const promise = new Promise<void>(r => {
      resolve = r
    })
    return { promise, resolve }
  }

  function setup(executor: (task: Task) => Promise<SessionHold | false>) {
    const lifecycle = new TaskLifecycle()
    const execute = vi.fn(executor)
    const processor = new SessionProcessor({ maxConcurrent: 3, executor: execute, lifecycle })
    const enqueue = (key: string, id: string): Task => {
      const task = createTask(id)
      lifecycle.register(task)
      processor.enqueue(key, task)
      return task
    }
    const ran = () => execute.mock.calls.map(([task]) => task.id)
    return { processor, lifecycle, execute, enqueue, ran }
  }

  it('a hold whose completion is already resolved', async () => {
    const { processor, enqueue, ran } = setup(async task =>
      task.id === 'a1' ? { until: Promise.resolve() } : false
    )
    enqueue('k1', 'a1')
    enqueue('k1', 'a2')
    // Witness: the first task was dispatched; the second waits behind it.
    expect(ran()).toEqual(['a1'])
    await drain()
    expect(held(processor, 'k1')).toBe(false)
    expect(ran()).toEqual(['a1', 'a2'])
  })

  it('a task enqueued between the resolution and the release', async () => {
    const hold = deferred()
    const { processor, enqueue, ran } = setup(async task =>
      task.id === 'a1' ? { until: hold.promise } : false
    )
    enqueue('k1', 'a1')
    await drain()
    expect(held(processor, 'k1')).toBe(true)
    expect(ran()).toEqual(['a1'])
    // Same tick: the completion resolves and a message of the session arrives
    // before the release callback has run.
    hold.resolve()
    enqueue('k1', 'b1')
    expect(ran()).toEqual(['a1'])
    await drain()
    expect(held(processor, 'k1')).toBe(false)
    // The release dispatched it, once.
    expect(ran()).toEqual(['a1', 'b1'])
    await drain()
    expect(ran()).toEqual(['a1', 'b1'])
  })

  it('false and a rejection hold nothing', async () => {
    const { processor, enqueue, ran } = setup(async task => {
      if (task.id === 'r1') throw new Error('executor failed')
      return false
    })
    const failed: string[] = []
    processor.on('task:failed', (e: { task: Task }) => failed.push(e.task.id))
    enqueue('k1', 'f1')
    enqueue('k1', 'f2')
    await drain()
    expect(ran()).toEqual(['f1', 'f2'])
    expect(held(processor, 'k1')).toBe(false)
    enqueue('k2', 'r1')
    enqueue('k2', 'r2')
    await drain()
    // Witness: the rejection was observed; the next task of its session ran.
    expect(failed).toEqual(['r1'])
    expect(ran()).toEqual(['f1', 'f2', 'r1', 'r2'])
    expect(held(processor, 'k2')).toBe(false)
  })

  it('`holdSuspendedSession(key, until)` holds until `until` resolves', async () => {
    const hold = deferred()
    const { processor, enqueue, ran } = setup(async () => false)
    processor.holdSuspendedSession('k1', hold.promise)
    enqueue('k1', 'h1')
    enqueue('k2', 'o1')
    await drain()
    // Witness: the processor dispatched the other session's task.
    expect(ran()).toEqual(['o1'])
    expect(held(processor, 'k1')).toBe(true)
    hold.resolve()
    await drain()
    expect(held(processor, 'k1')).toBe(false)
    expect(ran()).toEqual(['o1', 'h1'])
  })

  it('a suspended task holds the key it was dispatched under', async () => {
    const hold = deferred()
    const { processor, enqueue, execute, ran } = setup(async task =>
      task.id === 's1' ? { until: hold.promise } : false
    )
    enqueue('k1', 's1')
    enqueue('k1', 's2')
    enqueue('k2', 'o1')
    await drain()
    expect(held(processor, 'k1')).toBe(true)
    expect(execute).toHaveBeenCalledTimes(2)
    expect(ran()).toEqual(['s1', 'o1'])
    hold.resolve()
    await drain()
    expect(execute).toHaveBeenCalledTimes(3)
    expect(ran()).toEqual(['s1', 'o1', 's2'])
    expect(held(processor, 'k1')).toBe(false)
  })
})

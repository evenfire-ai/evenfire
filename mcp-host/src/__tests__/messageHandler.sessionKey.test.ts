/**
 * The session key IncomingMessageHandler gives SessionProcessor, through both
 * entry points: `execute()` (channel messages) and `executeAsync()` (the
 * polled route Desktop uses). The processor is real, so the tests observe what
 * the key decides: two messages of one thread run one after the other, two
 * threads run side by side. A `/bg` prefix is message text and gets no session
 * of its own.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'events'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { IncomingMessageHandler, PendingTaskEntry } from '../messageHandler'
import { MessageQueue } from '../queue/messageQueue'
import type { Task } from '../queue/types'
import { ResultStore } from '../resultStore'
import type { IncomingMessage } from '../server'
import { SessionProcessor } from '../session'

type Mode = 'execute' | 'executeAsync'

interface Rig {
  started: string[]
  enqueued: Array<{ key: string; task: Task }>
  finish: (taskId: string) => void
  send: (msg: IncomingMessage) => Task
  settle: () => Promise<void>
}

const rigs: Rig[] = []

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.settle()
})

function rigFor(mode: Mode): Rig {
  const messageQueue = new MessageQueue()
  const taskLifecycle = new TaskLifecycle()
  messageQueue.setLifecycle(taskLifecycle)
  const started: string[] = []
  const running = new Map<string, () => void>()
  const processor = new SessionProcessor({
    maxConcurrent: 4,
    lifecycle: taskLifecycle,
    executor: (task: Task) =>
      new Promise<false>(resolve => {
        started.push(task.id)
        running.set(task.id, () => resolve(false))
      }),
  })
  const enqueued: Rig['enqueued'] = []
  const enqueue = processor.enqueue.bind(processor)
  vi.spyOn(processor, 'enqueue').mockImplementation((key: string, task: Task) => {
    enqueued.push({ key, task })
    enqueue(key, task)
  })
  const deps = {
    messageQueue,
    agent: new EventEmitter() as never,
    pendingTaskResults: new ResultStore<PendingTaskEntry>(60_000, e => e.storedAt),
    getModel: () => 'test-model',
    sanitizeAttachments: <T>(a: T) => a,
    timeoutMs: 50,
    sessionProcessor: processor,
    taskLifecycle,
  }
  const pending: Array<Promise<unknown>> = []
  const rig: Rig = {
    started,
    enqueued,
    finish: taskId => {
      const done = running.get(taskId)
      expect(done, `task ${taskId} is not running`).toBeDefined()
      running.delete(taskId)
      done!()
    },
    send: msg => {
      const handler = new IncomingMessageHandler(msg, deps)
      if (mode === 'execute') pending.push(handler.execute())
      else handler.executeAsync()
      return enqueued[enqueued.length - 1].task
    },
    settle: async () => {
      for (const done of running.values()) done()
      running.clear()
      await Promise.all(pending)
    },
  }
  rigs.push(rig)
  return rig
}

function message(content: string, threadId: string): IncomingMessage {
  return {
    sender: 'user-1',
    content,
    channelType: 'rpc',
    channelId: 'chat-1',
    threadId,
    messageId: `msg-${content}-${threadId}`,
    timestamp: new Date().toISOString(),
    hostRef: 'test-host',
  }
}

describe.each<Mode>(['execute', 'executeAsync'])('IncomingMessageHandler.%s session key', mode => {
  it('keys the task by sender, channel, chat and thread', () => {
    const rig = rigFor(mode)
    const task = rig.send(message('hello', 'thread-a'))
    expect(rig.enqueued.map(e => e.key)).toEqual(['user-1:rpc:chat-1:thread-a'])
    expect(rig.started).toEqual([task.id])
  })

  it('runs a /bg message after the running task of its thread, as typed', async () => {
    const rig = rigFor(mode)
    const first = rig.send(message('first', 'thread-a'))
    const bg = rig.send(message('/bg second', 'thread-a'))
    expect(rig.enqueued.map(e => e.key)).toEqual([
      'user-1:rpc:chat-1:thread-a',
      'user-1:rpc:chat-1:thread-a',
    ])
    expect(bg.sourceMessage?.content).toBe('/bg second')
    expect(rig.started).toEqual([first.id])

    rig.finish(first.id)
    await vi.waitFor(() => expect(rig.started).toEqual([first.id, bg.id]))
  })

  it('runs two threads of one chat side by side', () => {
    const rig = rigFor(mode)
    const a = rig.send(message('in a', 'thread-a'))
    const b = rig.send(message('in b', 'thread-b'))
    expect(rig.enqueued.map(e => e.key)).toEqual([
      'user-1:rpc:chat-1:thread-a',
      'user-1:rpc:chat-1:thread-b',
    ])
    expect(rig.started).toEqual([a.id, b.id])
  })
})

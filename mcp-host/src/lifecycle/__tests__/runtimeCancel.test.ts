/**
 * Real cancel decision. The HTTP contract test checks the edge; this drives
 * TaskLifecycle.
 */
import { describe, expect, it } from 'vitest'
import type { Task } from '../../queue/types'
import { type RuntimeCallerDeps, handleRuntimeCancel } from '../runtimeCancel'
import { TaskLifecycle } from '../taskLifecycle'

const logger: RuntimeCallerDeps['logger'] = {
  info() {},
  warn() {},
  error() {},
}

function slackTask(
  id: string,
  sender: string,
  channelId: string,
  channelType: 'slack' | 'telegram' = 'slack'
): Task {
  return {
    id,
    source: 'channel',
    priority: 'normal',
    status: 'pending',
    conversationHistory: [],
    createdAt: new Date(),
    sourceMessage: {
      sender,
      channelType,
      channelId,
      messageId: `m-${id}`,
      content: 'hello',
      timestamp: new Date().toISOString(),
      hostRef: 'chatllm',
    },
  }
}

function deps(lifecycle: TaskLifecycle) {
  return { lifecycle, logger }
}

describe('handleRuntimeCancel', () => {
  it('keeps the fail-open submittedBy check', () => {
    const lifecycle = new TaskLifecycle()
    lifecycle.register(slackTask('task-proxy', 'U123', 'D123'))
    lifecycle.register(slackTask('task-other', 'U123', 'D123'))
    lifecycle.register(slackTask('task-legacy', 'U123', 'D123'))

    expect(handleRuntimeCancel('task-proxy', 'U123', deps(lifecycle))).toBe('cancelled')
    expect(lifecycle.get('task-proxy')?.status).toBe('cancelled')

    expect(handleRuntimeCancel('task-other', 'U999', deps(lifecycle))).toBe('not_found')
    expect(lifecycle.get('task-other')?.status).toBe('pending')

    expect(handleRuntimeCancel('task-legacy', undefined, deps(lifecycle))).toBe('cancelled')
    expect(lifecycle.get('task-legacy')?.status).toBe('cancelled')
  })
})

import { describe, expect, it } from 'vitest'
import type { Task } from '../../queue/types'
import {
  resolveCanonicalSessionKey,
  resolveCronTaskSessionKey,
  serializeSessionKey,
} from '../index'

describe('resolveCronTaskSessionKey', () => {
  it('isolates origin-less cron jobs per cronJobId', () => {
    const taskA: Task = {
      id: 'a',
      source: 'cron',
      cronJobId: 'job-a',
      priority: 'normal',
      status: 'pending',
      conversationHistory: [],
      createdAt: new Date(),
    }
    const taskB: Task = {
      id: 'b',
      source: 'cron',
      cronJobId: 'job-b',
      priority: 'normal',
      status: 'pending',
      conversationHistory: [],
      createdAt: new Date(),
    }

    expect(serializeSessionKey(resolveCronTaskSessionKey(taskA))).toBe('system:cron:job-a:default')
    expect(serializeSessionKey(resolveCronTaskSessionKey(taskB))).toBe('system:cron:job-b:default')
  })

  it('falls back to the unique task id when cronJobId is missing', () => {
    const taskA: Task = {
      id: 'task-1',
      source: 'cron',
      priority: 'normal',
      status: 'pending',
      conversationHistory: [],
      createdAt: new Date(),
    }
    const taskB: Task = {
      id: 'task-2',
      source: 'cron',
      priority: 'normal',
      status: 'pending',
      conversationHistory: [],
      createdAt: new Date(),
    }

    expect(serializeSessionKey(resolveCronTaskSessionKey(taskA))).toBe('system:cron:task-1:default')
    expect(serializeSessionKey(resolveCronTaskSessionKey(taskB))).toBe('system:cron:task-2:default')
  })

  it('reuses channel tuple when cron task has origin', () => {
    const task: Task = {
      id: 'c',
      source: 'cron',
      cronJobId: 'job-c',
      sourceMessage: {
        sender: 'user-9',
        channelType: 'telegram',
        channelId: 'chan-9',
        content: '',
        timestamp: new Date().toISOString(),
        messageId: 'm-1',
        hostRef: 'chatllm',
      },
      priority: 'normal',
      status: 'pending',
      conversationHistory: [],
      createdAt: new Date(),
    }

    expect(serializeSessionKey(resolveCronTaskSessionKey(task))).toBe(
      'user-9:telegram:chan-9:default'
    )
  })

  // M8-T1 (R1-M8): the cron key of an origin-backed task equals the canonical
  // key that approval binding, cancel and release recompute from the origin.
  const channelTypes = ['teams', 'slack', 'telegram'] as const
  const channelIds = [
    '19:abc@thread.tacv2;messageid=1700',
    '19:abc@thread.tacv2?messageid=1&x=2',
    'C123',
    '',
  ] as const
  it.each(
    channelTypes.flatMap(channelType => channelIds.map(channelId => ({ channelType, channelId })))
  )(
    'uses the canonical session key for a $channelType origin with channelId "$channelId"',
    ({ channelType, channelId }) => {
      const task: Task = {
        id: 'd',
        source: 'cron',
        cronJobId: 'job-d',
        sourceMessage: {
          sender: 'user-7',
          channelType,
          channelId,
          content: '',
          timestamp: new Date().toISOString(),
          messageId: 'm-2',
          hostRef: 'chatllm',
        },
        priority: 'normal',
        status: 'pending',
        conversationHistory: [],
        createdAt: new Date(),
      }

      expect(serializeSessionKey(resolveCronTaskSessionKey(task))).toBe(
        resolveCanonicalSessionKey(task.sourceMessage)
      )
    }
  )

  it('strips the Teams messageid suffix from an origin-backed cron key', () => {
    const task: Task = {
      id: 'e',
      source: 'cron',
      cronJobId: 'job-e',
      sourceMessage: {
        sender: 'user-7',
        channelType: 'teams',
        channelId: '19:abc@thread.tacv2;messageid=1700',
        content: '',
        timestamp: new Date().toISOString(),
        messageId: 'm-3',
        hostRef: 'chatllm',
      },
      priority: 'normal',
      status: 'pending',
      conversationHistory: [],
      createdAt: new Date(),
    }

    expect(serializeSessionKey(resolveCronTaskSessionKey(task))).toBe(
      'user-7:teams:19:abc@thread.tacv2:default'
    )
  })
})

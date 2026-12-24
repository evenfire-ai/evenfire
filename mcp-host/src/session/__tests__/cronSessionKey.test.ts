import { afterEach, describe, expect, it } from 'vitest'
import { CronScheduler } from '../../agent/cronScheduler'
import { resolveTaskSessionKey } from '../../agent/taskExecutor'
import { CronManageTool } from '../../core/tools/cronManage'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task } from '../../queue/types'
import type { IncomingMessage } from '../../server/types'
import { TEAMS_CHANNEL_TOP_LEVEL_MESSAGE } from '../../workflow/__tests__/fixtures/channelReaderReplyThreadPayloads'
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
  // key that cancel and release recompute from the origin.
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

describe('a cron job runs in the session of the CommunicationChannel that created it', () => {
  const CC_A = {
    hostRef: 'ns/host-a',
    communicationChannelNamespace: 'channels',
    communicationChannelName: 'cc-a',
  }
  const CC_B = { ...CC_A, communicationChannelName: 'cc-b' }
  const queue = new MessageQueue()
  const scheduler = new CronScheduler(queue)
  afterEach(() => scheduler.stop())

  function creatingMessage(
    providerTarget: typeof CC_A | undefined,
    messageId: string
  ): IncomingMessage {
    return {
      content: 'schedule the report',
      channelType: 'slack',
      channelId: 'C1',
      sender: 'U1',
      timestamp: '2026-12-05T10:00:00.000Z',
      messageId,
      hostRef: 'ns/host-a',
      ...(providerTarget
        ? {
            providerIdentity: {
              medium: 'slack' as const,
              providerUserId: 'U1',
              providerWorkspaceId: 'W1',
              providerChannelId: 'C1',
              providerTarget,
            },
          }
        : {}),
    }
  }

  async function createAndFire(sourceMessage: IncomingMessage | undefined): Promise<Task> {
    const tool = new CronManageTool(scheduler, sourceMessage)
    const result = await tool.execute({
      action: 'create',
      name: `job-${sourceMessage?.messageId ?? 'originless'}`,
      schedule: '*/5 * * * *',
      task: 'Run the report',
    })
    expect(result.is_error).toBe(false)
    const job = scheduler.getJob(JSON.parse(result.content).id)!
    return queue.createTaskFromCron(job.id, job.task, job.origin)
  }

  it('carries the target from cronManage through the job origin onto the cron task key', async () => {
    const taskA = await createAndFire(creatingMessage(CC_A, 'm-cron-a'))
    const taskB = await createAndFire(creatingMessage(CC_B, 'm-cron-b'))
    expect(resolveTaskSessionKey(taskA)).toBe('U1:slack:C1|cc=channels/cc-a:default')
    expect(resolveTaskSessionKey(taskB)).toBe('U1:slack:C1|cc=channels/cc-b:default')
    // The cron message carries the target alone: no providerIdentity, so the
    // identity gates stay off for cron turns, as at the base.
    expect(taskA.sourceMessage?.providerTarget).toEqual(CC_A)
    expect(taskA.sourceMessage?.providerIdentity).toBeUndefined()
  })

  it('a job created in a Teams post answered at the top level runs in the session of those posts', async () => {
    const post = TEAMS_CHANNEL_TOP_LEVEL_MESSAGE as unknown as IncomingMessage
    const task = await createAndFire(post)

    // The origin has no thread, so channel-reader posts the result at the top level.
    expect(scheduler.getJob(task.cronJobId!)!.origin).toEqual({
      channelType: 'teams',
      channelId: '19:channel-1@thread.tacv2',
      sender: 'teams-user-1',
      providerTarget: post.providerIdentity!.providerTarget,
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
    })
    expect(resolveTaskSessionKey(task)).toBe(
      'teams-user-1:teams:19:channel-1@thread.tacv2|cc=channels/teams-cc:default'
    )
    expect(resolveTaskSessionKey(task)).toBe(resolveCanonicalSessionKey(post))
  })

  it('a job created without a target runs in the base-key session; an origin-less job keeps system:cron:<id>', async () => {
    const baseTask = await createAndFire(creatingMessage(undefined, 'm-cron-base'))
    expect(resolveTaskSessionKey(baseTask)).toBe('U1:slack:C1:default')
    const originless = await createAndFire(undefined)
    expect(originless.sourceMessage).toBeUndefined()
    expect(resolveTaskSessionKey(originless)).toBe(`system:cron:${originless.cronJobId}:default`)
  })

  it("a job created during a cron turn of A's job keeps A's target and runs in A's session", async () => {
    const parent = await createAndFire(creatingMessage(CC_A, 'm-cron-parent'))
    // The cron turn's own message: top-level providerTarget, no providerIdentity.
    expect(parent.sourceMessage?.providerIdentity).toBeUndefined()
    expect(parent.sourceMessage?.providerTarget).toEqual(CC_A)
    const child = await createAndFire(parent.sourceMessage)
    expect(scheduler.getJob(child.cronJobId!)!.origin?.providerTarget).toEqual(CC_A)
    expect(resolveTaskSessionKey(child)).toBe(resolveTaskSessionKey(parent))
    expect(resolveTaskSessionKey(child)).toBe('U1:slack:C1|cc=channels/cc-a:default')
  })

  it('resolveCronTaskSessionKey strips the Teams messageid before the CC suffix', () => {
    const task: Task = {
      id: 'f',
      source: 'cron',
      cronJobId: 'job-f',
      sourceMessage: {
        sender: 'user-7',
        channelType: 'teams',
        channelId: '19:abc@thread.tacv2;messageid=1700',
        content: '',
        timestamp: '2026-12-05T10:00:00.000Z',
        messageId: 'm-4',
        hostRef: '',
        providerTarget: CC_A,
      },
      priority: 'normal',
      status: 'pending',
      conversationHistory: [],
      createdAt: new Date('2026-12-05T10:00:00.000Z'),
    }
    expect(serializeSessionKey(resolveCronTaskSessionKey(task))).toBe(
      'user-7:teams:19:abc@thread.tacv2|cc=channels/cc-a:default'
    )
  })
})

/**
 * What cron_manage tells the model about where a job came from. A job created
 * from Slack shows no sender id, no sender name and no channel id; the stored
 * job keeps them, its turns show the name, and its owner still finds it. Another
 * channel's job shows its ids.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CHANNEL_ID, SENDER_ID, slackMessage } from '../../../agent/__tests__/channelTurnHarness'
import { CronScheduler } from '../../../agent/cronScheduler'
import type { CronJob } from '../../../agent/types'
import { MessageQueue } from '../../../queue/messageQueue'
import type { IncomingMessage } from '../../../server'
import { CronManageTool } from '../cronManage'

const schedulers: CronScheduler[] = []
afterEach(() => {
  for (const scheduler of schedulers.splice(0)) scheduler.stop()
})

const PROVIDER_TARGET = {
  hostRef: 'host-a',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'slack-bot-a',
}

/** A message as channel-reader forwards it from Slack: with the provider identity it always has. */
function fromSlack(sender = SENDER_ID): IncomingMessage {
  const message = slackMessage({ sender })
  return {
    ...message,
    providerIdentity: {
      ...message.providerIdentity!,
      providerUserId: sender,
      providerTarget: PROVIDER_TARGET,
    },
  }
}

function fromTelegram(): IncomingMessage {
  return slackMessage({ channelType: 'telegram', providerIdentity: undefined })
}

function createScheduler(): CronScheduler {
  const queue = new MessageQueue()
  vi.spyOn(queue, 'enqueue').mockImplementation(() => true)
  const scheduler = new CronScheduler(queue)
  schedulers.push(scheduler)
  return scheduler
}

/** The outputs of create, get and list for one job, and the stored job. */
async function outputs(message: IncomingMessage) {
  const scheduler = createScheduler()
  const tool = new CronManageTool(scheduler, message)
  const texts: string[] = []
  const call = async (params: Record<string, unknown>) => {
    const result = await tool.execute(params)
    expect(result.is_error).toBe(false)
    texts.push(result.content)
    return JSON.parse(result.content)
  }
  const created = (await call({
    action: 'create',
    name: 'summary',
    schedule: '0 0 1 1 *',
    task: 'Post the summary',
  })) as CronJob
  const got = (await call({ action: 'get', jobId: created.id })) as CronJob
  const listed = (await call({ action: 'list' })) as CronJob[]
  expect(listed).toHaveLength(1)
  return {
    scheduler,
    texts,
    jobs: [created, got, listed[0]],
    stored: scheduler.getJob(created.id)!,
  }
}

const ORIGIN = { channelId: CHANNEL_ID, sender: SENDER_ID }

describe('cron_manage origin', () => {
  it('a job from Slack shows its channel type and no Slack id', async () => {
    const { texts, jobs, stored } = await outputs(fromSlack())
    for (const job of jobs) {
      expect(job.name).toBe('summary')
      expect(job.origin).toEqual({ channelType: 'slack', providerTarget: PROVIDER_TARGET })
    }
    for (const text of texts) {
      expect(text).not.toContain('U0SENDER')
      expect(text).not.toContain('C0CONTEXT')
    }
    expect(stored.origin).toEqual({
      channelType: 'slack',
      ...ORIGIN,
      providerTarget: PROVIDER_TARGET,
    })
  })

  it('a job keeps the name of its creator, for its turns and not for the output', async () => {
    const { texts, jobs, stored } = await outputs({ ...fromSlack(), senderName: 'Ana López' })
    for (const job of jobs) {
      expect(job.origin).toEqual({ channelType: 'slack', providerTarget: PROVIDER_TARGET })
    }
    for (const text of texts) expect(text).not.toContain('Ana')
    expect(stored.origin).toEqual({
      channelType: 'slack',
      ...ORIGIN,
      senderName: 'Ana López',
      providerTarget: PROVIDER_TARGET,
    })
  })

  it('a job created by a scheduled turn keeps the name of the first creator', async () => {
    const first = await outputs({ ...fromSlack(), senderName: 'Ana López' })
    const task = new MessageQueue().createTaskFromCron('job-1', 'Plan more', first.stored.origin)

    const second = await outputs(task.sourceMessage!)

    expect(second.stored.origin!.senderName).toBe('Ana López')
    expect(second.stored.origin).toEqual(first.stored.origin)
  })

  it('a job from Telegram shows them as before', async () => {
    const { jobs, stored } = await outputs(fromTelegram())
    for (const job of jobs) expect(job.origin).toEqual({ channelType: 'telegram', ...ORIGIN })
    expect(stored.origin).toEqual({ channelType: 'telegram', ...ORIGIN })
  })

  it('only the owner finds a job from Slack', async () => {
    const { scheduler, stored } = await outputs(fromSlack())
    const ask = (sender: string) =>
      new CronManageTool(scheduler, fromSlack(sender)).execute({
        action: 'get',
        jobId: stored.id,
      })
    expect((await ask('U0SENDER')).is_error).toBe(false)
    expect(await ask('U0MEMBER002')).toMatchObject({
      is_error: true,
      content: expect.stringContaining('Job not found'),
    })
  })
})

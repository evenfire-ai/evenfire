import { afterEach, describe, expect, it, vi } from 'vitest'
import { CronScheduler } from '../../../agent/cronScheduler'
import { sourceMessageForResume } from '../../../agent/sourceMessageForResume'
import { MessageQueue } from '../../../queue/messageQueue'
import type { IncomingMessage } from '../../../server'
import { CronManageTool } from '../cronManage'

const TENANT = 'fixture-tenant'
const TEAMS_SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const CHANNEL_ID = '19:channel-fixture@thread.tacv2;messageid=root-fixture-1'
const PROVIDER_CHANNEL_ID = '19:channel-fixture@thread.tacv2'
const SENDER = '29:1fixture-teams-user'
const PROVIDER_TARGET = {
  hostRef: 'agents/fixture-host',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'teams-channel',
}

function liveTeamsMessage(): IncomingMessage {
  return {
    channelType: 'teams',
    channelId: CHANNEL_ID,
    sender: SENDER,
    content: 'Schedule the fixture job',
    timestamp: '2026-12-16T10:00:00.000Z',
    messageId: 'teams-activity-fixture-1',
    hostRef: 'agents/fixture-host',
    providerIdentity: {
      medium: 'teams',
      providerUserId: SENDER,
      providerDirectoryUserId: '3f6a7c1e-2b4d-4f8a-9c0e-1a2b3c4d5e6f',
      providerWorkspaceId: TENANT,
      providerChannelId: PROVIDER_CHANNEL_ID,
      providerChannelType: 'channel',
      providerEventId: `teams:${TENANT}:${PROVIDER_CHANNEL_ID}:teams-activity-fixture-1`,
      serviceUrl: TEAMS_SERVICE_URL,
      providerTarget: PROVIDER_TARGET,
    },
  }
}

describe('CronManageTool — resumed Teams turn', () => {
  const schedulers: CronScheduler[] = []

  function trackedScheduler(): CronScheduler {
    const queue = new MessageQueue()
    vi.spyOn(queue, 'enqueue').mockImplementation(() => true)
    const scheduler = new CronScheduler(queue)
    schedulers.push(scheduler)
    return scheduler
  }

  afterEach(() => {
    for (const scheduler of schedulers.splice(0)) scheduler.stop()
    vi.restoreAllMocks()
  })

  it('a cron job created in a turn resumed after a restart stores the Teams conversation without its service address', async () => {
    const live = liveTeamsMessage()
    expect(live.providerIdentity?.serviceUrl).toBe(TEAMS_SERVICE_URL)

    const row = JSON.parse(JSON.stringify(sourceMessageForResume(live))) as IncomingMessage

    expect(row.providerIdentity?.providerTarget).toEqual(PROVIDER_TARGET)
    expect(JSON.stringify(row)).not.toContain(TEAMS_SERVICE_URL)

    const scheduler = trackedScheduler()
    const tool = new CronManageTool(scheduler, row)
    const result = await tool.execute({
      action: 'create',
      name: 'fixture-resume-job',
      schedule: '0 0 1 1 *',
      task: 'fixture task',
    })

    expect(result.is_error).toBe(false)
    const id = (JSON.parse(result.content) as { id: string }).id
    expect(scheduler.getJob(id)?.origin).toEqual({
      channelType: 'teams',
      channelId: CHANNEL_ID,
      sender: SENDER,
      providerTarget: PROVIDER_TARGET,
    })
    expect(scheduler.getJob(id)?.origin).not.toHaveProperty('serviceUrl')
  })
})

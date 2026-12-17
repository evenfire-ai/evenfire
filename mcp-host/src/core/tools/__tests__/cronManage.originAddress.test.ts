/**
 * X14 (S18 Host part) and X29 (S25) — a Teams turn's address is stored on a
 * scheduled job's origin, and the cron_manage create/list/get outputs return
 * the origin without it. A later tool of the same turn that needs approval
 * stores the completed cron_manage result in the approval snapshot, where the
 * address must not appear either.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CronScheduler } from '../../../agent/cronScheduler'
import { makeFakeConversation } from '../../../core/conversation/__testing__/makeFakeConversation'
import { UnifiedApprovalGateController } from '../../../core/extensions/mcpApprovalGateController'
import type { ReasoningPort, Tool } from '../../../core/interfaces'
import { SimpleEventEmitter } from '../../../core/orchestration/eventEmitter'
import { buildLoopConfig } from '../../../core/orchestration/loopConfig'
import { runToolUseLoop } from '../../../core/orchestration/toolUseLoop'
import { BasicSafety } from '../../../core/safety/safety'
import type { ToolOutput } from '../../../core/types'
import type { RespondResult } from '../../../core/types'
import { MessageQueue } from '../../../queue/messageQueue'
import type { IncomingMessage } from '../../../server'
import { CronManageTool } from '../cronManage'

const TEAMS_SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const TEAMS_DIRECTORY_USER_ID = '3f6a7c1e-2b4d-4f8a-9c0e-1a2b3c4d5e6f'
const TEAMS_TENANT_ID = '8a7b6c5d-4e3f-4a2b-9c1d-0e9f8a7b6c5d'
const TEAMS_CHANNEL_ID = '19:fixture-channel@thread.tacv2'
const TEAMS_SENDER = 'fixture-sender'

function teamsSourceMessage(serviceUrl?: string): IncomingMessage {
  return {
    content: 'Schedule the fixture job',
    channelType: 'teams',
    channelId: TEAMS_CHANNEL_ID,
    sender: TEAMS_SENDER,
    timestamp: '2026-12-16T10:00:00.000Z',
    messageId: 'activity-fixture-1',
    hostRef: 'agents/fixture-host',
    providerIdentity: {
      medium: 'teams',
      providerUserId: TEAMS_SENDER,
      providerDirectoryUserId: TEAMS_DIRECTORY_USER_ID,
      providerWorkspaceId: TEAMS_TENANT_ID,
      providerChannelId: TEAMS_CHANNEL_ID,
      providerChannelType: 'channel',
      providerEventId: 'teams:fixture-activity-1',
      ...(serviceUrl !== undefined ? { serviceUrl } : {}),
    },
  }
}

function createScheduler(): { scheduler: CronScheduler; queue: MessageQueue } {
  const queue = new MessageQueue()
  vi.spyOn(queue, 'enqueue').mockImplementation(() => true)
  return { scheduler: new CronScheduler(queue), queue }
}

const OWNED_ORIGIN = {
  channelType: 'teams',
  channelId: TEAMS_CHANNEL_ID,
  sender: TEAMS_SENDER,
}

describe('cron_manage origin address (X14/X29, S25)', () => {
  const schedulers: CronScheduler[] = []

  function trackedScheduler(): CronScheduler {
    const { scheduler } = createScheduler()
    schedulers.push(scheduler)
    return scheduler
  }

  afterEach(() => {
    for (const scheduler of schedulers.splice(0)) scheduler.stop()
    vi.restoreAllMocks()
  })

  it('stores the Teams address on the created job origin and strips it from the create output', async () => {
    const scheduler = trackedScheduler()
    const tool = new CronManageTool(scheduler, teamsSourceMessage(TEAMS_SERVICE_URL))

    const result = await tool.execute({
      action: 'create',
      name: 'fixture-job',
      schedule: '0 0 1 1 *',
      task: 'fixture task',
    })

    expect(result.is_error).toBe(false)
    const output = JSON.parse(result.content) as {
      id: string
      origin?: Record<string, unknown>
    }
    expect(output.origin).toMatchObject(OWNED_ORIGIN)
    expect(output.origin).not.toHaveProperty('serviceUrl')
    expect(JSON.stringify(output)).not.toContain(TEAMS_SERVICE_URL)
    // Witness: the stored job keeps the address.
    expect(scheduler.getJob(output.id)?.origin).toMatchObject({
      ...OWNED_ORIGIN,
      serviceUrl: TEAMS_SERVICE_URL,
    })
  })

  it('stores the Teams address on the created job origin and strips it from the list output', async () => {
    const scheduler = trackedScheduler()
    const tool = new CronManageTool(scheduler, teamsSourceMessage(TEAMS_SERVICE_URL))
    const created = await tool.execute({
      action: 'create',
      name: 'fixture-list-job',
      schedule: '0 0 1 1 *',
      task: 'fixture task',
    })
    expect(created.is_error).toBe(false)
    const jobId = (JSON.parse(created.content) as { id: string }).id

    const list = await tool.execute({ action: 'list' })

    expect(list.is_error).toBe(false)
    const jobs = JSON.parse(list.content) as Array<{ id: string; origin?: Record<string, unknown> }>
    expect(jobs).toHaveLength(1)
    expect(jobs[0]!.id).toBe(jobId)
    expect(jobs[0]!.origin).toMatchObject(OWNED_ORIGIN)
    expect(jobs[0]!.origin).not.toHaveProperty('serviceUrl')
    expect(list.content).not.toContain(TEAMS_SERVICE_URL)
    expect(scheduler.getJob(jobId)?.origin?.serviceUrl).toBe(TEAMS_SERVICE_URL)
  })

  it('stores the Teams address on the created job origin and strips it from the get output', async () => {
    const scheduler = trackedScheduler()
    const tool = new CronManageTool(scheduler, teamsSourceMessage(TEAMS_SERVICE_URL))
    const created = await tool.execute({
      action: 'create',
      name: 'fixture-get-job',
      schedule: '0 0 1 1 *',
      task: 'fixture task',
    })
    expect(created.is_error).toBe(false)
    const jobId = (JSON.parse(created.content) as { id: string }).id

    const got = await tool.execute({ action: 'get', jobId })

    expect(got.is_error).toBe(false)
    const output = JSON.parse(got.content) as { origin?: Record<string, unknown> }
    expect(output.origin).toMatchObject(OWNED_ORIGIN)
    expect(output.origin).not.toHaveProperty('serviceUrl')
    expect(got.content).not.toContain(TEAMS_SERVICE_URL)
    expect(scheduler.getJob(jobId)?.origin?.serviceUrl).toBe(TEAMS_SERVICE_URL)
  })

  it('returns the inputs-based delete, enable, disable and trigger outputs unchanged', async () => {
    const scheduler = trackedScheduler()
    const tool = new CronManageTool(scheduler, teamsSourceMessage(TEAMS_SERVICE_URL))
    const created = await tool.execute({
      action: 'create',
      name: 'fixture-manage-job',
      schedule: '0 0 1 1 *',
      task: 'fixture task',
    })
    expect(created.is_error).toBe(false)
    const jobId = (JSON.parse(created.content) as { id: string }).id

    const disable = await tool.execute({ action: 'disable', jobId })
    expect(disable.is_error).toBe(false)
    expect(JSON.parse(disable.content)).toEqual({ jobId, enabled: false })

    const enable = await tool.execute({ action: 'enable', jobId })
    expect(enable.is_error).toBe(false)
    expect(JSON.parse(enable.content)).toEqual({ jobId, enabled: true })

    const trigger = await tool.execute({ action: 'trigger', jobId })
    expect(trigger.is_error).toBe(false)
    const triggered = JSON.parse(trigger.content) as {
      triggered: boolean
      jobId: string
      taskId: string
    }
    expect(triggered).toMatchObject({ triggered: true, jobId })
    expect(triggered.taskId).toEqual(expect.any(String))
    expect(trigger.content).not.toContain(TEAMS_SERVICE_URL)

    const deleted = await tool.execute({ action: 'delete', jobId })
    expect(deleted.is_error).toBe(false)
    expect(JSON.parse(deleted.content)).toEqual({ deleted: true, jobId })
    expect(scheduler.getJob(jobId)).toBeNull()
  })

  it('leaves the origin without an address when the turn has none', async () => {
    const scheduler = trackedScheduler()
    const tool = new CronManageTool(scheduler, teamsSourceMessage())

    const created = await tool.execute({
      action: 'create',
      name: 'fixture-no-address-job',
      schedule: '0 0 1 1 *',
      task: 'fixture task',
    })

    expect(created.is_error).toBe(false)
    const jobId = (JSON.parse(created.content) as { id: string }).id
    expect(scheduler.getJob(jobId)?.origin).toEqual(OWNED_ORIGIN)
  })

  it('keeps the address out of a suspended later tool approval snapshot in the same turn', async () => {
    const scheduler = trackedScheduler()
    const cronTool = new CronManageTool(scheduler, teamsSourceMessage(TEAMS_SERVICE_URL))
    const approvalTool: Tool = {
      name: () => 'fixture_approval_tool',
      description: () => 'Fixture tool that requires approval',
      parametersSchema: () => ({ type: 'object', properties: {} }),
      execute: vi.fn(
        async (): Promise<ToolOutput> => ({
          content: 'fixture approval tool result',
          duration_ms: 1,
          is_error: false,
        })
      ),
      requiresSanitization: () => false,
      requiresApproval: () => true,
    }
    const tools = [cronTool, approvalTool]
    const registry = {
      get: (name: string) => tools.find(tool => tool.name() === name) ?? null,
      listDefinitions: () =>
        tools.map(tool => ({
          name: tool.name(),
          description: tool.description(),
          parameters: tool.parametersSchema(),
        })),
      register: vi.fn(),
    }
    const reasoning: ReasoningPort = {
      respondWithTools: vi.fn(
        async (): Promise<RespondResult> => ({
          type: 'tool_calls',
          calls: [
            {
              id: 'tc_cron_create',
              name: 'cron_manage',
              arguments: {
                action: 'create',
                name: 'fixture-approval-job',
                schedule: '0 0 1 1 *',
                task: 'fixture task',
              },
            },
            {
              id: 'tc_needs_approval',
              name: 'fixture_approval_tool',
              arguments: {},
            },
          ],
        })
      ),
      continueWithToolResults: vi.fn(
        async (): Promise<RespondResult> => ({
          type: 'text',
          content: 'unreachable while suspended',
        })
      ),
    }
    const loopController = new UnifiedApprovalGateController(registry, {
      defaultPolicy: 'channel_users',
      channels: {},
      tools: { cron_manage: false },
    })
    const config = buildLoopConfig({
      reasoning,
      toolRegistry: registry,
      safety: new BasicSafety(),
      events: new SimpleEventEmitter(),
      conversation: makeFakeConversation(),
      loopController,
    })

    const result = await runToolUseLoop(config, [
      { role: 'user', content: 'Schedule the fixture job and then ask for approval' },
    ])

    expect(result.type).toBe('need_approval')
    if (result.type !== 'need_approval') throw new Error('expected need_approval')
    // Witness: the cron_manage tool ran before the later tool suspended.
    const jobs = scheduler.getAllJobs()
    expect(jobs).toHaveLength(1)
    const job = jobs[0]!
    expect(job.origin).toMatchObject({ ...OWNED_ORIGIN, serviceUrl: TEAMS_SERVICE_URL })
    expect(result.approval.tool_name).toBe('fixture_approval_tool')
    expect(result.approval.context_snapshot.length).toBeGreaterThan(0)
    expect(result.approval.completed_results?.length).toBeGreaterThan(0)
    const completed = result.approval.completed_results ?? []
    expect(completed.some(entry => entry.name === 'cron_manage')).toBe(true)
    expect(JSON.stringify(completed)).toContain(job.id)
    expect(JSON.stringify(result.approval.context_snapshot)).not.toContain(TEAMS_SERVICE_URL)
    expect(JSON.stringify(completed)).not.toContain(TEAMS_SERVICE_URL)
  })
})

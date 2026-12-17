/**
 * X27 (S24) — every log line of the cron dispatch path that used to carry the
 * free-text job name names the job id instead, through the service logger.
 * The stored result still carries `cronJobName` for the result readers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { logger } from '../../logger'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task } from '../../queue/types'
import { type PendingCronResult, wireCronDispatch } from '../cronDispatch'
import { CronScheduler } from '../cronScheduler'

type CapturedLog = {
  level: 'debug' | 'info' | 'warn' | 'error'
  fields: Record<string, unknown>
  msg: string
}

const EMAIL_JOB_NAME = 'scheduled.fixture@example.test'
const ORIGIN = {
  channelType: 'teams' as const,
  channelId: '19:fixture-channel@thread.tacv2',
  sender: 'fixture-sender',
  serviceUrl: 'https://smba.trafficmanager.net/amer/',
}

describe('cron dispatch logs name the job id (X27)', () => {
  let scheduler: CronScheduler
  let stored: Map<string, PendingCronResult>
  let lines: CapturedLog[]
  let task: Task
  let jobId: string
  let spies: Array<{ mockRestore(): void }>

  beforeEach(() => {
    lines = []
    spies = []
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      spies.push(
        vi
          .spyOn(logger, level)
          .mockImplementation((fields: Record<string, unknown>, msg: string) => {
            lines.push({ level, fields, msg })
          })
      )
    }
    const queue = new MessageQueue()
    queue.setLifecycle(new TaskLifecycle())
    scheduler = new CronScheduler(queue)
    stored = new Map()
    wireCronDispatch(scheduler, {
      sessionProcessor: null,
      pendingCronResults: stored,
      sanitizeAttachments: attachments => attachments,
    })
    const tasks: Task[] = []
    scheduler.on('cron:triggered', ({ task: fired }: { task: Task }) => {
      tasks.push(fired)
    })
    const job = scheduler.createJob(EMAIL_JOB_NAME, '0 * * * *', 'write it', undefined, ORIGIN)!
    jobId = job.id
    lines.length = 0
    const fired = scheduler.triggerJob(job.id)!
    expect(tasks).toHaveLength(1)
    task = fired
  })

  afterEach(() => {
    scheduler.stop()
    for (const spy of spies) spy.mockRestore()
  })

  function expectJobIdLines(reset = true): CapturedLog[] {
    const captured = [...lines]
    expect(captured.length).toBeGreaterThan(0)
    for (const line of captured) {
      expect(JSON.stringify({ fields: line.fields, msg: line.msg })).not.toContain(EMAIL_JOB_NAME)
    }
    const jobLines = captured.filter(
      line => line.fields.component === 'Cron' || line.fields.component === 'CronDispatch'
    )
    expect(jobLines.length).toBeGreaterThan(0)
    for (const line of jobLines) {
      expect(line.fields.jobId).toBe(jobId)
    }
    if (reset) lines.length = 0
    return jobLines
  }

  it('names the job id when a cron task runs with no session processor', () => {
    const captured = expectJobIdLines()
    expect(
      captured.filter(
        line => line.msg === 'sessionProcessor unavailable — cron task was NOT dispatched'
      )
    ).toHaveLength(1)
    expect(captured.filter(line => line.msg === 'Executing job')).toHaveLength(1)
  })

  it('names the job id when the result is stored and keeps cronJobName in the stored result', async () => {
    expectJobIdLines()
    await task.responseCallback!({ response: 'The report is ready.' })

    const captured = expectJobIdLines()
    expect(captured.filter(line => line.msg === 'Cron result stored for delivery')).toHaveLength(1)
    const result = stored.get(task.id)!
    expect(result.cronJobName).toBe(EMAIL_JOB_NAME)
    expect(result.cronJobId).toBe(jobId)
    expect(result.origin).toEqual(ORIGIN)
    expect(result.response).toBe('The report is ready.')
  })

  it('names the job id when a scheduled task fails', async () => {
    expectJobIdLines()
    await task.responseCallback!({
      error: {
        code: 'LLM_API_CALL_FAILED',
        message: 'fixture upstream failure',
        retryable: true,
        provider: 'openai',
      },
    })

    const captured = expectJobIdLines()
    expect(captured.filter(line => line.msg === 'Scheduled task failed')).toHaveLength(1)
    expect(captured.filter(line => line.msg === 'Cron result stored for delivery')).toHaveLength(1)
    expect(stored.get(task.id)?.cronJobName).toBe(EMAIL_JOB_NAME)
  })
})

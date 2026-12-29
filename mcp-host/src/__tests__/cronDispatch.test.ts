import { afterEach, describe, expect, it, vi } from 'vitest'
import { type PendingCronResult, wireCronDispatch } from '../agent/cronDispatch'
import { CronScheduler } from '../agent/cronScheduler'
import { TaskLifecycle } from '../lifecycle/taskLifecycle'
import { logger } from '../logger'
import { MessageQueue } from '../queue/messageQueue'
import type { Task, TaskError } from '../queue/types'

const origin = { channelType: 'slack' as const, channelId: 'C123', sender: 'U123' }
const HOST_MESSAGE = 'upstream api.internal.example refused model xyz: quota row 42'

function fireScheduledTask() {
  const queue = new MessageQueue()
  queue.setLifecycle(new TaskLifecycle())
  const scheduler = new CronScheduler(queue)
  const stored = new Map<string, PendingCronResult>()
  const tasks: Task[] = []
  wireCronDispatch(scheduler, {
    sessionProcessor: null,
    pendingCronResults: stored,
    sanitizeAttachments: attachments => attachments,
  })
  scheduler.on('cron:triggered', ({ task }: { task: Task }) => {
    tasks.push(task)
  })
  const job = scheduler.createJob('daily report', '0 * * * *', 'write it', 'U123', origin)!
  scheduler.triggerJob(job.id)
  scheduler.stop()
  expect(tasks).toHaveLength(1)
  return { job, task: tasks[0]!, stored }
}

function taskError(retryable: boolean): TaskError {
  return { code: 'LLM_API_CALL_FAILED', message: HOST_MESSAGE, retryable, provider: 'openai' }
}

describe('the stored result of a scheduled task', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([
    {
      retryable: true,
      text: "⚠️ A scheduled task couldn't finish because of a temporary problem.",
    },
    {
      retryable: false,
      text: "⚠️ A scheduled task couldn't finish. If it keeps happening, contact your admin.",
    },
  ])(
    'is a fixed text, with the Host message only in the log, when the failure has retryable=$retryable',
    async ({ retryable, text }) => {
      const errorLog = vi.spyOn(logger, 'error')
      const { job, task, stored } = fireScheduledTask()

      await task.responseCallback!({ error: taskError(retryable) })

      const result = stored.get(task.id)
      expect(result).toMatchObject({ origin, cronJobId: job.id, status: 'completed' })
      expect(result!.response).toBe(text)
      expect(JSON.stringify(result)).not.toContain(HOST_MESSAGE)
      expect(errorLog).toHaveBeenCalledWith(
        {
          component: 'CronDispatch',
          taskId: task.id,
          jobId: job.id,
          errorCode: 'LLM_API_CALL_FAILED',
          errorMessage: HOST_MESSAGE,
        },
        'Scheduled task failed'
      )
    }
  )

  it('is the answer, with no failure logged, when the task finished', async () => {
    const errorLog = vi.spyOn(logger, 'error')
    const { task, stored } = fireScheduledTask()

    await task.responseCallback!({ response: 'The report is ready.' })

    expect(stored.get(task.id)!.response).toBe('The report is ready.')
    expect(errorLog).not.toHaveBeenCalledWith(expect.anything(), 'Scheduled task failed')
  })
})

/**
 * The attachments of an answer that was delivered. When their send fails the
 * user is told once, the answer is not delivered again, and the run ends.
 *
 * Mocks only at the boundary: the Host client, the progress stream factory and
 * the channel adapter.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Attachment } from '../src/types'
import {
  type ChannelReaderClass,
  type ChannelType,
  type HostAnswer,
  TASK_ID,
  completedAnswer,
  startRun,
  streams,
} from './approvalRunHarness'

vi.mock('../src/progressClient', async () => {
  const harness = await import('./approvalRunHarness')
  return { createProgressStream: harness.fakeCreateProgressStream }
})

let ChannelReader: ChannelReaderClass

beforeAll(async () => {
  process.env.CLERUM_DEV_MODE = 'true'
  ;({ ChannelReader } = await import('../src/main'))
})

const POLL = 2_000
const ANSWER = 'The report is ready'
const ATTACHMENTS_FAILED = 'Generated document attachments could not be delivered.'
const ATTACHMENT: Attachment = {
  id: 'artifact-1',
  kind: 'file',
  mimeType: 'application/pdf',
  encoding: 'base64',
  dataBase64: 'JVBERi0xLjQK',
  filename: 'result.pdf',
}

describe.each(['slack', 'teams', 'telegram'] as const)(
  'the attachments of a delivered answer on %s',
  channelType => {
    let errors: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      vi.useFakeTimers()
      errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.spyOn(console, 'log').mockImplementation(() => undefined)
    })

    afterEach(() => {
      streams.length = 0
      vi.clearAllTimers()
      vi.useRealTimers()
      vi.restoreAllMocks()
    })

    function logged(msg: string): Array<Record<string, unknown>> {
      return errors.mock.calls
        .map(call => call[0])
        .filter((line): line is string => typeof line === 'string' && line.startsWith('{'))
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(line => line.msg === msg)
    }

    /** A run whose answer carries an attachment; `refused` sends reject. */
    async function runWithAttachment(
      type: ChannelType,
      refused: (content: string, attachments: unknown) => string | undefined
    ) {
      const run = await startRun(ChannelReader, { channelType: type })
      const send = vi.mocked(run.fake.adapter.sendMessage)
      const original = send.getMockImplementation()
      if (!original) throw new Error('the fake adapter has no sendMessage implementation')
      const posts: Array<{ content: string; upload: boolean; runId?: string; edits: number }> = []
      send.mockImplementation(async (channelId, content, replyTo, attachments, options) => {
        const upload = Boolean(attachments?.length)
        posts.push({ content, upload, runId: options?.runId, edits: run.fake.applied.length })
        const reason = refused(content, attachments)
        if (reason) throw new Error(reason)
        return original(channelId, content, replyTo, attachments, options)
      })
      run.host.answer = (): HostAnswer =>
        ({ ...completedAnswer(ANSWER), attachments: [ATTACHMENT] }) as HostAnswer
      await vi.advanceTimersByTimeAsync(POLL)
      return { run, posts }
    }

    it('that fail are reported once and the answer stays delivered', async () => {
      const { run, posts } = await runWithAttachment(channelType, (_content, attachments) =>
        attachments ? 'upload refused' : undefined
      )

      // The answer was on the status message before the attachment send.
      expect(run.fake.editTexts()).toEqual([ANSWER])
      expect(posts).toEqual([
        { content: '', upload: true, runId: TASK_ID, edits: 1 },
        { content: ATTACHMENTS_FAILED, upload: false, runId: TASK_ID, edits: 1 },
      ])
      expect(logged('attachment_delivery_failed')).toEqual([
        expect.objectContaining({ taskId: TASK_ID, message: 'upload refused' }),
      ])
      expect(logged('result_poll_failed')).toEqual([])
      expect(run.stream.closed).toBe(true)

      await vi.advanceTimersByTimeAsync(5 * POLL)
      expect(run.host.reads).toBe(1)
      expect(run.fake.edits).toHaveLength(1)
      expect(posts).toHaveLength(2)
    })

    it('end the run as delivered when the report cannot be posted either', async () => {
      const { run, posts } = await runWithAttachment(channelType, (_content, attachments) =>
        attachments ? 'upload refused' : 'post refused'
      )

      expect(run.fake.editTexts()).toEqual([ANSWER])
      expect(posts.map(post => post.content)).toEqual(['', ATTACHMENTS_FAILED])
      expect(logged('attachment_failure_notice_failed')).toEqual([
        expect.objectContaining({ taskId: TASK_ID, message: 'post refused' }),
      ])
      expect(logged('result_poll_failed')).toEqual([])
      expect(run.stream.closed).toBe(true)

      await vi.advanceTimersByTimeAsync(5 * POLL)
      expect(run.host.reads).toBe(1)
      expect(posts).toHaveLength(2)
    })

    it('that are sent add no text', async () => {
      const { run, posts } = await runWithAttachment(channelType, () => undefined)

      expect(run.fake.editTexts()).toEqual([ANSWER])
      expect(posts.map(post => post.upload)).toEqual([true])
      expect(logged('attachment_delivery_failed')).toEqual([])
    })
  }
)

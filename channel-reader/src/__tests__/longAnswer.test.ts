/**
 * Long texts on Telegram and Teams, from the real reader through the real
 * adapters: a run's answer, a refused piece, and the other senders of a text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REST_NOT_SENT_NOTICE } from '../channels/textPieces'
import { ChannelReader } from '../main'
import type { NotificationDelivery } from '../notificationDeliveryClient'
import {
  CHAT,
  type LongTextMedium,
  type ProviderCall,
  QUESTION,
  TEAMS_CHANNEL,
  completed,
  logged,
  provider,
  readerWith,
  refuse,
} from '../testSupport/providerHarness'
import type { Attachment, ProgressStep } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = 'test-host'
  process.env.CLERUM_TELEGRAM_STARTUP_STABILITY_MS = '0'
  process.env.CLERUM_TELEGRAM_SHUTDOWN_GRACE_MS = '0'
})
vi.mock('grammy', async () => (await import('../testSupport/providerHarness')).fakeGrammy())
vi.mock('../progressClient', async () =>
  (await import('../testSupport/providerHarness')).fakeProgressClient()
)

const MEDIA: LongTextMedium[] = ['telegram', 'teams']
const LIMIT: Record<LongTextMedium, number> = { telegram: 4_096, teams: 26_000 }
const PROCESSING = '⏳ Processing your request...'
const POINTER = 'The answer is in the following message.'
const POLL = 2_000

const STEP: ProgressStep = {
  toolCallId: 'call-1',
  toolName: 'shell_exec',
  displayName: 'Shell',
  intentSummary: 'list the files',
  iteration: 1,
  stepIndex: 0,
  totalSteps: 1,
  state: 'completed',
} as ProgressStep

/** Numbered words, so a lost, repeated or reordered piece changes the text. */
function longText(length: number): string {
  let text = ''
  for (let word = 1; text.length < length; word += 1) text += `${word} `
  return text.slice(0, length).trimEnd().padEnd(length, 'x')
}

const words = (texts: string[]): string => texts.join(' ').replace(/\s+/g, ' ')
const texts = (calls: ProviderCall[]): string[] => calls.map(call => call.text)

let errors: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'))
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** Refuse the calls that `which` picks; `n` is the position of the call, from 0. */
function refuseWhen(which: (call: ProviderCall, n: number) => boolean): void {
  provider.answer = call =>
    which(call, provider.calls.indexOf(call)) ? refuse() : Promise.resolve()
}

describe.each(MEDIA)('run: a long %s answer', medium => {
  const limit = LIMIT[medium]
  const answer = longText(Math.round(limit * 2.5))

  async function finished(response: string, steps: ProgressStep[] = []) {
    const h = await readerWith(ChannelReader, medium)
    const stream = await h.startRun()
    stream.steps.push(...steps)
    h.host.answer = () => completed(response)
    await stream.onTerminal({ taskId: 'task-1', status: 'completed' })
    return h
  }

  it.each([
    ['no tools used', []],
    ['tools used', [STEP]],
  ])(
    'is posted whole, in order, and the status message points to it (%s)',
    async (_name, steps) => {
      await finished(answer, steps)

      const [status, ...pieces] = provider.posts()
      expect(status!.text).toBe(PROCESSING)
      expect(pieces).toHaveLength(3)
      expect(words(texts(pieces))).toBe(answer)
      for (const piece of pieces) {
        expect(piece.text.length).toBeLessThanOrEqual(limit)
        expect(piece).toMatchObject({ conversation: CHAT[medium], message: QUESTION[medium] })
      }
      expect(provider.maxOpenPosts).toBe(1)
      expect(texts(provider.edits())).toEqual([POINTER])

      await vi.advanceTimersByTimeAsync(60_000)
      expect(provider.calls).toHaveLength(5)
    }
  )

  it.each([
    ['tools used', [STEP]],
    ['no tools used', []],
  ])('one that fits is the only edit, whole (%s)', async (_name, steps) => {
    for (const length of [4_092, 4_093, 4_096, ...(medium === 'teams' ? [4_097, 26_000] : [])]) {
      const response = longText(length)
      await finished(response, steps)
      expect(texts(provider.posts())).toEqual([PROCESSING])
      expect(texts(provider.edits())).toEqual([response])
    }
  })

  it('without a status message is posted whole and edits nothing', async () => {
    const h = await readerWith(ChannelReader, medium)
    refuseWhen((_call, n) => n === 0)
    const stream = await h.startRun()
    h.host.answer = () => completed(answer)
    await stream.onTerminal({ taskId: 'task-1', status: 'completed' })

    expect(words(texts(provider.posts().slice(1)))).toBe(answer)
    expect(provider.maxOpenPosts).toBe(1)
    expect(provider.edits()).toEqual([])
  })
})

describe.each(MEDIA)('refused posts of a long %s answer', medium => {
  const answer = longText(Math.round(LIMIT[medium] * 2.5))

  /** The run of `answer` with the refusals of `which`, one minute after it ended. */
  async function run(which: (call: ProviderCall, n: number) => boolean) {
    const h = await readerWith(ChannelReader, medium)
    const stream = await h.startRun()
    refuseWhen(which)
    h.host.answer = () => completed(answer)
    await stream.onTerminal({ taskId: 'task-1', status: 'completed' })
    const atTheEnd = provider.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    return { h, atTheEnd }
  }

  it('the first: nothing was shown, so the next poll posts the whole answer', async () => {
    const { atTheEnd } = await run((_call, n) => n === 1)

    const pieces = provider.posts().slice(1)
    expect(pieces.map(call => call.outcome)).toEqual([
      'refused',
      'accepted',
      'accepted',
      'accepted',
    ])
    expect(words(texts(pieces.slice(1)))).toBe(answer)
    expect(texts(provider.posts())).not.toContain(REST_NOT_SENT_NOTICE)
    expect(texts(provider.edits()).at(-1)).toBe(POINTER)
    expect(atTheEnd).toBeLessThan(provider.calls.length)
  })

  it.each([2, 3])('piece %i: the notice follows, and nothing is sent again', async position => {
    const { atTheEnd } = await run((_call, n) => n === position)

    const posts = provider.posts().slice(1)
    expect(posts).toHaveLength(position + 1)
    expect(posts.at(-1)).toMatchObject({
      text: REST_NOT_SENT_NOTICE,
      conversation: CHAT[medium],
      message: QUESTION[medium],
      outcome: 'accepted',
    })
    expect(answer.startsWith(posts[0]!.text)).toBe(true)
    expect(new Set(texts(posts)).size).toBe(posts.length)
    expect(texts(provider.edits())).toEqual([POINTER])
    expect(provider.calls).toHaveLength(atTheEnd)
    expect(logged(errors, 'message_incomplete')).toMatchObject([
      { channelType: medium, piecesSent: position - 1, piecesTotal: 3 },
    ])
  })

  it('piece 2 and the notice: the run ends all the same', async () => {
    const { atTheEnd } = await run((_call, n) => n === 2 || n === 3)

    expect(provider.posts().map(call => call.outcome)).toEqual([
      'accepted',
      'accepted',
      'refused',
      'refused',
    ])
    expect(texts(provider.edits())).toEqual([POINTER])
    expect(logged(errors, 'message_incomplete')).toHaveLength(1)
    expect(logged(errors, 'message_incomplete_notice_failed')).toHaveLength(1)
    expect(provider.calls).toHaveLength(atTheEnd)
  })

  it('the pointer: the answer was posted, so the run ends', async () => {
    const { atTheEnd } = await run(call => call.kind === 'edit')

    expect(provider.edits().map(call => call.outcome)).toEqual(['refused'])
    expect(words(texts(provider.posts().slice(1)))).toBe(answer)
    expect(logged(errors, 'status_edit_failed')).toHaveLength(1)
    expect(provider.calls).toHaveLength(atTheEnd)
  })

  it('after the adapter is replaced between two pieces, no piece is sent again', async () => {
    const h = await readerWith(ChannelReader, medium)
    const stream = await h.startRun()
    provider.answer = async call => {
      if (provider.calls.indexOf(call) === 1) await h.adapter.disconnect()
      if (provider.calls.indexOf(call) > 1) await refuse()
    }
    h.host.answer = () => completed(answer)
    const ending = stream.onTerminal({ taskId: 'task-1', status: 'completed' })
    await vi.advanceTimersByTimeAsync(60_000)
    await ending

    const accepted = provider.posts().filter(call => call.outcome === 'accepted')
    expect(accepted).toHaveLength(2)
    expect(answer.startsWith(accepted[1]!.text)).toBe(true)
    expect(logged(errors, 'message_incomplete')).toHaveLength(1)
    const attempts = provider.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(provider.calls).toHaveLength(attempts)
  })
})

it('a long teams answer keeps a code block that fits in one message whole', async () => {
  const code = `\`\`\`py\n${'    call()\n'.repeat(600)}\`\`\``
  const h = await readerWith(ChannelReader, 'teams')
  await h.reader.sendReply(h.message, `${longText(24_000)}\n${code}\nDone.`)

  expect(texts(provider.posts())).toEqual([`${longText(24_000)}\n`, `${code}\nDone.`])
})

it('a long telegram answer to a deleted question is posted whole, once, without the quote', async () => {
  const answer = longText(10_000)
  const h = await readerWith(ChannelReader, 'telegram')
  const stream = await h.startRun()
  provider.deleted.add(QUESTION.telegram)
  h.host.answer = () => completed(answer)
  await stream.onTerminal({ taskId: 'task-1', status: 'completed' })
  await vi.advanceTimersByTimeAsync(60_000)

  const [status, ...pieces] = provider.posts()
  expect(status!.message).toBe(QUESTION.telegram)
  expect(pieces.map(({ outcome, message }) => ({ outcome, message }))).toEqual(
    Array(3).fill({ outcome: 'accepted', message: undefined })
  )
  expect(words(texts(pieces))).toBe(answer)
  expect(texts(provider.edits())).toEqual([POINTER])
})

describe.each(MEDIA)('other senders of a long %s text', medium => {
  const text = longText(Math.round(LIMIT[medium] * 2.5))
  const noPlace = medium === 'telegram' ? {} : { conversation: CHAT.teams }

  it('an answer without a task and a workflow result are posted whole, in order', async () => {
    const h = await readerWith(ChannelReader, medium, {
      rpc: {
        sendMessage: vi.fn(async () => completed(text)),
        downloadWorkflowResultByRun: vi.fn(async () => completed(text)),
      },
    })
    for (const send of [
      () => h.inside.handleMessageWithProgress(h.message, h.adapter, undefined),
      () => h.inside.deliverProviderWorkflowResult(h.message, 'run-1'),
    ]) {
      const before = provider.calls.length
      await send()
      const pieces = provider.calls.slice(before)
      expect(pieces).toHaveLength(3)
      expect(words(texts(pieces))).toBe(text)
      expect(pieces.every(piece => piece.message === QUESTION[medium])).toBe(true)
    }
    expect(provider.maxOpenPosts).toBe(1)
  })

  it('a scheduled result is posted whole; with a refused later piece it is not sent again', async () => {
    const h = await readerWith(ChannelReader, medium)
    h.rpc.getCronResults.mockResolvedValueOnce([h.scheduled(text)])
    await h.inside.pollCronResults()
    expect(words(texts(provider.posts()))).toBe(text)
    expect(provider.maxOpenPosts).toBe(1)
    expect(h.rpc.acknowledgeCronResult).toHaveBeenCalledTimes(1)

    const before = provider.calls.length
    refuseWhen((_call, n) => n === before + 1)
    h.rpc.getCronResults.mockImplementation(async () =>
      h.rpc.acknowledgeCronResult.mock.calls.length > 1 ? [] : [{ ...h.scheduled(text), id: 'r-2' }]
    )
    for (let poll = 0; poll < 5; poll += 1) {
      await h.inside.pollCronResults()
      await vi.advanceTimersByTimeAsync(5 * 60_000)
    }
    const second = provider.calls.slice(before)
    expect(second).toHaveLength(3)
    expect(second.at(-1)).toMatchObject({ ...noPlace, text: REST_NOT_SENT_NOTICE })
    expect(h.rpc.acknowledgeCronResult).toHaveBeenCalledTimes(2)
  })

  const notification: NotificationDelivery = {
    id: 'delivery-1',
    medium,
    providerUserId: 'user-1',
    providerChannelId: medium === 'teams' ? TEAMS_CHANNEL : CHAT.telegram,
    providerWorkspaceId: medium === 'teams' ? 'tenant-1' : null,
    attempts: 0,
    eventType: 'plugin_workload_sdk.notification',
    payload: {
      notificationId: 'invocation-1',
      origin: 'plugin_workload_sdk',
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'sdk-recipe',
      callerRef: 'sdk-caller',
      eventType: 'report.ready',
      title: 'Report',
      body: text,
    },
  }

  it('a notification is acknowledged once, also with a refused later piece', async () => {
    const h = await readerWith(ChannelReader, medium)
    if (medium === 'telegram') refuseWhen((_call, n) => n === 1)
    h.notifications.queue = [notification]
    await h.inside.workflowApprovalCoordinator.pollNotifications()
    await h.inside.workflowApprovalCoordinator.pollNotifications()

    // Teams shows this notification on a card, which is never split.
    expect(texts(provider.posts())).toEqual(
      medium === 'teams'
        ? [`Report\n${text}`]
        : [expect.stringMatching(/^Report/), expect.any(String), REST_NOT_SENT_NOTICE]
    )
    expect(h.notifications.acknowledge).toHaveBeenCalledTimes(1)
    expect(h.notifications.fail).not.toHaveBeenCalled()
  })

  it('a notification whose first post is refused is offered again', async () => {
    const h = await readerWith(ChannelReader, medium)
    refuseWhen((_call, n) => n === 0)
    h.notifications.queue = [notification]
    await h.inside.workflowApprovalCoordinator.pollNotifications()

    expect(provider.posts()).toHaveLength(1)
    expect(h.notifications.fail).toHaveBeenCalledTimes(1)
    expect(h.notifications.acknowledge).not.toHaveBeenCalled()
  })

  it('the buttons stay on the first piece, and a card is one post', async () => {
    const h = await readerWith(ChannelReader, medium)
    await h.adapter.sendMessage(
      CHAT[medium],
      text,
      QUESTION[medium],
      undefined,
      medium === 'telegram'
        ? { telegramInlineKeyboard: [[{ text: 'Approve', callbackData: 'approve-1' }]] }
        : { teamsActions: [{ title: 'Approve', value: 'approve-1' }] }
    )
    expect(provider.posts().map(call => call.buttons)).toEqual(
      medium === 'telegram' ? [['approve-1'], undefined, undefined] : [['approve-1']]
    )
  })
})

describe('a Telegram image with a long text', () => {
  const PHOTO: Attachment = {
    id: 'photo-1',
    kind: 'image',
    mimeType: 'image/jpeg',
    encoding: 'base64',
    dataBase64: 'AA==',
    filename: 'one.jpg',
  }

  it('carries the start of the text, and the rest follows whole', async () => {
    const h = await readerWith(ChannelReader, 'telegram')
    // The caption would end between the two halves of the emoji.
    const text = `${'a'.repeat(1_023)}😀 ${longText(9_000)}`
    await h.reader.sendReply(h.message, text, [PHOTO])

    const [photo, ...pieces] = provider.calls
    expect(photo).toMatchObject({
      kind: 'photo',
      text: 'a'.repeat(1_023),
      message: QUESTION.telegram,
    })
    expect(pieces[0]!.text.startsWith('😀 1 2 3')).toBe(true)
    expect(`${photo!.text}${words(texts(pieces))}`).toBe(text)
    expect(provider.maxOpenPosts).toBe(1)
  })

  it('is sent without the quote when the question was deleted', async () => {
    const h = await readerWith(ChannelReader, 'telegram')
    provider.deleted.add(QUESTION.telegram)
    await h.reader.sendReply(h.message, longText(3_000), [PHOTO])

    expect(
      provider.calls.map(({ kind, outcome, message }) => ({ kind, outcome, message }))
    ).toEqual([
      { kind: 'photo', outcome: 'accepted', message: undefined },
      { kind: 'post', outcome: 'accepted', message: undefined },
    ])
  })

  it('whose rest is refused gets the notice', async () => {
    const h = await readerWith(ChannelReader, 'telegram')
    refuseWhen((_call, n) => n === 1)
    await h.reader.sendReply(h.message, longText(3_000), [PHOTO])

    expect(provider.calls.map(call => [call.kind, call.outcome])).toEqual([
      ['photo', 'accepted'],
      ['post', 'refused'],
      ['post', 'accepted'],
    ])
    expect(provider.calls.at(-1)!.text).toBe(REST_NOT_SENT_NOTICE)
    expect(logged(errors, 'message_incomplete')).toMatchObject([{ piecesSent: 1, piecesTotal: 2 }])
    expect(logged(errors, 'reply_send_failed')).toEqual([])
  })
})

it('a long Telegram approval prompt is still cut to one message, so its buttons stay', async () => {
  const h = await readerWith(ChannelReader, 'telegram')
  const stream = await h.startRun()
  h.host.answer = () => ({
    success: true,
    status: 'waiting_approval',
    approval: {
      taskId: 'task-1',
      requestId: 'approval-1',
      userId: 'user-1',
      notification: longText(6_000),
    },
  })
  await vi.advanceTimersByTimeAsync(POLL)

  expect(stream.closed).toBe(false)
  const [prompt] = provider.edits()
  expect(prompt!.text).toHaveLength(4_096)
  expect(prompt!.text.endsWith('...')).toBe(true)
  expect(prompt!.buttons!.length).toBeGreaterThan(0)
})

/**
 * Model of the long texts and the reply place on Telegram and Teams.
 *
 * `fc.commands` drives the real reader and adapters with messages, setting
 * changes, run events, scheduled results and notifications; `fc.scheduler()`
 * releases every provider call and every mcp-host answer, one at a time. The
 * reference model holds, per text, its words, and per message, the place and
 * the session it took when it arrived. The checks run at rest, with nothing
 * pending.
 *
 * `LONG_ANSWER_MODEL_SEED` and `LONG_ANSWER_MODEL_RUNS` override the seed and
 * the run count.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { REST_NOT_SENT_NOTICE } from '../channels/textPieces'
import { ChannelReader } from '../main'
import type { NotificationDelivery } from '../notificationDeliveryClient'
import {
  CHANNEL_REF,
  CHAT,
  type LongTextMedium,
  type ProviderCall,
  SERVICE_URL,
  TEAMS_CHANNEL,
  completed,
  provider,
  question,
  readerWith,
  refuse,
  streams,
} from '../testSupport/providerHarness'
import type { Message, ProgressStep } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = 'test-host'
  process.env.CLERUM_TELEGRAM_STARTUP_STABILITY_MS = '0'
  process.env.CLERUM_TELEGRAM_SHUTDOWN_GRACE_MS = '0'
})
vi.mock('grammy', async () => (await import('../testSupport/providerHarness')).fakeGrammy())
vi.mock('../progressClient', async () =>
  (await import('../testSupport/providerHarness')).fakeProgressClient()
)

const LIMIT: Record<LongTextMedium, number> = { telegram: 4_096, teams: 26_000 }
const PROCESSING = '⏳ Processing your request...'
const POINTER = 'The answer is in the following message.'
const THREAD_ROOT = '1764500000100'

type Size = 'short' | 'limit' | 'long'
interface Place {
  conversation: string
  /** The message its posts answer. */
  message?: string
}
interface Text {
  words: string
  /** Where its posts go; a scheduled result answers no message. */
  place: Place
  source: 'run' | 'scheduled' | 'notification'
}
interface Run extends Text {
  session: [string, string | undefined]
  taskId?: string
  prompt: boolean
  prompts: number
  done: boolean
}
interface World {
  medium: LongTextMedium
  h: Awaited<ReturnType<typeof readerWith>>
  s: fc.Scheduler
  texts: Text[]
  runs: Run[]
  /** Sessions as mcp-host received them, by run. */
  sessions: Map<number, [string, string | undefined]>
  refusePosts: number
  refuseEdits: number
  setting: boolean
  messages: number
  scheduled: unknown[]
  polling: boolean
  claiming: boolean
  handled: Array<Promise<unknown>>
}
type Command = fc.AsyncCommand<object, World>

const witnesses = {
  runs: 0,
  wholeLongTexts: 0,
  refusedFirstPieces: 0,
  refusedLaterPieces: 0,
  refusedPointers: 0,
  runsWithoutStatus: 0,
  settingChangedDuringRun: 0,
  callsBetweenPieces: 0,
  flat: 0,
  inThread: 0,
  approvals: 0,
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 200; i += 1) await Promise.resolve()
}

/** Words that name their text, so a post says which text it is a piece of. */
function wordsOf(text: number, length: number): string {
  let words = ''
  for (let word = 1; ; word += 1) {
    const next = `t${text}w${word} `
    if (words.length + next.length > length) break
    words += next
  }
  return words.padEnd(length, '.')
}

function addText<T extends Omit<Text, 'words'>>(
  w: World,
  size: Size,
  rest: T
): T & { words: string } {
  const limit = LIMIT[w.medium]
  const length = size === 'short' ? 60 : size === 'limit' ? limit : Math.round(limit * 2.3)
  const text = { ...rest, words: wordsOf(w.texts.length, length) }
  w.texts.push(text)
  return text
}

function place(w: World, id: string, inThread: boolean): Place {
  if (w.medium === 'telegram') return { conversation: CHAT.telegram, message: id }
  const root = inThread ? THREAD_ROOT : id
  return inThread || w.setting
    ? { conversation: `${TEAMS_CHANNEL};messageid=${root}`, message: root }
    : { conversation: TEAMS_CHANNEL }
}

/** Hand a message to the reader, as the medium's receiver does, and do not wait for it. */
function deliver(w: World, id: string, content: string, inThread: boolean): void {
  if (w.medium === 'telegram') {
    const base = question('telegram')
    const message: Message = {
      ...base,
      content,
      messageId: id,
      providerIdentity: { ...base.providerIdentity!, providerEventId: `telegram:${id}` },
    }
    w.handled.push(w.h.reader.handleMessages([message]))
    return
  }
  const root = inThread ? THREAD_ROOT : id
  w.handled.push(
    w.h.reader
      .handleTeamsHandoff({
        kind: 'teams.message',
        content,
        mentionedTargetBot: true,
        providerUserId: 'user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: TEAMS_CHANNEL,
        providerConversationId: `${TEAMS_CHANNEL};messageid=${root}`,
        providerThreadRootId: root,
        providerReplyToMessageId: root,
        providerSourceMessageId: id,
        providerChannelType: 'channel',
        providerEventId: `teams:tenant-1:${TEAMS_CHANNEL}:${id}`,
        providerMessageId: id,
        serviceUrl: SERVICE_URL,
        providerTarget: {
          hostRef: 'test-host',
          communicationChannelNamespace: CHANNEL_REF.namespace,
          communicationChannelName: CHANNEL_REF.name,
        },
      })
      .then(response => expect(response).toEqual({ ok: true }))
  )
}

const nextId = (w: World): string => String(1764500010000 + ++w.messages)
const streamOf = (run: Run) => streams.find(stream => stream.taskId === run.taskId)

function command(name: string, run: (w: World) => void | Promise<void>): Command {
  return {
    check: () => true,
    run: async (_model, w) => {
      await run(w)
      await flushMicrotasks()
    },
    toString: () => name,
  }
}

const message = (inThread: boolean, size: Size) =>
  command(`message(${inThread ? 'thread' : 'flat'}, ${size})`, w => {
    const id = nextId(w)
    const where = place(w, id, inThread)
    const number = w.texts.length
    w.runs.push(
      addText(w, size, {
        source: 'run' as const,
        place: where,
        session:
          w.medium === 'telegram' || where.message === undefined
            ? [where.conversation, undefined]
            : [where.conversation, where.message],
        prompt: false,
        prompts: 0,
        done: false,
      } satisfies Omit<Run, 'words'>)
    )
    witnesses[inThread ? 'inThread' : 'flat'] += 1
    deliver(w, id, `run ${number}`, inThread)
  })

const setting = (replyInThreads: boolean) =>
  command(`setting(${replyInThreads})`, w => {
    if (w.medium === 'telegram') return
    if (w.setting !== replyInThreads && w.runs.some(run => run.taskId && !run.done)) {
      witnesses.settingChangedDuringRun += 1
    }
    w.setting = replyInThreads
    w.h.channel.spec.teamsSettings = { ...w.h.channel.spec.teamsSettings, replyInThreads }
  })

/** A command on the `pick`-th run that has a stream. */
const onRun = (name: string, pick: number, act: (w: World, run: Run) => void) =>
  command(`${name}(${pick})`, w => {
    const started = w.runs.filter(run => streamOf(run) !== undefined)
    if (started.length > 0) act(w, started[pick % started.length]!)
  })

const progress = (pick: number) =>
  onRun('progress', pick, (_w, run) => {
    const step = {
      toolCallId: 'call-1',
      toolName: 'shell_exec',
      displayName: 'Shell',
      intentSummary: 'list the files',
      iteration: 1,
      stepIndex: 0,
      totalSteps: 1,
      state: 'completed',
    } as ProgressStep
    streamOf(run)!.onProgress([step])
  })

const terminal = (pick: number) =>
  onRun('terminal', pick, (_w, run) => {
    run.done = true
    run.prompt = false
    void streamOf(run)!.onTerminal({ taskId: run.taskId!, status: 'completed' })
  })

const prompt = (pick: number) =>
  onRun('prompt', pick, (w, run) => {
    if (run.done) return
    run.prompt = true
    run.prompts += 1
    void streamOf(run)!.onSuspended({
      taskId: run.taskId!,
      requestId: `approval-${w.texts.indexOf(run)}-${run.prompts}`,
      displayName: `tool_${w.texts.indexOf(run)}`,
      reason: 'approval_required',
    })
  })

const approve = (inThread: boolean) =>
  command(`approve(${inThread ? 'thread' : 'flat'})`, w => {
    deliver(w, nextId(w), '/approve', inThread)
  })

const pollTick = command('tick', async () => {
  await vi.advanceTimersByTimeAsync(2_000)
})

function pollScheduled(w: World): void {
  if (w.polling) return
  w.polling = true
  w.handled.push(
    w.h.inside.pollCronResults().finally(() => {
      w.polling = false
    })
  )
}

const scheduledResult = (inThread: boolean, size: Size) =>
  command(`scheduled(${inThread ? 'thread' : 'flat'}, ${size})`, w => {
    const conversation =
      w.medium === 'telegram'
        ? CHAT.telegram
        : inThread
          ? `${TEAMS_CHANNEL};messageid=${THREAD_ROOT}`
          : TEAMS_CHANNEL
    const number = w.texts.length
    const text = addText(w, size, { source: 'scheduled' as const, place: { conversation } })
    const result = w.h.scheduled(text.words)
    w.scheduled.push({
      ...result,
      id: `result-${number}`,
      origin: { ...result.origin, channelId: conversation, serviceUrl: SERVICE_URL },
    })
    pollScheduled(w)
  })

function claimNotifications(w: World): void {
  if (w.claiming) return
  w.claiming = true
  w.handled.push(
    w.h.inside.workflowApprovalCoordinator.pollNotifications().finally(() => {
      w.claiming = false
    })
  )
}

const notification = (size: Size) =>
  command(`notification(${size})`, w => {
    const number = w.texts.length
    const conversation = w.medium === 'teams' ? TEAMS_CHANNEL : CHAT.telegram
    const { words } = addText(w, size, {
      source: 'notification' as const,
      place: { conversation },
    })
    const space = words.indexOf(' ')
    const delivery: NotificationDelivery = {
      id: `delivery-${number}`,
      medium: w.medium,
      providerUserId: 'user-1',
      providerChannelId: conversation,
      providerWorkspaceId: w.medium === 'teams' ? 'tenant-1' : null,
      attempts: 0,
      eventType: 'plugin_workload_sdk.notification',
      payload: {
        notificationId: `invocation-${number}`,
        origin: 'plugin_workload_sdk',
        recipeNamespace: 'sandbox-recipes',
        recipeName: 'sdk-recipe',
        callerRef: 'sdk-caller',
        eventType: 'report.ready',
        title: words.slice(0, space),
        body: words.slice(space + 1),
      },
    }
    w.h.notifications.queue.push(delivery)
    claimNotifications(w)
  })

const refuseNext = (kind: 'refusePosts' | 'refuseEdits') =>
  command(kind, w => {
    w[kind] += 1
  })

const release = (count: number) =>
  command(`release(${count})`, async w => {
    for (let i = 0; i < count && w.s.count() > 0; i += 1) {
      await w.s.waitOne()
      await flushMicrotasks()
    }
  })

const sizes = fc.constantFrom<Size>('short', 'limit', 'long', 'long')
const picks = fc.nat({ max: 5 })
const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { weight: 5, arbitrary: fc.tuple(fc.boolean(), sizes).map(args => message(...args)) },
  { weight: 2, arbitrary: fc.boolean().map(setting) },
  { weight: 2, arbitrary: picks.map(progress) },
  { weight: 5, arbitrary: picks.map(terminal) },
  { weight: 2, arbitrary: picks.map(prompt) },
  { weight: 1, arbitrary: fc.boolean().map(approve) },
  { weight: 2, arbitrary: fc.constant(pollTick) },
  { weight: 1, arbitrary: fc.tuple(fc.boolean(), sizes).map(args => scheduledResult(...args)) },
  { weight: 1, arbitrary: sizes.map(notification) },
  { weight: 2, arbitrary: fc.constant(refuseNext('refusePosts')) },
  { weight: 1, arbitrary: fc.constant(refuseNext('refuseEdits')) },
  { weight: 12, arbitrary: fc.integer({ min: 1, max: 6 }).map(release) }
)

async function buildWorld(medium: LongTextMedium, s: fc.Scheduler): Promise<World> {
  let tasks = 0
  const w = {
    medium,
    s,
    texts: [],
    runs: [],
    sessions: new Map(),
    refusePosts: 0,
    refuseEdits: 0,
    setting: true,
    messages: 0,
    scheduled: [],
    polling: false,
    claiming: false,
    handled: [],
  } as unknown as World
  w.h = await readerWith(ChannelReader, medium, {
    rpc: {
      sendMessage: async (sent: Message) => {
        const number = /^run (\d+)$/.exec(sent.content)?.[1]
        // An /approve with nothing pending is an ordinary message.
        if (number === undefined) return completed('nothing to approve')
        const run = w.texts[Number(number)] as Run
        expect(w.sessions.has(Number(number))).toBe(false)
        w.sessions.set(Number(number), [sent.channelId, sent.threadId])
        await s.schedule(Promise.resolve(), `host accepts ${number}`)
        run.taskId = `task-${++tasks}`
        return { success: true, status: 'pending', taskId: run.taskId }
      },
      sendApproval: async (_userId: string, requestId: string) => {
        const run = w.texts[Number(/^approval-(\d+)-/.exec(requestId)![1])] as Run
        run.prompt = false
        witnesses.approvals += 1
        return { success: true }
      },
      getCronResults: async () => [...w.scheduled],
      acknowledgeCronResult: async (id: string) => {
        const at = w.scheduled.findIndex(result => (result as { id: string }).id === id)
        // Acknowledged once: a second one finds nothing.
        expect(at).toBeGreaterThanOrEqual(0)
        w.scheduled.splice(at, 1)
      },
    },
  })
  w.h.host.answer = async taskId => {
    const run = w.runs.find(each => each.taskId === taskId)!
    await s.schedule(Promise.resolve(), `host answers ${taskId}`)
    return run.done ? completed(run.words) : { success: true, status: 'pending' }
  }
  provider.answer = async call => {
    const kind = call.kind === 'edit' ? 'refuseEdits' : 'refusePosts'
    const refused = w[kind] > 0
    if (refused) w[kind] -= 1
    await s.schedule(Promise.resolve(), `provider answers ${call.kind}`)
    if (refused) await refuse()
  }
  return w
}

/** End every run, refuse nothing more, and release until nothing is pending. */
async function drainToRest(w: World): Promise<void> {
  w.refusePosts = 0
  w.refuseEdits = 0
  for (let i = 0; i < 20_000; i += 1) {
    for (const run of w.runs) run.done = true
    await flushMicrotasks()
    if (w.s.count() > 0) await w.s.waitOne()
    else if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync()
    else if (w.scheduled.length > 0 || w.h.notifications.queue.length > 0) {
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      if (w.scheduled.length > 0) pollScheduled(w)
      if (w.h.notifications.queue.length > 0) claimNotifications(w)
    } else {
      await Promise.all(w.handled)
      return
    }
  }
  throw new Error('the reader did not come to rest')
}

const normal = (text: string): string => text.replace(/\s+/g, ' ').trim()
const textNumber = (call: ProviderCall): number => Number(/\bt(\d+)w\d/.exec(call.text)?.[1] ?? -1)
const placeOf = (call: ProviderCall): Place => ({
  conversation: call.conversation,
  ...(call.message === undefined ? {} : { message: call.message }),
})
const samePlace = (call: ProviderCall, where: Place): boolean =>
  call.conversation === where.conversation && call.message === where.message

function checkAtRest(w: World): void {
  const { calls } = provider
  const limit = LIMIT[w.medium]
  const at = (call: ProviderCall): number => calls.indexOf(call)
  expect(calls.every(call => call.outcome !== 'open')).toBe(true)
  let incomplete = 0

  for (const [number, text] of w.texts.entries()) {
    const about = `text ${number} (${text.source})`
    const own = calls.filter(call => textNumber(call) === number && !call.buttons)
    const posts = own.filter(call => call.kind === 'post')
    const edits = own.filter(call => call.kind === 'edit')
    const accepted = posts.filter(call => call.outcome === 'accepted')
    const shownByEdit = edits.filter(call => call.outcome === 'accepted')

    // Every text is shown, by one edit or by its pieces, never both.
    expect(shownByEdit.length + Math.min(accepted.length, 1), about).toBe(1)
    for (const post of posts) {
      expect(placeOf(post), about).toEqual(text.place)
      const card = w.medium === 'teams' && text.source === 'notification'
      if (!card) expect(post.text.length, about).toBeLessThanOrEqual(limit)
    }
    if (shownByEdit.length > 0) {
      expect(normal(shownByEdit[0]!.text), about).toBe(normal(text.words))
      continue
    }

    // Tries whose first piece was refused come first; then one try goes on.
    const first = at(accepted[0]!)
    const refusedBefore = posts.filter(call => at(call) < first)
    const lastTry = posts.filter(call => at(call) >= first)
    expect(new Set(refusedBefore.map(call => call.text)).size, about).toBeLessThanOrEqual(1)
    witnesses.refusedFirstPieces += refusedBefore.length
    // No piece is sent twice, and none after a refused one.
    expect(new Set(lastTry.map(call => call.text)).size, about).toBe(lastTry.length)
    expect(
      lastTry.slice(0, -1).every(call => call.outcome === 'accepted'),
      about
    ).toBe(true)
    expect(lastTry.length, about).toBeLessThanOrEqual((3 * text.words.length) / limit + 3)
    const sent = normal(accepted.map(call => call.text).join(' '))
    if (lastTry.at(-1)!.outcome === 'accepted') {
      expect(sent, about).toBe(normal(text.words))
      if (accepted.length > 1) witnesses.wholeLongTexts += 1
    } else {
      incomplete += 1
      witnesses.refusedLaterPieces += 1
      expect(normal(text.words).startsWith(sent), about).toBe(true)
      const notice = calls.find(
        call =>
          call.text === REST_NOT_SENT_NOTICE &&
          at(call) > at(lastTry.at(-1)!) &&
          samePlace(call, text.place)
      )
      expect(notice, about).toBeDefined()
    }
    if (at(lastTry.at(-1)!) - first >= lastTry.length) witnesses.callsBetweenPieces += 1
  }
  expect(calls.filter(call => call.text === REST_NOT_SENT_NOTICE)).toHaveLength(incomplete)

  const statuses = calls.filter(call => call.text === PROCESSING && call.outcome === 'accepted')
  witnesses.runsWithoutStatus += w.runs.length - statuses.length
  for (const status of statuses) {
    const edits = calls.filter(call => call.kind === 'edit' && call.message === status.id)
    expect(edits.every(call => call.conversation === status.conversation)).toBe(true)
    // The status message ends as the answer, or as the pointer below it.
    const last = edits.at(-1)!
    if (last.text === POINTER) {
      expect(edits.filter(call => call.text === POINTER)).toHaveLength(1)
      if (last.outcome === 'refused') witnesses.refusedPointers += 1
    } else {
      const run = w.texts[textNumber(last)]!
      expect(last.outcome).toBe('accepted')
      expect(placeOf(status)).toEqual(run.place)
    }
  }

  for (const run of w.runs) {
    const number = w.texts.indexOf(run)
    expect(w.sessions.get(number), `session of run ${number}`).toEqual(run.session)
    for (const call of calls.filter(each => each.text.includes(`\`tool_${number}\``))) {
      expect(call.conversation, `prompt of run ${number}`).toBe(run.place.conversation)
    }
  }
}

describe('model: long texts and reply place', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation(() => undefined)
    }
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('nothing is lost, repeated or moved, in any order of events', async () => {
    const seed = Number(process.env.LONG_ANSWER_MODEL_SEED ?? 20261223)
    const numRuns = Number(process.env.LONG_ANSWER_MODEL_RUNS ?? 150)
    await fc.assert(
      fc
        .asyncProperty(
          fc.constantFrom<LongTextMedium>('teams', 'teams', 'telegram'),
          fc.scheduler(),
          fc.commands([commandArb], { maxCommands: 40, size: 'max' }),
          async (medium, s, commands) => {
            const world = await buildWorld(medium, s)
            await fc.asyncModelRun(() => ({ model: {}, real: world }), commands)
            await drainToRest(world)
            checkAtRest(world)
            witnesses.runs += 1
          }
        )
        .afterEach(() => vi.clearAllTimers()),
      { numRuns, seed }
    )
    // Without these the checks above could have held on nothing.
    for (const [name, count] of Object.entries(witnesses)) {
      expect(count, `${name} in ${JSON.stringify(witnesses)}`).toBeGreaterThan(0)
    }
  }, 120_000)
})

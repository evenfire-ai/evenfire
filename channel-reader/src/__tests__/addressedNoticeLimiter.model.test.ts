import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { SlackAdapter } from '../channels/slack'
import { TeamsActivityError } from '../channels/teams'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { ChannelAdapter, Message } from '../types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

/**
 * Model of the limits of the unresolved-sender notice.
 *
 * A real ChannelReader handles refused messages of two people, one on Slack and
 * one in a Teams channel. The fakes are mcp-host's client, Slack's WebClient and
 * the Teams adapter: a private Teams post is the one whose outcome can be
 * unknown. fc.scheduler() decides which pending send ends first, so the sends of
 * the two people overlap in every order, with time moves and sweeps in between.
 * Like the conversation queue, the commands give a person a message only when
 * their previous one is done.
 *
 * The reference model knows, for each person, when each notice was claimed, how
 * it ended and whether its record was swept while the send was pending. It
 * predicts for every message whether a notice is sent.
 */

const SECOND_MS = 1000
const MINUTE_MS = 60 * SECOND_MS
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const LIMIT = 5
const START = Date.UTC(2026, 0, 5, 12)
const SEED = 20260105
const NUM_RUNS = 300

type Person = 'slack' | 'teams'
type Outcome = 'attempted' | 'send_failed' | 'unknown'
type NoticeRecord = { sentAt: number[]; heldUntil: number }

type Send = {
  person: Person
  addressed: boolean
  claimedAt: number
  outcome: Outcome | 'pending'
  endedAt: number | null
  /** The sweep removed the record of this send before the send ended. */
  swept: boolean
}

class Harness {
  readonly sends: Send[] = []
  readonly pending = new Map<Person, Promise<void>>()
  readonly authorize = vi.fn(async () => ({ authorized: false, reason: 'unresolved' as const }))
  readonly reader: ChannelReader
  private nextOutcome: Outcome = 'attempted'
  private addressedNow = false
  private seq = 0

  constructor(private readonly scheduler: fc.Scheduler) {
    const slack = new SlackAdapter()
    const postEphemeral = async () => {
      if ((await this.post('slack')) === 'send_failed') throw new Error('user_not_in_channel')
      return { ok: true }
    }
    // Test seam: a minimal WebClient.
    Object.assign(slack, { client: { chat: { postEphemeral } } })
    const teams: ChannelAdapter = {
      channelType: 'teams',
      connect: async () => undefined,
      disconnect: async () => undefined,
      fetchMessages: async () => [],
      sendMessage: async () => {
        throw new Error('no public text is expected')
      },
      editMessage: async () => undefined,
      sendEphemeral: async () => {
        const outcome = await this.post('teams')
        if (outcome === 'send_failed') throw new TeamsActivityError('too many requests', 429, null)
        if (outcome === 'unknown') throw new TeamsActivityError('no answer', null, null)
      },
    }
    this.reader = new ChannelReader({
      rpcClient: { authorizeProviderMessage: this.authorize } as unknown as NonNullable<
        ChannelReaderOptions['rpcClient']
      >,
      notificationDeliveryClient: null,
      adapters: new Map<string, ChannelAdapter>([
        ['slack', slack],
        ['teams', teams],
      ]),
    })
  }

  private async post(person: Person): Promise<Outcome> {
    const send: Send = {
      person,
      addressed: this.addressedNow,
      claimedAt: Date.now(),
      outcome: 'pending',
      endedAt: null,
      swept: false,
    }
    this.sends.push(send)
    await this.scheduler.schedule(Promise.resolve(), person)
    // Slack either takes the notice or refuses it.
    send.outcome =
      person === 'slack' && this.nextOutcome === 'unknown' ? 'attempted' : this.nextOutcome
    send.endedAt = Date.now()
    return send.outcome
  }

  get records(): Map<string, NoticeRecord> {
    return (this.reader as unknown as { addressedNotices: Map<string, NoticeRecord> })
      .addressedNotices
  }

  recordOf(person: Person): NoticeRecord | undefined {
    return [...this.records].find(([key]) => key.startsWith(person))?.[1]
  }

  /** Hands `person`'s next message to the reader and waits until it ends or its send is pending. */
  async deliver(person: Person, addressed: boolean): Promise<void> {
    this.seq += 1
    this.addressedNow = addressed
    const id = `message-${this.seq}`
    const channelId = person === 'slack' ? 'C0FIXTURE' : '19:fixture@thread.tacv2'
    const message: Message = {
      channelType: person,
      channelId,
      sender: `user-${person}`,
      content: 'hello',
      timestamp: new Date(),
      messageId: id,
      sourceMessageId: id,
      mentionedTargetBot: addressed,
      providerIdentity: {
        medium: person,
        providerUserId: `user-${person}`,
        providerWorkspaceId: 'workspace-fixture',
        providerChannelId: channelId,
        providerChannelType: 'channel',
        providerEventId: `event-${this.seq}`,
      },
    }
    const done = this.reader.handleMessages([message]).finally(() => this.pending.delete(person))
    this.pending.set(person, done)
    await macrotask()
  }

  /** Ends one pending send, chosen by the scheduler, with `outcome`. */
  async endOne(outcome: Outcome): Promise<void> {
    this.nextOutcome = outcome
    await this.scheduler.waitOne()
    await macrotask()
  }

  sweep(): void {
    ;(this.reader as unknown as { cleanupStaleApprovals(): void }).cleanupStaleApprovals()
  }
}

/** Lets a message run until it ends or waits on the scheduler. Only `Date` is faked. */
function macrotask(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

function advance(ms: number): void {
  vi.setSystemTime(Date.now() + ms)
}

// The reference model: pure functions of the sends so far.

const isFailure = (send: Send): boolean => send.outcome === 'send_failed'

/** Whether the record of `person`'s addressed notices still holds something back at `now`. */
function isLive(sends: Send[], person: Person, now: number): boolean {
  return sends.some(
    send =>
      send.person === person &&
      send.addressed &&
      (isFailure(send)
        ? !send.swept && now < send.endedAt! + MINUTE_MS
        : now - send.claimedAt < HOUR_MS)
  )
}

function noticeExpected(
  sends: Send[],
  person: Person,
  addressed: boolean,
  now: number
): { sent: boolean; heldBack?: 'failure' | 'limit' | 'day' } {
  const own = sends.filter(send => send.person === person && send.addressed === addressed)
  if (!addressed) {
    const live = own.some(send =>
      isFailure(send) ? now < send.endedAt! + MINUTE_MS : now - send.claimedAt < DAY_MS
    )
    return live ? { sent: false, heldBack: 'day' } : { sent: true }
  }
  if (own.some(send => isFailure(send) && !send.swept && now < send.endedAt! + MINUTE_MS)) {
    return { sent: false, heldBack: 'failure' }
  }
  const counted = own.filter(send => !isFailure(send) && now - send.claimedAt < HOUR_MS)
  return counted.length >= LIMIT ? { sent: false, heldBack: 'limit' } : { sent: true }
}

/** The most claims of `person`'s addressed notices, not known to have failed, in any 60 minutes. */
function mostInOneHour(sends: Send[], person: Person): number {
  const claims = sends
    .filter(send => send.person === person && send.addressed && !isFailure(send))
    .map(send => send.claimedAt)
  return Math.max(
    0,
    ...claims.map(from => claims.filter(at => at >= from && at - from < HOUR_MS).length)
  )
}

type Coverage = Record<
  | 'sent'
  | 'heldByFailure'
  | 'heldByLimit'
  | 'heldByDay'
  | 'failures'
  | 'unknowns'
  | 'claimsPastTheHour'
  | 'sweepsDuringASend'
  | 'failuresAfterTheirRecordWasSwept'
  | 'overlappingSends',
  number
>

const newCoverage = (): Coverage => ({
  sent: 0,
  heldByFailure: 0,
  heldByLimit: 0,
  heldByDay: 0,
  failures: 0,
  unknowns: 0,
  claimsPastTheHour: 0,
  sweepsDuringASend: 0,
  failuresAfterTheirRecordWasSwept: 0,
  overlappingSends: 0,
})

type Command = fc.AsyncCommand<Coverage, Harness>

class DeliverCommand implements Command {
  constructor(
    private readonly person: Person,
    private readonly addressed: boolean
  ) {}
  check = (): boolean => true
  async run(coverage: Coverage, real: Harness): Promise<void> {
    if (real.pending.has(this.person)) return
    const now = Date.now()
    const expected = noticeExpected(real.sends, this.person, this.addressed, now)
    const sendsBefore = real.sends.length
    const authorizationsBefore = real.authorize.mock.calls.length
    if (
      real.sends.some(
        send => send.person === this.person && send.addressed && now - send.claimedAt >= HOUR_MS
      )
    ) {
      coverage.claimsPastTheHour += 1
    }
    await real.deliver(this.person, this.addressed)
    expect(real.authorize.mock.calls.length - authorizationsBefore).toBe(1)
    expect(real.sends.length - sendsBefore, `${this}`).toBe(expected.sent ? 1 : 0)
    if (expected.sent) coverage.sent += 1
    if (expected.heldBack === 'failure') coverage.heldByFailure += 1
    if (expected.heldBack === 'limit') coverage.heldByLimit += 1
    if (expected.heldBack === 'day') coverage.heldByDay += 1
    if (real.pending.size === 2) coverage.overlappingSends += 1
  }
  toString = (): string => `Deliver(${this.person}, ${this.addressed ? 'addressed' : 'not'})`
}

/** Ends one send and checks that it changed no record but its own. */
async function endOneAndCheck(coverage: Coverage, real: Harness, outcome: Outcome): Promise<void> {
  const before = new Map(real.records)
  const timesBefore = new Map([...before].map(([key, record]) => [key, [...record.sentAt]]))
  const pendingBefore = real.sends.filter(send => send.outcome === 'pending')
  await real.endOne(outcome)
  const ended = pendingBefore.filter(send => send.outcome !== 'pending')
  expect(ended).toHaveLength(1)
  const send = ended[0]!

  expect([...real.records.keys()]).toEqual([...before.keys()])
  for (const [key, record] of real.records) {
    expect(record, 'the record is the same object').toBe(before.get(key))
    const own = send.addressed && isFailure(send) && key.startsWith(send.person)
    const times = timesBefore.get(key)!
    expect(record.sentAt).toEqual(own ? times.slice(0, -1) : times)
    if (own) expect(times.at(-1)).toBe(send.claimedAt)
  }
  if (isFailure(send)) coverage.failures += 1
  if (send.outcome === 'unknown') coverage.unknowns += 1
  if (isFailure(send) && send.swept) coverage.failuresAfterTheirRecordWasSwept += 1
}

class EndSendCommand implements Command {
  constructor(private readonly outcome: Outcome) {}
  check = (): boolean => true
  async run(coverage: Coverage, real: Harness): Promise<void> {
    if (real.pending.size === 0) return
    await endOneAndCheck(coverage, real, this.outcome)
  }
  toString = (): string => `EndSend(${this.outcome})`
}

class AdvanceCommand implements Command {
  constructor(private readonly ms: number) {}
  check = (): boolean => true
  async run(): Promise<void> {
    advance(this.ms)
  }
  toString = (): string => `Advance(${this.ms / SECOND_MS} s)`
}

class SweepCommand implements Command {
  check = (): boolean => true
  async run(coverage: Coverage, real: Harness): Promise<void> {
    sweepAndCheck(real)
    if (real.pending.size > 0) coverage.sweepsDuringASend += 1
  }
  toString = (): string => 'Sweep'
}

/** Sweeps, and checks that the records left are those the model has live. */
function sweepAndCheck(real: Harness): void {
  const now = Date.now()
  real.sweep()
  for (const person of ['slack', 'teams'] as const) {
    const live = isLive(real.sends, person, now)
    expect(real.recordOf(person) !== undefined, `${person} has a record`).toBe(live)
    if (live) continue
    for (const send of real.sends) {
      if (send.person === person && send.outcome === 'pending') send.swept = true
    }
  }
}

function checkAtRest(real: Harness): void {
  sweepAndCheck(real)
  const now = Date.now()
  for (const person of ['slack', 'teams'] as const) {
    expect(mostInOneHour(real.sends, person)).toBeLessThanOrEqual(LIMIT)
    const own = real.sends.filter(send => send.person === person && send.addressed)
    const counted = own.filter(send => !isFailure(send) && now - send.claimedAt < HOUR_MS)
    const times = real.recordOf(person)?.sentAt ?? []
    expect(times.filter(at => now - at < HOUR_MS)).toEqual(counted.map(send => send.claimedAt))
    // After a known failure that still holds, the next send starts a minute later or more.
    own.forEach((send, index) => {
      const previous = own[index - 1]
      if (!previous || !isFailure(previous) || previous.swept) return
      expect(send.claimedAt - previous.endedAt!).toBeGreaterThanOrEqual(MINUTE_MS)
    })
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: START })
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the hourly limit of the unresolved-sender notice', () => {
  it('model: every message gets the notice the reference predicts, and a send changes only its own record', async () => {
    const coverage = newCoverage()
    const deliver = (person: Person, addressed: boolean) =>
      fc.constant<Command>(new DeliverCommand(person, addressed))
    const ends = fc
      .constantFrom<Outcome>('attempted', 'attempted', 'send_failed', 'unknown')
      .map((outcome): Command => new EndSendCommand(outcome))
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands<Coverage, Harness, false>(
          [
            // Listed more than once so that people reach the five of an hour.
            deliver('slack', true),
            deliver('slack', true),
            deliver('slack', true),
            deliver('teams', true),
            deliver('teams', true),
            deliver('slack', false),
            deliver('teams', false),
            ends,
            ends,
            ends,
            ends,
            fc
              .constantFrom(SECOND_MS, SECOND_MS, 61 * SECOND_MS, HOUR_MS)
              .map((ms): Command => new AdvanceCommand(ms)),
            fc.constant<Command>(new SweepCommand()),
          ],
          { maxCommands: 60, size: 'max' }
        ),
        async (scheduler, commands) => {
          vi.setSystemTime(START)
          const real = new Harness(scheduler)
          await fc.asyncModelRun(() => ({ model: coverage, real }), commands)
          while (real.pending.size > 0) await endOneAndCheck(coverage, real, 'attempted')
          checkAtRest(real)
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    )
    // Witness: the runs reached every case the model tells apart.
    for (const [name, count] of Object.entries(coverage)) {
      expect(count, name).toBeGreaterThan(0)
    }
  }, 120_000)

  it.each([
    ['its record was swept: nothing is held, and no record comes back', true],
    ['its record is still there: it holds the next notice for a minute', false],
  ])('a send that fails after more than an hour, %s', async (_name, sweepFirst) => {
    const real = new Harness(fc.schedulerFor([1, 2]))
    await real.deliver('slack', true)
    expect(real.sends).toHaveLength(1)
    advance(HOUR_MS + SECOND_MS)
    if (sweepFirst) real.sweep()
    expect(real.records.size).toBe(sweepFirst ? 0 : 1)

    await real.endOne('send_failed')
    expect(real.pending.size).toBe(0)
    expect(real.sends[0]!.outcome).toBe('send_failed')
    expect(real.records.size).toBe(sweepFirst ? 0 : 1)

    advance(30 * SECOND_MS)
    await real.deliver('slack', true)
    expect(real.authorize).toHaveBeenCalledTimes(2)
    expect(real.sends).toHaveLength(sweepFirst ? 2 : 1)
    if (sweepFirst) await real.endOne('attempted')
  })

  it('a hold lasts its minute while an older notice leaves the hour', async () => {
    const real = new Harness(fc.schedulerFor([1, 2, 3]))
    await real.deliver('slack', true)
    await real.endOne('attempted')
    advance(HOUR_MS - 10 * SECOND_MS)
    await real.deliver('slack', true)
    await real.endOne('send_failed')
    expect(real.sends.map(send => send.outcome)).toEqual(['attempted', 'send_failed'])

    // The first notice is more than an hour old: only the hold is left.
    advance(30 * SECOND_MS)
    real.sweep()
    await real.deliver('slack', true)
    expect(real.authorize).toHaveBeenCalledTimes(3)
    expect(real.sends).toHaveLength(2)

    advance(30 * SECOND_MS)
    await real.deliver('slack', true)
    expect(real.sends).toHaveLength(3)
    await real.endOne('attempted')
  })
})

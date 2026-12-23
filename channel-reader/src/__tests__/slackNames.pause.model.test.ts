/**
 * The pause of name lookups after a refused `users.info`, model-based.
 *
 * The real SlackAdapter runs; the fake sits at the Slack Web API. fast-check
 * drives name lookups, account checks, reconnects and the clock, chooses what
 * Slack answers to each call, and its scheduler orders the answers. The model
 * is one number: the latest end of the waits Slack gave to calls of the current
 * connection.
 * - No name call starts while that wait lasts; one that starts later does.
 * - An account check starts whenever its budget allows it.
 * - At rest, a lookup made after the wait asks for the person it lacks.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { SlackAdapter } from '../channels/slack'
import { SLACK_USER_LOOKUP_MAX_PER_DELIVERY, newSlackUserLookupBudget } from '../slackNames'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const slack = vi.hoisted(() => ({
  built: 0,
  usersInfo: null as null | ((client: number, id: string) => Promise<unknown>),
}))

vi.mock('@slack/web-api', () => ({
  WebClient: vi.fn().mockImplementation(function () {
    const client = slack.built
    slack.built += 1
    return {
      auth: { test: async () => ({ ok: true, user_id: 'U0SELF', team_id: 'T0FIXTURE' }) },
      users: { info: ({ user }: { user: string }) => slack.usersInfo!(client, user) },
    }
  }),
}))

const CLIENTS_PER_CONNECTION = 5
const NAME_CLIENT = 4
const RUNS = 300

type Answer = { kind: 'name' } | { kind: 'refused'; retryAfter: number } | { kind: 'timeout' }

const seen = {
  refused: 0,
  answered: 0,
  late: 0,
  shorter: 0,
  namesInPause: 0,
  checksInPause: 0,
  reconnectInPause: 0,
}

/** One number: until when names wait. */
type Model = { waitUntil: number }

class Real {
  readonly adapter = new SlackAdapter()
  readonly problems: string[] = []
  readonly running: Promise<unknown>[] = []
  private readonly planned = new Map<string, Answer>()
  private readonly started = new Set<string>()
  private people = 0

  constructor(
    readonly scheduler: fc.Scheduler,
    readonly model: Model
  ) {}

  private connection(): number {
    return Math.floor((slack.built - 1) / CLIENTS_PER_CONNECTION)
  }

  connect(): Promise<void> {
    return this.adapter.connect({ slackBotToken: 'fixture-token' })
  }

  plan(answers: readonly Answer[]): string[] {
    return answers.map(answer => {
      this.people += 1
      const id = `U0PERSON${1000 + this.people}`
      this.planned.set(id, answer)
      return id
    })
  }

  hasStarted(id: string): boolean {
    return this.started.has(id)
  }

  async usersInfo(client: number, id: string): Promise<unknown> {
    this.started.add(id)
    const madeOn = Math.floor(client / CLIENTS_PER_CONNECTION)
    const early = this.model.waitUntil - Date.now()
    if (early > 0) {
      if (client % CLIENTS_PER_CONNECTION === NAME_CLIENT) {
        this.problems.push(`a name was asked for ${early} ms early`)
      } else seen.checksInPause += 1
    }
    await this.scheduler.schedule(Promise.resolve(), id)
    const answer = this.planned.get(id)!
    if (answer.kind === 'name') {
      seen.answered += 1
      return { ok: true, user: { id, is_bot: false, profile: { display_name: id } } }
    }
    if (answer.kind === 'timeout') {
      throw Object.assign(new Error('timeout'), { code: 'slack_webapi_request_error' })
    }
    seen.refused += 1
    const until = Date.now() + answer.retryAfter * 1000
    if (madeOn !== this.connection()) seen.late += 1
    else {
      if (until < this.model.waitUntil) seen.shorter += 1
      this.model.waitUntil = Math.max(this.model.waitUntil, until)
    }
    throw Object.assign(new Error('rate limited'), {
      code: 'slack_webapi_rate_limited_error',
      retryAfter: answer.retryAfter,
    })
  }
}

type Command = fc.AsyncCommand<Model, Real>
const command = (name: string, run: (model: Model, real: Real) => Promise<void>): Command => ({
  check: () => true,
  run,
  toString: () => name,
})

const answersArb: fc.Arbitrary<Answer[]> = fc.array(
  fc.oneof(
    { weight: 3, arbitrary: fc.constant<Answer>({ kind: 'name' }) },
    {
      weight: 3,
      arbitrary: fc
        .integer({ min: 1, max: 60 })
        .map((retryAfter): Answer => ({ kind: 'refused', retryAfter })),
    },
    { weight: 1, arbitrary: fc.constant<Answer>({ kind: 'timeout' }) }
  ),
  { minLength: 1, maxLength: 10 }
)

const names = answersArb.map(answers =>
  command(`names ${JSON.stringify(answers)}`, async (model, real) => {
    const paused = Date.now() < model.waitUntil
    const budget = newSlackUserLookupBudget()
    real.running.push(
      real.adapter.lookUpNames({ userIds: real.plan(answers), channelIds: [] }, budget)
    )
    if (!paused) return
    seen.namesInPause += 1
    if (budget.remaining !== SLACK_USER_LOOKUP_MAX_PER_DELIVERY || budget.stopped) {
      real.problems.push('the pause used the budget of the delivery')
    }
  })
)

const checks = answersArb.map(answers =>
  command(`checks ${JSON.stringify(answers)}`, async (_model, real) => {
    const ids = real.plan(answers)
    real.running.push(
      real.adapter
        .readUserAccounts(ids, newSlackUserLookupBudget())
        // A read whose connection was replaced fails, with or without a pause.
        .catch((error: unknown) => {
          if (!String(error).includes('connection')) real.problems.push(String(error))
        })
    )
    if (!real.hasStarted(ids[0]!)) real.problems.push('an account check did not start')
  })
)

const clock = fc.integer({ min: 1, max: 40_000 }).map(ms =>
  command(`clock +${ms}`, async () => {
    vi.setSystemTime(Date.now() + ms)
  })
)

const reconnect = fc.constant(
  command('reconnect', async (model, real) => {
    if (Date.now() < model.waitUntil) seen.reconnectInPause += 1
    await real.connect()
    model.waitUntil = 0
  })
)

const answersArrive = fc.constant(
  command('answers arrive', async (_model, real) => {
    await real.scheduler.waitFor(Promise.all(real.running))
  })
)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 })
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('names wait as long as Slack says, on every order of the answers', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.commands([names, names, checks, clock, reconnect, answersArrive], {
        maxCommands: 20,
        size: 'large',
      }),
      async (scheduler, commands) => {
        slack.built = 0
        const model: Model = { waitUntil: 0 }
        const real = new Real(scheduler, model)
        slack.usersInfo = (client, id) => real.usersInfo(client, id)
        await real.connect()

        await fc.asyncModelRun(() => ({ model, real }), commands)

        await scheduler.waitFor(Promise.all(real.running))
        vi.setSystemTime(Math.max(Date.now(), model.waitUntil))
        const [last] = real.plan([{ kind: 'name' }])
        const facts = await scheduler.waitFor(
          real.adapter.lookUpNames({ userIds: [last!], channelIds: [] }, newSlackUserLookupBudget())
        )
        expect(real.problems).toEqual([])
        expect(facts.users.get(last!)).toBe(last)
      }
    ),
    { numRuns: RUNS }
  )

  // The run reached what it is about.
  for (const [name, count] of Object.entries(seen)) expect(count, name).toBeGreaterThan(0)
}, 60_000)

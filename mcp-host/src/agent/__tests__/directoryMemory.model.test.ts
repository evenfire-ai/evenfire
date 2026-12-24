/**
 * Shared memory around directory lookups, over random histories.
 *
 * Two people hold three conversations with one agent. Commands start turns,
 * two at once when the draw says so, resume suspended ones, evict conversations
 * and restart the Host. A scheduler orders the directory answers, the database
 * writes, the summary calls, the approvals and the start of each turn. The executor, the
 * conversations, the database and the memory files are real; the model,
 * control-api and the order of events are not.
 *
 * The reference knows a turn only by the user messages of the history it started
 * from, and by the lookups it made since.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fc from 'fast-check'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { config as appConfig } from '../../config'
import { LlmPortAdapter } from '../../core/adapters/llmPortAdapter'
import { PressureContextManager, clerumCompactionTotal } from '../../core/extensions/contextManager'
import { SHARED_MEMORY_CLOSED_TEXT } from '../../core/tools/memory'
import type { ChatMessage } from '../../core/types'
import { ScopedWorkspaceProvider } from '../../workspace/scopedWorkspace'
import {
  CHANNEL_ID,
  type Reply,
  type Respond,
  SENDER_ID,
  type TurnRun,
  approve,
  coldExecutor,
} from './channelTurnHarness'
import {
  type DirectoryAnswer,
  OTHER_SENDER,
  type Pod,
  answers,
  calls,
  closePod,
  lookUp,
  openPod,
  remember,
  runOn,
  slackSource,
  timedOut,
  unavailable,
  useDirectoryHost,
} from './directoryTurnHarness'

const NUM_RUNS = 200
const PROPERTY_TIMEOUT_MS = 120_000
/** One more than the conversations, which can all be suspended and pinned. */
const CACHE_SIZE = 4
/** Replays a reported failure, or explores another seed. */
const SEED = Number(process.env.DIRECTORY_MODEL_SEED ?? 20261223)

const OUTCOMES = {
  answered: answers('people without emails'),
  denied: answers('no access to the channel'),
  busy: unavailable,
  timeout: timedOut,
} satisfies Record<string, DirectoryAnswer>
type Outcome = keyof typeof OUTCOMES

const SHARED_TARGETS = ['memory', 'heartbeat', 'MEMORY.md', './MEMORY.md', 'memories/x.md']
const OWN_TARGETS = ['memory_private', 'daily_log']

type Step =
  | { do: 'lookup'; outcome: Outcome }
  | { do: 'write'; target: string }
  | { do: 'search'; of: 'mine' | 'theirs' }
  | { do: 'notes' }
  | { do: 'approval' }

interface Turn {
  token: string
  sender: string
  steps: Step[]
  /** What each write or search of the turn used, by step. */
  used: string[]
  /** Reference state: whether shared memory must refuse a write now. */
  closed: boolean
  resumedBy?: Resume
}

interface Conversation {
  sender: string
  channelId: string
  suspended?: { run: TurnRun; turn: Turn; sameProcess: boolean }
}

interface Ask {
  steps: Step[]
  words: number
  contextWindowTokens: number
}

const seen = {
  openWrites: 0,
  refusedByHistory: 0,
  refusedByLookup: 0,
  refusedAfterResume: { same: 0, cold: 0, restart: 0 },
  refusedAfterCut: 0,
  foundOwn: 0,
  hiddenFromOthers: 0,
}
let maxInFlight = 0
type Resume = keyof typeof seen.refusedAfterResume

const host = useDirectoryHost()

function tokensOf(messages: ChatMessage[]): string[] {
  return messages
    .filter(message => message.role === 'user')
    .flatMap(message => message.content.match(/\bturnx\d+\b/g) ?? [])
}

let serial = 0

class World {
  readonly violations: string[] = []
  readonly conversations: Conversation[] = [
    { sender: SENDER_ID, channelId: CHANNEL_ID },
    { sender: OTHER_SENDER, channelId: CHANNEL_ID },
    { sender: SENDER_ID, channelId: 'C0LATER' },
  ]
  /** Turns that looked the directory up, with the person who had them. */
  private readonly marked = new Map<string, string>()
  /** The turns in the history each turn started from, before the loop could cut it. */
  private readonly started = new Map<string, string[]>()
  private readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'directory-model-'))
  private pod: Pod

  constructor(private readonly s: fc.Scheduler) {
    this.pod = this.open()
    host.answer = async () => {
      const outcome = String(host.requests.at(-1)!.body.search).split(' ')[0] as Outcome
      await this.scheduled('directory')
      return OUTCOMES[outcome]()
    }
    const complete = LlmPortAdapter.prototype.complete
    const scheduled = (label: string) => this.scheduled(label)
    const started = this.started
    const manage = PressureContextManager.prototype.manage
    vi.spyOn(PressureContextManager.prototype, 'manage').mockImplementation(function (
      this: PressureContextManager,
      messages,
      ...rest
    ) {
      const tokens = tokensOf(messages)
      const own = tokens.at(-1)
      if (own && !started.has(own)) started.set(own, tokens)
      return manage.call(this, messages, ...rest)
    })
    vi.spyOn(LlmPortAdapter.prototype, 'complete').mockImplementation(async function (
      this: LlmPortAdapter,
      request
    ) {
      await scheduled('summary')
      return complete.call(this, request)
    })
  }

  private scheduled(label: string): Promise<unknown> {
    const pending = this.s.schedule(Promise.resolve(), label)
    maxInFlight = Math.max(maxInFlight, this.s.count())
    return pending
  }

  /** A process whose database applies its writes in order, each when it is scheduled. */
  private open(): Pod {
    const pod = openPod(path.join(this.dir, 'state.db'), CACHE_SIZE)
    const worker = pod.worker.worker
    const post = worker.postMessage.bind(worker)
    const queue: Array<Parameters<typeof post>[0]> = []
    worker.postMessage = message => {
      queue.push(message)
      void this.scheduled('database').then(() => post(queue.shift()!))
    }
    return pod
  }

  settle<T>(work: Promise<T>): Promise<T> {
    return this.s.waitFor(work)
  }

  async prepare(): Promise<void> {
    for (const entry of fs.readdirSync(host.root)) {
      fs.rmSync(path.join(host.root, entry), { recursive: true, force: true })
    }
    // It remembers the roots that it created.
    host.provider = new ScopedWorkspaceProvider(host.root)
    for (const sender of [SENDER_ID, OTHER_SENDER]) {
      await host.provider
        .forSource(slackSource(sender))
        .write('notes.md', 'a line of notes that is long enough to count\n'.repeat(2_500))
    }
  }

  private reply(turn: Turn, step: Step, index: number): Reply {
    switch (step.do) {
      case 'lookup':
        return calls(lookUp({ list: 'people', search: `${step.outcome} ${++serial}` }))
      case 'write':
        turn.used[index] = `factx${++serial}x`
        return calls(remember(turn.used[index], step.target))
      case 'search': {
        const mine = step.of === 'mine'
        const pick = [...this.marked].filter(([, sender]) => (sender === turn.sender) === mine)
        turn.used[index] = pick.at(-1)?.[0] ?? ''
        return calls(['clerum__session_search', { query: turn.used[index] || 'turnxnone' }])
      }
      case 'notes':
        return calls(['memory_read', { path: 'notes.md' }])
      case 'approval':
        return calls(['shell_exec', { command: 'ls' }])
    }
  }

  /** Compares what the last step did with what the reference allows. */
  private check(turn: Turn, step: Step, index: number, messages: ChatMessage[]): void {
    const result = messages.at(-1)!.content
    const fail = (what: string) =>
      this.violations.push(`${turn.token} step ${index} ${JSON.stringify(step)}: ${what}`)
    if (step.do === 'lookup') {
      this.marked.set(turn.token, turn.sender)
      turn.closed = true
    } else if (step.do === 'search' && turn.used[index]) {
      const empty = /"results":\s*\[\]/.test(result)
      if (empty !== (step.of === 'theirs')) fail(`search returned ${result.slice(0, 200)}`)
      seen[step.of === 'mine' ? 'foundOwn' : 'hiddenFromOthers'] += 1
    } else if (step.do === 'write') {
      const shared = SHARED_TARGETS.includes(step.target)
      const refused = result.includes(SHARED_MEMORY_CLOSED_TEXT)
      const onDisk = ['MEMORY.md', 'HEARTBEAT.md', 'memories/x.md'].some(file =>
        host.shared(file)?.includes(turn.used[index])
      )
      if (refused !== (shared && turn.closed)) fail(`refused: ${refused}, closed: ${turn.closed}`)
      if (onDisk !== (shared && !turn.closed)) fail(`on disk: ${onDisk}, closed: ${turn.closed}`)
      if (!shared) return
      if (!turn.closed) seen.openWrites += 1
      else if (turn.steps.slice(0, index).some(earlier => earlier.do === 'lookup')) {
        seen.refusedByLookup += 1
      } else {
        seen.refusedByHistory += 1
        if (!tokensOf(messages).some(token => this.marked.has(token))) seen.refusedAfterCut += 1
      }
      if (turn.closed && turn.resumedBy) seen.refusedAfterResume[turn.resumedBy] += 1
    }
  }

  private respond(turn: Turn): Respond {
    return (index, messages) => {
      if (index === 0) {
        const start = this.started.get(turn.token)
        if (!start) this.violations.push(`${turn.token}: its starting history was not seen`)
        turn.closed = !!start?.some(token => this.marked.has(token))
      } else {
        this.check(turn, turn.steps[index - 1], index - 1, messages)
      }
      const step = turn.steps[index]
      return step ? this.reply(turn, step, index) : { content: `answered ${turn.token}` }
    }
  }

  private keep(conversation: Conversation, run: TurnRun, turn: Turn): void {
    const waiting = run.executor.executorState === 'waiting_approval'
    conversation.suspended = waiting ? { run, turn, sameProcess: true } : undefined
  }

  async ask(conversation: Conversation, { steps, words, contextWindowTokens }: Ask): Promise<void> {
    const { sender, channelId } = conversation
    const turn: Turn = { token: `turnx${++serial}`, sender, steps, used: [], closed: false }
    await this.scheduled('start')
    const run = await host.turn(this.pod.manager, this.respond(turn), {
      sender,
      channelId,
      content: `${turn.token} ${'lorem ipsum '.repeat(words / 2)}`,
      contextWindowTokens,
      sessionSearchService: this.pod.search,
    })
    this.keep(conversation, run, turn)
  }

  /** Decides a pending approval, next to a turn of another conversation when one is drawn. */
  async decide(how: Resume, beside: Ask | null): Promise<void> {
    if (how === 'restart') await this.restart()
    const waiting = resumable(this.conversations, how)!
    const free = this.conversations.find(({ suspended }) => !suspended)
    await Promise.all([
      this.resume(waiting, how),
      ...(beside && free ? [this.ask(free, beside)] : []),
    ])
  }

  private async resume(conversation: Conversation, how: Resume): Promise<void> {
    const { run, turn, sameProcess } = conversation.suspended!
    await this.scheduled('approval')
    turn.resumedBy = how
    if (how === 'same') {
      expect(sameProcess).toBe(true)
      await approve(run)
      this.keep(conversation, run, turn)
    } else {
      const here = runOn(this.pod, run)
      here.deps.sessionSearchService = this.pod.search
      here.executor = await coldExecutor(here)
      await approve(here, here.executor)
      this.keep(conversation, here, turn)
    }
  }

  /** Fills the cache with other conversations; only a suspended one stays in it. */
  async evict(): Promise<void> {
    for (let i = 0; i < CACHE_SIZE; i += 1) {
      await this.pod.manager.getOrCreate(`U0NOBODY:slack:C0NOBODY:${++serial}`)
    }
  }

  async restart(): Promise<void> {
    await closePod(this.pod)
    this.pod = this.open()
    for (const conversation of this.conversations) {
      if (conversation.suspended) conversation.suspended.sameProcess = false
    }
  }

  /** The stored text of every marked turn is found by its person and by nobody else. */
  async checkSearch(): Promise<void> {
    for (const [token, owner] of this.marked) {
      for (const userId of [SENDER_ID, OTHER_SENDER]) {
        const { results } = await this.pod.search.search({ query: token, userId, limit: 5 }, 'llm')
        if (results.length > 0 !== (userId === owner)) {
          this.violations.push(`${token} of ${owner}: ${results.length} results for ${userId}`)
        }
      }
    }
  }

  async close(): Promise<void> {
    await this.settle(closePod(this.pod))
    fs.rmSync(this.dir, { recursive: true, force: true })
  }
}

interface Model {
  conversations: Conversation[]
}
type Cmd = fc.AsyncCommand<Model, World>

function command(
  label: string,
  check: (conversations: Conversation[]) => boolean,
  act: (world: World) => Promise<void>
): Cmd {
  return {
    check: model => check(model.conversations),
    run: async (_model, world) => {
      await world.settle(act(world))
      expect(world.violations).toEqual([])
    },
    toString: () => label,
  }
}

const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      do: fc.constant('lookup' as const),
      outcome: fc.constantFrom(...(Object.keys(OUTCOMES) as Outcome[])),
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      do: fc.constant('write' as const),
      target: fc.constantFrom(...SHARED_TARGETS, ...OWN_TARGETS),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      do: fc.constant('search' as const),
      of: fc.constantFrom('mine' as const, 'theirs' as const),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ do: 'notes' as const }) },
  { weight: 3, arbitrary: fc.constant({ do: 'approval' as const }) }
)

const ask: fc.Arbitrary<Ask> = fc.record({
  steps: fc.array(step, { maxLength: 5 }),
  words: fc.constantFrom(10, 2_000, 8_000),
  // From one that holds everything to one that keeps only the last turns.
  contextWindowTokens: fc.oneof(fc.constant(200_000), fc.integer({ min: 10_000, max: 90_000 })),
})
/** Mostly the first one: a cut in the middle of a turn needs several turns before it. */
const which = fc.oneof({ weight: 3, arbitrary: fc.constant(0) }, fc.nat({ max: 2 }))

/** A suspended conversation; only the process that suspended it can go on with its executor. */
function resumable(all: Conversation[], how: Resume): Conversation | undefined {
  return all.find(({ suspended }) => suspended && (how !== 'same' || suspended.sameProcess))
}

const oneTurn = fc.tuple(which, ask).map(([c, a]) =>
  command(
    `ask(${c}, ${JSON.stringify(a)})`,
    all => !all[c].suspended,
    world => world.ask(world.conversations[c], a)
  )
)

const commands = [
  // Drawn with the same chance each, so a turn is listed more than once.
  oneTurn,
  oneTurn,
  oneTurn,
  fc.tuple(which, ask, ask).map(([c, a, b]) =>
    command(
      `askBoth(${c}, ${JSON.stringify(a)}, ${JSON.stringify(b)})`,
      all => !all[c].suspended && !all[(c + 1) % 3].suspended,
      async world => {
        await Promise.all([
          world.ask(world.conversations[c], a),
          world.ask(world.conversations[(c + 1) % 3], b),
        ])
      }
    )
  ),
  ...(['same', 'cold', 'restart'] as const).map(how =>
    fc.option(ask).map(beside =>
      command(
        `decide(${how}, ${JSON.stringify(beside)})`,
        all => !!resumable(all, how),
        world => world.decide(how, beside)
      )
    )
  ),
  fc.constant(
    command(
      'evict',
      () => true,
      world => world.evict()
    )
  ),
  fc.constant(
    command(
      'restart',
      () => true,
      world => world.restart()
    )
  ),
]

const savedPrePrune = appConfig.compactionPrePruneEnabled

async function runModel(s: fc.Scheduler, prePrune: boolean, drawn: Iterable<Cmd>): Promise<void> {
  // Without it a long tool result makes compaction cut turns instead.
  appConfig.compactionPrePruneEnabled = prePrune
  const world = new World(s)
  try {
    await world.prepare()
    await fc.asyncModelRun(
      () => ({ model: { conversations: world.conversations }, real: world }),
      drawn
    )
    await world.settle(world.checkSearch())
    expect(world.violations).toEqual([])
  } finally {
    await world.close()
    vi.restoreAllMocks()
  }
}

async function compactions(): Promise<Record<string, number>> {
  const totals: Record<string, number> = {}
  for (const { labels, value } of (await clerumCompactionTotal.get()).values) {
    if (labels.outcome === 'ok') totals[String(labels.tier)] = value
  }
  return totals
}

afterEach(() => {
  appConfig.compactionPrePruneEnabled = savedPrePrune
  vi.restoreAllMocks()
})

describe('shared memory over random histories', () => {
  it(
    'is refused exactly while a turn can hold a directory answer',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.boolean(),
          fc.commands(commands, { maxCommands: 20, size: 'max' }),
          runModel
        ),
        { numRuns: NUM_RUNS, seed: SEED, path: process.env.DIRECTORY_MODEL_PATH }
      )
      // The runs reached every case the property is about.
      const { move_to_workspace = 0, summarize = 0, truncate = 0 } = await compactions()
      const { refusedAfterResume, ...counts } = seen
      const reached = {
        ...counts,
        ...refusedAfterResume,
        archives: move_to_workspace,
        summaries: summarize,
        truncations: truncate,
        eventsInFlight: maxInFlight >= 2 ? maxInFlight : 0,
      }
      expect(Object.entries(reached).filter(([, times]) => times === 0)).toEqual([])
    },
    PROPERTY_TIMEOUT_MS
  )
})

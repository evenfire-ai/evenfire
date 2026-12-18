import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { CatalogFeedKey } from '../catalogFeeds.types'
import { deletedChatIdsForScope } from '../useChatListController'
import {
  type FeedsHarness,
  SCOPE,
  type UnreadWriteOutcome,
  createFeedsHarness,
} from './__fixtures__/catalogFeedsHarness'
import type { FakeCatalogServer } from './__fixtures__/fakeCatalogServer'

/**
 * Model-based oracle of the unread badge over the real feeds engine and a real
 * `ChatStore` on disk. Commands are the events that touch the flag (opening a
 * chat, a hidden terminal, local index reads through the engine and through a
 * facade, heads and tails, a host hold and its release, an agent feed mounted
 * late, a sign-out and sign-in to the same scope); a
 * scheduler orders every local index read and every disk write, so a read can
 * sample the disk before or after any write it races with.
 *
 * The reference is trivial on purpose: at rest every chat a feed lists shows
 * the flag the disk holds. The disk itself is modelled independently of the
 * store (a write that main rejected before writing leaves it as it was), and
 * the store is checked against the model too.
 */

const T0 = Date.parse('2026-12-01T12:00:00Z')
const X = 'agent-x'
const Y = 'agent-y'
const SHARED = 'chat-a'
const OTHER = 'chat-u'
/** Same chat id under two agents, plus an unrelated chat. */
const CHATS = [
  { agent: X, chatId: SHARED },
  { agent: Y, chatId: SHARED },
  { agent: X, chatId: OTHER },
] as const
type ChatRef = (typeof CHATS)[number]
const keyOf = (chat: { agent: string; chatId: string }) => `${chat.agent}:${chat.chatId}`

/**
 * Newer sessions of X, drawn per run. Up to 47 leave every tracked chat on the
 * first page (a head brings it); 48 and 49 split them, the last ones on a
 * tail; a full page (50) puts all of them on a tail. A flat draw over 0..50
 * would reach a tail in only a few runs, so the split and full counts get
 * half of the draws.
 */
const fillersArb = fc.oneof(fc.constantFrom(48, 49, 50), fc.integer({ min: 0, max: 47 }))
const fillers = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    dbRow(X, `filler-${String(i).padStart(3, '0')}`, T0 - i * 1000)
  )

interface World {
  h: FeedsHarness
  scheduler: fc.Scheduler
  /** The model of the disk. */
  disk: Map<string, boolean>
  blocked: Set<string>
  mounted: Set<CatalogFeedKey>
  generation: number
  /** Index reads the engine must issue for scope entries and list changes. */
  triggeredReads: number
  /**
   * Writes main rejected that settled in the session that issued them; each
   * can end at most one batch that reads the disk again.
   */
  rejectedWrites: number
  /**
   * Rejected writes not answered yet. A scope change takes them out of the
   * budget: they settle for a mask that is gone and must read nothing.
   */
  rejectedInFlight: Set<object>
  /** Writes of a chat not answered yet. */
  inFlight: Map<string, number>
  /**
   * Chats with a write in flight across a scope change, and no write since
   * that main queues behind it nor a read begun once it settled: the new
   * scope's first read may sample the disk before that write lands. Accepted
   * until the next such write or read, which must bring the disk's flag back.
   */
  excused: Set<string>
}

type Model = { blocked: Set<string>; mounted: Set<CatalogFeedKey> }

const writeOutcome = fc.constantFrom<UnreadWriteOutcome>('ok', 'ok', 'before-write', 'after-write')

/** The disk after a write main received: only a rejection before writing leaves it. */
function applyWrite(world: World, chat: ChatRef, value: boolean, outcome: UnreadWriteOutcome) {
  if (outcome !== 'before-write') world.disk.set(keyOf(chat), value)
}

/**
 * A local index read of the agent begins: it samples the disk after every
 * write already answered, so it lifts the excuse of a chat with none in flight.
 */
function readBegins(world: World, agent: string) {
  for (const key of [...world.excused]) {
    if (key.startsWith(`${agent}:`) && (world.inFlight.get(key) ?? 0) === 0) {
      world.excused.delete(key)
    }
  }
}

function scheduledWrite(
  world: World,
  kind: 'mark' | 'clear',
  chat: ChatRef,
  outcome: UnreadWriteOutcome
) {
  const key = keyOf(chat)
  // The model applies writes in emission order, which is main's order per agent.
  applyWrite(world, chat, kind === 'mark', outcome)
  const rejection = outcome === 'ok' ? null : {}
  if (rejection) {
    world.rejectedWrites += 1
    world.rejectedInFlight.add(rejection)
  }
  // A write rejected before writing does not wait in main's queue.
  if (outcome !== 'before-write') world.excused.delete(key)
  world.inFlight.set(key, (world.inFlight.get(key) ?? 0) + 1)
  // Main receives the write now (its queue order is the emission order); the
  // scheduler decides when main gets to it.
  const write = world.h.unreadWrite(
    kind,
    chat.agent,
    chat.chatId,
    outcome,
    world.scheduler.schedule(Promise.resolve(), `${kind} ${key} ${outcome}`)
  )
  const settled = () => {
    world.inFlight.set(key, world.inFlight.get(key)! - 1)
    if (rejection) world.rejectedInFlight.delete(rejection)
  }
  write.then(settled, settled)
  return write
}

class Open implements fc.AsyncCommand<Model, World> {
  constructor(
    readonly chat: ChatRef,
    readonly first: UnreadWriteOutcome,
    readonly second: UnreadWriteOutcome | null
  ) {}
  check = () => true
  async run(_model: Model, world: World) {
    // With the state machine's flag set an opening clears twice, else once.
    for (const outcome of this.second === null ? [this.first] : [this.first, this.second]) {
      world.h.feeds.clearUnread(
        this.chat.agent,
        this.chat.chatId,
        scheduledWrite(world, 'clear', this.chat, outcome)
      )
    }
  }
  toString = () => `open(${keyOf(this.chat)}, ${this.first}, ${this.second})`
}

class Terminal implements fc.AsyncCommand<Model, World> {
  constructor(
    readonly chat: ChatRef,
    readonly outcome: UnreadWriteOutcome
  ) {}
  check = () => true
  async run(_model: Model, world: World) {
    world.h.feeds.markUnread(
      this.chat.agent,
      this.chat.chatId,
      scheduledWrite(world, 'mark', this.chat, this.outcome)
    )
  }
  toString = () => `terminal(${keyOf(this.chat)}, ${this.outcome})`
}

/** An agent selected in the sidebar: the facade reads its index and folds it in. */
class FacadeRead implements fc.AsyncCommand<Model, World> {
  /** The read and its fold, settled; the disk read itself is not scheduled. */
  merged: Promise<unknown> = Promise.resolve()
  constructor(readonly agent: string) {}
  check = () => true
  async run(_model: Model, world: World) {
    const { h, scheduler } = world
    const token = h.feeds.beginLocalRead()
    readBegins(world, this.agent)
    this.merged = scheduler
      .schedule(Promise.resolve(), `facade ${this.agent}`)
      .then(() => h.store.getIndex(this.agent))
      .then(index =>
        h.feeds.facadeMerged(
          this.agent,
          { entries: index.chats, deletedChatIds: deletedChatIdsForScope(index, SCOPE) },
          token
        )
      )
  }
  toString = () => `facade(${this.agent})`
}

/** The agent leaves the access list and comes back: the engine re-reads its index. */
class Rejoin implements fc.AsyncCommand<Model, World> {
  constructor(readonly agent: string) {}
  check = () => true
  async run(_model: Model, world: World) {
    const { h } = world
    h.authority.agentNames = h.authority.agentNames.filter(name => name !== this.agent)
    h.feeds.agentNamesChanged()
    h.authority.agentNames = [...h.authority.agentNames, this.agent].sort()
    h.feeds.agentNamesChanged()
    world.triggeredReads += 1
  }
  toString = () => `rejoin(${this.agent})`
}

class Head implements fc.AsyncCommand<Model, World> {
  constructor(readonly key: CatalogFeedKey) {}
  check = (model: Readonly<Model>) => this.key === 'all' || model.mounted.has(this.key)
  async run(_model: Model, world: World) {
    world.h.feeds.requestHead(this.key, { forced: true })
  }
  toString = () => `head(${this.key})`
}

class Hold implements fc.AsyncCommand<Model, World> {
  constructor(readonly agent: string) {}
  check = (model: Readonly<Model>) => !model.blocked.has(this.agent)
  async run(model: Model, world: World) {
    model.blocked.add(this.agent)
    world.h.authority.blocked.add(this.agent)
  }
  toString = () => `hold(${this.agent})`
}

class Release implements fc.AsyncCommand<Model, World> {
  constructor(readonly agent: string) {}
  check = (model: Readonly<Model>) => model.blocked.has(this.agent)
  async run(model: Model, world: World) {
    model.blocked.delete(this.agent)
    world.h.authority.blocked.delete(this.agent)
    world.h.feeds.releaseHosts([this.agent])
  }
  toString = () => `release(${this.agent})`
}

class MountAgentFeed implements fc.AsyncCommand<Model, World> {
  constructor(readonly agent: string) {}
  check = (model: Readonly<Model>) => !model.mounted.has(`agent:${this.agent}`)
  async run(model: Model, world: World) {
    model.mounted.add(`agent:${this.agent}`)
    world.mounted.add(`agent:${this.agent}`)
    world.h.feeds.mountFeed(`agent:${this.agent}`)
  }
  toString = () => `mount(agent:${this.agent})`
}

/** A feed asks for its next page; the rows it brings take what this device knows. */
class Tail implements fc.AsyncCommand<Model, World> {
  constructor(readonly key: CatalogFeedKey) {}
  check = (model: Readonly<Model>) => this.key === 'all' || model.mounted.has(this.key)
  async run(_model: Model, world: World) {
    world.h.feeds.loadMore(this.key)
  }
  toString = () => `tail(${this.key})`
}

/**
 * Sign-out and sign-in to the same scope: reads, facade reads and writes in
 * flight belong to the previous mask and must change nothing in the new one.
 */
class Scope implements fc.AsyncCommand<Model, World> {
  check = () => true
  async run(_model: Model, world: World) {
    const { h } = world
    for (const [key, count] of world.inFlight) if (count > 0) world.excused.add(key)
    world.rejectedWrites -= world.rejectedInFlight.size
    world.rejectedInFlight.clear()
    h.feeds.leaveScope()
    world.generation += 1
    h.feeds.enterScope({
      generation: world.generation,
      scope: 'scope-a',
      sameUser: true,
      authorityScope: SCOPE,
    })
    world.triggeredReads += h.authority.agentNames.length
  }
  toString = () => 'scope'
}

/** Lets the scheduler settle some of the reads and writes in flight, in its order. */
class Step implements fc.AsyncCommand<Model, World> {
  constructor(readonly count: number) {}
  check = () => true
  async run(_model: Model, world: World) {
    for (let i = 0; i < this.count && world.scheduler.count() > 0; i += 1) {
      await world.scheduler.waitOne()
      await world.h.settle()
    }
  }
  toString = () => `step(${this.count})`
}

const chatArb = fc.constantFrom(...CHATS)
const agentArb = fc.constantFrom(X, Y)
const commandsArb = fc.commands(
  [
    fc
      .tuple(chatArb, writeOutcome, fc.option(writeOutcome, { nil: null }))
      .map(([chat, first, second]) => new Open(chat, first, second)),
    fc.tuple(chatArb, writeOutcome).map(([chat, outcome]) => new Terminal(chat, outcome)),
    agentArb.map(agent => new FacadeRead(agent)),
    agentArb.map(agent => new Rejoin(agent)),
    fc.constantFrom<CatalogFeedKey>('all', `agent:${X}`).map(key => new Head(key)),
    agentArb.map(agent => new Hold(agent)),
    agentArb.map(agent => new Release(agent)),
    fc.constant(new MountAgentFeed(X)),
    fc.constantFrom<CatalogFeedKey>('all', `agent:${X}`).map(key => new Tail(key)),
    fc.constant(new Scope()),
    fc.integer({ min: 1, max: 4 }).map(count => new Step(count)),
  ],
  { maxCommands: 14 }
)

/** No read or write in flight, every host released, every head answered. */
async function toRest(world: World) {
  const { h, scheduler } = world
  for (const agent of [...world.blocked]) {
    world.blocked.delete(agent)
    h.authority.blocked.delete(agent)
    h.feeds.releaseHosts([agent])
  }
  for (let round = 0; round < 50; round += 1) {
    await h.settle()
    if (scheduler.count() === 0) break
    await scheduler.waitAll()
  }
  await h.settle()
  expect(scheduler.count()).toBe(0)
  // A head after the last write, then every page: every chat is listed again.
  for (const key of ['all', ...world.mounted] as CatalogFeedKey[]) {
    h.feeds.requestHead(key, { forced: true })
  }
  await h.settle()
  for (let page = 0; page < 5; page += 1) {
    for (const key of ['all', ...world.mounted] as CatalogFeedKey[]) {
      if (h.feeds.catalogFeed(key).canPaginate) h.feeds.loadMore(key)
    }
    await h.settle()
  }
}

async function checkAtRest(world: World) {
  const { h } = world
  for (const chat of CHATS) {
    const disk = world.disk.get(keyOf(chat))
    // The model of the disk is the store's disk.
    expect(await h.diskUnread(chat.agent, chat.chatId), `disk ${keyOf(chat)}`).toBe(disk)
    for (const key of ['all', ...world.mounted] as CatalogFeedKey[]) {
      if (key !== 'all' && key !== `agent:${chat.agent}`) continue
      const shown = h.shownUnread(key, chat.agent, chat.chatId)
      expect(shown, `${key} lists ${keyOf(chat)}`).toBeDefined()
      if (world.excused.has(keyOf(chat))) continue
      expect(shown, `${key} shows ${keyOf(chat)}`).toBe(disk)
    }
  }
  // Cost: the disk is read again only for a batch with a rejected write.
  const rereads = h.indexReads.length - world.triggeredReads
  expect(rereads, 'reads beyond scope entries and list changes').toBeGreaterThanOrEqual(0)
  expect(rereads, 're-reads without a rejected write').toBeLessThanOrEqual(world.rejectedWrites)
}

/** Runs in which some tracked chat reached a feed through a head, and through a tail. */
interface PageReach {
  head: number
  tail: number
}

/**
 * Watches the catalog responses the engine itself requested in this run and
 * counts, once per run, whether a tracked chat came in a head and in a tail.
 */
function recordPageReach(reach: PageReach) {
  const catalog = (
    window as unknown as { clerum: { catalog: Pick<FakeCatalogServer, 'listSessions'> } }
  ).clerum.catalog
  const list = catalog.listSessions
  const tracked = new Set(CHATS.map(keyOf))
  const seen = new Set<'head' | 'tail'>()
  catalog.listSessions = async query => {
    const page = await list(query)
    const kind = query?.cursor ? 'tail' : 'head'
    if (
      !seen.has(kind) &&
      page.items.some(item => tracked.has(keyOf({ agent: item.agent, chatId: item.chatId })))
    ) {
      seen.add(kind)
      reach[kind] += 1
    }
    return page
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(T0 + 60_000)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const seeds = (process.env.CATALOG_UNREAD_ORACLE_SEEDS ?? '3411,3412,3413').split(',').map(Number)
const numRuns = Number(process.env.CATALOG_UNREAD_ORACLE_RUNS ?? 40)

/** One run of the oracle: a world on a fresh store, the commands, rest, the check. */
async function runOracle(
  scheduler: fc.Scheduler,
  initial: readonly boolean[],
  commands: Iterable<fc.AsyncCommand<Model, World>>,
  fillerCount: number,
  reach?: PageReach,
  /** Checks run once their command and its settle are done, before rest. */
  checkpoints?: ReadonlyMap<fc.AsyncCommand<Model, World>, (world: World) => Promise<void>>
) {
  const disk = new Map(CHATS.map((chat, i) => [keyOf(chat), initial[i]!]))
  // The engine's own index reads begin through the gate.
  let onReadBegin: (agent: string) => void = () => undefined
  const h = await createFeedsHarness({
    agents: [X, Y],
    local: async store => {
      for (const chat of CHATS) {
        await store.createChat(chat.agent, chat.chatId, {
          updatedAt: new Date(T0 - 3_600_000).toISOString(),
        })
        if (disk.get(keyOf(chat))) await store.markUnreadTerminal(chat.agent, chat.chatId)
      }
    },
    readGate: agent => {
      onReadBegin(agent)
      return scheduler.schedule(Promise.resolve(), `read ${agent}`)
    },
  })
  h.server.setRows([
    ...fillers(fillerCount),
    ...CHATS.map(chat => dbRow(chat.agent, chat.chatId, T0 - 3_600_000)),
  ])
  if (reach) recordPageReach(reach)
  const world: World = {
    h,
    scheduler,
    disk,
    blocked: new Set(),
    mounted: new Set(),
    generation: 1,
    triggeredReads: 2,
    rejectedWrites: 0,
    rejectedInFlight: new Set(),
    inFlight: new Map(),
    excused: new Set(),
  }
  onReadBegin = agent => readBegins(world, agent)
  try {
    await h.start(['all'])
    const model: Model = { blocked: world.blocked, mounted: world.mounted }
    for (const command of commands) {
      if (!command.check(model)) continue
      await command.run(model, world)
      await h.settle()
      await checkpoints?.get(command)?.(world)
    }
    await toRest(world)
    await checkAtRest(world)
  } finally {
    h.feeds.dispose()
    vi.unstubAllGlobals()
  }
}

for (const seed of seeds) {
  it(`at rest every listed chat shows the disk's unread flag (seed ${seed})`, async () => {
    const reach: PageReach = { head: 0, tail: 0 }
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(fc.boolean(), { minLength: CHATS.length, maxLength: CHATS.length }),
        commandsArb,
        fillersArb,
        (scheduler, initial, commands, fillerCount) =>
          runOracle(scheduler, initial, commands, fillerCount, reach)
      ),
      { seed, numRuns, endOnFailure: true }
    )
    // The overlay of a page runs on heads and on tails; the filler draw must
    // keep both paths in a good share of the runs, or the oracle stops seeing one.
    const floor = Math.ceil(numRuns / 5)
    expect(reach.head, 'runs with a tracked chat served by a head').toBeGreaterThanOrEqual(floor)
    expect(reach.tail, 'runs with a tracked chat served by a tail').toBeGreaterThanOrEqual(floor)
  }, 120_000)
}

it("a read begun once the previous session's refused mark settled brings the disk's flag back", async () => {
  // Main writes the mark and refuses it after writing, unanswered across the
  // sign-in: the new session's first read samples the disk before the mark
  // lands, so the list shows the flag stale and the rest check excuses it. The
  // facade read begun once the mark settled is not excused and must bring it back.
  const scheduler = fc.sample(fc.scheduler(), { seed: 3414, numRuns: 1 })[0]!
  const [chat] = CHATS
  const shownInAll = (world: World) => world.h.shownUnread('all', chat.agent, chat.chatId)
  const markSettled = new Step(20)
  const facade = new FacadeRead(X)
  const facadeSettled = new Step(20)
  await runOracle(
    scheduler,
    [false, false, false],
    [new Terminal(chat, 'after-write'), new Scope(), markSettled, facade, facadeSettled],
    0,
    undefined,
    new Map([
      [
        markSettled,
        async world => {
          expect(await world.h.diskUnread(chat.agent, chat.chatId), 'the mark is on disk').toBe(
            true
          )
          expect(shownInAll(world), 'the list shows the flag stale before the facade read').toBe(
            false
          )
        },
      ],
      [
        facadeSettled,
        async world => {
          await facade.merged
          await world.h.settle()
          expect(shownInAll(world), 'the facade read brings the flag back').toBe(true)
        },
      ],
    ])
  )
})

it('a mark of the previous session refused after the sign-in reads nothing in the new one', async () => {
  const scheduler = fc.sample(fc.scheduler(), { seed: 3415, numRuns: 1 })[0]!
  await runOracle(
    scheduler,
    [false, false, false],
    [new Terminal(CHATS[0], 'before-write'), new Scope(), new Step(20)],
    0
  )
})

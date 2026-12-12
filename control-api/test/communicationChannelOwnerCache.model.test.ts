import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  type CommunicationChannelOwnerReadOutcome,
  createCommunicationChannelOwnerCache,
} from '../src/services/communicationChannelReader.js'

// Model-based test of the owner cache of the Slack delivery claim. Commands:
// claim(host, ref), move(ref, host), delete(ref), blank(ref), advance(ms),
// failNextRead and settle(n). The fast-check scheduler decides which open read
// finishes next, so an older read can finish after a newer one. The real cache
// runs with an injected clock; the only fake is `readOwner`, which samples the
// channel's state when its read finishes, as an apiserver read returns the
// state of one instant between its start and its end.
//
// At rest, with every read finished:
// - a claim that passed was made by a Host that owned the channel at some
//   instant in the 30 seconds before the answer;
// - a claim whose read found the caller as owner passed;
// - the hits and reads follow the ordering rule: a read's result changes the
//   entry of its ref only when the read started after the read that wrote the
//   entry; an owner is kept 30 seconds from its read's start; a missing channel
//   removes the entry; a blank owner and a failed read leave it;
// - so the owner's claims read at most once per ref per 30 seconds, except
//   when reads overlap or a newer read removed the entry.

const TTL_MS = 30_000
const HOSTS = ['host-a', 'host-b', 'host-c'] as const
const REFS = ['channels/cc-a', 'channels/cc-b'] as const

type ChannelState = { kind: 'owner'; owner: string } | { kind: 'not_found' } | { kind: 'no_owner' }

type Read = {
  seq: number
  ref: string
  startedAt: number
  outcome?: ChannelState | { kind: 'error' }
  finishedAt?: number
}

type Claim = {
  host: string
  ref: string
  calledAt: number
  read: Read | null
  answer?: boolean
  rejected?: boolean
}

type Event = { kind: 'claim'; claim: Claim } | { kind: 'readFinished'; read: Read }

type World = {
  clock: number
  channels: Map<string, ChannelState>
  history: Map<string, Array<{ at: number; state: ChannelState }>>
  reads: Read[]
  claims: Claim[]
  events: Event[]
  pending: Array<Promise<unknown>>
  failNextRead: boolean
  scheduler: fc.Scheduler
  cache: ReturnType<typeof createCommunicationChannelOwnerCache>
}

function setState(world: World, ref: string, state: ChannelState): void {
  world.channels.set(ref, state)
  world.history.get(ref)!.push({ at: world.clock, state })
}

function newWorld(scheduler: fc.Scheduler): World {
  const world = {
    clock: 0,
    channels: new Map<string, ChannelState>(),
    history: new Map<string, Array<{ at: number; state: ChannelState }>>(),
    reads: [] as Read[],
    claims: [] as Claim[],
    events: [] as Event[],
    pending: [] as Array<Promise<unknown>>,
    failNextRead: false,
    scheduler,
  } as World
  for (const ref of REFS) {
    world.history.set(ref, [])
    setState(world, ref, { kind: 'owner', owner: HOSTS[0] })
  }
  world.cache = createCommunicationChannelOwnerCache({
    ttlMs: TTL_MS,
    // Above the number of refs: eviction never runs here.
    maxEntries: 64,
    now: () => world.clock,
    readOwner: ref => {
      const read: Read = { seq: world.reads.length + 1, ref, startedAt: world.clock }
      world.reads.push(read)
      const fails = world.failNextRead
      world.failNextRead = false
      return scheduler.schedule(Promise.resolve(), `read ${read.seq} of ${ref}`).then(() => {
        read.finishedAt = world.clock
        world.events.push({ kind: 'readFinished', read })
        if (fails) {
          read.outcome = { kind: 'error' }
          throw new Error('apiserver unavailable')
        }
        const state = world.channels.get(ref)!
        read.outcome = state
        return state as CommunicationChannelOwnerReadOutcome
      })
    },
  })
  return world
}

class ClaimCommand implements fc.AsyncCommand<object, World> {
  constructor(
    readonly host: string,
    readonly ref: string
  ) {}
  check = () => true
  async run(_model: object, world: World): Promise<void> {
    const before = world.reads.length
    const claim: Claim = { host: this.host, ref: this.ref, calledAt: world.clock, read: null }
    world.events.push({ kind: 'claim', claim })
    world.claims.push(claim)
    const answer = world.cache.ownerIs(this.ref, this.host)
    if (world.reads.length > before) claim.read = world.reads[world.reads.length - 1]
    world.pending.push(
      answer.then(
        value => {
          claim.answer = value
        },
        () => {
          claim.rejected = true
        }
      )
    )
    await flush()
  }
  toString = () => `claim(${this.host}, ${this.ref})`
}

class StateCommand implements fc.AsyncCommand<object, World> {
  constructor(
    readonly ref: string,
    readonly state: ChannelState
  ) {}
  check = () => true
  async run(_model: object, world: World): Promise<void> {
    setState(world, this.ref, this.state)
  }
  toString = () =>
    this.state.kind === 'owner'
      ? `move(${this.ref}, ${this.state.owner})`
      : this.state.kind === 'not_found'
        ? `delete(${this.ref})`
        : `blank(${this.ref})`
}

class AdvanceCommand implements fc.AsyncCommand<object, World> {
  constructor(readonly ms: number) {}
  check = () => true
  async run(_model: object, world: World): Promise<void> {
    world.clock += this.ms
  }
  toString = () => `advance(${this.ms})`
}

class FailNextReadCommand implements fc.AsyncCommand<object, World> {
  check = () => true
  async run(_model: object, world: World): Promise<void> {
    world.failNextRead = true
  }
  toString = () => 'failNextRead'
}

class SettleCommand implements fc.AsyncCommand<object, World> {
  constructor(readonly count: number) {}
  check = () => true
  async run(_model: object, world: World): Promise<void> {
    const n = Math.min(this.count, world.scheduler.count())
    if (n > 0) await world.scheduler.waitNext(n)
    await flush()
  }
  toString = () => `settle(${this.count})`
}

const flush = () => new Promise(done => setImmediate(done))

/** Whether `host` owned `ref` at some instant of (`end` - TTL, `end`]. */
function ownedWithin(world: World, ref: string, host: string, end: number): boolean {
  const changes = world.history.get(ref)!
  return changes.some((change, i) => {
    if (change.state.kind !== 'owner' || change.state.owner !== host) return false
    const until = i + 1 < changes.length ? changes[i + 1].at : Number.POSITIVE_INFINITY
    return change.at <= end && until > end - TTL_MS
  })
}

/** Replays the events with the ordering rule and checks every claim against it. */
function checkOrderingRule(world: World): void {
  const entries = new Map<string, { owner: string; seq: number; expiresAt: number }>()
  for (const event of world.events) {
    if (event.kind === 'claim') {
      const { claim } = event
      const entry = entries.get(claim.ref)
      const hit =
        entry !== undefined && entry.owner === claim.host && claim.calledAt < entry.expiresAt
      expect({
        claim: `${claim.host} ${claim.ref} @${claim.calledAt}`,
        read: claim.read !== null,
      }).toEqual({
        claim: `${claim.host} ${claim.ref} @${claim.calledAt}`,
        read: !hit,
      })
      if (hit) expect(claim.answer).toBe(true)
      continue
    }
    const { read } = event
    const outcome = read.outcome!
    const entry = entries.get(read.ref)
    const newer = entry === undefined || read.seq > entry.seq
    if (outcome.kind === 'owner' && newer) {
      entries.set(read.ref, {
        owner: outcome.owner,
        seq: read.seq,
        expiresAt: read.startedAt + TTL_MS,
      })
    }
    if (outcome.kind === 'not_found' && entry !== undefined && newer) entries.delete(read.ref)
  }
}

const claimArb = fc
  .tuple(fc.constantFrom(...HOSTS), fc.constantFrom(...REFS))
  .map(([host, ref]) => new ClaimCommand(host, ref))
const moveArb = fc
  .tuple(fc.constantFrom(...REFS), fc.constantFrom(...HOSTS))
  .map(([ref, host]) => new StateCommand(ref, { kind: 'owner', owner: host }))
const deleteArb = fc.constantFrom(...REFS).map(ref => new StateCommand(ref, { kind: 'not_found' }))
const blankArb = fc.constantFrom(...REFS).map(ref => new StateCommand(ref, { kind: 'no_owner' }))
const advanceArb = fc
  .oneof(fc.constantFrom(1, 29_999, 30_000, 30_001), fc.integer({ min: 1, max: 45_000 }))
  .map(ms => new AdvanceCommand(ms))
const failArb = fc.constant(new FailNextReadCommand())
const settleArb = fc.integer({ min: 1, max: 3 }).map(n => new SettleCommand(n))

describe('communication channel owner cache model', () => {
  it('claims pass only for a recent owner, an owner is answered on its first claim, and an older read never replaces or removes an entry a newer read stored', async () => {
    // Witnesses that the runs exercised the cache: claims answered from an
    // entry, claims that read, and reads that finished out of start order.
    const seen = { hits: 0, reads: 0, outOfOrder: 0 }
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        // One weighted arbitrary: claims and settles dominate, so entries are
        // stored and then hit, replaced or removed within one run.
        fc.commands(
          [
            fc.oneof(
              { arbitrary: claimArb, weight: 8 },
              { arbitrary: settleArb, weight: 5 },
              { arbitrary: moveArb, weight: 2 },
              { arbitrary: deleteArb, weight: 1 },
              { arbitrary: blankArb, weight: 1 },
              { arbitrary: advanceArb, weight: 2 },
              { arbitrary: failArb, weight: 1 }
            ),
          ],
          { maxCommands: 60, size: 'max' }
        ),
        async (scheduler, commands) => {
          const world = newWorld(scheduler)
          await fc.asyncModelRun(() => ({ model: {}, real: world }), commands)
          // At rest: every read finished and every claim answered.
          await scheduler.waitIdle()
          await Promise.all(world.pending)
          expect(world.reads.every(read => read.outcome !== undefined)).toBe(true)

          for (const claim of world.claims) {
            if (claim.rejected) {
              expect(claim.read?.outcome).toEqual({ kind: 'error' })
              continue
            }
            const answeredAt = claim.read ? claim.read.finishedAt! : claim.calledAt
            // A pass needs an owner at some instant of the last 30 seconds.
            if (claim.answer) {
              expect({
                claim: `${claim.host} ${claim.ref} @${answeredAt}`,
                owned: ownedWithin(world, claim.ref, claim.host, answeredAt),
              }).toEqual({ claim: `${claim.host} ${claim.ref} @${answeredAt}`, owned: true })
            }
            // A read that found the caller as owner passes it.
            if (claim.read) {
              const outcome = claim.read.outcome!
              expect(claim.answer).toBe(outcome.kind === 'owner' && outcome.owner === claim.host)
            }
          }
          checkOrderingRule(world)
          seen.hits += world.claims.filter(claim => claim.read === null).length
          seen.reads += world.reads.length
          const finishOrder = world.events.flatMap(event =>
            event.kind === 'readFinished' ? [event.read.seq] : []
          )
          if (finishOrder.some((seq, i) => i > 0 && seq < finishOrder[i - 1])) seen.outOfOrder += 1
        }
      ),
      { numRuns: 400 }
    )
    expect(seen.hits).toBeGreaterThan(0)
    expect(seen.reads).toBeGreaterThan(0)
    expect(seen.outOfOrder).toBeGreaterThan(0)
  })
})

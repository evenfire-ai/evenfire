import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { confirmTelegramProviderEventChallenge } from '../src/services/workflowApprovalMediumTelegramProviderEventService.js'
import {
  TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
  telegramApprovalTargetIdOrNull,
  telegramProviderEventCodeHash,
} from '../src/services/workflowApprovalMediumTelegramVerificationService.js'

// Model-based test of the Telegram code confirm
// (confirmTelegramProviderEventChallenge) on the real service code. Doubles
// sit only at the boundaries:
// - the gateway (getResource, mutateResource) over an in-memory channel store;
// - ../src/db.js (pool.query and withTransaction, whose db.query is the same
//   fake) over an in-memory challenge and account store. The fake recognises
//   these statements of the confirm path and throws on any other one:
//     lookup            findMatchingTelegramProviderEventChallenge
//     challenge lock    loadPendingChallengeForUpdate
//     account conflict  validateChallengeBeforeAssociation
//     consume update    consumeChallengeAfterAssociation
//     identity select   isTelegramIdentityVerifiedForUser
//   It does not model row locks: no check below depends on them.
// - services/directory/index.js (getUserAgents, getTeamAgents, listTeams):
//   the user reaches HOST_A and HOST_B;
// - workflowApprovalMediumTelegramAccountService.js
//   (upsertVerifiedTelegramAccount), which records each account write.
//
// Commands: Confirm(caller, targets[(name, body hostRef)], code),
// MoveChannel(name, host), CreateChallenge(name, code), DeleteChannel(name),
// ConsumeRow(name, code), RetireRow(name, code) and Settle(n). Every gateway
// and database promise is held by the fast-check scheduler, so the steps of
// several confirms and the channel and row writes interleave.
//
// Checked at rest, with every promise settled:
// - Safety-1: every channel write and every account write was made by a
//   confirm whose token hostRefs contain the hostRef of the last read of that
//   channel inside the same confirm;
// - each written channel's last read hostRef is one of the body hostRefs named
//   for that channel;
// - Safety-2: each confirm that did not select a row on a named channel the
//   caller does not own gives the same answer and writes (the trace without
//   its `get` lines) when the same commands run in the same order against a
//   store where the challenges of every channel whose hostRef (at the
//   confirm's first read of it) is not in its token hostRefs are hidden from
//   it; a confirm that selected a row on a named channel the caller does not
//   own answers challenge_not_found;
// - Liveness-2: a confirm that answered other than 200 changed no challenge it
//   did not lock;
// - Cost-1: per confirm there is no `get` before the lookup, at most one `get`
//   before the first `mutate`, and a lookup whenever at least one named pair
//   is a Kubernetes name.

const model = vi.hoisted(() => ({
  HOST_A: 'host-tg-a',
  HOST_B: 'host-tg-b',
  query: null as
    | null
    | ((text: string, params: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>),
  directory: null as null | ((call: string) => void),
  accountWrite: null as null | ((userId: string, ref: string) => { ok: true; accountId: string }),
}))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const query = (text: unknown, params?: unknown[]) => {
    if (!model.query) throw new Error('model_db_not_bound')
    return model.query(String(text), params ?? [])
  }
  const fakePool = { query }
  return {
    ...actual,
    pool: fakePool,
    corePool: fakePool,
    withTransaction: async <T>(work: (db: unknown) => Promise<T>) => work({ query }),
  }
})

vi.mock('../src/services/directory/index.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/directory/index.js')>()
  const record = (call: string) => {
    if (!model.directory) throw new Error('model_directory_not_bound')
    model.directory(call)
  }
  return {
    ...actual,
    getUserAgents: async (userId: string) => {
      record(`getUserAgents ${userId}`)
      return { agentNames: [model.HOST_A, model.HOST_B] }
    },
    getTeamAgents: async (teamId: string) => {
      record(`getTeamAgents ${teamId}`)
      return { agentNames: [] }
    },
    listTeams: async (userId: string) => {
      record(`listTeams ${userId}`)
      return { items: [] }
    },
  }
})

vi.mock('../src/services/workflowApprovalMediumTelegramAccountService.js', async importOriginal => {
  const actual =
    await importOriginal<
      typeof import('../src/services/workflowApprovalMediumTelegramAccountService.js')
    >()
  return {
    ...actual,
    upsertVerifiedTelegramAccount: async (
      _db: unknown,
      userId: string,
      _identity: unknown,
      ref: string
    ) => {
      if (!model.accountWrite) throw new Error('model_accounts_not_bound')
      return model.accountWrite(userId, ref)
    },
  }
})

const { HOST_A, HOST_B } = model
const RECIPE = 'sandbox-recipes/fixture-recipe'
const NS = 'channels'
const USER = '6b2e8d2b-4c3f-4b7a-8d92-6f3b8c4d5e03'
const SENDER = '700000201'
const CHANNELS = ['tg-a', 'tg-a2', 'tg-b'] as const
const NAMES = ['tg-a', 'tg-a2', 'tg-b', 'gone', 'UPPER'] as const
const CALLERS = { hostA: [HOST_A], hostB: [HOST_B], recipe: [RECIPE] } as const
const BODY_HOSTS = [HOST_A, HOST_B, RECIPE] as const
const CODES = ['111111', '222222'] as const
const WRONG_CODE = '999999'

type CallerName = keyof typeof CALLERS

const flush = () => new Promise(done => setImmediate(done))

type Sched = {
  schedule<T>(task: Promise<T>, label?: string): Promise<T>
  count(): number
  waitNext(count: number): Promise<void>
}

type ChannelWrite = { name: string; lastReadHost: string | null | undefined }

type ConfirmRecord = {
  id: string
  callerHosts: string[]
  names: string[]
  bodyHosts: Map<string, string[]>
  startHosts: Map<string, string>
  ops: number
  trace: string[]
  firstReadIssued: Set<string>
  firstReads: Map<string, string | null>
  lastRead: Map<string, string | null>
  readsBeforeLookup: number
  lookups: number
  lookupSelected: { name: string } | null
  locked: Set<string>
  written: Set<string>
  writes: ChannelWrite[]
  accountWrites: ChannelWrite[]
  response?: string
}

type Challenge = {
  id: string
  name: string
  codeHash: string
  consumed: boolean
}

type Hide = { confirmId: string; channels: Set<string> }

type World = {
  scheduler: Sched
  hide: Hide | null
  channels: Map<string, Record<string, unknown>>
  challenges: Challenge[]
  accounts: Array<{ userId: string; ref: string }>
  confirms: Map<string, ConfirmRecord>
  executed: Array<fc.AsyncCommand<object, World>>
  pending: Array<Promise<unknown>>
  confirmSeq: number
  challengeSeq: number
  accountSeq: number
  mutateCalls: number
  gateway: unknown
}

const current = new AsyncLocalStorage<ConfirmRecord>()

function confirmInContext(): ConfirmRecord {
  const record = current.getStore()
  if (!record) throw new Error('model_call_outside_a_confirm')
  return record
}

function channelSpec(hostRef: string): Record<string, unknown> {
  return {
    hostRef,
    credentialsSecretRef: { name: 'tg-credentials' },
    telegramSettings: { botHandle: '@clerum_fixture_bot' },
    access: { users: [USER], teams: [] },
  }
}

function targetIdOf(name: string): string {
  const id = telegramApprovalTargetIdOrNull(NS, name)
  if (!id) throw new Error(`not a channel name: ${name}`)
  return id
}

function notFound(): Error {
  return Object.assign(new Error('not found'), { statusCode: 404 })
}

function classify(text: string): string {
  if (text.includes('c.code_hash = $2') && text.includes('c.provider_channel_id = ANY($3::text[])'))
    return 'lookup'
  if (text.includes('FROM workflow_approval_medium_challenges c') && text.includes('FOR UPDATE'))
    return 'challenge_lock'
  if (text.includes('FROM workflow_approval_medium_accounts') && text.includes('user_id <> $3'))
    return 'account_conflict'
  if (text.includes('SET consumed_at = NOW()')) return 'consume'
  if (
    text.includes('FROM workflow_approval_medium_accounts') &&
    text.includes('WHERE user_id = $1')
  )
    return 'identity_verified'
  throw new Error(`model_db_unrecognised_statement: ${text.replace(/\s+/g, ' ').slice(0, 120)}`)
}

function newWorld(scheduler: Sched, hide: Hide | null): World {
  const world: World = {
    scheduler,
    hide,
    channels: new Map(),
    challenges: [],
    accounts: [],
    confirms: new Map(),
    executed: [],
    pending: [],
    confirmSeq: 0,
    challengeSeq: 0,
    accountSeq: 0,
    mutateCalls: 0,
    gateway: null,
  }
  world.channels.set('tg-a', channelSpec(HOST_A))
  world.channels.set('tg-a2', channelSpec(HOST_A))
  world.channels.set('tg-b', channelSpec(HOST_B))
  addChallenge(world, 'tg-a', CODES[0])
  addChallenge(world, 'tg-b', CODES[1])

  const visible = (record: ConfirmRecord) =>
    world.challenges.filter(
      row =>
        !(world.hide && world.hide.confirmId === record.id && world.hide.channels.has(row.name))
    )
  const asRow = (row: Challenge) => ({
    id: row.id,
    userId: USER,
    userEmail: 'telegram-model@example.test',
    targetId: targetIdOf(row.name),
    isExpired: false,
    consumedAt: row.consumed ? new Date(0) : null,
  })
  const result = (rows: unknown[]) => ({ rows, rowCount: rows.length })

  world.gateway = {
    getResource(plural: string, name: string, namespace: string) {
      const record = confirmInContext()
      record.trace.push(`get ${plural} ${namespace}/${name}`)
      if (record.lookups === 0) record.readsBeforeLookup += 1
      const first = !record.firstReadIssued.has(name)
      record.firstReadIssued.add(name)
      const label = `${record.id}#${record.ops++} get ${name}`
      return scheduler.schedule(Promise.resolve(), label).then(() => {
        const spec = plural === 'communicationchannels' ? world.channels.get(name) : undefined
        const hostRef = spec ? String(spec.hostRef) : null
        if (first) record.firstReads.set(name, hostRef)
        record.lastRead.set(name, hostRef)
        if (!spec) throw notFound()
        return { metadata: { name, namespace }, spec: structuredClone(spec) }
      })
    },
    mutateResource(
      plural: string,
      name: string,
      mutate: (current: unknown) => unknown,
      namespace: string
    ) {
      const record = confirmInContext()
      record.trace.push(`mutate ${plural} ${namespace}/${name}`)
      const label = `${record.id}#${record.ops++} mutate ${name}`
      return scheduler.schedule(Promise.resolve(), label).then(async () => {
        const spec = world.channels.get(name)
        if (!spec) throw notFound()
        world.mutateCalls += 1
        record.writes.push({ name, lastReadHost: record.lastRead.get(name) })
        const next = (await mutate({
          metadata: { name, namespace },
          spec: structuredClone(spec),
        })) as {
          spec?: Record<string, unknown>
        } | null
        if (next?.spec) world.channels.set(name, structuredClone(next.spec))
        return next
      })
    },
  }

  model.query = (text, params) => {
    const record = confirmInContext()
    const kind = classify(text)
    record.trace.push(`sql ${kind} ${JSON.stringify(params)}`)
    if (kind === 'lookup') record.lookups += 1
    const label = `${record.id}#${record.ops++} sql ${kind}`
    return scheduler.schedule(Promise.resolve(), label).then(() => {
      const rows = visible(record)
      switch (kind) {
        case 'lookup': {
          const codeHash = String(params[1])
          const ids = params[2] as string[]
          const matches = rows
            .filter(row => row.codeHash === codeHash && ids.includes(targetIdOf(row.name)))
            .reverse()
          const selected = [
            ...matches.filter(row => !row.consumed),
            ...matches.filter(row => row.consumed),
          ][0]
          record.lookupSelected = selected ? { name: selected.name } : null
          return result(selected ? [asRow(selected)] : [])
        }
        case 'challenge_lock': {
          const id = String(params[0])
          record.locked.add(id)
          return result(rows.filter(row => row.id === id).map(asRow))
        }
        case 'consume': {
          const id = String(params[0])
          record.written.add(id)
          for (const row of rows) if (row.id === id) row.consumed = true
          return result([])
        }
        case 'account_conflict':
          return result(
            world.accounts.filter(account => account.userId !== params[2]).map(() => ({ id: 'x' }))
          )
        case 'identity_verified':
          return result(
            world.accounts.filter(account => account.userId === params[0]).map(() => ({ one: 1 }))
          )
        default:
          throw new Error(`model_db_unhandled_kind: ${kind}`)
      }
    })
  }
  model.directory = call => confirmInContext().trace.push(`dir ${call}`)
  model.accountWrite = (userId, ref) => {
    const record = confirmInContext()
    record.trace.push(`account ${ref}`)
    const name = ref.split('/')[1] ?? ''
    record.accountWrites.push({ name, lastReadHost: record.lastRead.get(name) })
    world.accounts.push({ userId, ref })
    world.accountSeq += 1
    return { ok: true, accountId: `account-${world.accountSeq}` }
  }
  return world
}

function addChallenge(world: World, name: string, code: string): void {
  world.challengeSeq += 1
  world.challenges.push({
    id: `challenge-${world.challengeSeq}`,
    name,
    codeHash: telegramProviderEventCodeHash(code),
    consumed: false,
  })
}

class ConfirmCommand implements fc.AsyncCommand<object, World> {
  constructor(
    readonly caller: CallerName,
    readonly targets: ReadonlyArray<readonly [string, string]>,
    readonly code: string
  ) {}
  check = () => true
  async run(_model: object, world: World): Promise<void> {
    world.executed.push(this)
    world.confirmSeq += 1
    const record: ConfirmRecord = {
      id: `C${world.confirmSeq}`,
      callerHosts: [...CALLERS[this.caller]],
      names: [...new Set(this.targets.map(([name]) => name))],
      bodyHosts: new Map(),
      startHosts: new Map(
        [...world.channels].map(([name, spec]) => [name, String(spec.hostRef)] as const)
      ),
      ops: 0,
      trace: [],
      firstReadIssued: new Set(),
      firstReads: new Map(),
      lastRead: new Map(),
      readsBeforeLookup: 0,
      lookups: 0,
      lookupSelected: null,
      locked: new Set(),
      written: new Set(),
      writes: [],
      accountWrites: [],
    }
    for (const [name, hostRef] of this.targets) {
      const hosts = record.bodyHosts.get(name) ?? []
      if (!hosts.includes(hostRef)) hosts.push(hostRef)
      record.bodyHosts.set(name, hosts)
    }
    world.confirms.set(record.id, record)
    const bodyTargets = this.targets.map(([name, hostRef]) => ({
      hostRef,
      communicationChannelNamespace: NS,
      communicationChannelName: name,
    }))
    const answer = current.run(record, () =>
      confirmTelegramProviderEventChallenge({
        gateway: world.gateway as never,
        callerHostRefs: record.callerHosts,
        code: this.code,
        providerUserId: SENDER,
        providerChannelId: SENDER,
        providerChannelType: 'private',
        providerTarget: bodyTargets[0],
        providerTargets: bodyTargets.length > 1 ? bodyTargets : undefined,
      })
    )
    world.pending.push(
      answer.then(
        value => {
          record.response = value.ok ? '200' : value.error
        },
        (err: unknown) => {
          record.response = `threw ${err instanceof Error ? err.message : String(err)}`
        }
      )
    )
    await flush()
  }
  toString = () =>
    `confirm(${this.caller}, [${this.targets.map(([n, h]) => `${n}@${h}`).join(', ')}], ${this.code})`
}

class MoveChannelCommand implements fc.AsyncCommand<object, World> {
  constructor(
    readonly name: (typeof CHANNELS)[number],
    readonly host: string
  ) {}
  check = () => true
  async run(_model: object, world: World): Promise<void> {
    world.executed.push(this)
    const spec = world.channels.get(this.name)
    if (!spec) return
    world.channels.set(this.name, { ...structuredClone(spec), hostRef: this.host })
  }
  toString = () => `move(${this.name}, ${this.host})`
}

class CreateChallengeCommand implements fc.AsyncCommand<object, World> {
  constructor(
    readonly name: (typeof CHANNELS)[number],
    readonly code: string
  ) {}
  check = () => true
  async run(_model: object, world: World): Promise<void> {
    world.executed.push(this)
    addChallenge(world, this.name, this.code)
  }
  toString = () => `createChallenge(${this.name}, ${this.code})`
}

class SettleCommand implements fc.AsyncCommand<object, World> {
  constructor(readonly count: number) {}
  check = () => true
  async run(_model: object, world: World): Promise<void> {
    world.executed.push(this)
    for (let step = 0; step < this.count && world.scheduler.count() > 0; step += 1) {
      await world.scheduler.waitNext(1)
      await flush()
    }
  }
  toString = () => `settle(${this.count})`
}

class DeleteChannelCommand implements fc.AsyncCommand<object, World> {
  constructor(readonly name: (typeof CHANNELS)[number]) {}
  check = () => true
  async run(_model: object, world: World): Promise<void> {
    world.executed.push(this)
    world.channels.delete(this.name)
  }
  toString = () => `deleteChannel(${this.name})`
}

function matchingRows(world: World, name: string, code: string): Challenge[] {
  const codeHash = telegramProviderEventCodeHash(code)
  return world.challenges.filter(row => row.name === name && row.codeHash === codeHash)
}

class ConsumeRowCommand implements fc.AsyncCommand<object, World> {
  constructor(
    readonly name: (typeof CHANNELS)[number],
    readonly code: string
  ) {}
  check = () => true
  async run(_model: object, world: World): Promise<void> {
    world.executed.push(this)
    const row = matchingRows(world, this.name, this.code)
      .reverse()
      .find(candidate => !candidate.consumed)
    if (row) row.consumed = true
  }
  toString = () => `consumeRow(${this.name}, ${this.code})`
}

class RetireRowCommand implements fc.AsyncCommand<object, World> {
  constructor(
    readonly name: (typeof CHANNELS)[number],
    readonly code: string
  ) {}
  check = () => true
  async run(_model: object, world: World): Promise<void> {
    world.executed.push(this)
    for (const row of matchingRows(world, this.name, this.code)) {
      if (!row.consumed) row.consumed = true
    }
  }
  toString = () => `retireRow(${this.name}, ${this.code})`
}

async function drain(world: World): Promise<void> {
  while (world.scheduler.count() > 0) {
    await world.scheduler.waitNext(1)
    await flush()
  }
  await Promise.all(world.pending)
}

class ReplayDivergence extends Error {}

// Resolves the held promises in a recorded order of labels. A label that is
// not pending when its turn comes means the run took another path.
class ReplayScheduler implements Sched {
  private readonly held = new Map<string, () => void>()
  private next = 0
  constructor(private readonly order: string[]) {}
  schedule<T>(task: Promise<T>, label?: string): Promise<T> {
    const key = String(label)
    return new Promise<void>(release => {
      this.held.set(key, release)
    }).then(() => task)
  }
  count(): number {
    return this.held.size
  }
  async waitNext(count: number): Promise<void> {
    for (let step = 0; step < count; step += 1) {
      const label = this.order[this.next]
      const release = label === undefined ? undefined : this.held.get(label)
      if (!release) {
        throw new ReplayDivergence(
          `expected ${label ?? '(end of order)'}, held: ${[...this.held.keys()].join(' | ')}`
        )
      }
      this.next += 1
      this.held.delete(label!)
      release()
      await flush()
    }
  }
}

function callerOwnsChannel(record: ConfirmRecord, name: string): boolean {
  const hostRef = record.firstReads.has(name)
    ? record.firstReads.get(name)
    : record.startHosts.get(name)
  return !!hostRef && record.callerHosts.includes(hostRef)
}

function hiddenChannelsFor(record: ConfirmRecord): Set<string> {
  const hidden = new Set<string>()
  for (const name of CHANNELS) {
    if (!callerOwnsChannel(record, name)) hidden.add(name)
  }
  return hidden
}

function selectedRowOnOwnedChannel(record: ConfirmRecord): boolean {
  if (!record.lookupSelected) return true
  return callerOwnsChannel(record, record.lookupSelected.name)
}

function observed(record: ConfirmRecord | undefined): { trace: string[]; response?: string } {
  return {
    trace: (record?.trace ?? []).filter(line => !line.startsWith('get ')),
    response: record?.response,
  }
}

async function replayFor(
  executed: Array<fc.AsyncCommand<object, World>>,
  order: string[],
  record: ConfirmRecord
): Promise<{ trace: string[]; response?: string } | string> {
  const world = newWorld(new ReplayScheduler(order), {
    confirmId: record.id,
    channels: hiddenChannelsFor(record),
  })
  try {
    for (const command of executed) await command.run({}, world)
    await drain(world)
  } catch (err) {
    if (err instanceof ReplayDivergence) return `diverged: ${err.message}`
    throw err
  }
  return observed(world.confirms.get(record.id))
}

const targetArb = fc.tuple(fc.constantFrom(...NAMES), fc.constantFrom(...BODY_HOSTS))
const confirmArb = fc
  .tuple(
    fc.constantFrom(...(Object.keys(CALLERS) as CallerName[])),
    fc.array(targetArb, { minLength: 1, maxLength: 3 }),
    fc.constantFrom(CODES[0], CODES[1], WRONG_CODE)
  )
  .map(([caller, targets, code]) => new ConfirmCommand(caller, targets, code))
const moveArb = fc
  .tuple(fc.constantFrom(...CHANNELS), fc.constantFrom(HOST_A, HOST_B))
  .map(([name, host]) => new MoveChannelCommand(name, host))
const createArb = fc
  .tuple(fc.constantFrom(...CHANNELS), fc.constantFrom(...CODES))
  .map(([name, code]) => new CreateChallengeCommand(name, code))
const settleArb = fc.integer({ min: 1, max: 2 }).map(count => new SettleCommand(count))
const deleteArb = fc.constantFrom(...CHANNELS).map(name => new DeleteChannelCommand(name))
const consumeArb = fc
  .tuple(fc.constantFrom(...CHANNELS), fc.constantFrom(...CODES))
  .map(([name, code]) => new ConsumeRowCommand(name, code))
const retireArb = fc
  .tuple(fc.constantFrom(...CHANNELS), fc.constantFrom(...CODES))
  .map(([name, code]) => new RetireRowCommand(name, code))

describe('Telegram code confirm model', () => {
  it('writes a channel or an account only through a token whose hostRefs contain the channel hostRef, and answers the same with the challenges it cannot reach hidden', async () => {
    // Witnesses that the runs reached the writes.
    const seen = { answered200: 0, mutateCalls: 0 }
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands(
          [
            fc.oneof(
              { arbitrary: confirmArb, weight: 6 },
              { arbitrary: settleArb, weight: 6 },
              { arbitrary: moveArb, weight: 3 },
              { arbitrary: createArb, weight: 2 },
              { arbitrary: deleteArb, weight: 1 },
              { arbitrary: consumeArb, weight: 2 },
              { arbitrary: retireArb, weight: 2 }
            ),
          ],
          { maxCommands: 60, size: 'max' }
        ),
        async (scheduler, commands) => {
          const world = newWorld(scheduler, null)
          await fc.asyncModelRun(() => ({ model: {}, real: world }), commands)
          await drain(world)

          for (const record of world.confirms.values()) {
            expect(record.response).toBeDefined()
            expect(`${record.id} ${record.response}`).not.toMatch(/ threw /)
            // Safety-1.
            for (const write of [...record.writes, ...record.accountWrites]) {
              expect({
                confirm: record.id,
                channel: write.name,
                hostRef: write.lastReadHost,
                inTokenHostRefs: record.callerHosts.includes(write.lastReadHost ?? ''),
              }).toEqual({
                confirm: record.id,
                channel: write.name,
                hostRef: write.lastReadHost,
                inTokenHostRefs: true,
              })
              expect({
                confirm: record.id,
                channel: write.name,
                bodyHostsIncludeLastRead: (record.bodyHosts.get(write.name) ?? []).includes(
                  write.lastReadHost ?? ''
                ),
              }).toEqual({
                confirm: record.id,
                channel: write.name,
                bodyHostsIncludeLastRead: true,
              })
            }
            // Liveness-2.
            if (record.response !== '200') {
              for (const id of record.written) {
                expect({ confirm: record.id, written: id, locked: record.locked.has(id) }).toEqual({
                  confirm: record.id,
                  written: id,
                  locked: true,
                })
              }
            }
            // Cost-1.
            const firstMutate = record.trace.findIndex(line => line.startsWith('mutate '))
            const getsBeforeFirstMutate = record.trace
              .slice(0, firstMutate === -1 ? undefined : firstMutate)
              .filter(line => line.startsWith('get ')).length
            expect(record.readsBeforeLookup).toBe(0)
            expect(getsBeforeFirstMutate).toBeLessThanOrEqual(1)
            const hasNamedKubernetesPair = record.names.some(
              name => telegramApprovalTargetIdOrNull(NS, name) !== null
            )
            expect(record.lookups).toBe(hasNamedKubernetesPair ? 1 : 0)
          }

          // Safety-2.
          const order = scheduler.report().map(task => String(task.label))
          for (const record of world.confirms.values()) {
            if (!selectedRowOnOwnedChannel(record)) {
              expect({ confirm: record.id, response: record.response }).toEqual({
                confirm: record.id,
                response: 'challenge_not_found',
              })
              continue
            }
            const replayed = await replayFor(world.executed, order, record)
            expect({ confirm: record.id, observed: replayed }).toEqual({
              confirm: record.id,
              observed: observed(record),
            })
          }

          seen.answered200 += [...world.confirms.values()].filter(r => r.response === '200').length
          seen.mutateCalls += world.mutateCalls
        }
      ),
      { numRuns: 200 }
    )
    expect(seen.answered200).toBeGreaterThan(0)
    expect(seen.mutateCalls).toBeGreaterThan(0)
  })
})

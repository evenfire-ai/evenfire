import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { type DbClient, initDb } from '../src/db.js'
import { externalChannelMediumAdapterFor } from '../src/services/externalChannelMediumAdapters.js'
import {
  LINK_SESSION_CODE_UNAVAILABLE,
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// Model-based test of the link-session create and confirm on real PostgreSQL.
// fast-check commands run rounds of one to three concurrent operations over an
// alphabet of three codes, so most codes collide, and a scheduler decides which
// operation sends its next statement. After each round the answers and the
// table must equal those of a trivial sequential model for at least one serial
// order of the round, and the safety checks hold on the table alone.

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  beforeQuery: null as null | ((text: string) => Promise<void> | undefined),
  drawCode: null as null | (() => number | undefined),
}))

// The random source is the one thing forced here: each create draws from its
// own list. Any other caller gets the real function.
vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return {
    ...actual,
    randomInt: vi.fn(
      (min: number, max: number) => testState.drawCode?.() ?? actual.randomInt(min, max)
    ),
  }
})

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  // Every statement of the code under test passes the hook before it is sent.
  // Nothing holds its answer, so a statement that waits for a row lock stays in
  // flight while other operations go on.
  const gatedQuery = async (
    target: { query: (...a: unknown[]) => Promise<unknown> },
    args: unknown[]
  ) => {
    const first = args[0] as string | { text?: string }
    await testState.beforeQuery?.(typeof first === 'string' ? first : (first?.text ?? ''))
    return target.query(...args)
  }
  const gated = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(_proxied, property) {
        if (property === 'query') {
          return (...args: unknown[]) =>
            gatedQuery(target as unknown as { query: (...a: unknown[]) => Promise<unknown> }, args)
        }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = testState.databasePool as Pool | null
        if (!target || typeof target !== 'object') {
          throw new Error('realpg_test_database_pool_not_bound')
        }
        if (property === 'connect') {
          return async () => gated<PoolClient>(await target.connect())
        }
        return Reflect.get(gated(target), property)
      },
    }
  )
  return {
    ...actual,
    pool: testPool,
    corePool: testPool,
    rateLimitPool: testPool,
    withTransaction: <T>(work: (db: DbClient) => Promise<T>) =>
      actual.withTransaction(work, testPool as unknown as Pool),
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const NUM_RUNS = 150
const MAX_COMMANDS = 14
const DRAWS_PER_CREATE = 5
const WORKSPACE = 'T0LINKMODEL'
const ROUND_TIMEOUT_MS = 20_000
// A released statement normally answers well within this time. One that does
// not is waiting for a row lock, and the next operation is released.
const LOCK_WAIT_MS = 25

const MEDIUMS = ['slack', 'teams'] as const
const CODES = ['111111', '222222', '333333'] as const
const USERS = [0, 1, 2] as const

type Medium = (typeof MEDIUMS)[number]
type Code = (typeof CODES)[number]
type UserSlot = (typeof USERS)[number]

type CreateOp = { kind: 'create'; user: UserSlot; medium: Medium; codes: Code[] }
type ConfirmOp = { kind: 'confirm'; medium: Medium; code: Code }
type Op = CreateOp | ConfirmOp

// `id` is the created row's, so a model session can be matched to its row; it
// is not part of the compared answer.
type Answer =
  | { result: `code ${Code}`; id: string }
  | { result: 'unavailable' | 'not_found' | 'stale' }
  | { result: `ok ${UserSlot}` }

// ---------------------------------------------------------------------------
// Reference model: a list of sessions and two sequential operations.

type ModelSession = {
  id: string
  user: UserSlot
  medium: Medium
  code: Code
  state: 'live' | 'expired' | 'consumed'
}

type Model = { sessions: ModelSession[] }

function holderOf(sessions: ModelSession[], medium: Medium, code: Code) {
  return sessions.find(s => s.medium === medium && s.code === code && s.state !== 'consumed')
}

function applyToModel(sessions: ModelSession[], op: Op, id: string): Answer['result'] {
  if (op.kind === 'create') {
    for (const code of op.codes) {
      const holder = holderOf(sessions, op.medium, code)
      if (holder?.state === 'live') continue
      if (holder) holder.state = 'consumed'
      sessions.push({ id, user: op.user, medium: op.medium, code, state: 'live' })
      return `code ${code}`
    }
    return 'unavailable'
  }
  const holder = holderOf(sessions, op.medium, op.code)
  if (holder?.state === 'live') {
    holder.state = 'consumed'
    return `ok ${holder.user}`
  }
  const known = sessions.some(s => s.medium === op.medium && s.code === op.code)
  return known ? 'stale' : 'not_found'
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items]
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest])
  )
}

// ---------------------------------------------------------------------------
// One operation of a round, as the driver sees it.

type Running = {
  kind: Op['kind']
  label: string
  codes: Code[]
  state: 'running' | 'parked' | 'done'
}

const opStore = new AsyncLocalStorage<Running>()
const flushTicks = () => new Promise<void>(resolve => setImmediate(resolve))

async function driveRound(scheduler: fc.Scheduler, running: Running[]): Promise<void> {
  const deadline = Date.now() + ROUND_TIMEOUT_MS
  const quiesce = async () => {
    const lockWait = Date.now() + LOCK_WAIT_MS
    await flushTicks()
    while (running.some(op => op.state === 'running') && Date.now() < lockWait) {
      await new Promise(resolve => setTimeout(resolve, 1))
    }
  }
  await quiesce()
  while (running.some(op => op.state !== 'done')) {
    if (Date.now() > deadline) {
      throw new Error(
        `link_code_round_timeout:${running.map(op => `${op.label}=${op.state}`).join(',')}`
      )
    }
    if (scheduler.count() > 0) await scheduler.waitOne()
    await quiesce()
  }
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function hashOf(code: string): string {
  return `reader-link-sha256:${createHash('sha256').update(code).digest('hex')}`
}

type Row = {
  id: string
  user_id: string
  medium: Medium
  code_hash: string
  expired: boolean
  consumed_at: Date | null
}

describeRealPostgres('Link session codes, reference model (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let senders = 0
  const userIds: string[] = []
  const coverage = new Map<string, number>()

  function countCoverage(name: string): void {
    coverage.set(name, (coverage.get(name) ?? 0) + 1)
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `linkcode_model_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
    for (const _slot of USERS) {
      const id = randomUUID()
      await pool.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@fixture.test`])
      userIds.push(id)
    }
  }, 120_000)

  afterAll(async () => {
    try {
      testState.beforeQuery = null
      testState.drawCode = null
      await endPoolAndWaitForClients(pool)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    } finally {
      await adminPool?.end()
    }
  }, 60_000)

  async function readRows(): Promise<Row[]> {
    const { rows } = await pool.query<Row>(
      `SELECT id, user_id, medium, code_hash, expires_at <= now() AS expired, consumed_at
         FROM workflow_approval_medium_challenges
        ORDER BY id`
    )
    return rows
  }

  async function runOp(op: Op): Promise<Answer> {
    if (op.kind === 'create') {
      try {
        const session = await createMediumLinkSession({
          userId: userIds[op.user]!,
          medium: op.medium,
          providerWorkspaceId: WORKSPACE,
          communicationChannelRef: 'channels/link-code-model',
        })
        return { result: `code ${session.nonce as Code}`, id: session.id }
      } catch (error) {
        if (error instanceof Error && error.message === LINK_SESSION_CODE_UNAVAILABLE) {
          return { result: 'unavailable' }
        }
        throw error
      }
    }
    // A new sender each time, so no account or identity conflict occurs.
    senders += 1
    const confirmed = await confirmMediumLinkSessionFromReader({
      nonce: op.code,
      identity: {
        medium: op.medium,
        providerUserId: `U0MODEL${senders}`,
        providerWorkspaceId: WORKSPACE,
        ...(op.medium === 'teams'
          ? {
              providerDirectoryUserId: `00000000-0000-4000-8000-${senders
                .toString(16)
                .padStart(12, '0')}`,
            }
          : {}),
        providerChannelId: `D0MODEL${senders}`,
        communicationChannelRef: 'channels/link-code-model',
      },
      adapter: externalChannelMediumAdapterFor(op.medium),
    })
    if (confirmed.ok) {
      const slot = USERS.find(user => userIds[user] === confirmed.account.userId)
      if (slot === undefined) throw new Error('confirm bound a user outside the model')
      return { result: `ok ${slot}` }
    }
    if (confirmed.error === 'link_session_not_found') return { result: 'not_found' }
    if (confirmed.error === 'link_session_consumed' || confirmed.error === 'link_session_expired') {
      return { result: 'stale' }
    }
    throw new Error(`unexpected confirm refusal: ${confirmed.error}`)
  }

  function countRoundCoverage(ops: Op[], answers: Answer[]): void {
    const pairs = ops.flatMap((a, i) => ops.slice(i + 1).map(b => [a, b] as const))
    const codesOf = (op: Op): Code[] => (op.kind === 'create' ? op.codes : [op.code])
    const sharing = pairs.filter(
      ([a, b]) => a.medium === b.medium && codesOf(a).some(code => codesOf(b).includes(code))
    )
    if (sharing.some(([a, b]) => a.kind === 'create' && b.kind === 'create')) {
      countCoverage('two creates on one code')
    }
    if (sharing.some(([a, b]) => a.kind !== b.kind)) {
      countCoverage('a create and a confirm on one code')
    }
    if (sharing.some(([a, b]) => a.kind === 'confirm' && b.kind === 'confirm')) {
      countCoverage('two confirms on one code')
    }
    for (const { result } of answers) countCoverage(`answer ${result.split(' ')[0]}`)
  }

  // Checks on the table and the answers alone, without the model.
  async function checkSafety(
    ops: Op[],
    answers: Answer[],
    before: Row[],
    after: Row[]
  ): Promise<void> {
    const shared = await pool.query(
      `SELECT medium, code_hash FROM workflow_approval_medium_challenges
        WHERE provider_user_id = '__reader_link__' AND consumed_at IS NULL
        GROUP BY 1, 2 HAVING count(*) > 1`
    )
    expect(shared.rows, 'unconsumed sessions that share a code').toEqual([])

    const afterById = new Map(after.map(row => [row.id, row]))
    const beforeById = new Map(before.map(row => [row.id, row]))
    for (const row of before) {
      const now = afterById.get(row.id)
      expect(now, `session ${row.id} is still stored`).toBeDefined()
      if (row.consumed_at) expect(now!.consumed_at).toEqual(row.consumed_at)
    }

    // Every confirm that answered ok consumed one session of its own, of the
    // user it bound; any other session consumed in the round had expired.
    const consumedNow = after.filter(
      row => row.consumed_at !== null && !beforeById.get(row.id)?.consumed_at
    )
    const describeRow = (row: Row) => `${row.medium} ${row.code_hash} ${row.user_id}`
    const confirmed = ops.flatMap((op, index) => {
      const { result } = answers[index]!
      if (op.kind !== 'confirm' || !result.startsWith('ok ')) return []
      return [`${op.medium} ${hashOf(op.code)} ${userIds[Number(result.slice(3))]}`]
    })
    expect(
      consumedNow
        .filter(row => !row.expired)
        .map(describeRow)
        .sort()
    ).toEqual(confirmed.sort())
    for (const row of consumedNow) if (row.expired) countCoverage('an expired holder retired')
  }

  type Real = { scheduler: fc.Scheduler }

  class RoundCommand implements fc.AsyncCommand<Model, Real> {
    constructor(private readonly ops: Op[]) {}

    check(): boolean {
      return true
    }

    async run(model: Model, real: Real): Promise<void> {
      const before = await readRows()
      const running = this.ops.map<Running>((op, index) => ({
        kind: op.kind,
        label: `${op.kind}${index}`,
        codes: op.kind === 'create' ? [...op.codes] : [],
        state: 'running',
      }))
      // The operation of each statement, in the order the scheduler sent them.
      const sent: Running[] = []
      testState.beforeQuery = text => {
        const op = opStore.getStore()
        if (!op) return undefined
        const label = `${op.label}: ${text.trim().split(/\s+/).slice(0, 2).join(' ')}`
        op.state = 'parked'
        return real.scheduler.schedule(Promise.resolve(label), label).then(() => {
          op.state = 'running'
          sent.push(op)
        })
      }
      testState.drawCode = () => {
        const op = opStore.getStore()
        if (!op) return undefined
        const code = op.codes.shift()
        if (code === undefined) throw new Error('link_code_model_draws_exhausted')
        return Number(code)
      }
      const pending = this.ops.map((op, index) => {
        const state = running[index]!
        const finish = () => {
          state.state = 'done'
        }
        const done = opStore.run(state, () => runOp(op))
        done.then(finish, finish)
        return done
      })
      let answers: Answer[]
      try {
        await driveRound(real.scheduler, running)
        answers = await Promise.all(pending)
      } finally {
        testState.beforeQuery = null
        testState.drawCode = null
      }

      const after = await readRows()
      countRoundCoverage(this.ops, answers)
      for (const op of sent) countCoverage(`scheduled ${op.kind} statement`)
      const interleaved = running.some(op => {
        const between = sent.slice(sent.indexOf(op), sent.lastIndexOf(op))
        return between.some(other => other !== op)
      })
      if (interleaved) countCoverage('a round with interleaved statements')
      await checkSafety(this.ops, answers, before, after)
      const serial = this.matchingSerialOrder(model, answers, after)
      expect(
        serial,
        `no serial order explains ${this.toString()}: ${JSON.stringify(answers)}`
      ).not.toBeNull()
      model.sessions = serial!
    }

    // The model state after the first serial order whose answers and table equal
    // the observed ones, or null.
    private matchingSerialOrder(
      model: Model,
      answers: Answer[],
      after: Row[]
    ): ModelSession[] | null {
      const observed = after.map(row => [
        row.id,
        row.user_id,
        row.medium,
        row.code_hash,
        row.consumed_at !== null,
      ])
      for (const order of permutations(this.ops.map((_op, index) => index))) {
        const sessions = model.sessions.map(session => ({ ...session }))
        const explained = order.every(index => {
          const answer = answers[index]!
          const id = 'id' in answer ? answer.id : ''
          return applyToModel(sessions, this.ops[index]!, id) === answer.result
        })
        if (!explained) continue
        const expected = sessions
          .map(session => [
            session.id,
            userIds[session.user],
            session.medium,
            hashOf(session.code),
            session.state === 'consumed',
          ])
          .sort(([a], [b]) => (String(a) < String(b) ? -1 : 1))
        if (JSON.stringify(expected) === JSON.stringify(observed)) return sessions
      }
      return null
    }

    toString(): string {
      return `Round(${this.ops
        .map(op =>
          op.kind === 'create'
            ? `create(${op.user}, ${op.medium}, [${op.codes.join(' ')}])`
            : `confirm(${op.medium}, ${op.code})`
        )
        .join(' | ')})`
    }
  }

  class AgeCommand implements fc.AsyncCommand<Model, Real> {
    constructor(private readonly pick: number) {}

    check(model: Readonly<Model>): boolean {
      return model.sessions.some(session => session.state === 'live')
    }

    async run(model: Model): Promise<void> {
      const live = model.sessions.filter(session => session.state === 'live')
      const session = live[this.pick % live.length]!
      const { rowCount } = await pool.query(
        `UPDATE workflow_approval_medium_challenges
            SET expires_at = now() - interval '1 second'
          WHERE id = $1 AND consumed_at IS NULL`,
        [session.id]
      )
      expect(rowCount).toBe(1)
      session.state = 'expired'
    }

    toString(): string {
      return `Age(${this.pick})`
    }
  }

  const mediumArb = fc.constantFrom(...MEDIUMS)
  const codeArb = fc.constantFrom(...CODES)
  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({
      kind: fc.constant('create' as const),
      user: fc.constantFrom(...USERS),
      medium: mediumArb,
      codes: fc.array(codeArb, { minLength: DRAWS_PER_CREATE, maxLength: DRAWS_PER_CREATE }),
    }),
    fc.record({ kind: fc.constant('confirm' as const), medium: mediumArb, code: codeArb })
  )
  const commandArbs = [
    fc.array(opArb, { minLength: 1, maxLength: 3 }).map(ops => new RoundCommand(ops)),
    fc.nat({ max: 5 }).map(pick => new AgeCommand(pick)),
  ]

  it('creates and confirms of colliding codes match the sequential model in every scheduled order', async () => {
    // A fixed default keeps the lane deterministic; MODEL_SEED explores others.
    const seed = process.env.MODEL_SEED ? Number(process.env.MODEL_SEED) : 20261212
    console.log(`[model seed] link session codes: ${seed}`)
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands(commandArbs, { maxCommands: MAX_COMMANDS, size: 'large' }),
        async (scheduler, commands) => {
          await pool.query(
            `TRUNCATE workflow_approval_medium_challenges, workflow_approval_medium_accounts,
                      external_channel_identities CASCADE`
          )
          await fc.asyncModelRun(() => ({ model: { sessions: [] }, real: { scheduler } }), commands)
        }
      ),
      { numRuns: NUM_RUNS, seed }
    )
    console.log(`[model coverage] ${JSON.stringify(Object.fromEntries([...coverage].sort()))}`)
    const exercised = [
      'two creates on one code',
      'a create and a confirm on one code',
      'two confirms on one code',
      'an expired holder retired',
      'answer unavailable',
      'answer stale',
      'answer ok',
      'answer code',
      'answer not_found',
      'scheduled create statement',
      'scheduled confirm statement',
      'a round with interleaved statements',
    ]
    expect(exercised.filter(name => !((coverage.get(name) ?? 0) > 0))).toEqual([])
  }, 600_000)
})

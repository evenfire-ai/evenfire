import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import fc from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import { createExternalWorkflowApprovalMediumsRouter } from '../src/routes/external/workflow-approval-mediums.routes.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { createChallengeCodeHash } from '../src/services/workflowApprovalMediumIdentityService.js'
import {
  CHALLENGE_CODE_UNAVAILABLE,
  TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
  createTelegramProviderEventChallenge,
  listTelegramApprovalTargets,
  telegramApprovalTargetIdOrNull,
  telegramProviderEventCodeHash,
} from '../src/services/workflowApprovalMediumTelegramVerificationService.js'
import {
  HCC_STANDALONE_RECIPE_NAME,
  issueMcpHostControlJwt,
} from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.ts'

// Model-based test of Telegram provider-event code issuance and confirm on real
// PostgreSQL. fast-check commands run rounds of one to three concurrent
// operations over an alphabet of three codes and four channels, and a scheduler
// decides which operation sends its next statement or its next channel read.
// After each round the answers, challenge rows and account rows must equal those
// of a sequential reference model for at least one serial order of the round,
// and the safety checks hold on the stored rows alone.

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  beforeQuery: null as null | ((text: string) => Promise<void> | undefined),
  scheduler: null as fc.Scheduler | null,
  runningByLabel: new Map<string, Running>(),
  onGatewayRead: null as null | ((op: Running, name: string) => void),
}))

// The only forced random source: each Issue draws from its own list. Any other
// caller gets the real function.
vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return {
    ...actual,
    randomInt: vi.fn((min: number, max: number) => {
      const op = opStore.getStore()
      if (!op) return actual.randomInt(min, max)
      if (op.kind !== 'issue') throw new Error('telegram_code_model_draw_outside_issue')
      const draw = op.remainingDraws.shift()
      if (draw === undefined) throw new Error('telegram_code_model_draws_exhausted')
      return Number(draw)
    }),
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
    const text = typeof first === 'string' ? first : (first?.text ?? '')
    await testState.beforeQuery?.(text)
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

const NS = 'channels'
const SCOPE = 'workflow:approval:resolve'
const HOST_A = 'host-tg-a'
const HOST_B = 'host-tg-b'
const USER_A = '6b2e8d2b-4c3f-4b7a-8d92-6f3b8c4d5e02'
const USER_B = '6b2e8d2b-4c3f-4b7a-8d92-6f3b8c4d5e03'
const EMAIL_A = 'telegram-model-a@example.test'
const EMAIL_B = 'telegram-model-b@example.test'
const CONFIRM_PATH = '/workflow-approval-mediums/telegram/challenges/confirm-provider-event'

const NUM_RUNS = 60
const MAX_COMMANDS = 12
const DRAWS_PER_ISSUE = 5
const SALTED_TTL_SEC = 300
const ROUND_TIMEOUT_MS = 20_000
// A released statement normally answers well within this time. One that does
// not is waiting for a row lock, and the next operation is released.
const LOCK_WAIT_MS = 25
const EXCLUDED_LIMIT_PER_MIN = 1_000_000

const BASE_INSERT_SQL = `INSERT INTO workflow_approval_medium_challenges
  (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id, code_hash, expires_at)
VALUES ($1, 'telegram', $2, NULL, $3, $4, NOW() + interval '1 second' * $5)
RETURNING id, expires_at AS "expiresAt"`

const CODES = ['111111', '222222', '333333'] as const
type Code = (typeof CODES)[number]
const CHANNELS = ['tg-a', 'tg-b', 'tg-c', 'tg-d'] as const
type Channel = (typeof CHANNELS)[number]
const ISSUE_CHANNELS = ['tg-a', 'tg-b', 'tg-c'] as const
type IssueChannel = (typeof ISSUE_CHANNELS)[number]
type UserSlot = 'A' | 'B'
type HostSlot = 'hostA' | 'hostB'

const USER_IDS: Record<UserSlot, string> = { A: USER_A, B: USER_B }
const USER_EMAILS: Record<UserSlot, string> = { A: EMAIL_A, B: EMAIL_B }
const HOST_REFS: Record<HostSlot, string> = { hostA: HOST_A, hostB: HOST_B }
const CHANNEL_OWNER: Record<Channel, HostSlot | null> = {
  'tg-a': 'hostA',
  'tg-b': 'hostB',
  'tg-c': 'hostA',
  'tg-d': null,
}
const CODE_BY_HASH = new Map<string, Code>(
  CODES.map(code => [telegramProviderEventCodeHash(code), code] as const)
)
const REQUIRED_COVERAGE = [
  'issueDrawHitHeld',
  'confirm200',
  'sameCodeInterleaved',
  'otherHostRowNotSelected',
  'expiredRetired',
  'confirmBetweenRetireAndInsert',
] as const
const CONFLICT_ERRORS = new Set([
  'challenge_consumed',
  'challenge_expired',
  'telegram_target_not_ready',
  'telegram_target_not_found',
  'telegram_identity_already_verified',
])

function userIdOf(slot: UserSlot): string {
  return USER_IDS[slot]
}

function userSlotOfEmail(email: string): UserSlot | undefined {
  return (Object.keys(USER_EMAILS) as UserSlot[]).find(slot => USER_EMAILS[slot] === email)
}

function targetIdFor(channel: Channel): string {
  const id = telegramApprovalTargetIdOrNull(NS, channel)
  if (id === null) throw new Error(`invalid channel name ${channel}`)
  return id
}

function saltedHash(userId: string, code: string): string {
  return createChallengeCodeHash({
    userId,
    medium: 'telegram',
    providerUserId: TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
    code,
  })
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

type IssueOp = { kind: 'issue'; user: UserSlot; channel: IssueChannel; draws: Code[] }
type ConfirmOp = {
  kind: 'confirm'
  code: Code
  caller: HostSlot
  namedChannels: Channel[]
  bodyHostRefs: HostSlot[]
}
type ExpireOp = { kind: 'expire'; code: Code }
type PreviousImageIssueOp = {
  kind: 'previous'
  user: UserSlot
  channel: Channel
  code: Code
}
type Op = IssueOp | ConfirmOp | ExpireOp | PreviousImageIssueOp

type Answer =
  | { kind: 'code'; result: `code ${Code}`; id: string }
  | { kind: 'unavailable'; result: 'unavailable' }
  | {
      kind: 'confirm-ok'
      result: `confirm 200 ${UserSlot}`
      status: 200
      user: UserSlot
      sender: string
    }
  | { kind: 'confirm-error'; result: string; status: number; error: string; sender: string }
  | { kind: 'expire'; result: `expire ${0 | 1}`; rowCount: 0 | 1 }
  | { kind: 'salted'; result: 'salted'; id: string; hash: string }

type Running = {
  label: string
  kind: Op['kind']
  opIndex: number
  state: 'running' | 'parked' | 'done'
  remainingDraws: Code[]
}

type Row = {
  id: string
  user_id: string
  medium: string
  provider_user_id: string
  provider_channel_id: string | null
  code_hash: string
  created_at: Date
  expires_at: Date
  consumed_at: Date | null
  attempts: number
  expired: boolean
}

type AccountRow = {
  id: string
  user_id: string
  medium: string
  provider_user_id: string
  provider_workspace_id: string | null
  provider_channel_id: string | null
  communication_channel_ref: string | null
  disabled_at: Date | null
}

type ModelRow = {
  id: string
  code: Code
  user: UserSlot
  channel: Channel
  owner: HostSlot | null
  createdSeq: number
  expired: boolean
  consumed: boolean
}

type ModelSaltedRow = {
  id: string
  hash: string
  user: UserSlot
  channel: Channel
}

type ModelAccount = {
  user: UserSlot
  sender: string
  channel: Channel
}

type Model = {
  rows: ModelRow[]
  salted: ModelSaltedRow[]
  accounts: ModelAccount[]
  nextSeq: number
}

type ApplyEvents = {
  issueDrawHitHeld: number
  expiredRetired: number
  otherHostRowNotSelected: number
  confirmBetweenRetireAndInsert: number
}

type ConfirmMatch = {
  found: boolean
  rowId: string | null
  rowUser: UserSlot | null
  rowChannel: Channel | null
  rowConsumedBefore: boolean
  rowExpiredBefore: boolean
  owner: HostSlot | null
  receiverMatches: boolean
  result: string
}

type ThreadState = {
  drawIndex: number
  afterRetire: boolean
  retired: boolean
  done: boolean
}

type AcceptedOrder = {
  state: Model
  matches: Map<number, ConfirmMatch>
  counters: ApplyEvents
}

type SentEvent =
  | { seq: number; opIndex: number; kind: 'statement'; text: string }
  | { seq: number; opIndex: number; kind: 'channel-read'; name: string }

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
        `telegram_code_round_timeout:${running.map(op => `${op.label}=${op.state}`).join(',')}`
      )
    }
    if (scheduler.count() > 0) await scheduler.waitOne()
    await quiesce()
  }
}

function isLookupStatement(text: string): boolean {
  return (
    /SELECT[\s\S]*FROM workflow_approval_medium_challenges/i.test(text) && !/FOR UPDATE/i.test(text)
  )
}

function isConsumeStatement(text: string): boolean {
  return (
    /UPDATE\s+workflow_approval_medium_challenges/i.test(text) &&
    /SET\s+consumed_at\s*=\s*NOW\(\)/i.test(text) &&
    /WHERE\s+id\s*=\s*\$1\b/i.test(text)
  )
}

function hasSameCodeInterleaved(ops: Op[], events: SentEvent[]): boolean {
  const confirms = ops.flatMap((op, index) =>
    op.kind === 'confirm' ? [{ index, code: op.code }] : []
  )
  const statementSeq = (opIndex: number, predicate: (text: string) => boolean) => {
    const event = events.find(
      candidate =>
        candidate.opIndex === opIndex && candidate.kind === 'statement' && predicate(candidate.text)
    )
    return event?.seq
  }
  for (let first = 0; first < confirms.length; first += 1) {
    for (let second = first + 1; second < confirms.length; second += 1) {
      const left = confirms[first]!
      const right = confirms[second]!
      if (left.code !== right.code) continue
      for (const [owner, other] of [
        [left, right],
        [right, left],
      ] as const) {
        const lookupSeq = statementSeq(owner.index, isLookupStatement)
        const consumeSeq = statementSeq(owner.index, isConsumeStatement)
        if (lookupSeq === undefined || consumeSeq === undefined) continue
        const between = events.some(
          event => event.opIndex === other.index && event.seq > lookupSeq && event.seq < consumeSeq
        )
        if (between) return true
      }
    }
  }
  return false
}

function zeroCounters(): ApplyEvents {
  return {
    issueDrawHitHeld: 0,
    expiredRetired: 0,
    otherHostRowNotSelected: 0,
    confirmBetweenRetireAndInsert: 0,
  }
}

function searchKey(
  state: Model,
  threads: ThreadState[],
  matches: Map<number, ConfirmMatch>,
  counters: ApplyEvents
): string {
  return JSON.stringify([
    state.rows.map(row => [
      row.id,
      row.code,
      row.user,
      row.channel,
      row.createdSeq,
      row.expired,
      row.consumed,
    ]),
    state.salted.map(row => [row.id, row.hash, row.user, row.channel]),
    state.accounts.map(account => [account.user, account.sender, account.channel]),
    state.nextSeq,
    threads.map(thread => [thread.drawIndex, thread.afterRetire, thread.retired, thread.done]),
    [...matches.entries()]
      .sort(([left], [right]) => left - right)
      .map(([index, match]) => [
        index,
        match.found,
        match.rowId,
        match.rowUser,
        match.rowChannel,
        match.rowConsumedBefore,
        match.rowExpiredBefore,
        match.owner,
        match.receiverMatches,
        match.result,
      ]),
    [
      counters.issueDrawHitHeld,
      counters.expiredRetired,
      counters.otherHostRowNotSelected,
      counters.confirmBetweenRetireAndInsert,
    ],
  ])
}

function applyIssueStep(
  opIndex: number,
  op: IssueOp,
  observed: Answer,
  state: Model,
  thread: ThreadState,
  events: ApplyEvents
): boolean {
  const draw = op.draws[thread.drawIndex]
  if (draw === undefined) {
    thread.done = true
    return observed.kind === 'unavailable' && observed.result === 'unavailable'
  }
  if (!thread.afterRetire) {
    const unconsumed = state.rows.filter(row => row.code === draw && !row.consumed)
    if (unconsumed.length > 1) {
      throw new Error(`model has two unconsumed holders of ${draw}`)
    }
    const holder = unconsumed[0]
    if (holder && holder.expired) {
      holder.consumed = true
      thread.afterRetire = true
      if (!thread.retired) {
        thread.retired = true
        events.expiredRetired += 1
      }
      return true
    }
  }
  const unconsumed = state.rows.filter(row => row.code === draw && !row.consumed)
  if (unconsumed.length > 1) {
    throw new Error(`model has two unconsumed holders of ${draw}`)
  }
  const holder = unconsumed[0]
  if (holder) {
    if (!holder.expired) events.issueDrawHitHeld += 1
    thread.afterRetire = false
    thread.drawIndex += 1
    if (thread.drawIndex < op.draws.length) return true
    thread.done = true
    return observed.kind === 'unavailable' && observed.result === 'unavailable'
  }
  const insertedId =
    observed.kind === 'code' && observed.result === `code ${draw}`
      ? observed.id
      : `unmatched:${opIndex}:${state.nextSeq}`
  state.rows.push({
    id: insertedId,
    code: draw,
    user: op.user,
    channel: op.channel,
    owner: CHANNEL_OWNER[op.channel],
    createdSeq: state.nextSeq,
    expired: false,
    consumed: false,
  })
  state.nextSeq += 1
  thread.afterRetire = false
  thread.done = true
  return observed.kind === 'code' && observed.result === `code ${draw}`
}

function applyConfirmStep(
  opIndex: number,
  op: ConfirmOp,
  observed: Answer,
  state: Model,
  thread: ThreadState,
  threads: ThreadState[],
  ops: Op[],
  matches: Map<number, ConfirmMatch>,
  events: ApplyEvents
): boolean {
  const betweenRetireAndInsert = ops.some(
    (candidate, index) => candidate.kind === 'issue' && threads[index]!.afterRetire
  )
  if (betweenRetireAndInsert) events.confirmBetweenRetireAndInsert += 1
  const named = new Set(op.namedChannels)
  const rowsForCode = state.rows.filter(row => row.code === op.code && named.has(row.channel))
  if (rowsForCode.some(row => row.owner !== op.caller)) {
    events.otherHostRowNotSelected += 1
  }
  const candidates = rowsForCode.filter(row => row.owner !== null && row.owner === op.caller)
  candidates.sort((a, b) => {
    const aUnconsumed = a.consumed ? 1 : 0
    const bUnconsumed = b.consumed ? 1 : 0
    if (aUnconsumed !== bUnconsumed) return aUnconsumed - bUnconsumed
    if (b.createdSeq !== a.createdSeq) return b.createdSeq - a.createdSeq
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
  })
  const matched = candidates[0]
  let result: string
  if (!matched) {
    result = 'confirm 404 challenge_not_found'
    matches.set(opIndex, {
      found: false,
      rowId: null,
      rowUser: null,
      rowChannel: null,
      rowConsumedBefore: false,
      rowExpiredBefore: false,
      owner: null,
      receiverMatches: false,
      result,
    })
    thread.done = true
    return observed.result === result
  }
  const owner = CHANNEL_OWNER[matched.channel]
  const base = {
    found: true,
    rowId: matched.id,
    rowUser: matched.user,
    rowChannel: matched.channel,
    rowConsumedBefore: matched.consumed,
    rowExpiredBefore: matched.expired,
    owner,
  }
  if (matched.consumed) {
    result = 'confirm 409 challenge_consumed'
    matches.set(opIndex, { ...base, receiverMatches: false, result })
    thread.done = true
    return observed.result === result
  }
  if (matched.expired) {
    result = 'confirm 409 challenge_expired'
    matches.set(opIndex, { ...base, receiverMatches: false, result })
    thread.done = true
    return observed.result === result
  }
  const receiverMatches = op.namedChannels.some(
    (channel, index) => channel === matched.channel && op.bodyHostRefs[index] === owner
  )
  if (!receiverMatches) {
    result = 'confirm 404 telegram_target_not_found'
    matches.set(opIndex, { ...base, receiverMatches: false, result })
    thread.done = true
    return observed.result === result
  }
  const sender =
    observed.kind === 'confirm-ok' || observed.kind === 'confirm-error'
      ? observed.sender
      : `unmatched:${opIndex}`
  const conflict = state.accounts.some(
    account => account.sender === sender && account.user !== matched.user
  )
  if (conflict) {
    result = 'confirm 409 telegram_identity_already_verified'
    matches.set(opIndex, { ...base, receiverMatches: true, result })
    thread.done = true
    return observed.result === result
  }
  matched.consumed = true
  state.accounts.push({ user: matched.user, sender, channel: matched.channel })
  result = `confirm 200 ${matched.user}`
  matches.set(opIndex, { ...base, receiverMatches: true, result })
  thread.done = true
  return observed.result === result
}

function executeStep(
  opIndex: number,
  op: Op,
  observed: Answer,
  state: Model,
  threads: ThreadState[],
  ops: Op[],
  matches: Map<number, ConfirmMatch>,
  events: ApplyEvents
): boolean {
  const thread = threads[opIndex]!
  if (op.kind === 'issue') {
    return applyIssueStep(opIndex, op, observed, state, thread, events)
  }
  if (op.kind === 'expire') {
    const row = state.rows.find(candidate => candidate.code === op.code && !candidate.consumed)
    if (row) row.expired = true
    const result = `expire ${row ? 1 : 0}`
    thread.done = true
    return observed.result === result
  }
  if (op.kind === 'previous') {
    const id = observed.kind === 'salted' ? observed.id : `unmatched:${opIndex}`
    const hash = observed.kind === 'salted' ? observed.hash : `sha256:unmatched:${opIndex}`
    state.salted.push({ id, hash, user: op.user, channel: op.channel })
    thread.done = true
    return observed.kind === 'salted' && observed.result === 'salted'
  }
  return applyConfirmStep(opIndex, op, observed, state, thread, threads, ops, matches, events)
}

function searchSerialOrder(
  baseModel: Model,
  ops: Op[],
  answers: Answer[],
  observedChallenge: string,
  observedAccounts: string,
  observedCreation: string[]
): AcceptedOrder | null {
  const visited = new Set<string>()
  const initialThreads: ThreadState[] = ops.map(() => ({
    drawIndex: 0,
    afterRetire: false,
    retired: false,
    done: false,
  }))
  const walk = (
    state: Model,
    threads: ThreadState[],
    matches: Map<number, ConfirmMatch>,
    counters: ApplyEvents
  ): AcceptedOrder | null => {
    if (threads.every(thread => thread.done)) {
      if (modelChallengeProjection(state) !== observedChallenge) return null
      if (modelAccountProjection(state) !== observedAccounts) return null
      if (JSON.stringify(modelCreationOrderIds(state)) !== JSON.stringify(observedCreation)) {
        return null
      }
      return { state, matches, counters }
    }
    const key = searchKey(state, threads, matches, counters)
    if (visited.has(key)) return null
    visited.add(key)
    for (let opIndex = 0; opIndex < ops.length; opIndex += 1) {
      const thread = threads[opIndex]!
      if (thread.done) continue
      const op = ops[opIndex]!
      const observed = answers[opIndex]!
      if (op.kind === 'issue') {
        if (observed.kind !== 'code' && observed.kind !== 'unavailable') continue
        if (observed.kind === 'code') {
          const wanted = observed.result.slice('code '.length)
          const remaining = op.draws.slice(thread.drawIndex)
          if (!remaining.some(draw => draw === wanted)) continue
        }
      }
      const nextState = cloneModel(state)
      const nextThreads = threads.map(candidate => ({ ...candidate }))
      const nextMatches = new Map(matches)
      const nextCounters = { ...counters }
      const advanced = executeStep(
        opIndex,
        op,
        observed,
        nextState,
        nextThreads,
        ops,
        nextMatches,
        nextCounters
      )
      if (!advanced) continue
      const accepted = walk(nextState, nextThreads, nextMatches, nextCounters)
      if (accepted) return accepted
    }
    return null
  }
  return walk(cloneModel(baseModel), initialThreads, new Map(), zeroCounters())
}

function cloneModel(model: Model): Model {
  return {
    rows: model.rows.map(row => ({ ...row })),
    salted: model.salted.map(row => ({ ...row })),
    accounts: model.accounts.map(account => ({ ...account })),
    nextSeq: model.nextSeq,
  }
}

function challengeProjection(rows: Row[]): string {
  return JSON.stringify(
    rows
      .map(row => [
        row.id,
        row.user_id,
        row.medium,
        row.provider_user_id,
        row.provider_channel_id,
        row.code_hash,
        row.expired,
        row.consumed_at !== null,
      ])
      .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0))
  )
}

function modelChallengeProjection(model: Model): string {
  return JSON.stringify(
    [
      ...model.rows.map(row => [
        row.id,
        userIdOf(row.user),
        'telegram',
        TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
        targetIdFor(row.channel),
        telegramProviderEventCodeHash(row.code),
        row.expired,
        row.consumed,
      ]),
      ...model.salted.map(row => [
        row.id,
        userIdOf(row.user),
        'telegram',
        TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
        targetIdFor(row.channel),
        row.hash,
        false,
        false,
      ]),
    ].sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0))
  )
}

function accountProjection(rows: AccountRow[]): string {
  return JSON.stringify(
    rows
      .map(row => [
        row.user_id,
        row.medium,
        row.provider_user_id,
        row.provider_workspace_id,
        row.provider_channel_id,
        row.communication_channel_ref,
        row.disabled_at === null,
      ])
      .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))
  )
}

function modelAccountProjection(model: Model): string {
  return JSON.stringify(
    model.accounts
      .map(account => [
        userIdOf(account.user),
        'telegram',
        account.sender,
        null,
        account.sender,
        `${NS}/${account.channel}`,
        true,
      ])
      .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))
  )
}

function exactCreationOrderIds(rows: Row[]): string[] {
  return rows
    .filter(row => CODE_BY_HASH.has(row.code_hash))
    .sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || (a.id < b.id ? -1 : 1))
    .map(row => row.id)
}

function modelCreationOrderIds(model: Model): string[] {
  return [...model.rows].sort((a, b) => a.createdSeq - b.createdSeq).map(row => row.id)
}

describeRealPostgres('Telegram link code issuance model (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let gateway: MockGateway
  let app: express.Express
  let tokens: Record<HostSlot, string>
  let realGetResource: MockGateway['getResource']
  let senderSequence = 0
  let previousRequestLimit = config.approvalRlRequestPerMin
  let previousSenderLimit = config.approvalRlTelegramCodeConfirmSenderPerMin
  const coverage = new Map<string, number>()
  const firstConsumedAt = new Map<string, Date>()

  function countCoverage(name: string, amount = 1): void {
    coverage.set(name, (coverage.get(name) ?? 0) + amount)
  }

  function routeApp(): express.Express {
    const application = express()
    application.use(express.json())
    application.use((req, _res, next) => {
      const label = req.header('x-model-op')
      const state = label ? testState.runningByLabel.get(label) : undefined
      if (!state) return next()
      opStore.run(state, next)
    })
    application.use(
      createUserApprovalRequestsRoutes(
        gateway as unknown as K8sGateway,
        new DirectRunAttributionBindingService(async work => {
          const client = await pool.connect()
          try {
            return await work(client)
          } finally {
            client.release()
          }
        })
      )
    )
    application.use(createExternalWorkflowApprovalMediumsRouter(gateway as unknown as K8sGateway))
    application.use(clerumErrorHandler)
    return application
  }

  async function seedChannel(name: Channel, hostRef: string | null): Promise<void> {
    await gateway.createResource(
      'communicationchannels',
      {
        metadata: { name },
        spec: {
          ...(hostRef ? { hostRef } : {}),
          credentialsSecretRef: { name: `${name}-credentials` },
          telegramSettings: { botHandle: '@clerum_fixture_bot' },
          access: { users: [USER_A, USER_B], teams: [] },
        },
      },
      NS
    )
  }

  async function readRows(): Promise<Row[]> {
    const { rows } = await pool.query<Row>(
      `SELECT id, user_id, medium, provider_user_id, provider_channel_id, code_hash,
              created_at, expires_at, consumed_at, attempts, expires_at <= now() AS expired
         FROM workflow_approval_medium_challenges
        ORDER BY id`
    )
    return rows
  }

  async function readAccounts(): Promise<AccountRow[]> {
    const { rows } = await pool.query<AccountRow>(
      `SELECT id, user_id, medium, provider_user_id, provider_workspace_id,
              provider_channel_id, communication_channel_ref, disabled_at
         FROM workflow_approval_medium_accounts
        ORDER BY id`
    )
    return rows
  }

  async function fixtureQuery<T extends Record<string, unknown>>(
    text: string,
    values: unknown[]
  ): Promise<{ rows: T[]; rowCount: number | null }> {
    await testState.beforeQuery?.(text)
    return pool.query<T>(text, values)
  }

  async function runIssue(op: IssueOp): Promise<Answer> {
    try {
      const { items } = await listTelegramApprovalTargets({
        gateway: gateway as unknown as K8sGateway,
        userId: userIdOf(op.user),
      })
      const selected = items.find(item => item.channelName === op.channel)
      if (!selected) throw new Error(`no Telegram target ${op.channel}`)
      const challenge = await createTelegramProviderEventChallenge({
        gateway: gateway as unknown as K8sGateway,
        userId: userIdOf(op.user),
        targetId: selected.id,
      })
      return { kind: 'code', result: `code ${challenge.code as Code}`, id: challenge.challengeId }
    } catch (error) {
      if (error instanceof Error && error.message === CHALLENGE_CODE_UNAVAILABLE) {
        return { kind: 'unavailable', result: 'unavailable' }
      }
      throw error
    }
  }

  async function runConfirm(op: ConfirmOp, running: Running): Promise<Answer> {
    senderSequence += 1
    const sender = `U0MODEL${senderSequence}`
    const targets = op.namedChannels.map((channel, index) => ({
      hostRef: HOST_REFS[op.bodyHostRefs[index]!],
      communicationChannelNamespace: NS,
      communicationChannelName: channel,
    }))
    const [primary, ...rest] = targets
    if (!primary) throw new Error('confirm_without_named_channel')
    const response = await request(app)
      .post(CONFIRM_PATH)
      .set('Authorization', `Bearer ${tokens[op.caller]}`)
      .set('x-model-op', running.label)
      .send({
        code: op.code,
        providerUserId: sender,
        providerChannelId: sender,
        providerChannelType: 'private',
        providerTarget: primary,
        ...(rest.length > 0 ? { providerTargets: rest } : {}),
      })
    expect(response.status, 'no confirm request is rate limited').not.toBe(429)
    if (response.status === 200) {
      const body = response.body as Record<string, unknown>
      if (body.ok !== true || typeof body.userEmail !== 'string') {
        throw new Error(`telegram confirm 200 without userEmail: ${JSON.stringify(response.body)}`)
      }
      const user = userSlotOfEmail(body.userEmail)
      if (!user) throw new Error(`telegram confirm bound unknown user ${body.userEmail}`)
      return { kind: 'confirm-ok', result: `confirm 200 ${user}`, status: 200, user, sender }
    }
    const error = (response.body as Record<string, unknown> | undefined)?.error
    if (typeof error !== 'string') {
      throw new Error(
        `telegram confirm ${response.status} without error: ${JSON.stringify(response.body)}`
      )
    }
    return {
      kind: 'confirm-error',
      result: `confirm ${response.status} ${error}`,
      status: response.status,
      error,
      sender,
    }
  }

  async function runExpire(op: ExpireOp): Promise<Answer> {
    const result = await fixtureQuery<Record<string, unknown>>(
      `UPDATE workflow_approval_medium_challenges
          SET expires_at = NOW() - interval '1 second'
        WHERE medium = 'telegram'
          AND provider_user_id = $1
          AND code_hash = $2
          AND consumed_at IS NULL`,
      [TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID, telegramProviderEventCodeHash(op.code)]
    )
    const rowCount = result.rowCount
    if (rowCount !== 0 && rowCount !== 1) throw new Error(`expire_row_count:${rowCount}`)
    return { kind: 'expire', result: `expire ${rowCount}`, rowCount }
  }

  async function runPreviousImageIssue(op: PreviousImageIssueOp): Promise<Answer> {
    const hash = saltedHash(userIdOf(op.user), op.code)
    const result = await fixtureQuery<{ id: string }>(BASE_INSERT_SQL, [
      userIdOf(op.user),
      TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
      targetIdFor(op.channel),
      hash,
      SALTED_TTL_SEC,
    ])
    const row = result.rows[0]
    if (!row) throw new Error('salted_insert_no_row')
    return { kind: 'salted', result: 'salted', id: row.id, hash }
  }

  async function runOp(op: Op, running: Running): Promise<Answer> {
    if (op.kind === 'issue') return runIssue(op)
    if (op.kind === 'confirm') return runConfirm(op, running)
    if (op.kind === 'expire') return runExpire(op)
    return runPreviousImageIssue(op)
  }

  async function checkSafety(params: {
    ops: Op[]
    answers: Answer[]
    beforeRows: Row[]
    afterRows: Row[]
    beforeAccounts: AccountRow[]
    afterAccounts: AccountRow[]
    matches: Map<number, ConfirmMatch>
    channelReadsByOp: Map<number, number>
  }): Promise<void> {
    const {
      ops,
      answers,
      beforeRows,
      afterRows,
      beforeAccounts,
      afterAccounts,
      matches,
      channelReadsByOp,
    } = params
    const shared = await pool.query(
      `SELECT medium, code_hash FROM workflow_approval_medium_challenges
        WHERE provider_user_id = $1 AND consumed_at IS NULL
        GROUP BY 1, 2 HAVING count(*) > 1`,
      [TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID]
    )
    expect(shared.rows, 'unconsumed pending rows that share a code').toEqual([])

    const beforeById = new Map(beforeRows.map(row => [row.id, row]))
    const afterById = new Map(afterRows.map(row => [row.id, row]))
    for (const row of beforeRows) {
      const now = afterById.get(row.id)
      expect(now, `challenge row ${row.id} is still stored`).toBeDefined()
      expect(now!.attempts, `row ${row.id} keeps its attempts count`).toBe(row.attempts)
      expect(now!.medium).toBe(row.medium)
      expect(now!.provider_user_id).toBe(row.provider_user_id)
      expect(now!.provider_channel_id).toBe(row.provider_channel_id)
      expect(now!.code_hash).toBe(row.code_hash)
      expect(now!.created_at.getTime()).toBe(row.created_at.getTime())
      if (row.consumed_at !== null) {
        expect(now!.consumed_at, `row ${row.id} keeps its consumed timestamp`).not.toBeNull()
        expect(now!.consumed_at!.getTime()).toBe(row.consumed_at.getTime())
      }
      const code = CODE_BY_HASH.get(row.code_hash)
      const expiredByCommand = ops.some(
        op => op.kind === 'expire' && code !== undefined && op.code === code
      )
      if (row.consumed_at !== null || !expiredByCommand) {
        expect(now!.expires_at.getTime(), `row ${row.id} keeps its expires_at`).toBe(
          row.expires_at.getTime()
        )
      }
    }
    for (const row of afterRows) {
      if (!beforeById.has(row.id)) {
        expect(row.attempts, `new row ${row.id} starts with zero attempts`).toBe(0)
      }
      if (row.consumed_at !== null) {
        const seen = firstConsumedAt.get(row.id)
        if (seen) {
          expect(
            row.consumed_at.getTime(),
            `row ${row.id} keeps its first consumed timestamp`
          ).toBe(seen.getTime())
        } else {
          firstConsumedAt.set(row.id, row.consumed_at)
        }
      } else {
        expect(firstConsumedAt.has(row.id), `row ${row.id} consumed_at never returns to null`).toBe(
          false
        )
      }
    }

    // An Issue that returned a code inserted the row holding that exact hash;
    // the row is created unconsumed and a later operation of the serial order
    // may consume it.
    for (const [index, op] of ops.entries()) {
      if (op.kind !== 'issue') continue
      const answer = answers[index]!
      if (answer.kind !== 'code') continue
      const code = answer.result.slice('code '.length) as Code
      const row = afterById.get(answer.id)
      expect(row, `issued challenge row ${answer.id} is stored`).toBeDefined()
      expect(row!.code_hash).toBe(telegramProviderEventCodeHash(code))
      expect(row!.medium).toBe('telegram')
      expect(row!.provider_user_id).toBe(TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID)
      expect(row!.provider_channel_id).toBe(targetIdFor(op.channel))
      expect(row!.user_id).toBe(userIdOf(op.user))
    }

    // A salted row never confirms and never expires.
    const exactHashes = new Set(CODES.map(code => telegramProviderEventCodeHash(code)))
    const saltedIds = new Set(
      afterRows.filter(row => !exactHashes.has(row.code_hash)).map(row => row.id)
    )
    for (const row of afterRows) {
      if (exactHashes.has(row.code_hash)) continue
      expect(row.code_hash, `salted row ${row.id} hash shape`).toMatch(
        /^sha256:[0-9a-f]+:[0-9a-f]+$/
      )
      expect(row.medium).toBe('telegram')
      expect(row.provider_user_id).toBe(TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID)
      expect(row.consumed_at, `salted row ${row.id} is never consumed`).toBeNull()
      expect(row.expired, `salted row ${row.id} is never expired`).toBe(false)
      const before = beforeById.get(row.id)
      if (before) {
        expect(row.expires_at.getTime()).toBe(before.expires_at.getTime())
        expect(row.attempts).toBe(before.attempts)
      }
    }

    const accountSendersAfter = new Set(afterAccounts.map(row => row.provider_user_id))
    for (const [index, op] of ops.entries()) {
      if (op.kind !== 'confirm') continue
      const answer = answers[index]!
      const match = matches.get(index)
      expect(match, `confirm ${index} has a model match`).toBeDefined()
      expect(
        channelReadsByOp.get(index) ?? 0,
        `confirm ${index} reads the channel once only when the lookup found the caller's row`
      ).toBe(match!.found ? 1 : 0)
      if (answer.kind !== 'confirm-ok' && answer.kind !== 'confirm-error') {
        throw new Error(`confirm ${index} returned ${answer.result}`)
      }
      if (answer.kind === 'confirm-ok') {
        expect(match!.found).toBe(true)
        expect(match!.receiverMatches).toBe(true)
        expect(match!.rowUser).toBe(answer.user)
        expect(match!.rowConsumedBefore).toBe(false)
        expect(match!.result).toBe(answer.result)
        const owner = match!.rowChannel === null ? null : CHANNEL_OWNER[match!.rowChannel]
        expect(owner).toBe(op.caller)
        expect(match!.rowChannel).not.toBeNull()
        expect(op.namedChannels).toContain(match!.rowChannel)
        const matchingIndices = op.namedChannels.flatMap((channel, channelIndex) =>
          channel === match!.rowChannel ? [channelIndex] : []
        )
        expect(
          matchingIndices.some(
            channelIndex => op.bodyHostRefs[channelIndex] === CHANNEL_OWNER[match!.rowChannel!]
          )
        ).toBe(true)
        const row = afterById.get(match!.rowId!)
        expect(row, `confirmed row ${match!.rowId}`).toBeDefined()
        expect(row!.consumed_at, `confirmed row ${match!.rowId} is consumed`).not.toBeNull()
        expect(row!.user_id).toBe(userIdOf(match!.rowUser!))
        expect(saltedIds.has(match!.rowId!)).toBe(false)
        expect(accountSendersAfter.has(answer.sender)).toBe(true)
      } else {
        expect(
          accountSendersAfter.has(answer.sender),
          `refused confirm ${index} writes no account`
        ).toBe(false)
      }
      if (answer.kind === 'confirm-error' && answer.status === 409) {
        expect(CONFLICT_ERRORS.has(answer.error), `known conflict error ${answer.error}`).toBe(true)
        expect(match!.found, `409 has a matched row`).toBe(true)
      }
      if (answer.kind !== 'confirm-ok' && ops.length === 1) {
        const rowSnapshot = (rows: Row[]) =>
          rows.map(row => ({
            id: row.id,
            consumed_at: row.consumed_at?.getTime() ?? null,
            expires_at: row.expires_at.getTime(),
            attempts: row.attempts,
          }))
        expect(rowSnapshot(afterRows), 'refused confirm leaves every row unchanged').toEqual(
          rowSnapshot(beforeRows)
        )
        expect(afterAccounts, 'refused confirm leaves accounts unchanged').toEqual(beforeAccounts)
      }
    }

    const confirmIndices = ops.flatMap((op, index) =>
      op.kind === 'confirm' ? [{ index, code: op.code }] : []
    )
    const roundCodes = new Set(confirmIndices.map(entry => entry.code))
    for (const code of roundCodes) {
      const indices = confirmIndices.filter(entry => entry.code === code).map(entry => entry.index)
      if (indices.length < 2) continue
      const okIndices = indices.filter(index => answers[index]!.kind === 'confirm-ok')
      expect(okIndices.length, `at most one confirm of ${code} answers 200`).toBeLessThanOrEqual(1)
      if (okIndices.length === 1) {
        for (const index of indices) {
          if (answers[index]!.kind === 'confirm-ok') continue
          const answer = answers[index]!
          const match = matches.get(index)!
          if (match.found && match.rowConsumedBefore) {
            expect(answer.kind).toBe('confirm-error')
            expect(answer.result, `second confirm of ${code} answers consumed`).toBe(
              'confirm 409 challenge_consumed'
            )
          } else if (!match.found) {
            expect(answer.kind).toBe('confirm-error')
            expect(answer.result, `confirm of ${code} was not found among the caller's codes`).toBe(
              'confirm 404 challenge_not_found'
            )
          } else if (match.rowExpiredBefore) {
            expect(answer.kind).toBe('confirm-error')
            expect(answer.result, `second confirm of ${code} answers expired`).toBe(
              'confirm 409 challenge_expired'
            )
          } else if (!match.receiverMatches) {
            expect(answer.kind).toBe('confirm-error')
            expect(
              answer.result,
              `confirm of ${code} with another receiver answers not found`
            ).toBe('confirm 404 telegram_target_not_found')
          } else {
            throw new Error(`unexpected confirm answer for ${code}: ${answer.result}`)
          }
        }
      }
      const liveCandidate = indices.some(index => {
        const match = matches.get(index)!
        return (
          match.found &&
          !match.rowConsumedBefore &&
          !match.rowExpiredBefore &&
          match.receiverMatches
        )
      })
      if (liveCandidate) {
        expect(okIndices.length, `exactly one confirm of ${code} answers 200`).toBe(1)
      }
    }
  }

  beforeAll(async () => {
    previousRequestLimit = config.approvalRlRequestPerMin
    previousSenderLimit = config.approvalRlTelegramCodeConfirmSenderPerMin
    config.approvalRlRequestPerMin = EXCLUDED_LIMIT_PER_MIN
    config.approvalRlTelegramCodeConfirmSenderPerMin = EXCLUDED_LIMIT_PER_MIN
    adminPool = new Pool({ connectionString: adminUrl })
    database = `tgcodemodel_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
    await pool.query(
      `INSERT INTO users(id, email, name)
       VALUES ($1, $2, 'telegram code model user a'), ($3, $4, 'telegram code model user b')`,
      [USER_A, EMAIL_A, USER_B, EMAIL_B]
    )
    await pool.query(
      `INSERT INTO user_agents(user_id, agent_name)
       VALUES ($1, $2), ($1, $3), ($4, $2), ($4, $3)`,
      [USER_A, HOST_A, HOST_B, USER_B]
    )
    gateway = new MockGateway(NS)
    await seedChannel('tg-a', HOST_A)
    await seedChannel('tg-b', HOST_B)
    await seedChannel('tg-c', HOST_A)
    await seedChannel('tg-d', null)
    realGetResource = gateway.getResource.bind(gateway)
    vi.spyOn(gateway, 'getResource').mockImplementation(async (...args) => {
      const op = opStore.getStore()
      const scheduler = testState.scheduler
      if (!op || !scheduler) return realGetResource(...args)
      op.state = 'parked'
      const label = `${op.label}: getResource ${String(args[1])}`
      await scheduler.schedule(Promise.resolve(label), label)
      op.state = 'running'
      testState.onGatewayRead?.(op, String(args[1]))
      return realGetResource(...args)
    })
    app = routeApp()
    const tokenForHost = (slot: HostSlot): string => {
      const host = HOST_REFS[slot]
      return issueMcpHostControlJwt(config.hostsNamespace, HCC_STANDALONE_RECIPE_NAME, [host], {
        scopes: [SCOPE],
        hccCredential: { hostUid: `uid-${host}` },
      }).token
    }
    tokens = { hostA: tokenForHost('hostA'), hostB: tokenForHost('hostB') }
  }, 120_000)

  afterAll(async () => {
    try {
      config.approvalRlRequestPerMin = previousRequestLimit
      config.approvalRlTelegramCodeConfirmSenderPerMin = previousSenderLimit
      testState.beforeQuery = null
      testState.onGatewayRead = null
      testState.runningByLabel = new Map()
      if (pool) await endPoolAndWaitForClients(pool)
      if (adminPool && database) {
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
      }
    } finally {
      await adminPool?.end()
    }
  }, 60_000)

  type Real = { scheduler: fc.Scheduler }

  class RoundCommand implements fc.AsyncCommand<Model, Real> {
    constructor(private readonly ops: Op[]) {}

    check(): boolean {
      return true
    }

    async run(model: Model, real: Real): Promise<void> {
      const beforeRows = await readRows()
      const beforeAccounts = await readAccounts()
      const running = this.ops.map<Running>((op, index) => ({
        label: `${op.kind}${index}`,
        kind: op.kind,
        opIndex: index,
        state: 'running',
        remainingDraws: op.kind === 'issue' ? [...op.draws] : [],
      }))
      testState.runningByLabel = new Map(running.map(state => [state.label, state]))
      const sentEvents: SentEvent[] = []
      let eventSequence = 0
      const recordEvent = (
        op: Running,
        event: { kind: 'statement'; text: string } | { kind: 'channel-read'; name: string }
      ): void => {
        eventSequence += 1
        if (event.kind === 'statement') {
          sentEvents.push({
            seq: eventSequence,
            opIndex: op.opIndex,
            kind: 'statement',
            text: event.text,
          })
        } else {
          sentEvents.push({
            seq: eventSequence,
            opIndex: op.opIndex,
            kind: 'channel-read',
            name: event.name,
          })
        }
      }
      testState.beforeQuery = text => {
        const op = opStore.getStore()
        if (!op) return undefined
        op.state = 'parked'
        const label = `${op.label}: ${text.trim().split(/\s+/).slice(0, 2).join(' ')}`
        return real.scheduler.schedule(Promise.resolve(label), label).then(() => {
          op.state = 'running'
          recordEvent(op, { kind: 'statement', text })
        })
      }
      testState.scheduler = real.scheduler
      testState.onGatewayRead = (op, name) => recordEvent(op, { kind: 'channel-read', name })
      const pending = this.ops.map((op, index) => {
        const state = running[index]!
        const done = opStore.run(state, () => runOp(op, state))
        const finish = () => {
          state.state = 'done'
        }
        done.then(finish, finish)
        return done
      })
      const settled = Promise.allSettled(pending)
      let answers: Answer[] = []
      try {
        await driveRound(real.scheduler, running)
        const results = await settled
        const failure = results.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected'
        )
        if (failure) throw failure.reason
        answers = results.map(result => (result as PromiseFulfilledResult<Answer>).value)
      } finally {
        testState.beforeQuery = null
        testState.onGatewayRead = null
        testState.runningByLabel = new Map()
      }
      const afterRows = await readRows()
      const afterAccounts = await readAccounts()
      const accepted = this.matchingSerialOrder(model, answers, afterRows, afterAccounts)
      expect(
        accepted,
        `no serial order explains ${this.toString()}: ${JSON.stringify(answers)}`
      ).not.toBeNull()
      const { state: nextModel, matches, counters } = accepted!
      model.rows = nextModel.rows
      model.salted = nextModel.salted
      model.accounts = nextModel.accounts
      model.nextSeq = nextModel.nextSeq
      for (const answer of answers) {
        if (answer.kind === 'confirm-ok') countCoverage('confirm200')
      }
      if (hasSameCodeInterleaved(this.ops, sentEvents)) countCoverage('sameCodeInterleaved')
      for (const name of [
        'issueDrawHitHeld',
        'expiredRetired',
        'otherHostRowNotSelected',
        'confirmBetweenRetireAndInsert',
      ] as const) {
        if (counters[name] > 0) countCoverage(name, counters[name])
      }
      const channelReadsByOp = new Map<number, number>()
      for (const event of sentEvents) {
        if (event.kind !== 'channel-read') continue
        channelReadsByOp.set(event.opIndex, (channelReadsByOp.get(event.opIndex) ?? 0) + 1)
      }
      await checkSafety({
        ops: this.ops,
        answers,
        beforeRows,
        afterRows,
        beforeAccounts,
        afterAccounts,
        matches,
        channelReadsByOp,
      })
    }

    private matchingSerialOrder(
      baseModel: Model,
      answers: Answer[],
      afterRows: Row[],
      afterAccounts: AccountRow[]
    ): AcceptedOrder | null {
      return searchSerialOrder(
        baseModel,
        this.ops,
        answers,
        challengeProjection(afterRows),
        accountProjection(afterAccounts),
        exactCreationOrderIds(afterRows)
      )
    }

    toString(): string {
      return `Round(${this.ops
        .map(op => {
          if (op.kind === 'issue') {
            return `issue(${op.user}, ${op.channel}, [${op.draws.join(' ')}])`
          }
          if (op.kind === 'confirm') {
            return `confirm(${op.code}, ${op.caller}, [${op.namedChannels.join(' ')}], [${op.bodyHostRefs.join(' ')}])`
          }
          if (op.kind === 'expire') return `expire(${op.code})`
          return `previous(${op.user}, ${op.channel}, ${op.code})`
        })
        .join(' | ')})`
    }
  }

  const userArb = fc.constantFrom<UserSlot>('A', 'B')
  const hostArb = fc.constantFrom<HostSlot>('hostA', 'hostB')
  const codeArb = fc.constantFrom<Code>(...CODES)
  const channelArb = fc.constantFrom<Channel>(...CHANNELS)
  const issueChannelArb = fc.constantFrom<IssueChannel>(...ISSUE_CHANNELS)
  const issueOpArb: fc.Arbitrary<Op> = fc.record({
    kind: fc.constant('issue' as const),
    user: userArb,
    channel: issueChannelArb,
    draws: fc.array(codeArb, { minLength: DRAWS_PER_ISSUE, maxLength: DRAWS_PER_ISSUE }),
  })
  const confirmOpArb: fc.Arbitrary<Op> = fc
    .record({
      kind: fc.constant('confirm' as const),
      code: codeArb,
      caller: hostArb,
      namedChannels: fc
        .array(channelArb, { minLength: 1, maxLength: 2 })
        .map(channels => [...new Set(channels)]),
    })
    .chain(base =>
      fc
        .array(hostArb, {
          minLength: base.namedChannels.length,
          maxLength: base.namedChannels.length,
        })
        .map(bodyHostRefs => ({ ...base, bodyHostRefs }))
    )
  const expireOpArb: fc.Arbitrary<Op> = fc.record({
    kind: fc.constant('expire' as const),
    code: codeArb,
  })
  const previousOpArb: fc.Arbitrary<Op> = fc.record({
    kind: fc.constant('previous' as const),
    user: userArb,
    channel: channelArb,
    code: codeArb,
  })
  const opArb: fc.Arbitrary<Op> = fc.oneof(issueOpArb, confirmOpArb, expireOpArb, previousOpArb)
  const directedRounds: Op[][] = [
    [
      {
        kind: 'issue',
        user: 'A',
        channel: 'tg-a',
        draws: ['111111', '111111', '111111', '111111', '111111'],
      },
      {
        kind: 'confirm',
        code: '111111',
        caller: 'hostA',
        namedChannels: ['tg-a'],
        bodyHostRefs: ['hostA'],
      },
      {
        kind: 'confirm',
        code: '111111',
        caller: 'hostA',
        namedChannels: ['tg-a'],
        bodyHostRefs: ['hostA'],
      },
    ],
    [
      {
        kind: 'issue',
        user: 'B',
        channel: 'tg-b',
        draws: ['222222', '222222', '222222', '222222', '222222'],
      },
      {
        kind: 'confirm',
        code: '222222',
        caller: 'hostA',
        namedChannels: ['tg-b'],
        bodyHostRefs: ['hostB'],
      },
    ],
  ]
  const commandArbs = [
    fc.array(opArb, { minLength: 1, maxLength: 3 }).map(ops => new RoundCommand(ops)),
    fc.constantFrom(...directedRounds).map(ops => new RoundCommand(ops)),
  ]
  const shrunkenCode: Code = '111111'
  const shrunkenRound: Op[] = [
    {
      kind: 'issue',
      user: 'A',
      channel: 'tg-a',
      draws: [shrunkenCode, shrunkenCode, shrunkenCode, shrunkenCode, shrunkenCode],
    },
    {
      kind: 'confirm',
      code: shrunkenCode,
      caller: 'hostA',
      namedChannels: ['tg-a'],
      bodyHostRefs: ['hostA'],
    },
    {
      kind: 'confirm',
      code: shrunkenCode,
      caller: 'hostA',
      namedChannels: ['tg-a'],
      bodyHostRefs: ['hostA'],
    },
  ]
  const directedScenario: fc.AsyncCommand<Model, Real>[] = [
    new RoundCommand(shrunkenRound),
    new RoundCommand([{ kind: 'expire', code: shrunkenCode }]),
    new RoundCommand(shrunkenRound),
  ]

  it('issues and confirms codes like the sequential model in every scheduled order', async () => {
    // A fixed default keeps the lane deterministic; MODEL_SEED explores others.
    const seed = process.env.MODEL_SEED ? Number(process.env.MODEL_SEED) : 20261212
    console.log(`[model seed] telegram link codes: ${seed}`)
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands(commandArbs, { maxCommands: MAX_COMMANDS, size: 'large' }),
        async (scheduler, commands) => {
          await pool.query(
            `TRUNCATE workflow_approval_medium_challenges, workflow_approval_medium_accounts,
                      rate_limit_buckets CASCADE`
          )
          firstConsumedAt.clear()
          testState.scheduler = scheduler
          await fc.asyncModelRun(
            () => ({
              model: { rows: [], salted: [], accounts: [], nextSeq: 0 },
              real: { scheduler },
            }),
            [...directedScenario, ...commands]
          )
        }
      ),
      { numRuns: NUM_RUNS, seed }
    )
    console.log(`[model coverage] ${JSON.stringify(Object.fromEntries([...coverage].sort()))}`)
    for (const name of REQUIRED_COVERAGE) {
      expect(coverage.get(name) ?? 0, name).toBeGreaterThan(0)
    }
  }, 600_000)
})

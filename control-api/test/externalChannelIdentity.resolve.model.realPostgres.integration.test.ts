import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { retireDesktopUser, updateAdminUserContext } from '../src/services/directory/users.js'
import {
  disableCommunicationChannelAccounts,
  resolveExternalChannelSender,
} from '../src/services/externalChannelIdentityService.js'
import { slackChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import { claimNotificationDeliveries } from '../src/services/notificationDeliveryQueueService.js'
import { disableVerifiedMediumAccount } from '../src/services/workflowApprovalMediumIdentityService.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { matchButtonDecisionIdentity } from '../src/services/workflowApprovalMediumOperationalIdentityService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { resetChannelIdentityModel } from './helpers/resetChannelIdentityModel.js'
import './realPostgres.requirement.ts'

// Model-based test of the Slack sender resolve, the code-link confirm and the
// key-wide disablers on real PostgreSQL. A reference model predicts every
// resolve answer and the identity, account, remembered and lookup pause rows at
// rest, with the Slack calls that the short `auth.test` cache saves, while a
// fast-check scheduler decides where concurrent commands land in the gaps of an
// in-flight resolve. Separate properties drive two pool clients through the
// lock orders that a sequential run cannot observe: the code confirm against
// the retire, the account projection against the key disablers, the decision
// predicate against the key disablers, and two concurrent delivery claims.

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  beforeQuery: null as null | ((text: string) => Promise<void> | undefined),
  afterQuery: null as null | ((text: string) => Promise<void> | undefined),
}))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const queryText = (args: unknown[]): string => {
    const first = args[0] as string | { text?: string }
    return typeof first === 'string' ? first : (first?.text ?? '')
  }
  // Every query of the code under test passes the hooks, so a test can hold
  // one transaction between two statements while another client runs.
  const gatedQuery = async (
    target: { query: (...a: unknown[]) => Promise<unknown> },
    args: unknown[]
  ) => {
    const text = queryText(args)
    const before = testState.beforeQuery?.(text)
    if (before) await before
    const result = await target.query(...args)
    const after = testState.afterQuery?.(text)
    if (after) await after
    return result
  }
  const wrapClient = (client: PoolClient): PoolClient =>
    new Proxy(client, {
      get(target, property) {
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
          return async () => wrapClient(await target.connect())
        }
        if (property === 'query') {
          return (...args: unknown[]) =>
            gatedQuery(target as unknown as { query: (...a: unknown[]) => Promise<unknown> }, args)
        }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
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

const NUM_RUNS = 200
const SCENARIO_RUNS = 400
const WORKSPACE = 'T0MODELWS'
const HOST = 'host-model'
const NS = 'channels'
const SLACK_ROOT = 'https://slack.fixture.invalid/api'
const QUIESCE_TIMEOUT_MS = 20_000

type Key = 's1' | 's2'
type Bot = 'A' | 'B'
type Gate = 'start' | 'G' | 'L' | 'W' | 'P'
type DisableReason = 'user_unlink' | 'admin_removal' | 'retire'
type AccessRefusal = 'excluded' | 'agent_missing' | 'channel_missing' | null
type Outcome =
  | { ok: true; userId: string }
  | { ok: false; status: number; error: string; accessRefusal?: AccessRefusal }

const PROVIDER_USER: Record<Key, string> = { s1: 'U0MODELONE', s2: 'U0MODELTWO' }
const KEY_OF_PROVIDER_USER: Record<string, Key> = { U0MODELONE: 's1', U0MODELTWO: 's2' }
const CHANNEL_NAME: Record<Bot, string> = { A: 'slack-a', B: 'slack-b' }
const BOT_OF_NAME: Record<string, Bot> = { 'slack-a': 'A', 'slack-b': 'B' }

const NOT_FOUND: Outcome = { ok: false, status: 404, error: 'medium_account_not_found' }
const accessDenied = (accessRefusal: AccessRefusal): Outcome => ({
  ok: false,
  status: 403,
  error: 'communication_channel_access_denied',
  accessRefusal,
})
const LOOKUP_FAILED: Outcome = { ok: false, status: 502, error: 'email_lookup_failed' }
const PERMISSION_MISSING: Outcome = { ok: false, status: 403, error: 'lookup_permission_missing' }

function ref(bot: Bot): string {
  return `${NS}/${CHANNEL_NAME[bot]}`
}

function conversation(key: Key, bot: Bot): string {
  return `D0${key.toUpperCase()}${bot}`
}

function slotEmail(slot: number): string {
  return `member${slot}@fixture.example.test`
}

const STRANGER_EMAIL = 'stranger@fixture.example.test'

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function notFound(): Error {
  return Object.assign(new Error('not found'), { statusCode: 404 })
}

type Deferred<T = void> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, name: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(name)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const flushTicks = () => new Promise<void>(resolve => setImmediate(resolve))

// ---------------------------------------------------------------------------
// Reference model of the resolve command set.

type ModelUser = {
  id: string
  slot: number
  active: boolean
  email: string
  emailSetAt: number
}
type ModelIdentity = {
  key: Key
  userId: string
  origin: 'email' | 'code'
  active: boolean
  reason: DisableReason | null
  endedAt: number
}
type ModelAccount = { key: Key; bot: Bot; userId: string; active: boolean; projected: boolean }
// A row of external_channel_unmatched_senders: what one lookup found.
type ModelUnmatched = {
  key: Key
  bot: Bot
  attempts: number
  outcome: 'provider_only' | 'no_user_match' | 'match_denied'
  matchedUserId: string | null
  lookedUpAt: number
}
// A row of external_channel_lookup_pauses. `claim` changes with every write of
// the row, as `updated_at` does.
type ModelPause = {
  bot: Bot
  cause: 'failed' | 'permission_missing'
  live: boolean
  claim: number
}

// The lookup time of a row that is more than a day old.
const EXPIRED = -1

type Model = {
  users: Map<number, ModelUser>
  // The users an administrator removed: they are excluded from the workspace.
  excluded: Set<string>
  identities: ModelIdentity[]
  accounts: ModelAccount[]
  unmatched: ModelUnmatched[]
  channels: Set<Bot>
  grants: Record<Bot, Set<number>>
  scope: boolean
  providerFails: boolean
  providerEmail: Record<Key, string | null>
  guests: Set<Key>
  pauses: ModelPause[]
  // Whether the cached `auth.test` answer of a channel's token has the scope.
  cachedScope: Map<Bot, boolean>
  authCalls: number
  usersInfoCalls: number
  // A logical clock: each user event, lookup and pause write takes the next tick.
  clock: number
  // The remembered-row branches the run took, for the coverage check.
  branches: string[]
}

function userById(m: Model, userId: string): ModelUser | undefined {
  return [...m.users.values()].find(user => user.id === userId)
}

function activeIdentity(m: Model, key: Key): ModelIdentity | undefined {
  return m.identities.find(row => row.key === key && row.active)
}

function keyIsBlocked(m: Model, key: Key): boolean {
  const rows = m.identities.filter(row => row.key === key)
  return !rows.some(row => row.active) && rows.some(row => row.reason !== null)
}

// The last person who held the key is excluded, however that link ended.
function keyIsExcluded(m: Model, key: Key): boolean {
  if (activeIdentity(m, key)) return false
  const [last] = m.identities
    .filter(row => row.key === key && row.reason !== null)
    .sort((a, b) => b.endedAt - a.endedAt)
  if (!last || !m.excluded.has(last.userId)) return false
  m.branches.push(`excluded key ended by ${last.reason}`)
  return true
}

// The access check reads the channel (its grants) before the gate. After it, it
// reads the user's exclusions and host agents, which require an active user.
function channelGrants(m: Model, bot: Bot, userId: string): boolean {
  const user = userById(m, userId)
  return m.channels.has(bot) && !!user && m.grants[bot].has(user.slot)
}

function userMayUseChannels(m: Model, userId: string): boolean {
  return !!userById(m, userId)?.active && !m.excluded.has(userId)
}

function disableKey(m: Model, key: Key, reason: DisableReason): void {
  for (const row of m.identities) {
    if (row.key === key && row.active) {
      row.active = false
      row.reason = reason
      row.endedAt = ++m.clock
    }
  }
  for (const row of m.accounts) if (row.key === key && row.active) row.active = false
}

function findUnmatched(m: Model, key: Key, bot: Bot): ModelUnmatched | undefined {
  return m.unmatched.find(row => row.key === key && row.bot === bot)
}

function usersSetAfter(m: Model, lookedUpAt: number): ModelUser[] {
  return [...m.users.values()].filter(user => user.emailSetAt > lookedUpAt)
}

// Writes what one lookup found: all three lookup fields change together.
function rememberLookup(
  m: Model,
  key: Key,
  bot: Bot,
  lookup: Pick<ModelUnmatched, 'outcome' | 'matchedUserId' | 'lookedUpAt'>
): void {
  const row = findUnmatched(m, key, bot)
  if (row) Object.assign(row, lookup)
  else m.unmatched.push({ key, bot, attempts: 1, ...lookup })
}

function deleteUnmatchedOfKey(m: Model, key: Key): void {
  m.unmatched = m.unmatched.filter(row => row.key !== key)
}

function writePause(m: Model, bot: Bot, cause: ModelPause['cause']): void {
  m.pauses = m.pauses.filter(row => row.bot !== bot)
  m.pauses.push({ bot, cause, live: true, claim: ++m.clock })
}

// A lookup that did not fail ends the pause its request claimed, and no other.
function endClaimedPause(m: Model, bot: Bot, claim: number | null): void {
  const row = m.pauses.find(pause => pause.bot === bot)
  if (claim === null || !row) return
  if (row.claim !== claim) {
    m.branches.push('late probe leaves the later pause')
    return
  }
  m.branches.push('probe ends the pause')
  m.pauses = m.pauses.filter(pause => pause !== row)
}

// One resolve, as a sequence of segments. Each `yield` is a gate where the
// real call parks; the model advances one segment when the gate is released.
/** A missing channel says nothing about the person; a retired user holds no agent. */
function deniedPerson(m: Model, bot: Bot, userId: string): Outcome {
  if (!m.channels.has(bot)) return accessDenied(null)
  if (m.excluded.has(userId)) return accessDenied('excluded')
  return accessDenied(userById(m, userId)?.active ? 'channel_missing' : 'agent_missing')
}

function* messageModel(m: Model, key: Key, bot: Bot): Generator<Gate, Outcome, void> {
  const stepOne = m.accounts.find(row => row.active && row.key === key && row.bot === bot)
  if (stepOne) return yield* finishModel(m, key, bot, stepOne.userId, true, true)
  const identity = activeIdentity(m, key)
  if (identity && userById(m, identity.userId)?.active) {
    return yield* finishModel(m, key, bot, identity.userId, false, true)
  }
  if (keyIsExcluded(m, key)) return accessDenied('excluded')
  if (keyIsBlocked(m, key)) return NOT_FOUND
  const ownedAtRead = m.channels.has(bot)
  yield 'G'
  if (!ownedAtRead) return accessDenied(null)
  // A remembered sender answers without a Slack call, unless a user email was
  // set after a lookup that compared emails, or the denied user has access now.
  const row = findUnmatched(m, key, bot)
  if (row && row.lookedUpAt !== EXPIRED) {
    if (row.outcome !== 'provider_only' && usersSetAfter(m, row.lookedUpAt).length > 0) {
      m.branches.push(`stale ${row.outcome}`)
    } else {
      if (row.outcome !== 'match_denied') {
        m.branches.push(`remembered ${row.outcome}`)
        return NOT_FOUND
      }
      const userId = row.matchedUserId!
      if (!channelGrants(m, bot, userId) || !userMayUseChannels(m, userId)) {
        m.branches.push('remembered match_denied')
        return deniedPerson(m, bot, userId)
      }
      m.branches.push('remembered match_denied with access now')
    }
  }
  // A paused channel answers with its cause. Once the pause has ended, one
  // request claims the row and asks Slack.
  const pause = m.pauses.find(entry => entry.bot === bot)
  let claim: number | null = null
  if (pause?.live) {
    m.branches.push(`paused ${pause.cause}`)
    return pause.cause === 'failed' ? LOOKUP_FAILED : PERMISSION_MISSING
  }
  if (pause) {
    pause.live = true
    claim = pause.claim = ++m.clock
  }
  if (!m.channels.has(bot)) {
    writePause(m, bot, 'failed')
    return LOOKUP_FAILED
  }
  if (m.cachedScope.has(bot)) {
    m.branches.push('auth.test answered from the cache')
  } else {
    m.authCalls += 1
    m.cachedScope.set(bot, m.scope)
  }
  if (!m.cachedScope.get(bot)) {
    writePause(m, bot, 'permission_missing')
    return PERMISSION_MISSING
  }
  m.usersInfoCalls += 1
  const failed = m.providerFails
  const email = m.guests.has(key) ? null : m.providerEmail[key]
  if (m.guests.has(key)) m.branches.push('guest looked up')
  yield 'L'
  if (failed) {
    writePause(m, bot, 'failed')
    return LOOKUP_FAILED
  }
  endClaimedPause(m, bot, claim)
  if (!email) {
    yield 'W'
    rememberLookup(m, key, bot, {
      outcome: 'provider_only',
      matchedUserId: null,
      lookedUpAt: ++m.clock,
    })
    return NOT_FOUND
  }
  const lookedUpAt = ++m.clock
  const matched = [...m.users.values()].find(
    user => user.active && user.email === email.toLowerCase()
  )
  if (!matched) {
    yield 'W'
    rememberLookup(m, key, bot, { outcome: 'no_user_match', matchedUserId: null, lookedUpAt })
    return NOT_FOUND
  }
  // The matched user's access read comes before the link transaction: a
  // denied match leaves only the remembered row.
  if (!channelGrants(m, bot, matched.id) || m.excluded.has(matched.id)) {
    if (m.excluded.has(matched.id)) m.branches.push('match of an excluded user')
    yield 'W'
    rememberLookup(m, key, bot, { outcome: 'match_denied', matchedUserId: matched.id, lookedUpAt })
    return deniedPerson(m, bot, matched.id)
  }
  const active = activeIdentity(m, key)
  if (active) return yield* finishModel(m, key, bot, active.userId, false, false)
  if (keyIsExcluded(m, key)) return accessDenied('excluded')
  if (m.identities.some(row => row.key === key && row.reason !== null)) return NOT_FOUND
  // One transaction writes the identity and the projected row of the channel.
  deleteUnmatchedOfKey(m, key)
  m.identities.push({
    key,
    userId: matched.id,
    origin: 'email',
    active: true,
    reason: null,
    endedAt: 0,
  })
  if (!m.accounts.some(row => row.active && row.key === key && row.bot === bot)) {
    m.accounts.push({ key, bot, userId: matched.id, active: true, projected: true })
  }
  return { ok: true, userId: matched.id }
}

function* finishModel(
  m: Model,
  key: Key,
  bot: Bot,
  userId: string,
  stepOneHit: boolean,
  gatedRead: boolean
): Generator<Gate, Outcome, void> {
  const grants = channelGrants(m, bot, userId)
  if (gatedRead) yield 'G'
  if (!grants || !userMayUseChannels(m, userId)) return deniedPerson(m, bot, userId)
  if (stepOneHit) return { ok: true, userId }
  yield 'P'
  const identity = activeIdentity(m, key)
  if (!identity || identity.userId !== userId) {
    return keyIsExcluded(m, key) ? accessDenied('excluded') : NOT_FOUND
  }
  if (!m.accounts.some(row => row.active && row.key === key && row.bot === bot)) {
    m.accounts.push({ key, bot, userId, active: true, projected: true })
  }
  return { ok: true, userId }
}

type Companion =
  | { kind: 'codeConfirm'; slot: number; bot: Bot; key: Key }
  | { kind: 'retire'; slot: number }
  | { kind: 'adminUnlink'; key: Key }
  | { kind: 'userUnlink'; key: Key }
  | { kind: 'deleteChannel'; bot: Bot }
  | { kind: 'recreateChannel'; bot: Bot }
  | { kind: 'createUser'; slot: number }
  | { kind: 'changeEmail'; slot: number; email: string }
  | { kind: 'saveSameEmail'; slot: number }
  | { kind: 'setAccess'; bot: Bot; slot: number; granted: boolean }
  | { kind: 'setGuest'; key: Key; on: boolean }
  | { kind: 'setScope'; granted: boolean }
  | { kind: 'providerFails'; on: boolean }
  | { kind: 'advanceDay' }
  | { kind: 'endPauses' }
  | { kind: 'rotateToken'; bot: Bot }

type CompanionPlan =
  | { applies: false }
  | { applies: true; expected: { ok: true } | { ok: false; error: string } | null }

// `users.email` is unique, so a user cannot take an email that a row holds.
function emailIsTaken(m: Model, email: string): boolean {
  return [...m.users.values()].some(user => user.email === email)
}

// Applies a companion to the model at the moment it starts; `applies: false`
// means its precondition does not hold and the real call is skipped.
function companionModel(m: Model, cmd: Companion, newUserId: string): CompanionPlan {
  switch (cmd.kind) {
    case 'createUser': {
      const email = slotEmail(cmd.slot)
      if (m.users.has(cmd.slot) || emailIsTaken(m, email)) return { applies: false }
      m.users.set(cmd.slot, {
        id: newUserId,
        slot: cmd.slot,
        active: true,
        email,
        emailSetAt: ++m.clock,
      })
      return { applies: true, expected: null }
    }
    case 'changeEmail': {
      const user = m.users.get(cmd.slot)
      if (!user || emailIsTaken(m, cmd.email)) return { applies: false }
      user.email = cmd.email
      user.emailSetAt = ++m.clock
      return { applies: true, expected: null }
    }
    case 'saveSameEmail':
      return m.users.has(cmd.slot) ? { applies: true, expected: null } : { applies: false }
    case 'setAccess':
      if (cmd.granted) m.grants[cmd.bot].add(cmd.slot)
      else m.grants[cmd.bot].delete(cmd.slot)
      return { applies: true, expected: null }
    case 'setGuest':
      if (cmd.on) m.guests.add(cmd.key)
      else m.guests.delete(cmd.key)
      return { applies: true, expected: null }
    case 'retire': {
      const user = m.users.get(cmd.slot)
      if (!user?.active) return { applies: false }
      for (const row of m.identities.filter(r => r.userId === user.id && r.active)) {
        disableKey(m, row.key, 'retire')
      }
      for (const row of m.accounts) if (row.userId === user.id && row.active) row.active = false
      user.active = false
      return { applies: true, expected: null }
    }
    case 'codeConfirm': {
      const user = m.users.get(cmd.slot)
      if (!user) return { applies: false }
      if (!user.active)
        return { applies: true, expected: { ok: false, error: 'link_session_not_found' } }
      const active = activeIdentity(m, cmd.key)
      if (m.excluded.has(user.id)) {
        m.branches.push(`code of an excluded user on a ${active ? 'held' : 'free'} key`)
        return { applies: true, expected: { ok: false, error: 'slack_target_not_found' } }
      }
      const bound = { ok: false as const, error: 'medium_identity_already_bound' }
      if (active && active.userId !== user.id) return { applies: true, expected: bound }
      if (keyIsExcluded(m, cmd.key)) {
        return { applies: true, expected: { ok: false, error: 'slack_target_not_found' } }
      }
      const account = m.accounts.find(
        row => row.active && row.key === cmd.key && row.bot === cmd.bot
      )
      if (account && account.userId !== user.id) return { applies: true, expected: bound }
      if (active) active.origin = 'code'
      else {
        const unlinked = [...m.identities]
          .reverse()
          .find(
            row => row.key === cmd.key && row.userId === user.id && row.reason === 'user_unlink'
          )
        if (unlinked) {
          unlinked.active = true
          unlinked.reason = null
          unlinked.origin = 'code'
        } else {
          m.identities.push({
            key: cmd.key,
            userId: user.id,
            origin: 'code',
            active: true,
            reason: null,
            endedAt: 0,
          })
        }
        deleteUnmatchedOfKey(m, cmd.key)
      }
      if (account) account.projected = false
      else
        m.accounts.push({
          key: cmd.key,
          bot: cmd.bot,
          userId: user.id,
          active: true,
          projected: false,
        })
      return { applies: true, expected: { ok: true } }
    }
    case 'adminUnlink': {
      const removed = m.accounts.find(row => row.key === cmd.key && row.active)
      if (!removed) return { applies: false }
      // The removal ends every link of the user in the workspace.
      for (const row of m.identities.filter(r => r.userId === removed.userId && r.active)) {
        disableKey(m, row.key, 'admin_removal')
      }
      m.excluded.add(removed.userId)
      return { applies: true, expected: null }
    }
    case 'userUnlink': {
      if (!m.accounts.some(row => row.key === cmd.key && row.active)) return { applies: false }
      disableKey(m, cmd.key, 'user_unlink')
      return { applies: true, expected: null }
    }
    case 'deleteChannel': {
      if (!m.channels.has(cmd.bot)) return { applies: false }
      m.channels.delete(cmd.bot)
      for (const row of m.accounts) if (row.bot === cmd.bot && row.active) row.active = false
      m.unmatched = m.unmatched.filter(row => row.bot !== cmd.bot)
      m.pauses = m.pauses.filter(row => row.bot !== cmd.bot)
      return { applies: true, expected: null }
    }
    case 'recreateChannel': {
      if (m.channels.has(cmd.bot)) return { applies: false }
      m.channels.add(cmd.bot)
      return { applies: true, expected: null }
    }
    case 'setScope':
      m.scope = cmd.granted
      return { applies: true, expected: null }
    case 'providerFails':
      m.providerFails = cmd.on
      return { applies: true, expected: null }
    case 'advanceDay':
      // It ages the remembered lookups only. Every email link stays checked
      // within the day, so no resolve of the model looks a linked sender up.
      for (const row of m.unmatched) row.lookedUpAt = EXPIRED
      return { applies: true, expected: null }
    case 'endPauses':
      if (!m.pauses.some(row => row.live)) return { applies: false }
      for (const row of m.pauses) row.live = false
      return { applies: true, expected: null }
    case 'rotateToken':
      m.cachedScope.delete(cmd.bot)
      return { applies: true, expected: null }
  }
}

// ---------------------------------------------------------------------------
// Interleaving: every in-flight call parks at its gates; the releaser decides
// which parked call goes next, and the driver waits until every call is parked
// or finished before the next release, so the model sees one segment at a time.

interface Releaser {
  schedule(label: string): Promise<void>
  count(): number
  releaseOne(): Promise<void>
}

function schedulerReleaser(s: fc.Scheduler): Releaser {
  return {
    schedule: label => s.schedule(Promise.resolve(label), label).then(() => undefined),
    count: () => s.count(),
    releaseOne: () => s.waitOne(),
  }
}

// Releases the labels in the given order, then the rest first-in first-out.
// A scripted label that is not parked when its turn comes fails the run.
function scriptedReleaser(order: string[]): Releaser {
  const pending = new Map<string, () => void>()
  const script = [...order]
  return {
    schedule(label) {
      return new Promise<void>(resolve => pending.set(label, resolve))
    },
    count: () => pending.size,
    async releaseOne() {
      const label = script.length > 0 ? script.shift()! : pending.keys().next().value!
      const resolve = pending.get(label)
      if (!resolve) throw new Error(`scripted_label_not_parked:${label}`)
      pending.delete(label)
      resolve()
    },
  }
}

type Actor = {
  name: string
  kind: 'message' | 'companion'
  state: 'running' | 'parked' | 'done'
  stop: Deferred
  firstReadGated: boolean
  previousStatement: string
  onRelease: (gate: Gate) => void
}

const actorStore = new AsyncLocalStorage<Actor>()

class Interleaver {
  readonly actors: Actor[] = []

  constructor(private readonly releaser: Releaser) {}

  async park(actor: Actor, gate: Gate): Promise<void> {
    actor.state = 'parked'
    actor.stop.resolve()
    await this.releaser.schedule(`${actor.name}:${gate}`)
    actor.stop = deferred()
    actor.state = 'running'
    actor.onRelease(gate)
  }

  spawn<T>(
    name: string,
    kind: Actor['kind'],
    onRelease: (gate: Gate) => void,
    run: () => Promise<T>
  ): Promise<T> {
    const actor: Actor = {
      name,
      kind,
      state: 'running',
      stop: deferred(),
      firstReadGated: false,
      previousStatement: '',
      onRelease,
    }
    this.actors.push(actor)
    const done = actorStore.run(actor, async () => {
      await this.park(actor, 'start')
      return run()
    })
    const finish = () => {
      actor.state = 'done'
      actor.stop.resolve()
    }
    done.then(finish, finish)
    return done
  }

  async quiesce(): Promise<void> {
    await flushTicks()
    for (;;) {
      const running = this.actors.filter(actor => actor.state === 'running')
      if (running.length === 0) return
      await withTimeout(
        Promise.all(running.map(actor => actor.stop.promise)),
        QUIESCE_TIMEOUT_MS,
        'model_run_quiescence_timeout'
      )
      await flushTicks()
    }
  }

  async drive(): Promise<void> {
    await this.quiesce()
    while (this.releaser.count() > 0) {
      await this.releaser.releaseOne()
      await this.quiesce()
    }
    const stuck = this.actors.filter(actor => actor.state !== 'done')
    if (stuck.length > 0) {
      throw new Error(`model_run_actor_not_finished:${stuck.map(a => a.name).join(',')}`)
    }
  }
}

type Round = {
  messages: Array<{ key: Key; bot: Bot }>
  companions: Companion[]
}

type Scenario = {
  initialSlots: number[]
  grants: Record<Bot, number[]>
  providerEmail: Record<Key, string | null>
  rounds: Round[]
}

// ---------------------------------------------------------------------------
// Two-client helpers: a park point holds one transaction before or after a
// statement; the other client either finishes or becomes a lock waiter.

type ParkPoint = {
  pattern: RegExp
  phase: 'before' | 'after'
  reached: Deferred
  release: Deferred
  hit: boolean
}

function parkPoint(pattern: RegExp, phase: 'before' | 'after'): ParkPoint {
  return { pattern, phase, reached: deferred(), release: deferred(), hit: false }
}

const lockStore = new AsyncLocalStorage<{ park: ParkPoint | null }>()

describeRealPostgres('External channel identity resolve, reference model (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let retireActorId: string
  let interleaver: Interleaver | null = null
  const env = {
    channels: new Set<Bot>(),
    grants: { A: new Set<number>(), B: new Set<number>() } as Record<Bot, Set<number>>,
    userIds: new Map<number, string>(),
    scope: true,
    providerFails: false,
    providerEmail: { s1: null, s2: null } as Record<Key, string | null>,
    guests: new Set<Key>(),
    tokens: { A: '', B: '' } as Record<Bot, string>,
    authCalls: 0,
    usersInfoCalls: 0,
  }
  // Every token of the run, so a lookup that read a token before its rotation
  // still finds its bot.
  const botOfToken = new Map<string, Bot>()
  // The service keeps an `auth.test` answer per token for a minute, so each
  // scenario starts with new tokens.
  function setNewToken(bot: Bot): void {
    env.tokens[bot] = `xoxb-fixture-${bot}-${randomUUID()}`
    botOfToken.set(env.tokens[bot], bot)
  }
  let previousRoot: string
  let fetchSpy: { mockRestore: () => void } | null = null

  function channelResource(bot: Bot, name: string) {
    return {
      metadata: { name, namespace: NS },
      spec: {
        hostRef: HOST,
        credentialsSecretRef: { name: `cc-${name}-credentials` },
        slackSettings: { workspaceId: WORKSPACE },
        access: {
          users: [...env.grants[bot]]
            .map(slot => env.userIds.get(slot))
            .filter((id): id is string => !!id),
        },
      },
    }
  }

  // The CommunicationChannel gateway double. A resolve parks after its first
  // channel read: the host check on the lookup path, the access check on the
  // identity paths.
  const gatewayDouble = {
    async getResource(plural: string, name: string, namespace: string) {
      const bot = BOT_OF_NAME[name]
      const exists =
        plural === 'communicationchannels' && namespace === NS && !!bot && env.channels.has(bot)
      const value = exists ? channelResource(bot!, name) : null
      const actor = actorStore.getStore()
      if (actor?.kind === 'message' && !actor.firstReadGated && interleaver) {
        actor.firstReadGated = true
        await interleaver.park(actor, 'G')
      }
      if (!value) throw notFound()
      return value
    },
    async getSecret(secretName: string) {
      const bot = BOT_OF_NAME[secretName.replace(/^cc-/, '').replace(/-credentials$/, '')]
      if (!bot) throw notFound()
      return { data: { 'slack-bot-token': Buffer.from(env.tokens[bot]).toString('base64') } }
    },
    async listResource() {
      return []
    },
  }
  const gateway = gatewayDouble as unknown as K8sGateway

  // The Slack Web API fake. `users.info` answers from the state at request
  // time, then the in-flight resolve parks before it reads the answer.
  async function slackFetch(url: URL, init: RequestInit | undefined): Promise<Response> {
    const headers = new Headers(init?.headers)
    const token = (headers.get('authorization') ?? '').split(' ')[1] ?? ''
    const bot = botOfToken.get(token)
    if (!bot)
      return new Response(JSON.stringify({ ok: false, error: 'invalid_auth' }), { status: 200 })
    if (url.pathname.endsWith('/auth.test')) {
      env.authCalls += 1
      return new Response(JSON.stringify({ ok: true, user_id: 'U0BOT', team_id: WORKSPACE }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-oauth-scopes': env.scope ? 'users:read,users:read.email' : 'users:read',
        },
      })
    }
    if (url.pathname.endsWith('/users.info')) {
      env.usersInfoCalls += 1
      const user = url.searchParams.get('user') ?? ''
      const key = KEY_OF_PROVIDER_USER[user]
      const status = env.providerFails ? 500 : 200
      const email = key ? env.providerEmail[key] : null
      const body = JSON.stringify({
        ok: true,
        user: {
          id: user,
          team_id: WORKSPACE,
          is_restricted: !!key && env.guests.has(key),
          profile: email === null ? {} : { email },
        },
      })
      const actor = actorStore.getStore()
      if (actor?.kind === 'message' && interleaver) await interleaver.park(actor, 'L')
      return new Response(body, { status, headers: { 'content-type': 'application/json' } })
    }
    return new Response('', { status: 404 })
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ecimodel_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    // Deadlocks are reported after this delay; the lock-order properties count them.
    await adminPool.query(`ALTER DATABASE "${database}" SET deadlock_timeout = '200ms'`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl!, database), max: 20 })
    testState.databasePool = pool
    await initDb({ connect: () => pool.connect() })
    retireActorId = randomUUID()
    await pool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'model-retire-fixture', 'admin', 'active')`,
      [retireActorId, `model-retire-actor-${retireActorId}`]
    )
    previousRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = SLACK_ROOT
    const realFetch = globalThis.fetch
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input : input.url
      )
      if (url.origin === new URL(SLACK_ROOT).origin) return slackFetch(url, init)
      return realFetch(input, init)
    })
  })

  afterAll(async () => {
    try {
      fetchSpy?.mockRestore()
      config.workflowApprovalSlackApiRoot = previousRoot
      testState.beforeQuery = null
      testState.afterQuery = null
      if (pool) await endPoolAndWaitForClients(pool)
      await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [database]
      )
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
    } finally {
      await adminPool?.end()
    }
  })

  async function insertUser(id: string, email: string): Promise<void> {
    await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'model fixture')`, [
      id,
      email,
    ])
    await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [id, HOST])
  }

  function retire(userId: string, db?: DbClient) {
    return retireDesktopUser(
      { kind: 'control_admin', controlAdminId: retireActorId },
      userId,
      'model retire',
      `model-retire-${randomUUID()}`,
      `model-retire-request-${randomUUID()}`,
      { retainWithoutLinkHistory: true, ...(db ? { db } : {}) }
    )
  }

  async function codeConfirm(userId: string, bot: Bot, key: Key) {
    const session = await createMediumLinkSession({
      userId,
      medium: 'slack',
      providerWorkspaceId: WORKSPACE,
      communicationChannelRef: ref(bot),
    })
    return confirmMediumLinkSessionFromReader({
      nonce: session.nonce,
      identity: {
        medium: 'slack',
        providerUserId: PROVIDER_USER[key],
        providerWorkspaceId: WORKSPACE,
        providerChannelId: conversation(key, bot),
        communicationChannelRef: ref(bot),
      },
      adapter: slackChannelMediumAdapter,
    })
  }

  /** The answer for the model; an accepted sender must carry the receiving channel. */
  async function resolve(key: Key, bot: Bot): Promise<Outcome> {
    const result = await resolveExternalChannelSender(
      {
        providerUserId: PROVIDER_USER[key],
        providerWorkspaceId: WORKSPACE,
        providerDirectoryUserId: null,
        serviceUrl: null,
        providerChannelId: conversation(key, bot),
        providerChannelType: 'im',
        providerTarget: {
          hostRef: HOST,
          communicationChannelNamespace: NS,
          communicationChannelName: CHANNEL_NAME[bot],
        },
      },
      { gateway },
      slackChannelMediumAdapter
    )
    if (!result.ok) return result
    expect(result.channel.metadata).toMatchObject({ name: CHANNEL_NAME[bot], namespace: NS })
    return { ok: true, userId: result.userId }
  }

  async function runCompanion(cmd: Companion, newUserId: string): Promise<unknown> {
    switch (cmd.kind) {
      case 'createUser':
        await insertUser(newUserId, slotEmail(cmd.slot))
        env.userIds.set(cmd.slot, newUserId)
        return null
      case 'changeEmail':
        await updateAdminUserContext(env.userIds.get(cmd.slot)!, cmd.email, undefined, [])
        return null
      case 'saveSameEmail': {
        const userId = env.userIds.get(cmd.slot)!
        const { rows } = await pool.query<{ email: string }>(
          `SELECT email FROM users WHERE id = $1`,
          [userId]
        )
        await updateAdminUserContext(userId, rows[0]!.email, 'saved again', [])
        return null
      }
      case 'setAccess':
        if (cmd.granted) env.grants[cmd.bot].add(cmd.slot)
        else env.grants[cmd.bot].delete(cmd.slot)
        return null
      case 'setGuest':
        if (cmd.on) env.guests.add(cmd.key)
        else env.guests.delete(cmd.key)
        return null
      case 'retire':
        await retire(env.userIds.get(cmd.slot)!)
        return null
      case 'codeConfirm': {
        const result = await codeConfirm(env.userIds.get(cmd.slot)!, cmd.bot, cmd.key)
        return result.ok ? { ok: true } : { ok: false, error: result.error }
      }
      case 'adminUnlink': {
        const { rows } = await pool.query<{ id: string; user_id: string }>(
          `SELECT id, user_id FROM workflow_approval_medium_accounts
            WHERE medium = 'slack' AND provider_workspace_id = $1 AND provider_user_id = $2
              AND disabled_at IS NULL
            ORDER BY created_at LIMIT 1`,
          [WORKSPACE, PROVIDER_USER[cmd.key]]
        )
        const removed = await disableVerifiedMediumAccount({
          userId: rows[0]!.user_id,
          accountId: rows[0]!.id,
          removedBy: 'admin-fixture',
        })
        if (!removed) throw new Error('model_admin_unlink_disabled_nothing')
        return null
      }
      case 'userUnlink': {
        const { rows } = await pool.query<{ id: string; user_id: string }>(
          `SELECT id, user_id FROM workflow_approval_medium_accounts
            WHERE medium = 'slack' AND provider_workspace_id = $1 AND provider_user_id = $2
              AND disabled_at IS NULL
            ORDER BY created_at LIMIT 1`,
          [WORKSPACE, PROVIDER_USER[cmd.key]]
        )
        const unlinked = await disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: rows[0]!.user_id,
          accountId: rows[0]!.id,
        })
        if (!unlinked) throw new Error('model_user_unlink_disabled_nothing')
        return null
      }
      case 'deleteChannel':
        env.channels.delete(cmd.bot)
        await disableCommunicationChannelAccounts(ref(cmd.bot))
        return null
      case 'recreateChannel':
        env.channels.add(cmd.bot)
        return null
      case 'setScope':
        env.scope = cmd.granted
        return null
      case 'providerFails':
        env.providerFails = cmd.on
        return null
      case 'advanceDay':
        await pool.query(
          `UPDATE external_channel_unmatched_senders
              SET looked_up_at = looked_up_at - interval '25 hours'`
        )
        return null
      case 'endPauses':
        await pool.query(
          `UPDATE external_channel_lookup_pauses SET paused_until = now() - interval '1 second'`
        )
        return null
      case 'rotateToken':
        setNewToken(cmd.bot)
        return null
    }
  }

  async function databaseState() {
    const identities = await pool.query<{
      provider_account_id: string
      user_id: string
      origin: 'email' | 'code'
      disabled_reason: DisableReason | null
      active: boolean
    }>(
      `SELECT provider_account_id, user_id, origin, disabled_reason, disabled_at IS NULL AS active
         FROM external_channel_identities ORDER BY created_at, id`
    )
    const accounts = await pool.query<{
      provider_user_id: string
      communication_channel_ref: string
      user_id: string
      projected: boolean
      active: boolean
    }>(
      `SELECT provider_user_id, communication_channel_ref, user_id, projected,
              disabled_at IS NULL AS active
         FROM workflow_approval_medium_accounts ORDER BY created_at, id`
    )
    const exclusions = await pool.query<{ userId: string; kind: string; scope: string | null }>(
      `SELECT user_id AS "userId", scope_kind AS kind, provider_scope_id AS scope
         FROM external_channel_exclusions WHERE reverted_at IS NULL`
    )
    const unmatched = await pool.query<{
      communication_channel_ref: string
      provider_account_id: string
      attempt_count: number
      outcome: string | null
      matched_user_id: string | null
      users_set_after: string[]
    }>(
      `SELECT communication_channel_ref, provider_account_id, attempt_count, outcome,
              matched_user_id,
              ARRAY(SELECT id::text FROM users WHERE email_set_at > looked_up_at)
                AS users_set_after
         FROM external_channel_unmatched_senders
        ORDER BY communication_channel_ref, provider_account_id`
    )
    const pauses = await pool.query<{
      communication_channel_ref: string
      medium: string
      cause: string
      live: boolean
    }>(
      `SELECT communication_channel_ref, medium, cause, paused_until > now() AS live
         FROM external_channel_lookup_pauses`
    )
    return {
      exclusions: exclusions.rows,
      pauses: pauses.rows.map(row => ({
        bot: BOT_OF_NAME[row.communication_channel_ref.slice(NS.length + 1)],
        medium: row.medium,
        cause: row.cause,
        live: row.live,
      })),
      identities: identities.rows.map(row => ({
        key: KEY_OF_PROVIDER_USER[row.provider_account_id],
        userId: row.user_id,
        origin: row.origin,
        active: row.active,
        reason: row.disabled_reason,
      })),
      accounts: accounts.rows.map(row => ({
        key: KEY_OF_PROVIDER_USER[row.provider_user_id],
        bot: BOT_OF_NAME[row.communication_channel_ref.slice(NS.length + 1)],
        userId: row.user_id,
        active: row.active,
        projected: row.projected,
      })),
      unmatched: unmatched.rows.map(row => ({
        key: KEY_OF_PROVIDER_USER[row.provider_account_id],
        bot: BOT_OF_NAME[row.communication_channel_ref.slice(NS.length + 1)],
        attempts: row.attempt_count,
        outcome: row.outcome,
        matchedUserId: row.matched_user_id,
        usersSetAfter: row.users_set_after.sort(),
      })),
    }
  }

  // `usersSetAfter` places a row's lookup time among the user events, so a row
  // that holds the time of another lookup than its outcome differs from the model.
  function modelState(m: Model) {
    const sortUnmatched = (rows: Array<{ key: Key; bot: Bot }>) =>
      [...rows].sort((a, b) =>
        `${ref(a.bot)}|${PROVIDER_USER[a.key]}`.localeCompare(
          `${ref(b.bot)}|${PROVIDER_USER[b.key]}`
        )
      )
    return {
      exclusions: [...m.excluded].map(userId => ({
        userId,
        kind: 'slack_workspace',
        scope: WORKSPACE,
      })),
      pauses: m.pauses.map(row => ({
        bot: row.bot,
        medium: 'slack',
        cause: row.cause,
        live: row.live,
      })),
      identities: m.identities.map(({ endedAt: _endedAt, ...row }) => row),
      accounts: m.accounts.map(row => ({ ...row })),
      unmatched: sortUnmatched(
        m.unmatched.map(row => ({
          key: row.key,
          bot: row.bot,
          attempts: row.attempts,
          outcome: row.outcome,
          matchedUserId: row.matchedUserId,
          usersSetAfter: usersSetAfter(m, row.lookedUpAt)
            .map(user => user.id)
            .sort(),
        }))
      ),
    }
  }

  // Safety at rest: one active identity per key; no active row of a key bound
  // to another user than the key's active identity; no active row without an
  // active identity of its key (I2); no active identity of a missing or
  // non-active user; no active identity of an excluded user; no active email
  // identity of a key that has an unlink.
  async function identityInvariantViolations(): Promise<string[]> {
    const checks: Array<[string, string]> = [
      [
        'two active identities of one key',
        `SELECT provider_scope_id, provider_account_id FROM external_channel_identities
          WHERE disabled_at IS NULL GROUP BY 1, 2 HAVING count(*) > 1`,
      ],
      [
        'active account row bound to another user than the active identity',
        `SELECT wama.id FROM workflow_approval_medium_accounts wama
           JOIN external_channel_identities eci
             ON eci.medium = 'slack' AND eci.provider_scope_id = wama.provider_workspace_id
            AND eci.provider_account_id = wama.provider_user_id AND eci.disabled_at IS NULL
          WHERE wama.medium = 'slack' AND wama.disabled_at IS NULL AND eci.user_id <> wama.user_id`,
      ],
      [
        'active account row without an active identity of its key',
        `SELECT wama.id FROM workflow_approval_medium_accounts wama
          WHERE wama.medium = 'slack' AND wama.disabled_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM external_channel_identities eci
               WHERE eci.medium = 'slack' AND eci.provider_scope_id = wama.provider_workspace_id
                 AND eci.provider_account_id = wama.provider_user_id AND eci.disabled_at IS NULL)`,
      ],
      [
        'active identity of a missing or non-active user',
        `SELECT eci.id FROM external_channel_identities eci
           LEFT JOIN users u ON u.id = eci.user_id
          WHERE eci.disabled_at IS NULL AND (u.id IS NULL OR u.lifecycle_state <> 'active')`,
      ],
      [
        'active identity of an excluded user',
        `SELECT eci.id FROM external_channel_identities eci
           JOIN external_channel_exclusions e
             ON e.user_id = eci.user_id AND e.provider_scope_id = eci.provider_scope_id
          WHERE eci.disabled_at IS NULL AND e.reverted_at IS NULL`,
      ],
      [
        'active email identity of a key that has an ended identity',
        `SELECT a.id FROM external_channel_identities a
           JOIN external_channel_identities d
             ON d.medium = a.medium AND d.provider_scope_id = a.provider_scope_id
            AND d.provider_account_id = a.provider_account_id
          WHERE a.medium = 'slack' AND a.disabled_at IS NULL AND a.origin = 'email'
            AND d.disabled_reason IN ('user_unlink', 'admin_removal', 'retire')`,
      ],
    ]
    const violations: string[] = []
    for (const [name, sql] of checks) {
      const { rowCount } = await pool.query(sql)
      if ((rowCount ?? 0) > 0) violations.push(name)
    }
    return violations
  }

  function canonicalRows<T extends Record<string, unknown[]>>(state: T): Record<string, unknown[]> {
    return Object.fromEntries(
      Object.entries(state).map(([table, rows]) => [
        table,
        [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      ])
    )
  }

  // What the scheduled runs exercised: parks per gate, answers per kind and
  // companions that applied. The property checks it so a model that never
  // reaches a branch cannot pass by absence.
  const coverage = new Map<string, number>()
  function countCoverage(name: string): void {
    coverage.set(name, (coverage.get(name) ?? 0) + 1)
  }

  async function runScenario(
    scenario: Scenario,
    releaserFor: (roundIndex: number) => Releaser
  ): Promise<void> {
    await resetChannelIdentityModel(pool)
    env.channels = new Set<Bot>(['A', 'B'])
    env.grants = { A: new Set(scenario.grants.A), B: new Set(scenario.grants.B) }
    env.userIds = new Map()
    env.scope = true
    env.providerFails = false
    env.providerEmail = { ...scenario.providerEmail }
    env.guests = new Set()
    setNewToken('A')
    setNewToken('B')
    env.authCalls = 0
    env.usersInfoCalls = 0
    const model: Model = {
      users: new Map(),
      excluded: new Set(),
      identities: [],
      accounts: [],
      unmatched: [],
      channels: new Set<Bot>(['A', 'B']),
      grants: { A: new Set(scenario.grants.A), B: new Set(scenario.grants.B) },
      scope: true,
      providerFails: false,
      providerEmail: { ...scenario.providerEmail },
      guests: new Set(),
      pauses: [],
      cachedScope: new Map(),
      authCalls: 0,
      usersInfoCalls: 0,
      clock: 0,
      branches: [],
    }
    for (const slot of scenario.initialSlots) {
      const id = randomUUID()
      await insertUser(id, slotEmail(slot))
      env.userIds.set(slot, id)
      model.users.set(slot, {
        id,
        slot,
        active: true,
        email: slotEmail(slot),
        emailSetAt: ++model.clock,
      })
    }

    testState.beforeQuery = text => {
      const actor = actorStore.getStore()
      const previousStatement = actor?.previousStatement
      if (actor) actor.previousStatement = text
      // Between a lookup and the write that remembers it.
      if (
        actor?.kind === 'message' &&
        interleaver &&
        /INSERT INTO external_channel_unmatched_senders/.test(text)
      ) {
        return interleaver.park(actor, 'W')
      }
      // Before an account projection locks its key, the first statement of its
      // transaction. A call parked after that lock would block the others.
      if (
        actor?.kind === 'message' &&
        interleaver &&
        previousStatement === 'BEGIN' &&
        /pg_advisory_xact_lock/.test(text)
      ) {
        return interleaver.park(actor, 'P')
      }
      return undefined
    }

    try {
      for (const [index, round] of scenario.rounds.entries()) {
        const current = new Interleaver(releaserFor(index))
        interleaver = current
        const failures: string[] = []
        const finished: Array<Promise<void>> = []

        round.messages.forEach((message, position) => {
          let generator: Generator<Gate, Outcome, void> | null = null
          let expectedGate: Gate | 'end' = 'start'
          let expected: Outcome | null = null
          const name = `m${position}`
          const advance = (gate: Gate) => {
            countCoverage(`park ${gate}`)
            if (gate !== expectedGate) {
              failures.push(`${name} parked at ${gate}, model expected ${expectedGate}`)
              return
            }
            if (!generator) generator = messageModel(model, message.key, message.bot)
            const next = generator.next()
            if (next.done) {
              expected = next.value
              expectedGate = 'end'
            } else {
              expectedGate = next.value
            }
          }
          finished.push(
            current
              .spawn(name, 'message', advance, () => resolve(message.key, message.bot))
              .then(actual => {
                if (expectedGate !== 'end') {
                  failures.push(`${name} finished, model expected a park at ${expectedGate}`)
                  return
                }
                countCoverage(
                  actual.ok ? 'resolve 200' : `resolve ${actual.status} ${actual.error}`
                )
                if (JSON.stringify(actual) !== JSON.stringify(expected)) {
                  failures.push(
                    `${name} ${message.key}/${message.bot}: answered ${JSON.stringify(actual)}, model ${JSON.stringify(expected)}`
                  )
                }
              })
          )
        })

        round.companions.forEach((cmd, position) => {
          const name = `c${position}`
          const newUserId = randomUUID()
          let plan: CompanionPlan = { applies: false }
          finished.push(
            current
              .spawn(
                name,
                'companion',
                () => {
                  plan = companionModel(model, cmd, newUserId)
                },
                async () => (plan.applies ? runCompanion(cmd, newUserId) : null)
              )
              .then(actual => {
                if (plan.applies) countCoverage(`companion ${cmd.kind}`)
                if (
                  plan.applies &&
                  plan.expected &&
                  JSON.stringify(actual) !== JSON.stringify(plan.expected)
                ) {
                  failures.push(
                    `${name} ${cmd.kind}: answered ${JSON.stringify(actual)}, model ${JSON.stringify(plan.expected)}`
                  )
                }
              })
          )
        })

        await current.drive()
        await Promise.all(finished)
        expect(failures, `round ${index}: ${JSON.stringify(round)}`).toEqual([])
        // Rows are compared as sets: two transactions that commit in one order
        // can carry the opposite transaction-start timestamps.
        expect(canonicalRows(await databaseState()), `rows after round ${index}`).toEqual(
          canonicalRows(modelState(model))
        )
        expect({ auth: env.authCalls, usersInfo: env.usersInfoCalls }).toEqual({
          auth: model.authCalls,
          usersInfo: model.usersInfoCalls,
        })
      }
      for (const branch of model.branches) countCoverage(branch)
      expect(await identityInvariantViolations()).toEqual([])
    } finally {
      interleaver = null
      testState.beforeQuery = null
    }
  }

  const keyArb = fc.constantFrom<Key>('s1', 's2')
  const botArb = fc.constantFrom<Bot>('A', 'B')
  const slotArb = fc.constantFrom(0, 1, 2)
  const changeEmailArb: fc.Arbitrary<Companion> = fc.record({
    kind: fc.constant('changeEmail' as const),
    slot: slotArb,
    email: fc.constantFrom(slotEmail(0), slotEmail(1), slotEmail(2), STRANGER_EMAIL),
  })
  // Half of the access changes grant slot 0 the channel most messages use.
  const setAccessArb: fc.Arbitrary<Companion> = fc.oneof(
    fc.constant({ kind: 'setAccess' as const, bot: 'A' as const, slot: 0, granted: true }),
    fc.record({
      kind: fc.constant('setAccess' as const),
      bot: botArb,
      slot: slotArb,
      granted: fc.boolean(),
    })
  )
  const randomCompanionArb: fc.Arbitrary<Companion> = fc.oneof(
    fc.record({
      kind: fc.constant('codeConfirm' as const),
      slot: slotArb,
      bot: botArb,
      key: keyArb,
    }),
    fc.record({ kind: fc.constant('retire' as const), slot: slotArb }),
    fc.record({ kind: fc.constant('adminUnlink' as const), key: keyArb }),
    fc.record({ kind: fc.constant('userUnlink' as const), key: keyArb }),
    fc.record({ kind: fc.constant('deleteChannel' as const), bot: botArb }),
    // Applies only after a delete of the same channel.
    {
      weight: 8,
      arbitrary: fc.record({ kind: fc.constant('recreateChannel' as const), bot: botArb }),
    },
    fc.record({ kind: fc.constant('createUser' as const), slot: slotArb }),
    changeEmailArb,
    fc.record({ kind: fc.constant('saveSameEmail' as const), slot: slotArb }),
    setAccessArb,
    fc.record({ kind: fc.constant('setGuest' as const), key: keyArb, on: fc.boolean() }),
    fc.record({ kind: fc.constant('setScope' as const), granted: fc.boolean() }),
    fc.record({ kind: fc.constant('providerFails' as const), on: fc.boolean() }),
    fc.record({ kind: fc.constant('advanceDay' as const) }),
    // Applies only while a pause is live.
    fc.record({ kind: fc.constant('endPauses' as const) }),
    fc.record({ kind: fc.constant('rotateToken' as const), bot: botArb })
  )
  // Email and access changes matter only between two messages of one sender in
  // one channel, so both are drawn more often than the other commands.
  const companionArb: fc.Arbitrary<Companion> = fc.oneof(
    { weight: 4, arbitrary: randomCompanionArb },
    { weight: 1, arbitrary: changeEmailArb },
    { weight: 1, arbitrary: setAccessArb }
  )
  const messageArb: fc.Arbitrary<Round['messages'][number]> = fc.oneof(
    { weight: 1, arbitrary: fc.constant({ key: 's1' as const, bot: 'A' as const }) },
    { weight: 1, arbitrary: fc.record({ key: keyArb, bot: botArb }) }
  )
  const roundArb: fc.Arbitrary<Round> = fc
    .record({
      messages: fc.array(messageArb, { maxLength: 2 }),
      companions: fc.array(companionArb, { maxLength: 2 }),
    })
    .filter(round => round.messages.length + round.companions.length > 0)
  const providerEmailArb = fc.constantFrom<string | null>(
    'MEMBER0@fixture.example.test',
    'member1@fixture.example.test',
    'member2@fixture.example.test',
    STRANGER_EMAIL,
    null
  )
  const roundsArb = fc
    .array(roundArb, { minLength: 1, maxLength: 8 })
    .filter(
      rounds =>
        rounds.reduce((sum, round) => sum + round.messages.length + round.companions.length, 0) <=
        12
    )
  // A first lookup that pauses the channel, the end of the pause and of its
  // cause, and two messages: one claims the pause and asks Slack again.
  const firstMessage = { key: 's1' as const, bot: 'A' as const }
  const pausedStartArb = fc.constantFrom<[Companion, Companion[]]>(
    [{ kind: 'providerFails', on: true }, [{ kind: 'providerFails', on: false }]],
    [
      { kind: 'setScope', granted: false },
      [
        { kind: 'setScope', granted: true },
        { kind: 'rotateToken', bot: 'A' },
      ],
    ]
  )
  const pausedRoundsArb: fc.Arbitrary<Round[]> = fc
    .tuple(pausedStartArb, fc.array(roundArb, { maxLength: 4 }))
    .map(([[cause, repairs], rest]) => [
      { messages: [], companions: [cause] },
      { messages: [firstMessage], companions: [] },
      { messages: [], companions: [{ kind: 'endPauses' }, ...repairs] },
      { messages: [firstMessage, firstMessage], companions: [] },
      ...rest,
    ])
  // An administrator removes user 0 from key s1. Slack gives the same address for
  // key s2, which is free, held by user 1, or ended by user 0 before that.
  const confirmOf = (slot: number, key: Key): Round => ({
    messages: [],
    companions: [{ kind: 'codeConfirm', slot, bot: 'A', key }],
  })
  const removedRoundsArb: fc.Arbitrary<Round[]> = fc
    .tuple(
      fc.constantFrom<Round[]>(
        [],
        [confirmOf(1, 's2')],
        [confirmOf(0, 's2'), { messages: [], companions: [{ kind: 'userUnlink', key: 's2' }] }]
      ),
      fc.array(roundArb, { maxLength: 3 })
    )
    .map(([otherKey, rest]) => [
      confirmOf(0, 's1'),
      ...otherKey,
      { messages: [], companions: [{ kind: 'adminUnlink', key: 's1' }] },
      { messages: [{ key: 's2', bot: 'A' }], companions: confirmOf(0, 's2').companions },
      ...rest,
    ])
  const grantsArb = fc.record({ A: fc.subarray([0, 1, 2]), B: fc.subarray([0, 1, 2]) })
  // Many of the scenarios start with a sender whose email matches a user, some
  // with a paused channel and some with a removed user.
  const scenarioArb: fc.Arbitrary<Scenario> = fc.oneof(
    {
      weight: 1,
      arbitrary: fc.record({
        initialSlots: fc.subarray([0, 1, 2]),
        grants: grantsArb,
        providerEmail: fc.record({ s1: providerEmailArb, s2: providerEmailArb }),
        rounds: pausedRoundsArb,
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        initialSlots: fc.constant<number[]>([0, 1]),
        grants: fc.constant<Scenario['grants']>({ A: [0, 1], B: [0, 1] }),
        providerEmail: fc.record({ s1: providerEmailArb, s2: fc.constant(slotEmail(0)) }),
        rounds: removedRoundsArb,
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        initialSlots: fc.subarray([0, 1, 2]),
        grants: grantsArb,
        providerEmail: fc.record({ s1: providerEmailArb, s2: providerEmailArb }),
        rounds: roundsArb,
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        initialSlots: fc.constant<number[]>([0, 1]),
        grants: grantsArb,
        providerEmail: fc.record({
          s1: fc.constant('MEMBER0@fixture.example.test'),
          s2: providerEmailArb,
        }),
        rounds: roundsArb,
      }),
    }
  )

  function seedFor(name: string): number {
    // A fixed default keeps the lane deterministic; MODEL_SEED explores others.
    const seed = process.env.MODEL_SEED ? Number(process.env.MODEL_SEED) : 20261207
    console.log(`[model seed] ${name}: ${seed}`)
    return seed
  }

  it('resolves, code links, unlinks, retires, channel deletes, user events and access changes match the reference model in every scheduled order', async () => {
    const seed = seedFor('resolve command set')
    coverage.clear()
    await fc.assert(
      fc.asyncProperty(scenarioArb, fc.scheduler(), async (scenario, scheduler) => {
        await runScenario(scenario, () => schedulerReleaser(scheduler))
      }),
      { numRuns: SCENARIO_RUNS, seed }
    )
    console.log(`[model coverage] ${JSON.stringify(Object.fromEntries([...coverage].sort()))}`)
    const exercised = [
      'park G',
      'park L',
      'park W',
      'park P',
      'resolve 200',
      'resolve 404 medium_account_not_found',
      'resolve 403 communication_channel_access_denied',
      'resolve 502 email_lookup_failed',
      'resolve 403 lookup_permission_missing',
      'companion codeConfirm',
      'companion retire',
      'companion adminUnlink',
      'companion userUnlink',
      'companion deleteChannel',
      'companion recreateChannel',
      'companion createUser',
      'companion changeEmail',
      'companion saveSameEmail',
      'companion setAccess',
      'companion setGuest',
      'companion advanceDay',
      'companion endPauses',
      'companion rotateToken',
      'paused failed',
      'paused permission_missing',
      'probe ends the pause',
      'auth.test answered from the cache',
      'guest looked up',
      'remembered provider_only',
      'remembered no_user_match',
      'remembered match_denied',
      'remembered match_denied with access now',
      'stale no_user_match',
      'stale match_denied',
      'match of an excluded user',
      'excluded key ended by admin_removal',
      'excluded key ended by user_unlink',
      'code of an excluded user on a held key',
      'code of an excluded user on a free key',
    ]
    expect(exercised.filter(name => !(coverage.get(name)! > 0))).toEqual([])
  }, 900_000)

  it('a lookup that is in flight while a code link and an admin unlink commit links nobody', async () => {
    await runScenario(
      {
        initialSlots: [0, 1],
        grants: { A: [0, 1], B: [0, 1] },
        providerEmail: { s1: 'member0@fixture.example.test', s2: null },
        rounds: [
          {
            messages: [{ key: 's1', bot: 'A' }],
            companions: [
              { kind: 'codeConfirm', slot: 1, bot: 'B', key: 's1' },
              { kind: 'adminUnlink', key: 's1' },
            ],
          },
          { messages: [{ key: 's1', bot: 'A' }], companions: [] },
        ],
      },
      roundIndex =>
        scriptedReleaser(
          roundIndex === 0 ? ['m0:start', 'm0:G', 'c0:start', 'c1:start', 'm0:L'] : []
        )
    )
    // Witness that the lookup ran and the key ended blocked, not unlinked by luck.
    expect(env.usersInfoCalls).toBe(1)
    const { rows } = await pool.query(
      `SELECT origin, disabled_reason FROM external_channel_identities ORDER BY created_at`
    )
    expect(rows).toEqual([{ origin: 'code', disabled_reason: 'admin_removal' }])
  }, 60_000)

  it('two lookups of one sender that are remembered in the opposite order leave the row of one lookup', async () => {
    await runScenario(
      {
        initialSlots: [0],
        grants: { A: [], B: [] },
        providerEmail: { s1: slotEmail(0), s2: null },
        rounds: [
          {
            messages: [
              { key: 's1', bot: 'A' },
              { key: 's1', bot: 'A' },
            ],
            companions: [{ kind: 'changeEmail', slot: 0, email: STRANGER_EMAIL }],
          },
          { messages: [{ key: 's1', bot: 'A' }], companions: [] },
        ],
      },
      roundIndex =>
        scriptedReleaser(
          roundIndex === 0
            ? ['m0:start', 'm0:G', 'm0:L', 'c0:start', 'm1:start', 'm1:G', 'm1:L', 'm1:W', 'm0:W']
            : []
        )
    )
    // The first round looked up twice and ended with the earlier, denied lookup;
    // the email change came after it, so the next message looked up again.
    expect(env.usersInfoCalls).toBe(3)
    const { rows } = await pool.query(
      `SELECT outcome, matched_user_id, attempt_count FROM external_channel_unmatched_senders`
    )
    expect(rows).toEqual([{ outcome: 'no_user_match', matched_user_id: null, attempt_count: 1 }])
  }, 60_000)

  it('a lookup that is remembered after a code link and an unlink of its key keeps the key unlinked', async () => {
    await runScenario(
      {
        initialSlots: [0, 1],
        grants: { A: [1], B: [1] },
        providerEmail: { s1: slotEmail(0), s2: null },
        rounds: [
          {
            messages: [{ key: 's1', bot: 'A' }],
            companions: [
              { kind: 'codeConfirm', slot: 1, bot: 'B', key: 's1' },
              { kind: 'userUnlink', key: 's1' },
            ],
          },
          { messages: [{ key: 's1', bot: 'A' }], companions: [] },
        ],
      },
      roundIndex =>
        scriptedReleaser(
          roundIndex === 0 ? ['m0:start', 'm0:G', 'm0:L', 'c0:start', 'c1:start', 'm0:W'] : []
        )
    )
    // The late write re-created the row the code link had deleted, and the
    // next message stopped at the unlinked key before reading it.
    const { rows } = await pool.query(
      `SELECT outcome, attempt_count FROM external_channel_unmatched_senders`
    )
    expect(rows).toEqual([{ outcome: 'match_denied', attempt_count: 1 }])
    expect(env.usersInfoCalls).toBe(1)
  }, 60_000)

  it('a probe that outlasts its hold leaves the pause a later probe wrote', async () => {
    await runScenario(
      {
        initialSlots: [0],
        grants: { A: [0], B: [0] },
        providerEmail: { s1: null, s2: null },
        rounds: [
          { messages: [], companions: [{ kind: 'providerFails', on: true }] },
          { messages: [{ key: 's1', bot: 'A' }], companions: [{ kind: 'endPauses' }] },
          { messages: [], companions: [{ kind: 'providerFails', on: false }] },
          {
            messages: [
              { key: 's1', bot: 'A' },
              { key: 's2', bot: 'A' },
            ],
            companions: [{ kind: 'endPauses' }, { kind: 'providerFails', on: true }],
          },
        ],
      },
      roundIndex =>
        scriptedReleaser(
          [
            [],
            ['m0:start', 'm0:G', 'm0:L', 'c0:start'],
            [],
            [
              'm0:start',
              'm0:G',
              'c0:start',
              'c1:start',
              'm1:start',
              'm1:G',
              'm1:L',
              'm0:L',
              'm0:W',
            ],
          ][roundIndex]!
        )
    )
    // The first failure, then both probes, asked Slack.
    expect(env.usersInfoCalls).toBe(3)
    const { rows } = await pool.query(
      `SELECT cause, paused_until > now() + interval '30 seconds' AS full_pause
         FROM external_channel_lookup_pauses`
    )
    expect(rows).toEqual([{ cause: 'failed', full_pause: true }])
  }, 60_000)

  it('a code link started for a retired user is refused and writes no identity', async () => {
    await runScenario(
      {
        initialSlots: [0],
        grants: { A: [0], B: [0] },
        providerEmail: { s1: null, s2: null },
        rounds: [
          { messages: [], companions: [{ kind: 'retire', slot: 0 }] },
          { messages: [], companions: [{ kind: 'codeConfirm', slot: 0, bot: 'A', key: 's1' }] },
        ],
      },
      () => scriptedReleaser([])
    )
    const { rows } = await pool.query(`SELECT lifecycle_state FROM users WHERE email = $1`, [
      slotEmail(0),
    ])
    expect(rows).toEqual([{ lifecycle_state: 'retired' }])
    expect((await pool.query(`SELECT 1 FROM external_channel_identities`)).rowCount).toBe(0)
  }, 60_000)

  // -------------------------------------------------------------------------
  // Two pool clients.

  async function lockWaiterOrDone(done: Promise<unknown>): Promise<'waiting' | 'done'> {
    let settled = false
    done.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    const deadline = Date.now() + 10_000
    for (;;) {
      await flushTicks()
      if (settled) return 'done'
      const { rows } = await adminPool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE NOT l.granted AND a.datname = $1`,
        [database]
      )
      if (rows[0]!.n > 0) return 'waiting'
      if (Date.now() > deadline) throw new Error('two_client_lock_wait_timeout')
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }

  function installLockHooks(): void {
    const hook = (phase: 'before' | 'after') => (text: string) => {
      const park = lockStore.getStore()?.park
      if (!park || park.hit || park.phase !== phase || !park.pattern.test(text)) return undefined
      park.hit = true
      park.reached.resolve()
      return park.release.promise
    }
    testState.beforeQuery = hook('before')
    testState.afterQuery = hook('after')
  }

  function runWith<T>(park: ParkPoint | null, work: () => Promise<T>): Promise<T> {
    return lockStore.run({ park }, work)
  }

  async function settle<T>(promise: Promise<T>) {
    try {
      return { ok: true as const, value: await promise }
    } catch (error) {
      return { ok: false as const, error }
    }
  }

  function sqlState(outcome: { ok: false; error: unknown } | { ok: true }): string | null {
    return outcome.ok ? null : ((outcome.error as { code?: string })?.code ?? 'thrown')
  }

  async function singleUserFixture(grants: Bot[]) {
    await resetChannelIdentityModel(pool)
    env.channels = new Set<Bot>(['A', 'B'])
    const userId = randomUUID()
    await insertUser(userId, slotEmail(0))
    env.userIds = new Map([[0, userId]])
    env.grants = {
      A: new Set(grants.includes('A') ? [0] : []),
      B: new Set(grants.includes('B') ? [0] : []),
    }
    return userId
  }

  it('a code confirm and a retire of one user on separate clients serialize in both orders without a deadlock', async () => {
    const seed = seedFor('confirm against retire')
    installLockHooks()
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom<'confirm holds the session' | 'retire holds the user'>(
            'confirm holds the session',
            'retire holds the user'
          ),
          botArb,
          keyArb,
          async (order, bot, key) => {
            const userId = await singleUserFixture(['A', 'B'])
            const session = await createMediumLinkSession({
              userId,
              medium: 'slack',
              providerWorkspaceId: WORKSPACE,
              communicationChannelRef: ref(bot),
            })
            const confirm = () =>
              confirmMediumLinkSessionFromReader({
                nonce: session.nonce,
                identity: {
                  medium: 'slack',
                  providerUserId: PROVIDER_USER[key],
                  providerWorkspaceId: WORKSPACE,
                  providerChannelId: conversation(key, bot),
                  communicationChannelRef: ref(bot),
                },
                adapter: slackChannelMediumAdapter,
              })
            let confirmResult: Awaited<ReturnType<typeof confirm>> | null = null
            let witness: 'waiting' | 'done'
            let confirmOutcome: { ok: true } | { ok: false; error: unknown }
            let retireOutcome: { ok: true } | { ok: false; error: unknown }
            if (order === 'confirm holds the session') {
              const park = parkPoint(
                /FROM workflow_approval_medium_challenges[\s\S]*FOR UPDATE/,
                'after'
              )
              const confirming = settle(runWith(park, confirm))
              await withTimeout(park.reached.promise, 10_000, 'confirm_park_not_reached')
              const retiring = settle(runWith(null, () => retire(userId)))
              witness = await lockWaiterOrDone(retiring)
              park.release.resolve()
              const c = await confirming
              const r = await retiring
              confirmResult = c.ok ? c.value : null
              confirmOutcome = c.ok ? { ok: true } : c
              retireOutcome = r.ok ? { ok: true } : r
            } else {
              const park = parkPoint(/FROM users\s+WHERE id = \$1::uuid\s+FOR UPDATE/, 'after')
              const retiring = settle(runWith(park, () => retire(userId)))
              await withTimeout(park.reached.promise, 10_000, 'retire_park_not_reached')
              const confirming = settle(runWith(null, confirm))
              witness = await lockWaiterOrDone(confirming)
              park.release.resolve()
              const r = await retiring
              const c = await confirming
              confirmResult = c.ok ? c.value : null
              confirmOutcome = c.ok ? { ok: true } : c
              retireOutcome = r.ok ? { ok: true } : r
            }
            // The second client had to wait for the first: the locks met.
            expect(witness).toBe('waiting')
            expect([sqlState(confirmOutcome), sqlState(retireOutcome)]).toEqual([null, null])
            const identities = await pool.query(
              `SELECT origin, disabled_reason, disabled_at IS NULL AS active
                 FROM external_channel_identities`
            )
            const user = await pool.query(`SELECT lifecycle_state FROM users WHERE id = $1`, [
              userId,
            ])
            expect(user.rows).toEqual([{ lifecycle_state: 'retired' }])
            if (order === 'confirm holds the session') {
              expect(confirmResult?.ok).toBe(true)
              expect(identities.rows).toEqual([
                { origin: 'code', disabled_reason: 'retire', active: false },
              ])
            } else {
              expect(confirmResult).toEqual({ ok: false, error: 'link_session_not_found' })
              expect(identities.rows).toEqual([])
            }
            expect(await identityInvariantViolations()).toEqual([])
          }
        ),
        { numRuns: NUM_RUNS, seed }
      )
    } finally {
      testState.beforeQuery = null
      testState.afterQuery = null
    }
  }, 900_000)

  type Disabler = 'admin unlink' | 'user unlink' | 'retire'
  const disablerArb = fc.constantFrom<Disabler>('admin unlink', 'user unlink', 'retire')
  const EXPECTED_REASON: Record<Disabler, DisableReason> = {
    'admin unlink': 'admin_removal',
    'user unlink': 'user_unlink',
    retire: 'retire',
  }

  async function identityFixture(userId: string, key: Key, otherBot: Bot) {
    const identity = await pool.query<{ id: string }>(
      `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, email_checked_at)
       VALUES ($1, 'slack', $2, $3, 'email', now()) RETURNING id`,
      [userId, WORKSPACE, PROVIDER_USER[key]]
    )
    const account = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_medium_accounts
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
          communication_channel_ref, verified_at, projected)
       VALUES ($1, 'slack', $2, $3, $4, $5, now(), true) RETURNING id`,
      [userId, PROVIDER_USER[key], WORKSPACE, conversation(key, otherBot), ref(otherBot)]
    )
    return { identityId: identity.rows[0]!.id, accountId: account.rows[0]!.id }
  }

  function runDisabler(
    disabler: Disabler,
    userId: string,
    ids: { identityId: string; accountId: string }
  ): Promise<unknown> {
    if (disabler === 'admin unlink') {
      return disableVerifiedMediumAccount({
        userId,
        accountId: ids.accountId,
        removedBy: 'admin-fixture',
      })
    }
    if (disabler === 'user unlink') {
      return disableVerifiedMediumAccountWithTelegramAssociations({
        gateway,
        userId,
        accountId: ids.accountId,
      })
    }
    return retire(userId)
  }

  it('an account projection racing a key disable leaves no active row without an active identity', async () => {
    const seed = seedFor('projection against disablers')
    installLockHooks()
    try {
      await fc.assert(
        fc.asyncProperty(disablerArb, botArb, keyArb, async (disabler, bot, key) => {
          const otherBot: Bot = bot === 'A' ? 'B' : 'A'
          const userId = await singleUserFixture(['A', 'B'])
          const ids = await identityFixture(userId, key, otherBot)
          // Hold the projection between its identity read and its insert.
          const park = parkPoint(
            /INSERT INTO workflow_approval_medium_accounts[\s\S]*now\(\), true\)/,
            'before'
          )
          const resolving = settle(runWith(park, () => resolve(key, bot)))
          await withTimeout(park.reached.promise, 10_000, 'projection_park_not_reached')
          const disabling = settle(runWith(null, () => runDisabler(disabler, userId, ids)))
          const witness = await lockWaiterOrDone(disabling)
          park.release.resolve()
          const resolved = await resolving
          const disabled = await disabling
          expect(witness).toBe('waiting')
          expect(resolved).toEqual({ ok: true, value: { ok: true, userId } })
          expect(disabled.ok).toBe(true)
          const accounts = await pool.query(
            `SELECT communication_channel_ref, disabled_at IS NULL AS active
               FROM workflow_approval_medium_accounts ORDER BY communication_channel_ref`
          )
          expect(accounts.rows).toEqual(
            [ref('A'), ref('B')].map(r => ({ communication_channel_ref: r, active: false }))
          )
          const identities = await pool.query(
            `SELECT disabled_reason FROM external_channel_identities`
          )
          expect(identities.rows).toEqual([{ disabled_reason: EXPECTED_REASON[disabler] }])
          expect(await identityInvariantViolations()).toEqual([])
        }),
        { numRuns: NUM_RUNS, seed }
      )
    } finally {
      testState.beforeQuery = null
      testState.afterQuery = null
    }
  }, 900_000)

  it('the decision predicate accepts only when its decision commits before a key disable', async () => {
    const seed = seedFor('decision predicate against disablers')
    await fc.assert(
      fc.asyncProperty(
        disablerArb,
        keyArb,
        fc.constantFrom<'decide first' | 'disable first'>('decide first', 'disable first'),
        async (disabler, key, order) => {
          const userId = await singleUserFixture(['A', 'B'])
          const ids = await identityFixture(userId, key, 'B')
          const approval = await pool.query<{ id: string }>(
            `INSERT INTO workflow_approval_requests
               (recipe_namespace, recipe_name, expires_at, status, target_user_id, payload,
                idempotency_key)
             VALUES ('sandbox-recipes', 'recipe', now() + interval '1 hour', 'pending', $1, $2, $3)
             RETURNING id`,
            [
              userId,
              JSON.stringify({
                metadata: {
                  workflowTrigger: {
                    providerBinding: {
                      medium: 'slack',
                      providerWorkspaceId: WORKSPACE,
                      providerChannelId: conversation(key, 'A'),
                      communicationChannelRef: ref('A'),
                    },
                  },
                },
              }),
              `model-decision-${randomUUID()}`,
            ]
          )
          const events: string[] = []
          const decide = async (holdRead: Deferred | null, reached: Deferred | null) => {
            const client = await pool.connect()
            try {
              await client.query('BEGIN')
              const heldGateway = {
                async getResource(plural: string, name: string, namespace: string) {
                  const value = await gatewayDouble.getResource(plural, name, namespace)
                  if (holdRead && reached) {
                    reached.resolve()
                    await holdRead.promise
                  }
                  return value
                },
              } as unknown as K8sGateway
              const match = await matchButtonDecisionIdentity({
                db: client,
                approvalRequestId: approval.rows[0]!.id,
                providerUserId: PROVIDER_USER[key],
                providerWorkspaceId: WORKSPACE,
                channelAlias: createHash('sha256').update(ref('A')).digest('hex').slice(0, 16),
                gateway: heldGateway,
                lockIdentity: true,
                allowedHostRefs: [HOST],
                adapter: slackChannelMediumAdapter,
              })
              await client.query('COMMIT')
              events.push('decision committed')
              return match
            } catch (error) {
              await client.query('ROLLBACK')
              throw error
            } finally {
              client.release()
            }
          }
          const disable = async () => {
            const result = await runDisabler(disabler, userId, ids)
            events.push('disable committed')
            return result
          }
          if (order === 'disable first') {
            await disable()
            const match = await decide(null, null)
            expect(match).toEqual({ status: 'refused', reason: 'account_not_verified' })
            expect(events).toEqual(['disable committed', 'decision committed'])
          } else {
            const hold = deferred()
            const reached = deferred()
            const deciding = decide(hold, reached)
            await withTimeout(reached.promise, 10_000, 'decision_park_not_reached')
            const disabling = disable()
            const witness = await lockWaiterOrDone(disabling)
            hold.resolve()
            const match = await deciding
            await disabling
            expect(witness).toBe('waiting')
            expect(match).toEqual({ status: 'accepted', userId })
            expect(events).toEqual(['decision committed', 'disable committed'])
          }
          const identities = await pool.query(
            `SELECT disabled_reason FROM external_channel_identities`
          )
          expect(identities.rows).toEqual([{ disabled_reason: EXPECTED_REASON[disabler] }])
        }
      ),
      { numRuns: NUM_RUNS, seed }
    )
  }, 900_000)

  it('two delivery claims in flight on separate clients never return one delivery twice, and only to active identities', async () => {
    const seed = seedFor('two claims in flight')
    const hostRef = 'sandbox-recipes/caller-model'
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          linked: fc.subarray([0, 1, 2], { minLength: 1 }),
          retired: fc.option(fc.constantFrom(0, 1, 2), { nil: null }),
          audience: fc.constantFrom<'user' | 'team'>('user', 'team'),
          deliveries: fc.integer({ min: 1, max: 4 }),
          limitA: fc.integer({ min: 1, max: 3 }),
          limitB: fc.integer({ min: 1, max: 4 }),
        }),
        async ({ linked, retired, audience, deliveries, limitA, limitB }) => {
          await resetChannelIdentityModel(pool)
          const members: string[] = []
          for (const slot of [0, 1, 2]) {
            const id = randomUUID()
            await insertUser(id, slotEmail(slot))
            members.push(id)
          }
          const accountOf = (slot: number) => `U0MEMBER${slot}`
          // Link through the real code confirm, oldest first.
          for (const slot of linked) {
            const session = await createMediumLinkSession({
              userId: members[slot]!,
              medium: 'slack',
              providerWorkspaceId: WORKSPACE,
              communicationChannelRef: ref('A'),
            })
            const linkedResult = await confirmMediumLinkSessionFromReader({
              nonce: session.nonce,
              identity: {
                medium: 'slack',
                providerUserId: accountOf(slot),
                providerWorkspaceId: WORKSPACE,
                providerChannelId: `D0MEMBER${slot}`,
                communicationChannelRef: ref('A'),
              },
              adapter: slackChannelMediumAdapter,
            })
            expect(linkedResult.ok).toBe(true)
          }
          if (retired !== null) await retire(members[retired]!)
          const activeLinked = linked.filter(slot => slot !== retired)
          const team = await pool.query<{ id: string }>(
            `INSERT INTO teams (name) VALUES ($1) RETURNING id`,
            [`model-team-${randomUUID()}`]
          )
          for (const id of members) {
            await pool.query(
              `INSERT INTO team_members (team_id, user_id, role, status) VALUES ($1, $2, 'member', 'active')`,
              [team.rows[0]!.id, id]
            )
          }
          const audienceValue =
            audience === 'team' ? { teamId: team.rows[0]!.id } : { userId: members[linked[0]!]! }
          const binding = {
            medium: 'slack',
            providerChannelId: 'C0MODELCHANNEL',
            providerWorkspaceId: WORKSPACE,
            communicationChannelRef: ref('A'),
          }
          const queued: string[] = []
          for (let i = 0; i < deliveries; i += 1) {
            const request = await pool.query<{ id: string }>(
              `INSERT INTO workflow_approval_requests
                 (recipe_namespace, recipe_name, expires_at, status, target_user_id, target_team_id,
                  payload, idempotency_key)
               VALUES ('sandbox-recipes', 'recipe', now() + interval '1 hour', 'pending', $1, $2, $3, $4)
               RETURNING id`,
              [
                'userId' in audienceValue ? audienceValue.userId : null,
                'teamId' in audienceValue ? audienceValue.teamId : null,
                JSON.stringify({ metadata: { workflowTrigger: { providerBinding: binding } } }),
                `model-claim-${randomUUID()}`,
              ]
            )
            await pool.query(
              `INSERT INTO workflow_approval_trigger_intents
                 (approval_request_id, trigger_namespace, trigger_name, trigger_caller_key)
               VALUES ($1, 'sandbox-recipes', 'recipe', $2)`,
              [request.rows[0]!.id, hostRef]
            )
            const delivery = await pool.query<{ id: string }>(
              `INSERT INTO notification_deliveries (event_type, dedupe_key, audience, payload, status)
               VALUES ('approval.requested', $1, $2, $3, 'queued') RETURNING id`,
              [
                `model-dedupe-${randomUUID()}`,
                JSON.stringify(audienceValue),
                JSON.stringify({
                  approvalRequestId: request.rows[0]!.id,
                  metadata: { workflowTrigger: { providerBinding: binding } },
                }),
              ]
            )
            queued.push(delivery.rows[0]!.id)
          }
          const poll = {
            medium: 'slack',
            communicationChannelRef: ref('A'),
            providerWorkspaceId: WORKSPACE,
            hostRef,
            adapter: slackChannelMediumAdapter,
          }
          const clientA = await pool.connect()
          let first: Awaited<ReturnType<typeof claimNotificationDeliveries>>
          let second: Awaited<ReturnType<typeof claimNotificationDeliveries>>
          let witness: 'waiting' | 'done'
          try {
            await clientA.query('BEGIN')
            first = await claimNotificationDeliveries({ ...poll, limit: limitA, db: clientA })
            const claimingB = claimNotificationDeliveries({ ...poll, limit: limitB })
            witness = await lockWaiterOrDone(claimingB)
            await clientA.query('COMMIT')
            second = await claimingB
          } catch (error) {
            await clientA.query('ROLLBACK')
            throw error
          } finally {
            clientA.release()
          }
          // The expected recipient: the user audience's own key, or the team's
          // oldest active identity; nobody when no audience member is linked.
          const recipients =
            audience === 'team' ? activeLinked : activeLinked.filter(slot => slot === linked[0])
          const claimable = recipients.length > 0 ? deliveries : 0
          const expectedFirst = Math.min(limitA, claimable)
          const expectedSecond = Math.min(limitB, claimable - expectedFirst)
          // Witness: the second claim ran to completion beside the held first one.
          expect(witness).toBe('done')
          expect([first.length, second.length]).toEqual([expectedFirst, expectedSecond])
          const ids = [...first, ...second].map(row => row.id)
          expect(new Set(ids).size).toBe(ids.length)
          for (const id of ids) expect(queued).toContain(id)
          const expectedUser = recipients.length > 0 ? accountOf(recipients[0]!) : null
          for (const row of [...first, ...second]) expect(row.providerUserId).toBe(expectedUser)
        }
      ),
      { numRuns: NUM_RUNS, seed }
    )
  }, 900_000)
})

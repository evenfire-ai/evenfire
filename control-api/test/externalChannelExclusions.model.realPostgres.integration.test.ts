import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import fc from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, withTransaction } from '../src/db.js'
import { createUserApprovalRequestsRoutes } from '../src/routes/mcp-host/user-approval-requests.routes.js'
import { grantAgentAdditively } from '../src/services/directory/agentGrantAdditive.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import {
  excludeMember,
  listExclusions,
  revertExclusion,
} from '../src/services/externalChannelExclusionService.js'
import type { ExternalChannelExclusionScope } from '../src/services/externalChannelExclusions.js'
import { disableIdentityByIdForUser } from '../src/services/externalChannelIdentityRevocationService.js'
import {
  disableCommunicationChannelAccounts,
  resolveExternalChannelSender,
} from '../src/services/externalChannelIdentityService.js'
import { externalChannelMediumAdapterFor } from '../src/services/externalChannelMediumAdapters.js'
import { DirectRunAttributionBindingService } from '../src/services/tracing/directRunAttributionBindingService.js'
import { disableVerifiedMediumAccount } from '../src/services/workflowApprovalMediumIdentityService.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { resolveSlackCommunicationChannelTarget } from '../src/services/workflowApprovalMediumSlackVerificationService.js'
import { resolveTeamsCommunicationChannelTarget } from '../src/services/workflowApprovalMediumTeamsVerificationService.js'
import { confirmTelegramProviderEventChallenge } from '../src/services/workflowApprovalMediumTelegramProviderEventService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import {
  createTelegramProviderEventChallenge,
  listTelegramApprovalTargets,
} from '../src/services/workflowApprovalMediumTelegramVerificationService.js'
import { issueMcpHostControlJwt } from '../src/utils/auth/mcpHostJwtToken.js'
import {
  HOST,
  NAMESPACE,
  OTHER_WORKSPACE,
  SLACK,
  SLACK_ELSEWHERE,
  SLACK_ROOT,
  TEAMS,
  TELEGRAM,
  TELEGRAM_GROUP,
  TENANT,
  WORKSPACE,
  startExclusionCluster,
  stubExclusionProviders,
} from './helpers/externalChannelExclusionCluster.js'
import {
  type ExclusionDatabase,
  createExclusionDatabase,
} from './helpers/externalChannelExclusionScenario.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { resetChannelIdentityModel } from './helpers/resetChannelIdentityModel.js'
import type { TeamsGatewayFake } from './helpers/teamsIdentityFakes.js'
import { TEAMS_FIXTURE } from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// Model-based test of the exclusions on real PostgreSQL. fast-check drives two
// members through messages, link codes, removals, exclusions, reverts,
// retirements and grants, over two Slack workspaces, one Teams tenant and
// Telegram. A small reference model predicts each answer and the rows at rest.
//
// A `pair` command runs two of those at the same time. Every statement of both
// waits for the fast-check scheduler, which picks the one that goes next, so
// their transactions interleave. The answers and the rows must be those of one
// of the two orders in which the pair could have run one after the other, with
// the one known exception of `sharedTelegramRace`.

type Gate = <T>(run: () => Promise<T>) => Promise<T>

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  /** Set while a pair runs: the statements of its two sides pass through it. */
  gate: null as null | (() => Gate | undefined),
}))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const gated =
    (target: { query: (...args: unknown[]) => Promise<unknown> }) =>
    (...args: unknown[]) => {
      const gate = testState.gate?.()
      return gate ? gate(() => target.query(...args)) : target.query(...args)
    }
  const wrap = (target: object, connect?: () => Promise<unknown>): unknown =>
    new Proxy(target, {
      get(_target, property) {
        if (property === 'query') return gated(target as Parameters<typeof gated>[0])
        if (property === 'connect' && connect) return connect
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = testState.databasePool as Pool | null
        if (!target) throw new Error('realpg_test_database_pool_not_bound')
        const wrapped = wrap(target, async () => wrap(await target.connect())) as Pool
        return Reflect.get(wrapped, property)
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

const NUM_RUNS = Number(process.env.MODEL_RUNS ?? 200)
const DEFAULT_SEED = 20261223
const MAX_COMMANDS = 30
const CODES_PER_MEMBER = 6

// ---------------------------------------------------------------------------
// The world of the model.

type MemberIndex = 0 | 1
const MEMBERS: MemberIndex[] = [0, 1]

type ScopeName = 'all' | 'workspace' | 'otherWorkspace' | 'tenant' | 'telegram'
const SCOPES: Record<ScopeName, ExternalChannelExclusionScope> = {
  all: { kind: 'all_channels' },
  workspace: { kind: 'slack_workspace', providerScopeId: WORKSPACE },
  otherWorkspace: { kind: 'slack_workspace', providerScopeId: OTHER_WORKSPACE },
  tenant: { kind: 'teams_tenant', providerScopeId: TENANT },
  telegram: { kind: 'telegram' },
}
const SCOPE_NAMES = Object.keys(SCOPES) as ScopeName[]

/** Three provider accounts; the first is used in both Slack workspaces. */
const KEYS = [
  { medium: 'slack', scope: 'workspace', scopeId: WORKSPACE, account: 'U0MODELA', channel: SLACK },
  { medium: 'slack', scope: 'workspace', scopeId: WORKSPACE, account: 'U0MODELB', channel: SLACK },
  {
    medium: 'slack',
    scope: 'otherWorkspace',
    scopeId: OTHER_WORKSPACE,
    account: 'U0MODELA',
    channel: SLACK_ELSEWHERE,
  },
  {
    medium: 'teams',
    scope: 'tenant',
    scopeId: TENANT,
    account: 'aaaaaaaa-0000-4000-8000-00000000000a',
    channel: TEAMS,
  },
] as const satisfies ReadonlyArray<{
  medium: 'slack' | 'teams'
  scope: ScopeName
  scopeId: string
  account: string
  channel: string
}>
const ACCOUNTS = [...new Set(KEYS.map(key => key.account))]

/** Two Telegram accounts, each in its private chat and in one group. */
const TELEGRAM_ACCOUNTS = ['700000001', '700000002']
type Conversation = 'private' | 'group'
const conversationId = (account: number, conversation: Conversation) =>
  conversation === 'group' ? TELEGRAM_GROUP : TELEGRAM_ACCOUNTS[account]!

type EndReason = 'admin_removal' | 'user_unlink' | 'retire'

/** Plain data, so that a pair can try both orders on copies. */
type Model = {
  clock: number
  members: Array<{ active: boolean; direct: boolean; team: boolean }>
  /** The member whose email the provider reports for each account, or nobody. */
  emailOwners: Record<string, MemberIndex | null>
  /**
   * The keys whose last lookup matched a member without access. The service
   * remembers it, and answers the same after the member is retired.
   */
  deniedMatches: number[]
  /**
   * Of those, the ones denied while an exclusion was being recorded. When the
   * link itself is refused, nothing is written, not even what the lookup found.
   */
  maybeRemembered: number[]
  identities: Array<{
    member: MemberIndex
    key: number
    origin: 'email' | 'code'
    ended: { reason: EndReason; at: number } | null
  }>
  exclusions: Array<{ member: MemberIndex; scope: ScopeName; revertedAt: number | null }>
  telegram: Array<{
    member: MemberIndex
    account: number
    conversation: Conversation
    active: boolean
  }>
}

type Single =
  | { kind: 'message'; key: number }
  | { kind: 'telegramMessage'; account: number; conversation: Conversation }
  | { kind: 'codeConfirm'; member: MemberIndex; key: number }
  | {
      kind: 'telegramConfirm'
      member: MemberIndex
      account: number
      conversation: Conversation
    }
  | { kind: 'remove'; member: MemberIndex; key: number }
  | {
      kind: 'removeTelegram'
      member: MemberIndex
      account: number
      conversation: Conversation
    }
  | { kind: 'exclude'; member: MemberIndex; scope: ScopeName }
  | { kind: 'revert'; member: MemberIndex; scope: ScopeName }
  | { kind: 'unlink'; member: MemberIndex; key: number }
  | {
      kind: 'dropTelegram'
      member: MemberIndex
      account: number
      conversation: Conversation
    }
  | { kind: 'retire'; member: MemberIndex }
  | { kind: 'restore'; member: MemberIndex }
  | { kind: 'grantEveryone' }
  | { kind: 'revokeAgent'; member: MemberIndex }
  | { kind: 'teamChange'; member: MemberIndex }
  | { kind: 'deleteChannel'; channel: string }

const OK = 'ok'
const NOTHING = 'nothing to do'
const DENIED = '403 communication_channel_access_denied'
const NOT_LINKED = '404 medium_account_not_found'
const answeredAs = (member: number) => `200 member ${member}`

// ---------------------------------------------------------------------------
// The reference model.

const coversScope = (exclusion: ScopeName, receiving: ScopeName) =>
  exclusion === 'all' || exclusion === receiving

const isCovered = (m: Model, member: MemberIndex, receiving: ScopeName) =>
  m.exclusions.some(
    item => item.member === member && item.revertedAt === null && coversScope(item.scope, receiving)
  )

const hasAccess = (m: Model, member: MemberIndex) => {
  const { active, direct, team } = m.members[member]!
  return active && (direct || team)
}

const activeIdentity = (m: Model, key: number) =>
  m.identities.find(item => item.key === key && item.ended === null)

/** A removal by an administrator that no later revert has lifted. */
const isStanding = (m: Model, { member, key, ended }: Model['identities'][number]) =>
  ended?.reason === 'admin_removal' &&
  !m.exclusions.some(
    item =>
      item.member === member &&
      item.revertedAt !== null &&
      item.revertedAt >= ended.at &&
      coversScope(item.scope, KEYS[key]!.scope)
  )

function isExcludedKey(m: Model, key: number): boolean {
  const ended = m.identities.filter(item => item.key === key && item.ended !== null)
  const last = ended.sort((a, b) => b.ended!.at - a.ended!.at)[0]
  return (
    activeIdentity(m, key) === undefined &&
    last !== undefined &&
    (isCovered(m, last.member, KEYS[key]!.scope) || isStanding(m, last))
  )
}

const isEmailBlocked = (m: Model, key: number) =>
  m.identities.some(
    item =>
      item.key === key &&
      item.ended !== null &&
      (item.ended.reason !== 'admin_removal' || isStanding(m, item))
  )

/** Any row counts, active or not. */
const isExcludedTelegram = (m: Model, account: number) =>
  m.telegram.some(row => row.account === account && isCovered(m, row.member, 'telegram'))

/** Records the exclusion, or keeps the active one, and ends every link in its scope. */
function exclude(m: Model, member: MemberIndex, scope: ScopeName): string {
  const kept = m.exclusions.some(
    item => item.member === member && item.scope === scope && item.revertedAt === null
  )
  if (!kept) m.exclusions.push({ member, scope, revertedAt: null })
  for (const item of m.identities) {
    if (item.member === member && !item.ended && coversScope(scope, KEYS[item.key]!.scope)) {
      item.ended = { reason: 'admin_removal', at: m.clock }
    }
  }
  if (coversScope(scope, 'telegram')) {
    // Also the rows other members have on an account this member ever linked.
    const accounts = m.telegram.filter(row => row.member === member).map(row => row.account)
    for (const row of m.telegram) if (accounts.includes(row.account)) row.active = false
  }
  return kept ? 'kept' : 'created'
}

/** The answer of the command, after which `m` is the state it leaves. */
function step(m: Model, command: Single): string {
  m.clock += 1
  const telegramRow = (member: MemberIndex, account: number, conversation: Conversation) =>
    m.telegram.find(
      row => row.member === member && row.account === account && row.conversation === conversation
    )
  switch (command.kind) {
    case 'message': {
      const { scope, account } = KEYS[command.key]!
      const holder = activeIdentity(m, command.key)
      if (holder) return hasAccess(m, holder.member) ? answeredAs(holder.member) : DENIED
      if (isExcludedKey(m, command.key)) return DENIED
      if (isEmailBlocked(m, command.key)) return NOT_LINKED
      const owner = m.emailOwners[account]!
      if (owner === null) return NOT_LINKED
      if (!m.members[owner]!.active) {
        if (m.maybeRemembered.includes(command.key)) return `${DENIED} or ${NOT_LINKED}`
        return m.deniedMatches.includes(command.key) ? DENIED : NOT_LINKED
      }
      if (isCovered(m, owner, scope) || !hasAccess(m, owner)) {
        m.deniedMatches.push(command.key)
        m.maybeRemembered = m.maybeRemembered.filter(key => key !== command.key)
        return DENIED
      }
      m.deniedMatches = m.deniedMatches.filter(key => key !== command.key)
      m.identities.push({ member: owner, key: command.key, origin: 'email', ended: null })
      return answeredAs(owner)
    }
    case 'telegramMessage': {
      const rows = m.telegram.filter(
        row =>
          row.account === command.account &&
          row.active &&
          (command.conversation === 'group' || row.conversation === 'private')
      )
      if (rows.length === 0) return isExcludedTelegram(m, command.account) ? DENIED : NOT_LINKED
      // In a group any active row of the account answers, and which one is not
      // defined when two members have one.
      const answers = rows.map(row => (hasAccess(m, row.member) ? answeredAs(row.member) : DENIED))
      return [...new Set(answers)].sort().join(' or ')
    }
    case 'codeConfirm': {
      const { medium, scope } = KEYS[command.key]!
      const refused = `${medium}_target_not_found`
      if (!hasAccess(m, command.member) || isCovered(m, command.member, scope)) return refused
      const holder = activeIdentity(m, command.key)
      if (holder) {
        if (holder.member !== command.member) return 'medium_identity_already_bound'
        holder.origin = 'code'
        return OK
      }
      if (isExcludedKey(m, command.key)) return refused
      const own = m.identities.find(
        item =>
          item.key === command.key &&
          item.member === command.member &&
          item.ended?.reason === 'user_unlink'
      )
      m.deniedMatches = m.deniedMatches.filter(key => key !== command.key)
      if (own) Object.assign(own, { origin: 'code', ended: null })
      else m.identities.push({ ...command, origin: 'code', ended: null })
      return OK
    }
    case 'telegramConfirm': {
      const { member, account, conversation } = command
      if (!hasAccess(m, member)) return 'telegram_target_not_found'
      if (isCovered(m, member, 'telegram') || isExcludedTelegram(m, account)) {
        return 'telegram_target_not_found'
      }
      const other = m.telegram.some(
        row =>
          row.member !== member &&
          row.account === account &&
          row.conversation === conversation &&
          row.active
      )
      if (other) return 'telegram_identity_already_verified'
      const own = telegramRow(member, account, conversation)
      if (own) own.active = true
      else m.telegram.push({ member, account, conversation, active: true })
      return OK
    }
    case 'remove': {
      if (activeIdentity(m, command.key)?.member !== command.member) return NOTHING
      exclude(m, command.member, KEYS[command.key]!.scope)
      return OK
    }
    case 'removeTelegram': {
      if (!telegramRow(command.member, command.account, command.conversation)?.active) {
        return NOTHING
      }
      exclude(m, command.member, 'telegram')
      return OK
    }
    case 'exclude':
      return exclude(m, command.member, command.scope)
    case 'revert': {
      const record = m.exclusions.find(
        item =>
          item.member === command.member && item.scope === command.scope && item.revertedAt === null
      )
      if (!record) return NOTHING
      record.revertedAt = m.clock
      return OK
    }
    case 'unlink': {
      const holder = activeIdentity(m, command.key)
      if (holder?.member !== command.member) return NOTHING
      holder.ended = { reason: 'user_unlink', at: m.clock }
      return OK
    }
    case 'dropTelegram': {
      const row = telegramRow(command.member, command.account, command.conversation)
      if (!row) return NOTHING
      if (row.active) row.active = false
      else m.telegram.splice(m.telegram.indexOf(row), 1)
      return OK
    }
    case 'retire': {
      const member = m.members[command.member]!
      if (!member.active) return NOTHING
      member.active = false
      for (const item of m.identities) {
        if (item.member === command.member && !item.ended) {
          item.ended = { reason: 'retire', at: m.clock }
        }
      }
      for (const row of m.telegram) if (row.member === command.member) row.active = false
      return OK
    }
    case 'restore': {
      if (m.members[command.member]!.active) return NOTHING
      m.members[command.member] = { active: true, direct: false, team: false }
      m.deniedMatches = []
      m.maybeRemembered = []
      return OK
    }
    case 'grantEveryone':
      for (const member of m.members) if (member.active) member.direct = true
      return OK
    case 'revokeAgent':
      m.members[command.member]!.direct = false
      return OK
    case 'teamChange': {
      const member = m.members[command.member]!
      if (!member.active) return NOTHING
      member.team = !member.team
      return OK
    }
    case 'deleteChannel':
      // The identities stay; a Telegram link is only its row.
      if (command.channel === TELEGRAM) for (const row of m.telegram) row.active = false
      m.deniedMatches = m.deniedMatches.filter(key => KEYS[key]!.channel !== command.channel)
      return OK
  }
}

/** The scopes the member is excluded from, in a fixed order. */
const activeScopes = (m: Model, member: MemberIndex) =>
  SCOPE_NAMES.filter(scope =>
    m.exclusions.some(
      item => item.member === member && item.scope === scope && item.revertedAt === null
    )
  )

/** Turns the end of a link, or a revert, to one that exists when there is one. */
function aim(m: Model, command: Single): Single {
  switch (command.kind) {
    case 'remove':
    case 'unlink':
      return { ...command, member: activeIdentity(m, command.key)?.member ?? command.member }
    case 'removeTelegram':
    case 'dropTelegram': {
      const rows = m.telegram.filter(row => row.active || command.kind === 'dropTelegram')
      const row = rows.find(item => item.account === command.account) ?? rows[0]
      if (!row) return command
      const { member, account, conversation } = row
      return { ...command, member, account, conversation }
    }
    case 'revert': {
      const active = activeScopes(m, command.member)
      if (active.length === 0 || active.includes(command.scope)) return command
      return { ...command, scope: active[SCOPE_NAMES.indexOf(command.scope) % active.length]! }
    }
    default:
      return command
  }
}

/**
 * The one outcome of a pair that neither order gives. Telegram has no lock per
 * account, so a member can confirm a code from an account at the instant the
 * exclusion of another member who linked it ends its rows. Both succeed.
 */
function sharedTelegramRace(m: Model, first: Single, second: Single) {
  if (second.kind !== 'telegramConfirm' || !('member' in first)) return null
  if (first.member === second.member) return null
  const model = structuredClone(m)
  if (step(structuredClone(m), second) !== OK) return null
  const ended = step(model, first)
  if (step(structuredClone(model), second) !== 'telegram_target_not_found') return null
  const { member, account, conversation } = second
  const own = model.telegram.find(
    row => row.member === member && row.account === account && row.conversation === conversation
  )
  if (own) own.active = true
  else model.telegram.push({ member, account, conversation, active: true })
  return { model, outcome: { answers: [ended, OK], state: stateOf(model) } }
}

/** What the rows of the database say, in the shape `readState` gives. */
const stateOf = (m: Model) => ({
  identities: m.identities
    .map(
      ({ member, key, origin, ended }) => `${member} ${key} ${origin} ${ended?.reason ?? 'active'}`
    )
    .sort(),
  exclusions: m.exclusions
    .map(
      ({ member, scope, revertedAt }) =>
        `${member} ${scope} ${revertedAt === null ? 'active' : 'reverted'}`
    )
    .sort(),
  telegram: m.telegram
    .map(
      row => `${row.member} ${row.account} ${row.conversation} ${row.active ? 'active' : 'ended'}`
    )
    .sort(),
  members: m.members.map(({ active }, index) => ({
    active,
    access: hasAccess(m, index as MemberIndex),
  })),
})

// ---------------------------------------------------------------------------
// Two commands at the same time.

const side = new AsyncLocalStorage<true>()
const ticks = async () => {
  for (let index = 0; index < 4; index += 1) await new Promise(resolve => setImmediate(resolve))
}

/**
 * Runs both sides, one statement at a time. Before the scheduler releases the
 * next statement, every one released before has finished or waits for a lock.
 */
async function interleave(
  pool: Pool,
  scheduler: fc.Scheduler,
  sides: Array<() => Promise<string>>
) {
  let running = 0
  let finished = 0
  let lockWaits = 0
  const gate: Gate = async run => {
    await scheduler.schedule(Promise.resolve())
    running += 1
    try {
      return await run()
    } finally {
      running -= 1
    }
  }
  const waitingForLocks = async () => {
    const { rows } = await pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`
    )
    return rows[0]!.count
  }
  testState.gate = () => (side.getStore() ? gate : undefined)
  try {
    const results = Promise.all(
      sides.map(work => side.run(true, () => work().finally(() => (finished += 1))))
    )
    results.catch(() => undefined)
    const deadline = Date.now() + 20_000
    for (;;) {
      await ticks()
      if (finished === sides.length) break
      if (Date.now() > deadline) throw new Error('the pair does not finish')
      if (scheduler.count() > 0) {
        if (running === 0) {
          await scheduler.waitOne()
          continue
        }
        if ((await waitingForLocks()) >= running) {
          lockWaits += 1
          await scheduler.waitOne()
          continue
        }
      }
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    return { answers: await results, lockWaits }
  } finally {
    testState.gate = null
  }
}

// ---------------------------------------------------------------------------

describeRealPostgres('exclusions from the external channels, model', () => {
  let pool: Pool
  let adminPool: Pool
  let database: ExclusionDatabase | undefined
  let controlAdminId: string
  const previousSlackRoot = config.workflowApprovalSlackApiRoot
  const coverage = new Map<string, number>()
  const count = (name: string) => coverage.set(name, (coverage.get(name) ?? 0) + 1)

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = await createExclusionDatabase(adminPool, 'ece_model')
    pool = database.pool
    testState.databasePool = pool
    config.workflowApprovalSlackApiRoot = SLACK_ROOT
    const admin = await pool.query<{ id: string }>(
      `INSERT INTO control_admin_users (username, password_hash, role, status)
       VALUES ('admin-fixture', 'unused-fixture-hash', 'admin', 'active') RETURNING id`
    )
    controlAdminId = admin.rows[0]!.id
  }, 120_000)

  afterAll(async () => {
    try {
      vi.unstubAllGlobals()
      config.workflowApprovalSlackApiRoot = previousSlackRoot
      if (database) {
        await endPoolAndWaitForClients(database.pool)
        await adminPool.query(`DROP DATABASE "${database.name}" WITH (FORCE)`)
      }
    } finally {
      await adminPool?.end()
    }
  })

  /** The real services over one fresh set of members. */
  class World {
    readonly userIds: string[] = MEMBERS.map(() => randomUUID())
    readonly cluster: TeamsGatewayFake = startExclusionCluster()
    readonly teamId = randomUUID()
    private readonly codes: string[][] = [[], []]
    private readonly app = express()

    constructor(readonly scheduler: fc.Scheduler) {
      this.app.use(express.json())
      this.app.use(
        createUserApprovalRequestsRoutes(
          this.cluster.gateway,
          new DirectRunAttributionBindingService(async () => {
            throw new Error('these messages bind no run')
          })
        )
      )
    }

    async start(m: Model): Promise<void> {
      await resetChannelIdentityModel(pool)
      await pool.query(`DELETE FROM rate_limit_buckets`)
      stubExclusionProviders(account => {
        const owner = m.emailOwners[account]
        return owner === null || owner === undefined
          ? 'nobody-fixture@example.test'
          : this.emailOf(owner)
      })
      await pool.query(`INSERT INTO teams (id, name) VALUES ($1, 'model team')`, [this.teamId])
      await pool.query(`INSERT INTO team_agents (team_id, agent_name) VALUES ($1, $2)`, [
        this.teamId,
        HOST,
      ])
      for (const member of MEMBERS) {
        await pool.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'model')`, [
          this.userIds[member],
          this.emailOf(member),
        ])
        await this.grant(member)
        // Codes the member asked for before anything happened.
        for (let index = 0; index < CODES_PER_MEMBER; index += 1) await this.issueCode(member)
        if (!m.members[member]!.direct) await this.revoke(member)
      }
    }

    private emailOf(member: MemberIndex): string {
      return `${this.userIds[member]}@example.test`
    }

    private grant(member: MemberIndex) {
      return pool.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)`, [
        this.userIds[member],
        HOST,
      ])
    }

    private revoke(member: MemberIndex) {
      return pool.query(`DELETE FROM user_agents WHERE user_id = $1`, [this.userIds[member]])
    }

    private async issueCode(member: MemberIndex): Promise<void> {
      const params = { gateway: this.cluster.gateway, userId: this.userIds[member]! }
      const { items } = await listTelegramApprovalTargets(params)
      const { code } = await createTelegramProviderEventChallenge({
        ...params,
        targetId: items[0]!.id,
      })
      this.codes[member]!.push(code)
    }

    /** False when the command needs a code or a link the member does not have. */
    async prepare(m: Model, command: Single): Promise<boolean> {
      switch (command.kind) {
        case 'codeConfirm':
          return m.members[command.member]!.active
        case 'telegramConfirm':
          if (this.codes[command.member]!.length === 0) {
            if (!hasAccess(m, command.member) || isCovered(m, command.member, 'telegram')) {
              return false
            }
            await this.issueCode(command.member)
          }
          return m.members[command.member]!.active
        case 'message':
        case 'telegramMessage':
        case 'exclude':
        case 'grantEveryone':
        case 'revokeAgent':
        case 'deleteChannel':
          return true
        default:
          return step(structuredClone(m), command) !== NOTHING
      }
    }

    async run(m: Model, command: Single): Promise<string> {
      const { gateway } = this.cluster
      const member = 'member' in command ? command.member : 0
      const userId = this.userIds[member]!
      switch (command.kind) {
        case 'message': {
          const key = KEYS[command.key]!
          const resolved = await resolveExternalChannelSender(
            {
              ...this.senderOf(key),
              serviceUrl: key.medium === 'teams' ? TEAMS_FIXTURE.serviceUrl : null,
              providerChannelType: key.medium === 'teams' ? 'channel' : 'im',
              providerTarget: this.targetOf(key.channel),
            },
            { gateway },
            externalChannelMediumAdapterFor(key.medium)!
          )
          if (!resolved.ok) return `${resolved.status} ${resolved.error}`
          return answeredAs(this.userIds.indexOf(resolved.userId))
        }
        case 'telegramMessage': {
          const { token } = issueMcpHostControlJwt('sandbox-recipes', 'exclusion-model', [HOST], {
            scopes: ['workflow:approval:resolve'],
          })
          const response = await request(this.app)
            .post('/workflow-approval-mediums/resolve')
            .set('Authorization', `Bearer ${token}`)
            .send({
              providerIdentity: {
                medium: 'telegram',
                ...this.telegramSender(command),
                providerTarget: this.targetOf(TELEGRAM),
              },
            })
          if (response.status !== 200) return `${response.status} ${response.body.error}`
          return answeredAs(this.userIds.indexOf(response.body.userId))
        }
        case 'codeConfirm':
          return this.confirmCode(userId, KEYS[command.key]!)
        case 'telegramConfirm': {
          const code = this.codes[member]!.pop()!
          const result = await confirmTelegramProviderEventChallenge({
            gateway,
            callerHostRefs: [HOST],
            code,
            ...this.telegramSender(command),
            providerTarget: this.targetOf(TELEGRAM),
          })
          return result.ok ? OK : result.error
        }
        case 'remove': {
          const row = await this.activeRowOf(userId, command.key)
          const removed = row
            ? await disableVerifiedMediumAccount({ userId, accountId: row, removedBy: 'admin' })
            : await this.endIdentity(userId, command.key, 'admin_removal')
          return removed ? OK : NOTHING
        }
        case 'removeTelegram': {
          const accountId = await this.telegramRowOf(userId, command)
          const removed = await disableVerifiedMediumAccount({
            userId,
            accountId,
            removedBy: 'admin',
          })
          return removed ? OK : NOTHING
        }
        case 'exclude': {
          const result = await excludeMember({
            userId,
            scope: SCOPES[command.scope],
            createdBy: 'admin',
          })
          if (result.kind !== 'excluded') return result.kind
          return result.created ? 'created' : 'kept'
        }
        case 'revert': {
          const scope = SCOPES[command.scope]
          const { rows } = await pool.query<{ id: string }>(
            `SELECT id FROM external_channel_exclusions
              WHERE user_id = $1 AND scope_kind = $2 AND reverted_at IS NULL
                AND provider_scope_id IS NOT DISTINCT FROM $3`,
            [userId, scope.kind, 'providerScopeId' in scope ? scope.providerScopeId : null]
          )
          // The other side of a pair may have reverted it already.
          if (!rows[0]) return NOTHING
          const reverted = await revertExclusion({
            userId,
            exclusionId: rows[0].id,
            revertedBy: 'admin',
          })
          return reverted ? OK : NOTHING
        }
        case 'unlink': {
          const accountId = await this.activeRowOf(userId, command.key)
          const unlinked = accountId
            ? await disableVerifiedMediumAccountWithTelegramAssociations({
                gateway,
                userId,
                accountId,
              })
            : await this.endIdentity(userId, command.key, 'user_unlink')
          return unlinked ? OK : NOTHING
        }
        case 'dropTelegram': {
          const accountId = await this.telegramRowOf(userId, command)
          const dropped = await disableVerifiedMediumAccountWithTelegramAssociations({
            gateway,
            userId,
            accountId,
          })
          return dropped ? OK : NOTHING
        }
        case 'retire': {
          // A retirement also ends the codes of the member.
          this.codes[member] = []
          const result = await retireDesktopUser(
            { kind: 'control_admin', controlAdminId },
            userId,
            'removed by the model',
            `removal-${randomUUID()}`,
            null,
            { retainWithoutLinkHistory: true }
          )
          return 'outcome' in result && result.outcome === 'retired' ? OK : JSON.stringify(result)
        }
        case 'restore':
          // No service restores a member; an operator does it by hand, days later.
          await pool.query(
            `UPDATE users
                SET lifecycle_state = 'active', retired_at = NULL, retirement_reason = NULL,
                    retired_by_type = NULL, retired_by_control_admin_id = NULL,
                    retired_by_desktop_user_id = NULL, retirement_request_id = NULL,
                    retirement_operation_id = NULL
              WHERE id = $1`,
            [userId]
          )
          await this.revoke(member)
          await pool.query(`DELETE FROM team_members WHERE user_id = $1`, [userId])
          await pool.query(`DELETE FROM external_channel_unmatched_senders`)
          return OK
        case 'grantEveryone':
          await withTransaction(db =>
            grantAgentAdditively({
              db,
              agentName: HOST,
              contextRef: null,
              subjects: { kind: 'every_active_user' },
              operatorSub: controlAdminId,
              detailRef: null,
            })
          )
          return OK
        case 'revokeAgent':
          await this.revoke(member)
          return OK
        case 'teamChange': {
          const left = await pool.query(`DELETE FROM team_members WHERE user_id = $1`, [userId])
          if (left.rowCount === 0) {
            await pool.query(
              `INSERT INTO team_members (team_id, user_id, role, status)
               VALUES ($1, $2, 'member', 'active')`,
              [this.teamId, userId]
            )
          }
          return OK
        }
        case 'deleteChannel':
          // The channel is created again at once, with the same name.
          await disableCommunicationChannelAccounts(`${NAMESPACE}/${command.channel}`)
          return OK
      }
    }

    private targetOf(communicationChannelName: string) {
      return {
        hostRef: HOST,
        communicationChannelNamespace: NAMESPACE,
        communicationChannelName,
      }
    }

    private senderOf({ medium, scopeId, account }: (typeof KEYS)[number]) {
      return {
        providerUserId: medium === 'teams' ? `29:${account}` : account,
        providerDirectoryUserId: medium === 'teams' ? account : null,
        providerWorkspaceId: scopeId,
        providerChannelId: medium === 'teams' ? TEAMS_FIXTURE.conversationId : `D0${account}`,
      }
    }

    private telegramSender(command: { account: number; conversation: Conversation }) {
      return {
        providerUserId: TELEGRAM_ACCOUNTS[command.account]!,
        providerChannelId: conversationId(command.account, command.conversation),
        providerChannelType: command.conversation,
      }
    }

    /** As the confirm route: the member's access to the channel, then the code. */
    private async confirmCode(userId: string, key: (typeof KEYS)[number]): Promise<string> {
      const target = {
        gateway: this.cluster.gateway,
        userId,
        channelName: key.channel,
        channelNamespace: NAMESPACE,
      }
      const communicationChannelRef = `${NAMESPACE}/${key.channel}`
      const { nonce } = await createMediumLinkSession({
        userId,
        medium: key.medium,
        providerWorkspaceId: key.scopeId,
        communicationChannelRef,
      })
      try {
        await (key.medium === 'teams'
          ? resolveTeamsCommunicationChannelTarget(target)
          : resolveSlackCommunicationChannelTarget(target))
      } catch (error) {
        const message = (error as Error).message
        if (message !== `${key.medium}_target_not_found`) throw error
        return message
      }
      const result = await confirmMediumLinkSessionFromReader({
        nonce,
        identity: { medium: key.medium, ...this.senderOf(key), communicationChannelRef },
        adapter: externalChannelMediumAdapterFor(key.medium),
      })
      return result.ok ? OK : result.error
    }

    private async activeRowOf(userId: string, key: number): Promise<string | null> {
      const { medium, scopeId, account } = KEYS[key]!
      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM workflow_approval_medium_accounts
          WHERE user_id = $1 AND medium = $2 AND provider_workspace_id = $3
            AND COALESCE(provider_directory_user_id, provider_user_id) = $4
            AND disabled_at IS NULL
          ORDER BY id LIMIT 1`,
        [userId, medium, scopeId, account]
      )
      return rows[0]?.id ?? null
    }

    private async telegramRowOf(
      userId: string,
      { account, conversation }: { account: number; conversation: Conversation }
    ): Promise<string> {
      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM workflow_approval_medium_accounts
          WHERE user_id = $1 AND medium = 'telegram' AND provider_user_id = $2
            AND provider_channel_id = $3`,
        [userId, TELEGRAM_ACCOUNTS[account], conversationId(account, conversation)]
      )
      return rows[0]!.id
    }

    /** Ends a link that no account row stands for, for example after its channel was deleted. */
    private async endIdentity(
      userId: string,
      key: number,
      reason: 'user_unlink' | 'admin_removal'
    ): Promise<boolean> {
      count(`${reason} of a link without a conversation`)
      const { medium, scopeId, account } = KEYS[key]!
      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM external_channel_identities
          WHERE user_id = $1 AND medium = $2 AND provider_scope_id = $3
            AND provider_account_id = $4 AND disabled_at IS NULL`,
        [userId, medium, scopeId, account]
      )
      const params = { userId, identityId: rows[0]!.id }
      return reason === 'user_unlink'
        ? disableIdentityByIdForUser({ ...params, reason })
        : disableIdentityByIdForUser({ ...params, reason, removedBy: 'admin' })
    }

    async readState(): Promise<ReturnType<typeof stateOf>> {
      const [identities, telegram, members] = await Promise.all([
        pool.query<{ user: string; medium: string; scope: string; account: string; rest: string }>(
          `SELECT user_id AS "user", medium, provider_scope_id AS scope,
                  provider_account_id AS account,
                  origin || ' ' || COALESCE(disabled_reason, 'active') AS rest
             FROM external_channel_identities`
        ),
        pool.query<{ user: string; account: string; conversation: string; active: boolean }>(
          `SELECT user_id AS "user", provider_user_id AS account,
                  provider_channel_id AS conversation, disabled_at IS NULL AS active
             FROM workflow_approval_medium_accounts WHERE medium = 'telegram'`
        ),
        pool.query<{ id: string; active: boolean; agent: boolean }>(
          `SELECT u.id, u.lifecycle_state = 'active' AS active,
                  EXISTS (SELECT 1 FROM user_agents a WHERE a.user_id = u.id)
                    OR EXISTS (SELECT 1 FROM team_members t
                                WHERE t.user_id = u.id AND t.status = 'active') AS agent
             FROM users u`
        ),
      ])
      const exclusions = await Promise.all(
        this.userIds.map(async (userId, member) =>
          (await listExclusions(userId)).items.map(({ scope, revertedAt }) => {
            const name = SCOPE_NAMES.find(
              candidate => JSON.stringify(SCOPES[candidate]) === JSON.stringify(scope)
            )
            return `${member} ${name} ${revertedAt === null ? 'active' : 'reverted'}`
          })
        )
      )
      const member = (userId: string) => this.userIds.indexOf(userId)
      return {
        identities: identities.rows
          .map(row => {
            const key = KEYS.findIndex(
              item =>
                item.medium === row.medium &&
                item.scopeId === row.scope &&
                item.account === row.account
            )
            return `${member(row.user)} ${key} ${row.rest}`
          })
          .sort(),
        exclusions: exclusions.flat().sort(),
        telegram: telegram.rows
          .map(row => {
            const conversation = row.conversation === TELEGRAM_GROUP ? 'group' : 'private'
            return `${member(row.user)} ${TELEGRAM_ACCOUNTS.indexOf(row.account)} ${conversation} ${row.active ? 'active' : 'ended'}`
          })
          .sort(),
        members: this.userIds.map(userId => {
          const row = members.rows.find(item => item.id === userId)!
          return { active: row.active, access: row.active && row.agent }
        }),
      }
    }

    /**
     * Read from the rows alone, without the reference model: nobody has an active
     * link in a scope they are excluded from, and every active Slack or Teams
     * conversation belongs to an active link of the same person.
     */
    async forbiddenLinks(): Promise<unknown[]> {
      const { rows } = await pool.query(
        `WITH links AS (
           SELECT user_id, medium, provider_scope_id AS scope_id, 'identity' AS source
             FROM external_channel_identities WHERE disabled_at IS NULL
           UNION ALL
           SELECT user_id, medium, provider_workspace_id, 'account'
             FROM workflow_approval_medium_accounts WHERE disabled_at IS NULL
         )
         SELECT links.medium, links.source, 'excluded' AS problem
           FROM links
           JOIN external_channel_exclusions e
             ON e.user_id = links.user_id AND e.reverted_at IS NULL
          WHERE e.scope_kind = 'all_channels'
             OR (e.scope_kind = 'telegram' AND links.medium = 'telegram')
             OR (e.scope_kind IN ('slack_workspace', 'teams_tenant')
                 AND links.medium <> 'telegram' AND e.provider_scope_id = links.scope_id)
         UNION ALL
         SELECT a.medium, 'account', 'no identity'
           FROM workflow_approval_medium_accounts a
          WHERE a.medium <> 'telegram' AND a.disabled_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM external_channel_identities i
               WHERE i.user_id = a.user_id AND i.medium = a.medium AND i.disabled_at IS NULL
                 AND i.provider_scope_id = a.provider_workspace_id
                 AND i.provider_account_id =
                     COALESCE(a.provider_directory_user_id, a.provider_user_id))`
      )
      return rows
    }

    /** A digest of what an exclusion and a revert must leave alone. */
    async untouched(): Promise<unknown> {
      const { rows } = await pool.query(
        `SELECT (SELECT json_agg(t ORDER BY t.id) FROM users t) AS users,
                (SELECT json_agg(t ORDER BY t.user_id) FROM user_agents t) AS agents,
                (SELECT json_agg(t ORDER BY t.user_id) FROM team_members t) AS teams,
                (SELECT json_agg(t ORDER BY t.id)
                   FROM workflow_approval_medium_challenges t) AS codes`
      )
      return rows[0]
    }
  }

  // -------------------------------------------------------------------------

  type Real = { world: World }

  const NARROW_WRITES = new Set<Single['kind']>(['exclude', 'revert', 'remove', 'removeTelegram'])

  class OneCommand implements fc.AsyncCommand<Model, Real> {
    constructor(readonly command: Single) {}

    check = () => true

    async run(m: Model, { world }: Real): Promise<void> {
      const command = aim(m, this.command)
      if (!(await world.prepare(m, command))) return
      const before = NARROW_WRITES.has(command.kind) ? await world.untouched() : null
      const excludedKey = 'key' in command && isExcludedKey(m, command.key)
      const answer = await world.run(m, command)
      const expected = step(m, command)
      expect(expected.split(' or ')).toContain(answer)
      expect(await world.readState()).toEqual(stateOf(m))
      expect(await world.forbiddenLinks()).toEqual([])
      if (before) expect(await world.untouched()).toEqual(before)
      count(`${command.kind}: ${answer.replace(/member \d/, 'a member')}`)
      if (command.kind === 'codeConfirm' && excludedKey) count('code on an excluded key')
      if (command.kind === 'revert' && activeScopes(m, command.member).length > 0) {
        count('revert that leaves another exclusion')
      }
    }

    toString = () => JSON.stringify(this.command)
  }

  class PairCommand implements fc.AsyncCommand<Model, Real> {
    constructor(readonly commands: [Single, Single]) {}

    check = () => true

    async run(m: Model, { world }: Real): Promise<void> {
      const [first, second] = this.commands.map(command => aim(m, command)) as [Single, Single]
      for (const command of [first, second]) if (!(await world.prepare(m, command))) return
      const { answers, lockWaits } = await interleave(
        pool,
        world.scheduler,
        [first, second].map(command => () => world.run(m, command))
      )
      const actual = { answers, state: await world.readState() }
      const orders = [
        { commands: [first, second], answersOf: (a: string, b: string) => [a, b] },
        { commands: [second, first], answersOf: (a: string, b: string) => [b, a] },
      ].map(({ commands, answersOf }) => {
        const model = structuredClone(m)
        const answered = answersOf(step(model, commands[0]!), step(model, commands[1]!))
        return { model, outcome: { answers: answered, state: stateOf(model) } }
      })
      const shared = sharedTelegramRace(m, first, second)
      if (shared) orders.push(shared)
      const match = orders.find(
        ({ outcome }) =>
          outcome.answers.every((expected, index) =>
            expected.split(' or ').includes(answers[index]!)
          ) && JSON.stringify(outcome.state) === JSON.stringify(actual.state)
      )
      if (!match) {
        // Shows how the pair differs from each order.
        expect(actual).toEqual(orders[0]!.outcome)
        expect(actual).toEqual(orders[1]!.outcome)
      }
      expect(await world.forbiddenLinks()).toEqual([])
      Object.assign(m, match!.model)
      if (second.kind === 'message' && m.deniedMatches.includes(second.key)) {
        m.maybeRemembered.push(second.key)
      }
      count(`pair: ${[first.kind, second.kind].sort().join(' and ')}`)
      if (lockWaits > 0) count('pair in which one side waited for the other')
    }

    toString = () => `pair ${JSON.stringify(this.commands)}`
  }

  const memberArb = fc.constantFrom(...MEMBERS)
  const keyArb = fc.nat({ max: KEYS.length - 1 })
  const scopeArb = fc.constantFrom(...SCOPE_NAMES)
  const accountArb = fc.nat({ max: TELEGRAM_ACCOUNTS.length - 1 })
  const conversationArb = fc.constantFrom<Conversation>('private', 'group')
  const ofKind = <K extends Single['kind']>(
    kind: K,
    fields: { [F in keyof Omit<Extract<Single, { kind: K }>, 'kind'>]: fc.Arbitrary<unknown> }
  ) => fc.record({ kind: fc.constant(kind), ...fields }) as unknown as fc.Arbitrary<Single>
  const onKey = { member: memberArb, key: keyArb }
  const onTelegram = { member: memberArb, account: accountArb, conversation: conversationArb }

  const messageArb = ofKind('message', { key: keyArb })
  const codeConfirmArb = ofKind('codeConfirm', onKey)
  const telegramConfirmArb = ofKind('telegramConfirm', onTelegram)
  const endArb = fc.oneof(
    ofKind('exclude', { member: memberArb, scope: scopeArb }),
    ofKind('remove', onKey),
    ofKind('removeTelegram', onTelegram),
    ofKind('revert', { member: memberArb, scope: scopeArb })
  )
  const singleArb = fc.oneof(
    { weight: 5, arbitrary: messageArb },
    { weight: 3, arbitrary: codeConfirmArb },
    { weight: 3, arbitrary: telegramConfirmArb },
    {
      weight: 3,
      arbitrary: ofKind('telegramMessage', { account: accountArb, conversation: conversationArb }),
    },
    { weight: 6, arbitrary: endArb },
    { weight: 3, arbitrary: ofKind('unlink', onKey) },
    { weight: 1, arbitrary: ofKind('dropTelegram', onTelegram) },
    { weight: 1, arbitrary: ofKind('retire', { member: memberArb }) },
    { weight: 2, arbitrary: ofKind('restore', { member: memberArb }) },
    { weight: 2, arbitrary: ofKind('grantEveryone', {}) },
    { weight: 1, arbitrary: ofKind('revokeAgent', { member: memberArb }) },
    { weight: 1, arbitrary: ofKind('teamChange', { member: memberArb }) },
    {
      weight: 1,
      arbitrary: ofKind('deleteChannel', {
        channel: fc.constantFrom(SLACK, SLACK_ELSEWHERE, TEAMS, TELEGRAM),
      }),
    }
  )
  // One side ends or reverts, the other links or ends.
  const pairArb = fc.tuple(
    endArb,
    fc.oneof(
      messageArb,
      codeConfirmArb,
      telegramConfirmArb,
      endArb,
      ofKind('unlink', onKey),
      ofKind('retire', { member: memberArb })
    )
  )

  const mostlyArb = fc.oneof(
    { weight: 4, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) }
  )
  const initialArb = fc.record({
    direct: fc.tuple(mostlyArb, mostlyArb),
    owners: fc.tuple(
      ...ACCOUNTS.map(() =>
        fc.oneof({ weight: 4, arbitrary: memberArb }, { weight: 1, arbitrary: fc.constant(null) })
      )
    ),
  })

  const initialModel = ({
    direct,
    owners,
  }: {
    direct: boolean[]
    owners: Array<MemberIndex | null>
  }) =>
    ({
      clock: 0,
      members: direct.map(held => ({ active: true, direct: held, team: false })),
      emailOwners: Object.fromEntries(ACCOUNTS.map((account, index) => [account, owners[index]!])),
      deniedMatches: [],
      maybeRemembered: [],
      identities: [],
      exclusions: [],
      telegram: [],
    }) as Model

  // Every one of these has to happen in a run of the default seed. Otherwise the
  // model passes without having tried it.
  const EXPECTED_COVERAGE = [
    'message: 200 a member',
    `message: ${DENIED}`,
    `message: ${NOT_LINKED}`,
    'telegramMessage: 200 a member',
    `telegramMessage: ${DENIED}`,
    `telegramMessage: ${NOT_LINKED}`,
    'codeConfirm: ok',
    'codeConfirm: slack_target_not_found',
    'codeConfirm: teams_target_not_found',
    'codeConfirm: medium_identity_already_bound',
    'code on an excluded key',
    'telegramConfirm: ok',
    'telegramConfirm: telegram_target_not_found',
    'telegramConfirm: telegram_identity_already_verified',
    'remove: ok',
    'removeTelegram: ok',
    'admin_removal of a link without a conversation',
    'user_unlink of a link without a conversation',
    'exclude: created',
    'exclude: kept',
    'revert: ok',
    'revert that leaves another exclusion',
    'unlink: ok',
    'dropTelegram: ok',
    'retire: ok',
    'restore: ok',
    'grantEveryone: ok',
    'revokeAgent: ok',
    'teamChange: ok',
    'deleteChannel: ok',
    'pair: exclude and message',
    'pair: codeConfirm and exclude',
    'pair: exclude and telegramConfirm',
    'pair: exclude and exclude',
    'pair: exclude and retire',
    'pair: message and revert',
    'pair: message and remove',
    'pair in which one side waited for the other',
  ]

  it('an excluded person has no link and no answer, whatever happens and in any order', async () => {
    // Replay a failure with the seed and the path it printed.
    const seed = Number(process.env.MODEL_SEED ?? DEFAULT_SEED)
    const path = process.env.MODEL_PATH
    console.log(`[model seed] exclusions: ${seed}, ${NUM_RUNS} runs`)
    const oneArb = singleArb.map(command => new OneCommand(command))
    const twoArb = pairArb.map(commands => new PairCommand(commands))
    await fc.assert(
      fc.asyncProperty(
        initialArb,
        fc.commands([oneArb, oneArb, oneArb, twoArb], {
          maxCommands: MAX_COMMANDS,
          size: 'max',
          replayPath: process.env.MODEL_REPLAY_PATH,
        }),
        fc.scheduler(),
        async (initial, commands, scheduler) => {
          const model = initialModel(initial)
          const world = new World(scheduler)
          await world.start(model)
          await fc.asyncModelRun(() => ({ model, real: { world } }), commands)
        }
      ),
      { numRuns: NUM_RUNS, seed, ...(path ? { path } : {}) }
    )
    console.log(`[model coverage] ${JSON.stringify(Object.fromEntries([...coverage].sort()))}`)
    if (path) return
    expect(EXPECTED_COVERAGE.filter(name => !coverage.has(name))).toEqual([])
  }, 900_000)
})

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import { retireDesktopUser, updateAdminUserContext } from '../src/services/directory/users.js'
import { disableIdentityByIdForUser } from '../src/services/externalChannelIdentityRevocationService.js'
import { resolveExternalChannelSender } from '../src/services/externalChannelIdentityService.js'
import { slackChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import { disableVerifiedMediumAccount } from '../src/services/workflowApprovalMediumIdentityService.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { recordProviderApprovalDecision } from '../src/services/workflowApprovalProviderDecisionService.js'
import type { McpHostControlClaims } from '../src/utils/auth/mcpHostJwtToken.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.ts'

// Model-based test of the daily check of a Slack link made by email. Random
// sequences of messages, approval decisions, code confirms, unlinks, retires,
// email changes and Slack answers run on the real services and real PostgreSQL.
// Only Slack and the Kubernetes gateway are replaced.
//
// Every call in flight stops at its Slack requests, at its gateway reads and
// before each transaction, and a fast-check scheduler picks which one goes on.
// One call runs at a time between two stops, so each change of the stored rows
// belongs to one call. A reference model judges that change, predicts the exact
// answer of a call nothing else disturbed, and checks the invariants at rest.
//
// The stops are outside the transactions: two transactions never overlap here.
// The lock-order suites hold two clients inside their transactions.

const hooks = vi.hoisted(() => ({
  databasePool: null as unknown,
  aroundTransaction: null as null | (<T>(run: () => Promise<T>) => Promise<T>),
}))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = hooks.databasePool as Record<PropertyKey, unknown> | null
        if (!target) throw new Error('recheck_model_pool_not_bound')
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
    withTransaction: <T>(work: (db: DbClient) => Promise<T>) => {
      const run = () => actual.withTransaction(work, testPool as unknown as Pool)
      return hooks.aroundTransaction ? hooks.aroundTransaction(run) : run()
    },
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const NUM_RUNS = 400
const MAX_COMMANDS = 24
const MAX_IN_FLIGHT = 5
const DEFAULT_SEED = 20261222
const QUIESCE_TIMEOUT_MS = 20_000

const HOST = 'host-recheck-model'
const NS = 'channels'
const CHANNEL = 'slack-recheck'
const REF = `${NS}/${CHANNEL}`
const ALIAS = createHash('sha256').update(REF).digest('hex').slice(0, 16)
const SANDBOX_NS = 'sandbox-recipes'
const CALLER = `${SANDBOX_NS}/caller-recheck-model`
const SLACK_ROOT = 'https://slack.fixture.invalid/api'
const OTHER_TEAM = 'T0OTHERTEAM'

const DAY_MS = 25 * 60 * 60_000
const TWO_MINUTES_MS = 2 * 60_000
const AUTH_CACHE_MS = 60_000
const DEFAULT_PAUSE_SECONDS = 60
const PROBE_HOLD_SECONDS = 10

// Slack's `users.info` users, shared with the other readers of this table.
type AccountKindRow = {
  name: string
  botWorkspaceId: string
  user: Record<string, unknown> & { id: string }
}
const ACCOUNT_KINDS = (
  JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL('../../tests/contracts/slack-user-account-kinds.json', import.meta.url)
      ),
      'utf8'
    )
  ) as { rows: AccountKindRow[] }
).rows

function accountKind(name: string): AccountKindRow {
  const row = ACCOUNT_KINDS.find(candidate => candidate.name === name)
  if (!row) throw new Error(`slack_account_kind_missing:${name}`)
  return row
}

const FULL_MEMBER = accountKind('full member with four false flags')
const EXTERNAL_MEMBER = accountKind('another team')
const NOT_LINKABLE = [
  accountKind('multi-channel guest'),
  accountKind('bot'),
  accountKind('deactivated'),
]
const WORKSPACE = FULL_MEMBER.botWorkspaceId

type Key = 's1' | 's2'
type Slot = 0 | 1
const KEYS: Key[] = ['s1', 's2']
const PROVIDER_USER: Record<Key, string> = { s1: 'U0RECHECK1', s2: 'U0RECHECK2' }
const CONVERSATION: Record<Key, string> = { s1: 'D0RECHECK1', s2: 'D0RECHECK2' }
const KEY_OF_USER = new Map(KEYS.map(key => [PROVIDER_USER[key], key]))

// Addresses 0 and 1 are the first emails of the two members.
const EMAILS = [0, 1, 2, 3].map(index => `person${index}@fixture.example.test`)

type AuthState = 'ok' | 'other_team' | 'no_scope'
type UserAnswer =
  | { kind: 'email'; email: number }
  | { kind: 'not_email_linkable'; account: number }
  | { kind: 'external_team' }
  | { kind: 'no_email' }
type SlackFailure = {
  method: 'auth.test' | 'users.info'
  status: 429 | 500
  retryAfter: number | null
}

// What one lookup found, in the words of the check.
type Lookup =
  | { kind: 'email'; email: string }
  | { kind: 'not_email_linkable' | 'external_team' | 'no_email' | 'workspace_mismatch' }
  | { kind: 'permission_missing' }
  | { kind: 'failed'; retryAfter: number | null }

type CommandSpec =
  | { kind: 'message'; key: Key; uploads: 0 | 2 }
  | { kind: 'buttonClick'; key: Key }
  | { kind: 'typedReply'; key: Key }
  | { kind: 'codeConfirm'; key: Key; slot: Slot }
  | { kind: 'userUnlink'; key: Key }
  | { kind: 'adminRemoval'; key: Key }
  | { kind: 'unlinkIdentity'; key: Key }
  | { kind: 'retire'; slot: Slot }
  | { kind: 'changeMemberEmail'; slot: Slot; email: number }
  | { kind: 'setSlackAnswer'; key: Key; answer: UserAnswer }
  | { kind: 'setSlackAuth'; auth: 'other_team' | 'no_scope' }
  | { kind: 'slackFails'; failure: SlackFailure }
  | { kind: 'passOneDay' }
  | { kind: 'passTwoMinutes' }

type Seed = 'none' | 'email link never checked, no row' | 'email link checked days ago'
type Initial = Record<Key, { seed: Seed; owner: Slot }>

// ---------------------------------------------------------------------------
// The stored rows, read in one statement.

type EndReason = 'user_unlink' | 'admin_removal' | 'retire' | 'email_revalidation'
type StoredIdentity = {
  id: string
  account: string
  userId: string
  origin: 'email' | 'code'
  reason: EndReason | null
  active: boolean
  endedAt: number | null
  checkedAt: string | null
  due: boolean
}
type StoredAccount = { id: string; account: string; userId: string; active: boolean }
type StoredExclusion = { userId: string; kind: string; scope: string | null }
type StoredPause = { cause: string; live: boolean; seconds: number }
type StoredEvent = {
  id: string
  targetRef: string
  targetUserId: string | null
  outcome: string
  payload: Record<string, unknown>
}
type Snapshot = {
  users: Array<{ id: string; email: string; active: boolean }>
  identities: StoredIdentity[]
  accounts: StoredAccount[]
  exclusions: StoredExclusion[]
  preferences: Array<{ userId: string; accountId: string }>
  remembered: Array<{ account: string; outcome: string }>
  pause: StoredPause | null
  events: StoredEvent[]
}

const SNAPSHOT_SQL = `
  SELECT json_build_object(
    'users', (SELECT COALESCE(json_agg(json_build_object(
        'id', id, 'email', email, 'active', lifecycle_state = 'active') ORDER BY id), '[]')
      FROM users),
    'identities', (SELECT COALESCE(json_agg(json_build_object(
        'id', id, 'account', provider_account_id, 'userId', user_id, 'origin', origin,
        'reason', disabled_reason, 'active', disabled_at IS NULL,
        'endedAt', extract(epoch FROM disabled_at)::float8, 'checkedAt', email_checked_at::text,
        'due', email_checked_at IS NULL OR email_checked_at < now() - interval '1 day')
        ORDER BY created_at, id), '[]')
      FROM external_channel_identities),
    'accounts', (SELECT COALESCE(json_agg(json_build_object(
        'id', id, 'account', provider_user_id, 'userId', user_id, 'active', disabled_at IS NULL)
        ORDER BY id), '[]')
      FROM workflow_approval_medium_accounts),
    'exclusions', (SELECT COALESCE(json_agg(json_build_object(
        'userId', user_id, 'kind', scope_kind, 'scope', provider_scope_id) ORDER BY user_id, id), '[]')
      FROM external_channel_exclusions WHERE reverted_at IS NULL),
    'preferences', (SELECT COALESCE(json_agg(json_build_object(
        'userId', user_id, 'accountId', preferred_account_id) ORDER BY user_id), '[]')
      FROM user_notification_preferences WHERE preferred_account_id IS NOT NULL),
    'remembered', (SELECT COALESCE(json_agg(json_build_object(
        'account', provider_account_id, 'outcome', outcome) ORDER BY provider_account_id), '[]')
      FROM external_channel_unmatched_senders
      WHERE outcome IS NOT NULL AND looked_up_at > now() - interval '1 day'
        AND (outcome = 'provider_only'
             OR COALESCE((SELECT max(email_set_at) FROM users) <= looked_up_at, true))),
    'pause', (SELECT json_build_object('cause', cause, 'live', paused_until > now(),
        'seconds', extract(epoch FROM paused_until - now())::float8)
      FROM external_channel_lookup_pauses
      WHERE communication_channel_ref = $1 AND medium = 'slack'),
    'events', (SELECT COALESCE(json_agg(json_build_object(
        'id', event_id, 'targetRef', target_ref, 'targetUserId', target_user_id,
        'outcome', outcome, 'payload', payload_metadata)
        ORDER BY event_id), '[]')
      FROM administrative_events
      WHERE action = 'external_channel_link_ended' AND NOT (event_id = ANY($2::uuid[])))
  ) AS state`

function identitiesOf(state: Snapshot, key: Key): StoredIdentity[] {
  return state.identities.filter(row => row.account === PROVIDER_USER[key])
}

function activeIdentityOf(state: Snapshot, key: Key): StoredIdentity | null {
  return identitiesOf(state, key).find(row => row.active) ?? null
}

/** The link that ended last, while nobody holds the key. */
function lastEndedOf(state: Snapshot, key: Key): StoredIdentity | null {
  if (activeIdentityOf(state, key)) return null
  return identitiesOf(state, key).sort((a, b) => b.endedAt! - a.endedAt!)[0] ?? null
}

/** Every exclusion here is of the one workspace, and nobody reverts one. */
function memberIsExcluded(state: Snapshot, userId: string): boolean {
  return state.exclusions.some(exclusion => exclusion.userId === userId)
}

/**
 * Nobody holds the key, and the last person who did is excluded, however that
 * link ended, or was removed by an administrator.
 */
function keyIsExcluded(state: Snapshot, key: Key): boolean {
  const last = lastEndedOf(state, key)
  return last !== null && (memberIsExcluded(state, last.userId) || last.reason === 'admin_removal')
}

function activeRowsOf(state: Snapshot, key: Key): StoredAccount[] {
  return state.accounts.filter(row => row.account === PROVIDER_USER[key] && row.active)
}

function emailOf(state: Snapshot, userId: string): string | null {
  const user = state.users.find(row => row.id === userId && row.active)
  return user ? user.email.toLowerCase() : null
}

// ---------------------------------------------------------------------------
// One call in flight.

type Answer = { ok: boolean; label: string; userId?: string }

type Prediction = {
  answer: string
  userId?: string
  // Null when the call must leave the key without an active identity.
  active: { userId: string; origin: 'email' | 'code' } | null
  ended: { id: string; reason: EndReason } | null
  stamped: boolean
  calls: { secret: number; auth: number; users: number }
  pause: { cause: string; seconds: number } | 'none' | 'unchanged'
  // Which rule about exclusions refused the call.
  refusedFor?: string
}

type Op = {
  name: string
  spec: CommandSpec
  key: Key | null
  userId: string | null
  state: 'waiting' | 'running' | 'parked' | 'done'
  stop: { promise: Promise<void>; resolve: () => void }
  gate: string | null
  before: Snapshot | null
  prediction: Prediction | null
  disturbed: boolean
  overlapped: boolean
  applied: boolean
  result: Answer | null
  error: unknown
  calls: { secret: number; auth: number; users: number }
  lookup: Lookup | null
  probe: boolean
  endedByOwnCheck: boolean
  seen: {
    dueEmailLink: boolean
    codeLink: boolean
    noActive: boolean
    open: boolean
    owners: Set<string>
    ownerEmails: Set<string>
  }
}

function stopSignal(): Op['stop'] {
  let resolve!: () => void
  const promise = new Promise<void>(res => {
    resolve = res
  })
  return { promise, resolve }
}

const CHECKING_KINDS = new Set<CommandSpec['kind']>(['message', 'buttonClick', 'typedReply'])

const flushTicks = () => new Promise<void>(resolve => setImmediate(resolve))

function notFound(): Error {
  return Object.assign(new Error('not found'), { statusCode: 404 })
}

describeRealPostgres('Daily check of email links, reference model (real PostgreSQL)', () => {
  const opStore = new AsyncLocalStorage<Op>()
  const transactionStore = new AsyncLocalStorage<true>()
  const coverage = new Map<string, number>()
  const realNow = Date.now.bind(Date)

  let adminPool: Pool
  let pool: Pool
  let database: string
  let retireActorId: string
  let previousRoot: string
  let world: World | null = null
  // The clock only moves forward, so a cached answer of an earlier run is old.
  let clockOffsetMs = 0
  const restores: Array<() => void> = []

  function count(name: string): void {
    coverage.set(name, (coverage.get(name) ?? 0) + 1)
  }

  function fail(op: Op | null, message: string, detail?: unknown): never {
    const inFlight = world?.trace.join('\n    ') ?? ''
    throw new Error(
      `${op ? `${op.name}: ` : ''}${message}` +
        `${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}\n    ${inFlight}`
    )
  }

  // -------------------------------------------------------------------------
  // One run: the Slack state, the calls in flight and the judge.

  class World {
    readonly ops: Op[] = []
    readonly trace: string[] = []
    // Fixed ids: the rows are read in id order, and a seed must repeat its run.
    readonly userIds: [string, string] = [
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
    ]
    // A token per run: the cached `auth.test` answer of another run is not hit.
    readonly token = `xoxb-fixture-${randomBytes(6).toString('hex')}`
    readonly answers: Record<Key, UserAnswer>
    auth: AuthState = 'ok'
    failure: SlackFailure | null = null
    cachedAuth: { state: AuthState; expiresAt: number } | null = null
    state!: Snapshot
    // Events are never deleted here: those of earlier runs are left out.
    knownEvents: string[] = []
    earlierEvents = 0
    endsByCheck = 0
    boundaryError: Error | null = null
    private names = 0

    constructor(
      readonly scheduler: fc.Scheduler,
      initial: Initial
    ) {
      this.answers = {
        s1: { kind: 'email', email: initial.s1.owner },
        s2: { kind: 'email', email: initial.s2.owner },
      }
    }

    async read(): Promise<Snapshot> {
      const { rows } = await pool.query<{ state: Snapshot }>(SNAPSHOT_SQL, [REF, this.knownEvents])
      return rows[0]!.state
    }

    inFlight(): Op[] {
      return this.ops.filter(op => op.state !== 'done')
    }

    // --- stops ---

    async park(op: Op, gate: string): Promise<void> {
      if (op.state === 'parked') fail(op, `two stops at once at ${gate}`)
      op.state = 'parked'
      op.gate = gate
      op.stop.resolve()
      const label = `${op.name}:${gate}`
      await this.scheduler.schedule(Promise.resolve(label), label)
      this.trace.push(label)
      op.stop = stopSignal()
      op.state = 'running'
    }

    launch(spec: CommandSpec): void {
      if (spec.kind === 'message' && spec.uploads > 0) {
        for (let i = 0; i <= spec.uploads; i += 1) this.start({ ...spec, uploads: 0 })
        count('command message with uploads')
        return
      }
      this.start(spec)
    }

    private start(spec: CommandSpec): void {
      this.names += 1
      const op: Op = {
        name: `${spec.kind}${this.names}${'key' in spec ? `(${spec.key})` : ''}`,
        spec,
        key: 'key' in spec && spec.kind !== 'setSlackAnswer' ? spec.key : null,
        userId: null,
        state: 'waiting',
        stop: stopSignal(),
        gate: null,
        before: null,
        prediction: null,
        disturbed: false,
        overlapped: false,
        applied: false,
        result: null,
        error: null,
        calls: { secret: 0, auth: 0, users: 0 },
        lookup: null,
        probe: false,
        endedByOwnCheck: false,
        seen: {
          dueEmailLink: false,
          codeLink: false,
          noActive: false,
          open: false,
          owners: new Set(),
          ownerEmails: new Set(),
        },
      }
      this.ops.push(op)
      const done = opStore.run(op, async () => {
        await this.park(op, 'start')
        op.before = this.state
        this.see(op, this.state)
        op.result = await this.execute(op)
      })
      done.then(
        () => this.finish(op),
        error => {
          op.error = error
          this.finish(op)
        }
      )
    }

    private finish(op: Op): void {
      op.state = 'done'
      op.stop.resolve()
    }

    async quiesce(): Promise<void> {
      await flushTicks()
      for (;;) {
        const running = this.ops.filter(op => op.state === 'running' || op.state === 'waiting')
        if (running.length === 0) return
        let timer: NodeJS.Timeout | undefined
        await Promise.race([
          Promise.all(running.map(op => op.stop.promise)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(new Error(`recheck_model_quiescence:${running.map(op => op.name).join()}`)),
              QUIESCE_TIMEOUT_MS
            )
          }),
        ]).finally(() => clearTimeout(timer))
        await flushTicks()
      }
    }

    // Lets the calls in flight finish in the order the scheduler picks.
    async drain(): Promise<void> {
      await this.quiesce()
      while (this.scheduler.count() > 0) await this.releaseNext()
      const stuck = this.inFlight()
      if (stuck.length > 0) fail(stuck[0]!, 'never finished')
      this.checkAtRest()
      await this.preferLinkedRows()
    }

    private async releaseNext(): Promise<void> {
      const parked = this.ops.filter(op => op.state === 'parked')
      await this.scheduler.waitNext(1)
      await this.quiesce()
      await this.judge(parked)
    }

    // Runs the only call in flight until its next transaction is about to begin.
    async runToTransaction(): Promise<void> {
      await this.quiesce()
      for (;;) {
        const [op, other] = this.inFlight()
        if (other) fail(other, 'is in flight with the call that runs alone')
        if (!op || op.gate === 'transaction') return
        await this.releaseNext()
      }
    }

    // --- the Kubernetes and Slack boundary ---

    async readSecret(): Promise<void> {
      const op = opStore.getStore()
      if (!op) return
      op.calls.secret += 1
      this.requireOutsideTransaction(op, 'Secret read')
      await this.park(op, 'secret')
      const cached = this.validCachedAuth()
      if (cached === 'other_team') this.found(op, { kind: 'workspace_mismatch' })
      if (cached === 'no_scope') this.found(op, { kind: 'permission_missing' })
      if (cached) count('auth.test answered from the cache')
    }

    validCachedAuth(): AuthState | null {
      return this.cachedAuth && this.cachedAuth.expiresAt > Date.now()
        ? this.cachedAuth.state
        : null
    }

    private found(op: Op, lookup: Lookup): void {
      op.lookup = lookup
    }

    requireOutsideTransaction(op: Op, what: string): void {
      if (transactionStore.getStore()) {
        this.boundaryError ??= new Error(`${op.name}: ${what} inside a database transaction`)
      }
    }

    async slack(url: URL, init: RequestInit | undefined): Promise<Response> {
      const op = opStore.getStore()
      if (!op) throw new Error('recheck_model_slack_call_outside_a_command')
      const token = (new Headers(init?.headers).get('authorization') ?? '').split(' ')[1]
      if (token !== this.token) throw new Error('recheck_model_unknown_token')
      const method = url.pathname.split('/').pop()
      if (method !== 'auth.test' && method !== 'users.info') {
        throw new Error(`recheck_model_unknown_slack_method:${method}`)
      }
      this.requireOutsideTransaction(op, method)
      const failure = this.failure?.method === method ? this.failure : null
      const auth = this.auth
      const user = url.searchParams.get('user') ?? ''
      const key = KEY_OF_USER.get(user)
      const answer = key ? this.answers[key] : null
      if (method === 'auth.test') {
        op.calls.auth += 1
        if (this.validCachedAuth()) {
          this.boundaryError ??= new Error(`${op.name}: auth.test while its answer is cached`)
        }
      } else op.calls.users += 1

      await this.park(op, method)
      if (init?.signal?.aborted) {
        this.boundaryError ??= new Error('recheck_model_host_too_slow: the call limit passed')
      }
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (failure) {
        if (failure.retryAfter !== null) headers['retry-after'] = String(failure.retryAfter)
        this.found(op, { kind: 'failed', retryAfter: failure.retryAfter })
        return new Response('', { status: failure.status, headers })
      }
      if (method === 'auth.test') {
        this.cachedAuth = { state: auth, expiresAt: Date.now() + AUTH_CACHE_MS }
        if (auth === 'other_team') this.found(op, { kind: 'workspace_mismatch' })
        if (auth === 'no_scope') this.found(op, { kind: 'permission_missing' })
        headers['x-oauth-scopes'] =
          auth === 'no_scope' ? 'users:read' : 'users:read,users:read.email'
        return new Response(
          JSON.stringify({
            ok: true,
            user_id: 'U0BOT1',
            team_id: auth === 'other_team' ? OTHER_TEAM : WORKSPACE,
          }),
          { status: 200, headers }
        )
      }
      if (!answer) throw new Error(`recheck_model_unknown_slack_user:${user}`)
      const row =
        answer.kind === 'external_team'
          ? EXTERNAL_MEMBER
          : answer.kind === 'not_email_linkable'
            ? NOT_LINKABLE[answer.account]!
            : FULL_MEMBER
      const { email: _dropped, ...profile } = (row.user.profile ?? {}) as Record<string, unknown>
      const email =
        answer.kind === 'email'
          ? EMAILS[answer.email]!
          : answer.kind === 'no_email'
            ? null
            : EMAILS[0]!
      this.found(
        op,
        answer.kind === 'email' ? { kind: 'email', email: email! } : { kind: answer.kind }
      )
      return new Response(
        JSON.stringify({
          ok: true,
          user: {
            ...row.user,
            id: user,
            profile: email === null ? profile : { ...profile, email },
          },
        }),
        { status: 200, headers }
      )
    }

    // --- the commands, on the real services ---

    private async execute(op: Op): Promise<Answer | null> {
      const { spec } = op
      switch (spec.kind) {
        case 'message': {
          op.applied = true
          op.prediction = this.predictMessage(spec.key)
          const result = await resolveExternalChannelSender(
            {
              providerUserId: PROVIDER_USER[spec.key],
              providerWorkspaceId: WORKSPACE,
              providerDirectoryUserId: null,
              serviceUrl: null,
              providerChannelId: CONVERSATION[spec.key],
              providerChannelType: 'im',
              providerTarget: {
                hostRef: HOST,
                communicationChannelNamespace: NS,
                communicationChannelName: CHANNEL,
              },
            },
            { gateway },
            slackChannelMediumAdapter
          )
          return result.ok
            ? { ok: true, label: 'message 200', userId: result.userId }
            : { ok: false, label: `message ${result.status} ${result.error}` }
        }
        case 'buttonClick':
        case 'typedReply':
          return this.decide(op, spec)
        case 'codeConfirm': {
          const userId = this.activeUser(spec.slot)
          if (!userId || this.retiring(userId)) return null
          op.userId = userId
          op.applied = true
          op.prediction = this.predictConfirm(spec.key, userId)
          const session = await createMediumLinkSession({
            userId,
            medium: 'slack',
            providerWorkspaceId: WORKSPACE,
            communicationChannelRef: REF,
          })
          const result = await confirmMediumLinkSessionFromReader({
            nonce: session.nonce,
            identity: {
              medium: 'slack',
              providerUserId: PROVIDER_USER[spec.key],
              providerWorkspaceId: WORKSPACE,
              providerChannelId: CONVERSATION[spec.key],
              communicationChannelRef: REF,
            },
            adapter: slackChannelMediumAdapter,
          })
          return result.ok
            ? { ok: true, label: 'confirm ok' }
            : { ok: false, label: `confirm ${result.error}` }
        }
        case 'userUnlink':
        case 'adminRemoval': {
          const row = activeRowsOf(this.state, spec.key)[0]
          if (!row) return null
          op.userId = row.userId
          op.applied = true
          const reason = spec.kind === 'userUnlink' ? 'user_unlink' : 'admin_removal'
          op.prediction = this.predictUnlink(spec.key, reason, `${spec.kind} true`)
          const target = { userId: row.userId, accountId: row.id }
          const removed =
            spec.kind === 'userUnlink'
              ? await disableVerifiedMediumAccountWithTelegramAssociations({ gateway, ...target })
              : await disableVerifiedMediumAccount({ ...target, removedBy: 'admin-fixture' })
          return { ok: !!removed, label: `${spec.kind} ${!!removed}` }
        }
        case 'unlinkIdentity': {
          const identity = activeIdentityOf(this.state, spec.key)
          if (!identity || activeRowsOf(this.state, spec.key).length > 0) return null
          op.userId = identity.userId
          op.applied = true
          op.prediction = this.predictUnlink(spec.key, 'user_unlink', 'unlinkIdentity true')
          try {
            const removed = await disableIdentityByIdForUser({
              userId: identity.userId,
              identityId: identity.id,
              reason: 'user_unlink',
            })
            return { ok: removed, label: `unlinkIdentity ${removed}` }
          } catch (error) {
            // The answer when a message wrote an account row in the meantime.
            if (!(error instanceof Error) || error.message !== 'identity_has_account') throw error
            return { ok: false, label: 'unlinkIdentity identity_has_account' }
          }
        }
        case 'retire': {
          const userId = this.activeUser(spec.slot)
          const busy = this.inFlight().some(
            other => other !== op && other.userId === userId && other.spec.kind !== 'userUnlink'
          )
          if (!userId || busy) return null
          op.userId = userId
          op.applied = true
          await retireDesktopUser(
            { kind: 'control_admin', controlAdminId: retireActorId },
            userId,
            'model retire',
            `recheck-model-retire-${randomUUID()}`,
            `recheck-model-retire-request-${randomUUID()}`,
            { retainWithoutLinkHistory: true }
          )
          return { ok: true, label: 'retire ok' }
        }
        case 'changeMemberEmail': {
          const userId = this.activeUser(spec.slot)
          const email = EMAILS[spec.email]!
          const taken = this.state.users.some(user => user.email.toLowerCase() === email)
          const busy = this.inFlight().some(
            other =>
              other !== op &&
              other.applied &&
              (other.spec.kind === 'changeMemberEmail' || other.spec.kind === 'retire')
          )
          if (!userId || taken || busy) return null
          op.userId = userId
          op.applied = true
          await updateAdminUserContext(userId, email, undefined, [])
          return { ok: true, label: 'changeMemberEmail ok' }
        }
        case 'setSlackAnswer':
          op.applied = true
          this.answers[spec.key] = spec.answer
          this.auth = 'ok'
          this.failure = null
          return { ok: true, label: `slack answers ${spec.answer.kind}` }
        case 'setSlackAuth':
          op.applied = true
          this.auth = spec.auth
          this.failure = null
          return { ok: true, label: `slack answers ${spec.auth}` }
        case 'slackFails':
          op.applied = true
          this.failure = spec.failure
          return { ok: true, label: 'slack fails' }
        case 'passOneDay':
        case 'passTwoMinutes':
          throw new Error('recheck_model_time_passes_at_rest_only')
      }
    }

    private async decide(
      op: Op,
      spec: { kind: 'buttonClick' | 'typedReply'; key: Key }
    ): Promise<Answer | null> {
      const target =
        activeIdentityOf(this.state, spec.key)?.userId ??
        this.state.users.find(user => user.active)?.id
      if (!target) return null
      op.applied = true
      op.prediction = this.predictDecision(spec.kind, spec.key)
      const approval = await pool.query<{ id: string }>(
        `INSERT INTO workflow_approval_requests
           (recipe_namespace, recipe_name, expires_at, status, target_user_id, payload, idempotency_key)
         VALUES ($1, 'recipe', now() + INTERVAL '1 hour', 'pending', $2, $3, $4)
         RETURNING id`,
        [
          SANDBOX_NS,
          target,
          JSON.stringify({
            metadata: {
              workflowTrigger: {
                providerBinding: {
                  medium: 'slack',
                  providerChannelId: CONVERSATION[spec.key],
                  providerWorkspaceId: WORKSPACE,
                  communicationChannelRef: REF,
                },
              },
            },
          }),
          `recheck-model-${randomUUID()}`,
        ]
      )
      const approvalRequestId = approval.rows[0]!.id
      await pool.query(
        `INSERT INTO workflow_approval_trigger_intents
           (approval_request_id, trigger_namespace, trigger_name, trigger_caller_key)
         VALUES ($1, $2, 'recipe', $3)`,
        [approvalRequestId, SANDBOX_NS, CALLER]
      )
      const caller: McpHostControlClaims = {
        sub: CALLER,
        recipeNamespace: SANDBOX_NS,
        recipeName: CALLER.slice(SANDBOX_NS.length + 1),
        hostRefs: [CALLER, HOST],
        typ: 'service',
        scopes: ['workflow:approval:resolve'],
        iss: 'fixture',
        aud: 'fixture',
        jti: randomUUID(),
        exp: Math.floor(Date.now() / 1000) + 600,
      }
      const result = await recordProviderApprovalDecision({
        serviceUrl: null,
        approvalRequestId,
        mediumIdentity: {
          medium: 'slack',
          providerUserId: PROVIDER_USER[spec.key],
          providerWorkspaceId: WORKSPACE,
          providerChannelId: CONVERSATION[spec.key],
          providerTarget:
            spec.kind === 'buttonClick'
              ? { communicationChannelAlias: ALIAS }
              : {
                  hostRef: HOST,
                  communicationChannelNamespace: NS,
                  communicationChannelName: CHANNEL,
                },
        },
        providerEventId: `slack:${WORKSPACE}:${CONVERSATION[spec.key]}:${randomUUID()}`,
        decision: 'approve',
        caller,
        gateway,
        note: null,
      })
      const stored = await pool.query<{ status: string }>(
        `SELECT status FROM workflow_approval_requests WHERE id = $1`,
        [approvalRequestId]
      )
      const { status } = stored.rows[0]!
      // A removal of the person cancels their open requests.
      const removed = !this.state.users.some(user => user.id === target && user.active)
      const expected = result.ok ? 'approved' : removed ? 'cancelled' : 'pending'
      if (status !== expected) {
        fail(op, 'the answer and the stored decision differ', { result, status, expected })
      }
      if (status === 'cancelled') count('request cancelled by a retire')
      return result.ok
        ? { ok: true, label: `${spec.kind} accepted`, userId: target }
        : { ok: false, label: `${spec.kind} ${result.status} ${result.error}` }
    }

    private activeUser(slot: Slot): string | null {
      const id = this.userIds[slot]
      return this.state.users.some(user => user.id === id && user.active) ? id : null
    }

    private retiring(userId: string): boolean {
      return this.inFlight().some(
        op => op.spec.kind === 'retire' && op.applied && op.userId === userId
      )
    }

    // --- the reference model: what an undisturbed call must do ---

    private predictLookup(key: Key): {
      lookup: Lookup | { kind: 'paused'; cause: string }
      calls: Prediction['calls']
      pause: Prediction['pause']
    } {
      const { pause } = this.state
      if (pause?.live) {
        return {
          lookup: { kind: 'paused', cause: pause.cause },
          calls: { secret: 0, auth: 0, users: 0 },
          pause: 'unchanged',
        }
      }
      const calls = { secret: 1, auth: 0, users: 0 }
      const paused = (cause: string, retryAfter: number | null) => ({
        cause,
        seconds: retryAfter ?? DEFAULT_PAUSE_SECONDS,
      })
      let auth = this.validCachedAuth()
      if (!auth) {
        calls.auth = 1
        if (this.failure?.method === 'auth.test') {
          const { retryAfter } = this.failure
          return {
            lookup: { kind: 'failed', retryAfter },
            calls,
            pause: paused('failed', retryAfter),
          }
        }
        auth = this.auth
      }
      if (auth === 'other_team')
        return { lookup: { kind: 'workspace_mismatch' }, calls, pause: 'none' }
      if (auth === 'no_scope') {
        const cause = 'permission_missing'
        return { lookup: { kind: cause }, calls, pause: paused(cause, null) }
      }
      calls.users = 1
      if (this.failure?.method === 'users.info') {
        const { retryAfter } = this.failure
        return {
          lookup: { kind: 'failed', retryAfter },
          calls,
          pause: paused('failed', retryAfter),
        }
      }
      const answer = this.answers[key]
      return {
        lookup:
          answer.kind === 'email'
            ? { kind: 'email', email: EMAILS[answer.email]! }
            : { kind: answer.kind },
        calls,
        pause: 'none',
      }
    }

    // The daily check of the key's link, before the answer.
    private predictCheck(key: Key): Omit<Prediction, 'answer'> & { checked: string } {
      const active = activeIdentityOf(this.state, key)
      const kept = {
        active: active && { userId: active.userId, origin: active.origin },
        ended: null,
        stamped: false,
        calls: { secret: 0, auth: 0, users: 0 },
        pause: 'unchanged' as const,
      }
      if (!active || active.origin === 'code' || !active.due) return { ...kept, checked: 'not due' }
      const { lookup, calls, pause } = this.predictLookup(key)
      switch (lookup.kind) {
        case 'email':
          if (lookup.email === emailOf(this.state, active.userId)) {
            return { ...kept, calls, pause, stamped: true, checked: 'email equal' }
          }
          return {
            ...kept,
            calls,
            pause,
            active: null,
            ended: { id: active.id, reason: 'email_revalidation' },
            checked: 'email different',
          }
        case 'not_email_linkable':
          return {
            ...kept,
            calls,
            pause,
            active: null,
            ended: { id: active.id, reason: 'email_revalidation' },
            checked: lookup.kind,
          }
        case 'external_team':
        case 'no_email':
          return { ...kept, calls, pause, stamped: true, checked: lookup.kind }
        case 'workspace_mismatch':
        case 'failed':
        case 'permission_missing':
        case 'paused':
          return { ...kept, calls, pause, checked: lookup.kind }
      }
    }

    private predictMessage(key: Key): Prediction {
      const check = this.predictCheck(key)
      const refused = 'message 404 medium_account_not_found'
      if (check.active) return { ...check, answer: 'message 200', userId: check.active.userId }
      const denied = 'message 403 communication_channel_access_denied'
      if (keyIsExcluded(this.state, key)) {
        const removed = lastEndedOf(this.state, key)!.reason === 'admin_removal'
        return {
          ...check,
          answer: denied,
          refusedFor: removed ? 'message, removed key' : 'message, link that ended otherwise',
        }
      }
      if (identitiesOf(this.state, key).length > 0) return { ...check, answer: refused }
      const remembered = this.state.remembered.find(row => row.account === PROVIDER_USER[key])
      // Only an exclusion denies a member of this model, and none is reverted.
      if (remembered?.outcome === 'match_denied') {
        return { ...check, answer: denied, refusedFor: 'message, remembered excluded member' }
      }
      if (remembered) return { ...check, answer: refused }
      const { lookup, calls, pause } = this.predictLookup(key)
      const unlinked = { ...check, calls, pause }
      const failed = 'message 502 email_lookup_failed'
      const missing = 'message 403 lookup_permission_missing'
      switch (lookup.kind) {
        case 'paused':
          return { ...unlinked, answer: lookup.cause === 'permission_missing' ? missing : failed }
        case 'failed':
          return { ...unlinked, answer: failed }
        case 'permission_missing':
          return { ...unlinked, answer: missing }
        case 'email': {
          const match = this.state.users.find(
            user => user.active && user.email.toLowerCase() === lookup.email
          )
          if (!match) return { ...unlinked, answer: refused }
          if (memberIsExcluded(this.state, match.id)) {
            return {
              ...unlinked,
              answer: denied,
              refusedFor: 'message, email of an excluded member',
            }
          }
          return {
            ...unlinked,
            answer: 'message 200',
            userId: match.id,
            active: { userId: match.id, origin: 'email' },
          }
        }
        default:
          return { ...unlinked, answer: refused }
      }
    }

    private predictDecision(kind: 'buttonClick' | 'typedReply', key: Key): Prediction {
      const check = this.predictCheck(key)
      const accepted =
        check.active !== null &&
        (kind === 'buttonClick' || activeRowsOf(this.state, key).length > 0)
      return {
        ...check,
        answer: accepted ? `${kind} accepted` : `${kind} 403 medium_identity_not_verified`,
        userId: accepted ? check.active!.userId : undefined,
      }
    }

    private predictWrite(
      answer: string,
      active: Prediction['active'],
      ended: Prediction['ended']
    ): Prediction {
      const calls = { secret: 0, auth: 0, users: 0 }
      return { answer, active, ended, stamped: false, calls, pause: 'unchanged' }
    }

    private predictConfirm(key: Key, userId: string): Prediction {
      const active = activeIdentityOf(this.state, key)
      const same = active && { userId: active.userId, origin: active.origin }
      const refuse = (refusedFor: string): Prediction => ({
        ...this.predictWrite('confirm slack_target_not_found', same, null),
        refusedFor,
      })
      if (memberIsExcluded(this.state, userId)) {
        return refuse(
          active
            ? 'confirm, excluded member on a held key'
            : 'confirm, excluded member on a free key'
        )
      }
      if (active && active.userId !== userId) {
        return this.predictWrite('confirm medium_identity_already_bound', same, null)
      }
      if (keyIsExcluded(this.state, key)) return refuse('confirm, key of an excluded member')
      return this.predictWrite('confirm ok', { userId, origin: 'code' }, null)
    }

    private predictUnlink(key: Key, reason: EndReason, answer: string): Prediction {
      const active = activeIdentityOf(this.state, key)
      return this.predictWrite(answer, null, active && { id: active.id, reason })
    }

    // --- the judge: every stored change needs a rule that allows it ---

    private see(op: Op, state: Snapshot): void {
      if (!op.key) return
      const active = activeIdentityOf(state, op.key)
      if (!active) op.seen.noActive = true
      else {
        op.seen.owners.add(active.userId)
        const email = emailOf(state, active.userId)
        if (email) op.seen.ownerEmails.add(email)
        if (active.origin === 'code') op.seen.codeLink = true
        else if (active.due) op.seen.dueEmailLink = true
      }
      if (!state.pause) op.seen.open = true
    }

    private async judge(candidates: Op[]): Promise<void> {
      if (this.boundaryError) fail(null, this.boundaryError.message)
      const name = this.trace.at(-1)!.split(':')[0]!
      const op = candidates.find(candidate => candidate.name === name)
      if (!op) return fail(null, 'the released call is unknown', name)
      const before = this.state
      const after = await this.read()
      this.state = after
      if (op.error) fail(op, `threw ${op.error instanceof Error ? op.error.stack : op.error}`)
      this.judgeIdentities(op, before, after)
      this.judgeExclusions(op, before, after)
      this.judgePause(op, before, after)
      this.judgeCalls(op)

      const changed =
        JSON.stringify({ ...before, pause: before.pause?.cause }) !==
        JSON.stringify({ ...after, pause: after.pause?.cause })
      const usersChanged = JSON.stringify(before.users) !== JSON.stringify(after.users)
      const slackChanged = op.key === null && op.applied
      // An administrator's removal excludes the member from the workspace, so it
      // can change the answer of a call on the other key.
      const excludedNow = before.exclusions.length !== after.exclusions.length
      for (const other of this.inFlight()) {
        if (other === op || !other.before) continue
        other.overlapped = true
        op.overlapped = true
        const sameKey = op.key !== null && op.key === other.key && (changed || op.applied)
        const sharedLookup = op.calls.secret > 0 || op.probe
        if (sameKey || excludedNow || usersChanged || slackChanged || sharedLookup) {
          other.disturbed = true
        }
        this.see(other, after)
      }
      if (op.before) this.see(op, after)
      if (op.state === 'done') this.judgeAnswer(op, after)
    }

    private judgeIdentities(op: Op, before: Snapshot, after: Snapshot): void {
      const kind = op.spec.kind
      const checking = CHECKING_KINDS.has(kind)
      const earlier = new Map(before.identities.map(row => [row.id, row]))
      const newEvents = after.events
      const endedHere: StoredIdentity[] = []
      if (before.identities.some(row => !after.identities.some(next => next.id === row.id))) {
        fail(op, 'deleted an identity')
      }
      for (const row of after.identities) {
        const old = earlier.get(row.id)
        if (!old) {
          const others = before.identities.filter(other => other.account === row.account)
          const allowed =
            row.origin === 'email'
              ? kind === 'message' &&
                others.length === 0 &&
                op.lookup?.kind === 'email' &&
                op.lookup.email === emailOf(before, row.userId)
              : kind === 'codeConfirm' &&
                op.userId === row.userId &&
                !others.some(other => other.active) &&
                !keyIsExcluded(before, op.key!)
          if (!allowed) fail(op, `created a ${row.origin} link it may not create`, { row, others })
          if (row.origin === 'code' && others.some(o => o.reason === 'email_revalidation')) {
            count('code confirm after an end by the check')
          }
          continue
        }
        if (old.userId !== row.userId || old.account !== row.account) fail(op, 'moved a link', row)
        if (old.active && !row.active) {
          endedHere.push(old)
          const allowed =
            row.reason === 'email_revalidation'
              ? checking && old.origin === 'email' && row.origin === 'email' && op.key !== null
              : row.reason === 'retire'
                ? kind === 'retire' && op.userId === old.userId
                : row.reason === 'admin_removal'
                  ? kind === 'adminRemoval' && op.userId === old.userId
                  : (kind === 'userUnlink' || kind === 'unlinkIdentity') && op.userId === old.userId
          if (!allowed) fail(op, `ended a link it may not end`, { old, row })
          if (row.reason === 'email_revalidation') this.judgeEnd(op, old, before, after)
        } else if (!old.active && row.active) {
          const allowed =
            kind === 'codeConfirm' &&
            old.reason === 'user_unlink' &&
            op.userId === old.userId &&
            row.origin === 'code' &&
            !keyIsExcluded(before, op.key!)
          if (!allowed) fail(op, 'activated an ended link', { old, row })
          count('code confirm on the own unlinked link')
        } else if (old.reason !== row.reason) fail(op, 'changed an end reason', { old, row })
        if (old.origin !== row.origin) {
          const allowed =
            row.origin === 'code' && kind === 'codeConfirm' && op.userId === old.userId
          if (!allowed) fail(op, 'changed an origin', { old, row })
          if (old.active) count('code confirm of an active email link')
        }
        if (old.checkedAt !== row.checkedAt && kind !== 'codeConfirm') {
          const lookup = op.lookup
          const allowed =
            checking &&
            old.active &&
            old.origin === 'email' &&
            (lookup?.kind === 'external_team' ||
              lookup?.kind === 'no_email' ||
              (lookup?.kind === 'email' && lookup.email === emailOf(before, old.userId)))
          if (!allowed) fail(op, 'stamped a link it may not stamp', { old, row, lookup })
          count(`stamped after ${lookup!.kind}`)
          const { before: atStart } = op
          if (
            lookup?.kind === 'email' &&
            atStart &&
            lookup.email !== emailOf(atStart, old.userId) &&
            activeIdentityOf(atStart, op.key!)?.id === old.id
          ) {
            const inTheEnd = this.trace.at(-1) === `${op.name}:transaction`
            count(
              `kept because the member took the email before the ${inTheEnd ? 'end' : 'comparison'}`
            )
          }
        }
      }
      const checkEnds = endedHere.filter(
        old => after.identities.find(row => row.id === old.id)!.reason === 'email_revalidation'
      )
      if (newEvents.length !== checkEnds.length) {
        fail(op, 'the events and the ends by the check differ', { newEvents, checkEnds })
      }
      this.knownEvents.push(...newEvents.map(event => event.id))
      this.endsByCheck += checkEnds.length
      after.events = []
    }

    // Only an administrator's removal excludes, and it excludes the member it
    // removed. From then on the member holds no link in the workspace.
    private judgeExclusions(op: Op, before: Snapshot, after: Snapshot): void {
      const removed =
        op.spec.kind === 'adminRemoval' &&
        after.identities.some(
          row =>
            row.reason === 'admin_removal' &&
            before.identities.some(o => o.id === row.id && o.active)
        )
      const added = { userId: op.userId!, kind: 'slack_workspace', scope: WORKSPACE }
      const expected = [...before.exclusions, ...(removed ? [added] : [])]
      const byUser = (a: StoredExclusion, b: StoredExclusion) => a.userId.localeCompare(b.userId)
      expect(after.exclusions, `${op.name}: the active exclusions`).toEqual(expected.sort(byUser))
      const kept = after.identities.filter(row => row.active && memberIsExcluded(after, row.userId))
      if (kept.length > 0) fail(op, 'left an excluded member with a link', kept)
    }

    private judgeEnd(op: Op, ended: StoredIdentity, before: Snapshot, after: Snapshot): void {
      const { lookup } = op
      const outcome =
        lookup?.kind === 'email' && lookup.email !== emailOf(before, ended.userId)
          ? 'email_changed'
          : lookup?.kind === 'not_email_linkable'
            ? 'not_email_linkable'
            : null
      if (!outcome) fail(op, 'ended a link without an end outcome', { lookup, ended })
      if (!op.seen.dueEmailLink) fail(op, 'ended a link that was not due', ended)
      op.endedByOwnCheck = true
      if (activeRowsOf(after, op.key!).length > 0) fail(op, 'left an active account row')
      const rowIds = after.accounts.filter(row => row.account === ended.account).map(row => row.id)
      if (after.preferences.some(preference => rowIds.includes(preference.accountId))) {
        fail(op, 'left a preference for a row of the ended key')
      }
      if (
        before.preferences.some(preference =>
          activeRowsOf(before, op.key!).some(row => row.id === preference.accountId)
        )
      ) {
        count('end cleared a preference')
      }
      const [event] = after.events
      const expected = {
        targetRef: `external_channel_identity:${ended.id}`,
        targetUserId: ended.userId,
        outcome: 'committed',
        payload: { reason_code: outcome, resource_class: 'slack' },
      }
      const { id: _id, ...stored } = event ?? { id: null }
      expect(stored, `${op.name}: the event of the end`).toEqual(expected)
      count(`ended ${outcome}`)
    }

    private judgePause(op: Op, before: Snapshot, after: Snapshot): void {
      const checking = CHECKING_KINDS.has(op.spec.kind)
      const old = before.pause
      const now = after.pause
      const until = (pause: StoredPause | null) => pause?.seconds ?? Number.NEGATIVE_INFINITY
      const { lookup } = op
      const failure =
        lookup?.kind === 'failed'
          ? { cause: 'failed', seconds: lookup.retryAfter ?? DEFAULT_PAUSE_SECONDS }
          : lookup?.kind === 'permission_missing'
            ? { cause: 'permission_missing', seconds: DEFAULT_PAUSE_SECONDS }
            : null
      if (old && !now) {
        if (!op.probe || !lookup || failure) fail(op, 'dropped a pause', { old, lookup })
        count('probe opened the channel')
        return
      }
      // Reading the row later only makes the time left smaller.
      if (!now || until(now) <= until(old) + 0.001) return
      if (!checking) fail(op, 'wrote a pause', { old, now })
      if (old && !old.live && !lookup) {
        if (now.seconds > PROBE_HOLD_SECONDS) fail(op, 'held the probe too long', now)
        op.probe = true
        count('probe claimed')
        return
      }
      if (!failure) fail(op, 'wrote a pause without a failure', { old, now, lookup })
      if (now.seconds > failure!.seconds || now.seconds < failure!.seconds - 5) {
        fail(op, 'paused for another time', { now, failure })
      }
      if (now.cause !== failure!.cause) fail(op, 'paused with another cause', { now, failure })
      count(`paused ${failure!.cause}`)
    }

    // A lookup needs a due email link or an unlinked sender, and an open
    // channel or the probe's claim.
    private judgeCalls(op: Op): void {
      const { secret, auth, users } = op.calls
      if (secret + auth + users === 0) return
      if (secret > 1 || auth > 1 || users > 1) fail(op, 'made two lookups', op.calls)
      const reason = op.seen.dueEmailLink || (op.spec.kind === 'message' && op.seen.noActive)
      if (!CHECKING_KINDS.has(op.spec.kind) || !reason) {
        fail(op, 'made a lookup nothing asked for', op.calls)
      }
      if (!op.seen.open && !op.probe) fail(op, 'made a lookup in a paused channel', op.calls)
    }

    private judgeAnswer(op: Op, after: Snapshot): void {
      const { result, spec } = op
      if (!op.applied || !result) return
      count(`command ${spec.kind}`)
      count(`answer ${result.label}`)
      if (op.seen.dueEmailLink && op.lookup) count(`checked ${op.lookup.kind}`)
      if ((spec.kind === 'userUnlink' || spec.kind === 'adminRemoval') && !result.ok) {
        const holder = activeIdentityOf(after, op.key!)
        if (holder && holder.userId !== op.userId) {
          count('an unlink left the link another person made in the meantime')
        }
      }
      if (op.key && CHECKING_KINDS.has(spec.kind)) {
        const active = activeIdentityOf(after, op.key)
        const endKind =
          op.lookup?.kind === 'not_email_linkable' ||
          (op.lookup?.kind === 'email' && !op.seen.ownerEmails.has(op.lookup.email))
        if (result.ok) {
          if (!op.seen.owners.has(result.userId!)) {
            fail(op, 'admitted a person no active link named', result)
          }
          if (endKind && !op.seen.codeLink) {
            fail(op, 'admitted through the email link its own lookup refuted', op.lookup)
          }
        }
        if (endKind && op.seen.dueEmailLink && !op.endedByOwnCheck) {
          count('end overtaken by another writer')
          if (active?.origin === 'code' && op.before) {
            const was = activeIdentityOf(op.before, op.key)
            if (was?.id === active.id && result.ok) count('end overtaken by a code confirm')
          }
        }
        if (op.overlapped && op.endedByOwnCheck) count('end with other calls in flight')
      }
      if (op.disturbed || !op.prediction) return
      this.comparePrediction(op, op.prediction, result, after)
    }

    private comparePrediction(
      op: Op,
      prediction: Prediction & { checked?: string },
      result: Answer,
      after: Snapshot
    ): void {
      const before = op.before!
      const active = activeIdentityOf(after, op.key!)
      const old = activeIdentityOf(before, op.key!)
      const ended = old ? after.identities.find(row => row.id === old.id && !row.active) : undefined
      expect(
        {
          answer: result.label,
          userId: result.ok && CHECKING_KINDS.has(op.spec.kind) ? result.userId : undefined,
          active: active && { userId: active.userId, origin: active.origin },
          ended: ended ? { id: ended.id, reason: ended.reason } : null,
          calls: op.calls,
        },
        `${op.name}: the exact answer, after\n    ${this.trace.join('\n    ')}`
      ).toEqual({
        answer: prediction.answer,
        userId: prediction.userId,
        active: prediction.active,
        ended: prediction.ended,
        calls: prediction.calls,
      })
      if (prediction.stamped && active!.due) fail(op, 'did not stamp the link it kept')
      if (!prediction.stamped && old && active?.id === old.id && active.origin === 'email') {
        if (active.checkedAt !== old.checkedAt) fail(op, 'stamped a link it only kept')
      }
      if (prediction.pause === 'none' && after.pause) fail(op, 'left a pause', after.pause)
      if (typeof prediction.pause === 'object') {
        if (!after.pause?.live || after.pause.cause !== prediction.pause.cause) {
          fail(op, 'left the channel open after a failure', after.pause)
        }
      }
      if (prediction.checked && prediction.checked !== 'not due') {
        count(`exact check: ${prediction.checked}`)
      }
      if (prediction.checked === 'not due' && old) count(`exact: ${old.origin} link not due`)
      if (prediction.refusedFor) count(`exact refusal: ${prediction.refusedFor}`)
      count(`exact ${op.spec.kind}`)
    }

    // --- at rest ---

    private checkAtRest(): void {
      const { state } = this
      const ends = state.identities.filter(row => row.reason === 'email_revalidation')
      if (ends.some(row => row.origin !== 'email')) fail(null, 'the check ended a code link', ends)
      if (
        ends.length !== this.endsByCheck ||
        this.knownEvents.length - this.earlierEvents !== ends.length
      ) {
        fail(null, 'the stored ends, the events and the judged ends differ')
      }
      for (const key of KEYS) {
        const rows = identitiesOf(state, key)
        const active = rows.filter(row => row.active)
        if (active.length > 1) fail(null, `two active links of ${key}`, active)
        const owner = active[0]?.userId
        if (activeRowsOf(state, key).some(row => row.userId !== owner)) {
          fail(null, `an active account row of ${key} without its link`, state.accounts)
        }
        if (owner && !emailOf(state, owner)) fail(null, `${key} is linked to a retired member`)
        if (active[0]?.origin === 'email' && rows.length > 1) {
          fail(null, `${key} was linked by email again after an end`, rows)
        }
      }
    }

    // A preference for a linked row, so that an end has one to clear.
    private async preferLinkedRows(): Promise<void> {
      await pool.query(
        `INSERT INTO user_notification_preferences (user_id, preferred_medium, preferred_account_id)
         SELECT DISTINCT ON (user_id) user_id, 'slack', id
           FROM workflow_approval_medium_accounts WHERE disabled_at IS NULL
         ON CONFLICT (user_id) DO UPDATE SET preferred_account_id = EXCLUDED.preferred_account_id`
      )
      this.state = await this.read()
    }

    async passTime(ms: number): Promise<void> {
      const age = `${ms / 1000} seconds`
      await pool.query(
        `UPDATE external_channel_identities SET email_checked_at = email_checked_at - $1::interval`,
        [age]
      )
      await pool.query(
        `UPDATE external_channel_unmatched_senders SET looked_up_at = looked_up_at - $1::interval`,
        [age]
      )
      await pool.query(`UPDATE users SET email_set_at = email_set_at - $1::interval`, [age])
      await pool.query(
        `UPDATE external_channel_lookup_pauses SET paused_until = paused_until - $1::interval`,
        [age]
      )
      clockOffsetMs += ms
      this.trace.push(`${ms / 1000} seconds pass`)
      this.state = await this.read()
    }
  }

  // -------------------------------------------------------------------------
  // The boundary doubles.

  const gatewayDouble = {
    async getResource(plural: string, name: string, namespace: string) {
      const op = opStore.getStore()
      // A read inside a transaction does not stop: it would hold row locks.
      if (op && world && !transactionStore.getStore()) await world.park(op, 'channel')
      if (plural !== 'communicationchannels' || namespace !== NS || name !== CHANNEL) {
        throw notFound()
      }
      return {
        metadata: { name, namespace },
        spec: {
          hostRef: HOST,
          credentialsSecretRef: { name: `cc-${CHANNEL}-credentials` },
          slackSettings: { workspaceId: WORKSPACE },
          access: { users: world ? [...world.userIds] : [] },
        },
      }
    },
    async getSecret(name: string) {
      if (!world || name !== `cc-${CHANNEL}-credentials`) throw notFound()
      await world.readSecret()
      return { data: { 'slack-bot-token': Buffer.from(world.token).toString('base64') } }
    },
    async listResource() {
      return []
    },
  }
  const gateway = gatewayDouble as unknown as K8sGateway

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `recheckmodel_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
    const url = new URL(adminUrl!)
    url.pathname = `/${database}`
    pool = new Pool({ connectionString: url.toString(), max: 20 })
    hooks.databasePool = pool
    await initDb({ connect: () => pool.connect() })
    retireActorId = randomUUID()
    await pool.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'model-retire-fixture', 'admin', 'active')`,
      [retireActorId, `recheck-model-actor-${retireActorId}`]
    )
    hooks.aroundTransaction = async run => {
      const op = opStore.getStore()
      if (op && world && !transactionStore.getStore()) {
        await world.park(op, 'transaction')
        return transactionStore.run(true, run)
      }
      return run()
    }
    previousRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = SLACK_ROOT
    const realFetch = globalThis.fetch
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const target = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input : input.url
      )
      if (target.origin !== new URL(SLACK_ROOT).origin) return realFetch(input, init)
      if (!world) throw new Error('recheck_model_slack_call_outside_a_run')
      return world.slack(target, init)
    })
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs)
    restores.push(
      () => fetchSpy.mockRestore(),
      () => nowSpy.mockRestore()
    )
  })

  afterAll(async () => {
    try {
      for (const restore of restores) restore()
      hooks.aroundTransaction = null
      config.workflowApprovalSlackApiRoot = previousRoot
      if (pool) await endPoolAndWaitForClients(pool)
      await adminPool.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    } finally {
      await adminPool?.end()
    }
  })

  async function prepare(run: World, initial: Initial): Promise<void> {
    await pool.query(
      `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                external_channel_lookup_pauses, workflow_approval_medium_accounts,
                workflow_approval_medium_challenges, user_notification_preferences,
                notification_deliveries, workflow_approval_provider_events,
                workflow_approval_trigger_intents, workflow_approval_requests,
                user_workflow_triggers, team_members, teams, user_agents,
                desktop_user_retirement_operations, users CASCADE`
    )
    const old = await pool.query<{ event_id: string }>(
      `SELECT event_id FROM administrative_events WHERE action = 'external_channel_link_ended'`
    )
    run.knownEvents = old.rows.map(row => row.event_id)
    run.earlierEvents = run.knownEvents.length
    for (const [slot, id] of run.userIds.entries()) {
      await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'model fixture')`, [
        id,
        EMAILS[slot],
      ])
      await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [id, HOST])
      await pool.query(
        `INSERT INTO user_workflow_triggers (user_id, recipe_namespace, recipe_name)
         VALUES ($1, $2, 'recipe')`,
        [id, SANDBOX_NS]
      )
    }
    for (const key of KEYS) {
      const { seed, owner } = initial[key]
      if (seed === 'none') continue
      const withRow = seed === 'email link checked days ago'
      await pool.query(
        `INSERT INTO external_channel_identities
           (user_id, medium, provider_scope_id, provider_account_id, origin, email_checked_at)
         VALUES ($1, 'slack', $2, $3, 'email', CASE WHEN $4 THEN now() - interval '3 days' END)`,
        [run.userIds[owner], WORKSPACE, PROVIDER_USER[key], withRow]
      )
      if (!withRow) continue
      await pool.query(
        `INSERT INTO workflow_approval_medium_accounts
           (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id,
            communication_channel_ref, verified_at, projected)
         VALUES ($1, 'slack', $2, $3, $4, $5, now(), true)`,
        [run.userIds[owner], PROVIDER_USER[key], WORKSPACE, CONVERSATION[key], REF]
      )
    }
    run.state = await run.read()
  }

  class ModelCommand implements fc.AsyncCommand<object, World> {
    constructor(
      readonly spec: CommandSpec,
      readonly joins: boolean
    ) {}

    check(): boolean {
      return true
    }

    async run(_model: object, run: World): Promise<void> {
      const { spec } = this
      const time = spec.kind === 'passOneDay' || spec.kind === 'passTwoMinutes'
      if (!this.joins || time || run.inFlight().length >= MAX_IN_FLIGHT) await run.drain()
      if (time) {
        await run.passTime(spec.kind === 'passOneDay' ? DAY_MS : TWO_MINUTES_MS)
        count(`command ${spec.kind}`)
        return
      }
      run.launch(spec)
    }

    toString(): string {
      return `${this.joins ? '+' : ''}${JSON.stringify(this.spec)}`
    }
  }

  type Rival =
    | 'ownerConfirms'
    | 'otherConfirms'
    | 'ownerTakesSlackEmail'
    | 'userUnlink'
    | 'adminRemoval'
    | 'message'

  // A day after the last check, Slack answers for the link of one key while other
  // calls on that key are in flight. They start with the check, or once it has
  // its answer and is about to write. The scheduler picks the order.
  class RaceCommand implements fc.AsyncCommand<object, World> {
    constructor(
      readonly key: Key,
      readonly answer: UserAnswer,
      readonly checker: 'message' | 'buttonClick' | 'typedReply',
      readonly rivals: Rival[],
      readonly rivalsStart: 'with the check' | 'before its transaction'
    ) {}

    check(): boolean {
      return true
    }

    async run(_model: object, run: World): Promise<void> {
      await run.drain()
      await run.passTime(DAY_MS)
      run.answers[this.key] = this.answer
      run.auth = 'ok'
      run.failure = null
      const { key } = this
      const owner = activeIdentityOf(run.state, key)?.userId
      const slot: Slot = owner === run.userIds[1] ? 1 : 0
      run.launch(
        this.checker === 'message'
          ? { kind: 'message', key, uploads: 0 }
          : { kind: this.checker, key }
      )
      if (this.rivalsStart === 'before its transaction') await run.runToTransaction()
      for (const rival of this.rivals) {
        if (rival === 'ownerConfirms') run.launch({ kind: 'codeConfirm', key, slot })
        else if (rival === 'otherConfirms') {
          run.launch({ kind: 'codeConfirm', key, slot: slot === 0 ? 1 : 0 })
        } else if (rival === 'ownerTakesSlackEmail') {
          if (this.answer.kind === 'email') {
            run.launch({ kind: 'changeMemberEmail', slot, email: this.answer.email })
          }
        } else if (rival === 'message') run.launch({ kind: 'message', key, uploads: 0 })
        else run.launch({ kind: rival, key })
      }
      count('command race')
    }

    toString(): string {
      return `race${JSON.stringify([this.key, this.answer, this.checker, this.rivals, this.rivalsStart])}`
    }
  }

  // An administrator removes the holder of one key. The same person then writes
  // from the other key and tries a code there. Slack gives their address.
  class RemovedMemberCommand implements fc.AsyncCommand<object, World> {
    constructor(
      readonly key: Key,
      readonly unlinksOther: boolean
    ) {}

    check(): boolean {
      return true
    }

    async run(_model: object, run: World): Promise<void> {
      await run.drain()
      const { key } = this
      const other: Key = key === 's1' ? 's2' : 's1'
      const userId = activeRowsOf(run.state, key)[0]?.userId
      if (!userId) return
      const slot: Slot = userId === run.userIds[1] ? 1 : 0
      const email = EMAILS.indexOf(emailOf(run.state, userId)!)
      const steps: CommandSpec[] = [
        ...(this.unlinksOther ? [{ kind: 'userUnlink' as const, key: other }] : []),
        { kind: 'adminRemoval', key },
        { kind: 'setSlackAnswer', key: other, answer: { kind: 'email', email } },
        { kind: 'message', key: other, uploads: 0 },
        { kind: 'message', key: other, uploads: 0 },
        { kind: 'codeConfirm', key: other, slot },
      ]
      for (const step of steps) {
        run.launch(step)
        await run.drain()
      }
      count('command removed member')
    }

    toString(): string {
      return `removedMember${JSON.stringify([this.key, this.unlinksOther])}`
    }
  }

  const keyArb = fc.constantFrom<Key>('s1', 's1', 's2')
  const slotArb = fc.constantFrom<Slot>(0, 1)
  const answerArb: fc.Arbitrary<UserAnswer> = fc.oneof(
    { weight: 4, arbitrary: fc.record({ kind: fc.constant('email' as const), email: fc.nat(3) }) },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant('not_email_linkable' as const),
        account: fc.nat(2),
      }),
    },
    { weight: 2, arbitrary: fc.constant({ kind: 'external_team' as const }) },
    { weight: 2, arbitrary: fc.constant({ kind: 'no_email' as const }) }
  )
  const specArb: fc.Arbitrary<CommandSpec> = fc.oneof(
    {
      weight: 9,
      arbitrary: fc.record({
        kind: fc.constant('message' as const),
        key: keyArb,
        uploads: fc.constantFrom<0 | 2>(0, 0, 0, 2),
      }),
    },
    { weight: 3, arbitrary: fc.record({ kind: fc.constant('buttonClick' as const), key: keyArb }) },
    { weight: 3, arbitrary: fc.record({ kind: fc.constant('typedReply' as const), key: keyArb }) },
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant('codeConfirm' as const),
        key: keyArb,
        slot: slotArb,
      }),
    },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('userUnlink' as const), key: keyArb }) },
    {
      weight: 1,
      arbitrary: fc.record({ kind: fc.constant('adminRemoval' as const), key: keyArb }),
    },
    {
      weight: 2,
      arbitrary: fc.record({ kind: fc.constant('unlinkIdentity' as const), key: keyArb }),
    },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('retire' as const), slot: slotArb }) },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant('changeMemberEmail' as const),
        slot: slotArb,
        email: fc.nat(3),
      }),
    },
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant('setSlackAnswer' as const),
        key: keyArb,
        answer: answerArb,
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant('setSlackAuth' as const),
        auth: fc.constantFrom('other_team' as const, 'no_scope' as const),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant('slackFails' as const),
        failure: fc.record({
          method: fc.constantFrom('auth.test' as const, 'users.info' as const),
          status: fc.constantFrom<429 | 500>(429, 500),
          retryAfter: fc.constantFrom(null, 30, 300),
        }),
      }),
    },
    { weight: 4, arbitrary: fc.constant({ kind: 'passOneDay' as const }) },
    { weight: 2, arbitrary: fc.constant({ kind: 'passTwoMinutes' as const }) }
  )
  const commandArb = fc
    .tuple(specArb, fc.boolean())
    .map(([spec, joins]) => new ModelCommand(spec, joins))
  const checkerArb = fc.constantFrom(
    'message' as const,
    'buttonClick' as const,
    'typedReply' as const
  )
  const rivalsArb = fc.oneof(
    fc.array(
      fc.constantFrom<Rival>(
        'ownerConfirms',
        'ownerConfirms',
        'userUnlink',
        'adminRemoval',
        'message'
      ),
      { minLength: 1, maxLength: 3 }
    ),
    fc.constant<Rival[]>(['userUnlink', 'adminRemoval', 'otherConfirms'])
  )
  const rivalsStartArb = fc.constantFrom(
    'with the check' as const,
    'before its transaction' as const
  )
  const raceArb = fc.oneof(
    fc
      .tuple(keyArb, answerArb, checkerArb, rivalsArb, rivalsStartArb)
      .map(
        ([key, answer, checker, rivals, start]) =>
          new RaceCommand(key, answer, checker, rivals, start)
      ),
    // An address no member has at the start, so that the owner can take it.
    fc
      .tuple(keyArb, fc.constantFrom(2, 3), checkerArb, rivalsStartArb)
      .map(
        ([key, email, checker, start]) =>
          new RaceCommand(key, { kind: 'email', email }, checker, ['ownerTakesSlackEmail'], start)
      )
  )
  const anyCommandArb: fc.Arbitrary<fc.AsyncCommand<object, World>> = fc.oneof(
    { weight: 12, arbitrary: commandArb },
    { weight: 1, arbitrary: raceArb },
    {
      weight: 1,
      arbitrary: fc
        .tuple(fc.constantFrom(...KEYS), fc.boolean())
        .map(([key, unlinksOther]) => new RemovedMemberCommand(key, unlinksOther)),
    }
  )
  const seedArb = fc.record({
    seed: fc.constantFrom<Seed>(
      'none',
      'email link never checked, no row',
      'email link checked days ago'
    ),
    owner: slotArb,
  })
  const initialArb: fc.Arbitrary<Initial> = fc.record({ s1: seedArb, s2: seedArb })

  async function runModel(
    initial: Initial,
    scheduler: fc.Scheduler,
    drive: (run: World) => Promise<void>
  ): Promise<void> {
    const run = new World(scheduler, initial)
    world = run
    try {
      await prepare(run, initial)
      await drive(run)
      await run.drain()
    } finally {
      world = null
    }
  }

  const EXPECTED_COVERAGE = [
    'command message',
    'command message with uploads',
    'command buttonClick',
    'command typedReply',
    'command codeConfirm',
    'command userUnlink',
    'command adminRemoval',
    'command unlinkIdentity',
    'command retire',
    'request cancelled by a retire',
    'command changeMemberEmail',
    'command setSlackAnswer',
    'command setSlackAuth',
    'command slackFails',
    'command passOneDay',
    'command passTwoMinutes',
    'command race',
    'command removed member',
    'answer message 200',
    'answer message 404 medium_account_not_found',
    'answer message 403 communication_channel_access_denied',
    'answer message 502 email_lookup_failed',
    'answer message 403 lookup_permission_missing',
    'answer buttonClick accepted',
    'answer buttonClick 403 medium_identity_not_verified',
    'answer typedReply accepted',
    'answer typedReply 403 medium_identity_not_verified',
    'answer confirm ok',
    'answer confirm medium_identity_already_bound',
    'answer confirm slack_target_not_found',
    'exact refusal: message, removed key',
    'exact refusal: message, link that ended otherwise',
    'exact refusal: message, email of an excluded member',
    'exact refusal: message, remembered excluded member',
    'exact refusal: confirm, excluded member on a held key',
    'exact refusal: confirm, excluded member on a free key',
    'exact refusal: confirm, key of an excluded member',
    'exact check: email equal',
    'exact check: email different',
    'exact check: not_email_linkable',
    'exact check: external_team',
    'exact check: no_email',
    'exact check: workspace_mismatch',
    'exact check: failed',
    'exact check: permission_missing',
    'exact check: paused',
    'exact: code link not due',
    'exact: email link not due',
    'ended email_changed',
    'ended not_email_linkable',
    'end cleared a preference',
    'end with other calls in flight',
    'end overtaken by a code confirm',
    'code confirm after an end by the check',
    'kept because the member took the email before the comparison',
    'kept because the member took the email before the end',
    'an unlink left the link another person made in the meantime',
    'code confirm of an active email link',
    'code confirm on the own unlinked link',
    'stamped after email',
    'stamped after external_team',
    'stamped after no_email',
    'paused failed',
    'paused permission_missing',
    'probe claimed',
    'probe opened the channel',
    'auth.test answered from the cache',
  ]

  it('model: recheck, confirm, unlink and retire in any order', async () => {
    // Replay a failure with the seed, the path and the replayPath it printed.
    const seed = Number(process.env.MODEL_SEED ?? DEFAULT_SEED)
    const path = process.env.MODEL_PATH
    const replayPath = process.env.MODEL_REPLAY_PATH
    console.log(`[model seed] daily check of email links: ${seed}, ${NUM_RUNS} runs`)
    coverage.clear()
    const details = await fc.check(
      fc.asyncProperty(
        initialArb,
        fc.commands([anyCommandArb], { maxCommands: MAX_COMMANDS, size: 'max', replayPath }),
        fc.scheduler(),
        (initial, commands, scheduler) =>
          runModel(initial, scheduler, run =>
            fc.asyncModelRun(() => ({ model: {}, real: run }), commands)
          )
      ),
      { numRuns: NUM_RUNS, seed, ...(path ? { path } : {}) }
    )
    if (details.failed) {
      console.log(`[model failure] seed=${details.seed} path=${details.counterexamplePath}`)
      const cause = details.errorInstance
      const reason = cause instanceof Error ? cause.message : String(cause)
      throw new Error(`${await fc.asyncDefaultReportMessage(details)}\n${reason}`, { cause })
    }
    console.log(`[model coverage] ${JSON.stringify(Object.fromEntries([...coverage].sort()))}`)
    if (path) return
    expect(details.numRuns).toBe(NUM_RUNS)
    expect(EXPECTED_COVERAGE.filter(name => !((coverage.get(name) ?? 0) > 0))).toEqual([])
  }, 900_000)
})

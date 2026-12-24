import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import fc from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { createAdminUsersRouter } from '../src/routes/admin/users.js'
import { retireDesktopUser, updateAdminUserContext } from '../src/services/directory/users.js'
import { listExclusions, revertExclusion } from '../src/services/externalChannelExclusionService.js'
import {
  disableIdentityByIdForUser,
  listActiveIdentitiesWithoutAccount,
} from '../src/services/externalChannelIdentityRevocationService.js'
import {
  disableCommunicationChannelAccounts,
  resolveExternalChannelSender,
} from '../src/services/externalChannelIdentityService.js'
import {
  type ExternalChannelMediumAdapter,
  slackChannelMediumAdapter,
  teamsChannelMediumAdapter,
} from '../src/services/externalChannelMediumAdapters.js'
import { claimNotificationDeliveries } from '../src/services/notificationDeliveryQueueService.js'
import { acknowledgeNotificationDelivery } from '../src/services/notificationDeliveryTerminalService.js'
import { disableVerifiedMediumAccount } from '../src/services/workflowApprovalMediumIdentityService.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { matchButtonDecisionIdentity } from '../src/services/workflowApprovalMediumOperationalIdentityService.js'
import {
  listVerifiedMediumAccountsWithPreference,
  preferVerifiedMediumAccount,
} from '../src/services/workflowApprovalMediumPreferenceService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { resetChannelIdentityModel } from './helpers/resetChannelIdentityModel.js'
import {
  type TeamsBotConnectorFake,
  createTeamsBotConnectorFake,
  createTeamsGatewayFake,
} from './helpers/teamsIdentityFakes.js'
import {
  TEAMS_FIXTURE,
  slackFixtureChannel,
  slackFixtureSecretData,
  teamsFixtureChannel,
  teamsFixtureSecretData,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// Model-based test of the Slack and Teams identity commands on real
// PostgreSQL. fast-check generates rounds of commands over two media, two
// channels per medium (one of each Host), three people and two provider
// accounts per medium. The commands of one round run concurrently: each one
// parks at its start, and a message resolve also parks before the channel
// read, the member lookup, the Slack lookup and the grants read, while a
// fast-check scheduler decides which parked command goes next. After every
// round, with no command in flight, the database is compared with a trivial
// reference model: which person holds each provider account, which accounts
// were blocked by an unlink, a removal or a retirement, and the rows each
// person sees.
// A command does not park inside a transaction; a separate two-client
// property holds an email link inside its transaction while another client
// links and ends the same key.

const testState = vi.hoisted(() => ({
  databasePool: null as unknown,
  beforeQuery: null as null | ((text: string, viaPool: boolean) => Promise<void> | undefined),
}))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const queryText = (args: unknown[]): string => {
    const first = args[0] as string | { text?: string }
    return typeof first === 'string' ? first : (first?.text ?? '')
  }
  // Every query of the code under test passes the hook. `viaPool` is true for
  // a statement outside any transaction.
  const gatedQuery = async (
    target: { query: (...a: unknown[]) => Promise<unknown> },
    args: unknown[],
    viaPool: boolean
  ) => {
    const before = testState.beforeQuery?.(queryText(args), viaPool)
    if (before) await before
    return target.query(...args)
  }
  const wrapClient = (client: PoolClient): PoolClient =>
    new Proxy(client, {
      get(target, property) {
        if (property === 'query') {
          return (...args: unknown[]) =>
            gatedQuery(
              target as unknown as { query: (...a: unknown[]) => Promise<unknown> },
              args,
              false
            )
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
            gatedQuery(
              target as unknown as { query: (...a: unknown[]) => Promise<unknown> },
              args,
              true
            )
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
// Without a database the suite does not run; `realPostgres.requirement.ts`
// fails the file when a run requires the database and it is missing.
const describeRealPostgres = describe.runIf(Boolean(adminUrl))

const SEED = Number(process.env.MODEL_SEED ?? 20261217)
const NUM_RUNS = 200
const MAX_ROUNDS = 14
const QUIESCE_TIMEOUT_MS = 20_000

const NS = TEAMS_FIXTURE.namespace
const HOST = TEAMS_FIXTURE.hostRef
const OTHER_HOST = TEAMS_FIXTURE.otherHostRef
const TENANT = TEAMS_FIXTURE.tenantId
const WORKSPACE = 'T0MODELWS'
const SLACK_ROOT = 'https://slack.fixture.invalid/api'
const SERVICE_URL = TEAMS_FIXTURE.serviceUrl

type Medium = 'slack' | 'teams'
type Ch = 'TA' | 'TB' | 'SA' | 'SB'
type Acct = 't1' | 't2' | 's1' | 's2'
type Person = 0 | 1 | 2
type Named = 'own' | 'other'

const MEDIA: Medium[] = ['slack', 'teams']
const CHANNELS: Ch[] = ['TA', 'TB', 'SA', 'SB']
const ACCOUNTS: Acct[] = ['t1', 't2', 's1', 's2']
const PEOPLE: Person[] = [0, 1, 2]
const CHANNELS_OF: Record<Medium, [Ch, Ch]> = { teams: ['TA', 'TB'], slack: ['SA', 'SB'] }
const ACCOUNTS_OF: Record<Medium, [Acct, Acct]> = { teams: ['t1', 't2'], slack: ['s1', 's2'] }
const CHANNEL_NAME: Record<Ch, string> = {
  TA: 'teams-model-a',
  TB: 'teams-model-b',
  SA: 'slack-model-a',
  SB: 'slack-model-b',
}
const CHANNEL_OF_NAME: Record<string, Ch> = Object.fromEntries(
  CHANNELS.map(ch => [CHANNEL_NAME[ch], ch])
) as Record<string, Ch>
const CHANNEL_HOST: Record<Ch, string> = { TA: HOST, TB: OTHER_HOST, SA: HOST, SB: OTHER_HOST }
// Teams accounts: the Entra object id is the key; the sender id is the row's user id.
const OBJECT_ID: Record<'t1' | 't2', string> = {
  t1: TEAMS_FIXTURE.objectUserId,
  t2: TEAMS_FIXTURE.otherObjectUserId,
}
const SENDER_ID: Record<'t1' | 't2', string> = {
  t1: 'teams-sender-model-1',
  t2: 'teams-sender-model-2',
}
const SLACK_USER: Record<'s1' | 's2', string> = { s1: 'U0MODELONE', s2: 'U0MODELTWO' }
// Each account's provider email is the initial email of person 0 or person 1.
const ACCOUNT_EMAIL_SLOT: Record<Acct, number> = { t1: 0, t2: 1, s1: 0, s2: 1 }

function mediumOf(x: Ch | Acct): Medium {
  return x.startsWith('t') || x.startsWith('T') ? 'teams' : 'slack'
}

function ref(ch: Ch): string {
  return `${NS}/${CHANNEL_NAME[ch]}`
}

function adapterOf(medium: Medium): ExternalChannelMediumAdapter {
  return medium === 'teams' ? teamsChannelMediumAdapter : slackChannelMediumAdapter
}

function scopeOf(medium: Medium): string {
  return medium === 'teams' ? TENANT : WORKSPACE
}

/** The identity key's account id: the lower-case object id, or the Slack user id. */
function keyAccountId(acct: Acct): string {
  return acct === 't1' || acct === 't2' ? OBJECT_ID[acct] : SLACK_USER[acct]
}

/** The account named by a key column value, compared without case. */
function acctOfKey(medium: Medium, accountId: string): Acct | undefined {
  return ACCOUNTS_OF[medium].find(
    acct => keyAccountId(acct).toLowerCase() === accountId.toLowerCase()
  )
}

function conversation(acct: Acct, conv: 'x' | 'y'): string {
  return mediumOf(acct) === 'teams'
    ? `19:model-${acct}-${conv}@thread.tacv2`
    : `D0${acct.toUpperCase()}${conv.toUpperCase()}`
}

function slotEmail(slot: number): string {
  return `member${slot}@fixture.example.test`
}

function namedHost(ch: Ch, named: Named): string {
  const own = CHANNEL_HOST[ch]
  return named === 'own' ? own : own === HOST ? OTHER_HOST : HOST
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

type Deferred<T = void> = {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => {
    resolve = res
  })
  return { promise, resolve }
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
// Commands.

type Op =
  | { kind: 'resolve'; acct: Acct; ch: Ch; named: Named; conv: 'x' | 'y'; upper: boolean }
  | { kind: 'confirm'; person: Person; acct: Acct; ch: Ch; upper: boolean }
  | { kind: 'unlink'; acct: Acct }
  | { kind: 'adminRemove'; acct: Acct }
  | {
      kind: 'deleteIdentity'
      medium: Medium
      lister: Person
      caller: Person
      via: 'admin' | 'person'
      index: 0 | 1
    }
  | { kind: 'deleteDisabledRow'; acct: Acct }
  | { kind: 'claimAck'; acct: Acct; ch: Ch }
  | { kind: 'decide'; acct: Acct; ch: Ch; named: Named }
  | { kind: 'prefer'; acct: Acct }

type EnvOp =
  | { kind: 'grant'; person: Person; host: 'own' | 'other'; on: boolean }
  | { kind: 'access'; person: Person; ch: Ch; on: boolean }
  | { kind: 'deleteChannel'; ch: Ch }
  | { kind: 'restoreChannel'; ch: Ch }
  | { kind: 'changeEmail'; person: Person; to: 0 | 1 | 2 | 3 }
  | { kind: 'retire'; person: Person }

type Round = { ops: Op[]; env: EnvOp | null }

/** The medium a command acts on; null for a command of both media. */
function opMedium(op: Op | EnvOp): Medium | null {
  switch (op.kind) {
    case 'resolve':
    case 'confirm':
    case 'unlink':
    case 'adminRemove':
    case 'deleteDisabledRow':
    case 'claimAck':
    case 'decide':
    case 'prefer':
      return mediumOf(op.acct)
    case 'deleteIdentity':
      return op.medium
    case 'access':
    case 'deleteChannel':
    case 'restoreChannel':
      return mediumOf(op.ch)
    case 'grant':
    case 'changeEmail':
    case 'retire':
      return null
  }
}

/** The accounts whose holder a command may change. */
function accountsTouched(op: Op): Acct[] {
  switch (op.kind) {
    case 'resolve':
    case 'confirm':
    case 'unlink':
    case 'deleteDisabledRow':
      return [op.acct]
    // An administrator's removal ends every link the member has in the workspace
    // or tenant, and both accounts of a medium are in the same one.
    case 'adminRemove':
      return [...ACCOUNTS_OF[mediumOf(op.acct)]]
    case 'deleteIdentity':
      return [...ACCOUNTS_OF[op.medium]]
    default:
      return []
  }
}

// ---------------------------------------------------------------------------
// Environment: the channels, their access entries, the Host grants, the
// people's emails and their lifecycle.

type Env = {
  exists: Record<Ch, boolean>
  access: Record<Ch, Set<Person>>
  grants: Record<string, Set<Person>>
  emails: string[]
  retired: Set<Person>
}

function cloneEnv(env: Env): Env {
  return {
    exists: { ...env.exists },
    access: Object.fromEntries(CHANNELS.map(ch => [ch, new Set(env.access[ch])])) as Record<
      Ch,
      Set<Person>
    >,
    grants: { [HOST]: new Set(env.grants[HOST]), [OTHER_HOST]: new Set(env.grants[OTHER_HOST]) },
    emails: [...env.emails],
    retired: new Set(env.retired),
  }
}

/** Whether the person may use the channel through the named Host. */
function canAccess(env: Env, person: Person, ch: Ch, host: string): boolean {
  return (
    env.exists[ch] &&
    host === CHANNEL_HOST[ch] &&
    !env.retired.has(person) &&
    env.grants[host]!.has(person) &&
    env.access[ch].has(person)
  )
}

// ---------------------------------------------------------------------------
// Interleaving: every command parks at its start; a resolve also parks at its
// lookup gates outside any transaction. The driver waits until every command
// is parked or finished before the scheduler releases the next one.

type Gate = 'start' | 'C' | 'M' | 'L' | 'G'

type Actor = {
  name: string
  resolve: boolean
  state: 'running' | 'parked' | 'done'
  stop: Deferred
  inTransaction: boolean
  accessReads: number
  enteredLink: boolean
}

const actorStore = new AsyncLocalStorage<Actor>()

// Two-client park point: holds one transaction before the first statement that
// matches, while another client runs.
type ParkPoint = { pattern: RegExp; reached: Deferred; release: Deferred; hit: boolean }

function parkPoint(pattern: RegExp): ParkPoint {
  return { pattern, reached: deferred(), release: deferred(), hit: false }
}

const lockStore = new AsyncLocalStorage<{ park: ParkPoint }>()

const gateParks = new Map<Gate, number>()

class Interleaver {
  readonly actors: Actor[] = []

  constructor(private readonly scheduler: fc.Scheduler) {}

  async park(actor: Actor, gate: Gate): Promise<void> {
    gateParks.set(gate, (gateParks.get(gate) ?? 0) + 1)
    actor.state = 'parked'
    actor.stop.resolve()
    const label = `${actor.name}:${gate}`
    await this.scheduler.schedule(Promise.resolve(label), label)
    actor.stop = deferred()
    actor.state = 'running'
  }

  spawn<T>(name: string, resolve: boolean, run: () => Promise<T>): Promise<T> {
    const actor: Actor = {
      name,
      resolve,
      state: 'running',
      stop: deferred(),
      inTransaction: false,
      accessReads: 0,
      enteredLink: false,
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
    while (this.scheduler.count() > 0) {
      await this.scheduler.waitOne()
      await this.quiesce()
    }
    const stuck = this.actors.filter(actor => actor.state !== 'done')
    if (stuck.length > 0) {
      throw new Error(`model_run_actor_not_finished:${stuck.map(a => a.name).join(',')}`)
    }
  }
}

/** Parks the current resolve at a lookup gate, unless it is inside a transaction. */
async function parkResolve(interleaver: Interleaver | null, gate: Gate): Promise<void> {
  const actor = actorStore.getStore()
  if (!interleaver || !actor?.resolve || actor.inTransaction || actor.state !== 'running') return
  await interleaver.park(actor, gate)
}

// ---------------------------------------------------------------------------
// Reference model: the holder of each account and the blocked accounts.

type Model = { holder: Map<Acct, string>; blocked: Set<Acct> }

type OpResult =
  | { kind: 'resolve'; ok: true; userId: string }
  | { kind: 'resolve'; ok: false; status: number; error: string }
  | { kind: 'confirm'; ok: boolean; userId: string; error?: string }
  | { kind: 'removed'; removed: boolean; owner: string | null }
  | {
      kind: 'deleteIdentity'
      removed: boolean
      refused: string | null
      crossPerson: boolean
      acct: Acct | undefined
    }
  | { kind: 'claimAck'; claimed: boolean; audience: string; recipient: Acct | null }
  | { kind: 'decide'; status: string; userId: string | null; reason: string | null }
  | { kind: 'prefer'; projectedRefused: number; ownAccepted: number }
  | { kind: 'skipped' }

type Liveness = Record<
  Medium,
  {
    link: number
    refusal: number
    removal: number
    decision: number
    claim: number
    s2: number
    access: number
  }
>

describeRealPostgres('Slack and Teams identity commands, reference model (real PostgreSQL)', () => {
  let adminPool: Pool
  let pool: Pool
  let database: string
  let retireActorId: string
  let interleaver: Interleaver | null = null
  let userIds: string[] = []
  let slackToken = ''
  let env: Env
  let previousRoot: string
  let botConnector: TeamsBotConnectorFake
  const gatewayFake = createTeamsGatewayFake()
  const gateway = gatewayFake.gateway
  const liveness: Liveness = {
    slack: { link: 0, refusal: 0, removal: 0, decision: 0, claim: 0, s2: 0, access: 0 },
    teams: { link: 0, refusal: 0, removal: 0, decision: 0, claim: 0, s2: 0, access: 0 },
  }
  let maxAccessReads = 0
  let roundCount = 0
  const decisionOutcomes = new Map<string, number>()
  // Solo deletes of a disabled row whose end of the identity was predicted and checked.
  const predictedDeleteEnds: Record<Medium, number> = { slack: 0, teams: 0 }

  function personOf(userId: string): Person {
    const index = userIds.indexOf(userId)
    if (index < 0) throw new Error('model_unknown_user')
    return index as Person
  }

  function channelResource(ch: Ch) {
    const accessUsers = [...env.access[ch]].map(person => userIds[person]!)
    return mediumOf(ch) === 'teams'
      ? teamsFixtureChannel({
          name: CHANNEL_NAME[ch],
          hostRef: CHANNEL_HOST[ch],
          tenantId: TENANT,
          secretName: `cc-${CHANNEL_NAME[ch]}-credentials`,
          accessUsers,
        })
      : slackFixtureChannel({
          name: CHANNEL_NAME[ch],
          hostRef: CHANNEL_HOST[ch],
          workspaceId: WORKSPACE,
          secretName: `cc-${CHANNEL_NAME[ch]}-credentials`,
          accessUsers,
        })
  }

  function publishChannel(ch: Ch): void {
    if (env.exists[ch]) gatewayFake.setChannel(channelResource(ch))
    else gatewayFake.removeChannel(NS, CHANNEL_NAME[ch])
  }

  // The Slack Web API fake: `auth.test` with the email scope, and `users.info`
  // answering from the people's state at request time.
  async function slackFetch(url: URL, init: RequestInit | undefined): Promise<Response> {
    const headers = new Headers(init?.headers)
    const token = (headers.get('authorization') ?? '').split(' ')[1] ?? ''
    if (token !== slackToken)
      return new Response(JSON.stringify({ ok: false, error: 'invalid_auth' }), { status: 200 })
    if (url.pathname.endsWith('/auth.test')) {
      return new Response(JSON.stringify({ ok: true, user_id: 'U0BOT', team_id: WORKSPACE }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-oauth-scopes': 'users:read,users:read.email',
        },
      })
    }
    if (url.pathname.endsWith('/users.info')) {
      const user = url.searchParams.get('user') ?? ''
      const acct = acctOfKey('slack', user)
      const body = JSON.stringify({
        ok: true,
        user: {
          id: user,
          team_id: WORKSPACE,
          is_restricted: false,
          profile: acct ? { email: slotEmail(ACCOUNT_EMAIL_SLOT[acct]) } : {},
        },
      })
      await parkResolve(interleaver, 'L')
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('', { status: 404 })
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    database = `ecimedium_${randomBytes(6).toString('hex')}`
    await adminPool.query(`CREATE DATABASE "${database}"`)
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
    // A resolve parks before each channel read; a read made by the access check
    // is counted for the per-resolve bound.
    gatewayFake.setOnGetResource(async () => {
      const actor = actorStore.getStore()
      if (!actor?.resolve) return
      const limit = Error.stackTraceLimit
      Error.stackTraceLimit = 64
      const stack = new Error('channel read').stack ?? ''
      Error.stackTraceLimit = limit
      if (/userCanAccess(Teams|Slack)CommunicationChannel/.test(stack)) actor.accessReads += 1
      await parkResolve(interleaver, 'C')
    })
    // The member lookup answers with the email of the asked account, then the
    // in-flight resolve parks before it reads the answer.
    botConnector = createTeamsBotConnectorFake({
      memberAnswer: info => {
        const acct = acctOfKey('teams', info.askedObjectId)
        const email = acct ? slotEmail(ACCOUNT_EMAIL_SLOT[acct]) : 'stranger@fixture.example.test'
        return {
          kind: 'json',
          status: 200,
          body: {
            aadObjectId: info.askedObjectId,
            tenantId: TENANT,
            userPrincipalName: email,
            email,
            userRole: 'user',
          },
        }
      },
    })
    const botConnectorFetch = globalThis.fetch
    previousRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = SLACK_ROOT
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input : input.url
      )
      if (url.origin === new URL(SLACK_ROOT).origin) return slackFetch(url, init)
      if (url.hostname === 'smba.trafficmanager.net') {
        const answer = await botConnectorFetch(input, init)
        await parkResolve(interleaver, 'M')
        return answer
      }
      return botConnectorFetch(input, init)
    })
    // A resolve parks before it reads the person's Host grants.
    testState.beforeQuery = (text, viaPool) => {
      const park = lockStore.getStore()?.park
      if (park && !park.hit && park.pattern.test(text)) {
        park.hit = true
        park.reached.resolve()
        return park.release.promise
      }
      const actor = actorStore.getStore()
      if (!actor) return undefined
      if (/^\s*BEGIN/i.test(text)) actor.inTransaction = true
      else if (/^\s*(COMMIT|ROLLBACK)/i.test(text)) actor.inTransaction = false
      if (!actor.resolve) return undefined
      if (/FROM external_channel_identities[\s\S]*FOR UPDATE/.test(text)) actor.enteredLink = true
      if (viaPool && /FROM user_agents/.test(text)) return parkResolve(interleaver, 'G')
      return undefined
    }
  })

  afterAll(async () => {
    try {
      vi.unstubAllGlobals()
      gatewayFake.setOnGetResource(null)
      config.workflowApprovalSlackApiRoot = previousRoot
      testState.beforeQuery = null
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

  function adminApp() {
    const instance = express()
    instance.use(express.json())
    instance.use((req, _res, next) => {
      ;(req as unknown as { adminAuth: { sub: string } }).adminAuth = {
        sub: 'administrator-fixture',
      }
      next()
    })
    instance.use(createAdminUsersRouter(gateway))
    return instance
  }

  type Initial = {
    access: Record<Ch, Person[]>
    grants: { own: Person[]; other: Person[] }
  }

  async function setupRun(initial: Initial): Promise<void> {
    await resetChannelIdentityModel(pool)
    userIds = PEOPLE.map(() => randomUUID())
    // The service keeps an `auth.test` answer per token for a minute.
    slackToken = `xoxb-fixture-${randomUUID()}`
    for (const ch of CHANNELS) {
      gatewayFake.setSecret(
        NS,
        `cc-${CHANNEL_NAME[ch]}-credentials`,
        mediumOf(ch) === 'teams' ? teamsFixtureSecretData() : slackFixtureSecretData(slackToken)
      )
    }
    env = {
      exists: { TA: true, TB: true, SA: true, SB: true },
      access: Object.fromEntries(CHANNELS.map(ch => [ch, new Set(initial.access[ch])])) as Record<
        Ch,
        Set<Person>
      >,
      grants: { [HOST]: new Set(initial.grants.own), [OTHER_HOST]: new Set(initial.grants.other) },
      emails: PEOPLE.map(person => slotEmail(person)),
      retired: new Set(),
    }
    for (const person of PEOPLE) {
      await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, 'model fixture')`, [
        userIds[person],
        env.emails[person],
      ])
    }
    for (const host of [HOST, OTHER_HOST]) {
      for (const person of env.grants[host]!) {
        await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
          userIds[person],
          host,
        ])
      }
    }
    for (const ch of CHANNELS) publishChannel(ch)
  }

  // -------------------------------------------------------------------------
  // Production entry points.

  function resolve(op: Extract<Op, { kind: 'resolve' }>) {
    const teams = mediumOf(op.acct) === 'teams'
    const objectId = teams ? OBJECT_ID[op.acct as 't1' | 't2'] : null
    return resolveExternalChannelSender(
      {
        providerUserId: teams
          ? SENDER_ID[op.acct as 't1' | 't2']
          : SLACK_USER[op.acct as 's1' | 's2'],
        providerWorkspaceId: scopeOf(mediumOf(op.acct)),
        providerDirectoryUserId: objectId ? (op.upper ? objectId.toUpperCase() : objectId) : null,
        serviceUrl: teams ? SERVICE_URL : null,
        providerChannelId: conversation(op.acct, op.conv),
        providerChannelType: teams ? 'personal' : 'im',
        providerTarget: {
          hostRef: namedHost(op.ch, op.named),
          communicationChannelNamespace: NS,
          communicationChannelName: CHANNEL_NAME[op.ch],
        },
      },
      { gateway },
      adapterOf(mediumOf(op.acct))
    )
  }

  async function confirm(op: Extract<Op, { kind: 'confirm' }>) {
    const medium = mediumOf(op.acct)
    const teams = medium === 'teams'
    const session = await createMediumLinkSession({
      userId: userIds[op.person]!,
      medium,
      providerWorkspaceId: scopeOf(medium),
      communicationChannelRef: ref(op.ch),
    })
    const objectId = teams ? OBJECT_ID[op.acct as 't1' | 't2'] : null
    return confirmMediumLinkSessionFromReader({
      nonce: session.nonce,
      identity: teams
        ? {
            medium: 'teams',
            providerUserId: SENDER_ID[op.acct as 't1' | 't2'],
            providerWorkspaceId: TENANT,
            providerDirectoryUserId: op.upper ? objectId!.toUpperCase() : objectId!,
            providerChannelId: conversation(op.acct, 'x'),
            communicationChannelRef: ref(op.ch),
          }
        : {
            medium: 'slack',
            providerUserId: SLACK_USER[op.acct as 's1' | 's2'],
            providerWorkspaceId: WORKSPACE,
            providerChannelId: conversation(op.acct, 'x'),
            communicationChannelRef: ref(op.ch),
          },
      adapter: adapterOf(medium),
    })
  }

  /** The SQL predicate of the rows of an account's key, on `a`. */
  function rowsOfKey(acct: Acct): { where: string; params: string[] } {
    const medium = mediumOf(acct)
    const column = medium === 'teams' ? 'provider_directory_user_id' : 'provider_user_id'
    return {
      where: `a.medium = $1 AND a.provider_workspace_id = $2 AND lower(a.${column}) = lower($3)`,
      params: [medium, scopeOf(medium), keyAccountId(acct)],
    }
  }

  async function rowOfKey(
    acct: Acct,
    filter: 'active' | 'disabled' | 'active projected' | 'active own'
  ): Promise<{ id: string; userId: string } | null> {
    const { where, params } = rowsOfKey(acct)
    const extra = {
      active: 'a.disabled_at IS NULL',
      disabled: 'a.disabled_at IS NOT NULL',
      'active projected': 'a.disabled_at IS NULL AND a.projected',
      'active own': 'a.disabled_at IS NULL AND NOT a.projected',
    }[filter]
    const { rows } = await pool.query<{ id: string; user_id: string }>(
      `SELECT a.id, a.user_id FROM workflow_approval_medium_accounts a
        WHERE ${where} AND ${extra} ORDER BY a.created_at, a.id LIMIT 1`,
      params
    )
    return rows[0] ? { id: rows[0].id, userId: rows[0].user_id } : null
  }

  async function approvalRequest(acct: Acct, ch: Ch, audience: string): Promise<string> {
    const medium = mediumOf(acct)
    const binding = {
      medium,
      providerChannelId: conversation(acct, 'x'),
      providerWorkspaceId: scopeOf(medium),
      communicationChannelRef: ref(ch),
      ...(medium === 'teams' ? { serviceUrl: SERVICE_URL } : {}),
    }
    const approval = await pool.query<{ id: string }>(
      `INSERT INTO workflow_approval_requests
         (recipe_namespace, recipe_name, expires_at, status, target_user_id, payload,
          idempotency_key)
       VALUES ('sandbox-recipes', 'recipe', now() + interval '1 hour', 'pending', $1, $2, $3)
       RETURNING id`,
      [
        audience,
        JSON.stringify({ metadata: { workflowTrigger: { providerBinding: binding } } }),
        `model-approval-${randomUUID()}`,
      ]
    )
    return approval.rows[0]!.id
  }

  async function claimAck(op: Extract<Op, { kind: 'claimAck' }>, model: Model): Promise<OpResult> {
    const medium = mediumOf(op.acct)
    const audience = model.holder.get(op.acct) ?? userIds[0]!
    const hostRef = CHANNEL_HOST[op.ch]
    const approvalId = await approvalRequest(op.acct, op.ch, audience)
    await pool.query(
      `INSERT INTO workflow_approval_trigger_intents
         (approval_request_id, trigger_namespace, trigger_name, trigger_caller_key)
       VALUES ($1, 'sandbox-recipes', 'recipe', $2)`,
      [approvalId, hostRef]
    )
    const binding = {
      medium,
      providerChannelId: conversation(op.acct, 'x'),
      providerWorkspaceId: scopeOf(medium),
      communicationChannelRef: ref(op.ch),
      ...(medium === 'teams' ? { serviceUrl: SERVICE_URL } : {}),
    }
    const delivery = await pool.query<{ id: string }>(
      `INSERT INTO notification_deliveries (event_type, dedupe_key, audience, payload, status)
       VALUES ('approval.requested', $1, $2, $3, 'queued') RETURNING id`,
      [
        `model-dedupe-${randomUUID()}`,
        JSON.stringify({ userId: audience }),
        JSON.stringify({
          approvalRequestId: approvalId,
          metadata: { workflowTrigger: { providerBinding: binding } },
        }),
      ]
    )
    const deliveryId = delivery.rows[0]!.id
    const poll = {
      medium,
      communicationChannelRef: ref(op.ch),
      providerWorkspaceId: scopeOf(medium),
      hostRef,
      adapter: adapterOf(medium),
    }
    const claimed = await claimNotificationDeliveries({ ...poll, limit: 5 })
    // Deliveries of earlier rounds that had no recipient then may be claimed now.
    for (const row of claimed) expect(acctOfKey(medium, row.providerUserId)).toBeDefined()
    const mine = claimed.filter(row => row.id === deliveryId)
    if (mine.length === 0) return { kind: 'claimAck', claimed: false, audience, recipient: null }
    const row = mine[0]!
    // The claimed recipient is an account of the polled medium.
    const recipient = acctOfKey(medium, row.providerUserId)
    expect(recipient).toBeDefined()
    const acked = await acknowledgeNotificationDelivery({
      id: deliveryId,
      medium,
      providerUserId: row.providerUserId,
      providerChannelId: row.providerChannelId,
      providerWorkspaceId: row.providerWorkspaceId,
      hostRef,
      adapter: adapterOf(medium),
      ownsCommunicationChannel: async channelRef => {
        const ch = CHANNEL_OF_NAME[channelRef.slice(NS.length + 1)]
        const channel = ch ? gatewayFake.getChannel(NS, CHANNEL_NAME[ch]) : undefined
        return (channel?.spec as { hostRef?: string } | undefined)?.hostRef === hostRef
      },
    })
    expect(acked).toBe(true)
    const again = await claimNotificationDeliveries({ ...poll, limit: 5 })
    expect(again.map(next => next.id)).not.toContain(deliveryId)
    const state = await pool.query<{ status: string }>(
      `SELECT status FROM notification_deliveries WHERE id = $1`,
      [deliveryId]
    )
    expect(state.rows[0]?.status).toBe('sent')
    return { kind: 'claimAck', claimed: true, audience, recipient: recipient! }
  }

  async function decide(op: Extract<Op, { kind: 'decide' }>, model: Model): Promise<OpResult> {
    const medium = mediumOf(op.acct)
    const teams = medium === 'teams'
    const approvalId = await approvalRequest(
      op.acct,
      op.ch,
      model.holder.get(op.acct) ?? userIds[0]!
    )
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const match = await matchButtonDecisionIdentity({
        db: client,
        approvalRequestId: approvalId,
        providerUserId: teams
          ? SENDER_ID[op.acct as 't1' | 't2']
          : SLACK_USER[op.acct as 's1' | 's2'],
        providerWorkspaceId: scopeOf(medium),
        providerDirectoryUserId: teams ? OBJECT_ID[op.acct as 't1' | 't2'] : null,
        channelAlias: createHash('sha256').update(ref(op.ch)).digest('hex').slice(0, 16),
        gateway,
        lockIdentity: true,
        allowedHostRefs: [namedHost(op.ch, op.named)],
        adapter: adapterOf(medium),
      })
      await client.query('COMMIT')
      return {
        kind: 'decide',
        status: match.status,
        userId: match.status === 'accepted' ? match.userId : null,
        reason: match.status === 'refused' ? match.reason : null,
      }
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }

  async function adminList(userId: string) {
    const response = await request(adminApp()).get(
      `/admin/users/${userId}/workflow-approval-mediums`
    )
    expect(response.status).toBe(200)
    return response.body as {
      items: Array<{ id: string; medium: string; isPreferred: boolean }>
      identities: Array<{ id: string; medium: string }>
    }
  }

  async function deleteIdentity(op: Extract<Op, { kind: 'deleteIdentity' }>): Promise<OpResult> {
    const lister = userIds[op.lister]!
    const caller = userIds[op.caller]!
    const listed = (await adminList(lister)).identities.filter(row => row.medium === op.medium)
    const target = listed[op.index]
    if (!target) return { kind: 'skipped' }
    const crossPerson = lister !== caller
    // The listed identity's account, read by the id the list returned.
    const keyRow = await pool.query<{ provider_account_id: string }>(
      `SELECT provider_account_id FROM external_channel_identities WHERE id = $1`,
      [target.id]
    )
    const acct = acctOfKey(op.medium, keyRow.rows[0]!.provider_account_id)
    if (op.via === 'admin') {
      const response = await request(adminApp()).delete(
        `/admin/users/${caller}/workflow-approval-mediums/identities/${target.id}`
      )
      expect([204, 404, 409]).toContain(response.status)
      return {
        kind: 'deleteIdentity',
        removed: response.status === 204,
        refused: response.status === 409 ? 'identity_has_account' : null,
        crossPerson,
        acct,
      }
    }
    return disableIdentityByIdForUser({
      userId: caller,
      identityId: target.id,
      reason: 'user_unlink',
    }).then(
      removed => ({ kind: 'deleteIdentity' as const, removed, refused: null, crossPerson, acct }),
      (error: Error) => {
        // An account row written after the list refuses the delete; any other error fails the run.
        if (error.message !== 'identity_has_account') throw error
        return {
          kind: 'deleteIdentity' as const,
          removed: false,
          refused: 'identity_has_account',
          crossPerson,
          acct,
        }
      }
    )
  }

  async function prefer(op: Extract<Op, { kind: 'prefer' }>): Promise<OpResult> {
    let projectedRefused = 0
    let ownAccepted = 0
    const projected = await rowOfKey(op.acct, 'active projected')
    if (projected) {
      const result = await preferVerifiedMediumAccount({
        userId: projected.userId,
        accountId: projected.id,
      })
      expect(result).toBeNull()
      projectedRefused += 1
    }
    const own = await rowOfKey(op.acct, 'active own')
    if (own) {
      const result = await preferVerifiedMediumAccount({ userId: own.userId, accountId: own.id })
      expect(result?.id).toBe(own.id)
      ownAccepted += 1
    }
    return { kind: 'prefer', projectedRefused, ownAccepted }
  }

  async function runOp(op: Op, model: Model): Promise<OpResult> {
    switch (op.kind) {
      case 'resolve': {
        const outcome = await resolve(op)
        return outcome.ok
          ? { kind: 'resolve', ok: true, userId: outcome.userId }
          : { kind: 'resolve', ok: false, status: outcome.status, error: outcome.error }
      }
      case 'confirm': {
        if (env.retired.has(op.person)) return { kind: 'skipped' }
        const result = await confirm(op)
        return {
          kind: 'confirm',
          ok: result.ok,
          userId: userIds[op.person]!,
          ...(result.ok ? {} : { error: result.error }),
        }
      }
      case 'unlink': {
        const row = await rowOfKey(op.acct, 'active')
        if (!row) return { kind: 'skipped' }
        const removed = await disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: row.userId,
          accountId: row.id,
        })
        return { kind: 'removed', removed, owner: row.userId }
      }
      case 'adminRemove': {
        const row = await rowOfKey(op.acct, 'active')
        if (!row) return { kind: 'skipped' }
        const removed = await disableVerifiedMediumAccount({
          userId: row.userId,
          accountId: row.id,
          removedBy: 'admin-fixture',
        })
        return { kind: 'removed', removed, owner: row.userId }
      }
      case 'deleteIdentity':
        return deleteIdentity(op)
      case 'deleteDisabledRow': {
        const row = await rowOfKey(op.acct, 'disabled')
        if (!row) return { kind: 'skipped' }
        const removed = await disableVerifiedMediumAccountWithTelegramAssociations({
          gateway,
          userId: row.userId,
          accountId: row.id,
        })
        return { kind: 'removed', removed, owner: row.userId }
      }
      case 'claimAck':
        return claimAck(op, model)
      case 'decide':
        return decide(op, model)
      case 'prefer':
        return prefer(op)
    }
  }

  async function runEnv(op: EnvOp): Promise<boolean> {
    switch (op.kind) {
      case 'grant': {
        const host = op.host === 'own' ? HOST : OTHER_HOST
        const userId = userIds[op.person]!
        if (op.on) {
          await pool.query(
            `INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [userId, host]
          )
          env.grants[host]!.add(op.person)
        } else {
          await pool.query(`DELETE FROM user_agents WHERE user_id = $1 AND agent_name = $2`, [
            userId,
            host,
          ])
          env.grants[host]!.delete(op.person)
        }
        return true
      }
      case 'access': {
        if (op.on) env.access[op.ch].add(op.person)
        else env.access[op.ch].delete(op.person)
        publishChannel(op.ch)
        return true
      }
      case 'deleteChannel': {
        if (!env.exists[op.ch]) return false
        env.exists[op.ch] = false
        publishChannel(op.ch)
        await disableCommunicationChannelAccounts(ref(op.ch))
        return true
      }
      case 'restoreChannel': {
        if (env.exists[op.ch]) return false
        env.exists[op.ch] = true
        publishChannel(op.ch)
        return true
      }
      case 'changeEmail': {
        if (env.retired.has(op.person)) return false
        const email = op.to === 3 ? `renamed${op.person}@fixture.example.test` : slotEmail(op.to)
        const takenByOther = env.emails.some(
          (current, person) => person !== op.person && current === email
        )
        if (takenByOther || env.emails[op.person] === email) return false
        await updateAdminUserContext(userIds[op.person]!, email, 'model fixture', [])
        env.emails[op.person] = email
        return true
      }
      case 'retire': {
        if (env.retired.has(op.person)) return false
        await retireDesktopUser(
          { kind: 'control_admin', controlAdminId: retireActorId },
          userIds[op.person]!,
          'model retire',
          `model-retire-${randomUUID()}`,
          `model-retire-request-${randomUUID()}`,
          { retainWithoutLinkHistory: true }
        )
        env.retired.add(op.person)
        return true
      }
    }
  }

  // -------------------------------------------------------------------------
  // State read at rest.

  /** The active identities, by account, with the raw key (case kept). */
  async function activeIdentities(): Promise<
    Array<{ id: string; medium: Medium; acct: Acct | undefined; rawKey: string; userId: string }>
  > {
    const { rows } = await pool.query<{
      id: string
      medium: Medium
      provider_account_id: string
      user_id: string
    }>(
      `SELECT id, medium, provider_account_id, user_id FROM external_channel_identities
        WHERE disabled_at IS NULL ORDER BY id`
    )
    return rows.map(row => ({
      id: row.id,
      medium: row.medium,
      acct: acctOfKey(row.medium, row.provider_account_id),
      rawKey: row.provider_account_id,
      userId: row.user_id,
    }))
  }

  async function mediumRows(medium: Medium): Promise<string> {
    const identities = await pool.query(
      `SELECT * FROM external_channel_identities WHERE medium = $1 ORDER BY id`,
      [medium]
    )
    const accounts = await pool.query(
      `SELECT * FROM workflow_approval_medium_accounts WHERE medium = $1 ORDER BY id`,
      [medium]
    )
    const unmatched = await pool.query(
      `SELECT * FROM external_channel_unmatched_senders WHERE medium = $1
        ORDER BY communication_channel_ref, provider_account_id`,
      [medium]
    )
    return JSON.stringify([identities.rows, accounts.rows, unmatched.rows])
  }

  // Safety at rest, by SQL: one active identity per key without case (the
  // Teams object id is compared lower-case); every active row has an active
  // identity of its key held by the row's person; no active identity of a
  // person who is not active; no active email identity of a key that was
  // unlinked or removed; no active identity of a person who is excluded from its
  // workspace or tenant; no preference that points at a projected row.
  async function invariantViolations(): Promise<string[]> {
    const rowKey = `CASE wama.medium WHEN 'teams' THEN lower(wama.provider_directory_user_id)
                     ELSE wama.provider_user_id END`
    const identityKey = `CASE eci.medium WHEN 'teams' THEN lower(eci.provider_account_id)
                          ELSE eci.provider_account_id END`
    const checks: Array<[string, string]> = [
      [
        'one active identity per key',
        `SELECT medium, provider_scope_id, lower(provider_account_id)
           FROM external_channel_identities
          WHERE disabled_at IS NULL GROUP BY 1, 2, 3 HAVING count(*) > 1`,
      ],
      [
        'active row without an active identity of its key held by its person',
        `SELECT wama.id FROM workflow_approval_medium_accounts wama
          WHERE wama.medium IN ('slack', 'teams') AND wama.disabled_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM external_channel_identities eci
               WHERE eci.medium = wama.medium AND eci.provider_scope_id = wama.provider_workspace_id
                 AND ${identityKey} = ${rowKey} AND eci.disabled_at IS NULL
                 AND eci.user_id = wama.user_id)`,
      ],
      [
        'active identity of a person who is not active',
        `SELECT eci.id FROM external_channel_identities eci
           LEFT JOIN users u ON u.id = eci.user_id
          WHERE eci.disabled_at IS NULL AND (u.id IS NULL OR u.lifecycle_state <> 'active')`,
      ],
      [
        'active email identity of a key that was unlinked, removed or retired',
        `SELECT a.id FROM external_channel_identities a
           JOIN external_channel_identities d
             ON d.medium = a.medium AND d.provider_scope_id = a.provider_scope_id
            AND lower(d.provider_account_id) = lower(a.provider_account_id)
          WHERE a.disabled_at IS NULL AND a.origin = 'email'
            AND d.disabled_reason IN ('user_unlink', 'admin_removal', 'retire')`,
      ],
      [
        'active identity of an excluded person',
        `SELECT eci.id FROM external_channel_identities eci
           JOIN external_channel_exclusions e
             ON e.user_id = eci.user_id AND e.reverted_at IS NULL
            AND e.scope_kind = CASE eci.medium WHEN 'teams' THEN 'teams_tenant'
                                 ELSE 'slack_workspace' END
            AND lower(e.provider_scope_id) = lower(eci.provider_scope_id)
          WHERE eci.disabled_at IS NULL`,
      ],
      [
        'preference on a projected row',
        `SELECT p.user_id FROM user_notification_preferences p
           JOIN workflow_approval_medium_accounts wama ON wama.id = p.preferred_account_id
          WHERE wama.projected`,
      ],
    ]
    const violations: string[] = []
    for (const [name, sql] of checks) {
      const { rowCount } = await pool.query(sql)
      if ((rowCount ?? 0) > 0) violations.push(name)
    }
    return violations
  }

  // Every active identity is listed for its person, in the administrator's
  // list and in the person's own list, as an active row of its key or as the
  // identity itself; a projected row is never the preferred one.
  async function checkLists(): Promise<void> {
    const identities = await activeIdentities()
    for (const person of PEOPLE) {
      const userId = userIds[person]!
      const admin = await adminList(userId)
      const ownItems = await listVerifiedMediumAccountsWithPreference(userId)
      const ownIdentities = await listActiveIdentitiesWithoutAccount(userId)
      const lists = [
        { items: admin.items, identities: admin.identities },
        { items: ownItems, identities: ownIdentities },
      ]
      for (const list of lists) {
        const itemIds = list.items.map(item => item.id)
        const { rows } = await pool.query<{
          id: string
          medium: Medium
          provider_user_id: string
          provider_directory_user_id: string | null
          projected: boolean
        }>(
          `SELECT id, medium, provider_user_id, provider_directory_user_id, projected
             FROM workflow_approval_medium_accounts WHERE id = ANY($1::uuid[])`,
          [itemIds]
        )
        const preferredProjected = list.items.filter(
          item => item.isPreferred && rows.find(row => row.id === item.id)?.projected
        )
        expect(preferredProjected).toEqual([])
        const listedKeys = new Set(
          rows
            .filter(row => row.medium === 'slack' || row.medium === 'teams')
            .map(row =>
              row.medium === 'teams'
                ? `teams|${(row.provider_directory_user_id ?? '').toLowerCase()}`
                : `slack|${row.provider_user_id}`
            )
        )
        const listedIdentityIds = new Set(list.identities.map(identity => identity.id))
        for (const identity of identities.filter(row => row.userId === userId)) {
          const key = `${identity.medium}|${
            identity.medium === 'teams' ? identity.rawKey.toLowerCase() : identity.rawKey
          }`
          const listed = listedKeys.has(key) || listedIdentityIds.has(identity.id)
          expect(listed, `identity ${key} of person ${person} is listed`).toBe(true)
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // One round.

  async function runRound(round: Round, model: Model, scheduler: fc.Scheduler): Promise<void> {
    roundCount += 1
    const envStart = cloneEnv(env)
    const holderStart = new Map(model.holder)
    const roundMedia = new Set([...round.ops, ...(round.env ? [round.env] : [])].map(opMedium))
    const single = roundMedia.size === 1 && !roundMedia.has(null) ? [...roundMedia][0]! : null
    const otherMedium = single ? (single === 'teams' ? 'slack' : 'teams') : null
    const otherBefore = otherMedium ? await mediumRows(otherMedium) : null
    const solo = round.ops.length === 1 && round.env === null
    const soloBefore = solo ? await mediumRows(opMedium(round.ops[0]!)!) : null
    // A solo delete of a disabled row: whether an active row of its key
    // existed before the round.
    const soloDeleteAcct =
      solo && round.ops[0]!.kind === 'deleteDisabledRow' ? round.ops[0]!.acct : null
    const activeRowBeforeDelete =
      soloDeleteAcct === null ? null : (await rowOfKey(soloDeleteAcct, 'active')) !== null

    interleaver = new Interleaver(scheduler)
    const current = interleaver
    const results: Array<Promise<OpResult>> = round.ops.map((op, index) =>
      current.spawn(`${op.kind}-${index}`, op.kind === 'resolve', () => runOp(op, model))
    )
    const envResult = round.env
      ? current.spawn(`${round.env.kind}-env`, false, () => runEnv(round.env!))
      : Promise.resolve(false)
    const settled = Promise.allSettled([...results, envResult])
    await current.drive()
    const outcomes = await settled
    const actors = current.actors
    interleaver = null
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') throw outcome.reason
    }
    const opResults = (
      outcomes.slice(0, round.ops.length) as Array<PromiseFulfilledResult<OpResult>>
    ).map(outcome => outcome.value)
    const envEnd = cloneEnv(env)

    // Safety at rest.
    expect(await invariantViolations()).toEqual([])
    const identities = await activeIdentities()
    for (const identity of identities) expect(identity.acct).toBeDefined()
    const holderEnd = new Map<Acct, string>()
    for (const identity of identities) holderEnd.set(identity.acct!, identity.userId)

    // No row of one medium changes during a round of the other medium's commands.
    if (otherMedium && otherBefore !== null) {
      expect(await mediumRows(otherMedium)).toBe(otherBefore)
      liveness[otherMedium].s2 += 1
    }

    const removalInRound = (acct: Acct) =>
      round.ops.some(
        (op, index) =>
          accountsTouched(op).includes(acct) &&
          (op.kind === 'unlink' ||
            op.kind === 'adminRemove' ||
            op.kind === 'deleteIdentity' ||
            op.kind === 'deleteDisabledRow') &&
          opResults[index]!.kind !== 'skipped'
      ) || round.env?.kind === 'retire'

    // Per-command checks.
    round.ops.forEach((op, index) => {
      const result = opResults[index]!
      const medium = opMedium(op)!
      if (op.kind === 'resolve' && result.kind === 'resolve') {
        const host = namedHost(op.ch, op.named)
        const actor = actors[index]!
        // At most three access checks per resolve, three only on the held path.
        expect(actor.accessReads).toBeLessThanOrEqual(3)
        if (actor.accessReads === 3) expect(actor.enteredLink).toBe(true)
        maxAccessReads = Math.max(maxAccessReads, actor.accessReads)
        liveness[medium].access += actor.accessReads
        if (result.ok) {
          // A resolve answers only for the Host that owns the channel.
          expect(host).toBe(CHANNEL_HOST[op.ch])
          // It answers with a person who may use the channel now, and who
          // holds the account before or after the round.
          const person = personOf(result.userId)
          expect(
            canAccess(envStart, person, op.ch, host) || canAccess(envEnd, person, op.ch, host)
          ).toBe(true)
          if (!removalInRound(op.acct)) {
            expect([holderStart.get(op.acct), holderEnd.get(op.acct)]).toContain(result.userId)
          }
          if (holderStart.get(op.acct) === undefined && holderEnd.get(op.acct) === result.userId) {
            liveness[medium].link += 1
          }
        } else {
          liveness[medium].refusal += 1
        }
        if (solo) {
          const holder = holderStart.get(op.acct)
          if (holder && canAccess(envStart, personOf(holder), op.ch, host)) {
            expect(result).toEqual({ kind: 'resolve', ok: true, userId: holder })
          }
        }
      }
      if (op.kind === 'confirm' && result.kind === 'confirm' && result.ok) {
        liveness[medium].link += 1
        if (!removalInRound(op.acct)) expect(holderEnd.get(op.acct)).toBe(result.userId)
      }
      if (result.kind === 'removed' && result.removed) liveness[medium].removal += 1
      if (result.kind === 'deleteIdentity') {
        if (result.removed) liveness[medium].removal += 1
        // A person never ends another person's identity.
        if (result.crossPerson) expect(result.removed).toBe(false)
      }
      if (op.kind === 'decide' && result.kind === 'decide') {
        const host = namedHost(op.ch, op.named)
        const label = `${medium} ${result.status} ${result.reason ?? ''} holder=${holderStart.has(op.acct)}`
        decisionOutcomes.set(label, (decisionOutcomes.get(label) ?? 0) + 1)
        if (result.status === 'accepted') {
          liveness[medium].decision += 1
          expect(host).toBe(CHANNEL_HOST[op.ch])
          const person = personOf(result.userId!)
          expect(
            canAccess(envStart, person, op.ch, host) || canAccess(envEnd, person, op.ch, host)
          ).toBe(true)
          if (!removalInRound(op.acct)) {
            expect([holderStart.get(op.acct), holderEnd.get(op.acct)]).toContain(result.userId)
          }
        } else {
          expect(result.status).toBe('refused')
          liveness[medium].refusal += 1
        }
        if (solo) {
          const holder = holderStart.get(op.acct)
          if (holder && canAccess(envStart, personOf(holder), op.ch, host)) {
            expect(result).toEqual({
              kind: 'decide',
              status: 'accepted',
              userId: holder,
              reason: null,
            })
          }
        }
      }
      if (op.kind === 'claimAck' && result.kind === 'claimAck' && result.claimed) {
        // A delivery is claimed only for an account its audience holds.
        liveness[medium].claim += 1
        expect([holderStart.get(result.recipient!), holderEnd.get(result.recipient!)]).toContain(
          result.audience
        )
      }
    })

    // A refused resolve of the wrong Host writes nothing.
    if (solo && soloBefore !== null) {
      const op = round.ops[0]!
      const result = opResults[0]!
      if (op.kind === 'resolve' && op.named === 'other' && result.kind === 'resolve') {
        expect(result.ok).toBe(false)
        expect(await mediumRows(mediumOf(op.acct))).toBe(soloBefore)
      }
    }

    // Ending one person's connection never ends another person's identity.
    if (solo && round.ops[0]!.kind !== 'resolve' && round.ops[0]!.kind !== 'confirm') {
      const result = opResults[0]!
      const ender =
        result.kind === 'removed'
          ? result.owner
          : result.kind === 'deleteIdentity'
            ? userIds[(round.ops[0] as Extract<Op, { kind: 'deleteIdentity' }>).caller]!
            : null
      for (const [acct, holder] of holderStart) {
        if (holder !== ender) expect(holderEnd.get(acct)).toBe(holder)
      }
    }

    // The holder map: an account no command of the round touched keeps its
    // holder (channel deletion and email changes keep identities); a touched
    // account ends with its earlier holder, no holder, or the person of a
    // successful link of the round.
    const touched = new Set(round.ops.flatMap(accountsTouched))
    for (const acct of ACCOUNTS) {
      const before = holderStart.get(acct)
      const after = holderEnd.get(acct)
      const retiredNow = before !== undefined && envEnd.retired.has(personOf(before))
      if (!touched.has(acct)) {
        expect(after).toBe(retiredNow ? undefined : before)
        continue
      }
      const linkers = round.ops.flatMap((op, index) => {
        const result = opResults[index]!
        if (!accountsTouched(op).includes(acct)) return []
        if (result.kind === 'resolve' && result.ok) return [result.userId]
        if (result.kind === 'confirm' && result.ok) return [result.userId]
        return []
      })
      expect([before, undefined, ...linkers]).toContain(after)
    }

    // A solo delete of a disabled row by the person who holds its key, with no
    // active row of the key before the round, ends that identity, on
    // both media.
    if (soloDeleteAcct !== null && activeRowBeforeDelete === false) {
      const result = opResults[0]!
      if (
        result.kind === 'removed' &&
        result.removed &&
        holderStart.get(soloDeleteAcct) === result.owner
      ) {
        expect(holderEnd.get(soloDeleteAcct)).toBeUndefined()
        predictedDeleteEnds[mediumOf(soloDeleteAcct)] += 1
      }
    }

    // An administrator's removal that ran alone left the member no account of
    // the medium.
    if (solo) {
      const op = round.ops[0]!
      const result = opResults[0]!
      const removedFrom =
        op.kind === 'adminRemove' && result.kind === 'removed' && result.removed
          ? { medium: mediumOf(op.acct), userId: result.owner }
          : op.kind === 'deleteIdentity' &&
              op.via === 'admin' &&
              result.kind === 'deleteIdentity' &&
              result.removed
            ? { medium: op.medium, userId: userIds[op.caller]! }
            : null
      if (removedFrom) {
        for (const acct of ACCOUNTS_OF[removedFrom.medium]) {
          expect(holderEnd.get(acct)).not.toBe(removedFrom.userId)
        }
      }
    }

    // The other account of the medium that the removed member held and lost.
    const endedWithTheRemoval = (acct: Acct, medium: Medium, userId: string) =>
      mediumOf(acct) === medium && holderStart.get(acct) === userId && !holderEnd.has(acct)

    // The blocked accounts: an unlink, a removal, a delete that ended the
    // identity or the retirement of its holder blocks the account until a code
    // confirm links it again. While blocked, no identity of the account is active.
    for (const acct of ACCOUNTS) {
      const holderBefore = holderStart.get(acct)
      const holderRetired = holderBefore !== undefined && envEnd.retired.has(personOf(holderBefore))
      const endedByCommand = round.ops.some((op, index) => {
        const result = opResults[index]!
        if (op.kind === 'deleteIdentity') {
          if (result.kind !== 'deleteIdentity' || !result.removed) return false
          return (
            result.acct === acct ||
            (op.via === 'admin' && endedWithTheRemoval(acct, op.medium, userIds[op.caller]!))
          )
        }
        if (op.kind === 'adminRemove') {
          if (result.kind !== 'removed' || !result.removed) return false
          return op.acct === acct || endedWithTheRemoval(acct, mediumOf(op.acct), result.owner!)
        }
        if (op.kind === 'deleteDisabledRow') {
          return (
            result.kind === 'removed' &&
            result.removed &&
            op.acct === acct &&
            round.env?.kind !== 'retire' &&
            holderStart.has(acct) &&
            !holderEnd.has(acct)
          )
        }
        return (
          op.kind === 'unlink' && op.acct === acct && result.kind === 'removed' && result.removed
        )
      })
      const blockedNow = endedByCommand || holderRetired
      const confirmedNow = round.ops.some(
        (op, index) =>
          op.kind === 'confirm' &&
          op.acct === acct &&
          opResults[index]!.kind === 'confirm' &&
          (opResults[index] as Extract<OpResult, { kind: 'confirm' }>).ok
      )
      if (blockedNow && !confirmedNow) model.blocked.add(acct)
      if (confirmedNow) {
        if (blockedNow) {
          if (holderEnd.has(acct)) model.blocked.delete(acct)
          else model.blocked.add(acct)
        } else {
          model.blocked.delete(acct)
        }
      }
      if (model.blocked.has(acct)) expect(holderEnd.get(acct)).toBeUndefined()
    }

    await checkLists()
    model.holder = holderEnd
  }

  // -------------------------------------------------------------------------
  // Arbitraries.

  const personArb = fc.constantFrom<Person>(0, 1, 2)
  const mediumArb = fc.constantFrom<Medium>('slack', 'teams')
  const namedArb = fc.constantFrom<Named>('own', 'own', 'own', 'other')
  const pick = <T>(medium: Medium, list: Record<Medium, [T, T]>) =>
    fc.constantFrom<T>(...list[medium])

  const resolveArb = mediumArb.chain(medium =>
    fc.record({
      kind: fc.constant('resolve' as const),
      acct: pick(medium, ACCOUNTS_OF),
      ch: pick(medium, CHANNELS_OF),
      named: namedArb,
      conv: fc.constantFrom<'x' | 'y'>('x', 'y'),
      upper: fc.boolean(),
    })
  )
  const confirmArb = mediumArb.chain(medium =>
    fc.record({
      kind: fc.constant('confirm' as const),
      person: personArb,
      acct: pick(medium, ACCOUNTS_OF),
      ch: pick(medium, CHANNELS_OF),
      upper: fc.boolean(),
    })
  )
  const acctArb = fc.constantFrom<Acct>(...ACCOUNTS)
  const opArb: fc.Arbitrary<Op> = fc.oneof(
    { weight: 6, arbitrary: resolveArb },
    { weight: 4, arbitrary: confirmArb },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant('unlink' as const), acct: acctArb }) },
    {
      weight: 2,
      arbitrary: fc.record({ kind: fc.constant('adminRemove' as const), acct: acctArb }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant('deleteIdentity' as const),
        medium: mediumArb,
        lister: personArb,
        caller: personArb,
        via: fc.constantFrom<'admin' | 'person'>('admin', 'person'),
        index: fc.constantFrom<0 | 1>(0, 1),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({ kind: fc.constant('deleteDisabledRow' as const), acct: acctArb }),
    },
    {
      weight: 2,
      arbitrary: mediumArb.chain(medium =>
        fc.record({
          kind: fc.constant('claimAck' as const),
          acct: pick(medium, ACCOUNTS_OF),
          ch: pick(medium, CHANNELS_OF),
        })
      ),
    },
    {
      weight: 3,
      arbitrary: mediumArb.chain(medium =>
        fc.record({
          kind: fc.constant('decide' as const),
          acct: pick(medium, ACCOUNTS_OF),
          ch: pick(medium, CHANNELS_OF),
          named: namedArb,
        })
      ),
    },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('prefer' as const), acct: acctArb }) }
  )
  const chArb = fc.constantFrom<Ch>(...CHANNELS)
  const envArb: fc.Arbitrary<EnvOp> = fc.oneof(
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant('grant' as const),
        person: personArb,
        host: fc.constantFrom<'own' | 'other'>('own', 'other'),
        on: fc.boolean(),
      }),
    },
    {
      weight: 4,
      arbitrary: fc.record({
        kind: fc.constant('access' as const),
        person: personArb,
        ch: chArb,
        on: fc.boolean(),
      }),
    },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant('deleteChannel' as const), ch: chArb }) },
    {
      weight: 2,
      arbitrary: fc.record({ kind: fc.constant('restoreChannel' as const), ch: chArb }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant('changeEmail' as const),
        person: personArb,
        to: fc.constantFrom<0 | 1 | 2 | 3>(0, 1, 2, 3),
      }),
    },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('retire' as const), person: personArb }) }
  )
  // A round where a link by email, a code confirm and an unlink of one
  // account race each other.
  const raceArb: fc.Arbitrary<Round> = mediumArb.chain(medium =>
    fc
      .record({
        acct: pick(medium, ACCOUNTS_OF),
        person: personArb,
        conv: fc.constantFrom<'x' | 'y'>('x', 'y'),
        remover: fc.constantFrom<'unlink' | 'adminRemove'>('unlink', 'adminRemove'),
      })
      .map(({ acct, person, conv, remover }) => ({
        ops: [
          { kind: 'resolve', acct, ch: CHANNELS_OF[medium][0], named: 'own', conv, upper: false },
          { kind: 'confirm', person, acct, ch: CHANNELS_OF[medium][0], upper: false },
          { kind: remover, acct },
        ] as Op[],
        env: null,
      }))
  )
  const roundArb: fc.Arbitrary<Round> = fc.oneof(
    {
      weight: 5,
      arbitrary: fc.record({
        ops: fc.array(opArb, { minLength: 1, maxLength: 1 }),
        env: fc.constant(null),
      }),
    },
    {
      weight: 4,
      arbitrary: fc.record({
        ops: fc.array(opArb, { minLength: 1, maxLength: 3 }),
        env: fc.option(envArb, { nil: null, freq: 2 }),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        ops: fc.constant([] as Op[]),
        env: envArb.map(e => e as EnvOp | null),
      }),
    },
    { weight: 2, arbitrary: raceArb }
  )

  class RoundCommand implements fc.AsyncCommand<Model, { scheduler: fc.Scheduler }> {
    constructor(readonly round: Round) {}
    check(): boolean {
      return true
    }
    async run(model: Model, real: { scheduler: fc.Scheduler }): Promise<void> {
      await runRound(this.round, model, real.scheduler)
    }
    toString(): string {
      return JSON.stringify(this.round)
    }
  }

  // Most runs start with every person granted and listed, so that access
  // removals and restores have something to change.
  const peopleArb = fc.oneof(
    { weight: 3, arbitrary: fc.constant<Person[]>([0, 1, 2]) },
    { weight: 1, arbitrary: fc.subarray<Person>([0, 1, 2]) }
  )
  const initialArb: fc.Arbitrary<Initial> = fc.record({
    access: fc.record({ TA: peopleArb, TB: peopleArb, SA: peopleArb, SB: peopleArb }),
    grants: fc.record({ own: peopleArb, other: peopleArb }),
  })

  it('every Slack and Teams command keeps the reference model and its safety properties at rest', async () => {
    await fc.assert(
      fc.asyncProperty(
        initialArb,
        fc.commands([roundArb.map(round => new RoundCommand(round))], {
          maxCommands: MAX_ROUNDS,
        }),
        fc.scheduler(),
        async (initial, commands, scheduler) => {
          await setupRun(initial)
          await fc.asyncModelRun(
            () => ({
              model: { holder: new Map<Acct, string>(), blocked: new Set<Acct>() },
              real: { scheduler },
            }),
            commands
          )
        }
      ),
      { numRuns: NUM_RUNS, seed: SEED }
    )
    // The model reached every outcome on both media, the lookup gates were
    // parked at, and the access checks were counted.
    const reached = {
      liveness,
      gateParks: Object.fromEntries(gateParks),
      maxAccessReads,
      memberLookups: botConnector.calls.member.length,
      rounds: roundCount,
      decisions: Object.fromEntries(decisionOutcomes),
    }
    const missing = [
      ...MEDIA.flatMap(medium =>
        Object.entries(liveness[medium])
          .filter(([, count]) => count === 0)
          .map(([name]) => `${medium} ${name}`)
      ),
      ...(['start', 'C', 'M', 'L', 'G'] as Gate[])
        .filter(gate => (gateParks.get(gate) ?? 0) === 0)
        .map(gate => `parks at ${gate}`),
      ...(maxAccessReads === 0 ? ['access reads'] : []),
      ...(botConnector.calls.member.length === 0 ? ['member lookups'] : []),
    ]
    expect(missing, JSON.stringify(reached)).toEqual([])
  }, 900_000)

  // The seeded command runs do not reach a solo delete of a disabled row whose
  // holder owns it with no active row of the key left, so these rounds drive
  // that state through the same round checks.
  it.each(MEDIA)(
    'a %s delete of a disabled row by the holder of its key ends the identity and blocks the key',
    async medium => {
      const acct = ACCOUNTS_OF[medium][0]
      const ch = CHANNELS_OF[medium][0]
      const endsBefore = predictedDeleteEnds[medium]
      await fc.assert(
        fc.asyncProperty(fc.scheduler(), async scheduler => {
          await setupRun({
            access: { TA: [0, 1, 2], TB: [0, 1, 2], SA: [0, 1, 2], SB: [0, 1, 2] },
            grants: { own: [0, 1, 2], other: [0, 1, 2] },
          })
          const model: Model = { holder: new Map(), blocked: new Set() }
          const rounds: Round[] = [
            { ops: [{ kind: 'confirm', person: 0, acct, ch, upper: false }], env: null },
            { ops: [], env: { kind: 'deleteChannel', ch } },
            { ops: [{ kind: 'deleteDisabledRow', acct }], env: null },
          ]
          for (const round of rounds) await runRound(round, model, scheduler)
          expect(model.holder.has(acct)).toBe(false)
          expect(model.blocked.has(acct)).toBe(true)
          const ended = await pool.query(
            `SELECT user_id, disabled_reason, disabled_at IS NULL AS active
               FROM external_channel_identities`
          )
          expect(ended.rows).toEqual([
            { user_id: userIds[0], disabled_reason: 'user_unlink', active: false },
          ])
        }),
        { numRuns: 1, seed: SEED }
      )
      // Witness: the round check predicted the end and checked it.
      expect(predictedDeleteEnds[medium]).toBe(endsBefore + 1)
    },
    120_000
  )

  // -------------------------------------------------------------------------
  // Two pool clients.

  async function settle<T>(promise: Promise<T>) {
    try {
      return { ok: true as const, value: await promise }
    } catch (error) {
      return { ok: false as const, error }
    }
  }

  /** Whether `done` settles, or the database shows a lock waiter first. */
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

  type Disabler = 'user unlink' | 'admin removal'
  const DISABLED_REASON: Record<Disabler, string> = {
    'user unlink': 'user_unlink',
    'admin removal': 'admin_removal',
  }

  it('an email link held before it locks the key links nobody when the key is linked and ended meanwhile or right after, on both media', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<Medium>('slack', 'teams'),
        fc.constantFrom<Disabler>('user unlink', 'admin removal'),
        fc.constantFrom<Person>(0, 1),
        async (medium, disabler, confirmer) => {
          await setupRun({
            access: { TA: [0, 1, 2], TB: [0, 1, 2], SA: [0, 1, 2], SB: [0, 1, 2] },
            grants: { own: [0, 1, 2], other: [0, 1, 2] },
          })
          const acct = ACCOUNTS_OF[medium][0]
          const ch = CHANNELS_OF[medium][0]
          // Hold the email link of person 0 after its lookup and before it locks
          // the key. Once it has the lock, every other writer of the key waits.
          const park = parkPoint(/pg_advisory_xact_lock/)
          const resolving = settle(
            lockStore.run({ park }, () =>
              resolve({ kind: 'resolve', acct, ch, named: 'own', conv: 'x', upper: false })
            )
          )
          await withTimeout(park.reached.promise, 10_000, 'email_link_park_not_reached')
          // Meanwhile a second client links the key by code and ends it.
          const linkAndEnd = settle(
            (async () => {
              const linked = await confirm({
                kind: 'confirm',
                person: confirmer,
                acct,
                ch,
                upper: false,
              })
              const row = await rowOfKey(acct, 'active')
              if (!row) return { linked, removed: null }
              const removed =
                disabler === 'user unlink'
                  ? await disableVerifiedMediumAccountWithTelegramAssociations({
                      gateway,
                      userId: row.userId,
                      accountId: row.id,
                    })
                  : await disableVerifiedMediumAccount({
                      userId: row.userId,
                      accountId: row.id,
                      removedBy: 'admin-fixture',
                    })
              return { linked, removed }
            })()
          )
          const witness = await lockWaiterOrDone(linkAndEnd)
          park.release.resolve()
          const resolved = await resolving
          const ended = await linkAndEnd
          // The held link reached the key lock, and the second client finished
          // while it was held: the key was linked and ended inside the gap. The
          // administrator's removal of the person whose link is held is the
          // exception: that link holds the person's row, so the removal waits
          // for it and ends the key after it.
          const removalWaits = disabler === 'admin removal' && confirmer === 0
          expect(park.hit).toBe(true)
          expect(witness).toBe(removalWaits ? 'waiting' : 'done')
          expect(ended).toEqual({
            ok: true,
            value: { linked: expect.objectContaining({ ok: true }), removed: true },
          })
          expect(await invariantViolations()).toEqual([])
          const identities = await pool.query(
            `SELECT origin, disabled_reason, disabled_at IS NULL AS active
               FROM external_channel_identities`
          )
          expect(identities.rows).toEqual([
            { origin: 'code', disabled_reason: DISABLED_REASON[disabler], active: false },
          ])
          // The held link answers without a person. When the removal waited for
          // it, the two then race: the link answers with the person if it reads
          // the code link before the removal ends it. No active row is left in
          // any case.
          const refused = expect.objectContaining({ ok: false })
          const answered = expect.objectContaining({ ok: true, userId: userIds[0] })
          expect(removalWaits ? [refused, answered] : [refused]).toContainEqual(
            resolved.ok && resolved.value
          )
          const activeRows = await pool.query(
            `SELECT id FROM workflow_approval_medium_accounts WHERE disabled_at IS NULL`
          )
          expect(activeRows.rows).toEqual([])
        }
      ),
      { numRuns: 16, seed: SEED }
    )
  }, 300_000)

  /** The statements of the database that wait for a lock. */
  async function lockWaitingStatements(): Promise<string[]> {
    const { rows } = await adminPool.query<{ query: string }>(
      `SELECT a.query FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE NOT l.granted AND a.datname = $1`,
      [database]
    )
    return rows.map(row => row.query)
  }

  // The key is ended (`admin_removal`), and the person let in again, between the
  // email link's blocked-key read and its transaction. The link waits for the key lock, held
  // by a code confirm of the same person that inserts a new identity, and then
  // reads both identities: it writes no identity and answers as a message sent
  // after the confirm does, with the person and the account row of its own
  // conversation.
  it.each(MEDIA)(
    'a %s email link that waits for a code re-link of a removed key by the same person answers with that person and writes no identity',
    async medium => {
      await setupRun({
        access: { TA: [0, 1, 2], TB: [0, 1, 2], SA: [0, 1, 2], SB: [0, 1, 2] },
        grants: { own: [0, 1, 2], other: [0, 1, 2] },
      })
      const acct = ACCOUNTS_OF[medium][0]
      const ch = CHANNELS_OF[medium][0]
      // E: the email link of person 0, on another conversation than the code
      // confirms, read the key free and is held at the first statement of its
      // match transaction.
      const parkE = parkPoint(
        /FROM users\s+WHERE id = \$1 AND lifecycle_state = 'active' AND lower\(email\) = lower\(\$2\)\s+FOR SHARE/
      )
      const resolving = settle(
        lockStore.run({ park: parkE }, () =>
          resolve({ kind: 'resolve', acct, ch, named: 'own', conv: 'y', upper: false })
        )
      )
      await withTimeout(parkE.reached.promise, 10_000, 'email_link_park_not_reached')

      // Meanwhile person 0 links the key by code and an administrator removes it.
      expect(await confirm({ kind: 'confirm', person: 0, acct, ch, upper: false })).toMatchObject({
        ok: true,
      })
      const linkedRow = await rowOfKey(acct, 'active')
      expect(linkedRow).not.toBeNull()
      await expect(
        disableVerifiedMediumAccount({
          userId: linkedRow!.userId,
          accountId: linkedRow!.id,
          removedBy: 'admin-fixture',
        })
      ).resolves.toBe(true)
      const removed = await pool.query<{ id: string }>(
        `SELECT id FROM external_channel_identities WHERE disabled_reason = 'admin_removal'`
      )
      expect(removed.rows).toHaveLength(1)
      // The administrator lets the person in again, so that a code links the key.
      const userId = userIds[0]!
      const [exclusion, ...others] = (await listExclusions(userId)).items
      expect(others).toEqual([])
      expect(exclusion).toMatchObject({
        scope: { providerScopeId: scopeOf(medium) },
        revertedAt: null,
      })
      await expect(
        revertExclusion({ userId, exclusionId: exclusion!.id, revertedBy: 'fixture-admin' })
      ).resolves.toBe(true)

      // C: a second code confirm of person 0 locks the key and is
      // held before it inserts the new one.
      const parkC = parkPoint(/INSERT INTO external_channel_identities/)
      const relinking = settle(
        lockStore.run({ park: parkC }, () =>
          confirm({ kind: 'confirm', person: 0, acct, ch, upper: false })
        )
      )
      await withTimeout(parkC.reached.promise, 10_000, 'code_confirm_park_not_reached')

      // E waits for the key lock that C holds.
      parkE.release.resolve()
      expect(await lockWaiterOrDone(resolving)).toBe('waiting')
      const waiting = await lockWaitingStatements()
      expect(waiting).toHaveLength(1)
      expect(waiting[0]).toMatch(/pg_advisory_xact_lock/)

      parkC.release.resolve()
      const relinked = await relinking
      const resolved = await resolving
      expect(parkE.hit).toBe(true)
      expect(parkC.hit).toBe(true)
      expect(relinked).toEqual({ ok: true, value: expect.objectContaining({ ok: true }) })

      expect(await invariantViolations()).toEqual([])
      // The removed identity and the code re-link's new identity, nothing else.
      const identities = await pool.query(
        `SELECT id, user_id, origin, disabled_reason, disabled_at IS NULL AS active
           FROM external_channel_identities ORDER BY created_at, id`
      )
      expect(identities.rows).toEqual([
        {
          id: removed.rows[0]!.id,
          user_id: userIds[0],
          origin: 'code',
          disabled_reason: 'admin_removal',
          active: false,
        },
        {
          id: expect.any(String),
          user_id: userIds[0],
          origin: 'code',
          disabled_reason: null,
          active: true,
        },
      ])
      // The link answers with the person who re-linked the key. Beside the code
      // confirm's own row it writes the projected row of its conversation.
      expect(resolved).toEqual({
        ok: true,
        value: expect.objectContaining({ ok: true, userId: userIds[0] }),
      })
      const rows = await pool.query(
        `SELECT user_id, projected, disabled_at IS NULL AS active
           FROM workflow_approval_medium_accounts ORDER BY created_at, id`
      )
      expect(rows.rows.filter(row => row.active)).toEqual([
        { user_id: userIds[0], projected: false, active: true },
        { user_id: userIds[0], projected: true, active: true },
      ])
    },
    60_000
  )
})

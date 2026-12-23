import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { config } from '../src/config.js'
import { type DbClient, initDb } from '../src/db.js'
import { EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS } from '../src/services/advisoryLockClasses.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import { endEmailLink } from '../src/services/externalChannelEmailLinkRecheck.js'
import { lockExternalChannelIdentityKey } from '../src/services/externalChannelIdentityKeyLock.js'
import { disableIdentityByIdForUser } from '../src/services/externalChannelIdentityRevocationService.js'
import {
  disableCommunicationChannelAccounts,
  resolveExternalChannelSender,
} from '../src/services/externalChannelIdentityService.js'
import {
  slackChannelMediumAdapter,
  teamsChannelMediumAdapter,
} from '../src/services/externalChannelMediumAdapters.js'
import { disableVerifiedMediumAccount } from '../src/services/workflowApprovalMediumIdentityService.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import { disableVerifiedMediumAccountWithTelegramAssociations } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import {
  type TeamsBotConnectorFake,
  type TeamsGatewayFake,
  createTeamsBotConnectorFake,
  createTeamsGatewayFake,
} from './helpers/teamsIdentityFakes.js'
import {
  TEAMS_FIXTURE,
  slackFixtureChannel,
  slackFixtureSecretData,
  teamsFixtureChannel,
  teamsFixtureSecretData,
  teamsReaderMessageIdentity,
} from './helpers/teamsIdentityFixtures.js'
import './realPostgres.requirement.ts'

// The order in which the writers of an External channel identity take their
// locks, on real PostgreSQL and with the real writers. Slack and Teams are
// replaced at `fetch`, the Kubernetes API at the gateway.
//
// No test sleeps to get an interleaving. A separate client holds a lock that
// stops the first writer at a known statement; the second writer starts when
// PostgreSQL reports the first one as waiting, and the hold ends when it reports
// the second one as waiting too. For the key lock the hold is an EXCLUSIVE lock
// on the identities table: plain reads pass, and every writer reads the
// identities of its key with a row lock right after it took the key lock.

const testState = vi.hoisted(() => ({ databasePool: null as unknown }))

vi.mock('../src/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/db.js')>()
  const testPool = new Proxy(
    {},
    {
      get(_target, property) {
        const target = testState.databasePool
        if (!target || typeof target !== 'object') {
          throw new Error('realpg_test_database_pool_not_bound')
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

const WAIT_TIMEOUT_MS = 10_000
const MEMBER_EMAIL = 'member@example.test'

type Medium = 'slack' | 'teams'
type ChannelSlot = 'a' | 'b'
type Sender = { providerUserId: string; accountId: string }

const MEDIA = {
  slack: {
    adapter: slackChannelMediumAdapter,
    scopeId: TEAMS_FIXTURE.slackWorkspaceId,
    conversationId: 'D0CONVERSATION2',
    earlierConversationId: 'D0CONVERSATION1',
    channelType: 'im',
    channels: { a: TEAMS_FIXTURE.slackChannelName, b: 'slack-other-fixture' },
    sender: { providerUserId: 'U0SENDER1', accountId: 'U0SENDER1' },
    otherSender: { providerUserId: 'U0SENDER2', accountId: 'U0SENDER2' },
  },
  teams: {
    adapter: teamsChannelMediumAdapter,
    scopeId: TEAMS_FIXTURE.tenantId,
    conversationId: TEAMS_FIXTURE.conversationId,
    earlierConversationId: '19:a-conversation-fixture@thread.tacv2',
    channelType: 'channel',
    channels: { a: TEAMS_FIXTURE.teamsChannelName, b: TEAMS_FIXTURE.otherTeamsChannelName },
    sender: {
      providerUserId: TEAMS_FIXTURE.senderId,
      accountId: TEAMS_FIXTURE.objectUserId,
    },
    otherSender: {
      providerUserId: TEAMS_FIXTURE.otherSenderId,
      accountId: TEAMS_FIXTURE.otherObjectUserId,
    },
  },
} as const

type OpenTransaction = {
  client: PoolClient
  pid: number
  commit: () => Promise<void>
  rollback: () => Promise<void>
}

type Wait = { pid: number; locktype: string; classId: number | null; blockers: number[] }

/** What one test wrote before its writers start. */
type Scene = {
  medium: Medium
  memberId: string
  identityId: string | null
  accountId: string | null
  nonce: string | null
}

type Writer = (scene: Scene) => Promise<unknown>

/** The answers of both writers and the rows at rest, for one arrival order. */
type Rest = { answers: [string, string]; identities: string[]; accounts: string[] }

type SeedOptions = {
  identity: 'email' | 'code' | null
  account: 'active' | 'disabled' | null
}

type Pair = {
  first: string
  second: string
  seed: SeedOptions
  /** The lock the later writer waits for: the key's, or the member's row that comes before it. */
  waitsFor: 'key' | 'member'
  rest: Rest
}

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

function refOf(channelName: string): string {
  return `${TEAMS_FIXTURE.namespace}/${channelName}`
}

function keyOf(medium: Medium, sender: Sender) {
  return { providerScopeId: MEDIA[medium].scopeId, providerAccountId: sender.accountId }
}

function jsonAnswer(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

async function waitFor<T>(read: () => Promise<T | null> | T | null, label: string): Promise<T> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS
  for (;;) {
    const value = await read()
    if (value !== null) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** The answer of a writer as text; a failure keeps its message, such as a deadlock's. */
async function answerOf(call: Promise<unknown>): Promise<string> {
  try {
    return String(await call)
  } catch (err) {
    const { code, message } = err as { code?: string; message: string }
    return `failed: ${code ? `${code} ` : ''}${message}`
  }
}

describeRealPostgres(
  'lock order of the External channel identity writers (real PostgreSQL)',
  () => {
    let adminPool: Pool
    let pool: Pool
    let database: string
    let gatewayFake: TeamsGatewayFake
    let teamsFake: TeamsBotConnectorFake
    /** While set, the email lookups wait for `release` before they are answered. */
    let lookupHold: { arrived: number; released: Promise<void>; release: () => void } | null
    let names: Map<string, string>

    function holdLookups(): void {
      let release = () => {}
      const released = new Promise<void>(resolve => {
        release = resolve
      })
      lookupHold = { arrived: 0, released, release }
    }

    async function passLookupHold(): Promise<void> {
      if (!lookupHold) return
      lookupHold.arrived += 1
      await lookupHold.released
    }

    function stubProviders(): void {
      teamsFake = createTeamsBotConnectorFake({
        memberAnswer: info => ({
          kind: 'json',
          status: 200,
          body: {
            aadObjectId: info.askedObjectId,
            tenantId: TEAMS_FIXTURE.tenantId,
            userPrincipalName: MEMBER_EMAIL,
            email: MEMBER_EMAIL,
            userRole: 'user',
          },
        }),
      })
      const slackRoot = config.workflowApprovalSlackApiRoot.replace(/\/+$/, '')
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (!url.startsWith(`${slackRoot}/`)) {
          if (new URL(url).pathname.includes('/members/')) await passLookupHold()
          return teamsFake.fetchMock(input, init)
        }
        const parsed = new URL(url)
        const method = parsed.pathname.split('/').pop()
        if (method === 'auth.test') {
          return jsonAnswer(
            { ok: true, user_id: 'U0BOT', team_id: TEAMS_FIXTURE.slackWorkspaceId },
            { 'x-oauth-scopes': 'users:read,users:read.email' }
          )
        }
        if (method !== 'users.info') throw new Error(`unexpected Slack call ${url}`)
        await passLookupHold()
        return jsonAnswer({
          ok: true,
          user: {
            id: parsed.searchParams.get('user'),
            team_id: TEAMS_FIXTURE.slackWorkspaceId,
            profile: { email: MEMBER_EMAIL },
          },
        })
      })
    }

    beforeAll(async () => {
      adminPool = new Pool({ connectionString: adminUrl })
      database = `ecilockorder_${randomBytes(6).toString('hex')}`
      await adminPool.query(`CREATE DATABASE "${database}"`)
      pool = new Pool({ connectionString: databaseUrl(adminUrl!, database) })
      testState.databasePool = pool
      await initDb({ connect: () => pool.connect() })
    })

    afterAll(async () => {
      try {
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

    beforeEach(async () => {
      await pool.query(
        `TRUNCATE external_channel_identities, external_channel_unmatched_senders,
                external_channel_lookup_pauses, workflow_approval_medium_accounts,
                workflow_approval_medium_challenges, user_notification_preferences,
                user_agents, users CASCADE`
      )
      names = new Map()
      lookupHold = null
      stubProviders()
      gatewayFake = createTeamsGatewayFake()
      gatewayFake.setSecret(
        TEAMS_FIXTURE.namespace,
        TEAMS_FIXTURE.teamsSecretName,
        teamsFixtureSecretData()
      )
      gatewayFake.setSecret(
        TEAMS_FIXTURE.namespace,
        TEAMS_FIXTURE.slackSecretName,
        slackFixtureSecretData()
      )
    })

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    async function insertUser(name: string, email: string): Promise<string> {
      const id = randomUUID()
      await pool.query(`INSERT INTO users(id, email, name) VALUES ($1, $2, $3)`, [id, email, name])
      await pool.query(`INSERT INTO user_agents(user_id, agent_name) VALUES ($1, $2)`, [
        id,
        TEAMS_FIXTURE.hostRef,
      ])
      names.set(id, name)
      return id
    }

    /** An active identity of the sender's key; an email link counts as checked now. */
    async function insertIdentityRow(
      medium: Medium,
      userId: string,
      origin: 'email' | 'code',
      sender: Sender = MEDIA[medium].sender
    ): Promise<string> {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO external_channel_identities
         (user_id, medium, provider_scope_id, provider_account_id, origin, email_checked_at)
       VALUES ($1, $2, $3, $4, $5::text, CASE WHEN $5::text = 'email' THEN now() END)
       RETURNING id`,
        [userId, medium, MEDIA[medium].scopeId, sender.accountId, origin]
      )
      return rows[0]!.id
    }

    async function insertAccountRow(
      medium: Medium,
      userId: string,
      options: {
        id?: string
        sender?: Sender
        conversationId?: string
        disabled?: boolean
      } = {}
    ): Promise<string> {
      const sender = options.sender ?? MEDIA[medium].sender
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO workflow_approval_medium_accounts
         (id, user_id, medium, provider_user_id, provider_directory_user_id, provider_workspace_id,
          provider_channel_id, communication_channel_ref, verified_at, disabled_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), CASE WHEN $9::boolean THEN now() END)
       RETURNING id`,
        [
          options.id ?? randomUUID(),
          userId,
          medium,
          sender.providerUserId,
          medium === 'teams' ? sender.accountId : null,
          MEDIA[medium].scopeId,
          options.conversationId ?? MEDIA[medium].conversationId,
          refOf(MEDIA[medium].channels.a),
          options.disabled === true,
        ]
      )
      return rows[0]!.id
    }

    async function createCode(medium: Medium, userId: string, slot: ChannelSlot): Promise<string> {
      const session = await createMediumLinkSession({
        userId,
        medium,
        providerWorkspaceId: MEDIA[medium].scopeId,
        communicationChannelRef: refOf(MEDIA[medium].channels[slot]),
      })
      return session.nonce
    }

    /** A member with access to both channels, a code for channel b, and the seeded rows in channel a. */
    async function seedScene(medium: Medium, options: SeedOptions): Promise<Scene> {
      const memberId = await insertUser('member', MEMBER_EMAIL)
      for (const name of Object.values(MEDIA[medium].channels)) {
        gatewayFake.setChannel(
          medium === 'slack'
            ? slackFixtureChannel({ name, accessUsers: [memberId] })
            : teamsFixtureChannel({ name, accessUsers: [memberId] })
        )
      }
      return {
        medium,
        memberId,
        identityId: options.identity
          ? await insertIdentityRow(medium, memberId, options.identity)
          : null,
        accountId: options.account
          ? await insertAccountRow(medium, memberId, { disabled: options.account === 'disabled' })
          : null,
        nonce: await createCode(medium, memberId, 'b'),
      }
    }

    function required(value: string | null, label: string): string {
      if (value === null) throw new Error(`the scene has no ${label}`)
      return value
    }

    /** A message of the sender through channel b, resolved by the real resolve service. */
    async function sendMessage(medium: Medium): Promise<string> {
      const { adapter, conversationId, channelType, channels, scopeId, sender } = MEDIA[medium]
      const identity =
        medium === 'teams'
          ? teamsReaderMessageIdentity({
              senderId: sender.providerUserId,
              directoryUserId: sender.accountId,
            })
          : {
              providerUserId: sender.providerUserId,
              providerWorkspaceId: scopeId,
              providerChannelId: conversationId,
              providerChannelType: channelType,
              serviceUrl: null,
            }
      const result = await resolveExternalChannelSender(
        {
          ...identity,
          providerDirectoryUserId: medium === 'teams' ? sender.accountId : null,
          providerTarget: {
            hostRef: TEAMS_FIXTURE.hostRef,
            communicationChannelNamespace: TEAMS_FIXTURE.namespace,
            communicationChannelName: channels.b,
          },
        },
        { gateway: gatewayFake.gateway },
        adapter
      )
      return result.ok ? `resolved ${names.get(result.userId)}` : `refused ${result.status}`
    }

    async function confirmCode(medium: Medium, nonce: string, slot: ChannelSlot): Promise<string> {
      const { adapter, conversationId, channels, scopeId, sender } = MEDIA[medium]
      const result = await confirmMediumLinkSessionFromReader({
        nonce,
        identity: {
          medium,
          providerUserId: sender.providerUserId,
          providerWorkspaceId: scopeId,
          providerDirectoryUserId: medium === 'teams' ? sender.accountId : null,
          providerChannelId: conversationId,
          communicationChannelRef: refOf(channels[slot]),
        },
        adapter,
      })
      return result.ok ? 'confirmed' : result.error
    }

    function unlink(userId: string, accountId: string): Promise<boolean> {
      return disableVerifiedMediumAccountWithTelegramAssociations({
        gateway: gatewayFake.gateway,
        userId,
        accountId,
      })
    }

    async function retire(userId: string): Promise<string> {
      const actorId = randomUUID()
      await pool.query(
        `INSERT INTO control_admin_users (id, username, password_hash, role, status)
       VALUES ($1, $2, 'lock-order-fixture', 'admin', 'active')`,
        [actorId, `lock-order-actor-${actorId}`]
      )
      const result = await retireDesktopUser(
        { kind: 'control_admin', controlAdminId: actorId },
        userId,
        'lock order fixture',
        `retire-${randomUUID()}`,
        `retire-request-${randomUUID()}`,
        { retainWithoutLinkHistory: true }
      )
      return result.outcome
    }

    const WRITERS: Record<string, Writer> = {
      'an email link': scene => sendMessage(scene.medium),
      'a projected row': scene => sendMessage(scene.medium),
      'a code confirm': scene => confirmCode(scene.medium, required(scene.nonce, 'code'), 'b'),
      'an unlink': scene => unlink(scene.memberId, required(scene.accountId, 'account row')),
      'the delete of a disabled row': scene =>
        unlink(scene.memberId, required(scene.accountId, 'account row')),
      'an admin removal': scene =>
        disableVerifiedMediumAccount({
          userId: scene.memberId,
          accountId: required(scene.accountId, 'account row'),
          removedBy: 'admin-fixture',
        }),
      'a disable by identity id': scene =>
        disableIdentityByIdForUser({
          userId: scene.memberId,
          identityId: required(scene.identityId, 'identity'),
          reason: 'user_unlink',
        }),
      'a retire': scene => retire(scene.memberId),
      'the end of an email link': scene =>
        endEmailLink({
          adapter: MEDIA[scene.medium].adapter,
          key: keyOf(scene.medium, MEDIA[scene.medium].sender),
          identityId: required(scene.identityId, 'identity'),
          userId: scene.memberId,
          outcome: { kind: 'not_email_linkable' },
        }),
      'a channel deletion': scene =>
        disableCommunicationChannelAccounts(refOf(MEDIA[scene.medium].channels.a)),
    }

    function start(writer: string, scene: Scene): Promise<string> {
      const call = WRITERS[writer]
      if (!call) throw new Error(`unknown writer ${writer}`)
      return answerOf(call(scene))
    }

    async function identitiesAtRest(): Promise<string[]> {
      const { rows } = await pool.query<{ user_id: string; origin: string; state: string }>(
        `SELECT user_id, origin, COALESCE(disabled_reason, 'active') AS state
         FROM external_channel_identities`
      )
      return rows.map(row => `${names.get(row.user_id)} ${row.origin} ${row.state}`).sort()
    }

    async function accountsAtRest(medium: Medium): Promise<string[]> {
      const { rows } = await pool.query<{ user_id: string; ref: string; state: string }>(
        `SELECT user_id, communication_channel_ref AS ref,
              CASE WHEN disabled_at IS NULL THEN 'active' ELSE 'disabled' END AS state
         FROM workflow_approval_medium_accounts`
      )
      const slots = new Map(
        Object.entries(MEDIA[medium].channels).map(([slot, name]) => [refOf(name), slot])
      )
      return rows.map(row => `${names.get(row.user_id)} ${slots.get(row.ref)} ${row.state}`).sort()
    }

    /** A transaction left open on its own client until `commit` or `rollback`. */
    async function openTransaction(): Promise<OpenTransaction> {
      const client = await pool.connect()
      let open = true
      const end = async (statement: 'COMMIT' | 'ROLLBACK') => {
        if (!open) return
        open = false
        try {
          await client.query(statement)
        } finally {
          client.release()
        }
      }
      try {
        await client.query('BEGIN')
        const { rows } = await client.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)
        return {
          client,
          pid: rows[0]!.pid,
          commit: () => end('COMMIT'),
          rollback: () => end('ROLLBACK'),
        }
      } catch (err) {
        await end('ROLLBACK')
        throw err
      }
    }

    /** Every backend of this database that waits for a lock, with what it waits for. */
    async function waits(): Promise<Wait[]> {
      const { rows } = await pool.query<Wait>(
        `SELECT l.pid, l.locktype, l.classid::bigint::int AS "classId",
              pg_blocking_pids(l.pid) AS blockers
         FROM pg_locks l
         JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE NOT l.granted AND a.datname = current_database()
        ORDER BY l.pid`
      )
      return rows
    }

    /** Waits until exactly one backend waits besides `known`, and returns its wait. */
    function nextWait(known: number[], label: string): Promise<Wait> {
      return waitFor(async () => {
        const others = (await waits()).filter(wait => !known.includes(wait.pid))
        return others.length === 1 ? others[0]! : null
      }, label)
    }

    /** The number of identity key locks the backend holds. */
    async function heldKeyLocks(pid: number): Promise<number> {
      const { rows } = await pool.query<{ held: number }>(
        `SELECT count(*)::int AS held FROM pg_locks
        WHERE pid = $1 AND locktype = 'advisory' AND classid = $2::bigint::oid AND granted`,
        [pid, EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS]
      )
      return rows[0]!.held
    }

    /** Stops every writer of a key at its locking read of the identities; plain reads pass. */
    async function holdIdentities(): Promise<OpenTransaction> {
      const holder = await openTransaction()
      try {
        await holder.client.query(`LOCK TABLE external_channel_identities IN EXCLUSIVE MODE`)
      } catch (err) {
        await holder.rollback()
        throw err
      }
      return holder
    }

    /**
     * Starts `first`, waits until `holder` stops it, starts `second`, waits until
     * it waits too, reads `inspect` and ends the hold. Every call has settled when
     * this returns or throws.
     */
    async function inOrder<T>(
      holder: OpenTransaction,
      first: () => Promise<string>,
      second: () => Promise<string>,
      inspect: (firstPid: number) => Promise<T>
    ): Promise<{ answers: string[]; firstWait: Wait; secondWait: Wait; seen: T }> {
      const started: Array<Promise<string>> = []
      try {
        started.push(first())
        const firstWait = await nextWait([], 'the first writer to wait')
        started.push(second())
        const secondWait = await nextWait([firstWait.pid], 'the second writer to wait')
        const seen = await inspect(firstWait.pid)
        await holder.commit()
        return { answers: await Promise.all(started), firstWait, secondWait, seen }
      } finally {
        await holder.rollback()
        await Promise.all(started)
      }
    }

    function keyLockWait(blocker: number) {
      return {
        locktype: 'advisory',
        classId: EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS,
        blockers: [blocker],
      }
    }

    const PAIRS: Pair[] = [
      {
        first: 'the end of an email link',
        second: 'a code confirm',
        seed: { identity: 'email', account: 'active' },
        waitsFor: 'key',
        rest: {
          answers: ['ended', 'confirmed'],
          identities: ['member code active', 'member email email_revalidation'],
          accounts: ['member a disabled', 'member b active'],
        },
      },
      {
        first: 'a code confirm',
        second: 'the end of an email link',
        seed: { identity: 'email', account: 'active' },
        waitsFor: 'key',
        rest: {
          answers: ['confirmed', 'unchanged'],
          identities: ['member code active'],
          accounts: ['member a active', 'member b active'],
        },
      },
      {
        first: 'a code confirm',
        second: 'an unlink',
        seed: { identity: 'code', account: 'active' },
        waitsFor: 'key',
        rest: {
          answers: ['confirmed', 'true'],
          identities: ['member code user_unlink'],
          accounts: ['member a disabled', 'member b disabled'],
        },
      },
      {
        first: 'an unlink',
        second: 'a code confirm',
        seed: { identity: 'code', account: 'active' },
        waitsFor: 'key',
        rest: {
          answers: ['true', 'confirmed'],
          identities: ['member code active'],
          accounts: ['member a disabled', 'member b active'],
        },
      },
      {
        first: 'a code confirm',
        second: 'an admin removal',
        seed: { identity: 'code', account: 'active' },
        waitsFor: 'member',
        rest: {
          answers: ['confirmed', 'true'],
          identities: ['member code admin_removal'],
          accounts: ['member a disabled', 'member b disabled'],
        },
      },
      {
        first: 'an admin removal',
        second: 'a code confirm',
        seed: { identity: 'code', account: 'active' },
        waitsFor: 'member',
        rest: {
          answers: ['true', 'refused'],
          identities: ['member code admin_removal'],
          accounts: ['member a disabled'],
        },
      },
      {
        first: 'a code confirm',
        second: 'a disable by identity id',
        seed: { identity: 'code', account: null },
        waitsFor: 'key',
        rest: {
          answers: ['confirmed', 'failed: identity_has_account'],
          identities: ['member code active'],
          accounts: ['member b active'],
        },
      },
      {
        first: 'a disable by identity id',
        second: 'a code confirm',
        seed: { identity: 'code', account: null },
        waitsFor: 'key',
        rest: {
          answers: ['true', 'confirmed'],
          identities: ['member code active'],
          accounts: ['member b active'],
        },
      },
      {
        first: 'an email link',
        second: 'a code confirm',
        seed: { identity: null, account: null },
        waitsFor: 'key',
        rest: {
          answers: ['resolved member', 'confirmed'],
          identities: ['member code active'],
          accounts: ['member b active'],
        },
      },
      {
        first: 'a code confirm',
        second: 'an email link',
        seed: { identity: null, account: null },
        waitsFor: 'key',
        rest: {
          answers: ['confirmed', 'resolved member'],
          identities: ['member code active'],
          accounts: ['member b active'],
        },
      },
      {
        first: 'an email link',
        second: 'the delete of a disabled row',
        seed: { identity: null, account: 'disabled' },
        waitsFor: 'key',
        rest: {
          answers: ['resolved member', 'true'],
          identities: ['member email active'],
          accounts: ['member b active'],
        },
      },
      {
        first: 'the delete of a disabled row',
        second: 'an email link',
        seed: { identity: null, account: 'disabled' },
        waitsFor: 'key',
        rest: {
          answers: ['true', 'resolved member'],
          identities: ['member email active'],
          accounts: ['member b active'],
        },
      },
      {
        first: 'a projected row',
        second: 'the delete of a disabled row',
        seed: { identity: 'email', account: 'disabled' },
        waitsFor: 'key',
        rest: {
          answers: ['resolved member', 'true'],
          identities: ['member email active'],
          accounts: ['member b active'],
        },
      },
      {
        first: 'the delete of a disabled row',
        second: 'a projected row',
        seed: { identity: 'email', account: 'disabled' },
        waitsFor: 'key',
        rest: {
          answers: ['true', 'refused 404'],
          identities: ['member email user_unlink'],
          accounts: [],
        },
      },
      {
        first: 'a projected row',
        second: 'an unlink',
        seed: { identity: 'email', account: 'active' },
        waitsFor: 'key',
        rest: {
          answers: ['resolved member', 'true'],
          identities: ['member email user_unlink'],
          accounts: ['member a disabled', 'member b disabled'],
        },
      },
      {
        first: 'an unlink',
        second: 'a projected row',
        seed: { identity: 'email', account: 'active' },
        waitsFor: 'key',
        rest: {
          answers: ['true', 'refused 404'],
          identities: ['member email user_unlink'],
          accounts: ['member a disabled'],
        },
      },
      {
        first: 'a projected row',
        second: 'the end of an email link',
        seed: { identity: 'email', account: 'active' },
        waitsFor: 'key',
        rest: {
          answers: ['resolved member', 'ended'],
          identities: ['member email email_revalidation'],
          accounts: ['member a disabled', 'member b disabled'],
        },
      },
      {
        first: 'the end of an email link',
        second: 'a projected row',
        seed: { identity: 'email', account: 'active' },
        waitsFor: 'key',
        rest: {
          answers: ['ended', 'refused 404'],
          identities: ['member email email_revalidation'],
          accounts: ['member a disabled'],
        },
      },
      // A link and an end read the member's row before the key lock and a retire
      // holds that row, so these two meet there. An administrator's removal holds
      // it too, and meets a code confirm there.
      {
        first: 'an email link',
        second: 'a retire',
        seed: { identity: null, account: null },
        waitsFor: 'member',
        rest: {
          answers: ['resolved member', 'retired'],
          identities: ['member email retire'],
          accounts: ['member b disabled'],
        },
      },
      {
        first: 'a retire',
        second: 'an email link',
        seed: { identity: null, account: null },
        waitsFor: 'member',
        rest: { answers: ['retired', 'refused 404'], identities: [], accounts: [] },
      },
      {
        first: 'the end of an email link',
        second: 'a retire',
        seed: { identity: 'email', account: 'active' },
        waitsFor: 'member',
        rest: {
          answers: ['ended', 'retired'],
          identities: ['member email email_revalidation'],
          accounts: ['member a disabled'],
        },
      },
      {
        first: 'a retire',
        second: 'the end of an email link',
        seed: { identity: 'email', account: 'active' },
        waitsFor: 'member',
        rest: {
          answers: ['retired', 'unchanged'],
          identities: ['member email retire'],
          accounts: ['member a disabled'],
        },
      },
    ]

    describe.each(['slack', 'teams'] as const)('%s', medium => {
      describe('two writers of one key wait on the key lock, both orders', () => {
        it.each(PAIRS)('$first, then $second', async ({ first, second, seed, waitsFor, rest }) => {
          const scene = await seedScene(medium, seed)

          const { answers, firstWait, secondWait, seen } = await inOrder(
            await holdIdentities(),
            () => start(first, scene),
            () => start(second, scene),
            heldKeyLocks
          )

          // Only a retire of a member without an identity has no key to lock.
          expect(seen).toBe(first === 'a retire' && seed.identity === null ? 0 : 1)
          if (waitsFor === 'key') {
            expect(secondWait).toMatchObject(keyLockWait(firstWait.pid))
          } else {
            expect(secondWait).toMatchObject({
              locktype: 'transactionid',
              blockers: [firstWait.pid],
            })
          }
          expect(answers).toEqual(
            rest.answers.map(answer =>
              answer === 'refused' ? `${medium}_target_not_found` : answer
            )
          )
          expect(await identitiesAtRest()).toEqual(rest.identities)
          expect(await accountsAtRest(medium)).toEqual(rest.accounts)
        })

        /** A member with two keys and one account row of each. */
        async function seedTwoKeys(): Promise<{ memberId: string; accountIds: string[] }> {
          const { memberId, accountId } = await seedScene(medium, {
            identity: 'code',
            account: 'active',
          })
          const sender = MEDIA[medium].otherSender
          await insertIdentityRow(medium, memberId, 'code', sender)
          const otherAccountId = await insertAccountRow(medium, memberId, { sender })
          return { memberId, accountIds: [required(accountId, 'account row'), otherAccountId] }
        }

        it('a retire of a member with two keys, then the unlink of each key', async () => {
          const { memberId, accountIds } = await seedTwoKeys()
          const holder = await holdIdentities()
          const started: Array<Promise<string>> = []
          try {
            started.push(answerOf(retire(memberId)))
            const retiring = await nextWait([], 'the retire to wait')
            expect(await heldKeyLocks(retiring.pid)).toBe(2)
            const known = [retiring.pid]
            for (const accountId of accountIds) {
              started.push(answerOf(unlink(memberId, accountId)))
              const unlinking = await nextWait(known, 'the unlink to wait')
              expect(unlinking).toMatchObject(keyLockWait(retiring.pid))
              known.push(unlinking.pid)
            }
            await holder.commit()
            expect(await Promise.all(started)).toEqual(['retired', 'false', 'false'])
          } finally {
            await holder.rollback()
            await Promise.all(started)
          }

          expect(await identitiesAtRest()).toEqual(['member code retire', 'member code retire'])
          expect(await accountsAtRest(medium)).toEqual(['member a disabled', 'member a disabled'])
        })

        it('the unlink of each key, then a retire of the member with both keys', async () => {
          const { memberId, accountIds } = await seedTwoKeys()
          const holder = await holdIdentities()
          const started: Array<Promise<string>> = []
          try {
            const unlinkers: number[] = []
            for (const accountId of accountIds) {
              started.push(answerOf(unlink(memberId, accountId)))
              const unlinking = await nextWait(unlinkers, 'the unlink to wait')
              expect(await heldKeyLocks(unlinking.pid)).toBe(1)
              unlinkers.push(unlinking.pid)
            }
            started.push(answerOf(retire(memberId)))
            const retiring = await nextWait(unlinkers, 'the retire to wait')
            expect(retiring).toMatchObject({
              locktype: 'advisory',
              classId: EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS,
            })
            expect(retiring.blockers).toHaveLength(1)
            expect(unlinkers).toContain(retiring.blockers[0])
            await holder.commit()
            expect(await Promise.all(started)).toEqual(['true', 'true', 'retired'])
          } finally {
            await holder.rollback()
            await Promise.all(started)
          }

          expect(await identitiesAtRest()).toEqual([
            'member code user_unlink',
            'member code user_unlink',
          ])
          expect(await accountsAtRest(medium)).toEqual(['member a disabled', 'member a disabled'])
        })
      })

      describe('the key ends while an email link of it runs', () => {
        /**
         * The held link found no identity of the key and asks the provider; the
         * member confirms a code meanwhile, which gives the key a row to end.
         */
        async function confirmDuringLookup(scene: Scene, code: string): Promise<Scene> {
          await waitFor(() => (lookupHold!.arrived === 1 ? true : null), 'the email lookup')
          expect(await confirmCode(medium, code, 'a')).toBe('confirmed')
          const { rows } = await pool.query<{ id: string }>(
            `SELECT id FROM workflow_approval_medium_accounts`
          )
          expect(rows).toHaveLength(1)
          return { ...scene, accountId: rows[0]!.id }
        }

        it.each([
          {
            writer: 'an unlink',
            reason: 'user_unlink',
            refused: 'refused 404',
            linkFirst: false,
            meet: 'key',
          },
          {
            writer: 'an unlink',
            reason: 'user_unlink',
            refused: 'refused 404',
            linkFirst: true,
            meet: 'key',
          },
          // The removal and the link both lock the member's row before the key.
          {
            writer: 'an admin removal',
            reason: 'admin_removal',
            refused: 'refused 403',
            linkFirst: false,
            meet: 'member',
          },
        ])(
          '$writer refuses the link (link first: $linkFirst)',
          async ({ writer, reason, refused, linkFirst, meet }) => {
            const scene = await seedScene(medium, { identity: null, account: null })
            const code = await createCode(medium, scene.memberId, 'a')
            holdLookups()
            const linking = start('an email link', scene)
            try {
              const linked = await confirmDuringLookup(scene, code)

              const link = () => {
                lookupHold!.release()
                return linking
              }
              const end = () => start(writer, linked)
              const { answers, firstWait, secondWait, seen } = await inOrder(
                await holdIdentities(),
                linkFirst ? link : end,
                linkFirst ? end : link,
                heldKeyLocks
              )

              expect(seen).toBe(1)
              expect(secondWait).toMatchObject(
                meet === 'key'
                  ? keyLockWait(firstWait.pid)
                  : { locktype: 'transactionid', blockers: [firstWait.pid] }
              )
              expect(answers).toEqual(linkFirst ? [refused, 'true'] : ['true', refused])
              expect(await identitiesAtRest()).toEqual([`member code ${reason}`])
              expect(await accountsAtRest(medium)).toEqual(['member a disabled'])
            } finally {
              lookupHold!.release()
              await linking
            }
          }
        )

        // The link locks the member's row first, finds the key linked by the code
        // and commits. It then checks the member's access and writes its account
        // row in a second transaction, and the removal can go before or after that.
        it.each([
          {
            order: 'before the link writes its row',
            hold: `LOCK TABLE user_agents IN ACCESS EXCLUSIVE MODE`,
            linkAhead: false,
            answer: 'refused 403',
            accounts: ['member a disabled'],
          },
          {
            order: 'after the link wrote its row',
            hold: `SELECT 1 FROM users FOR SHARE`,
            linkAhead: true,
            answer: 'resolved member',
            accounts: ['member a disabled', 'member b disabled'],
          },
        ])(
          'an admin removal that waited for the link ends the key $order',
          async ({ hold, linkAhead, answer, accounts }) => {
            const scene = await seedScene(medium, { identity: null, account: null })
            const code = await createCode(medium, scene.memberId, 'a')
            holdLookups()
            const linking = start('an email link', scene)
            const holders: OpenTransaction[] = []
            let removing: Promise<string> | null = null
            try {
              const linked = await confirmDuringLookup(scene, code)
              const identities = await holdIdentities()
              holders.push(identities)
              lookupHold!.release()
              const linkWait = await nextWait([], 'the link to wait')
              // The access check of the link reads `user_agents`, the removal does
              // not. The removal waits for a share lock of the member's row, the
              // link does not.
              const behind = await openTransaction()
              holders.push(behind)
              await behind.client.query(hold)
              removing = start('an admin removal', linked)
              const removalWait = await nextWait([linkWait.pid], 'the removal to wait')
              expect(removalWait.locktype).toBe('transactionid')

              await identities.commit()
              expect(await (linkAhead ? linking : removing)).toBe(linkAhead ? answer : 'true')
              const heldBack = await nextWait([], 'the call that is held back')
              expect(heldBack.blockers).toEqual([behind.pid])
              expect(heldBack.pid === removalWait.pid).toBe(linkAhead)
              await behind.commit()

              expect(await Promise.all([linking, removing])).toEqual([answer, 'true'])
              expect(await identitiesAtRest()).toEqual(['member code admin_removal'])
              expect(await accountsAtRest(medium)).toEqual(accounts)
              expect(await sendMessage(medium)).toBe('refused 403')
            } finally {
              lookupHold!.release()
              for (const holder of holders) await holder.rollback()
              await linking
              await removing
            }
          }
        )
      })

      describe('a disable whose row ended while another person confirmed the key by code', () => {
        const cases = [
          {
            held: 'an unlink',
            account: 'active' as const,
            endReason: 'user_unlink',
            endedBy: 'an unlink',
            answer: 'false',
          },
          {
            held: 'an admin removal',
            account: 'active' as const,
            endReason: 'user_unlink',
            endedBy: 'an unlink',
            answer: 'false',
          },
          {
            held: 'a disable by identity id',
            account: null,
            endReason: 'user_unlink',
            endedBy: 'a disable by identity id',
            answer: 'false',
          },
          {
            held: 'a retire',
            account: 'active' as const,
            endReason: 'user_unlink',
            endedBy: 'an unlink',
            answer: 'retired',
          },
        ]

        it.each(cases)('$held leaves the new link active', async test => {
          const scene = await seedScene(medium, { identity: 'code', account: test.account })
          const otherId = await insertUser('other', 'other@example.test')
          const otherCode = await createCode(medium, otherId, 'a')
          // PostgreSQL grants the key lock in arrival order: the writer that ends
          // the row, then the other person's confirm, then the held call, which
          // read the row before either of them wrote.
          const holder = await openTransaction()
          const started: Array<Promise<string>> = []
          try {
            await lockExternalChannelIdentityKey(
              holder.client,
              medium,
              keyOf(medium, MEDIA[medium].sender)
            )
            const known: number[] = []
            for (const begin of [
              () => start(test.endedBy, scene),
              () => answerOf(confirmCode(medium, otherCode, 'a')),
              () => start(test.held, scene),
            ]) {
              started.push(begin())
              const waiting = await nextWait(known, 'a writer to wait for the key lock')
              expect(waiting).toMatchObject({
                locktype: 'advisory',
                classId: EXTERNAL_CHANNEL_IDENTITY_KEY_LOCK_CLASS,
              })
              known.push(waiting.pid)
            }
            await holder.commit()
            expect(await Promise.all(started)).toEqual(['true', 'confirmed', test.answer])
          } finally {
            await holder.rollback()
            await Promise.all(started)
          }

          expect(await identitiesAtRest()).toEqual([
            `member code ${test.endReason}`,
            'other code active',
          ])
          expect(await accountsAtRest(medium)).toEqual(
            test.account ? ['member a disabled', 'other a active'] : ['other a active']
          )
        })
      })

      describe('a preference that points at an account can be saved while the account is disabled', () => {
        it.each([
          { writer: 'an admin removal', answer: 'true', reaches: 'preference' },
          { writer: 'an unlink', answer: 'true', reaches: 'preference' },
          { writer: 'a channel deletion', answer: '1', reaches: 'preference' },
          { writer: 'a retire', answer: 'retired', reaches: 'challenge' },
        ])(
          "$writer leaves the account row open to a preference's key share",
          async ({ writer, answer, reaches }) => {
            const scene = await seedScene(medium, { identity: 'code', account: 'active' })
            const accountId = required(scene.accountId, 'account row')
            await pool.query(
              `INSERT INTO user_notification_preferences(user_id, preferred_account_id)
               VALUES ($1, $2)`,
              [scene.memberId, accountId]
            )

            // The row the writer reaches after it locked the account rows. The
            // scene's code is the member's open challenge.
            const holder = await openTransaction()
            const started: Array<Promise<string>> = []
            try {
              const held = await holder.client.query(
                reaches === 'preference'
                  ? `SELECT 1 FROM user_notification_preferences WHERE user_id = $1 FOR UPDATE`
                  : `SELECT 1 FROM workflow_approval_medium_challenges
                      WHERE user_id = $1 AND consumed_at IS NULL FOR UPDATE`,
                [scene.memberId]
              )
              expect(held.rowCount).toBe(1)
              started.push(start(writer, scene))
              const waiting = await nextWait([], 'the writer to wait')
              expect(waiting).toMatchObject({ locktype: 'transactionid', blockers: [holder.pid] })

              // The lock a foreign key takes on the account when a preference names it.
              const shared = await pool.query(
                `SELECT 1 FROM workflow_approval_medium_accounts WHERE id = $1 FOR KEY SHARE NOWAIT`,
                [accountId]
              )
              expect(shared.rowCount).toBe(1)
              // The writer does hold the row.
              await expect(
                pool.query(
                  `SELECT 1 FROM workflow_approval_medium_accounts WHERE id = $1 FOR UPDATE NOWAIT`,
                  [accountId]
                )
              ).rejects.toMatchObject({ code: '55P03' })

              await holder.commit()
              expect(await Promise.all(started)).toEqual([answer])
            } finally {
              await holder.rollback()
              await Promise.all(started)
            }
            expect(await accountsAtRest(medium)).toEqual(['member a disabled'])
          }
        )
      })

      describe('a channel deletion and a key-wide disable lock the rows in one order', () => {
        const LOW_ID = '00000000-0000-4000-8000-000000000001'
        const HIGH_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

        // The unlink and the admin removal find their row ended after a deletion,
        // so they leave the identity; the other two end it in both orders.
        it.each(
          [
            { writer: 'the end of an email link', answer: 'ended', late: 'ended' },
            { writer: 'an unlink', answer: 'true', late: 'false' },
            { writer: 'an admin removal', answer: 'true', late: 'false' },
            { writer: 'a retire', answer: 'retired', late: 'retired' },
          ].flatMap(test => [
            { ...test, deletionFirst: true },
            { ...test, deletionFirst: false },
          ])
        )(
          '$writer (deletion first: $deletionFirst)',
          async ({ writer, answer, late, deletionFirst }) => {
            const scene = await seedScene(medium, { identity: 'email', account: null })
            // The higher id is stored first and in the conversation that sorts
            // first, so neither the table nor an index gives the rows by id.
            await insertAccountRow(medium, scene.memberId, {
              id: HIGH_ID,
              conversationId: MEDIA[medium].earlierConversationId,
            })
            await insertAccountRow(medium, scene.memberId, { id: LOW_ID })
            const stored = await pool.query<{ id: string }>(
              `SELECT id FROM workflow_approval_medium_accounts ORDER BY ctid`
            )
            expect(stored.rows.map(row => row.id)).toEqual([HIGH_ID, LOW_ID])

            const holder = await openTransaction()
            try {
              await holder.client.query(
                `SELECT id FROM workflow_approval_medium_accounts WHERE id = $1 FOR UPDATE`,
                [HIGH_ID]
              )
            } catch (err) {
              await holder.rollback()
              throw err
            }
            const disable = () => start(writer, { ...scene, accountId: LOW_ID })
            const deletion = () => start('a channel deletion', scene)
            const { answers, firstWait, secondWait, seen } = await inOrder(
              holder,
              deletionFirst ? deletion : disable,
              deletionFirst ? disable : deletion,
              async () => {
                const { rows } = await pool.query<{ id: string }>(
                  `SELECT id FROM workflow_approval_medium_accounts
                  WHERE id = $1 FOR UPDATE SKIP LOCKED`,
                  [LOW_ID]
                )
                return rows.length
              }
            )

            expect(answers).toEqual(deletionFirst ? ['2', late] : [answer, '0'])
            expect(await accountsAtRest(medium)).toEqual(['member a disabled', 'member a disabled'])
            // The first writer held the lower id while it waited for the higher one.
            expect(seen).toBe(0)
            expect(firstWait.blockers).toEqual([holder.pid])
            expect(secondWait).toMatchObject({
              locktype: 'transactionid',
              blockers: [firstWait.pid],
            })
          }
        )
      })
    })
  }
)

import { vi } from 'vitest'
import express, { type Express } from 'express'
import bcrypt from 'bcryptjs'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Pool, type PoolClient } from 'pg'
import request from 'supertest'
import { createApp } from '../../src/app.js'
import { createBoundedPgPoolForConnection } from '../../src/boundedPgPool.js'
import { config } from '../../src/config.js'
import { type DbClient, pool as corePool, rateLimitPool } from '../../src/db.js'
import { clerumErrorHandler } from '../../src/http/errorHandler.js'
import { createExternalMembersRouter } from '../../src/routes/external/members.js'
import {
  type ActivationOptions,
  type ActivationReceipt,
  activateUnifiedIdentity,
} from '../../src/services/identity/activation.js'
import { reviewAddresses } from '../../src/services/identity/activationAddresses.js'
import type { ActivationEvidence } from '../../src/services/identity/activationEvidence.js'
import {
  attestManifest,
  readLocalReadiness,
  readManifest,
} from '../../src/services/identityMigration/manifest.js'
import {
  type ActorProof,
  classifyAll,
  readEffectivePlans,
  resolvePlan,
} from '../../src/services/identityMigration/planStore.js'
import { databaseTime } from '../../src/services/identityMigration/shared.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../../src/utils/auth/sessionCookies.js'
import { MockGateway } from '../mockGateway.js'
import { waitForDatabaseConnectionsToClose } from '../realPostgresCleanup.js'
import { type MigrationDatabase, type MigrationDatabases, runInitDb } from './migrationDatabases.js'
import { endPoolAndWaitForClients } from './realPostgresTeardown.js'

/**
 * Deployments with old administrator accounts that are switched to member accounts. Each
 * test gets its own copy of one migrated database, because the switch cannot be
 * taken back.
 *
 * The switch refuses while anybody else is connected. So the pools of the tests and of
 * the service are ended before each call of it, and opened again by whoever is next.
 */

export const DEPLOYMENT = 'fixture-deployment'
export const PASSWORD = `fixture-${randomUUID()}`
/** Of a member account. The old account of the same person has the other one. */
export const MEMBER_PASSWORD = `fixture-${randomUUID()}`

export type Row = Record<string, unknown>
export type OldAdministrator = { id: string; username: string; email: string }
type Change = { [key: string]: unknown }

/** Gives everything in the database to a login that is no superuser, as a managed one is. */
const handOver = (owner: string) => `
  DO $$
  DECLARE item record;
  BEGIN
    FOR item IN
      SELECT format('ALTER %s %s OWNER TO ${owner}',
                    CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END,
                    c.oid::regclass) AS statement
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
         AND c.relkind IN ('r', 'p', 'v', 'S')
         AND NOT EXISTS (SELECT 1 FROM pg_depend d
                          WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
                            AND d.deptype IN ('a', 'i', 'e') AND c.relkind = 'S')
      UNION ALL
      SELECT format('ALTER FUNCTION %s OWNER TO ${owner}', p.oid::regprocedure)
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND p.prokind = 'f'
         AND NOT EXISTS (SELECT 1 FROM pg_depend d
                          WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid
                            AND d.deptype = 'e')
      UNION ALL
      SELECT format('ALTER SCHEMA %I OWNER TO ${owner}', nspname)
        FROM pg_namespace
       WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
    LOOP
      EXECUTE item.statement;
    END LOOP;
  END $$`

export async function createActivationDeployments(
  admin: Pool,
  databases: MigrationDatabases,
  prefix: string
) {
  const owner = `${prefix}_owner_${randomBytes(4).toString('hex')}`
  const ownerPassword = randomBytes(16).toString('hex')
  const template = await databases.create(`${prefix}_template`)
  // A pool that ends here: nobody may be connected to a database that is copied.
  const migrating = new Pool({ connectionString: template.url.toString() })
  try {
    await runInitDb(migrating)
    await migrating.query(`CREATE ROLE ${owner} LOGIN PASSWORD '${ownerPassword}'`)
    await migrating.query(`ALTER DATABASE ${template.database} OWNER TO ${owner}`)
    await migrating.query(handOver(owner))
  } finally {
    await endPoolAndWaitForClients(migrating)
  }
  await waitForDatabaseConnectionsToClose(admin, template.database)
  const hashes = {
    old: await bcrypt.hash(PASSWORD, 12),
    member: await bcrypt.hash(MEMBER_PASSWORD, 12),
  }

  let current: MigrationDatabase
  /** By the role that its connections work as. */
  const open = new Map<'owner' | 'serving', Pool>()

  function poolAs(kind: 'owner' | 'serving'): Pool {
    const found = open.get(kind)
    if (found) return found
    const url = current.url.toString()
    const created =
      kind === 'serving'
        ? watched('service', bounded(url, 5, '-c role=control_api_runtime'))
        : new Pool({ connectionString: url })
    open.set(kind, created)
    return created
  }

  /** With the limits of time that the service and the command have. */
  const bounded = (connectionString: string, max: number, options: string) =>
    createBoundedPgPoolForConnection(
      connectionString,
      {
        max,
        idleTimeoutMillis: 120_000,
        connectionTimeoutMillis: 30_000,
        statementTimeoutMillis: 30_000,
      },
      Pool,
      options
    )

  /** What the command has sent, in the current deployment. */
  const statements: string[] = []
  type Sender = 'service' | 'command'
  /** Runs once, before the statement of the sender that has this text the `nth` time. */
  let intervention: {
    sender: Sender
    text: string
    nth: number
    run: () => Promise<unknown>
  } | null = null

  function watched(sender: Sender, pool: Pool): Pool {
    pool.on('connect', client => {
      const send = client.query.bind(client) as (...args: unknown[]) => unknown
      client.query = ((text: unknown, ...rest: unknown[]) => {
        if (sender === 'command') statements.push(String(text))
        const found = intervention
        const isMeant = found?.sender === sender && String(text).includes(found.text)
        if (!found || !isMeant || --found.nth > 0) return send(text, ...rest)
        intervention = null
        return found.run().then(() => send(text, ...rest))
      }) as typeof client.query
    })
    return pool
  }

  const db = {
    query: (text: string, values?: unknown[]) => poolAs('owner').query(text, values),
  }
  vi.spyOn(corePool, 'connect').mockImplementation((() =>
    poolAs('serving').connect()) as typeof corePool.connect)
  const query = (...args: Parameters<Pool['query']>) => poolAs('serving').query(...args)
  vi.spyOn(corePool, 'query').mockImplementation(query as typeof corePool.query)
  vi.spyOn(rateLimitPool, 'query').mockImplementation(query as typeof rateLimitPool.query)

  const configuredFloor = config.identityFloorDir
  const floors = await mkdtemp(join(tmpdir(), 'activation-floor-'))

  /** Ends every connection of the tests and of the service. */
  async function quiet(): Promise<void> {
    const pools = [...open.values()]
    open.clear()
    for (const pool of pools) await endPoolAndWaitForClients(pool)
    await waitForDatabaseConnectionsToClose(admin, current.database)
  }

  /** Mounts a release floor with these keys. Without any it says nothing. */
  async function mountFloor(keys: Record<string, string> = {}): Promise<void> {
    const folder = join(floors, randomUUID())
    await mkdir(folder)
    for (const [key, value] of Object.entries(keys)) await writeFile(join(folder, key), value)
    config.identityFloorDir = folder
  }

  /** As whoever calls the command writes it afterwards. */
  const mountFloorOf = (receipt: { receiptId: string }) =>
    mountFloor({
      identityAuthority: 'canonical',
      deploymentId: DEPLOYMENT,
      identityReceiptId: receipt.receiptId,
    })

  /** A new deployment in `perTest`, which has nobody but the account of the first setup. */
  async function start(perTest: MigrationDatabases): Promise<void> {
    open.clear()
    statements.length = 0
    intervention = null
    current = await perTest.create(prefix, template.database)
    await mountFloor()
  }

  // ── People ──────────────────────────────────────────────────────────────────

  const newAddress = (local = 'fixture-zanzibar') =>
    `${local}-${randomUUID().slice(0, 8)}@example.test`

  async function oldAdministrator({
    email = newAddress(),
    status = 'active',
    sessionVersion = 4,
  } = {}): Promise<OldAdministrator> {
    const username = `fixture-quagga-${randomUUID().slice(0, 8)}`
    const { rows } = await db.query(
      `INSERT INTO control_admin_users
         (username, email, password_hash, role, status, session_version)
       VALUES ($1, $2, $3, 'admin', $4, $5) RETURNING id::text AS id`,
      [username, email, hashes.old, status, sessionVersion]
    )
    return { id: (rows[0] as { id: string }).id, username, email }
  }

  async function member({ email = newAddress(), password = true, marked = false } = {}): Promise<{
    id: string
    email: string
  }> {
    const { rows } = await db.query(
      `INSERT INTO users (email, name, password_hash, password_set_at, is_administrator)
       VALUES ($1, 'Fixture Quagga', $2, CASE WHEN $2::text IS NULL THEN NULL ELSE now() END, $3)
       RETURNING id::text AS id`,
      [email, password ? hashes.member : null, marked]
    )
    return { id: (rows[0] as { id: string }).id, email }
  }

  /** An active link of a Desktop user to an old account, or one that has ended. */
  async function operatorLink(
    controlAdminId: string,
    userId: string,
    { ended = false, db: by = db as Pick<DbClient, 'query'> } = {}
  ) {
    const { rows } = await by.query(
      `INSERT INTO gfs_desktop_operator_links
         (id, lineage_id, generation, user_id, control_admin_id, created_by, state, source,
          row_version, revoked_at, revoked_by_type, revoked_by_id, revoked_by_control_admin_id,
          revocation_reason)
       SELECT gen_random_uuid(), gen_random_uuid(), 1, $1::uuid, $2::uuid, $2::uuid, state,
              'initial_setup', 1, CASE WHEN $3 THEN now() END,
              CASE WHEN $3 THEN 'control_admin' END, CASE WHEN $3 THEN $2::uuid END,
              CASE WHEN $3 THEN $2::uuid END, CASE WHEN $3 THEN 'fixture' END
         FROM (SELECT CASE WHEN $3 THEN 'revoked' ELSE 'active' END AS state) AS wanted
       RETURNING id::text AS id`,
      [userId, controlAdminId, ended]
    )
    return (rows[0] as { id: string }).id
  }

  /** One of each thing that somebody can still answer to, all of old accounts. */
  async function sentOut(
    { matched, single }: { matched: OldAdministrator; single: OldAdministrator },
    invited = newAddress()
  ) {
    const insert = async (text: string, values: unknown[]) => {
      const { rows } = await db.query(`${text} RETURNING id::text AS id`, values)
      return (rows[0] as { id: string }).id
    }
    const invitation = 'INSERT INTO control_admin_invitations (email, invited_by_admin_id, status)'
    const member = `INSERT INTO invitations (email, role, purpose) VALUES ($1, 'member', $2)`
    return {
      invitation: await insert(`${invitation} VALUES ($1, $2, 'pending')`, [invited, single.id]),
      opened: await insert(`${invitation} VALUES ($1, $2, 'opened')`, [newAddress(), single.id]),
      desktop: await insert(member, [invited, 'admin_desktop_access']),
      reset: await insert(
        'INSERT INTO control_admin_password_reset_requests (admin_id, email) VALUES ($1, $2)',
        [single.id, single.email]
      ),
      change: await insert(
        'INSERT INTO control_admin_email_change_requests (admin_id, email) VALUES ($1, $2)',
        [single.id, newAddress()]
      ),
      memberReset: await insert(member, [matched.email, 'password_reset']),
    }
  }

  async function proofOf(adminId: string): Promise<ActorProof> {
    const { rows } = await db.query(
      'SELECT session_version FROM control_admin_users WHERE id = $1',
      [adminId]
    )
    const { session_version: sessionVersion } = rows[0] as { session_version: number }
    return { adminId, sessionVersion, jti: randomUUID(), exp: Math.floor(Date.now() / 1000) + 3600 }
  }

  async function inSnapshot<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await poolAs('serving').connect()
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      return await work(client)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }

  /** An administrator confirms that an old account and a member are the same person. */
  async function confirm(by: string, legacyAdminId: string, targetUserId: string): Promise<void> {
    const plans = await inSnapshot(readEffectivePlans)
    const plan = plans.find(one => one.legacyAdminId === legacyAdminId)!
    await resolvePlan(await proofOf(by), {
      legacyAdminId,
      targetUserId,
      observedDigest: plan.fresh.digest,
      observedRevision: plan.revision,
      disposition: 'same_person',
      corroboration: { identityRecord: 'fixture record', controlOfBothAccounts: 'fixture check' },
      reason: 'fixture reason',
      idempotencyKey: randomUUID(),
    })
  }

  async function attest(by: string, change: Change = {}): Promise<void> {
    const { digest } = await inSnapshot(readLocalReadiness)
    const passed = { result: 'passed', reference: 'fixture ticket 42' } as const
    await attestManifest(await proofOf(by), {
      observedDigest: digest,
      censusVersion: 'fixture-census-1',
      releasePins: {
        controlApi: 'control-api:1.2.3',
        gfsController: 'gfs-controller:1.2.3',
        workflowRecipes: 'workflow-recipes:1.2.3',
      },
      floorState: { requiredCapabilities: 'control-api:identity-foundation' },
      gfsIdentitySchema: {
        writer: { podCount: 1, pods: [{ name: 'gfsc-writer-1', prepared: 1 }] },
        reader: { podCount: 1, pods: [{ name: 'gfsc-reader-1', prepared: 1 }] },
      },
      oldReaderSmoke: { ...passed, release: '1.2.2' },
      watchAndFeed: passed,
      backupReference: 'fixture backup',
      restoreCheck: passed,
      recoveryOwner: 'Fixture Owner',
      oidcCallback: { notApplicable: 'There is no provider connection' },
      managedServiceVersion: { notApplicable: 'Self-hosted' },
      memberRegistrationVersion: { version: '4.5.6' },
      registry: { neverConnected: 'This installation was not registered anywhere' },
      ...change,
      idempotencyKey: randomUUID(),
    } as Parameters<typeof attestManifest>[1])
  }

  // ── A deployment that is ready ──────────────────────────────────────────────

  type Installation = {
    /** Has a member account, which has another password. */
    matched: OldAdministrator & { userId: string }
    /** Has none, and gets the account that the preparation has reserved. */
    single: OldAdministrator & { userId: string }
    disabled: OldAdministrator
  }

  /**
   * Three old administrators, and the preparation of the switch up to the attestation.
   * `before` adds what else there is.
   */
  async function prepare(
    before: (
      people: Omit<Installation, 'single'> & { single: OldAdministrator }
    ) => Promise<unknown> = async () => {},
    { matchedEmail = newAddress() } = {}
  ): Promise<Installation> {
    await db.query('DELETE FROM control_admin_users')
    const matched = {
      ...(await oldAdministrator({ email: matchedEmail })),
      userId: (await member({ email: matchedEmail })).id,
    }
    const single = await oldAdministrator()
    const disabled = await oldAdministrator({ status: 'disabled' })
    await before({ matched, single, disabled })
    await classifyAll(await proofOf(single.id), randomUUID())
    await confirm(single.id, matched.id, matched.userId)
    await attest(single.id)
    const { rows } = await db.query(
      `SELECT proposed_user_id::text AS id FROM identity_migration_plans WHERE legacy_admin_id = $1`,
      [single.id]
    )
    return { matched, single: { ...single, userId: (rows[0] as { id: string }).id }, disabled }
  }

  /** What whoever runs the installation hands in, with some of it replaced. */
  async function evidence(change: Partial<ActivationEvidence> = {}): Promise<ActivationEvidence> {
    const { manifest, addresses, now } = await inSnapshot(async client => {
      const time = await databaseTime(client)
      return {
        manifest: await readManifest(client, time),
        addresses: await reviewAddresses(client),
        now: time.toISOString(),
      }
    })
    return {
      deploymentId: DEPLOYMENT,
      manifest: { digest: manifest.digest, approved: manifest.approved },
      openChannelAgents: {
        agents: [
          { agentName: 'open-agent', channelName: 'open-channel', contextRef: 'open-context' },
        ],
        readAt: now,
      },
      registry: {
        status: 'not_applicable',
        evidenceDigest: 'b'.repeat(64),
        approvedBy: 'Fixture Owner',
        observedAt: now,
      },
      handover: { status: 'not_applicable', reference: 'fixture ticket 42', observedAt: now },
      ...(addresses.accounts.length > 0 ? { reviewedAddresses: addresses.digest } : {}),
      ...change,
    }
  }

  // ── The switch ──────────────────────────────────────────────────────────────

  /** The login of the migration: it owns the database and is no superuser. */
  function ownerUrl(): string {
    const url = new URL(current.url)
    url.username = owner
    url.password = ownerPassword
    return url.toString()
  }

  /** One connection, as the command has. */
  const commandPool = (connectionString = ownerUrl()) =>
    watched(
      'command',
      bounded(connectionString, 1, '-c application_name=activate-unified-identity')
    )

  type Call = Omit<ActivationOptions, 'pool'> & {
    evidence?: unknown
    deploymentId?: string
    dryRun?: boolean
    /** Leaves the connections of the tests open. */
    connected?: boolean
  }

  async function activate({ connected, deploymentId, dryRun, ...call }: Call = {}) {
    const given = 'evidence' in call ? call.evidence : await evidence()
    if (!connected) await quiet()
    const pool = commandPool()
    try {
      return await activateUnifiedIdentity(
        { deploymentId: deploymentId ?? DEPLOYMENT, evidence: given, dryRun },
        { pool, ...call }
      )
    } finally {
      await endPoolAndWaitForClients(pool)
    }
  }

  /** The switch, and the release floor that has to follow it. */
  async function switched(call: Call = {}): Promise<ActivationReceipt> {
    const result = await activate(call)
    if (result.outcome !== 'activated') throw new Error(JSON.stringify(result))
    const receipt = result.receipt as ActivationReceipt
    await mountFloorOf(receipt)
    // The time of a session has whole seconds, and only a later one than the switch counts.
    const nextSecond = Math.ceil(Date.parse(receipt.activatedAt) / 1000) * 1000
    await sleep(Math.max(0, nextSecond - Date.now()) + 20)
    return receipt
  }

  // ── What is there ───────────────────────────────────────────────────────────

  async function rowsOf(table: string, where = 'true', values: unknown[] = []): Promise<Row[]> {
    const { rows } = await db.query(
      `SELECT to_jsonb(t) AS stored FROM ${table} t WHERE ${where}`,
      values
    )
    return rows.map(row => (row as { stored: Row }).stored)
  }

  /** The rows of every table, and every table, column, rule, index, trigger and function. */
  async function snapshot(): Promise<Record<string, string>> {
    const named = async (text: string) => {
      const { rows } = await db.query(text)
      return Object.fromEntries(
        (rows as { name: string; content: string }[]).map(r => [r.name, r.content])
      )
    }
    const tables = await db.query(
      `SELECT format('%I', relname) AS name FROM pg_class
        WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace`
    )
    const rows = await named(
      (tables.rows as { name: string }[])
        .map(
          ({ name }) =>
            `SELECT 'rows of ${name}' AS name,
                    md5(COALESCE(string_agg(t::text, ',' ORDER BY t::text), '')) AS content
               FROM ${name} t`
        )
        .join(' UNION ALL ')
    )
    const schema = await named(
      `SELECT 'column ' || attrelid::regclass || '.' || attname AS name,
              concat_ws(' ', format_type(atttypid, atttypmod), attnotnull,
                        pg_get_expr(d.adbin, d.adrelid)) AS content
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid AND c.relkind = 'r'
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE c.relnamespace = 'public'::regnamespace AND a.attnum > 0 AND NOT a.attisdropped
       UNION ALL
       SELECT 'constraint ' || conrelid::regclass || '.' || conname,
              pg_get_constraintdef(oid) || convalidated
         FROM pg_constraint WHERE connamespace = 'public'::regnamespace
       UNION ALL
       SELECT 'index ' || indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
       UNION ALL
       SELECT 'trigger ' || tgrelid::regclass || '.' || tgname, pg_get_triggerdef(oid) || tgenabled::text
         FROM pg_trigger WHERE NOT tgisinternal
       UNION ALL
       SELECT 'function ' || oid::regprocedure, md5(prosrc) || COALESCE(proacl::text, '')
         FROM pg_proc WHERE pronamespace = 'public'::regnamespace`
    )
    return { ...rows, ...schema }
  }

  /** What is different after `work`, and what it has returned. */
  async function changesOf<T>(work: () => Promise<T>): Promise<{ changed: string[]; result: T }> {
    const before = await snapshot()
    const result = await work()
    const after = await snapshot()
    const names = new Set([...Object.keys(before), ...Object.keys(after)])
    return { changed: [...names].filter(name => before[name] !== after[name]).sort(), result }
  }

  // ── The service ─────────────────────────────────────────────────────────────

  const app = createApp(new MockGateway() as never)
  // The routes that a Desktop session of a member uses.
  const external: Express = express()
  external.use(express.json())
  external.use('/api/v1', createExternalMembersRouter())
  external.use(clerumErrorHandler)
  let signIns = 0

  /** Each from an address of its own, because one address has five sign-ins a minute. */
  const signInNow = async (email: string, password: string) => {
    signIns += 1
    return (
      request(app)
        .post('/api/v1/admin/auth/login')
        .set('X-Forwarded-For', `192.0.2.${signIns % 250}`)
        // As Control UI sends it, for either kind of account.
        .send({ username: email, password })
    )
  }
  const signIn = async (email: string, password: string) => {
    await db.query('TRUNCATE password_verification_pace')
    return signInNow(email, password)
  }

  const send = (
    token: string,
    method: 'get' | 'post',
    path: string,
    body?: object,
    key: string = randomUUID()
  ) =>
    request(app)
      [method](`/api/v1/admin${path}`)
      .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}`)
      .set('Idempotency-Key', key)
      .send(method === 'get' ? undefined : body)

  /** A request of a member with their Desktop session. */
  const asMember = (session: string) =>
    request(external)
      .get('/api/v1/external/members/invitations')
      .set('x-user-session-token', session)

  /** The session that a sign-in has given. */
  function sessionOf(answer: { headers: Record<string, unknown> }): string {
    const cookies = ([] as string[]).concat((answer.headers['set-cookie'] as string[]) ?? [])
    const found = cookies.find(one => one.startsWith(`${CONTROL_UI_ADMIN_SESSION_COOKIE}=`))
    return found?.split(';')[0]!.split('=')[1] ?? ''
  }

  async function close(dropRole: (name: string) => Promise<unknown>): Promise<void> {
    vi.restoreAllMocks()
    config.identityFloorDir = configuredFloor
    await rm(floors, { recursive: true, force: true })
    await dropRole(owner)
  }

  return {
    activate,
    asMember,
    attest,
    /** Runs something once, right before the command or the service sends this. */
    beforeStatement: (
      text: string,
      run: () => Promise<unknown>,
      { sender = 'command' as Sender, nth = 1 } = {}
    ) => {
      intervention = { sender, text, nth, run }
    },
    changesOf,
    close,
    commandPool,
    confirm,
    db,
    evidence,
    hashes,
    inSnapshot,
    member,
    mountFloor,
    mountFloorOf,
    newAddress,
    oldAdministrator,
    operatorLink,
    owner,
    ownerUrl,
    poolAs,
    prepare,
    proofOf,
    quiet,
    rowsOf,
    send,
    sentOut,
    sessionOf,
    signIn,
    signInNow,
    snapshot,
    start,
    statements,
    switched,
    url: () => current.url.toString(),
    database: () => current.database,
  }
}

export type ActivationDeployments = Awaited<ReturnType<typeof createActivationDeployments>>

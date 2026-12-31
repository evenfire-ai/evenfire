import { vi } from 'vitest'
import express, { type Express } from 'express'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../../src/app.js'
import { config } from '../../src/config.js'
import { type DbClient, pool as corePool, rateLimitPool } from '../../src/db.js'
import { clerumErrorHandler } from '../../src/http/errorHandler.js'
import { createExternalMembersRouter } from '../../src/routes/external/members.js'
import { createUserSession } from '../../src/services/auth/userSessionService.js'
import { gfsDesktopOperatorLinkService as links } from '../../src/services/gfsDesktopOperatorLinkService.js'
import type { CanonicalAdminProof } from '../../src/services/identity/adminProof.js'
import { publishCanonicalConstraints } from '../../src/services/identity/canonicalConstraints.js'
import {
  signAdminToken,
  signCanonicalAdminToken,
  verifyAdminToken,
} from '../../src/utils/auth/adminAuthToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../../src/utils/auth/sessionCookies.js'
import { MockGateway } from '../mockGateway.js'
import { createMemberAccessFixture } from './memberAccessFixture.js'
import type { MigrationDatabases } from './migrationDatabases.js'
import { runInitDb } from './migrationDatabases.js'
import { capturePinoOutput } from './pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './realPostgresTeardown.js'

const DEPLOYMENT = 'fixture-deployment'

export type Row = Record<string, unknown>
export type Answer = { status: number; body: Row }
export type Administrator = {
  id: string
  email: string
  generation: string
  token: string
  /** Missing for an old administrator account. */
  proof: CanonicalAdminProof
}
export type Change = {
  key?: string
  generation?: unknown
  confirm?: unknown
  reason?: string
  /** Sent as the correlation id of the request. */
  requestId?: string
}

/**
 * Two deployments on one server: one whose administrators are member accounts, with
 * the constraints and the trigger of the switch in force, and one with old accounts.
 * The service uses the one that `use` has chosen, as its restricted database role.
 */
export async function createDesignationDeployments(databases: MigrationDatabases, prefix: string) {
  const open = async (name: string) => {
    const database = await databases.create(`${prefix}_${name}`)
    await runInitDb(database.pool)
    const serving = new Pool({
      connectionString: database.url.toString(),
      options: '-c role=control_api_runtime',
    })
    serving.on('connect', client => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown
      let previous = ''
      client.query = ((statement: unknown, values: unknown, ...rest: unknown[]) => {
        const text = String(statement)
        statements.push(text)
        const stop = stops.find(({ matches }) => matches(text, previous))
        previous = text
        const limited = waitLimitMs !== null && text.includes('set_config(name')
        const run = () => query(statement, limited ? [waitLimitMs, 60_000] : values, ...rest)
        if (!stop) return run()
        stops.splice(stops.indexOf(stop), 1)
        stop.reached()
        return stop.released.then(run)
      }) as typeof client.query
    })
    return { owner: database.pool, serving }
  }
  /** Every statement that the service has sent. */
  const statements: string[] = []
  const stops: {
    matches: (text: string, previous: string) => boolean
    reached: () => void
    released: Promise<void>
  }[] = []
  /** Replaces the limits of lockPrincipals, which a test on a slow machine could reach. */
  let waitLimitMs: number | null = null
  const unified = await open('unified')
  const old = await open('old')
  let current = unified

  const publishing = await unified.owner.connect()
  try {
    await publishing.query('BEGIN')
    // A new database has the account of the first set-up.
    await publishing.query(`UPDATE control_admin_users SET status = 'disabled'`)
    await publishCanonicalConstraints(publishing)
    await publishing.query('COMMIT')
  } finally {
    publishing.release()
  }

  const query = (...args: Parameters<Pool['query']>) => current.serving.query(...args)
  vi.spyOn(corePool, 'connect').mockImplementation((() =>
    current.serving.connect()) as typeof corePool.connect)
  vi.spyOn(corePool, 'query').mockImplementation(query as typeof corePool.query)
  vi.spyOn(rateLimitPool, 'query').mockImplementation(query as typeof rateLimitPool.query)

  const configuredFloor = config.identityFloorDir
  const floors = await mkdtemp(join(tmpdir(), 'designation-floor-'))
  await writeFile(join(floors, 'identityAuthority'), 'canonical')
  await writeFile(join(floors, 'deploymentId'), DEPLOYMENT)
  await mkdir(join(floors, 'damaged'))
  await writeFile(join(floors, 'damaged', 'identityAuthority'), '')

  const gateway = new MockGateway()
  const app = createApp(gateway as never)
  // The routes that a Desktop session of a member uses.
  const external: Express = express()
  external.use(express.json())
  external.use('/api/v1', createExternalMembersRouter())
  external.use(clerumErrorHandler)

  const fixtures = new Map(
    [unified, old].map(deployment => [
      deployment,
      createMemberAccessFixture(() => deployment.owner),
    ])
  )

  const owner = () => current.owner
  const db = { query: (text: string, values?: unknown[]) => owner().query(text, values) }

  async function record(mode: 'legacy' | 'canonical') {
    await db.query('DELETE FROM identity_authority')
    await db.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, $1, 'initialized', $2)`,
      [mode, mode === 'canonical' ? DEPLOYMENT : null]
    )
  }

  /** The release floor that the pod has mounted. An `absent` one says nothing. */
  function mountFloor(floor: 'canonical' | 'absent' | 'damaged') {
    config.identityFloorDir = floor === 'canonical' ? floors : join(floors, floor)
  }

  /**
   * Holds the next statement that matches, on whatever connection it comes, until the
   * test releases it. `previous` is the statement before it on the same connection.
   */
  function stopBefore(matches: (text: string, previous: string) => boolean) {
    let reached!: () => void
    let release!: () => void
    const arrival = new Promise<void>(resolve => {
      reached = resolve
    })
    const released = new Promise<void>(resolve => {
      release = resolve
    })
    stops.push({ matches, reached, released })
    return { arrival, release }
  }

  async function use(mode: 'unified' | 'old') {
    current = mode === 'unified' ? unified : old
    mountFloor(mode === 'unified' ? 'canonical' : 'absent')
    await record(mode === 'unified' ? 'canonical' : 'legacy')
    statements.length = 0
    stops.length = 0
    waitLimitMs = null
  }

  // ── People ──────────────────────────────────────────────────────────────────

  async function member(email = `fixture-${randomUUID()}@example.test`): Promise<string> {
    const { rows } = await db.query('INSERT INTO users (email) VALUES ($1) RETURNING id::text', [
      email,
    ])
    return (rows[0] as { id: string }).id
  }

  /** The administrator with a session of now. */
  async function signIn(id: string): Promise<Administrator> {
    const { rows } = await db.query(
      `SELECT email, admin_authority_generation::text AS generation FROM users WHERE id = $1`,
      [id]
    )
    const { email, generation } = rows[0] as { email: string; generation: string }
    const token = signCanonicalAdminToken(id, generation)
    return { id, email, generation, token, proof: verifyAdminToken(token)!.proof! }
  }

  async function administrator(id?: string): Promise<Administrator> {
    const userId = id ?? (await member())
    await db.query('UPDATE users SET is_administrator = true WHERE id = $1', [userId])
    return signIn(userId)
  }

  async function oldAdministrator(): Promise<{ id: string; token: string }> {
    const id = randomUUID()
    await db.query(
      `INSERT INTO control_admin_users
         (id, username, email, password_hash, role, status, session_version)
       VALUES ($1, $2, $3, 'fixture', 'admin', 'active', 4)`,
      [id, `fixture-${id}`, `fixture-${id}@example.test`]
    )
    return { id, token: signAdminToken(id, 'admin', 4) }
  }

  async function person(id: string) {
    const { rows } = await db.query(
      `SELECT is_administrator AS "isAdministrator", lifecycle_state AS state,
              admin_authority_generation::text AS generation
         FROM users WHERE id = $1`,
      [id]
    )
    return (rows[0] ?? null) as {
      isAdministrator: boolean
      state: string
      generation: string
    } | null
  }

  /** What an administrator sees of somebody. */
  const generationOf = async (id: string) => (await person(id))!.generation

  // ── Requests ────────────────────────────────────────────────────────────────

  async function send(
    by: { token: string },
    method: 'get' | 'post' | 'delete' | 'put',
    path: string,
    body: object = {},
    { key, requestId }: Change = {}
  ): Promise<Answer> {
    const answer = await request(app)
      [method](`/api/v1/admin${path}`)
      .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${by.token}`)
      .set(key === undefined ? {} : { 'Idempotency-Key': key })
      .set(requestId === undefined ? {} : { 'x-correlation-id': requestId })
      .send(method === 'get' ? undefined : body)
    return { status: answer.status, body: answer.body as Row }
  }

  const observed = async (id: string, change: Change) => ({
    observedGeneration: 'generation' in change ? change.generation : await generationOf(id),
  })
  const promote = async (by: { token: string }, id: string, change: Change = {}) =>
    send(by, 'post', `/users/${id}/promote`, await observed(id, change), {
      key: randomUUID(),
      ...change,
    })
  const demote = async (by: { token: string }, id: string, change: Change = {}) =>
    send(
      by,
      'post',
      `/users/${id}/demote`,
      { ...(await observed(id, change)), confirm: { action: 'demote', userId: id }, ...change },
      { key: randomUUID(), ...change }
    )
  const retire = async (by: { token: string }, id: string, change: Change = {}) =>
    send(
      by,
      'delete',
      `/users/${id}`,
      {
        reason: 'fixture',
        ...(await observed(id, change)),
        confirm: { action: 'retire', userId: id },
        ...change,
      },
      { key: randomUUID(), ...change }
    )

  /** A session of a member in the Desktop app. */
  const desktopSession = async (userId: string, email = `fixture-${userId}@example.test`) =>
    (await createUserSession({ userId, email, authenticationMethods: ['oidc'] })).token

  /** The removal by a team administrator, with their Desktop session. */
  async function removeAsTeamAdmin(
    session: string,
    id: string,
    key: string = randomUUID(),
    reason = 'fixture'
  ): Promise<Answer> {
    const answer = await request(external)
      .delete(`/api/v1/external/members/${id}`)
      .set('x-user-session-token', session)
      .set('Idempotency-Key', key)
      .send({ reason })
    return { status: answer.status, body: answer.body as Row }
  }

  // ── What an administrator holds ─────────────────────────────────────────────

  /** An invitation of an administrator, and the paired silent one for the Desktop app. */
  async function inviteAdministrator(
    by: string,
    status: 'pending' | 'opened' | 'revoked',
    { email = `fixture-${randomUUID()}@example.test`, pairedEmail = email } = {}
  ) {
    const { rows } = await db.query(
      `INSERT INTO control_admin_invitations
         (email, status, regime, invited_by_canonical_admin_user_id)
       VALUES ($1, $2, 'canonical', $3)
       RETURNING id::text`,
      [email, status, by]
    )
    const paired = await fixture().invite(pairedEmail, { purpose: 'admin_desktop_access' })
    const id = (rows[0] as { id: string }).id
    return {
      statuses: async () => {
        const found = await db.query(
          `SELECT (SELECT status FROM control_admin_invitations WHERE id = $1::uuid) AS invitation,
                  (SELECT status FROM invitations WHERE id = $2::uuid) AS paired`,
          [id, paired]
        )
        return found.rows[0] as { invitation: string; paired: string }
      },
    }
  }

  /** Lets a Desktop user work with the rights of an administrator in the file system. */
  const link = (by: Administrator, parent: Administrator, desktopUserId: string) =>
    links.link({
      proof: by.proof,
      parent: { kind: 'canonical_admin', userId: parent.id, generation: parent.generation },
      desktopUserId,
      source: 'initial_setup',
    })

  const fixture = () => fixtures.get(current)!

  // ── What has changed ────────────────────────────────────────────────────────

  async function rowsOf(table: string, where: string, values: unknown[] = []): Promise<Row[]> {
    const { rows } = await db.query(
      `SELECT to_jsonb(t) AS stored FROM ${table} t WHERE ${where}`,
      values
    )
    return rows.map(row => (row as { stored: Row }).stored)
  }

  /**
   * The content of every table, as one number for each. Every use of a member session
   * writes the second of that use, whatever comes of the request, so that is left out.
   */
  async function contents(): Promise<Map<string, string>> {
    const tables = await db.query(
      `SELECT format('%I', relname) AS name FROM pg_class
        WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace`
    )
    const { rows } = await db.query(
      (tables.rows as { name: string }[])
        .map(
          ({ name }) =>
            `SELECT '${name}' AS name, md5(COALESCE(string_agg(line, ',' ORDER BY line), '')) AS content
               FROM (SELECT ${
                 name === 'external_user_sessions'
                   ? "(to_jsonb(t) - 'last_used_at' - 'idle_expires_at')::text"
                   : 't::text'
               } AS line
                       FROM ${name} t) AS lines`
        )
        .join(' UNION ALL ')
    )
    return new Map(
      (rows as { name: string; content: string }[]).map(({ name, content }) => [name, content])
    )
  }

  /** The tables whose content is different after `work`, and what it has returned. */
  async function changesOf<T>(work: () => Promise<T>): Promise<{ tables: string[]; result: T }> {
    const before = await contents()
    const result = await work()
    const after = await contents()
    const tables = [...after.keys()].filter(name => before.get(name) !== after.get(name)).sort()
    return { tables, result }
  }

  /** The administrative events that `work` adds. */
  async function eventsOf(work: () => PromiseLike<unknown>): Promise<Row[]> {
    const { rows } = await db.query(
      'SELECT COALESCE(max(ingest_sequence), 0)::text AS last FROM administrative_events'
    )
    await work()
    return rowsOf(
      'administrative_events',
      'ingest_sequence > $1::bigint ORDER BY ingest_sequence',
      [(rows[0] as { last: string }).last]
    )
  }

  /** The changes of accounts that `work` writes to the log. */
  async function loggedBy(work: () => Promise<unknown>): Promise<Row[]> {
    const output = capturePinoOutput('info')
    try {
      await work()
      return output
        .records()
        .filter(line => line.event === 'account_authority_changed')
        .map(({ action, userId, actorKind, actorId, generation }) => ({
          action,
          userId,
          actorKind,
          actorId,
          generation,
        }))
    } finally {
      output.restore()
    }
  }

  async function close() {
    vi.restoreAllMocks()
    config.identityFloorDir = configuredFloor
    for (const { serving } of [unified, old]) await endPoolAndWaitForClients(serving)
    await rm(floors, { recursive: true, force: true })
  }

  return {
    administrator,
    changesOf,
    close,
    db: db as Pick<DbClient, 'query'>,
    demote,
    desktopSession,
    eventsOf,
    fixture,
    gateway,
    generationOf,
    inviteAdministrator,
    link,
    loggedBy,
    member,
    mountFloor,
    oldAdministrator,
    owner,
    person,
    promote,
    record,
    removeAsTeamAdmin,
    retire,
    rowsOf,
    send,
    signIn,
    statements,
    stopBefore,
    use,
    /** How long the service waits for a lock, instead of the limit that it has. */
    waitForLocks: (ms: number) => {
      waitLimitMs = ms
    },
  }
}

export type DesignationDeployments = Awaited<ReturnType<typeof createDesignationDeployments>>

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import jwt from 'jsonwebtoken'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { type RequestListener, type Server, createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Pool } from 'pg'
import request from 'supertest'
import { GfsServingHandler } from '../../gfs-controller/src/api/serve.js'
import { loadVerificationKey } from '../../gfs-controller/src/auth/keys.js'
import { verifyGfsToken } from '../../gfs-controller/src/auth/verify.js'
import { DecisionCache } from '../../gfs-controller/src/authz/cache.js'
import { DbAuditSink, PermissionClient } from '../../gfs-controller/src/authz/permissionClient.js'
import { resolveAuthzContext } from '../../gfs-controller/src/authz/subjectResolver.js'
import { type GfsConfig, loadConfig } from '../../gfs-controller/src/config.js'
import { PgBlobStagingStore } from '../../gfs-controller/src/db/blobStaging.js'
import { PgResourceStore } from '../../gfs-controller/src/db/resourceStore.js'
import { GfsWriteService, PgTransactor } from '../../gfs-controller/src/db/writeStore.js'
import { GfsServer } from '../../gfs-controller/src/server.js'
import { BlobStore } from '../../gfs-controller/src/storage/blobStore.js'
import { createGfsUploadService } from '../../gfs-controller/src/upload/uploadService.js'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pool as corePool, rateLimitPool } from '../src/db.js'
import { adminGfsTokenSigner } from '../src/gfs/adminGfsToken.js'
import {
  type ExternalGfsMemberLink,
  type ExternalGfsOldAccountLink,
  resolveExternalGfsAuthority,
  signLinkedAdminGfsToken,
} from '../src/gfs/externalAuthority.js'
import { mintExternalGfsReadToken } from '../src/gfs/externalGfsRead.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { createExternalGfsRouter } from '../src/routes/external/gfs.js'
import { issueExternalUserSession } from '../src/services/auth/externalSessionIssuance.js'
import { gfsDesktopOperatorLinkService } from '../src/services/gfsDesktopOperatorLinkService.js'
import type { CanonicalAdminProof } from '../src/services/identity/adminProof.js'
import {
  signAdminToken,
  signCanonicalAdminToken,
  verifyAdminToken,
} from '../src/utils/auth/adminAuthToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

/**
 * The file system for an administrator who is a member account: directly from
 * Control UI, and from the Desktop of a user who is linked to one. The tokens go
 * to the real gfs-controller, with the database roles that it has.
 */

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'

type Row = Record<string, unknown>
type Administrator = { userId: string; token: string; proof: CanonicalAdminProof }
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete'
type Answer = { status: number; body: Row; text: string }
type Headers = Record<string, string>
type Send = (m: Method, path: string, body?: object, headers?: Headers) => Promise<Answer>
/** Somebody who sends requests: `on` to control-api itself, `inFiles` on to gfsc. */
type Caller = {
  on: Send
  inFiles: Send
  /** Where `inFiles` has the content of a file. */
  contentOf: (id: string) => string
  /** Sends `body` on to gfsc, or the beginning of it, and leaves after `until`. */
  leave: (
    method: Method,
    path: string,
    body: { text: string; whole: boolean; headers: Headers },
    until: Promise<unknown>
  ) => Promise<void>
}
type Files = { directory: string; file: string; reader: string; path: string }

describeRealPostgres('the file system for administrators who are member accounts', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let databaseName: string
  let floors: string
  let owner: Pool
  let serving: Pool
  let gfscReader: Pool
  let gfscWriter: Pool
  let app: Express
  let external: Express
  let rootId: string
  let servers: { stop: () => Promise<unknown> }[] = []
  const usual = {
    gfscBaseUrl: config.gfscBaseUrl,
    gfscWriteBaseUrl: config.gfscWriteBaseUrl,
    desktopGfsOperatorLinkingEnabled: config.desktopGfsOperatorLinkingEnabled,
  }
  /** Every statement that control-api has sent, and those that it has the answer of. */
  let statements: string[] = []
  let answered: string[] = []
  /**
   * Runs before a statement that control-api sends, and may fail it. `send` runs
   * another one first, on the same connection.
   */
  let beforeStatement: (text: string, send: (text: string) => unknown) => unknown = () => undefined

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    const database = await databases.create('gfs_administrators')
    databaseName = database.database
    owner = database.pool
    await runInitDb(owner)
    const as = (role: string) =>
      new Pool({ connectionString: database.url.toString(), options: `-c role=${role}` })

    serving = as('control_api_runtime')
    serving.on('connect', client => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown
      client.query = (async (text: unknown, ...rest: unknown[]) => {
        statements.push(String(text))
        await beforeStatement(String(text), query)
        const result = await query(text, ...rest)
        answered.push(String(text))
        return result
      }) as typeof client.query
    })
    for (const pool of [corePool, rateLimitPool]) {
      vi.spyOn(pool, 'connect').mockImplementation((() => serving.connect()) as typeof pool.connect)
      vi.spyOn(pool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
        serving.query(...args)) as typeof pool.query)
    }
    gfscReader = as('gfs_controller_reader')
    gfscWriter = as('gfs_controller')

    floors = await mkdtemp(join(tmpdir(), 'gfs-administrators-floor-'))
    await writeFile(join(floors, 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'deploymentId'), DEPLOYMENT)

    const storage = await mkdtemp(join(floors, 'storage-'))
    config.gfscBaseUrl = await gfsc(gfscReader, 'reader', storage)
    config.gfscWriteBaseUrl = await gfsc(gfscWriter, 'writer', storage)
    config.desktopGfsOperatorLinkingEnabled = true
    app = createApp(new MockGateway() as never)
    external = express().use(express.json()).use(createExternalGfsRouter()).use(clerumErrorHandler)
    rootId = await resource({ name: '', kind: 'directory', path_cache: '/' })
  }, 120_000)

  afterAll(async () => {
    try {
      Object.assign(config, usual)
      for (const server of servers) await server.stop()
      // The parts of uploads take their turn on one connection, which control-api
      // keeps until it breaks.
      await adminPool?.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = $1 AND pid <> pg_backend_pid()
            AND query ~ '^SELECT pg_(try_)?advisory_(un)?lock'`,
        [databaseName]
      )
      vi.restoreAllMocks()
      for (const pool of [serving, gfscReader, gfscWriter]) await endPoolAndWaitForClients(pool)
      await databases?.close(database => adminPool.query(`DROP DATABASE IF EXISTS ${database}`))
      if (floors) await rm(floors, { recursive: true, force: true })
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    beforeStatement = () => undefined
    await canonicalMode()
    statements = []
  })

  // ── The deployment and its people ─────────────────────────────────────────

  async function record(mode: 'legacy' | 'canonical') {
    await owner.query('DELETE FROM identity_authority')
    await owner.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, $1, 'initialized', $2)`,
      [mode, mode === 'canonical' ? DEPLOYMENT : null]
    )
  }

  async function canonicalMode() {
    config.identityFloorDir = floors
    await record('canonical')
  }

  async function legacyMode() {
    config.identityFloorDir = join(floors, 'absent')
    await record('legacy')
  }

  async function member(isAdministrator = false): Promise<string> {
    const id = randomUUID()
    // A generation that a number could not hold, to see that it stays a text.
    await owner.query(
      `INSERT INTO users (id, email, is_administrator, admin_authority_generation)
       VALUES ($1, $2, $3, 9007199254740993)`,
      [id, `fixture-${id}@example.test`, isAdministrator]
    )
    return id
  }

  async function administrator(): Promise<Administrator> {
    const userId = await member(true)
    const token = signCanonicalAdminToken(userId, '9007199254740993')
    return { userId, token, proof: verifyAdminToken(token)!.proof! }
  }

  async function oldAccount(status = 'active'): Promise<string> {
    const id = randomUUID()
    await owner.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status, session_version)
       VALUES ($1, $2, 'fixture', 'admin', $3, 4)`,
      [id, `fixture-${id}`, status]
    )
    return id
  }

  const parents = {
    member: (id: string) => ({
      canonical_admin_user_id: id,
      created_by_canonical_admin_user_id: id,
    }),
    oldAccount: (id: string) => ({ control_admin_id: id, created_by: id }),
  }

  async function storedLink(desktopUserId: string, columns: Row): Promise<string> {
    const lineageId = randomUUID()
    const all: Row = {
      id: randomUUID(),
      lineage_id: lineageId,
      generation: 1,
      state: 'active',
      source: 'initial_setup',
      row_version: 1,
      user_id: desktopUserId,
      ...columns,
    }
    const names = Object.keys(all)
    await owner.query(
      `INSERT INTO gfs_desktop_operator_links (${names.join(', ')})
       VALUES (${names.map((_, index) => `$${index + 1}`).join(', ')})`,
      Object.values(all)
    )
    return lineageId
  }

  /** A Desktop user linked to `parent`, and the authority that the link gives. */
  async function memberLink(parent: Administrator): Promise<ExternalGfsMemberLink> {
    const desktopUserId = await member()
    return {
      kind: 'linked-admin',
      regime: 'canonical_admin',
      desktopUserId,
      controlAdminId: parent.userId,
      tokenSubject: parent.userId,
      authoritySource: 'linked-admin',
      adminGeneration: parent.proof.generation,
      linkLineageId: await storedLink(desktopUserId, parents.member(parent.userId)),
      linkGeneration: 1,
      desktopUserGeneration: 1,
    }
  }

  async function oldAccountLink(controlAdminId: string): Promise<ExternalGfsOldAccountLink> {
    const desktopUserId = await member()
    return {
      kind: 'linked-admin',
      desktopUserId,
      controlAdminId,
      tokenSubject: controlAdminId,
      authoritySource: 'linked-admin',
      authGeneration: 4,
      linkLineageId: await storedLink(desktopUserId, parents.oldAccount(controlAdminId)),
      linkGeneration: 1,
      desktopUserGeneration: 1,
      controlAdminGeneration: 4,
    }
  }

  // ── Tokens ────────────────────────────────────────────────────────────────

  const READ = { drive: 'main', scopes: ['gfs.read'] as const }
  const signerOf = (token: string) =>
    adminGfsTokenSigner({ adminAuth: verifyAdminToken(token)! } as never)

  /** The claims that somebody has chosen, without the ones of every token. */
  function claimsOf(token: string): Row {
    const { iat, exp, iss, aud, ...claims } = jwt.decode(token) as Row
    expect({ iss, aud }).toEqual({ iss: config.rpcJwtIssuer, aud: config.gfsTokenAudience })
    expect(Number(exp) - Number(iat)).toBe(config.gfsTokenTtlSeconds)
    return claims
  }

  const publicKey = () =>
    createPublicKey(config.rpcJwtPrivateKey).export({ type: 'spki', format: 'pem' }).toString()
  const verified = (token: string) =>
    verifyGfsToken(token, {
      key: loadVerificationKey(publicKey()),
      audience: config.gfsTokenAudience,
      issuer: config.rpcJwtIssuer,
    })

  /** What the gfs-controller makes of a token: its reader and its writer agree. */
  async function resolved(token: string) {
    const claims = verified(token)
    const [reader, writer] = await Promise.allSettled(
      [gfscReader, gfscWriter].map(pool => resolveAuthzContext(pool, claims))
    )
    const outcome = (result: PromiseSettledResult<unknown>) =>
      result.status === 'fulfilled' ? result.value : (result.reason as { code?: string }).code
    expect(outcome(reader!)).toEqual(outcome(writer!))
    return outcome(writer!)
  }

  const DEMOTE = `UPDATE users SET is_administrator = false WHERE is_administrator`
  const REVOKE = `UPDATE gfs_desktop_operator_links
     SET state = 'revoked', revoked_at = now(), revocation_reason = 'fixture',
         revoked_by_type = 'deployment_operator'
   WHERE state = 'active'`
  const retire = (who: string) => `UPDATE users
     SET lifecycle_state = 'retired', retired_at = now(), retirement_reason = 'fixture',
         retired_by_type = 'canonical_admin', retired_by_canonical_admin_user_id = id,
         retirement_operation_id = gen_random_uuid()
   WHERE lifecycle_state = 'active' AND ${who}`

  /** Changes rows past the guards of the tables, whose refusals are not asked here. */
  async function force(change: string) {
    const client = await owner.connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL session_replication_role = replica')
      await client.query(change)
      await client.query('COMMIT')
    } finally {
      // A failed change must not leave the setting in the pool.
      client.release(true)
    }
  }

  // ── The gfs-controller and its files ──────────────────────────────────────

  /** The settings of uploads that a gfs-controller starts with when they are on. */
  function uploadSettings() {
    vi.stubEnv('GFS_DEV_MODE', 'true')
    vi.stubEnv('GFS_STORAGE_ROLE', 'writer')
    vi.stubEnv('GFS_UPLOAD_V2_ENABLED', 'true')
    vi.stubEnv('GFS_UPLOAD_MIN_FREE_BYTES', '0')
    try {
      return loadConfig().uploadV2
    } finally {
      vi.unstubAllEnvs()
    }
  }

  /** Starts a real gfs-controller, put together like in its index.ts. */
  async function gfsc(pool: Pool, role: 'reader' | 'writer', storageMountPath: string) {
    const audit = new DbAuditSink(pool)
    // Nothing listens for changes here, so its clock ends every decision at once.
    let moment = 0
    const decisions = new DecisionCache({ ttlMs: 1, now: () => moment++ })
    const permissions = new PermissionClient(pool, audit, decisions)
    const blobs = new BlobStore(storageMountPath, role)
    const writeService = new GfsWriteService(
      new PgTransactor(pool),
      blobs,
      new PgBlobStagingStore(pool)
    )
    const unlimited = { limitPerWindow: 1, check: () => undefined } as never
    const server = new GfsServer(
      {
        port: 0,
        storageMountPath,
        storageRole: role,
        tokenAudience: config.gfsTokenAudience,
        publicKey: publicKey(),
        driveName: 'main',
        devMode: true,
      } as GfsConfig,
      { isStorageMounted: async () => true, pingPermissionStore: async () => undefined },
      new GfsServingHandler({
        verifyToken: verified,
        resolveContext: (claims, requestId) => resolveAuthzContext(pool, claims, requestId),
        authorize: (ctx, resourceId, op) => permissions.authorize(ctx, resourceId, op),
        store: new PgResourceStore(pool),
        blobs,
        rateLimit: { reads: unlimited, writes: unlimited },
        ...(role === 'writer'
          ? {
              audit,
              writeService,
              uploadService: createGfsUploadService({
                pool,
                blobs,
                storageMountPath,
                config: uploadSettings(),
                permissions,
                writeService,
                audit,
              }),
            }
          : {}),
      })
    )
    const port = await server.start()
    servers.push(server)
    return `http://127.0.0.1:${port}`
  }

  async function resource(columns: Row): Promise<string> {
    const all: Row = { resource_id: randomUUID(), drive: 'main', ...columns }
    const names = Object.keys(all)
    await owner.query(
      `INSERT INTO gfs_resources (${names.join(', ')})
       VALUES (${names.map((_, index) => `$${index + 1}`).join(', ')})`,
      Object.values(all)
    )
    return String(all.resource_id)
  }

  /** A directory with a file, and a member who can be given access to them. */
  async function files(): Promise<Files> {
    const name = `fixture-${randomUUID()}`
    const directory = await resource({
      name,
      kind: 'directory',
      parent_resource_id: rootId,
      path_cache: `/${name}`,
    })
    const file = await resource({
      name: 'file.txt',
      kind: 'file',
      parent_resource_id: directory,
      path_cache: `/${name}/file.txt`,
    })
    return { directory, file, reader: await member(), path: `/${name}` }
  }

  /** What the file system holds, to see that a refused request changed nothing. */
  async function stored(): Promise<Row> {
    const { rows } = await owner.query(`
      SELECT (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM gfs_grants t) AS grants,
             (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM gfs_shares t) AS shares,
             (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.resource_id) FROM gfs_resources t) AS files,
             (SELECT count(*) FROM gfs_audit) AS audited,
             (SELECT count(*) FROM administrative_events) AS events`)
    return rows[0] as Row
  }

  /** The rows that `work` adds to a history. */
  async function added(table: 'gfs_audit' | 'administrative_events', work: () => unknown) {
    const sequence = table === 'gfs_audit' ? 'sequence_no' : 'ingest_sequence'
    const { rows } = await owner.query(
      `SELECT COALESCE(max(${sequence}), 0)::text AS last FROM ${table}`
    )
    await work()
    const { rows: found } = await owner.query(
      `SELECT to_jsonb(t) AS stored FROM ${table} t WHERE ${sequence} > $1::bigint
        ORDER BY ${sequence}`,
      [(rows[0] as { last: string }).last]
    )
    return found.map(row => (row as { stored: Row }).stored)
  }

  // ── Requests ──────────────────────────────────────────────────────────────

  /** A file has no text type, so its content arrives as bytes. */
  const answerOf = ({ status, body, text }: request.Response): Answer => ({
    status,
    body: body as Row,
    text: Buffer.isBuffer(body) ? body.toString() : text,
  })

  /** Sends requests to `listener`, on to gfsc below `files`. */
  function caller(
    listener: Express,
    session: Headers,
    { own, files, contentOf }: { own: string; files: string } & Pick<Caller, 'contentOf'>
  ): Caller {
    const under =
      (prefix: string): Send =>
      async (method, path, body, headers = {}) =>
        answerOf(
          await request(listener)
            [method](prefix + path)
            .set({ ...session, ...headers })
            .send(body)
        )
    return {
      on: under(own),
      inFiles: under(files),
      contentOf,
      async leave(method, path, { text, whole, headers }, until) {
        const server = createServer(listener).listen(0, '127.0.0.1')
        await once(server, 'listening')
        const call = httpRequest({
          host: '127.0.0.1',
          port: (server.address() as AddressInfo).port,
          method,
          path: files + path,
          agent: false,
          headers: { ...session, ...headers },
        })
        call.on('error', () => {})
        if (text) call.write(text)
        if (whole) call.end()
        await until
        call.destroy()
        server.close()
      },
    }
  }

  const inControlUi = (token: string) =>
    caller(
      app,
      { cookie: `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}` },
      {
        own: '/api/v1/gfs',
        files: '/api/v1/gfs/proxy/v1',
        contentOf: id => `/resources/${id}/content`,
      }
    )

  async function onDesktop(userId: string): Promise<Caller> {
    const teamId = randomUUID()
    await owner.query(`INSERT INTO teams (id, name) VALUES ($1, 'fixture')`, [teamId])
    await owner.query(
      `INSERT INTO team_members (team_id, user_id, role, status)
       VALUES ($1, $2, 'member', 'active')`,
      [teamId, userId]
    )
    const { token } = await issueExternalUserSession(
      {
        contract: 'v1',
        userId,
        email: `fixture-${userId}@example.test`,
        teamId,
        role: 'member',
        authenticationMethods: ['pwd'],
      },
      { policy: { issueV1: true, acceptV1: true, issueV2: false, acceptV2: true } as never }
    )
    return caller(
      external,
      { 'x-user-session-token': token },
      { own: '/external/gfs', files: '/external/gfs', contentOf: id => `/proxy/${id}` }
    )
  }

  const idOf = async (table: 'gfs_grants' | 'gfs_shares', { directory }: Files) =>
    (
      await owner.query<{ id: string }>(`SELECT id FROM ${table} WHERE resource_id = $1`, [
        directory,
      ])
    ).rows[0]!.id

  async function given(table: 'gfs_grants' | 'gfs_shares', { directory, reader }: Files) {
    const [descends, by] =
      table === 'gfs_grants' ? ['inherit', 'granted_by'] : ['include_descendants', 'created_by']
    await owner.query(
      `INSERT INTO ${table}
         (drive, resource_id, subject_type, subject_id, permissions, ${descends}, ${by})
       VALUES ('main', $1, 'user', $2, ARRAY['read'], true, 'operator:')`,
      [directory, reader]
    )
  }

  const access = ({ directory, reader }: Files) => ({
    drive: 'main',
    resourceId: directory,
    subject: { type: 'user', id: reader },
    permissions: ['read'],
  })

  /** Every write of an administrator, and the operation that the audit names. */
  const WRITES: {
    name: string
    op: string
    prepare?: (files: Files) => Promise<void>
    send: (as: Caller, files: Files) => Promise<Answer>
    /** Goes to gfsc instead of the database of control-api. */
    outside?: true
  }[] = [
    {
      name: 'grant',
      op: 'grant.put[read]',
      send: (as, on) => as.on('put', '/grants', { ...access(on), inherit: true }),
    },
    {
      name: 'removal of a grant',
      op: 'grant.delete',
      prepare: on => given('gfs_grants', on),
      send: async (as, on) => as.on('delete', `/grants/${await idOf('gfs_grants', on)}`),
    },
    {
      name: 'share',
      op: 'share.create[read]',
      send: (as, on) => as.on('post', '/shares', { ...access(on), includeDescendants: true }),
    },
    {
      name: 'removal of a share',
      op: 'share.delete',
      prepare: on => given('gfs_shares', on),
      send: async (as, on) => as.on('delete', `/shares/${await idOf('gfs_shares', on)}`),
    },
    {
      name: 'rename',
      op: 'resource.rename',
      send: (as, { file }) => as.on('patch', `/resources/${file}?drive=main`, { newName: 'n.txt' }),
    },
    {
      name: 'new file',
      op: 'write',
      outside: true,
      send: (as, { directory }) =>
        as.inFiles('post', `/resources/${directory}/children`, {
          name: 'new.txt',
          kind: 'file',
          contentBase64: Buffer.from('the text').toString('base64'),
        }),
    },
    {
      name: 'new content',
      op: 'write',
      outside: true,
      send: (as, { file }) =>
        as.inFiles('put', `/resources/${file}/content`, {
          contentBase64: Buffer.from('other text').toString('base64'),
        }),
    },
    {
      name: 'deletion',
      op: 'delete',
      outside: true,
      send: (as, { file }) => as.inFiles('delete', `/resources/${file}`),
    },
  ]

  /** An upload of one part. Whoever has the id of one can be asked to go on with it. */
  const UPLOAD = {
    content: 'the uploaded text',
    begin: async (as: Caller, { directory }: Files) => {
      const { status, text, body } = await as.inFiles('post', '/uploads?drive=main', {
        drive: 'main',
        operation: 'create',
        parentRid: directory,
        name: 'uploaded.txt',
        sizeBytes: UPLOAD.content.length,
        idempotencyKey: randomUUID(),
      })
      expect(status, text).toBe(201)
      return (body.data as { uploadId: string }).uploadId
    },
    sendPart: (as: Caller, id: string) =>
      as.inFiles('put', `/uploads/${id}/parts/0?drive=main`, Buffer.from(UPLOAD.content), {
        'content-type': 'application/offset+octet-stream',
        'upload-part-number': '0',
        'upload-offset': '0',
        'upload-chunk-length': String(UPLOAD.content.length),
        'upload-checksum': `sha256 ${createHash('sha256').update(UPLOAD.content).digest('base64')}`,
      }),
    complete: (as: Caller, id: string) =>
      as.inFiles('post', `/uploads/${id}/complete?drive=main`, {}),
  }

  /**
   * Runs `change` between the guard of a request and its effect: after the guard has
   * asked its question, right before the next transaction begins.
   */
  function afterTheGuard(question: RegExp, change: () => Promise<unknown>) {
    let asked = false
    let changed = false
    beforeStatement = async text => {
      if (question.test(text)) asked = true
      if (!asked || changed || !/^BEGIN/i.test(text)) return
      changed = true
      await change()
    }
    return () => changed
  }

  /** A gfs-controller that is slow, to look at a transfer while it runs. */
  async function slowGfsc(answer: RequestListener) {
    const server: Server = createServer(answer)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const before = { read: config.gfscBaseUrl, write: config.gfscWriteBaseUrl }
    Object.assign(config, { gfscBaseUrl: url, gfscWriteBaseUrl: url })
    return async () => {
      Object.assign(config, { gfscBaseUrl: before.read, gfscWriteBaseUrl: before.write })
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  }

  describe('a token of Control UI', () => {
    it('names a member account by its regime and its generation', async () => {
      const { userId, token } = await administrator()
      const issued = await signerOf(token)!(READ)
      expect(claimsOf(issued.token)).toEqual({
        sub: userId,
        drive: 'main',
        scopes: ['gfs.read'],
        pathBindings: [],
        principalType: 'control-admin',
        regime: 'canonical_admin',
        adminGeneration: '9007199254740993',
      })
      expect(await resolved(issued.token)).toMatchObject({
        isOperator: true,
        primarySubject: `canonical_admin:${userId}`,
      })
      await owner.query(DEMOTE)
      expect(await resolved(issued.token)).toBe('subject_denied')
    })

    it('names an old account as before, without asking the database', async () => {
      await legacyMode()
      const id = await oldAccount()
      const issued = await signerOf(signAdminToken(id, 'admin', 4))!(READ)
      expect(claimsOf(issued.token)).toEqual({
        sub: id,
        drive: 'main',
        scopes: ['gfs.read'],
        pathBindings: [],
        authGeneration: 4,
        principalType: 'control-admin',
      })
      expect(statements).toEqual([])
      expect(await resolved(issued.token)).toMatchObject({ isOperator: true, primarySubject: id })
      await owner.query(`UPDATE control_admin_users SET status = 'disabled' WHERE id = $1`, [id])
      expect(await resolved(issued.token)).toBe('subject_denied')
    })

    it('is not signed for an old account after the switch', async () => {
      const token = signAdminToken(await oldAccount(), 'admin', 4)
      await expect(signerOf(token)!(READ)).rejects.toMatchObject({ status: 503 })
      await legacyMode()
      await expect(signerOf(token)!(READ)).resolves.toHaveProperty('token')
    })

    it('is not signed for a member account that no longer administers', async () => {
      const { token } = await administrator()
      const sign = signerOf(token)!
      await expect(sign(READ)).resolves.toHaveProperty('token')
      await owner.query(DEMOTE)
      await expect(sign(READ)).rejects.toMatchObject({ status: 401, code: 'admin_proof_stale' })
    })

    it('does not leave a transaction whose commit has failed', async () => {
      const { token } = await administrator()
      beforeStatement = text => {
        if (text === 'COMMIT') throw new Error('the commit is lost')
      }
      await expect(signerOf(token)!(READ)).rejects.toThrow('the commit is lost')
      beforeStatement = () => undefined
      await expect(signerOf(token)!(READ)).resolves.toHaveProperty('token')
    })

    it('needs a session with a proof or a generation', () => {
      const session = { sub: randomUUID(), typ: 'user', role: 'admin', jti: 'x', exp: 1 }
      expect(adminGfsTokenSigner({} as never)).toBeNull()
      for (const sessionVersion of [undefined, 0, 1.5, '4']) {
        expect(
          adminGfsTokenSigner({ adminAuth: { ...session, sessionVersion } } as never)
        ).toBeNull()
      }
      expect(
        adminGfsTokenSigner({ adminAuth: { ...session, sessionVersion: 4 } } as never)
      ).not.toBeNull()
    })
  })

  describe('a token of a linked Desktop user', () => {
    const brokered = (link: ExternalGfsMemberLink | ExternalGfsOldAccountLink) => ({
      desktopUserId: link.desktopUserId,
      controlAdminId: link.controlAdminId,
      authoritySource: 'linked-admin',
      linkLineageId: link.linkLineageId,
      linkGeneration: 1,
      desktopUserGeneration: 1,
    })

    it('names the member account behind the link', async () => {
      const parent = await administrator()
      const link = await memberLink(parent)
      const signed = await signLinkedAdminGfsToken(link, {
        drive: 'main',
        scopes: ['gfs.write'],
      })
      const read = await mintExternalGfsReadToken(undefined, link, 'main')
      for (const [issued, scope] of [
        [signed, 'gfs.write'],
        [read, 'gfs.read'],
      ] as const) {
        expect(claimsOf(issued!.token)).toEqual({
          sub: parent.userId,
          drive: 'main',
          scopes: [scope],
          pathBindings: [],
          principalType: 'control-admin',
          regime: 'canonical_admin',
          adminGeneration: '9007199254740993',
          brokeredAuthority: brokered(link),
        })
      }
      expect(await resolved(signed!.token)).toMatchObject({
        isOperator: true,
        effectiveControlAdminId: `canonical_admin:${parent.userId}`,
        desktopUserId: link.desktopUserId,
      })
      await owner.query(DEMOTE)
      expect(await resolved(signed!.token)).toBe('subject_denied')
    })

    it('names an old account as before', async () => {
      await legacyMode()
      const link = await oldAccountLink(await oldAccount())
      const issued = await mintExternalGfsReadToken(undefined, link, 'main')
      expect(claimsOf(issued!.token)).toEqual({
        sub: link.controlAdminId,
        drive: 'main',
        scopes: ['gfs.read'],
        pathBindings: [],
        authGeneration: 4,
        principalType: 'control-admin',
        brokeredAuthority: brokered(link),
      })
      expect(await resolved(issued!.token)).toMatchObject({
        isOperator: true,
        effectiveControlAdminId: link.controlAdminId,
      })
      await owner.query(`UPDATE control_admin_users SET status = 'disabled' WHERE id = $1`, [
        link.controlAdminId,
      ])
      expect(await resolved(issued!.token)).toBe('subject_denied')
    })

    it.each([
      ['the parent no longer administers', DEMOTE],
      [
        'the generation of the parent has moved on',
        `UPDATE users SET admin_authority_generation = admin_authority_generation + 1
          WHERE is_administrator`,
      ],
      [
        'the Desktop user has a newer generation',
        `UPDATE users SET lifecycle_version = lifecycle_version + 1 WHERE NOT is_administrator`,
      ],
      [
        'the link has a newer generation',
        `UPDATE gfs_desktop_operator_links SET generation = 2, predecessor_id = gen_random_uuid()`,
      ],
      [
        'the link has another lineage',
        `UPDATE gfs_desktop_operator_links SET lineage_id = gen_random_uuid()`,
      ],
      ['the link is gone', `DELETE FROM gfs_desktop_operator_links`],
      ['the link is revoked', REVOKE],
      [
        'the link has another parent, who administers as well',
        `UPDATE gfs_desktop_operator_links SET canonical_admin_user_id = (
           SELECT id FROM users WHERE is_administrator AND NOT EXISTS (
             SELECT 1 FROM gfs_desktop_operator_links WHERE canonical_admin_user_id = users.id)
            LIMIT 1)
          WHERE state = 'active'`,
      ],
      ['the parent is retired', retire('is_administrator')],
      ['the Desktop user is retired', retire('NOT is_administrator')],
      [
        'the deployment is back in legacy mode',
        `UPDATE identity_authority SET mode = 'legacy', deployment_id = NULL`,
      ],
    ])('is not signed when %s', async (_name, change) => {
      await owner.query(REVOKE)
      const link = await memberLink(await administrator())
      await administrator()
      expect(await signLinkedAdminGfsToken(link, READ)).not.toBeNull()
      await force(change)
      expect(await signLinkedAdminGfsToken(link, READ)).toBeNull()
    })

    it('is not signed when the mode changes between the two questions about it', async () => {
      const link = await memberLink(await administrator())
      let asked = 0
      beforeStatement = async text => {
        if (/FROM identity_authority/.test(text) && ++asked === 2) await record('legacy')
      }
      expect(await signLinkedAdminGfsToken(link, READ)).toBeNull()
      expect(asked).toBe(2)
    })

    it('is not signed while the release does not confirm the record', async () => {
      const link = await memberLink(await administrator())
      expect(await signLinkedAdminGfsToken(link, READ)).not.toBeNull()
      config.identityFloorDir = join(floors, 'absent')
      expect(await signLinkedAdminGfsToken(link, READ)).toBeNull()
    })

    it('does not leave a transaction whose commit has failed', async () => {
      const link = await memberLink(await administrator())
      beforeStatement = text => {
        if (text === 'COMMIT') throw new Error('the commit is lost')
      }
      await expect(signLinkedAdminGfsToken(link, READ)).rejects.toMatchObject({
        status: 503,
        code: 'gfs_authority_unavailable',
      })
      beforeStatement = () => undefined
      expect(await signLinkedAdminGfsToken(link, READ)).not.toBeNull()
    })
  })

  describe('Control UI, as a member account', () => {
    const GUARD = /control_admin_revoked_tokens/

    it('hands out a token', async () => {
      const { userId, token } = await administrator()
      const { status, body } = await inControlUi(token).on('post', '/token', {
        scopes: ['gfs.read', 'gfs.write'],
      })
      expect(status).toBe(200)
      expect(claimsOf(String(body.token))).toMatchObject({
        sub: userId,
        scopes: ['gfs.read', 'gfs.write'],
        regime: 'canonical_admin',
      })
      expect(await resolved(String(body.token))).toMatchObject({ isOperator: true })
    })

    it('hands out no token after a demotion behind the guard', async () => {
      const { token } = await administrator()
      const changed = afterTheGuard(GUARD, () => owner.query(DEMOTE))
      expect(await inControlUi(token).on('post', '/token')).toMatchObject({
        status: 401,
        body: { error: 'admin_proof_stale' },
      })
      expect(changed()).toBe(true)
    })

    it('lists, resolves and reads', async () => {
      const as = inControlUi((await administrator()).token)
      const on = await files()
      const created = await WRITES.find(({ name }) => name === 'new file')!.send(as, on)
      const { resourceId, gfsUri } = created.body.data as { resourceId: string; gfsUri: string }

      const listed = await as.inFiles('get', `/resources/${on.directory}/children`)
      expect((listed.body.data as { items: Row[] }).items.map(({ name }) => name)).toEqual([
        'file.txt',
        'new.txt',
      ])
      expect(await as.inFiles('get', `/resources/${resourceId}/content`)).toMatchObject({
        status: 200,
        text: 'the text',
      })
      expect(await as.inFiles('get', `/resolve?uri=${encodeURIComponent(gfsUri)}`)).toMatchObject({
        status: 200,
      })
      const query = `?drive=main&resourceId=${on.directory}`
      expect(await as.on('get', `/grants${query}`)).toMatchObject({ status: 200 })
      expect(await as.on('get', `/shares${query}`)).toMatchObject({ status: 200 })

      await owner.query(DEMOTE)
      expect(await as.inFiles('get', `/resources/${resourceId}/content`)).toMatchObject({
        status: 401,
      })
    })

    // Routes that control-api answers itself, without the gfs-controller.
    const rid = (id: string) => id.replaceAll('-', '')
    it.each<[string, (on: Files) => string, (on: Files) => object]>([
      ['the tree', () => '/tree?drive=main&limit=1', () => ({ rootResourceId: rootId })],
      [
        'the content of a directory',
        ({ directory }) => `/resources/${directory}/children?drive=main`,
        ({ file }) => ({ items: [{ resourceId: file }] }),
      ],
      [
        'a file by its address',
        ({ file }) => `/resolve?uri=gfs://main/${rid(file)}`,
        ({ file }) => ({ resourceId: file }),
      ],
      [
        'a file by its path',
        ({ path }) => `/by-path?drive=main&path=${path}/file.txt`,
        ({ file }) => ({ resourceId: file }),
      ],
      [
        'the links to a file',
        ({ file }) => `/links?uri=gfs://main/${rid(file)}`,
        ({ file }) => ({ webLink: expect.stringContaining(rid(file)) }),
      ],
      [
        'the grants of the old standalone host',
        () => '/grants/legacy-standalone',
        () => ({ grants: [] }),
      ],
    ])('shows %s', async (_name, path, shown) => {
      const profileUi = config.desktopProfileUiBaseUrl
      config.desktopProfileUiBaseUrl = 'https://profile.example.test'
      try {
        const as = inControlUi((await administrator()).token)
        const on = await files()
        expect(await as.on('get', path(on))).toMatchObject({ status: 200, body: shown(on) })
        await owner.query(DEMOTE)
        expect(await as.on('get', path(on))).toMatchObject({ status: 401 })
      } finally {
        config.desktopProfileUiBaseUrl = profileUi
      }
    })

    it.each(WRITES)('makes a $name', async ({ op, outside, prepare, send }) => {
      const { userId, token } = await administrator()
      const on = await files()
      await prepare?.(on)
      const before = await stored()
      let answer: Answer | undefined
      let events: Row[] = []
      const audited = await added('gfs_audit', async () => {
        events = await added('administrative_events', async () => {
          answer = await send(inControlUi(token), on)
        })
      })
      expect(answer?.status, answer?.text).toBeLessThan(300)
      expect(await stored()).not.toEqual(before)

      const written = audited.filter(row => row.op === op)
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({
        outcome: outside ? 'allow' : 'allowed',
        desktop_user_id: null,
        [outside ? 'subject' : 'actor_on_behalf_of']: `canonical_admin:${userId}`,
      })
      for (const event of events) {
        expect(event).toMatchObject({
          operator_sub: userId,
          operator_identity_namespace: 'canonical_admin',
        })
      }
      expect(events).toHaveLength(/grant|share/.test(op) ? 1 : 0)
    })

    it.each(WRITES)('makes no $name after a demotion behind the guard', async write => {
      const { token } = await administrator()
      const on = await files()
      await write.prepare?.(on)
      const before = await stored()
      const calls = vi.spyOn(globalThis, 'fetch')
      const changed = afterTheGuard(GUARD, () => owner.query(DEMOTE))
      try {
        expect(await write.send(inControlUi(token), on)).toMatchObject({
          status: 401,
          body: { error: 'admin_proof_stale' },
        })
        expect(changed()).toBe(true)
        expect(calls).not.toHaveBeenCalled()
        expect(await stored()).toEqual(before)

        // The same request of somebody who is an administrator.
        beforeStatement = () => undefined
        const { status } = await write.send(inControlUi((await administrator()).token), on)
        expect(status).toBeLessThan(300)
        expect(calls).toHaveBeenCalledTimes(write.outside ? 1 : 0)
      } finally {
        calls.mockRestore()
      }
    })
  })

  describe('an upload', () => {
    /** The rows that say how an upload ended, among those that `work` adds. */
    const outcomes = async (work: () => unknown) =>
      (await added('gfs_audit', work)).filter(row => row.record_type === 'mutation_outcome')

    it('goes through with the token of a member account', async () => {
      const { userId, token } = await administrator()
      const as = inControlUi(token)
      const on = await files()
      const written = await outcomes(async () => {
        const id = await UPLOAD.begin(as, on)
        expect(await UPLOAD.sendPart(as, id)).toMatchObject({ status: 204 })
        const completed = await UPLOAD.complete(as, id)
        expect(completed.status, completed.text).toBe(201)
        expect(completed.body.data).toMatchObject({ uploadId: id, state: 'completed' })
        expect(await as.inFiles('get', `/resources/${id}/content`)).toMatchObject({
          status: 200,
          text: UPLOAD.content,
        })
      })
      expect(written).toMatchObject([
        { op: 'create', mutation_outcome: 'succeeded', subject: `canonical_admin:${userId}` },
      ])
    })

    // The id of a person is the same as administrator and as member, so either can
    // finish what the other has begun. The history names the one who finished it.
    const mayWrite = ({ directory }: Files, userId: string) =>
      owner.query(
        `INSERT INTO gfs_grants
           (drive, resource_id, subject_type, subject_id, permissions, inherit, granted_by)
         VALUES ('main', $1, 'user', $2, ARRAY['read', 'write'], true, 'operator:')`,
        [directory, userId]
      )

    it('begun as administrator is finished in the name of the member', async () => {
      const { userId, token } = await administrator()
      const on = await files()
      const asAdministrator = inControlUi(token)
      const id = await UPLOAD.begin(asAdministrator, on)
      expect(await UPLOAD.sendPart(asAdministrator, id)).toMatchObject({ status: 204 })
      await owner.query(DEMOTE)
      const asMember = await onDesktop(userId)
      const written = await outcomes(async () => {
        expect(await UPLOAD.complete(asAdministrator, id)).toMatchObject({ status: 401 })
        expect(await UPLOAD.complete(asMember, id)).toMatchObject({ status: 403 })
        await mayWrite(on, userId)
        expect(await UPLOAD.complete(asMember, id)).toMatchObject({ status: 201 })
      })
      expect(written).toMatchObject([{ mutation_outcome: 'succeeded', subject: userId }])
    })

    it('begun as member is finished in the name of the administrator', async () => {
      const { userId, token } = await administrator()
      const on = await files()
      await mayWrite(on, userId)
      const asMember = await onDesktop(userId)
      const id = await UPLOAD.begin(asMember, on)
      expect(await UPLOAD.sendPart(asMember, id)).toMatchObject({ status: 204 })
      await owner.query('DELETE FROM gfs_grants WHERE subject_id = $1', [userId])
      const written = await outcomes(async () => {
        expect(await UPLOAD.complete(asMember, id)).toMatchObject({ status: 403 })
        expect(await UPLOAD.complete(inControlUi(token), id)).toMatchObject({ status: 201 })
      })
      expect(written).toMatchObject([
        { mutation_outcome: 'succeeded', subject: `canonical_admin:${userId}` },
      ])
    })

    it('names an old account and a member by their id, as before', async () => {
      await legacyMode()
      const old = await oldAccount()
      const userId = await member()
      for (const [subject, as] of [
        [old, inControlUi(signAdminToken(old, 'admin', 4))],
        [userId, await onDesktop(userId)],
      ] as const) {
        const on = await files()
        await mayWrite(on, userId)
        const written = await outcomes(async () => {
          const id = await UPLOAD.begin(as, on)
          expect(await UPLOAD.sendPart(as, id)).toMatchObject({ status: 204 })
          expect(await UPLOAD.complete(as, id)).toMatchObject({ status: 201 })
        })
        expect(written).toMatchObject([{ mutation_outcome: 'succeeded', subject }])
      }
    })
  })

  describe('Desktop, linked to a member account', () => {
    const GUARD = /gfs_desktop_operator_links/

    it('lists, resolves and reads as administrator', async () => {
      const link = await memberLink(await administrator())
      const as = await onDesktop(link.desktopUserId)
      const on = await files()
      const created = await WRITES.find(({ name }) => name === 'new file')!.send(as, on)
      const { resourceId, gfsUri } = created.body.data as { resourceId: string; gfsUri: string }

      const reads = [
        '/resources?drive=main',
        `/resources/${on.directory}/children?drive=main`,
        `/resolve?uri=${encodeURIComponent(gfsUri)}`,
        `/proxy/${resourceId}`,
        `/grants?drive=main&resourceId=${on.directory}`,
        `/shares?drive=main&resourceId=${on.directory}`,
      ]
      for (const path of reads) {
        expect(await as.on('get', path), path).toMatchObject({ status: 200 })
      }
      expect((await as.on('get', reads[0]!)).body.data).toMatchObject({ view: 'operator' })
      expect((await as.on('get', reads[3]!)).text).toBe('the text')
      const held = `/resources/${on.file}/affordances?drive=main`
      expect((await as.on('get', held)).body).toMatchObject({ isOperator: true })

      // The administration is over and the link is still there: nobody guesses.
      await owner.query(DEMOTE)
      for (const path of [...reads, held]) {
        expect(await as.on('get', path), path).toMatchObject({
          status: 403,
          body: { error: 'gfs_operator_link_invalid' },
        })
      }

      // Without the link it is an ordinary member, who has been given nothing.
      await owner.query(REVOKE)
      expect((await as.on('get', reads[0]!)).body.data).toEqual({ items: [], nextCursor: null })
      expect((await as.on('get', held)).body).toEqual({ held: [], isOperator: false })
      for (const path of reads.slice(1)) {
        expect(await as.on('get', path), path).toMatchObject({ status: 403 })
      }
    })

    it.each(WRITES)('makes a $name', async ({ op, outside, prepare, send }) => {
      const link = await memberLink(await administrator())
      const as = await onDesktop(link.desktopUserId)
      const on = await files()
      await prepare?.(on)
      const before = await stored()
      let answer: Answer | undefined
      let events: Row[] = []
      const audited = await added('gfs_audit', async () => {
        events = await added('administrative_events', async () => {
          answer = await send(as, on)
        })
      })
      expect(answer?.status, answer?.text).toBeLessThan(300)
      expect(await stored()).not.toEqual(before)

      const written = audited.filter(row => row.op === op)
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({
        outcome: outside ? 'allow' : 'allowed',
        actor_on_behalf_of: `canonical_admin:${link.controlAdminId}`,
        desktop_user_id: link.desktopUserId,
        authority_source: 'linked-admin',
      })
      for (const event of events) {
        expect(event).toMatchObject({
          operator_sub: link.controlAdminId,
          operator_identity_namespace: 'canonical_admin',
        })
      }
      expect(events).toHaveLength(/grant|share/.test(op) ? 1 : 0)
    })

    it.each(WRITES)('makes no $name after a demotion behind the guard', async write => {
      const as = await onDesktop((await memberLink(await administrator())).desktopUserId)
      const on = await files()
      await write.prepare?.(on)
      const before = await stored()
      const calls = vi.spyOn(globalThis, 'fetch')
      const changed = afterTheGuard(GUARD, () => owner.query(DEMOTE))
      try {
        // The session of the Desktop user is still good, so this is no 401.
        expect(await write.send(as, on)).toMatchObject({
          status: 503,
          body: { error: 'gfs_authority_unavailable' },
        })
        expect(changed()).toBe(true)
        expect(calls).not.toHaveBeenCalled()
        expect(await stored()).toEqual(before)

        // The same request with a link that is current.
        beforeStatement = () => undefined
        const current = await memberLink(await administrator())
        const { status } = await write.send(await onDesktop(current.desktopUserId), on)
        expect(status).toBeLessThan(300)
        expect(calls).toHaveBeenCalledTimes(write.outside ? 1 : 0)
      } finally {
        calls.mockRestore()
      }
    })

    it.each([
      ['a demotion', DEMOTE],
      ['the end of the link', REVOKE],
      [
        'a change of the Desktop user',
        `UPDATE users SET lifecycle_version = lifecycle_version + 1 WHERE NOT is_administrator`,
      ],
    ])('keeps %s waiting until its write is done', async (_name, change) => {
      const as = await onDesktop((await memberLink(await administrator())).desktopUserId)
      const on = await files()
      const rename = WRITES.find(({ op }) => op === 'resource.rename')!
      const inTheWay = await owner.connect()
      const other = await owner.connect()
      try {
        // Held by somebody else, so that the write stops after its check.
        await inTheWay.query('BEGIN')
        await inTheWay.query(`SELECT pg_advisory_xact_lock(hashtext('gfs:structure:main')::bigint)`)
        const answer = rename.send(as, on)
        const waits = (pattern: string) =>
          owner.query(
            `SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE $1`,
            [pattern]
          )
        await vi.waitFor(async () => expect((await waits('%gfs:structure:%')).rows).toHaveLength(1))
        // Only the row of this link and its people is held.
        const done = other.query(change)
        await vi.waitFor(async () =>
          expect((await waits(`${change.slice(0, 40)}%`)).rows).toHaveLength(1)
        )
        await inTheWay.query('COMMIT')
        expect(await answer).toMatchObject({ status: 200 })
        expect((await done).rowCount).toBeGreaterThan(0)
      } finally {
        inTheWay.release(true)
        other.release(true)
      }
      expect(await rename.send(as, on)).not.toMatchObject({ status: 200 })
    })
  })

  it('tells a linked Desktop user to come back when a lock is not free in time', async () => {
    const as = await onDesktop((await memberLink(await administrator())).desktopUserId)
    const on = await files()
    const rename = WRITES.find(({ op }) => op === 'resource.rename')!
    // The check of the link is over when the write waits here. A limit that is
    // lower than the usual one stays.
    beforeStatement = (text, send) =>
      text.includes('set_config(name') ? send('SET LOCAL lock_timeout = 200') : undefined
    const inTheWay = await owner.connect()
    try {
      await inTheWay.query('BEGIN')
      await inTheWay.query(`SELECT pg_advisory_xact_lock(hashtext('gfs:structure:main')::bigint)`)
      expect(await rename.send(as, on)).toMatchObject({
        status: 503,
        body: { error: 'identity_busy' },
      })
      await inTheWay.query('COMMIT')
      expect(await rename.send(as, on)).toMatchObject({ status: 200 })
    } finally {
      inTheWay.release(true)
    }
  })

  it('finds no link of a Desktop user who is retired', async () => {
    const { desktopUserId, controlAdminId } = await memberLink(await administrator())
    const find = () => gfsDesktopOperatorLinkService.resolveActiveMemberLink(desktopUserId)
    expect(await find()).toMatchObject({ canonicalAdminUserId: controlAdminId })
    await force(retire('NOT is_administrator'))
    await expect(find()).rejects.toMatchObject({ code: 'desktop_user_retired' })
  })

  describe('Desktop, whose link names somebody else', () => {
    const kindOf = async (userId: string) => (await resolveExternalGfsAuthority(userId)).kind

    /** A link of an old account that was given to the member it became. */
    async function adoptedLink() {
      const parent = await administrator()
      const old = await oldAccount()
      const desktopUserId = await member()
      const lineageId = await storedLink(desktopUserId, {
        ...parents.oldAccount(old),
        canonical_admin_user_id: parent.userId,
      })
      return { parent, old, desktopUserId, lineageId }
    }

    it('counts an adopted link for its member only', async () => {
      const { parent, old, desktopUserId } = await adoptedLink()
      expect(await resolveExternalGfsAuthority(desktopUserId)).toMatchObject({
        regime: 'canonical_admin',
        controlAdminId: parent.userId,
      })
      const as = await onDesktop(desktopUserId)
      const listed = () => as.on('get', '/resources?drive=main')
      expect((await listed()).body.data).toMatchObject({ view: 'operator' })

      // The old account is as good as ever, and does not help.
      await owner.query(DEMOTE)
      const { rows } = await owner.query('SELECT status FROM control_admin_users WHERE id = $1', [
        old,
      ])
      expect(rows).toEqual([{ status: 'active' }])
      expect(await listed()).toMatchObject({ status: 403 })
    })

    it('counts an old account only while those administer', async () => {
      const link = await oldAccountLink(await oldAccount())
      const as = await onDesktop(link.desktopUserId)
      const on = await files()
      const [grant, create] = [WRITES[0]!, WRITES.find(({ op }) => op === 'write')!]

      // An ordinary member, who may not grant and not write here.
      expect(await kindOf(link.desktopUserId)).toBe('user-session')
      const before = await stored()
      expect(await grant.send(as, on)).toMatchObject({ status: 403 })
      expect(await create.send(as, on)).toMatchObject({ status: 403 })
      const after = await stored()
      expect({ ...after, audited: 0, events: 0 }).toEqual({ ...before, audited: 0, events: 0 })

      await legacyMode()
      expect(await resolveExternalGfsAuthority(link.desktopUserId)).toEqual(link)
      const audited = await added('gfs_audit', async () => {
        expect(await grant.send(as, on)).toMatchObject({ status: 200 })
      })
      expect(audited).toMatchObject([{ actor_on_behalf_of: link.controlAdminId }])
      expect((await create.send(as, on)).status).toBe(201)
    })

    it.each(WRITES)('makes no $name for an old account after the switch', async write => {
      await legacyMode()
      const link = await oldAccountLink(await oldAccount())
      const as = await onDesktop(link.desktopUserId)
      const on = await files()
      await write.prepare?.(on)
      const before = await stored()
      const calls = vi.spyOn(globalThis, 'fetch')
      // The new release is there when the link has just been looked up.
      beforeStatement = text => {
        if (/gfs_desktop_operator_links/.test(text)) config.identityFloorDir = floors
      }
      try {
        expect(await write.send(as, on)).toMatchObject({
          status: 503,
          body: { error: 'legacy_accounts_closed' },
        })
        expect(calls).not.toHaveBeenCalled()
        expect(await stored()).toEqual(before)
        beforeStatement = () => undefined
        await legacyMode()
        expect((await write.send(as, on)).status).toBeLessThan(300)
      } finally {
        calls.mockRestore()
      }
    })

    it('counts a member account only once those administer', async () => {
      const link = await memberLink(await administrator())
      expect(await resolveExternalGfsAuthority(link.desktopUserId)).toEqual(link)
      await legacyMode()
      expect(await kindOf(link.desktopUserId)).toBe('user-session')
      // A record that nobody can verify.
      config.identityFloorDir = floors
      expect(await kindOf(link.desktopUserId)).toBe('user-session')
    })

    it('refuses a link to a member account that is retired', async () => {
      const link = await memberLink(await administrator())
      await force(retire('is_administrator'))
      await expect(kindOf(link.desktopUserId)).rejects.toMatchObject({
        status: 403,
        code: 'gfs_operator_link_invalid',
      })
    })
  })

  describe('Desktop, without a link', () => {
    it('lets a member write what they were given, and nothing else', async () => {
      const on = await files()
      const userId = await member()
      const as = await onDesktop(userId)
      const [grant, create] = [WRITES[0]!, WRITES.find(({ op }) => op === 'write')!]
      expect(await grant.send(as, on)).toMatchObject({ status: 403 })
      expect(await create.send(as, on)).toMatchObject({ status: 403 })
      await owner.query(
        `INSERT INTO gfs_grants
           (drive, resource_id, subject_type, subject_id, permissions, inherit, granted_by)
         VALUES ('main', $1, 'user', $2, ARRAY['read', 'write', 'manage_acl'], true, 'operator:')`,
        [on.directory, userId]
      )
      const audited = await added('gfs_audit', async () => {
        expect(await grant.send(as, on)).toMatchObject({ status: 200 })
      })
      expect(audited).toMatchObject([{ actor_on_behalf_of: null, desktop_user_id: userId }])
      expect((await create.send(as, on)).status).toBe(201)
    })
  })

  describe('a transfer that still runs', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    const COMPARES = /admin_authority_generation/

    /**
     * Sends the request, demotes when the file has begun, and lets the checks come.
     * A check that is still without its answer when the next one is due would close
     * the transfer as well, so the first one has to be over before that.
     */
    async function demotedDuring(send: () => PromiseLike<unknown>, begun: Promise<void>) {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      const outcome = Promise.resolve(send()).then(
        answer => answer,
        (error: unknown) => error
      )
      await begun
      answered = []
      await vi.advanceTimersByTimeAsync(30_000)
      await vi.waitFor(() => expect(answered.filter(text => COMPARES.test(text))).toHaveLength(1))
      // Nobody is demoted yet, so it lets the transfer go on.
      expect(await Promise.race([outcome, 'still running'])).toBe('still running')
      await owner.query(DEMOTE)
      await vi.advanceTimersByTimeAsync(30_000)
      return outcome
    }

    it.each(['Control UI', 'Desktop'])('ends a download to %s', async where => {
      const parent = await administrator()
      const as =
        where === 'Desktop'
          ? await onDesktop((await memberLink(parent)).desktopUserId)
          : inControlUi(parent.token)
      const path =
        where === 'Desktop' ? `/proxy/${randomUUID()}` : `/resources/${randomUUID()}/content`
      let begin = () => {}
      const begun = new Promise<void>(resolve => (begin = resolve))
      let released = false
      const stop = await slowGfsc((_req, res) => {
        res.once('close', () => (released = true))
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.write('the first part', () => begin())
      })
      try {
        const outcome = await demotedDuring(() => as.inFiles('get', path), begun)
        // The connection breaks, so that a part is not taken for the whole file.
        expect(outcome).toBeInstanceOf(Error)
        await vi.waitFor(() => expect(released).toBe(true))
      } finally {
        await stop()
      }
    })

    it('ends a download of an old account with the switch', async () => {
      await legacyMode()
      const as = await onDesktop((await oldAccountLink(await oldAccount())).desktopUserId)
      let begin = () => {}
      const begun = new Promise<void>(resolve => (begin = resolve))
      const stop = await slowGfsc((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.write('the first part', () => begin())
      })
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      try {
        const outcome = as.inFiles('get', `/proxy/${randomUUID()}`).catch((error: unknown) => error)
        await begun
        config.identityFloorDir = floors
        await vi.advanceTimersByTimeAsync(30_000)
        expect(await outcome).toBeInstanceOf(Error)
      } finally {
        await stop()
      }
    })

    it.each<[string, (as: Caller, on: Files) => Promise<Answer>]>([
      ['a download', (as, { file }) => as.inFiles('get', `/proxy/${file}`)],
      ['a new file', WRITES.find(({ name }) => name === 'new file')!.send],
    ])('ends %s on Desktop that gfsc has not answered yet', async (_name, send) => {
      const as = await onDesktop((await memberLink(await administrator())).desktopUserId)
      const on = await files()
      let begin = () => {}
      const begun = new Promise<void>(resolve => (begin = resolve))
      const stop = await slowGfsc(() => begin())
      try {
        expect(await demotedDuring(() => send(as, on), begun)).toMatchObject({
          status: 503,
          body: { error: 'gfs_authority_unavailable' },
        })
      } finally {
        await stop()
      }
    })

    it('ends one of a linked Desktop user in which nothing moves', async () => {
      const path = `/proxy/${randomUUID()}`
      const linked = await onDesktop((await memberLink(await administrator())).desktopUserId)
      const ordinary = await onDesktop(await member())
      const usualLimit = config.transferIdleTimeoutMs
      config.transferIdleTimeoutMs = 100
      const stop = await slowGfsc((_req, res) => {
        setTimeout(() => res.end('the text'), 1_000)
      })
      try {
        expect(await linked.on('get', path)).toMatchObject({
          status: 504,
          body: { error: 'transfer_idle' },
        })
        // There is no such limit for a member who reads as themselves.
        expect(await ordinary.on('get', path)).toMatchObject({ status: 200, text: 'the text' })
      } finally {
        config.transferIdleTimeoutMs = usualLimit
        await stop()
      }
    })

    it('ends an upload that gfsc has not answered yet', async () => {
      const { token } = await administrator()
      let begin = () => {}
      const begun = new Promise<void>(resolve => (begin = resolve))
      const stop = await slowGfsc(req => void req.once('data', () => begin()))
      try {
        const outcome = await demotedDuring(
          () =>
            request(app)
              .put(`/api/v1/gfs/proxy/v1/uploads/${randomUUID()}/parts/1`)
              .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${token}`)
              .set('content-type', 'application/octet-stream')
              .send(Buffer.from('the first part')),
          begun
        )
        expect(outcome).toMatchObject({ status: 401, body: { error: 'admin_proof_stale' } })
      } finally {
        await stop()
      }
    })
  })

  describe('a transfer whose client leaves', () => {
    const usualLimit = config.transferIdleTimeoutMs
    afterEach(() => {
      config.transferIdleTimeoutMs = usualLimit
    })

    const EVERYONE: [string, () => Promise<Caller>][] = [
      ['an administrator', async () => inControlUi((await administrator()).token)],
      [
        'an old account',
        async () => {
          await legacyMode()
          return inControlUi(signAdminToken(await oldAccount(), 'admin', 4))
        },
      ],
      [
        'a linked Desktop user',
        async () => onDesktop((await memberLink(await administrator())).desktopUserId),
      ],
      [
        'a Desktop user linked to an old account',
        async () => {
          await legacyMode()
          return onDesktop((await oldAccountLink(await oldAccount())).desktopUserId)
        },
      ],
      ['an ordinary member', async () => onDesktop(await member())],
    ]

    const text = 'the first part'
    const part = (length: number) => ({
      'content-type': 'application/offset+octet-stream',
      'content-length': String(length),
      'upload-part-number': '0',
      'upload-offset': '0',
      'upload-chunk-length': String(length),
      'upload-checksum': 'fixture',
    })
    const UPLOADED = `/uploads/${randomUUID()}/parts/0?drive=main`

    /** Lets somebody leave when gfsc has got `sent`, and tells what became of the call. */
    async function leaving(
      as: Caller,
      [method, path, headers]: [Method, string, Headers],
      sent: { text: string; whole: boolean }
    ) {
      const call = { got: '', whole: false, closed: false, answered: false, answer: () => {} }
      let begin = () => {}
      const begun = new Promise<void>(resolve => (begin = resolve))
      const stop = await slowGfsc((req, res) => {
        req.on('data', chunk => (call.got += String(chunk)))
        req.on('end', () => (call.whole = true))
        req.on('error', () => {})
        res.once('close', () =>
          Object.assign(call, { closed: true, answered: res.writableFinished })
        )
        call.answer = () => res.end('{"ok":true}')
        begin()
      })
      const arrived = begun.then(() =>
        vi.waitFor(() => expect(call).toMatchObject({ got: sent.text, whole: sent.whole }))
      )
      await as.leave(method, path, { ...sent, headers }, arrived)
      return { call, stop }
    }

    it.each(EVERYONE)('gives up a read for %s at once', async (_who, somebody) => {
      const as = await somebody()
      const logged = capturePinoOutput('warn')
      const { call, stop } = await leaving(as, ['get', as.contentOf(randomUUID()), {}], {
        text: '',
        whole: true,
      })
      try {
        await vi.waitFor(() => expect(call).toMatchObject({ closed: true, answered: false }))
        expect(logged.records()).toEqual([])
      } finally {
        logged.restore()
        await stop()
      }
    })

    it.each(EVERYONE)(
      'gives up an upload for %s that has not arrived completely',
      async (_who, somebody) => {
        const as = await somebody()
        const logged = capturePinoOutput('warn')
        const { call, stop } = await leaving(as, ['put', UPLOADED, part(text.length + 1)], {
          text,
          whole: false,
        })
        try {
          await vi.waitFor(() => expect(call).toMatchObject({ closed: true, answered: false }))
          expect(logged.records()).toEqual([])
        } finally {
          logged.restore()
          await stop()
        }
      }
    )

    it.each(EVERYONE)('goes on with a write for %s that gfsc has', async (_who, somebody) => {
      const as = await somebody()
      config.transferIdleTimeoutMs = 400
      const json = JSON.stringify({ name: 'new.txt', kind: 'file' })
      const writes: [[Method, string, Headers], string][] = [
        [['put', UPLOADED, part(text.length)], text],
        [
          [
            'post',
            `/resources/${randomUUID()}/children`,
            { 'content-type': 'application/json', 'content-length': String(json.length) },
          ],
          json,
        ],
      ]
      for (const [target, sent] of writes) {
        const logged = capturePinoOutput('warn')
        const { call, stop } = await leaving(as, target, { text: sent, whole: true })
        try {
          await sleep(100)
          expect(call.closed).toBe(false)
          call.answer()
          await vi.waitFor(() => expect(call).toMatchObject({ closed: true, answered: true }))
          // The limit of a call that is over closes nothing any more.
          await sleep(500)
          expect(logged.records()).toEqual([])
        } finally {
          logged.restore()
          await stop()
        }
      }
    })
  })
})

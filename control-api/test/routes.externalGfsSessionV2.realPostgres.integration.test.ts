/**
 * What a V2 session does with GFS, against a real Postgres and the real writer of gfs-controller in
 * its own process: in every operation, exactly what the V1 sessions of the same user do, whatever
 * team they name. Folders, files, uploads, grants and shares are created through the routes by an
 * owner; sessions and delegations come from the production issuers. The grant of the owner on the
 * top folder is the only row written by hand.
 *
 *   CONTROL_API_REAL_PG_ADMIN_URL=postgres://<user>:<pass>@<host>:5432 npm test -- \
 *     test/routes.externalGfsSessionV2.realPostgres.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import jwt from 'jsonwebtoken'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb, withTransaction } from '../src/db.js'
import { makeHostSubjectId } from '../src/gfs/hostSubject.js'
import { DbSeedResourceStore, seedRootDirectories } from '../src/gfs/seedResources.js'
import type { K8sGateway } from '../src/k8s.js'
import { createExternalGfsRouter } from '../src/routes/external/gfs.js'
import { addMemberToTeam, softDeleteMember } from '../src/services/directory/membership.js'
import { gfsDesktopOperatorLinkService } from '../src/services/gfsDesktopOperatorLinkService.js'
import { WORKFLOW_ACTION_DELEGATION_HEADER } from '../src/services/workflows/workflowAuthorityBindingService.js'
import { issueActionDelegation } from './fixtures/actionDelegation.js'
import { seedActiveMember, seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  type TeamUnionUser,
  UNION_HOSTS,
  issueV1Session,
  issueV2Session,
  seedTeamUnionUser,
} from './fixtures/teamUnionUser.js'
import { startGfscWriter } from './helpers/gfscWriterProcess.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'

const testDb = vi.hoisted(() => ({ pool: undefined as import('pg').Pool | undefined }))
const actions = vi.hoisted(() => ({ issuing: { on: false }, authorizations: 0, signed: 0 }))

vi.mock('../src/db.js', async () => {
  const actual = await vi.importActual<typeof import('../src/db.js')>('../src/db.js')
  const current = () => {
    if (!testDb.pool) throw new Error('test pool not initialised')
    return testDb.pool
  }
  const pool = {
    query: (text: string, values?: unknown[]) => current().query(text, values),
    connect: () => current().connect(),
  }
  return {
    ...actual,
    pool,
    corePool: pool,
    rateLimitPool: pool,
    withTransaction: (work: Parameters<typeof actual.withTransaction>[0]) =>
      actual.withTransaction(work, current()),
  }
})

// No deployment can issue a delegation: the policy is on only while this suite asks for one.
vi.mock('../src/services/access/userAccessRuntimePolicy.js', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../src/services/access/userAccessRuntimePolicy.js')>()
  return {
    ...actual,
    resolveEffectiveUserAccessPolicy: async (
      ...args: Parameters<typeof actual.resolveEffectiveUserAccessPolicy>
    ) => ({
      ...(await actual.resolveEffectiveUserAccessPolicy(...args)),
      ...(actions.issuing.on ? { actionContextV2: true, rpcDelegationV2: true } : {}),
    }),
  }
})

vi.mock('../src/services/access/actionAuthorizer.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/access/actionAuthorizer.js')>()
  return {
    ...actual,
    authorizeActionV2: (...args: Parameters<typeof actual.authorizeActionV2>) => {
      actions.authorizations += 1
      return actual.authorizeActionV2(...args)
    },
  }
})

vi.mock('../src/auth/gfsToken.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/auth/gfsToken.js')>()
  return {
    ...actual,
    signGfsToken: (...args: Parameters<typeof actual.signGfsToken>) => {
      actions.signed += 1
      return actual.signGfsToken(...args)
    },
  }
})

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

function databaseUrl(baseUrl: string, database: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${database}`
  return url.toString()
}

/** Of a V2 session that presents no delegation, a route that still asks for one. */
const GATE_CODES = ['action_delegation_required', 'invalid_action_delegation']
const ALL_PERMISSIONS = ['read', 'write', 'delete', 'manage_acl', 'share']
const CONTENT = 'content'
const LIMITS = {
  externalGfsIngressRlPerMin: 100_000,
  externalGfsIpRlPerMin: 100_000,
  externalGfsTokenUserRlPerMin: 100_000,
  externalGfsResourceReadRlPerMin: 100_000,
  externalGfsProxyReadRlPerMin: 100_000,
  externalGfsGrantsReadRlPerMin: 100_000,
  externalGfsSharesReadRlPerMin: 100_000,
  externalGfsOperationRlPerMin: 100_000,
  gfsUploadRequestPerMinute: 100_000,
  gfsUploadIpRequestPerMinute: 100_000,
}

const GIVEN_SQL = `
  SELECT 'grant' AS kind, resource_id, subject_type, subject_id, permissions, inherit,
         granted_by AS author, created_at
    FROM gfs_grants
   UNION ALL
  SELECT 'share', resource_id, subject_type, subject_id, permissions, include_descendants,
         created_by, created_at
    FROM gfs_shares`

/** Who a folder is granted to, and with what. */
const WAYS = ['direct', 'team A', 'team B', 'team A to read', 'the team they left', 'no'] as const
type Way = (typeof WAYS)[number]
const DENIED: readonly Way[] = ['the team they left', 'no']

/** The three sessions of V1 that a V2 session is compared with, and it, last. */
const SESSIONS: Array<(user: TeamUnionUser) => Promise<string>> = [
  user => issueV1Session(user, user.teamA, 'member'),
  user => issueV1Session(user, user.teamB, 'admin'),
  user => issueV1Session(user, null),
  issueV2Session,
]

type Method = 'get' | 'head' | 'post' | 'put' | 'patch' | 'delete'
type Answer = { status: number; body: any; text: string; headers: Record<string, string> }
interface Folder {
  id: string
  /** A file, an upload in progress, a grant and a share of the owner, for the user to try. */
  file: string
  upload: string
  grant: string
  share: string
}

describeRealPostgres('GFS of a V2 session (real Postgres and gfs-controller)', () => {
  const database = `control_api_gfs_v2_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  const configured = { ...config }
  let adminPool: Pool
  let dbPool: Pool
  let gfsc: Awaited<ReturnType<typeof startGfscWriter>>
  let operator: string
  let gateway: K8sGateway
  let app: Express
  let top: string
  let owner: string

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    const connectionString = databaseUrl(adminUrl, database)
    dbPool = new Pool({ connectionString })
    testDb.pool = dbPool
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin(db())
    gfsc = await startGfscWriter({
      connectionString,
      publicKey: String(
        createPublicKey(config.rpcJwtPrivateKey).export({ type: 'spki', format: 'pem' })
      ),
      audience: config.gfsTokenAudience,
    })
    Object.assign(config, LIMITS, {
      gfscBaseUrl: gfsc.baseUrl,
      gfscWriteBaseUrl: gfsc.baseUrl,
      desktopGfsOperatorLinkingEnabled: true,
    })
    await kube.start()
    gateway = gatewayTo(kube)
    app = createApp(gateway)

    const { byPath } = await withTransaction(client =>
      seedRootDirectories(new DbSeedResourceStore(client), 'main', ['/top'])
    )
    top = byPath['/top']!
    const ownerId = await seedActiveMember(db(), {})
    owner = await issueV1Session(await userOf(ownerId), null)
    await dbPool.query(
      `INSERT INTO gfs_grants (drive, resource_id, subject_type, subject_id, permissions, inherit)
       VALUES ('main', $1, 'user', $2, $3, TRUE)`,
      [top, ownerId, ALL_PERMISSIONS]
    )
  }, 180_000)

  afterAll(async () => {
    try {
      Object.assign(config, configured)
      await gfsc?.stop()
      await kube.close()
      if (dbPool) {
        // The admission of uploads keeps a client for the life of the process: only the loss of
        // its connection returns it to the pool.
        dbPool.on('error', () => undefined)
        await adminPool.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
          [database]
        )
        await endPoolAndWaitForClients(dbPool)
      }
      testDb.pool = undefined
      if (adminPool) {
        await adminPool.query(`DROP DATABASE IF EXISTS "${database}"`)
      }
    } finally {
      await adminPool?.end()
    }
  }, 60_000)

  const db = (): DbClient => ({ query: (text, values) => dbPool.query(text, values) })

  async function userOf(userId: string) {
    const { rows } = await dbPool.query('SELECT email FROM users WHERE id = $1', [userId])
    return { userId, email: (rows[0] as { email: string }).email }
  }

  // ── requests ─────────────────────────────────────────────────────────────

  async function gfs(
    session: string,
    method: Method,
    path: string,
    body?: object,
    headers: Record<string, string | string[]> = {}
  ): Promise<Answer> {
    const pending = request(app)
      [method](`/api/v1/external/gfs${path}`)
      .set({
        authorization: `Bearer ${config.internalServiceTokens['external-rest-api']}`,
        'x-service-token': 'external-rest-api',
        'x-user-session-token': session,
      })
    for (const [name, value] of Object.entries(headers)) pending.set(name, value as string)
    const response = await pending.send(body)
    const text = Buffer.isBuffer(response.body) ? response.body.toString() : (response.text ?? '')
    if (!(WORKFLOW_ACTION_DELEGATION_HEADER in headers)) {
      expect(GATE_CODES, `${method} ${path}`).not.toContain(response.body?.error)
    }
    return { status: response.status, body: response.body, text, headers: response.headers }
  }

  async function done(answer: Promise<Answer>): Promise<any> {
    const { status, body, text } = await answer
    if (status >= 300) throw new Error(`the scene could not be prepared: ${status} ${text}`)
    return body.data ?? body
  }

  const createFolder = async (session: string, parent: string, name: string): Promise<string> =>
    (await done(gfs(session, 'post', `/resources/${parent}/children`, { name, kind: 'directory' })))
      .resourceId
  const createFile = async (session: string, parent: string, name: string): Promise<string> =>
    (await done(gfs(session, 'post', `/resources/${parent}/children`, { name, content: CONTENT })))
      .resourceId
  const grant = (resourceId: string, subject: object, permissions: string[]) =>
    done(
      gfs(owner, 'put', '/grants', {
        drive: 'main',
        resourceId,
        subject,
        permissions,
        inherit: true,
      })
    )
  const upload = (target: object, size: number) => ({
    drive: 'main',
    ...target,
    sizeBytes: size,
    idempotencyKey: randomUUID(),
  })
  const creating = (folder: string, name: string, size: number) =>
    upload({ operation: 'create', parentRid: folder.replace(/-/g, ''), name }, size)
  const newUpload = (session: string, body: object) =>
    gfs(session, 'post', '/uploads?drive=main', body)
  const putPart = (session: string, id: string, number: number, offset: number, bytes: Buffer) =>
    gfs(session, 'put', `/uploads/${id}/parts/${number}?drive=main`, bytes, {
      'content-type': 'application/offset+octet-stream',
      'upload-part-number': String(number),
      'upload-offset': String(offset),
      'upload-chunk-length': String(bytes.length),
      'upload-checksum': `sha256 ${createHash('sha256').update(bytes).digest('base64')}`,
    })
  const uploadStep = (session: string, id: string, action: 'pause' | 'resume' | 'complete') =>
    gfs(session, 'post', `/uploads/${id}/${action}?drive=main`, {})
  const statusOf = (session: string, id: string, query = '') =>
    gfs(session, 'get', `/uploads/${id}/status?drive=main${query}`)
  const download = (session: string, id: string) => gfs(session, 'get', `/proxy/${id}?drive=main`)
  const uri = (id: string) => encodeURIComponent(`gfs://main/${id}`)

  // ── state ────────────────────────────────────────────────────────────────

  /** A folder of the owner, granted to the user in one way. */
  async function folderFor(user: TeamUnionUser, way: Way, lane: string): Promise<Folder> {
    const id = await createFolder(owner, lane, way)
    const file = await createFile(owner, id, 'seed.txt')
    const { uploadId } = await done(newUpload(owner, creating(id, 'owner.txt', CONTENT.length)))
    const subjects: Record<Way, object> = {
      direct: { type: 'user', id: user.userId },
      'team A': { type: 'team', id: user.teamA },
      'team B': { type: 'team', id: user.teamB },
      'team A to read': { type: 'team', id: user.teamA },
      'the team they left': { type: 'team', id: user.teamC },
      no: { type: 'user', id: await seedActiveMember(db(), {}) },
    }
    await grant(id, subjects[way], way === 'team A to read' ? ['read'] : ALL_PERMISSIONS)
    const third = { type: 'user', id: await seedActiveMember(db(), {}) }
    await grant(file, third, ['read'])
    await done(
      gfs(owner, 'post', '/shares', {
        drive: 'main',
        resourceId: file,
        subject: third,
        permissions: ['read'],
      })
    )
    const only = async (table: 'gfs_grants' | 'gfs_shares') => {
      const { rows } = await dbPool.query(
        `SELECT id::text AS id FROM ${table} WHERE resource_id = $1`,
        [file]
      )
      expect(rows).toHaveLength(1)
      return String((rows[0] as { id: string }).id)
    }
    return {
      id,
      file,
      upload: uploadId,
      grant: await only('gfs_grants'),
      share: await only('gfs_shares'),
    }
  }

  /** What differs between two runs of the same steps: ids, dates and the folder of each session. */
  const comparable = (text: string) =>
    text
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
      .replace(/[0-9a-f]{32}(?![0-9a-f])/g, '<rid>')
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<date>')
      .replace(/lane-[0-9a-f]{8}/g, '<lane>')

  /** Runs `steps` once per session of a user, each in a folder of its own, and compares. */
  async function inEverySession<T>(
    user: TeamUnionUser,
    steps: (session: string, lane: string) => Promise<T>
  ): Promise<T> {
    const seen: T[] = []
    for (const issue of SESSIONS) {
      const lane = await createFolder(owner, top, `lane-${randomUUID().slice(0, 8)}`)
      seen.push(await steps(await issue(user), lane))
    }
    const [first, ...others] = seen
    for (const other of others) expect(other).toEqual(first)
    return first!
  }

  /** The state of an upload travels in headers, all there is in the answer to a HEAD. */
  const seen = ({ status, text, headers }: Answer) => ({
    status,
    text: comparable(text),
    upload: Object.fromEntries(
      Object.entries(headers)
        .filter(([name]) => name.startsWith('upload-'))
        .map(([name, value]) => [name, comparable(value)])
    ),
  })

  // ── every operation ──────────────────────────────────────────────────────

  /**
   * What each operation answers in a folder that the user may do everything in, in one they may
   * read, and in one they do not reach.
   */
  const OPERATIONS: Record<string, [all: number, toRead: number, denied: number]> = {
    'GET /capabilities': [200, 200, 200],
    'GET /resources': [200, 200, 200],
    'GET /resolve': [200, 200, 403],
    'GET /resources/:id/children': [200, 200, 403],
    'GET /resources/:id/affordances': [200, 200, 200],
    'GET /proxy/:rid': [200, 200, 403],
    'POST /resources/:id/children': [201, 403, 403],
    'PUT /resources/:id/content': [200, 403, 403],
    'PATCH /resources/:id': [200, 403, 403],
    'GET /grants': [200, 403, 403],
    'PUT /grants': [200, 403, 403],
    'DELETE /grants/:id': [200, 403, 403],
    'GET /shares': [200, 403, 403],
    'POST /shares': [200, 403, 403],
    'DELETE /shares/:id': [200, 403, 403],
    'POST /uploads': [201, 403, 403],
    'HEAD /uploads/:id': [204, 404, 404],
    'GET /uploads/:id/status': [200, 404, 404],
    'POST /uploads/:id/pause': [200, 404, 404],
    'POST /uploads/:id/resume': [200, 404, 404],
    'PUT /uploads/:id/parts/:part': [204, 404, 404],
    'POST /uploads/:id/complete': [201, 404, 404],
    'DELETE /uploads/:id': [204, 404, 404],
    'DELETE /resources/:id': [200, 403, 403],
  }

  it('the operations tried are the ones the router has, besides the token', () => {
    const stack = (createExternalGfsRouter() as unknown as { stack: any[] }).stack
    const routes = stack
      .filter(layer => layer.route)
      .flatMap(({ route }) =>
        Object.keys(route.methods).map(
          method => `${method.toUpperCase()} ${route.path.replace('/external/gfs', '')}`
        )
      )
    expect(routes.sort()).toEqual([...Object.keys(OPERATIONS), 'POST /token'].sort())
  })

  /** Every operation once, on a folder and what the owner left in it. */
  async function walk(session: string, folder: Folder, grantee: string) {
    const answers: Record<string, ReturnType<typeof seen>> = {}
    const step = async (operation: string, answer: Promise<Answer>) => {
      const got = await answer
      answers[operation] = seen(got)
      return got
    }
    const to = (method: Method, path: string, body?: object) => gfs(session, method, path, body)
    const { id, file } = folder
    const subject = { type: 'user', id: grantee }

    await step('GET /capabilities', to('get', '/capabilities'))
    const list = await to('get', '/resources?drive=main&limit=200')
    const listed = list.body.data.items.filter((item: any) => item.resourceId === id)
    answers['GET /resources'] = {
      status: list.status,
      text: JSON.stringify(listed.map((item: any) => [item.name, [...item.permissions].sort()])),
      upload: {},
    }
    await step('GET /resolve', to('get', `/resolve?uri=${uri(id)}`))
    await step('GET /resources/:id/children', to('get', `/resources/${id}/children?drive=main`))
    await step('GET /resources/:id/affordances', to('get', `/resources/${id}/affordances`))
    await step('GET /proxy/:rid', download(session, file))
    const made = await step(
      'POST /resources/:id/children',
      to('post', `/resources/${id}/children`, { name: 'new.txt', content: CONTENT })
    )
    const mine: string = made.body.data?.resourceId ?? file
    await step(
      'PUT /resources/:id/content',
      to('put', `/resources/${mine}/content`, {
        content: 'changed',
        ifMatch: made.body.data?.version,
      })
    )
    await step(
      'PATCH /resources/:id',
      to('patch', `/resources/${mine}`, { newName: 'renamed.txt' })
    )
    await step('GET /grants', to('get', `/grants?drive=main&resourceId=${file}`))
    await step(
      'PUT /grants',
      to('put', '/grants', { drive: 'main', resourceId: id, subject, permissions: ['read'] })
    )
    await step('DELETE /grants/:id', to('delete', `/grants/${folder.grant}`))
    await step('GET /shares', to('get', `/shares?drive=main&resourceId=${file}`))
    await step(
      'POST /shares',
      to('post', '/shares', { drive: 'main', resourceId: id, subject, permissions: ['read'] })
    )
    await step('DELETE /shares/:id', to('delete', `/shares/${folder.share}`))

    const bytes = Buffer.from(CONTENT)
    const created = await step(
      'POST /uploads',
      newUpload(session, creating(id, 'uploaded.txt', bytes.length))
    )
    // Without an upload of their own, the user tries the one of the owner.
    const uploading: string = created.body.data?.uploadId ?? folder.upload
    await step('HEAD /uploads/:id', to('head', `/uploads/${uploading}?drive=main`))
    await step('GET /uploads/:id/status', statusOf(session, uploading))
    await step('POST /uploads/:id/pause', uploadStep(session, uploading, 'pause'))
    await step('POST /uploads/:id/resume', uploadStep(session, uploading, 'resume'))
    await step('PUT /uploads/:id/parts/:part', putPart(session, uploading, 0, 0, bytes))
    const completed = await step(
      'POST /uploads/:id/complete',
      uploadStep(session, uploading, 'complete')
    )
    const second = await newUpload(session, creating(id, 'cancelled.txt', bytes.length))
    await step(
      'DELETE /uploads/:id',
      to('delete', `/uploads/${second.body.data?.uploadId ?? folder.upload}?drive=main`)
    )
    await step('DELETE /resources/:id', to('delete', `/resources/${mine}`))

    const result = completed.body.data?.resultResourceId
    return {
      answers,
      uploaded: result ? (await download(session, result)).text : null,
      left: comparable(await contentsOf(id)),
    }
  }

  /** What is left of a folder: its files, grants and shares. */
  async function contentsOf(folder: string): Promise<string> {
    const { rows } = await dbPool.query(
      `SELECT r.name, r.version, r.deleted_at IS NOT NULL AS deleted, given.*
         FROM gfs_resources r
         LEFT JOIN LATERAL (${GIVEN_SQL}) given ON given.resource_id = r.resource_id
        WHERE r.resource_id = $1 OR r.parent_resource_id = $1
        ORDER BY r.name, r.version, given.kind, given.created_at`,
      [folder]
    )
    return JSON.stringify(rows)
  }

  /** What `subjectId` was given on a resource. */
  async function givenTo(subjectId: string, resourceId: string) {
    const { rows } = await dbPool.query(
      `SELECT kind, subject_type, permissions, inherit, author
         FROM (${GIVEN_SQL}) given
        WHERE resource_id = $1 AND subject_id = $2
        ORDER BY kind`,
      [resourceId, subjectId]
    )
    return rows as unknown[]
  }

  it.each(WAYS)(
    'every operation answers a V2 session as a V1 one, in a folder granted to %s',
    async way => {
      const user = await seedTeamUnionUser(db(), operator)
      const grantee = await seedActiveMember(db(), {})
      const tokens = tokensSentToGfsc()
      let sent: ReturnType<typeof tokens.read>
      const { answers, uploaded, left, given } = await inEverySession(
        user,
        async (session, lane) => {
          const folder = await folderFor(user, way, lane)
          const untouched = comparable(await contentsOf(folder.id))
          tokens.clear()
          const walked = await walk(session, folder, grantee)
          sent = tokens.read()
          return {
            ...walked,
            left: walked.left === untouched ? 'nothing changed' : walked.left,
            given: await givenTo(grantee, folder.id),
          }
        }
      ).finally(tokens.restore)

      const column = DENIED.includes(way) ? 2 : way === 'team A to read' ? 1 : 0
      expect(
        Object.fromEntries(Object.entries(answers).map(([name, { status }]) => [name, status]))
      ).toEqual(
        Object.fromEntries(Object.entries(OPERATIONS).map(([name, all]) => [name, all[column]]))
      )
      const permissions = [ALL_PERMISSIONS, ['read'], []][column]!
      expect(answers['GET /resources']!.text).toBe(
        JSON.stringify(column === 2 ? [] : [[way, [...permissions].sort()]])
      )
      const { held } = JSON.parse(answers['GET /resources/:id/affordances']!.text)
      expect([...held].sort()).toEqual([...permissions].sort())
      expect(uploaded).toBe(column === 0 ? CONTENT : null)
      expect(left === 'nothing changed').toBe(column !== 0)
      const reading = {
        subject_type: 'user',
        permissions: ['read'],
        inherit: false,
        author: `user:${user.userId}`,
      }
      expect(given).toEqual(
        column === 0
          ? [
              { kind: 'grant', ...reading },
              { kind: 'share', ...reading },
            ]
          : []
      )
      if (column === 0) {
        expect(answers['HEAD /uploads/:id']!.upload).toMatchObject({
          'upload-state': 'initiated',
          'upload-offset': '0',
          'upload-length': String(CONTENT.length),
          'upload-part-count': '1',
        })
      }

      // The last session is the V2 one.
      expect(sent!.length).toBeGreaterThan(5)
      for (const claims of sent!) {
        expect(claims).toMatchObject({ sub: user.userId, principalType: 'user' })
        expect(claims).not.toHaveProperty('actionAuthority')
      }
    },
    120_000
  )

  function tokensSentToGfsc() {
    let sent: Array<Record<string, unknown>> = []
    const send = globalThis.fetch
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (String(input).startsWith(gfsc.baseUrl)) {
        const token = new Headers(init?.headers).get('authorization')!.replace('Bearer ', '')
        sent.push(jwt.decode(token) as Record<string, unknown>)
      }
      return send(input, init)
    })
    return {
      clear: () => (sent = []),
      read: () => sent,
      restore: () => spy.mockRestore(),
    }
  }

  // ── longer operations ────────────────────────────────────────────────────

  it('moves a file to a folder the user may write, and to no other', async () => {
    const user = await seedTeamUnionUser(db(), operator)
    const answers = await inEverySession(user, async (session, lane) => {
      const [source, writable, readable] = [
        await folderFor(user, 'team A', lane),
        await folderFor(user, 'team B', lane),
        await folderFor(user, 'team A to read', lane),
      ]
      const move = (id: string, newParentId: string) =>
        gfs(session, 'patch', `/resources/${id}`, { newParentId, newName: 'moved.txt' })
      const refused = seen(await move(source.file, readable.id))
      const moved = seen(await move(source.file, writable.id))
      const children = await gfs(session, 'get', `/resources/${writable.id}/children?drive=main`)
      return {
        refused,
        moved,
        names: children.body.data.items.map((item: any) => item.name).sort(),
      }
    })
    expect(answers).toMatchObject({
      refused: { status: 403 },
      moved: { status: 200 },
      names: ['moved.txt', 'seed.txt'],
    })
  })

  it('pages the resources of the user and the children of a folder', async () => {
    const user = await seedTeamUnionUser(db(), operator)
    const pages = await inEverySession(user, async (session, lane) => {
      const folder = await folderFor(user, 'team B', lane)
      for (const name of ['a.txt', 'b.txt', 'c.txt']) await createFile(owner, folder.id, name)
      const namesOf = async (path: string) => {
        const found: string[][] = []
        let cursor: string | null = null
        do {
          const page: Answer = await gfs(
            session,
            'get',
            `${path}?drive=main&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
          )
          expect(page.status).toBe(200)
          found.push(page.body.data.items.map((item: any) => item.name))
          cursor = page.body.data.nextCursor
        } while (cursor)
        return found
      }
      const children = await namesOf(`/resources/${folder.id}/children`)
      const mine = [
        await folderFor(user, 'direct', lane),
        await folderFor(user, 'team A', lane),
        folder,
      ]
      const listed = await namesOf('/resources')
      await dbPool.query('DELETE FROM gfs_grants WHERE resource_id = ANY($1::uuid[])', [
        mine.map(({ id }) => id),
      ])
      return { children, listed }
    })
    expect(pages).toEqual({
      children: [
        ['a.txt', 'b.txt'],
        ['c.txt', 'seed.txt'],
      ],
      listed: [['direct', 'team A'], ['team B']],
    })
  })

  const PART = 1024 * 1024
  const BIG = Buffer.alloc(PART + PART / 2, 'x')
  const PARTS = [BIG.subarray(0, PART), BIG.subarray(PART)] as const

  it('uploads a file in several parts, and replaces one', async () => {
    const user = await seedTeamUnionUser(db(), operator)
    const answers = await inEverySession(user, async (session, lane) => {
      const folder = await folderFor(user, 'team B', lane)
      const inParts = async (body: object) => {
        const created = await newUpload(session, body)
        const id: string = created.body.data.uploadId
        const steps = [
          created,
          await putPart(session, id, 1, PART, PARTS[1]),
          await uploadStep(session, id, 'complete'),
          await putPart(session, id, 0, 0, PARTS[0]),
        ]
        const page = await statusOf(session, id, '&limit=1')
        const next = encodeURIComponent(page.body.data.nextCursor)
        const parts = [page, await statusOf(session, id, `&limit=1&cursor=${next}`)]
        const completed = await uploadStep(session, id, 'complete')
        const result = await download(session, completed.body.data.resultResourceId)
        return {
          statuses: [...steps, ...parts, completed].map(({ status }) => status),
          parts: parts.flatMap(({ body }) => body.data.parts.map((part: any) => part.partNumber)),
          same: result.text === BIG.toString(),
          version: completed.body.data.resultVersion,
        }
      }
      const replacing = upload(
        { operation: 'replace', resourceRid: folder.file.replace(/-/g, ''), ifMatch: 0 },
        BIG.length
      )
      const readable = await folderFor(user, 'team A to read', lane)
      const refused = await newUpload(
        session,
        upload(
          { operation: 'replace', resourceRid: readable.file.replace(/-/g, ''), ifMatch: 0 },
          BIG.length
        )
      )
      return {
        created: await inParts(creating(folder.id, 'big.bin', BIG.length)),
        replaced: await inParts(replacing),
        content: (await download(session, folder.file)).text === BIG.toString(),
        refused: seen(refused).status,
      }
    })
    const steps = [201, 204, 409, 204, 200, 200]
    const uploaded = { parts: [0, 1], same: true }
    expect(answers).toEqual({
      created: { ...uploaded, statuses: [...steps, 201], version: 0 },
      replaced: { ...uploaded, statuses: [...steps, 200], version: 1 },
      content: true,
      refused: 403,
    })
  }, 120_000)

  it.each<[string, Way, (user: TeamUnionUser, folder: Folder) => Promise<unknown>]>([
    [
      'their grant',
      'direct',
      (_user, folder) => dbPool.query('DELETE FROM gfs_grants WHERE resource_id = $1', [folder.id]),
    ],
    ['their team', 'team B', user => softDeleteMember(user.teamB, user.userId, operator)],
  ])('stops an upload of a user who loses %s halfway', async (_label, way, lose) => {
    const user = await seedTeamUnionUser(db(), operator)
    const answers = await inEverySession(user, async (session, lane) => {
      const folder = await folderFor(user, way, lane)
      const { uploadId } = await done(
        newUpload(session, creating(folder.id, 'big.bin', BIG.length))
      )
      expect((await putPart(session, uploadId, 0, 0, PARTS[0])).status).toBe(204)
      await lose(user, folder)
      const steps = {
        part: await putPart(session, uploadId, 1, PART, PARTS[1]),
        status: await statusOf(session, uploadId),
        pause: await uploadStep(session, uploadId, 'pause'),
        complete: await uploadStep(session, uploadId, 'complete'),
        cancel: await gfs(session, 'delete', `/uploads/${uploadId}?drive=main`),
      }
      const left = await contentsOf(folder.id)
      await addMemberToTeam(user.teamB, user.userId, operator)
      return {
        statuses: Object.fromEntries(
          Object.entries(steps).map(([name, { status }]) => [name, status])
        ),
        published: left.includes('big.bin'),
      }
    })
    expect(answers).toEqual({
      statuses: { part: 403, status: 403, pause: 403, complete: 403, cancel: 403 },
      published: false,
    })
  })

  it('grants a file to an agent only if the user has it directly', async () => {
    const user = await seedTeamUnionUser(db(), operator)
    const answers = await inEverySession(user, async (session, lane) => {
      const folder = await folderFor(user, 'direct', lane)
      const found: Record<string, unknown> = {}
      for (const agent of [UNION_HOSTS.direct, UNION_HOSTS.teamA, UNION_HOSTS.teamB]) {
        const { status, body } = await gfs(session, 'put', '/grants', {
          drive: 'main',
          resourceId: folder.id,
          subject: { type: 'host', id: makeHostSubjectId('1st', config.hostsNamespace, agent) },
          permissions: ['read'],
        })
        found[agent] = [status, body.error]
      }
      return found
    })
    expect(answers).toEqual({
      [UNION_HOSTS.direct]: [200, undefined],
      [UNION_HOSTS.teamA]: [403, 'foreign_agent_forbidden'],
      [UNION_HOSTS.teamB]: [403, 'foreign_agent_forbidden'],
    })
  })

  it('a user linked as operator gets the same view from any session', async () => {
    const user = await seedTeamUnionUser(db(), operator)
    const look = () =>
      inEverySession(user, async (session, lane) => {
        const folder = await folderFor(user, 'no', lane)
        const list = await gfs(session, 'get', '/resources?drive=main')
        return {
          view: list.body.data.view,
          resolve: (await gfs(session, 'get', `/resolve?uri=${uri(folder.id)}`)).status,
          affordances: (await gfs(session, 'get', `/resources/${folder.file}/affordances`)).body,
          write: (await gfs(session, 'put', `/resources/${folder.file}/content`, { content: 'x' }))
            .status,
          // Uploads are always the user's own.
          upload: (await newUpload(session, creating(folder.id, 'up.txt', 1))).status,
        }
      })
    expect(await look()).toMatchObject({
      view: undefined,
      resolve: 403,
      affordances: { held: [], isOperator: false },
      write: 403,
      upload: 403,
    })
    const admin = await seedControlAdmin(db())
    await gfsDesktopOperatorLinkService.link({
      desktopUserId: user.userId,
      controlAdminId: admin,
      source: 'initial_setup',
      operatorSub: admin,
    })
    expect(await look()).toMatchObject({
      view: 'operator',
      resolve: 200,
      affordances: { isOperator: true },
      write: 200,
      upload: 403,
    })
  })

  // ── the token and the delegation ─────────────────────────────────────────

  describe('the token of the user', () => {
    const mint = async (session: string, body: object, delegation?: string | string[]) => {
      const signed = actions.signed
      const answer = await gfs(
        session,
        'post',
        '/token',
        body,
        delegation === undefined ? {} : { [WORKFLOW_ACTION_DELEGATION_HEADER]: delegation }
      )
      return { status: answer.status, body: answer.body, signed: actions.signed - signed }
    }
    const BODIES = [{ drive: 'main', scopes: ['gfs.read'] }, {}, { scopes: ['no such scope'] }]

    it('is for V1 sessions only, whatever a V2 one asks for', async () => {
      const user = await seedTeamUnionUser(db(), operator)
      const [v1, v2] = [await issueV1Session(user, user.teamA), await issueV2Session(user)]
      for (const body of BODIES) {
        expect(await mint(v2, body)).toEqual({
          status: 409,
          body: { error: 'session_contract_unsupported' },
          signed: 0,
        })
      }
      expect(await mint(v1, BODIES[0]!)).toEqual({
        status: 200,
        body: { token: expect.any(String), expiresInSeconds: expect.any(Number) },
        signed: 1,
      })
    })

    it('is refused to any session that presents a delegation, even a valid one', async () => {
      const user = await seedTeamUnionUser(db(), operator)
      const [v1, v2] = [await issueV1Session(user, user.teamA), await issueV2Session(user)]
      const lane = await createFolder(owner, top, `lane-${randomUUID().slice(0, 8)}`)
      const { file } = await folderFor(user, 'direct', lane)
      // Delegations look at the grants of the file itself.
      await grant(file, { type: 'user', id: user.userId }, ['read'])
      const target = { drive: 'main', resourceId: file }
      const delegation = await issueActionDelegation({
        app,
        gateway,
        session: v2,
        action: {
          operationId: 'gfs.read',
          resource: { type: 'gfs_resource', logicalId: file },
          target,
        },
        issuing: actions.issuing,
      })
      // The counter sees the authorizer: issuing and checking the delegation used it.
      expect(actions.authorizations).toBeGreaterThan(0)
      actions.authorizations = 0
      const body = { ...BODIES[0], operationId: 'gfs.read', resourceId: file, target }
      for (const session of [v1, v2]) {
        for (const presented of [delegation, '', [delegation, delegation], 'not a delegation']) {
          expect(await mint(session, body, presented)).toEqual({
            status: 400,
            body: { error: 'invalid_action_delegation' },
            signed: 0,
          })
        }
      }
      expect(actions.authorizations).toBe(0)
    })

    it('the other operations ignore a delegation', async () => {
      const user = await seedTeamUnionUser(db(), operator)
      const lane = await createFolder(owner, top, `lane-${randomUUID().slice(0, 8)}`)
      const { id } = await folderFor(user, 'team A', lane)
      actions.authorizations = 0
      for (const issue of SESSIONS) {
        const { status } = await gfs(
          await issue(user),
          'get',
          `/resolve?uri=${uri(id)}`,
          undefined,
          { [WORKFLOW_ACTION_DELEGATION_HEADER]: 'not a delegation' }
        )
        expect(status).toBe(200)
      }
      expect(actions.authorizations).toBe(0)
    })
  })
})

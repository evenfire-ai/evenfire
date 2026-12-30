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
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import { initDb } from '../src/db.js'
import { makeHostSubjectId } from '../src/gfs/hostSubject.js'
import type { K8sGateway } from '../src/k8s.js'
import { createExternalGfsRouter } from '../src/routes/external/gfs.js'
import { addMemberToTeam, softDeleteMember } from '../src/services/directory/membership.js'
import { gfsDesktopOperatorLinkService } from '../src/services/gfsDesktopOperatorLinkService.js'
import { WORKFLOW_ACTION_DELEGATION_HEADER } from '../src/services/workflows/workflowAuthorityBindingService.js'
import { issueActionDelegation, readGfsFile } from './fixtures/actionDelegation.js'
import { seedActiveMember, seedControlAdmin } from './fixtures/contextAllowlist.js'
import {
  type TeamUnionUser,
  UNION_HOSTS,
  issueV1Session,
  issueV2Session,
  seedTeamUnionUser,
} from './fixtures/teamUnionUser.js'
import {
  ALL_PERMISSIONS,
  type Answer,
  CONTENT,
  type Folder,
  GIVEN_SQL,
  type Gfs,
  type Method,
  OPERATIONS,
  WAYS,
  type Way,
  comparable,
  gfsScenes,
  seen,
  startGfs,
} from './helpers/gfsScenes.js'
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
const DENIED: readonly Way[] = ['the team they left', 'no']

/** The three sessions of V1 that a V2 session is compared with, and it, last. */
const SESSIONS: Array<(user: TeamUnionUser) => Promise<string>> = [
  user => issueV1Session(user, user.teamA, 'member'),
  user => issueV1Session(user, user.teamB, 'admin'),
  user => issueV1Session(user, null),
  issueV2Session,
]

describeRealPostgres('GFS of a V2 session (real Postgres and gfs-controller)', () => {
  const database = `control_api_gfs_v2_${randomUUID().replace(/-/g, '')}`
  const kube = new TemporaryKubernetesApi()
  let adminPool: Pool
  let dbPool: Pool
  let fs: Gfs
  let operator: string
  let gateway: K8sGateway
  let app: Express

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE "${database}"`)
    const connectionString = databaseUrl(adminUrl, database)
    dbPool = new Pool({ connectionString })
    testDb.pool = dbPool
    await initDb({ connect: () => dbPool.connect() })
    operator = await seedControlAdmin(db())
    fs = await startGfs(connectionString, dbPool)
    config.desktopGfsOperatorLinkingEnabled = true
    await kube.start()
    gateway = gatewayTo(kube)
    app = createApp(gateway)
  }, 180_000)

  afterAll(async () => {
    try {
      await fs?.stop()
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

  const {
    contentsOf,
    createFile,
    createFolder,
    creating,
    done,
    download,
    folderFor,
    grant,
    newUpload,
    putPart,
    statusOf,
    upload,
    uploadStep,
    uri,
    walk,
  } = gfsScenes(gfs, () => fs)

  // ── state ────────────────────────────────────────────────────────────────

  /** Runs `steps` once per session of a user, each in a folder of its own, and compares. */
  async function inEverySession<T>(
    user: TeamUnionUser,
    steps: (session: string, lane: string) => Promise<T>
  ): Promise<T> {
    const seen: T[] = []
    for (const issue of SESSIONS) {
      const lane = await createFolder(fs.owner, fs.top, `lane-${randomUUID().slice(0, 8)}`)
      seen.push(await steps(await issue(user), lane))
    }
    const [first, ...others] = seen
    for (const other of others) expect(other).toEqual(first)
    return first!
  }

  // ── every operation ──────────────────────────────────────────────────────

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
      if (String(input).startsWith(fs.baseUrl)) {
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
      for (const name of ['a.txt', 'b.txt', 'c.txt']) await createFile(fs.owner, folder.id, name)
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
      const lane = await createFolder(fs.owner, fs.top, `lane-${randomUUID().slice(0, 8)}`)
      const { file } = await folderFor(user, 'direct', lane)
      // Delegations look at the grants of the file itself.
      await grant(file, { type: 'user', id: user.userId }, ['read'])
      const target = { drive: 'main', resourceId: file }
      const delegation = await issueActionDelegation({
        app,
        gateway,
        session: v2,
        action: readGfsFile(file),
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
      const lane = await createFolder(fs.owner, fs.top, `lane-${randomUUID().slice(0, 8)}`)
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

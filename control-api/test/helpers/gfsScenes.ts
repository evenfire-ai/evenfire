import { expect } from 'vitest'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { config } from '../../src/config.js'
import { withTransaction } from '../../src/db.js'
import { DbSeedResourceStore, seedRootDirectories } from '../../src/gfs/seedResources.js'
import { seedActiveMember } from '../fixtures/contextAllowlist.js'
import { type TeamUnionUser, issueV1Session } from '../fixtures/teamUnionUser.js'
import { startGfscWriter } from './gfscWriterProcess.js'

export const ALL_PERMISSIONS = ['read', 'write', 'delete', 'manage_acl', 'share']
export const CONTENT = 'content'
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

export const GIVEN_SQL = `
  SELECT 'grant' AS kind, resource_id, subject_type, subject_id, permissions, inherit,
         granted_by AS author, created_at
    FROM gfs_grants
   UNION ALL
  SELECT 'share', resource_id, subject_type, subject_id, permissions, include_descendants,
         created_by, created_at
    FROM gfs_shares`

/** Who a folder is granted to, and with what. */
export const WAYS = [
  'direct',
  'team A',
  'team B',
  'team A to read',
  'the team they left',
  'no',
] as const
export type Way = (typeof WAYS)[number]
export type Method = 'get' | 'head' | 'post' | 'put' | 'patch' | 'delete'
export type Answer = { status: number; body: any; text: string; headers: Record<string, string> }
export interface Folder {
  id: string
  /** A file, an upload in progress, a grant and a share of the owner, for the user to try. */
  file: string
  upload: string
  grant: string
  share: string
}

/** Sends a request to the GFS routes; `path` is what follows `/gfs`. */
export type SendGfs = (
  session: string,
  method: Method,
  path: string,
  body?: object,
  headers?: Record<string, string | string[]>
) => Promise<Answer>

/**
 * What each operation answers in a folder that the user may do everything in, in one they may
 * read, and in one they do not reach.
 */
export const OPERATIONS: Record<string, [all: number, toRead: number, denied: number]> = {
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

/** What differs between two runs of the same steps: ids, dates and the folder of each session. */
export const comparable = (text: string) =>
  text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
    .replace(/[0-9a-f]{32}(?![0-9a-f])/g, '<rid>')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<date>')
    .replace(/lane-[0-9a-f]{8}/g, '<lane>')

/** The state of an upload travels in headers, all there is in the answer to a HEAD. */
export const seen = ({ status, text, headers }: Answer) => ({
  status,
  text: comparable(text),
  upload: Object.fromEntries(
    Object.entries(headers)
      .filter(([name]) => name.startsWith('upload-'))
      .map(([name, value]) => [name, comparable(value)])
  ),
})

/**
 * Starts the real writer of gfs-controller, which control-api uses until `stop`, with an owner of
 * the folder `top`. It raises the limits of GFS, so call it before `createApp`. It requires the
 * suite's db mock to route `withTransaction` to the test database.
 *
 * `stop` puts the whole `config` back as it was when this was called, not only what this changes:
 * a value that the suite sets afterwards is lost, and one set before is kept.
 */
export async function startGfs(connectionString: string, pool: Pool) {
  const configured = { ...config }
  const gfsc = await startGfscWriter({
    connectionString,
    publicKey: String(
      createPublicKey(config.rpcJwtPrivateKey).export({ type: 'spki', format: 'pem' })
    ),
    audience: config.gfsTokenAudience,
  })
  Object.assign(config, LIMITS, { gfscBaseUrl: gfsc.baseUrl, gfscWriteBaseUrl: gfsc.baseUrl })
  const { byPath } = await withTransaction(client =>
    seedRootDirectories(new DbSeedResourceStore(client), 'main', ['/top'])
  )
  const top = byPath['/top']!
  const userId = await seedActiveMember(pool, {})
  const { rows } = await pool.query('SELECT email FROM users WHERE id = $1', [userId])
  const { email } = rows[0] as { email: string }
  const owner = await issueV1Session({ userId, email }, null)
  await pool.query(
    `INSERT INTO gfs_grants (drive, resource_id, subject_type, subject_id, permissions, inherit)
     VALUES ('main', $1, 'user', $2, $3, TRUE)`,
    [top, userId, ALL_PERMISSIONS]
  )
  return {
    baseUrl: gfsc.baseUrl,
    pool,
    top,
    owner,
    async stop(): Promise<void> {
      Object.assign(config, configured)
      await gfsc.stop()
    },
  }
}

export type Gfs = Awaited<ReturnType<typeof startGfs>>

/** What a user does with GFS through `gfs`, and the folders that the owner of `started()` gives them. */
export function gfsScenes(gfs: SendGfs, started: () => Gfs) {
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
      gfs(started().owner, 'put', '/grants', {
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

  /** A folder of the owner, granted to the user in one way. */
  async function folderFor(user: TeamUnionUser, way: Way, lane: string): Promise<Folder> {
    const id = await createFolder(started().owner, lane, way)
    const file = await createFile(started().owner, id, 'seed.txt')
    const { uploadId } = await done(
      newUpload(started().owner, creating(id, 'owner.txt', CONTENT.length))
    )
    const subjects: Record<Way, object> = {
      direct: { type: 'user', id: user.userId },
      'team A': { type: 'team', id: user.teamA },
      'team B': { type: 'team', id: user.teamB },
      'team A to read': { type: 'team', id: user.teamA },
      'the team they left': { type: 'team', id: user.teamC },
      no: { type: 'user', id: await seedActiveMember(started().pool, {}) },
    }
    await grant(id, subjects[way], way === 'team A to read' ? ['read'] : ALL_PERMISSIONS)
    const third = { type: 'user', id: await seedActiveMember(started().pool, {}) }
    await grant(file, third, ['read'])
    await done(
      gfs(started().owner, 'post', '/shares', {
        drive: 'main',
        resourceId: file,
        subject: third,
        permissions: ['read'],
      })
    )
    const only = async (table: 'gfs_grants' | 'gfs_shares') => {
      const { rows } = await started().pool.query(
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
    const { rows } = await started().pool.query(
      `SELECT r.name, r.version, r.deleted_at IS NOT NULL AS deleted, given.*
         FROM gfs_resources r
         LEFT JOIN LATERAL (${GIVEN_SQL}) given ON given.resource_id = r.resource_id
        WHERE r.resource_id = $1 OR r.parent_resource_id = $1
        ORDER BY r.name, r.version, given.kind, given.created_at`,
      [folder]
    )
    return JSON.stringify(rows)
  }

  return {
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
  }
}

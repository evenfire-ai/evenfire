import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FilesystemActionAuthorityV2 } from '../auth/actionAuthority'
import type { DbAuditSink, PermissionClient } from '../authz/permissionClient'
import { createGfsUploadFinalizer } from './uploadFinalizer'
import type { UploadPartRow, UploadPrincipal, UploadSessionRow } from './uploadSession'

const UPLOAD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PARENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const FINALIZER_SUBJECT = 'host:1st:mcp-host/gfs-finalizer-test'
const BODY = Buffer.from('published upload')
const SHA256 = createHash('sha256').update(BODY).digest('hex')

function session(): UploadSessionRow {
  return {
    uploadId: UPLOAD_ID,
    idempotencyKey: 'finalizer-test',
    drive: 'main',
    ownerSubject: FINALIZER_SUBJECT,
    primarySubject: FINALIZER_SUBJECT,
    operation: 'create',
    requestFingerprint: 'fingerprint',
    parentRid: PARENT_ID,
    resourceRid: null,
    resourceName: 'payload.bin',
    ifMatch: null,
    expectedBytes: BODY.length,
    partBytes: BODY.length,
    partCount: 1,
    wholeSha256: SHA256,
    committedBytes: BODY.length,
    contiguousBytes: BODY.length,
    committedPartCount: 1,
    activePartCount: 0,
    sessionEpoch: 0,
    state: 'finalizing',
    resultResourceId: null,
    resultVersion: null,
    resultSha256: null,
    failureCode: null,
    actionAuthority: null,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }
}

function actionAuthority(): FilesystemActionAuthorityV2 {
  const now = Math.floor(Date.now() / 1000)
  return {
    binding: {
      version: 2,
      userId: '11111111-1111-4111-8111-111111111111',
      sid: '22222222-2222-4222-8222-222222222222',
      sessionVersion: 1,
      delegationJti: '33333333-3333-4333-8333-333333333333',
      operationId: 'gfs.write',
      resource: {
        environmentId: 'development:local-cluster',
        type: 'gfs_resource',
        canonicalId: `gfs_resource:${PARENT_ID}`,
        logicalId: PARENT_ID,
        displayName: PARENT_ID,
      },
      target: { drive: 'main', resourceId: PARENT_ID, action: 'finalize', uploadId: UPLOAD_ID },
      targetHash: 'ath1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      accessPathId: 'ap1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      authorizationRevision: 'ar1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      pathKind: 'direct',
      effectiveTeamId: null,
      behaviorBindingHash: 'abh1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    sourceIssuedAt: now - 1,
    sourceExpiresAt: now + 300,
  }
}

function part(root: string): UploadPartRow {
  return {
    uploadId: UPLOAD_ID,
    partNumber: 0,
    offsetBytes: 0,
    lengthBytes: BODY.length,
    sha256: SHA256,
    state: 'committed',
    stagingPath: join(root, '.uploads', UPLOAD_ID, 'parts', '0.part'),
    leaseEpoch: 0,
  }
}

function finalizerHarness(
  root: string,
  permissionEpoch: () => { generation: number; bypassed: boolean }
) {
  const permissions = {
    permissionEpoch,
    authorize: vi.fn().mockResolvedValue({ allowed: true }),
  } as unknown as PermissionClient
  const client = {
    query: vi.fn().mockResolvedValue({ rows: [{}] }),
  }
  const resource = {
    resourceId: UPLOAD_ID,
    rid: UPLOAD_ID.replaceAll('-', ''),
    drive: 'main',
    parentResourceId: PARENT_ID,
    name: 'payload.bin',
    kind: 'file',
    bytes: BODY.length,
    version: 0,
    blobKey: 'generation/payload',
    contentSha256: SHA256,
    deletedAt: null,
    path: '/payload.bin',
    updatedAt: new Date().toISOString(),
  }
  const writeService = {
    create: vi.fn(async (input: any) => {
      const chunks: Buffer[] = []
      for await (const chunk of input.content.stream) chunks.push(Buffer.from(chunk))
      expect(Buffer.concat(chunks)).toEqual(BODY)
      await input.onPublished(client, resource)
      return resource
    }),
    replace: vi.fn(),
  }
  const pool = { query: vi.fn().mockResolvedValue({ rows: [] }) }
  const finalizer = createGfsUploadFinalizer({
    pool: pool as never,
    storageMountPath: root,
    permissions,
    writeService: writeService as never,
    audit: {} as DbAuditSink,
  })
  return { finalizer, permissions, client, writeService, pool }
}

describe('production GFS upload finalizer seam', () => {
  it('streams committed parts and marks the session completed in the publication transaction', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gfs-upload-finalizer-'))
    try {
      const partPath = join(root, '.uploads', UPLOAD_ID, 'parts', '0.part')
      await mkdir(join(root, '.uploads', UPLOAD_ID, 'parts'), { recursive: true })
      await writeFile(partPath, BODY)
      const harness = finalizerHarness(root, () => ({ generation: 1, bypassed: false }))

      await expect(harness.finalizer(session(), [part(root)])).resolves.toEqual({
        resourceId: UPLOAD_ID,
        version: 0,
        sha256: SHA256,
      })
      expect(harness.client.query).toHaveBeenCalledWith(
        expect.stringContaining("SET state = 'completed'"),
        expect.arrayContaining([UPLOAD_ID, UPLOAD_ID, 0, SHA256, 0])
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects a permission-epoch change before publication and never marks completion', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gfs-upload-finalizer-revoked-'))
    try {
      const partPath = join(root, '.uploads', UPLOAD_ID, 'parts', '0.part')
      await mkdir(join(root, '.uploads', UPLOAD_ID, 'parts'), { recursive: true })
      await writeFile(partPath, BODY)
      let generation = 1
      const harness = finalizerHarness(root, () => {
        return { generation, bypassed: false }
      })
      harness.permissions.authorize = vi.fn().mockImplementation(async () => {
        generation = 2
        return { allowed: true }
      }) as never

      await expect(harness.finalizer(session(), [part(root)])).rejects.toMatchObject({
        code: 'precondition_failed',
        message: 'authorization changed during upload finalization',
      })
      expect(harness.client.query).not.toHaveBeenCalled()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects an explicit authorization denial before publication', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gfs-upload-finalizer-denied-'))
    try {
      const partPath = join(root, '.uploads', UPLOAD_ID, 'parts', '0.part')
      await mkdir(join(root, '.uploads', UPLOAD_ID, 'parts'), { recursive: true })
      await writeFile(partPath, BODY)
      const harness = finalizerHarness(root, () => ({ generation: 1, bypassed: false }))
      harness.permissions.authorize = vi.fn().mockResolvedValue({ allowed: false }) as never

      await expect(harness.finalizer(session(), [part(root)])).rejects.toMatchObject({
        code: 'forbidden',
      })
      expect(harness.client.query).not.toHaveBeenCalled()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('publishes a v2 upload with only the local permission recheck inside the transaction', async () => {
    // GFS-09: the finalize request's route checkpoint is the live V2 check
    // (serve.test.ts); the publication transaction repeats only the local
    // permission decision for the v2 principal.
    const root = await mkdtemp(join(tmpdir(), 'gfs-upload-finalizer-authority-'))
    try {
      const partPath = join(root, '.uploads', UPLOAD_ID, 'parts', '0.part')
      await mkdir(join(root, '.uploads', UPLOAD_ID, 'parts'), { recursive: true })
      await writeFile(partPath, BODY)
      const harness = finalizerHarness(root, () => ({ generation: 1, bypassed: false }))
      const current = actionAuthority()

      await expect(
        harness.finalizer(session(), [part(root)], undefined, undefined, {
          drive: 'main',
          ownerSubject: FINALIZER_SUBJECT,
          primarySubject: FINALIZER_SUBJECT,
          actionAuthority: current,
        })
      ).resolves.toEqual({ resourceId: UPLOAD_ID, version: 0, sha256: SHA256 })
      expect(harness.permissions.authorize).toHaveBeenCalledTimes(1)
      expect(harness.permissions.authorize).toHaveBeenCalledWith(
        expect.anything(),
        PARENT_ID,
        'write'
      )
      expect(harness.client.query).toHaveBeenCalledWith(
        expect.stringContaining("SET state = 'completed'"),
        expect.arrayContaining([UPLOAD_ID])
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('checks a member administrator again before publication, by the regime of the token', async () => {
    const administratorId = '22222222-2222-4222-8222-222222222222'
    const root = await mkdtemp(join(tmpdir(), 'gfs-upload-finalizer-administrator-'))
    try {
      const partPath = join(root, '.uploads', UPLOAD_ID, 'parts', '0.part')
      await mkdir(join(root, '.uploads', UPLOAD_ID, 'parts'), { recursive: true })
      await writeFile(partPath, BODY)
      const harness = finalizerHarness(root, () => ({ generation: 1, bypassed: false }))
      const finalize = () =>
        harness.finalizer(
          {
            ...session(),
            ownerSubject: administratorId,
            primarySubject: `canonical_admin:${administratorId}`,
          },
          [part(root)],
          undefined,
          undefined,
          {
            drive: 'main',
            ownerSubject: administratorId,
            primarySubject: `canonical_admin:${administratorId}`,
            principalType: 'control-admin',
            regime: 'canonical_admin',
            adminGeneration: '7',
          }
        )

      // The account no longer administers: nothing is marked as completed.
      await expect(finalize()).rejects.toMatchObject({ code: 'subject_denied' })
      expect(harness.client.query).not.toHaveBeenCalled()

      harness.pool.query.mockResolvedValue({ rows: [{}] })
      await expect(finalize()).resolves.toMatchObject({ resourceId: UPLOAD_ID })
      expect(harness.pool.query).toHaveBeenLastCalledWith(
        expect.stringContaining('identity_authority'),
        [administratorId, '7']
      )
      expect(harness.permissions.authorize).toHaveBeenCalledWith(
        expect.objectContaining({
          isOperator: true,
          primarySubject: `canonical_admin:${administratorId}`,
        }),
        PARENT_ID,
        'write'
      )
      expect(harness.writeService.create).toHaveBeenLastCalledWith(
        expect.objectContaining({
          mutation: expect.objectContaining({ subject: `canonical_admin:${administratorId}` }),
        })
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('names who finished an upload in its history, not who began it', async () => {
    const userId = '22222222-2222-4222-8222-222222222222'
    const administrator = `canonical_admin:${userId}`
    const root = await mkdtemp(join(tmpdir(), 'gfs-upload-finalizer-names-'))
    try {
      const partPath = join(root, '.uploads', UPLOAD_ID, 'parts', '0.part')
      await mkdir(join(root, '.uploads', UPLOAD_ID, 'parts'), { recursive: true })
      await writeFile(partPath, BODY)
      const harness = finalizerHarness(root, () => ({ generation: 1, bypassed: false }))
      const current = { lifecycle_state: 'active', lifecycle_version: 1 }
      harness.pool.query.mockResolvedValue({ rows: [current] })
      const named = () => harness.writeService.create.mock.lastCall![0].mutation.subject
      const finish = (begunBy: string, by: Partial<UploadPrincipal> & { primarySubject: string }) =>
        harness.finalizer(
          { ...session(), ownerSubject: userId, primarySubject: begunBy },
          [part(root)],
          undefined,
          undefined,
          { drive: 'main', ownerSubject: userId, ...by }
        )

      await finish(administrator, { primarySubject: userId, authGeneration: 1 })
      expect(named()).toBe(userId)
      await finish(userId, {
        primarySubject: administrator,
        principalType: 'control-admin',
        regime: 'canonical_admin',
        adminGeneration: '7',
      })
      expect(named()).toBe(administrator)

      // A caller without a principal leaves only the name that the session has.
      await harness.finalizer(session(), [part(root)])
      expect(named()).toBe(FINALIZER_SUBJECT)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

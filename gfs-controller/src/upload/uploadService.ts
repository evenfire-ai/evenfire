import type { Pool } from 'pg'
import { GfsError } from '../api/errors'
import type { DbAuditSink, PermissionClient } from '../authz/permissionClient'
import { resolveAuthzContext } from '../authz/subjectResolver'
import type { GfsUploadConfig } from '../config'
import { type GfsWriteService, PgTransactor } from '../db/writeStore'
import type { BlobStore } from '../storage/blobStore'
import { createGfsUploadFinalizer } from './uploadFinalizer'
import { GfsUploadSessionService, uploadPrincipalClaims } from './uploadSession'

export interface GfsUploadServiceDeps {
  pool: Pool
  blobs: BlobStore
  storageMountPath: string
  config: GfsUploadConfig
  permissions: PermissionClient
  writeService: GfsWriteService
  audit: DbAuditSink
}

/**
 * The upload service of the writer. index.ts starts the process when it is
 * loaded, so what a step of an upload asks about its principal is put together
 * here, where a test can run a whole upload through it.
 */
export function createGfsUploadService(deps: GfsUploadServiceDeps): GfsUploadSessionService {
  const { pool, blobs, storageMountPath, config, permissions, writeService, audit } = deps
  return new GfsUploadSessionService({
    db: pool,
    tx: new PgTransactor(pool),
    blobs,
    storageMountPath,
    config,
    authorize: async (principal, operation, targetRid) => {
      if (!targetRid) throw new GfsError('path_invalid', 'upload target is required')
      const targetContext = await resolveAuthzContext(pool, uploadPrincipalClaims(principal))
      const decision = await permissions.authorize(targetContext, targetRid, 'write')
      if (!decision.allowed)
        throw new GfsError('forbidden', `not authorized to ${operation} upload`)
    },
    finalize: createGfsUploadFinalizer({
      pool,
      storageMountPath,
      permissions,
      writeService,
      audit,
    }),
  })
}

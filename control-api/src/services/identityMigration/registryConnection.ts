import { z } from 'zod'
import { config } from '../../config.js'
import { type DbClient, pool } from '../../db.js'
import { rootLogger } from '../../observability/logger.js'
import { type RegistryConnectionRow, getRegistryConnection } from '../registryConnectionDb.js'
import { RegistryIdentityChangedError } from '../registryIdentityCache.js'
import { RegistrySigningMaterialUnavailableError, signPop } from '../registryPopSigner.js'
import type { BindingCorroboration } from './registryEvidence.js'
import { databaseTime, lostConnection } from './shared.js'

const logger = rootLogger.child({ module: 'identity-migration' })

const STATUS_TIMEOUT_MS = 10_000
/** A status has a few hundred bytes. */
const STATUS_LIMIT_BYTES = 64 * 1024

/**
 * How this installation is connected to the Registry, from its own row and its
 * own configuration. The row is read here and not from the cache of the
 * service, which can be 15 seconds old. See `RegistryExpectation` for the three
 * cases. A failed read is an error, never `none`.
 */
export async function readRegistryConnection(db: DbClient) {
  const found = await db.query(
    `SELECT deployment_id::text AS "deploymentId", key_id::text AS "keyId",
            status AS "connectionStatus"
       FROM registry_connection
      ORDER BY created_at DESC
      LIMIT 1`
  )
  const row = found.rows[0] as
    | { deploymentId: string; keyId: string; connectionStatus: RegistryConnectionRow['status'] }
    | undefined
  const hasKey = config.registryVoucherPrivateKey !== '' || config.registryVoucherKid !== ''
  if (!row && !hasKey) return { connection: 'none' } as const
  if (!row || (hasKey && config.registryConnectionMode === 'managed')) {
    return { connection: 'managed', keyId: config.registryVoucherKid } as const
  }
  const { deploymentId, keyId, connectionStatus } = row
  return { connection: 'self_hosted', deploymentId, keyId, connectionStatus } as const
}

export type RegistryStatusErrorCode =
  | 'not_self_hosted'
  | 'registry_url_not_configured'
  | 'registry_signing_material_unavailable'
  | 'registry_status_unavailable'
  | 'identity_migration_busy'

export class RegistryStatusError extends Error {
  constructor(readonly code: RegistryStatusErrorCode) {
    super(code)
    this.name = 'RegistryStatusError'
  }
}

/** A field that is missing or unclear is no answer: nothing here may read as "not suspended". */
const statusAnswer = z.object({
  status: z.string().regex(/^[a-z_]{1,40}$/),
  suspended: z.boolean(),
})

/** Not the error itself, which can quote an answer, an address or a stored value. */
const logFailure = (reason: string) =>
  logger.warn(
    { event: 'identity_migration_registry_status_failed', reason },
    'the status of the Registry connection is not known'
  )

/** The body, or null if it is too large. Leaving the loop ends the download. */
async function readBody(response: Response): Promise<string | null> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength
    if (size > STATUS_LIMIT_BYTES) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * The connection with its private key, which this Control API may not be able to
 * decrypt. Only that is about the key: a database that does not answer and a
 * connection that is being replaced are errors like everywhere else.
 */
async function readOwnConnection(): Promise<RegistryConnectionRow | null> {
  let hasAnswer = false
  const db: DbClient = {
    query: async (text, values) => {
      hasAnswer = false
      const found = await pool.query(text, values)
      hasAnswer = true
      return found
    },
  }
  try {
    return await getRegistryConnection(db)
  } catch (error) {
    if (!hasAnswer || error instanceof RegistryIdentityChangedError) throw error
    logFailure('key_not_readable')
    throw new RegistryStatusError('registry_signing_material_unavailable')
  }
}

/**
 * What this installation knows itself. The same request can succeed later when the
 * database did not answer, or when somebody was replacing the connection.
 */
async function readBeforeAsking() {
  try {
    const { connection } = await readRegistryConnection(pool)
    const row = connection === 'self_hosted' ? await readOwnConnection() : null
    return { row, observedAt: await databaseTime(pool) }
  } catch (error) {
    const reason =
      error instanceof RegistryIdentityChangedError ? 'connection_replaced' : lostConnection(error)
    if (reason === null) throw error
    logFailure(reason)
    throw new RegistryStatusError('identity_migration_busy')
  }
}

/**
 * Asks the Registry for the status of this deployment: the second source for the
 * evidence of a self-hosted installation, in the form in which it is attested.
 *
 * The request is a read, signed with the key of the deployment. It is no
 * sign-in: no voucher is made, and it names no administrator, so the Registry
 * creates no account and no token for anybody.
 */
export async function readRegistryStatus(): Promise<BindingCorroboration> {
  // The time is from before the question, so that the answer never looks newer than it is.
  const { row, observedAt } = await readBeforeAsking()
  if (!row) throw new RegistryStatusError('not_self_hosted')
  if (config.registryUrl === '') throw new RegistryStatusError('registry_url_not_configured')
  const { deploymentId, keyId, privateKeyPem } = row
  let answer: z.infer<typeof statusAnswer>
  let reason = 'no_answer'
  try {
    const proof = signPop({ privateKeyPem, sub: 'status-check', kid: keyId })
    const response = await fetch(
      `${config.registryUrl}/api/v1/deployments/${deploymentId}/status`,
      {
        headers: { DPoP: proof },
        redirect: 'error',
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      }
    )
    reason = response.ok ? 'malformed_answer' : `http_${response.status}`
    if (!response.ok) throw new Error(reason)
    const body = await readBody(response)
    if (body === null) {
      reason = 'answer_too_large'
      throw new Error(reason)
    }
    answer = statusAnswer.parse(JSON.parse(body))
  } catch (error) {
    if (error instanceof RegistrySigningMaterialUnavailableError) {
      throw new RegistryStatusError('registry_signing_material_unavailable')
    }
    logFailure(reason)
    throw new RegistryStatusError('registry_status_unavailable')
  }
  return {
    source: 'self_hosted_status',
    deploymentId,
    status: answer.suspended ? 'suspended' : answer.status,
    designatedSub: null,
    observedAt: observedAt.toISOString(),
  }
}

import type { AskedRequest, StatusQuestion } from '../../administratorStatusInput.js'
import { boundedCloseClient } from '../../boundedCloseClient.js'
import { config } from '../../config.js'
import type { DbClient } from '../../db.js'
import { rootLogger } from '../../observability/logger.js'
import { isBindingKeyTaken } from './accountBinding.js'
import { INVITE_OPERATION, accountOf, typedAddress } from './administratorInvitations.js'
import { readReceiptId } from './authorityMode.js'
import { currentAuthority } from './currentAuthority.js'
import {
  DESIGNATION_OPERATION,
  type DesignationResult,
  designationOf,
  sha256,
} from './designation.js'
import { DesignationError } from './designationRules.js'

/**
 * Says who administers, for whoever runs the installation. It only reads, with the
 * database login of the service, and it takes no lock that a change of a person
 * waits for.
 */

const logger = rootLogger.child({ module: 'administrator-status' })

const STATEMENT_TIMEOUT_MS = 5_000
const CONNECT_TIMEOUT_MS = 5_000
// Later than the server's own limit, whose error says more.
const QUERY_TIMEOUT_MS = STATEMENT_TIMEOUT_MS + 1_000

export type PersonStatus =
  | { userId: string | null; exists: boolean; active: boolean; isAdministrator: boolean }
  /**
   * It is not known which account the address means: two accounts have it, or one
   * stores it in another spelling.
   */
  | { ambiguous: true; userId: null; exists: true; active: null; isAdministrator: null }

export type InvitationStatus = PersonStatus & {
  state: 'pending' | 'expired' | 'accepted' | 'revoked' | 'unknown'
}

/** What an administrator has done with an idempotency key. */
export type RequestStatus =
  /** No invitation and no designation was committed with it. */
  | { outcome: 'none' }
  /** The person of the request, as they are now. */
  | ({ outcome: 'promoted' | 'demoted' } & PersonStatus)
  | ({ outcome: 'invited'; invitationId: string } & InvitationStatus)
  /** An invitation and a designation have the key, so it is not known which is meant. */
  | { outcome: 'ambiguous' }

export type AdministratorStatus =
  | {
      outcome: 'answered'
      deploymentId: string
      /** As GET /admin/auth/capabilities says it. */
      setup: 'pending' | 'done'
      /** Of the record, for the release floor. Null when it has none. */
      receiptId: string | null
      /** Each list in the order of the question. */
      users: PersonStatus[]
      emails: PersonStatus[]
      invitations: InvitationStatus[]
      requests: RequestStatus[]
    }
  | { outcome: 'refused'; code: 'unified_accounts_required' | 'authority_unverifiable' }

type Db = Pick<DbClient, 'query'>

const NOBODY = { userId: null, exists: false, active: false, isAdministrator: false } as const

const UNKNOWN_ACCOUNT = {
  ambiguous: true,
  userId: null,
  exists: true,
  active: null,
  isAdministrator: null,
} as const

/** Somebody who was removed does not administer, whatever their row says. */
function statusOf(userId: string, lifecycleState: string, designated: boolean): PersonStatus {
  const active = lifecycleState === 'active'
  return { userId, exists: true, active, isAdministrator: active && designated }
}

async function byId(db: Db, userId: string): Promise<PersonStatus> {
  const found = await db.query(
    `SELECT id::text AS "userId",
            lifecycle_state AS "lifecycleState",
            is_administrator AS "isAdministrator"
       FROM users
      WHERE id = $1::uuid`,
    [userId]
  )
  const person = found.rows[0] as
    | { userId: string; lifecycleState: string; isAdministrator: boolean }
    | undefined
  return person
    ? statusOf(person.userId, person.lifecycleState, person.isAdministrator)
    : { ...NOBODY }
}

/**
 * Whether an account has the key of an address, though no lookup has found it. The
 * sign-in puts an address in lower case before it looks, and a database may fold
 * only the letters of ASCII, so both spellings are asked about.
 */
async function hasAccountInOtherSpelling(db: Db, address: string): Promise<boolean> {
  return (
    (await isBindingKeyTaken(db, address)) || (await isBindingKeyTaken(db, address.toLowerCase()))
  )
}

/** Finds the account as an administrator invitation does. */
async function byAddress(db: Db, email: string): Promise<PersonStatus> {
  try {
    const person = await accountOf(db, await typedAddress(email, db))
    if (person) return statusOf(person.userId, person.lifecycleState, person.isAdministrator)
    return (await hasAccountInOtherSpelling(db, email.trim()))
      ? { ...UNKNOWN_ACCOUNT }
      : { ...NOBODY }
  } catch (error) {
    // The lookup has logged the ids of the accounts.
    if (!(error instanceof DesignationError && error.code === 'address_ambiguous')) throw error
    return { ...UNKNOWN_ACCOUNT }
  }
}

/**
 * An invitation of an administrator. One of the old accounts is `unknown`: whoever
 * accepted it is no member account.
 */
async function byInvitation(db: Db, id: string): Promise<InvitationStatus> {
  const found = await db.query(
    `SELECT status,
            expires_at <= clock_timestamp() AS expired,
            accepted_canonical_admin_user_id::text AS "acceptedBy"
       FROM control_admin_invitations
      WHERE id = $1::uuid
        AND regime = 'canonical'`,
    [id]
  )
  const invitation = found.rows[0] as
    | {
        status: 'pending' | 'opened' | 'accepted' | 'revoked'
        expired: boolean
        acceptedBy: string | null
      }
    | undefined
  if (!invitation) return { ...NOBODY, state: 'unknown' }
  const { status, expired, acceptedBy } = invitation
  if (status === 'accepted' && acceptedBy) {
    return { ...(await byId(db, acceptedBy)), state: 'accepted' }
  }
  if (status === 'revoked') return { ...NOBODY, state: 'revoked' }
  return { ...NOBODY, state: expired ? 'expired' : 'pending' }
}

/** A receipt of an invitation or of a designation, which the server keeps of both. */
async function byRequest(db: Db, { by, key }: AskedRequest): Promise<RequestStatus> {
  const found = await db.query(
    `SELECT operation, intent_fingerprint AS intent, result
       FROM admin_operation_receipts
      WHERE actor_user_id = $1::uuid
        AND idempotency_key_hash = $2
        AND operation = ANY($3::text[])`,
    [by, sha256(key), [INVITE_OPERATION, DESIGNATION_OPERATION]]
  )
  const [receipt, another] = found.rows as {
    operation: string
    intent: string
    result: unknown
  }[]
  if (!receipt) return { outcome: 'none' }
  if (another) return { outcome: 'ambiguous' }
  if (receipt.operation === INVITE_OPERATION) {
    const { invitationId } = receipt.result as { invitationId: string }
    return { outcome: 'invited', invitationId, ...(await byInvitation(db, invitationId)) }
  }
  const result = receipt.result as DesignationResult
  const outcome = designationOf(receipt.intent, result)
  if (!outcome) throw new Error('a receipt of a designation is neither a promotion nor a demotion')
  return { outcome, ...(await byId(db, result.userId)) }
}

/** One after the other: there is one connection. */
async function inOrder<E, T>(entries: E[], read: (entry: E) => Promise<T>): Promise<T[]> {
  const answers: T[] = []
  for (const entry of entries) answers.push(await read(entry))
  return answers
}

async function readInTransaction(db: Db, question: StatusQuestion): Promise<AdministratorStatus> {
  // Asked first: in a transaction, the server's reading cannot go on after the error
  // of a table that is missing.
  const table = await db.query(`SELECT to_regclass('public.identity_authority') AS record`)
  if ((table.rows[0] as { record: string | null }).record === null) {
    logger.error(
      { event: 'identity_authority_unverifiable', reason: 'record_table_missing' },
      'The database has no record of the accounts'
    )
    return { outcome: 'refused', code: 'authority_unverifiable' }
  }
  // As the server reads it: the release floor and the record in the database.
  const authority = await currentAuthority(db)
  if (authority.mode === 'legacy') {
    return { outcome: 'refused', code: 'unified_accounts_required' }
  }
  if (authority.mode !== 'canonical') {
    return { outcome: 'refused', code: 'authority_unverifiable' }
  }
  return {
    outcome: 'answered',
    deploymentId: authority.deploymentId,
    setup: authority.setup === 'setup_pending' ? 'pending' : 'done',
    receiptId: await readReceiptId(db),
    users: await inOrder(question.users, id => byId(db, id)),
    emails: await inOrder(question.emails, email => byAddress(db, email)),
    invitations: await inOrder(question.invitations, id => byInvitation(db, id)),
    requests: await inOrder(question.requests, request => byRequest(db, request)),
  }
}

/**
 * Everything in one read-only transaction, so that the answers are of one moment.
 * `onAnswer` gets the answer when it is certain, before the connection has ended.
 */
export async function readAdministratorStatus(
  question: StatusQuestion,
  onAnswer: (status: AdministratorStatus) => void = () => {}
): Promise<AdministratorStatus> {
  const { client, close } = boundedCloseClient({
    connectionString: config.pgConnectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
  })
  // A connection that is lost between two statements. The next one fails with it too.
  client.on('error', error => logger.warn({ reason: error.message }, 'The connection was lost'))
  try {
    await client.connect()
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const status = await readInTransaction(client, question)
    await client.query('COMMIT')
    onAnswer(status)
    return status
  } finally {
    await close()
  }
}

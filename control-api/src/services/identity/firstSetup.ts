import bcrypt from 'bcryptjs'
import { randomUUID } from 'node:crypto'
import { config } from '../../config.js'
import { type DbClient, type DbTransactionClient, pool, withTransaction } from '../../db.js'
import { rootLogger } from '../../observability/logger.js'
import {
  type PasswordRefusal,
  type PasswordUser,
  verifyMemberPassword,
} from '../auth/passwordCredentialVerification.js'
import { withPasswordWorkLease } from '../auth/passwordWorkOwnership.js'
import { ensureDefaultTeamAndGrants } from '../directory/adminProvisioning.js'
import {
  type NewUserChannelGrantsGateway,
  type OpenChannelAgents,
  grantOpenChannelAgentsToNewUser,
  readOpenChannelAgents,
} from '../directory/newUserChannelGrants.js'
import { gfsDesktopOperatorLinkService } from '../gfsDesktopOperatorLinkService.js'
import { findUserByBinding } from './accountBinding.js'
import { type AccountChange, logAccountChange } from './accountChangeLog.js'
import { type AuthorityState, LegacyAdminAuthorityError } from './authorityMode.js'
import { readCanonicalConstraints } from './canonicalConstraints.js'
import { currentAuthority } from './currentAuthority.js'
import { recordDesignationEvent } from './designationEvent.js'
import {
  type AdministratorProfile,
  administratorProfile,
  issueAdministratorSession,
} from './memberAdministrator.js'
import { busyAfterLockWait, lockPrincipals } from './principalLocks.js'

/**
 * How an installation with unified accounts gets its first administrator, once. It is
 * a new member account, or the one that has the address already.
 *
 * Everything is written in one transaction, and the end of the setup is its last
 * statement. So an installation has its administrator with everything that belongs to
 * them, or it is as before and the setup can be repeated.
 */

const logger = rootLogger.child({ module: 'first-setup' })

export type FirstSetupRequest = {
  /** Checked, trimmed and in lower case. */
  email: string
  /** Trimmed. A member who is there already keeps their own. */
  name: string
  password: string
  /**
   * They only prepare the installation for somebody else. Control UI then asks the next
   * administrator to remove them. It gives and takes no right.
   */
  setupOnly: boolean
  requestId: string | null
}

export type FirstSetupRefusal =
  /** The installation has had its first administrator, whoever administers it now. */
  | 'setup_unavailable'
  /** The address belongs to an account, and the request has not shown that it is theirs. */
  | 'setup_account_not_verified'
  | 'account_rules_not_in_force'
  /** The record says that nobody was set up, and somebody administers. */
  | 'setup_state_conflict'

export type FirstSetupResult =
  | { status: 'done'; token: string; me: AdministratorProfile }
  | { status: 'refused'; code: FirstSetupRefusal }

/** Why an account is not verified. For the log only: the answer is the same for all. */
type NotVerified = PasswordRefusal | 'changed_after_check' | 'account_appeared'

const refused = (code: FirstSetupRefusal) => ({ status: 'refused', code }) as const

function notVerified(reason: NotVerified, requestId: string | null) {
  logger.info(
    { event: 'first_setup_refused', reason, requestId },
    'first setup refused: the account of the address is not verified'
  )
  return refused('setup_account_not_verified')
}

/**
 * Whether the setup of an installation with unified accounts is over. Throws while it
 * cannot be verified who administers. The caller has asked before whether there are
 * old accounts, and no installation goes back to them.
 */
export function isFirstSetupDone(authority: AuthorityState): boolean {
  if (authority.mode !== 'canonical') throw new LegacyAdminAuthorityError('authority_unverifiable')
  return authority.setup === 'initialized'
}

/**
 * Without these rules the database would let two accounts have one address, and an
 * administrator could be made whose sessions do not end.
 */
export async function accountRulesInForce(
  db: Pick<DbClient, 'query'>,
  what = 'first setup'
): Promise<boolean> {
  const { complete, missing } = await readCanonicalConstraints(db)
  if (!complete) {
    logger.error(
      { event: 'account_rules_not_in_force', missing },
      `${what} refused: rules of unified accounts are not in force in the database`
    )
  }
  return complete
}

/**
 * Whether somebody administers while the setup is pending. Nothing in the product leads
 * there, so somebody has changed the database by hand, and a setup would add one more
 * administrator to those they chose. Every change of the administrators takes the
 * population lock, so the number is right until the transaction ends.
 */
async function hasAdministrators(db: DbTransactionClient, requestId: string | null) {
  const counted = await db.query(
    `SELECT count(*)::int AS administrators
       FROM users WHERE is_administrator AND lifecycle_state = 'active'`
  )
  const { administrators } = counted.rows[0] as { administrators: number }
  if (administrators === 0) return false
  logger.error(
    { event: 'setup_state_conflict', administrators, requestId },
    'first setup refused: it is pending, and there are administrators already'
  )
  return true
}

/** Who becomes the administrator, as far as it is known before the transaction. */
type Candidate =
  | { kind: 'member'; verified: PasswordUser }
  | { kind: 'new'; passwordHash: string; openChannelAgents: OpenChannelAgents }

type WrittenPerson = { id: string; email: string; name: string | null; generation: string }

const WRITTEN = `id::text AS id, email, name, admin_authority_generation::text AS generation`

/** Null when somebody has the address by now. */
export async function createAdministrator(
  db: DbTransactionClient,
  { email, name }: Pick<FirstSetupRequest, 'email' | 'name'>,
  passwordHash: string
): Promise<WrittenPerson | null> {
  const inserted = await db.query(
    `INSERT INTO users (email, name, password_hash, password_set_at, is_administrator)
     VALUES ($1, $2, $3, NOW(), true)
     ON CONFLICT DO NOTHING
     RETURNING ${WRITTEN}`,
    [email, name, passwordHash]
  )
  const person = inserted.rows[0] as WrittenPerson | undefined
  if (!person) return null
  await db.query('INSERT INTO profiles (user_id, display_name) VALUES ($1, $2)', [person.id, name])
  return person
}

/** Null when the account is not any more what the password was checked for. */
async function designateMember(
  db: DbTransactionClient,
  verified: PasswordUser
): Promise<WrittenPerson | null> {
  const updated = await db.query(
    `UPDATE users
        SET is_administrator = true,
            updated_at = NOW()
      WHERE id = $1
        AND email = $2
        AND password_hash = $3
        AND password_auth_generation = $4
        AND lifecycle_state = 'active'
      RETURNING ${WRITTEN}`,
    [verified.id, verified.email, verified.password_hash, verified.password_auth_generation]
  )
  return (updated.rows[0] as WrittenPerson | undefined) ?? null
}

/**
 * Ends the setup. The release floor can name the receipt by its `receiptId`
 * (authorityMode.ts), so the id is not one that somebody could know before.
 */
async function endFirstSetup(
  db: DbTransactionClient,
  receipt: {
    userId: string
    outcome: 'created' | 'claimed'
    requestId: string | null
    setupOnly?: true
  }
): Promise<void> {
  await db.query(
    `SELECT complete_first_setup($1::jsonb || jsonb_build_object('completedAt', now()))`,
    [JSON.stringify({ receiptId: randomUUID(), ...receipt })]
  )
}

type SetUp = { status: 'done'; person: WrittenPerson; token: string }

/**
 * The population lock gives two setups an order: the second one finds the setup done.
 * Every refusal comes before the first row is written.
 */
async function setUpInTransaction(
  db: DbTransactionClient,
  request: FirstSetupRequest,
  candidate: Candidate
): Promise<SetUp | { status: 'refused'; code: FirstSetupRefusal }> {
  const { requestId } = request
  await lockPrincipals(db, {
    population: true,
    userIds: candidate.kind === 'member' ? [candidate.verified.id] : [],
  })
  if (isFirstSetupDone(await currentAuthority(db))) return refused('setup_unavailable')
  if (!(await accountRulesInForce(db))) return refused('account_rules_not_in_force')
  if (await hasAdministrators(db, requestId)) return refused('setup_state_conflict')

  const isNew = candidate.kind === 'new'
  const person = isNew
    ? await createAdministrator(db, request, candidate.passwordHash)
    : await designateMember(db, candidate.verified)
  if (!person) return notVerified(isNew ? 'account_appeared' : 'changed_after_check', requestId)

  // Nobody has signed in yet. Whoever sets up is the person who becomes the administrator.
  const userId = person.id
  const operator = {
    namespace: 'canonical_admin',
    id: userId,
    generation: person.generation,
  } as const
  await ensureDefaultTeamAndGrants(
    db,
    userId,
    person.name?.trim() || person.email.trim(),
    config.adminDefaultAgentNames,
    config.adminDefaultContextIds
  )
  if (isNew) {
    await grantOpenChannelAgentsToNewUser({
      db,
      userId,
      operatorSub: operator,
      openChannelAgents: candidate.openChannelAgents,
    })
  }
  if (config.desktopGfsOperatorLinkingEnabled) {
    await gfsDesktopOperatorLinkService.linkInTransaction(db, {
      parent: { kind: 'canonical_admin', userId, generation: person.generation },
      desktopUserId: userId,
      source: 'initial_setup',
      requestId,
      actor: { kind: 'canonical_admin', userId },
    })
  }
  await recordDesignationEvent(db, {
    operator,
    userId,
    promoted: true,
    requestId,
    detail: 'first_setup',
  })
  const token = await issueAdministratorSession(db, userId)
  if (!token) throw new Error('the first administrator is no administrator after the setup')
  await endFirstSetup(db, {
    userId,
    outcome: isNew ? 'created' : 'claimed',
    requestId,
    ...(request.setupOnly ? { setupOnly: true } : {}),
  })
  return { status: 'done', person, token }
}

/**
 * What takes long or asks somebody else, done before anything is locked: the check of
 * a member's password, or the hash of a new one and the channels in the cluster. Both
 * passwords wait for their turn, as every password of a member does.
 *
 * Throws PasswordAdmissionError when the budget of the address refuses, or when
 * somebody else's password is being checked.
 */
async function findCandidate(
  request: FirstSetupRequest,
  gateway: NewUserChannelGrantsGateway
): Promise<Candidate | NotVerified> {
  const { email, password } = request
  if (await findUserByBinding(pool, email)) {
    let reason: NotVerified = 'wrong_password'
    const verified = await verifyMemberPassword(email, password, {
      publicLogin: true,
      onRefused: refusal => {
        reason = refusal
      },
    })
    return verified ? { kind: 'member', verified } : reason
  }
  const openChannelAgents = await readOpenChannelAgents(gateway)
  const passwordHash = await withPasswordWorkLease(() => bcrypt.hash(password, 12))
  return { kind: 'new', passwordHash, openChannelAgents }
}

const changeOf = ({ id, generation }: WrittenPerson): AccountChange => ({
  action: 'first_setup',
  userId: id,
  actorKind: 'canonical_admin',
  actorId: id,
  generation,
})

/** The caller has made sure that the setup is still open (isFirstSetupDone). */
export async function completeFirstSetup(
  request: FirstSetupRequest,
  gateway: NewUserChannelGrantsGateway
): Promise<FirstSetupResult> {
  if (!(await accountRulesInForce(pool))) return refused('account_rules_not_in_force')
  const candidate = await findCandidate(request, gateway)
  if (typeof candidate === 'string') return notVerified(candidate, request.requestId)

  let written: WrittenPerson | undefined
  const result = await withTransaction(
    async db => {
      const setUp = await setUpInTransaction(db, request, candidate)
      if (setUp.status === 'done') written = setUp.person
      return setUp
    },
    undefined,
    {
      onCommitOutcomeUnknown: () => {
        if (written) logAccountChange({ ...changeOf(written), outcome: 'unknown' })
      },
    }
  ).catch(error => {
    throw busyAfterLockWait(error)
  })
  if (result.status === 'refused') return result
  const { person, token } = result
  logAccountChange(changeOf(person))
  return { status: 'done', token, me: administratorProfile(person) }
}

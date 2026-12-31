import type { DbClient, DbTransactionClient } from '../db.js'
import { type CanonicalAdminProof, withProtectedAdmin } from './identity/adminProof.js'
import { lockPrincipals } from './identity/principalLocks.js'
import {
  type ControlApiPermissionChange,
  type PermissionOperator,
  appendControlApiPermissionEventsInTransaction,
} from './tracing/controlApiPermissionEvents.js'

export const GFS_DESKTOP_OPERATOR_LINK_SOURCES = ['initial_setup'] as const

export type GfsDesktopOperatorLinkSource = (typeof GFS_DESKTOP_OPERATOR_LINK_SOURCES)[number]

export type GfsDesktopOperatorLink = {
  id?: string
  lineageId?: string
  generation?: number
  predecessorId?: string | null
  desktopUserId: string
  controlAdminId: string
  source: GfsDesktopOperatorLinkSource
  /** Current parent generations read from the same authoritative snapshot. */
  desktopUserGeneration?: number
  controlAdminGeneration?: number
  state?: 'active' | 'revoked'
  rowVersion?: number
  createdAt: Date
  revokedAt?: Date | null
  revocationReason?: string | null
}

/**
 * A link of a member account. Without `canonicalAdminUserId` it names only the old
 * administrator account that this member was: it is history to them, and to be
 * the parent of an active link they need a successor of it.
 */
export type GfsMemberDesktopOperatorLink = {
  id: string
  lineageId: string
  generation: number
  predecessorId: string | null
  desktopUserId: string
  canonicalAdminUserId: string | null
  controlAdminId: string | null
  source: GfsDesktopOperatorLinkSource
  state: 'active' | 'revoked'
  rowVersion: number
  createdAt: Date
  revokedAt: Date | null
  revocationReason: string | null
}

/**
 * A link whose parent is a member account. One that was adopted from an old
 * administrator account also keeps that account.
 */
export type GfsCanonicalDesktopOperatorLink = GfsMemberDesktopOperatorLink & {
  canonicalAdminUserId: string
}

/** An active link to a member account that administers, with what both are at now. */
export type GfsActiveMemberLink = GfsCanonicalDesktopOperatorLink & {
  desktopUserGeneration: number
  /** `admin_authority_generation`, as PostgreSQL writes it. */
  adminGeneration: string
}

export type GfsDesktopOperatorLinkErrorCode =
  | 'invalid_input'
  | 'desktop_user_not_found'
  | 'desktop_user_retired'
  | 'control_admin_not_found'
  | 'control_admin_inactive'
  | 'canonical_admin_not_found'
  | 'canonical_admin_inactive'
  | 'link_conflict'
  | 'malformed_link'
  | 'resolution_failed'

export type GfsDesktopOperatorLinkConflictIdentity =
  | 'desktop_user'
  | 'control_admin'
  | 'canonical_admin'
  | 'both'

export class GfsDesktopOperatorLinkError extends Error {
  readonly code: GfsDesktopOperatorLinkErrorCode
  readonly conflictIdentity: GfsDesktopOperatorLinkConflictIdentity | null

  constructor(
    code: GfsDesktopOperatorLinkErrorCode,
    message: string,
    options?: {
      cause?: unknown
      conflictIdentity?: GfsDesktopOperatorLinkConflictIdentity
    }
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'GfsDesktopOperatorLinkError'
    this.code = code
    this.conflictIdentity = options?.conflictIdentity ?? null
  }
}

export type LinkGfsDesktopOperatorInput = {
  desktopUserId: string
  controlAdminId: string
  source: GfsDesktopOperatorLinkSource
  /** Authenticated Control Admin responsible for this lifecycle mutation. */
  operatorSub: string
  /** Request correlation for the governed lifecycle event. */
  requestId?: string | null
}

export type UnlinkGfsDesktopOperatorInput = {
  desktopUserId: string
  controlAdminId: string
  /** Authenticated Control Admin responsible for this lifecycle mutation. */
  operatorSub: string
  /** Optimistic-concurrency token returned by the Control UI read surface. */
  rowVersion?: number
  reason?: string
  /** Request correlation for the governed lifecycle event. */
  requestId?: string | null
}

export type ReactivateGfsDesktopOperatorInput = {
  controlAdminId: string
  operatorSub: string
  /** The revoked generation being reactivated; prevents stale UI writes. */
  rowVersion: number
  reason: string
  /** Request correlation for the governed lifecycle event. */
  requestId?: string | null
}

/** A member account that administers, as an actor or as the parent of a link that ends. */
export type GfsDesktopOperatorCanonicalAdmin = { kind: 'canonical_admin'; userId: string }

/**
 * The parent of a link that is to become active. `generation` is the
 * `admin_authority_generation` that the caller saw, as PostgreSQL writes it: a
 * number could lose digits. A demotion raises it, so what was decided before one
 * is refused, also when the person is an administrator again.
 */
export type GfsDesktopOperatorCanonicalParent = GfsDesktopOperatorCanonicalAdmin & {
  generation: string
}

export type LinkCanonicalGfsDesktopOperatorInput = {
  desktopUserId: string
  parent: GfsDesktopOperatorCanonicalParent
  source: GfsDesktopOperatorLinkSource
  requestId?: string | null
}

export type UnlinkCanonicalGfsDesktopOperatorInput = {
  proof: CanonicalAdminProof
  desktopUserId: string
  parent: GfsDesktopOperatorCanonicalAdmin
  /** The one that was confirmed. A successor starts with row version 1 again. */
  generation?: number
  rowVersion: number
  reason: string
  requestId?: string | null
}

/** What the administrator saw when they confirmed. All of it has to be true still. */
export type ReactivateCanonicalGfsDesktopOperatorInput = {
  proof: CanonicalAdminProof
  parent: GfsDesktopOperatorCanonicalParent
  /** The revoked link that gets a successor, with its generation and its row version. */
  predecessorId: string
  lineageGeneration: number
  rowVersion: number
  reason: string
  requestId?: string | null
}

export type LinkGfsDesktopOperatorResult = {
  created: boolean
  link: GfsDesktopOperatorLink
}

export type LinkCanonicalGfsDesktopOperatorResult = {
  created: boolean
  link: GfsCanonicalDesktopOperatorLink
}

export type UnlinkCanonicalGfsDesktopOperatorResult =
  | { unlinked: false; link: null }
  | { unlinked: true; link: GfsMemberDesktopOperatorLink }

export type ReactivateCanonicalGfsDesktopOperatorResult = {
  reactivated: true
  link: GfsCanonicalDesktopOperatorLink
}

export type UnlinkGfsDesktopOperatorResult =
  | { unlinked: false; link: null }
  | { unlinked: true; link: GfsDesktopOperatorLink }

export type ReactivateGfsDesktopOperatorResult = {
  reactivated: boolean
  link: GfsDesktopOperatorLink | null
}
export type GfsDesktopOperatorParentKind = 'desktop_user' | 'control_admin' | 'canonical_admin'

/**
 * Lifecycle callers name their principal explicitly.  The actor IDs are
 * deliberately separate so a UUID is never reinterpreted as another kind.
 */
export type GfsDesktopOperatorLifecycleActor =
  | { kind: 'control_admin'; controlAdminId: string }
  | { kind: 'platform_user'; desktopUserId: string }

/** Who can end a link because one of its parents ends. */
export type GfsDesktopOperatorRetirementActor =
  | GfsDesktopOperatorLifecycleActor
  | GfsDesktopOperatorCanonicalAdmin

type TransactionRunner = <T>(work: (db: DbClient) => Promise<T>) => Promise<T>

/**
 * Keep the singleton import-safe for callers that mock only the read-side DB
 * pool. The production transaction primitive remains `db.withTransaction`;
 * resolving it only when a link mutation is actually requested avoids making
 * unrelated route modules provide a transaction mock merely by importing the
 * directory barrel.
 */
const defaultTransaction: TransactionRunner = async work => {
  const { withTransaction } = await import('../db.js')
  return withTransaction(work)
}

const defaultReadDb: Pick<DbClient, 'query'> = {
  query: (text, values) => import('../db.js').then(({ pool }) => pool.query(text, values)),
}

type GfsDesktopOperatorLinkServiceDependencies = {
  transaction: TransactionRunner
  readDb: Pick<DbClient, 'query'>
  appendPermissionEvents: typeof appendControlApiPermissionEventsInTransaction
}

type StoredLinkRow = {
  id?: unknown
  lineage_id?: unknown
  generation?: unknown
  predecessor_id?: unknown
  row_version?: unknown
  state?: unknown
  revoked_at?: unknown
  revocation_reason?: unknown
  user_id: unknown
  control_admin_id: unknown
  canonical_admin_user_id?: unknown
  of_parent?: unknown
  source: unknown
  created_at: unknown
  desktop_user_lifecycle_state?: unknown
  desktop_user_lifecycle_version?: unknown
  control_admin_session_version?: unknown
}

function requireRowVersion(value: unknown, field = 'rowVersion'): number {
  const normalized =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value)
        : Number.NaN
  if (!Number.isSafeInteger(normalized) || normalized < 1) {
    throw new GfsDesktopOperatorLinkError('invalid_input', `${field} must be a positive integer`)
  }
  return normalized
}

function requireGeneration(value: unknown): number {
  const normalized =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value)
        : Number.NaN
  if (!Number.isSafeInteger(normalized) || normalized < 0) {
    throw new GfsDesktopOperatorLinkError('malformed_link', 'parent generation is malformed')
  }
  return normalized
}

function requireReason(value: unknown): string {
  const reason = String(value || '').trim()
  if (!reason || reason.length > 512) {
    throw new GfsDesktopOperatorLinkError(
      'invalid_input',
      'reason is required and must be at most 512 characters'
    )
  }
  return reason
}

const PARENT_COLUMNS: Record<GfsDesktopOperatorParentKind, string> = {
  desktop_user: 'user_id',
  control_admin: 'control_admin_id',
  canonical_admin: 'canonical_admin_user_id',
}

type ResolvedLinkRow = StoredLinkRow & {
  desktop_user_exists?: unknown
  desktop_user_lifecycle_state?: unknown
  desktop_user_lifecycle_version?: unknown
  control_admin_exists?: unknown
  control_admin_status?: unknown
  control_admin_session_version?: unknown
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function requireUuid(value: string, field: string): string {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
  if (!UUID_PATTERN.test(normalized)) {
    throw new GfsDesktopOperatorLinkError('invalid_input', `${field} must be a UUID`)
  }
  return normalized
}

function requireCanonicalParent(
  parent: GfsDesktopOperatorCanonicalParent
): GfsDesktopOperatorCanonicalParent {
  const { generation } = parent
  if (typeof generation !== 'string' || !/^[1-9]\d{0,18}$/.test(generation)) {
    throw new GfsDesktopOperatorLinkError(
      'invalid_input',
      'parent.generation must be a positive integer in decimal digits'
    )
  }
  return {
    kind: 'canonical_admin',
    userId: requireUuid(parent.userId, 'parent.userId'),
    generation,
  }
}

function requireRetirementActor(
  input: GfsDesktopOperatorRetirementActor
): GfsDesktopOperatorRetirementActor {
  if (!input || typeof input !== 'object') {
    throw new GfsDesktopOperatorLinkError('invalid_input', 'actor is required')
  }
  if (input.kind === 'control_admin') {
    return {
      kind: 'control_admin',
      controlAdminId: requireUuid(input.controlAdminId, 'actor.controlAdminId'),
    }
  }
  if (input.kind === 'platform_user') {
    return {
      kind: 'platform_user',
      desktopUserId: requireUuid(input.desktopUserId, 'actor.desktopUserId'),
    }
  }
  if (input.kind === 'canonical_admin') {
    return { kind: 'canonical_admin', userId: requireUuid(input.userId, 'actor.userId') }
  }
  throw new GfsDesktopOperatorLinkError('invalid_input', 'actor kind is not supported')
}

/** The actor as the event of a change names them. */
function eventOperator(actor: GfsDesktopOperatorRetirementActor) {
  switch (actor.kind) {
    case 'canonical_admin':
      return { operatorSub: { namespace: actor.kind, id: actor.userId } }
    case 'control_admin':
      return { operatorSub: actor.controlAdminId, operatorKind: actor.kind }
    case 'platform_user':
      return { operatorSub: actor.desktopUserId, operatorKind: actor.kind }
  }
}

function actorDetail(actor: GfsDesktopOperatorRetirementActor): string[] {
  switch (actor.kind) {
    case 'canonical_admin':
      return [`actor_type:${actor.kind}`, `actor_canonical_admin_user_id:${actor.userId}`]
    case 'control_admin':
      return [`actor_type:${actor.kind}`, `actor_control_admin_id:${actor.controlAdminId}`]
    case 'platform_user':
      return [`actor_type:${actor.kind}`, `actor_desktop_user_id:${actor.desktopUserId}`]
  }
}

function isLinkSource(value: unknown): value is GfsDesktopOperatorLinkSource {
  return (
    typeof value === 'string' &&
    (GFS_DESKTOP_OPERATOR_LINK_SOURCES as readonly string[]).includes(value)
  )
}

function requireSource(value: unknown): GfsDesktopOperatorLinkSource {
  if (!isLinkSource(value)) {
    throw new GfsDesktopOperatorLinkError(
      'invalid_input',
      'source is not a supported GFS Desktop operator-link source'
    )
  }
  return value
}

/** A link of any kind. At least one of the two administrators is there. */
type StoredLink = Omit<GfsDesktopOperatorLink, 'controlAdminId'> & {
  controlAdminId: string | null
  canonicalAdminUserId: string | null
}

function readStoredLink(row: unknown): StoredLink {
  if (!row || typeof row !== 'object') {
    throw new GfsDesktopOperatorLinkError('malformed_link', 'operator-link row is malformed')
  }
  const stored = row as StoredLinkRow
  const desktopUserId =
    typeof stored.user_id === 'string' && UUID_PATTERN.test(stored.user_id)
      ? stored.user_id.toLowerCase()
      : null
  const controlAdminId =
    typeof stored.control_admin_id === 'string' && UUID_PATTERN.test(stored.control_admin_id)
      ? stored.control_admin_id.toLowerCase()
      : null
  const canonicalAdminUserId =
    stored.canonical_admin_user_id === undefined || stored.canonical_admin_user_id === null
      ? null
      : requireUuid(String(stored.canonical_admin_user_id), 'canonicalAdminUserId')
  const createdAt = stored.created_at instanceof Date ? stored.created_at : null
  if (
    !desktopUserId ||
    !(controlAdminId || canonicalAdminUserId) ||
    !isLinkSource(stored.source) ||
    !createdAt ||
    !Number.isFinite(createdAt.getTime())
  ) {
    throw new GfsDesktopOperatorLinkError('malformed_link', 'operator-link row is malformed')
  }
  const id =
    stored.id === undefined || stored.id === null ? undefined : requireUuid(String(stored.id), 'id')
  const lineageId =
    stored.lineage_id === undefined || stored.lineage_id === null
      ? undefined
      : requireUuid(String(stored.lineage_id), 'lineageId')
  const predecessorId =
    stored.predecessor_id === undefined || stored.predecessor_id === null
      ? null
      : requireUuid(String(stored.predecessor_id), 'predecessorId')
  const generation =
    stored.generation === undefined || stored.generation === null
      ? undefined
      : requireRowVersion(stored.generation)
  const rowVersion =
    stored.row_version === undefined || stored.row_version === null
      ? undefined
      : requireRowVersion(stored.row_version)
  const state = stored.state === undefined || stored.state === null ? undefined : stored.state
  if (state !== undefined && state !== 'active' && state !== 'revoked') {
    throw new GfsDesktopOperatorLinkError('malformed_link', 'operator-link state is malformed')
  }
  const revokedAt =
    stored.revoked_at === undefined || stored.revoked_at === null
      ? null
      : stored.revoked_at instanceof Date
        ? stored.revoked_at
        : null
  if (stored.revoked_at !== undefined && stored.revoked_at !== null && !revokedAt) {
    throw new GfsDesktopOperatorLinkError(
      'malformed_link',
      'operator-link revocation timestamp is malformed'
    )
  }
  const desktopUserGeneration =
    stored.desktop_user_lifecycle_version === undefined ||
    stored.desktop_user_lifecycle_version === null
      ? undefined
      : requireGeneration(stored.desktop_user_lifecycle_version)
  const controlAdminGeneration =
    stored.control_admin_session_version === undefined ||
    stored.control_admin_session_version === null
      ? undefined
      : requireGeneration(stored.control_admin_session_version)
  return {
    ...(id ? { id } : {}),
    ...(lineageId ? { lineageId } : {}),
    ...(generation === undefined ? {} : { generation }),
    ...(stored.predecessor_id === undefined ? {} : { predecessorId }),
    desktopUserId,
    controlAdminId,
    canonicalAdminUserId,
    source: stored.source,
    ...(desktopUserGeneration === undefined ? {} : { desktopUserGeneration }),
    ...(controlAdminGeneration === undefined ? {} : { controlAdminGeneration }),
    ...(state === undefined ? {} : { state }),
    ...(rowVersion === undefined ? {} : { rowVersion }),
    createdAt,
    ...(stored.revoked_at === undefined ? {} : { revokedAt }),
    ...(stored.revocation_reason === undefined
      ? {}
      : { revocationReason: stored.revocation_reason as string | null }),
  }
}

function mapStoredLink(row: unknown): GfsDesktopOperatorLink {
  const { controlAdminId, canonicalAdminUserId: _, ...link } = readStoredLink(row)
  if (!controlAdminId) {
    throw new GfsDesktopOperatorLinkError('malformed_link', 'operator-link row is malformed')
  }
  return { ...link, controlAdminId }
}

function requireMemberLink(link: StoredLink): GfsMemberDesktopOperatorLink {
  const { id, lineageId, generation, rowVersion, state } = link
  if (!id || !lineageId || !generation || !rowVersion || !state) {
    throw new GfsDesktopOperatorLinkError('malformed_link', 'operator-link row is malformed')
  }
  return {
    id,
    lineageId,
    generation,
    predecessorId: link.predecessorId ?? null,
    desktopUserId: link.desktopUserId,
    canonicalAdminUserId: link.canonicalAdminUserId,
    controlAdminId: link.controlAdminId,
    source: link.source,
    state,
    rowVersion,
    createdAt: link.createdAt,
    revokedAt: link.revokedAt ?? null,
    revocationReason: link.revocationReason ?? null,
  }
}

function requireCanonicalLink(link: StoredLink): GfsCanonicalDesktopOperatorLink {
  const { canonicalAdminUserId, ...rest } = requireMemberLink(link)
  if (!canonicalAdminUserId) {
    throw new GfsDesktopOperatorLinkError('malformed_link', 'operator-link row is malformed')
  }
  return { ...rest, canonicalAdminUserId }
}

/** The administrators of a link, as its events name them. */
function parentDetail(link: LinkInEvent): string[] {
  return [
    ...(link.controlAdminId ? [`control_admin_id:${link.controlAdminId}`] : []),
    ...(link.canonicalAdminUserId ? [`canonical_admin_user_id:${link.canonicalAdminUserId}`] : []),
  ]
}

type LinkInEvent = Omit<StoredLink, 'canonicalAdminUserId'> & {
  canonicalAdminUserId?: string | null
}

function lifecycleChange(
  action: 'grant' | 'revoke',
  link: LinkInEvent,
  reason?: string,
  lifecycleEvent?: 'link.created' | 'link.revoked' | 'link.reactivated' | 'parent.retired',
  actor?: GfsDesktopOperatorRetirementActor
): ControlApiPermissionChange {
  // An adopted link keeps the reference that its earlier events have.
  const parentRef = link.controlAdminId ?? `canonical_admin:${link.canonicalAdminUserId}`
  return {
    action,
    resourceClass: 'gfs_desktop_operator_link',
    resourceRef: `gfs_desktop_operator_link:${link.desktopUserId}:${parentRef}`,
    subject: { kind: 'user', id: link.desktopUserId },
    sourceAuditRef: `gfs_desktop_operator_link_source:${link.source}`,
    status: action === 'grant' ? 'linked' : 'unlinked',
    detailRef: [
      lifecycleEvent ? `event:${lifecycleEvent}` : null,
      `desktop_user_id:${link.desktopUserId}`,
      ...parentDetail(link),
      `source:${link.source}`,
      link.lineageId ? `lineage_id:${link.lineageId}` : null,
      link.generation === undefined ? null : `generation:${link.generation}`,
      link.predecessorId ? `predecessor_id:${link.predecessorId}` : null,
      ...(actor ? actorDetail(actor) : []),
      reason ? `reason:${reason}` : null,
    ]
      .filter(Boolean)
      .join(';'),
  }
}

function mapActiveResolvedLink(
  row: ResolvedLinkRow,
  expected: { desktopUserId?: string; controlAdminId?: string }
): GfsDesktopOperatorLink {
  const link = mapStoredLink(row)
  if (
    (expected.desktopUserId && link.desktopUserId !== expected.desktopUserId) ||
    (expected.controlAdminId && link.controlAdminId !== expected.controlAdminId)
  ) {
    throw new GfsDesktopOperatorLinkError(
      'malformed_link',
      'operator-link lookup returned a different identity'
    )
  }
  if (row.desktop_user_exists !== true) {
    throw new GfsDesktopOperatorLinkError(
      'malformed_link',
      'operator link references a missing Desktop user'
    )
  }
  if (row.desktop_user_lifecycle_state !== 'active') {
    throw new GfsDesktopOperatorLinkError(
      'desktop_user_retired',
      'linked Desktop user is not active'
    )
  }
  if (row.control_admin_exists !== true) {
    throw new GfsDesktopOperatorLinkError(
      'control_admin_not_found',
      'operator link references a missing Control Admin'
    )
  }
  if (row.control_admin_status !== 'active') {
    throw new GfsDesktopOperatorLinkError(
      'control_admin_inactive',
      'linked Control Admin is not active'
    )
  }
  return link
}

const LINK_COLUMNS = `id::text AS id, lineage_id::text AS lineage_id, generation,
              predecessor_id::text AS predecessor_id, state, row_version,
              revoked_at, revocation_reason, user_id::text AS user_id,
              control_admin_id::text AS control_admin_id,
              canonical_admin_user_id::text AS canonical_admin_user_id, source, created_at`

/**
 * SQL: whether a link is one of the member `parent`. A link that names a member is theirs
 * alone. One that names only an old account is a link of whoever that account
 * became. The mapping shows whose history it is. It makes nobody a parent.
 */
const ofParent = (parent: string) => `(canonical_admin_user_id = ${parent}
          OR (canonical_admin_user_id IS NULL
              AND control_admin_id = (
                SELECT legacy_admin_id FROM identity_admin_mappings WHERE user_id = ${parent})))`
const OF_PARENT = ofParent('$1::uuid')

/** An active link comes first. The generation counts for each lineage by itself. */
const CURRENT_LINK_FIRST = `(state = 'active') DESC, created_at DESC, generation DESC, id`

type LockedLink = StoredLink & { ofParent: boolean }

/**
 * Locks links in one order for everybody. The people have to be locked before.
 * In `where`, $1 is the parent and $2 the Desktop user.
 */
async function lockLinks(
  db: DbClient,
  where: string,
  values: [parentUserId: string, desktopUserId: string, ...more: unknown[]]
): Promise<LockedLink[]> {
  const { rows } = await db.query(
    `SELECT ${LINK_COLUMNS}, ${OF_PARENT} AS of_parent
         FROM gfs_desktop_operator_links
        WHERE ${where}
        ORDER BY lineage_id, generation
        FOR UPDATE`,
    values
  )
  return rows.map(row => ({
    ...readStoredLink(row),
    ofParent: (row as StoredLinkRow).of_parent === true,
  }))
}

/** Which side of a new link one of the active links already has, or null. */
function takenSide(
  active: LockedLink[],
  desktopUserId: string
): GfsDesktopOperatorLinkConflictIdentity | null {
  const desktopUser = active.some(link => link.desktopUserId === desktopUserId)
  const parent = active.some(link => link.ofParent)
  if (desktopUser && parent) return 'both'
  if (desktopUser) return 'desktop_user'
  return parent ? 'canonical_admin' : null
}

/**
 * Both have to be locked, so that this stays true until the transaction ends.
 * The generation comes first: whoever decided before a demotion is told that
 * something has changed, no matter what the person is now.
 */
async function requireActivePeople(
  db: DbClient,
  parent: GfsDesktopOperatorCanonicalParent,
  desktopUserId: string
): Promise<void> {
  const { rows } = await db.query(
    `SELECT id::text AS id, lifecycle_state, is_administrator,
              admin_authority_generation::text AS generation
         FROM users
        WHERE id = ANY($1::uuid[])`,
    [[parent.userId, desktopUserId]]
  )
  type Person = {
    id: string
    lifecycle_state: string
    is_administrator: boolean
    generation: string
  }
  const people = new Map((rows as Person[]).map(person => [person.id, person]))
  const admin = people.get(parent.userId)
  if (!admin) {
    throw new GfsDesktopOperatorLinkError(
      'canonical_admin_not_found',
      'administrator does not exist'
    )
  }
  if (admin.generation !== parent.generation) {
    throw new GfsDesktopOperatorLinkError(
      'link_conflict',
      'the administration of this person has changed'
    )
  }
  if (admin.is_administrator !== true || admin.lifecycle_state !== 'active') {
    throw new GfsDesktopOperatorLinkError(
      'canonical_admin_inactive',
      'this person is not an active administrator'
    )
  }
  const desktopUser = people.get(desktopUserId)
  if (!desktopUser) {
    throw new GfsDesktopOperatorLinkError('desktop_user_not_found', 'Desktop user does not exist')
  }
  if (desktopUser.lifecycle_state !== 'active') {
    throw new GfsDesktopOperatorLinkError(
      'desktop_user_retired',
      'retired Desktop users cannot receive an operator link'
    )
  }
}

const ACTIVE_LINK_KEYS: Record<string, GfsDesktopOperatorLinkConflictIdentity> = {
  gfs_desktop_operator_links_active_user_key: 'desktop_user',
  gfs_desktop_operator_links_active_canonical_admin_key: 'canonical_admin',
}

/** Stores the ids of member accounts only. A successor names its predecessor. */
async function insertCanonicalLink(
  db: DbClient,
  link: {
    predecessor: GfsMemberDesktopOperatorLink | null
    desktopUserId: string
    parentUserId: string
    creatorUserId: string
    source: GfsDesktopOperatorLinkSource
  }
): Promise<GfsCanonicalDesktopOperatorLink> {
  const { predecessor } = link
  try {
    const { rows } = await db.query(
      `INSERT INTO gfs_desktop_operator_links
           (id, lineage_id, generation, predecessor_id, user_id, canonical_admin_user_id, state,
            source, created_by_canonical_admin_user_id, row_version)
         VALUES (gen_random_uuid(), COALESCE($1::uuid, gen_random_uuid()), $2, $3::uuid, $4::uuid,
                 $5::uuid, 'active', $6, $7::uuid, 1)
         RETURNING ${LINK_COLUMNS}`,
      [
        predecessor?.lineageId ?? null,
        (predecessor?.generation ?? 0) + 1,
        predecessor?.id ?? null,
        link.desktopUserId,
        link.parentUserId,
        link.source,
        link.creatorUserId,
      ]
    )
    return requireCanonicalLink(readStoredLink(rows[0]))
  } catch (error) {
    // The locks keep out everybody who takes them. The indexes keep out the rest.
    const { code, constraint } = error as { code?: unknown; constraint?: unknown }
    if (code !== '23505') throw error
    throw new GfsDesktopOperatorLinkError(
      'link_conflict',
      'operator-link was changed by another request',
      { cause: error, conflictIdentity: ACTIVE_LINK_KEYS[String(constraint)] }
    )
  }
}

/** Writes who ended the link, when and why, and nothing else of the row. */
async function revokeByCanonicalAdmin(
  db: DbClient,
  link: { id?: string; rowVersion?: number },
  userId: string,
  reason: string
): Promise<StoredLink> {
  const { rows } = await db.query(
    `UPDATE gfs_desktop_operator_links
          SET state = 'revoked',
              revoked_at = NOW(),
              revoked_by_type = 'canonical_admin',
              revoked_by_canonical_admin_user_id = $3::uuid,
              revocation_reason = $4,
              row_version = row_version + 1
        WHERE id = $1::uuid AND state = 'active' AND row_version = $2
        RETURNING ${LINK_COLUMNS}`,
    [link.id, link.rowVersion, userId, reason]
  )
  if (rows.length !== 1) {
    throw new GfsDesktopOperatorLinkError(
      'link_conflict',
      'operator-link was changed by another request'
    )
  }
  return readStoredLink(rows[0])
}

/**
 * Owns the persisted one-to-one GFS Desktop operator-link lifecycle.
 *
 * The parent of a link is an old administrator account or a member account that
 * administers. The input says which: a member account comes as `parent`, with the
 * proof of the administrator who acts. Nothing looks an id up to find out.
 *
 * Link mutations are serialized by locking both exact identity rows before the
 * relationship is rechecked. For member accounts lockPrincipals does that, for
 * the administrator who acts too. Lifecycle events share the transaction of the
 * mutation, so a missing event can never leave behind a committed current-state
 * link.
 */
export class GfsDesktopOperatorLinkService {
  private readonly dependencies: GfsDesktopOperatorLinkServiceDependencies

  constructor(dependencies: Partial<GfsDesktopOperatorLinkServiceDependencies> = {}) {
    this.dependencies = {
      transaction: dependencies.transaction ?? defaultTransaction,
      readDb: dependencies.readDb ?? defaultReadDb,
      appendPermissionEvents:
        dependencies.appendPermissionEvents ?? appendControlApiPermissionEventsInTransaction,
    }
  }

  async link(input: LinkGfsDesktopOperatorInput): Promise<LinkGfsDesktopOperatorResult>
  async link(
    input: LinkCanonicalGfsDesktopOperatorInput & { proof: CanonicalAdminProof }
  ): Promise<LinkCanonicalGfsDesktopOperatorResult>
  async link(
    input:
      | LinkGfsDesktopOperatorInput
      | (LinkCanonicalGfsDesktopOperatorInput & { proof: CanonicalAdminProof })
  ): Promise<LinkGfsDesktopOperatorResult | LinkCanonicalGfsDesktopOperatorResult> {
    if (!('parent' in input)) {
      return this.dependencies.transaction(db => this.linkInTransaction(db, input))
    }
    const { proof } = input
    const wanted = {
      ...input,
      parent: requireCanonicalParent(input.parent),
      desktopUserId: requireUuid(input.desktopUserId, 'desktopUserId'),
    }
    return withProtectedAdmin(
      proof,
      { population: false, userIds: [wanted.parent.userId, wanted.desktopUserId] },
      db => this.createCanonicalLink(db, wanted, proof.userId)
    )
  }

  /**
   * Caller-owned transaction seam used by initial Desktop provisioning.
   *
   * With a member account as parent, this locks the people itself. The caller
   * must not have locked other users before, or has to have locked these with
   * lockPrincipals. It also answers for `actor`: there is no proof here, because
   * whoever sets up a deployment has no session yet.
   */
  async linkInTransaction(
    db: DbClient,
    input: LinkGfsDesktopOperatorInput
  ): Promise<LinkGfsDesktopOperatorResult>
  async linkInTransaction(
    db: DbTransactionClient,
    input: LinkCanonicalGfsDesktopOperatorInput & { actor: GfsDesktopOperatorCanonicalAdmin }
  ): Promise<LinkCanonicalGfsDesktopOperatorResult>
  async linkInTransaction(
    db: DbClient | DbTransactionClient,
    input:
      | LinkGfsDesktopOperatorInput
      | (LinkCanonicalGfsDesktopOperatorInput & { actor: GfsDesktopOperatorCanonicalAdmin })
  ): Promise<LinkGfsDesktopOperatorResult | LinkCanonicalGfsDesktopOperatorResult> {
    if ('parent' in input) {
      const parent = requireCanonicalParent(input.parent)
      const desktopUserId = requireUuid(input.desktopUserId, 'desktopUserId')
      const actorId = requireUuid(input.actor.userId, 'actor.userId')
      await lockPrincipals(
        db as DbTransactionClient,
        { population: false, userIds: [parent.userId, desktopUserId] },
        actorId
      )
      return this.createCanonicalLink(db, { ...input, parent, desktopUserId }, actorId)
    }
    const desktopUserId = requireUuid(input.desktopUserId, 'desktopUserId')
    const controlAdminId = requireUuid(input.controlAdminId, 'controlAdminId')
    const operatorSub = requireUuid(input.operatorSub, 'operatorSub')
    const source = requireSource(input.source)

    const user = await db.query(
      `SELECT id::text AS id, lifecycle_state
         FROM users
        WHERE id = $1::uuid
        FOR UPDATE`,
      [desktopUserId]
    )
    if (user.rows.length !== 1) {
      throw new GfsDesktopOperatorLinkError('desktop_user_not_found', 'Desktop user does not exist')
    }
    if ((user.rows[0] as { lifecycle_state?: unknown }).lifecycle_state === 'retired') {
      throw new GfsDesktopOperatorLinkError(
        'desktop_user_retired',
        'retired Desktop users cannot receive an operator link'
      )
    }

    const admin = await db.query(
      `SELECT id::text AS id, status
         FROM control_admin_users
        WHERE id = $1::uuid
        FOR UPDATE`,
      [controlAdminId]
    )
    if (admin.rows.length !== 1) {
      throw new GfsDesktopOperatorLinkError(
        'control_admin_not_found',
        'Control Admin does not exist'
      )
    }
    const adminStatus = (admin.rows[0] as { status?: unknown }).status
    if (adminStatus !== 'active') {
      throw new GfsDesktopOperatorLinkError('control_admin_inactive', 'Control Admin is not active')
    }

    const current = await db.query(
      `SELECT id::text AS id, lineage_id::text AS lineage_id, generation,
              predecessor_id::text AS predecessor_id, state, row_version,
              revoked_at, revocation_reason,
              user_id::text AS user_id,
              control_admin_id::text AS control_admin_id,
              source,
              created_at
        FROM gfs_desktop_operator_links
        WHERE (user_id = $1::uuid
           OR control_admin_id = $2::uuid)
        ORDER BY user_id::text, control_admin_id::text
        FOR UPDATE`,
      [desktopUserId, controlAdminId]
    )
    const links = current.rows.map(mapStoredLink)
    const activeLinks = links.filter(link => link.state === undefined || link.state === 'active')
    const revokedLinks = links.filter(link => link.state === 'revoked')
    const exact = activeLinks.find(
      link => link.desktopUserId === desktopUserId && link.controlAdminId === controlAdminId
    )
    if (exact && activeLinks.length === 1) return { created: false, link: exact }
    if (exact || activeLinks.length > 2) {
      throw new GfsDesktopOperatorLinkError(
        'malformed_link',
        'operator-link uniqueness invariant is violated'
      )
    }

    const desktopUserConflict = activeLinks.some(link => link.desktopUserId === desktopUserId)
    const controlAdminConflict = activeLinks.some(link => link.controlAdminId === controlAdminId)
    if (desktopUserConflict || controlAdminConflict) {
      const conflictIdentity: GfsDesktopOperatorLinkConflictIdentity =
        desktopUserConflict && controlAdminConflict
          ? 'both'
          : desktopUserConflict
            ? 'desktop_user'
            : 'control_admin'
      throw new GfsDesktopOperatorLinkError(
        'link_conflict',
        'GFS Desktop operator link conflicts with an existing identity assignment',
        { conflictIdentity }
      )
    }
    if (revokedLinks.length > 0) {
      throw new GfsDesktopOperatorLinkError(
        'link_conflict',
        'GFS Desktop operator-link history already exists; use explicit reactivation'
      )
    }

    const inserted = await db.query(
      `INSERT INTO gfs_desktop_operator_links(id, lineage_id, generation, user_id, control_admin_id, state, source, created_by, row_version)
       VALUES(gen_random_uuid(), gen_random_uuid(), 1, $1::uuid, $2::uuid, 'active', $3, $4::uuid, 1)
       RETURNING id::text AS id, lineage_id::text AS lineage_id, generation,
                 state, row_version,
                 user_id::text AS user_id,
                 control_admin_id::text AS control_admin_id,
                 source,
                 created_at`,
      [desktopUserId, controlAdminId, source, operatorSub]
    )
    if (inserted.rows.length !== 1) {
      throw new GfsDesktopOperatorLinkError(
        'malformed_link',
        'operator-link insert did not return exactly one row'
      )
    }
    const link = mapStoredLink(inserted.rows[0])
    await this.dependencies.appendPermissionEvents(db, {
      operatorSub,
      operatorKind: 'control_admin',
      requestId: input.requestId,
      changes: [lifecycleChange('grant', link, undefined, 'link.created')],
    })
    return { created: true, link }
  }

  /** The parent, the Desktop user and the administrator who acts have to be locked. */
  private async createCanonicalLink(
    db: DbClient,
    input: LinkCanonicalGfsDesktopOperatorInput,
    creatorUserId: string
  ): Promise<LinkCanonicalGfsDesktopOperatorResult> {
    const { parent, desktopUserId } = input
    const source = requireSource(input.source)
    await requireActivePeople(db, parent, desktopUserId)
    const stored = await lockLinks(db, `${OF_PARENT} OR user_id = $2::uuid`, [
      parent.userId,
      desktopUserId,
    ])
    const active = stored.filter(link => link.state === 'active')
    const exact = active.find(
      link => link.desktopUserId === desktopUserId && link.canonicalAdminUserId === parent.userId
    )
    if (exact) return { created: false, link: requireCanonicalLink(exact) }
    const conflictIdentity = takenSide(active, desktopUserId)
    if (conflictIdentity) {
      throw new GfsDesktopOperatorLinkError(
        'link_conflict',
        'GFS Desktop operator link conflicts with an existing identity assignment',
        { conflictIdentity }
      )
    }
    if (stored.length > 0) {
      throw new GfsDesktopOperatorLinkError(
        'link_conflict',
        'GFS Desktop operator-link history already exists; use explicit reactivation'
      )
    }

    const link = await insertCanonicalLink(db, {
      predecessor: null,
      desktopUserId,
      parentUserId: parent.userId,
      creatorUserId,
      source,
    })
    await this.dependencies.appendPermissionEvents(db, {
      ...eventOperator({ kind: 'canonical_admin', userId: creatorUserId }),
      requestId: input.requestId,
      changes: [lifecycleChange('grant', link, undefined, 'link.created')],
    })
    return { created: true, link }
  }

  async unlink(input: UnlinkGfsDesktopOperatorInput): Promise<UnlinkGfsDesktopOperatorResult>
  async unlink(
    input: UnlinkCanonicalGfsDesktopOperatorInput
  ): Promise<UnlinkCanonicalGfsDesktopOperatorResult>
  async unlink(
    input: UnlinkGfsDesktopOperatorInput | UnlinkCanonicalGfsDesktopOperatorInput
  ): Promise<UnlinkGfsDesktopOperatorResult | UnlinkCanonicalGfsDesktopOperatorResult> {
    if ('parent' in input) return this.unlinkCanonical(input)
    const desktopUserId = requireUuid(input.desktopUserId, 'desktopUserId')
    const controlAdminId = requireUuid(input.controlAdminId, 'controlAdminId')
    const operatorSub = requireUuid(input.operatorSub, 'operatorSub')

    return this.dependencies.transaction(async db => {
      const current = await db.query(
        `SELECT id::text AS id, lineage_id::text AS lineage_id, generation,
                predecessor_id::text AS predecessor_id, state, row_version,
                revoked_at, revocation_reason,
                user_id::text AS user_id,
                control_admin_id::text AS control_admin_id,
                source,
                created_at
           FROM gfs_desktop_operator_links
          WHERE (user_id = $1::uuid
             OR control_admin_id = $2::uuid)
            AND state = 'active'
          ORDER BY user_id::text, control_admin_id::text
          FOR UPDATE`,
        [desktopUserId, controlAdminId]
      )
      if (current.rows.length === 0) return { unlinked: false as const, link: null }

      const links = current.rows.map(mapStoredLink)
      const exact = links.find(
        link => link.desktopUserId === desktopUserId && link.controlAdminId === controlAdminId
      )
      if (!exact || links.length !== 1) {
        throw new GfsDesktopOperatorLinkError(
          'link_conflict',
          'requested GFS Desktop operator pair does not match current linkage',
          {
            conflictIdentity:
              links.some(link => link.desktopUserId === desktopUserId) &&
              links.some(link => link.controlAdminId === controlAdminId)
                ? 'both'
                : links.some(link => link.desktopUserId === desktopUserId)
                  ? 'desktop_user'
                  : 'control_admin',
          }
        )
      }

      const rowVersion =
        input.rowVersion === undefined
          ? exact.rowVersion === undefined
            ? 1
            : exact.rowVersion
          : requireRowVersion(input.rowVersion)
      const reason = input.reason === undefined ? 'operator_revoked' : requireReason(input.reason)
      // Evidence is appended before the immutable generation is revoked. Both
      // operations still commit atomically because they share this transaction.
      await this.dependencies.appendPermissionEvents(db, {
        operatorSub,
        operatorKind: 'control_admin',
        requestId: input.requestId,
        changes: [lifecycleChange('revoke', exact, reason, 'link.revoked')],
      })
      const removed = await db.query(
        `UPDATE gfs_desktop_operator_links
            SET state = 'revoked',
                revoked_at = NOW(),
                revoked_by_type = 'control_admin',
                revoked_by_id = $3::uuid,
                revoked_by_control_admin_id = $3::uuid,
                revoked_by_desktop_user_id = NULL,
                revocation_reason = $4,
                row_version = row_version + 1
          WHERE user_id = $1::uuid
            AND control_admin_id = $2::uuid
            AND state = 'active'
            AND row_version = $5`,
        [desktopUserId, controlAdminId, operatorSub, reason, rowVersion]
      )
      if (removed.rowCount !== 1) {
        throw new GfsDesktopOperatorLinkError(
          'malformed_link',
          'operator-link was changed by another request'
        )
      }
      return {
        unlinked: true as const,
        link: {
          ...exact,
          state: 'revoked' as const,
          rowVersion: rowVersion + 1,
          revokedAt: new Date(),
          revocationReason: reason,
        },
      }
    })
  }

  /**
   * Asks nothing of the parent: ending a link is allowed whatever they are now,
   * and also when it still names only the old account that they were.
   */
  private async unlinkCanonical(
    input: UnlinkCanonicalGfsDesktopOperatorInput
  ): Promise<UnlinkCanonicalGfsDesktopOperatorResult> {
    const { proof } = input
    const desktopUserId = requireUuid(input.desktopUserId, 'desktopUserId')
    const parentUserId = requireUuid(input.parent.userId, 'parent.userId')
    const generation =
      input.generation === undefined ? undefined : requireRowVersion(input.generation, 'generation')
    const rowVersion = requireRowVersion(input.rowVersion)
    const reason = requireReason(input.reason)
    return withProtectedAdmin(
      proof,
      { population: false, userIds: [parentUserId, desktopUserId] },
      async db => {
        const active = await lockLinks(
          db,
          `(${OF_PARENT} OR user_id = $2::uuid) AND state = 'active'`,
          [parentUserId, desktopUserId]
        )
        if (active.length === 0) return { unlinked: false as const, link: null }
        const exact = active.find(link => link.desktopUserId === desktopUserId && link.ofParent)
        if (!exact) {
          throw new GfsDesktopOperatorLinkError(
            'link_conflict',
            'requested GFS Desktop operator pair does not match current linkage',
            { conflictIdentity: takenSide(active, desktopUserId) ?? undefined }
          )
        }
        if (generation !== undefined && generation !== exact.generation) {
          throw new GfsDesktopOperatorLinkError(
            'link_conflict',
            'GFS Desktop operator link has another generation by now'
          )
        }
        const revoked = await revokeByCanonicalAdmin(
          db,
          { id: exact.id, rowVersion },
          proof.userId,
          reason
        )
        await this.dependencies.appendPermissionEvents(db, {
          ...eventOperator({ kind: 'canonical_admin', userId: proof.userId }),
          requestId: input.requestId,
          changes: [lifecycleChange('revoke', exact, reason, 'link.revoked')],
        })
        return { unlinked: true as const, link: requireMemberLink(revoked) }
      }
    )
  }

  /**
   * Reactivation always creates a successor generation; the revoked row is
   * retained as the predecessor and is never modified again.
   */
  async reactivate(
    input: ReactivateGfsDesktopOperatorInput
  ): Promise<ReactivateGfsDesktopOperatorResult>
  async reactivate(
    input: ReactivateCanonicalGfsDesktopOperatorInput
  ): Promise<ReactivateCanonicalGfsDesktopOperatorResult>
  async reactivate(
    input: ReactivateGfsDesktopOperatorInput | ReactivateCanonicalGfsDesktopOperatorInput
  ): Promise<ReactivateGfsDesktopOperatorResult | ReactivateCanonicalGfsDesktopOperatorResult> {
    if ('parent' in input) return this.reactivateCanonical(input)
    const controlAdminId = requireUuid(input.controlAdminId, 'controlAdminId')
    const operatorSub = requireUuid(input.operatorSub, 'operatorSub')
    const rowVersion = requireRowVersion(input.rowVersion)
    const reason = requireReason(input.reason)
    return this.dependencies.transaction(async db => {
      // A replay after a committed reactivation is idempotent. Lock the active
      // row before reading the tombstone so no second successor can be made.
      const active = await db.query(
        `SELECT id::text AS id, lineage_id::text AS lineage_id, generation,
                predecessor_id::text AS predecessor_id, state, row_version,
                user_id::text AS user_id, control_admin_id::text AS control_admin_id,
                source, created_at
           FROM gfs_desktop_operator_links
          WHERE control_admin_id = $1::uuid AND state = 'active'
          LIMIT 1 FOR UPDATE`,
        [controlAdminId]
      )
      if (active.rows.length === 1) {
        const activeLink = mapStoredLink(active.rows[0])
        // A replay is idempotent only when it names the tombstone that
        // produced the currently active successor. A stale request for a
        // different generation must not be silently accepted.
        if (!activeLink.predecessorId) {
          return { reactivated: false, link: activeLink }
        }
        const predecessor = await db.query(
          `SELECT state, row_version
             FROM gfs_desktop_operator_links
            WHERE id = $1::uuid
            FOR UPDATE`,
          [activeLink.predecessorId]
        )
        const predecessorRow = predecessor.rows[0] as
          | { state?: unknown; row_version?: unknown }
          | undefined
        if (
          predecessorRow?.state !== 'revoked' ||
          requireRowVersion(predecessorRow.row_version) !== rowVersion
        ) {
          throw new GfsDesktopOperatorLinkError(
            'link_conflict',
            'operator-link reactivation replay is stale'
          )
        }
        return { reactivated: true, link: activeLink }
      }
      const prior = await db.query(
        `SELECT id::text AS id, lineage_id::text AS lineage_id, generation,
                predecessor_id::text AS predecessor_id, state, row_version, revoked_at,
                revocation_reason, user_id::text AS user_id, control_admin_id::text AS control_admin_id,
                source, created_at
           FROM gfs_desktop_operator_links
          WHERE control_admin_id = $1::uuid AND state = 'revoked'
          ORDER BY generation DESC
          LIMIT 1 FOR UPDATE`,
        [controlAdminId]
      )
      if (prior.rows.length === 0) return { reactivated: false, link: null }
      const previous = prior.rows[0] as StoredLinkRow
      const link = mapStoredLink(previous)
      if (requireRowVersion(previous.row_version) !== rowVersion) {
        throw new GfsDesktopOperatorLinkError(
          'link_conflict',
          'operator-link was changed by another request'
        )
      }
      const predecessorId = requireUuid(String(previous.id || ''), 'predecessorId')
      const lineageId = requireUuid(String(previous.lineage_id || ''), 'lineageId')
      const generation = requireRowVersion(previous.generation) + 1
      const parents = await db.query(
        `SELECT u.id IS NOT NULL AS desktop_user_exists,
                u.lifecycle_state AS desktop_user_lifecycle_state,
                a.status AS control_admin_status
           FROM users u CROSS JOIN control_admin_users a
          WHERE u.id = $1::uuid AND a.id = $2::uuid
          FOR UPDATE`,
        [link.desktopUserId, controlAdminId]
      )
      const parentState = parents.rows[0] as
        | {
            desktop_user_exists?: unknown
            desktop_user_lifecycle_state?: unknown
            control_admin_status?: unknown
          }
        | undefined
      if (parentState?.desktop_user_exists !== true) {
        throw new GfsDesktopOperatorLinkError(
          'desktop_user_not_found',
          'Desktop user does not exist'
        )
      }
      if (parentState.desktop_user_lifecycle_state === 'retired') {
        throw new GfsDesktopOperatorLinkError(
          'desktop_user_retired',
          'retired Desktop users cannot receive an operator link'
        )
      }
      if (parentState.control_admin_status !== 'active') {
        throw new GfsDesktopOperatorLinkError(
          'control_admin_inactive',
          'Control Admin is not active'
        )
      }
      const inserted = await db.query(
        `INSERT INTO gfs_desktop_operator_links
           (id, lineage_id, generation, predecessor_id, user_id, control_admin_id, state, source, created_by, row_version)
         VALUES (gen_random_uuid(), $1::uuid, $2, $3::uuid, $4::uuid, $5::uuid, 'active', 'initial_setup', $6::uuid, 1)
         RETURNING id::text AS id, lineage_id::text AS lineage_id, generation,
                   predecessor_id::text AS predecessor_id, state, row_version,
                   user_id::text AS user_id, control_admin_id::text AS control_admin_id,
                   source, created_at`,
        [lineageId, generation, predecessorId, link.desktopUserId, controlAdminId, operatorSub]
      )
      const successor = mapStoredLink(inserted.rows[0])
      await this.dependencies.appendPermissionEvents(db, {
        operatorSub,
        operatorKind: 'control_admin',
        requestId: input.requestId,
        changes: [lifecycleChange('grant', successor, reason, 'link.reactivated')],
      })
      return { reactivated: true, link: successor }
    })
  }

  /**
   * Gives the revoked link that the administrator saw a successor, if it is still
   * what they saw: the same person with the same administration, and the last link
   * of its lineage. Two lineages can have equal row versions, so the id decides.
   *
   * The revoked link can be one of the old account that the parent was. It stays as
   * it is, and the successor names the member only.
   */
  private async reactivateCanonical(
    input: ReactivateCanonicalGfsDesktopOperatorInput
  ): Promise<ReactivateCanonicalGfsDesktopOperatorResult> {
    const { proof } = input
    const parent = requireCanonicalParent(input.parent)
    const predecessorId = requireUuid(input.predecessorId, 'predecessorId')
    const lineageGeneration = requireRowVersion(input.lineageGeneration, 'lineageGeneration')
    const rowVersion = requireRowVersion(input.rowVersion)
    const reason = requireReason(input.reason)
    const stale = () =>
      new GfsDesktopOperatorLinkError(
        'link_conflict',
        'operator-link is not the one that was confirmed'
      )

    // Only to know whom to lock. A link never changes its lineage or its Desktop
    // user. Everything else is read again under the locks, also whose link it is:
    // an adoption can write a member into it.
    const named = await this.dependencies.readDb.query(
      `SELECT user_id::text AS user_id, lineage_id::text AS lineage_id
         FROM gfs_desktop_operator_links
        WHERE ${OF_PARENT} AND id = $2::uuid`,
      [parent.userId, predecessorId]
    )
    const target = named.rows[0] as { user_id: string; lineage_id: string } | undefined
    if (!target) throw stale()
    const desktopUserId = target.user_id

    return withProtectedAdmin(
      proof,
      { population: false, userIds: [parent.userId, desktopUserId] },
      async db => {
        const stored = await lockLinks(
          db,
          `lineage_id = $3::uuid
           OR ((${OF_PARENT} OR user_id = $2::uuid) AND state = 'active')`,
          [parent.userId, desktopUserId, target.lineage_id]
        )
        const lineage = stored.filter(link => link.lineageId === target.lineage_id)
        const predecessor = lineage.find(
          link =>
            link.id === predecessorId &&
            link.ofParent &&
            link.state === 'revoked' &&
            link.generation === lineageGeneration &&
            link.rowVersion === rowVersion
        )
        if (!predecessor) throw stale()
        const newest = lineage[lineage.length - 1]!
        if (newest !== predecessor) {
          // The same request again, for example after a lost answer. An active link
          // of an old account is no answer to it: nobody has granted that one here.
          if (
            newest.state === 'active' &&
            newest.predecessorId === predecessorId &&
            newest.canonicalAdminUserId === parent.userId
          ) {
            return { reactivated: true as const, link: requireCanonicalLink(newest) }
          }
          throw stale()
        }

        await requireActivePeople(db, parent, desktopUserId)
        const conflictIdentity = takenSide(
          stored.filter(link => link.state === 'active'),
          desktopUserId
        )
        if (conflictIdentity) {
          throw new GfsDesktopOperatorLinkError(
            'link_conflict',
            'GFS Desktop operator link conflicts with an existing identity assignment',
            { conflictIdentity }
          )
        }
        const link = await insertCanonicalLink(db, {
          predecessor: requireMemberLink(predecessor),
          desktopUserId,
          parentUserId: parent.userId,
          creatorUserId: proof.userId,
          source: predecessor.source,
        })
        await this.dependencies.appendPermissionEvents(db, {
          ...eventOperator({ kind: 'canonical_admin', userId: proof.userId }),
          requestId: input.requestId,
          changes: [lifecycleChange('grant', link, reason, 'link.reactivated')],
        })
        return { reactivated: true as const, link }
      }
    )
  }

  /**
   * Shared parent-retirement seam: evidence precedes every tombstone update.
   *
   * It locks the link, but no people. The caller has to hold the locks on the
   * parent and on a member account that acts before it calls this, because people
   * are locked before links everywhere.
   *
   * Whoever is a parent on both sides is retired as both, with one call each. The
   * first ends the link and the second finds it ended, so the link is revoked
   * once, and each call adds that this parent has retired.
   */
  async retireParentInTransaction(
    db: DbClient,
    input: {
      kind: GfsDesktopOperatorParentKind
      parentId: string
      actor: GfsDesktopOperatorRetirementActor
      reason: string
      requestId?: string | null
      /** Reuses the retirement-operation id as the governed audit operation. */
      operationId?: string
      /**
       * The administrator goes on as a member. The evidence says so, and a link that
       * was revoked before gets none: nothing of it ends with the demotion.
       */
      demoted?: boolean
    }
  ): Promise<boolean> {
    const parentId = requireUuid(input.parentId, 'parentId')
    const actor = requireRetirementActor(input.actor)
    const reason = requireReason(input.reason)
    const column = PARENT_COLUMNS[input.kind]
    // An old account acts only while those administer the deployment, and then no
    // link has a member account alone as parent. Its statement stays what it was.
    const oldAccountsOnly = actor.kind === 'control_admin' && input.kind !== 'canonical_admin'
    const rows = await db.query(
      oldAccountsOnly
        ? `SELECT id::text AS id, lineage_id::text AS lineage_id, generation,
              predecessor_id::text AS predecessor_id, state, row_version,
              revoked_at, revocation_reason,
              user_id::text AS user_id, control_admin_id::text AS control_admin_id,
              source, created_at
         FROM gfs_desktop_operator_links
        WHERE ${column} = $1::uuid
        ORDER BY generation DESC
        LIMIT 1 FOR UPDATE`
        : `SELECT ${LINK_COLUMNS}
         FROM gfs_desktop_operator_links
        WHERE ${column} = $1::uuid
        ORDER BY (state = 'active') DESC, generation DESC
        LIMIT 1 FOR UPDATE`,
      [parentId]
    )
    if (rows.rows.length === 0) return false
    const link = readStoredLink(rows.rows[0])
    if (input.demoted && link.state === 'revoked') return true
    const parentEndedChange = {
      action: 'revoke' as const,
      resourceClass: `gfs_desktop_operator_${input.kind}`,
      resourceRef: `${input.kind}:${parentId}`,
      subject:
        input.kind !== 'control_admin'
          ? { kind: 'user' as const, id: parentId }
          : {
              // The 'operator' principal kind carries no id: the canonical ref
              // is the literal 'operator:' everywhere one is disclosed
              // (traceSafeFieldProjection.ts, the db.ts CHECK, append.ts's
              // canonical-prefix check, subjectKey() in routes/gfs/grants.ts,
              // routes/external/gfs.ts:231). The retired control admin's id is
              // still fully recorded in detailRef below.
              kind: 'service' as const,
              id: 'operator:',
              principalKind: 'operator' as const,
            },
      sourceAuditRef: `gfs_desktop_operator_link_source:${link.source}`,
      status: input.demoted ? 'demoted' : 'retired',
      detailRef: [
        input.demoted ? 'event:parent.demoted' : 'event:parent.retired',
        `desktop_user_id:${link.desktopUserId}`,
        ...parentDetail(link),
        `source:${link.source}`,
        ...actorDetail(actor),
        `reason:${reason}`,
      ].join(';'),
    }
    await this.dependencies.appendPermissionEvents(db, {
      ...eventOperator(actor),
      requestId: input.requestId,
      operationId: input.operationId,
      changes:
        link.state === 'revoked'
          ? [parentEndedChange]
          : [lifecycleChange('revoke', link, reason, 'link.revoked', actor), parentEndedChange],
    })

    // A prior Control UI revoke already created the immutable tombstone. The
    // parent can still be retired afterwards; preserve that history and emit
    // only the missing parent.retired evidence without creating a generation.
    if (link.state === 'revoked') return true

    if (actor.kind === 'canonical_admin') {
      await revokeByCanonicalAdmin(db, link, actor.userId, reason)
      return true
    }
    const updated = await db.query(
      `UPDATE gfs_desktop_operator_links
          SET state = 'revoked',
              revoked_at = NOW(),
              revoked_by_type = $2,
              revoked_by_id = $3::uuid,
              revoked_by_control_admin_id = $4::uuid,
              revoked_by_desktop_user_id = $5::uuid,
              revocation_reason = $6,
              row_version = row_version + 1
        WHERE ${column} = $1::uuid AND state = 'active' AND row_version = $7`,
      [
        parentId,
        actor.kind,
        actor.kind === 'control_admin' ? actor.controlAdminId : null,
        actor.kind === 'control_admin' ? actor.controlAdminId : null,
        actor.kind === 'platform_user' ? actor.desktopUserId : null,
        reason,
        link.rowVersion ?? 1,
      ]
    )
    if (updated.rowCount !== 1)
      throw new GfsDesktopOperatorLinkError(
        'link_conflict',
        'parent link changed during retirement'
      )
    return true
  }

  /**
   * Settles every active link when member accounts take over from the old accounts. A
   * link of an old account to the member who that account becomes is adopted: it gets
   * the member as parent and keeps its origin. Every other one ends, because
   * nothing says that its Desktop user may work with the rights of an administrator.
   * That includes a link that already names a member: nobody approved it.
   *
   * The caller has kept everybody else from writing links and people.
   */
  async settleForMemberAccountsInTransaction(
    db: DbClient,
    input: {
      people: { controlAdminId: string; userId: string }[]
      operator: Extract<PermissionOperator, { namespace: 'deployment_operator' }>
    }
  ): Promise<{ adopted: number; revoked: number }> {
    const reason = requireReason(input.operator.reason)
    const people = [
      input.people.map(({ controlAdminId }) => controlAdminId),
      input.people.map(({ userId }) => userId),
    ]
    // First, because a member can be the parent of one active link only.
    const revoked = await db.query(
      `UPDATE gfs_desktop_operator_links AS link
          SET state = 'revoked',
              revoked_at = NOW(),
              revoked_by_type = 'deployment_operator',
              revocation_reason = $3,
              row_version = row_version + 1
        WHERE link.state = 'active'
          AND (link.canonical_admin_user_id IS NOT NULL
               OR NOT EXISTS (
                 SELECT 1
                   FROM unnest($1::uuid[], $2::uuid[]) AS person(control_admin_id, user_id)
                  WHERE person.control_admin_id = link.control_admin_id
                    AND person.user_id = link.user_id))
        RETURNING ${LINK_COLUMNS}`,
      [...people, reason]
    )
    // What is left are the links of these people to themselves.
    const adopted = await db.query(
      `UPDATE gfs_desktop_operator_links AS link
          SET canonical_admin_user_id = link.user_id,
              row_version = row_version + 1
        WHERE link.state = 'active'`
    )
    await this.dependencies.appendPermissionEvents(db, {
      operatorSub: input.operator,
      changes: revoked.rows.map(row =>
        lifecycleChange('revoke', readStoredLink(row), reason, 'link.revoked')
      ),
    })
    return { adopted: adopted.rowCount ?? 0, revoked: revoked.rows.length }
  }

  /**
   * The active link of a Desktop user to an old account. It gives access to files
   * while those administer. A link that names only a member counts as none here.
   */
  async resolveActiveLink(desktopUserIdInput: string): Promise<GfsDesktopOperatorLink | null> {
    const desktopUserId = requireUuid(desktopUserIdInput, 'desktopUserId')
    try {
      const result = await this.dependencies.readDb.query(
        `SELECT links.id::text AS id, links.lineage_id::text AS lineage_id,
                links.generation, links.predecessor_id::text AS predecessor_id,
                links.state, links.row_version, links.revoked_at, links.revocation_reason,
                links.user_id::text AS user_id,
                links.control_admin_id::text AS control_admin_id,
                links.source,
                links.created_at,
                users.id IS NOT NULL AS desktop_user_exists,
                users.lifecycle_state AS desktop_user_lifecycle_state,
                users.lifecycle_version AS desktop_user_lifecycle_version,
                admins.id IS NOT NULL AS control_admin_exists,
                admins.status AS control_admin_status,
                admins.session_version AS control_admin_session_version
           FROM gfs_desktop_operator_links links
           LEFT JOIN users ON users.id = links.user_id
           LEFT JOIN control_admin_users admins ON admins.id = links.control_admin_id
          WHERE links.user_id = $1::uuid
            AND links.state = 'active'`,
        [desktopUserId]
      )
      if (result.rows.length === 0) return null
      if (result.rows.length !== 1) {
        throw new GfsDesktopOperatorLinkError(
          'malformed_link',
          'operator-link uniqueness invariant is violated'
        )
      }

      const row = result.rows[0] as ResolvedLinkRow
      if (row.control_admin_id === null) return null
      return mapActiveResolvedLink(row, { desktopUserId })
    } catch (error) {
      if (error instanceof GfsDesktopOperatorLinkError) throw error
      throw new GfsDesktopOperatorLinkError(
        'resolution_failed',
        'failed to resolve GFS Desktop operator link',
        { cause: error }
      )
    }
  }

  /**
   * The active link of a Desktop user to a member account. It gives access to files
   * once those administer. The old account that an adopted link also names counts
   * for nothing here, and a link that names only one counts as none.
   */
  async resolveActiveMemberLink(desktopUserIdInput: string): Promise<GfsActiveMemberLink | null> {
    const desktopUserId = requireUuid(desktopUserIdInput, 'desktopUserId')
    try {
      const { rows } = await this.dependencies.readDb.query(
        `SELECT links.id::text AS id, links.lineage_id::text AS lineage_id,
                links.generation, links.predecessor_id::text AS predecessor_id,
                links.state, links.row_version, links.revoked_at, links.revocation_reason,
                links.user_id::text AS user_id,
                links.control_admin_id::text AS control_admin_id,
                links.canonical_admin_user_id::text AS canonical_admin_user_id,
                links.source, links.created_at,
                desktop.lifecycle_state AS desktop_user_lifecycle_state,
                desktop.lifecycle_version AS desktop_user_lifecycle_version,
                administrator.lifecycle_state = 'active'
                  AND administrator.is_administrator AS administers,
                administrator.admin_authority_generation::text AS admin_generation
           FROM gfs_desktop_operator_links links
           JOIN users desktop ON desktop.id = links.user_id
           LEFT JOIN users administrator ON administrator.id = links.canonical_admin_user_id
          WHERE links.user_id = $1::uuid
            AND links.state = 'active'`,
        [desktopUserId]
      )
      if (rows.length === 0) return null
      if (rows.length !== 1) {
        throw new GfsDesktopOperatorLinkError(
          'malformed_link',
          'operator-link uniqueness invariant is violated'
        )
      }
      const row = rows[0] as StoredLinkRow & {
        desktop_user_lifecycle_state: string
        administers: boolean | null
        admin_generation: string | null
      }
      const stored = readStoredLink(row)
      if (stored.canonicalAdminUserId === null) return null
      if (row.desktop_user_lifecycle_state !== 'active') {
        throw new GfsDesktopOperatorLinkError(
          'desktop_user_retired',
          'linked Desktop user is not active'
        )
      }
      if (row.administers !== true || !row.admin_generation) {
        throw new GfsDesktopOperatorLinkError(
          'canonical_admin_inactive',
          'the member account of the link does not administer'
        )
      }
      return {
        ...requireCanonicalLink(stored),
        desktopUserGeneration: requireGeneration(row.desktop_user_lifecycle_version),
        adminGeneration: row.admin_generation,
      }
    } catch (error) {
      if (error instanceof GfsDesktopOperatorLinkError) throw error
      throw new GfsDesktopOperatorLinkError(
        'resolution_failed',
        'failed to resolve GFS Desktop operator link',
        { cause: error }
      )
    }
  }

  /**
   * The external-authority boundary checks lifecycle before it can fall back
   * to ordinary user-session authority after a link is revoked.
   */
  async isDesktopUserActive(desktopUserIdInput: string): Promise<boolean> {
    const desktopUserId = requireUuid(desktopUserIdInput, 'desktopUserId')
    try {
      const result = await this.dependencies.readDb.query(
        `SELECT lifecycle_state
           FROM users
          WHERE id = $1::uuid
          LIMIT 1`,
        [desktopUserId]
      )
      return (
        (result.rows[0] as { lifecycle_state?: unknown } | undefined)?.lifecycle_state === 'active'
      )
    } catch (error) {
      if (error instanceof GfsDesktopOperatorLinkError) throw error
      throw new GfsDesktopOperatorLinkError(
        'resolution_failed',
        'failed to resolve Desktop user lifecycle state',
        { cause: error }
      )
    }
  }

  /** Read-only exact-pair seam for the authenticated Control UI revoke surface. */
  async getLinkForControlAdmin(
    controlAdminIdInput: string
  ): Promise<GfsDesktopOperatorLink | null> {
    const controlAdminId = requireUuid(controlAdminIdInput, 'controlAdminId')
    try {
      const result = await this.dependencies.readDb.query(
        `SELECT links.id::text AS id,
                links.lineage_id::text AS lineage_id,
                links.generation,
                links.predecessor_id::text AS predecessor_id,
                links.state,
                links.row_version,
                links.revoked_at,
                links.revocation_reason,
                links.user_id::text AS user_id,
                links.control_admin_id::text AS control_admin_id,
                links.source,
                links.created_at,
                users.id IS NOT NULL AS desktop_user_exists,
                users.lifecycle_state AS desktop_user_lifecycle_state,
                users.lifecycle_version AS desktop_user_lifecycle_version,
                admins.id IS NOT NULL AS control_admin_exists,
                admins.status AS control_admin_status,
                admins.session_version AS control_admin_session_version
           FROM gfs_desktop_operator_links links
          LEFT JOIN users ON users.id = links.user_id
          LEFT JOIN control_admin_users admins ON admins.id = links.control_admin_id
          WHERE links.control_admin_id = $1::uuid
          ORDER BY links.generation DESC
          LIMIT 1`,
        [controlAdminId]
      )
      if (result.rows.length === 0) return null
      if (result.rows.length !== 1) {
        throw new GfsDesktopOperatorLinkError(
          'malformed_link',
          'operator-link uniqueness invariant is violated'
        )
      }
      const row = result.rows[0] as ResolvedLinkRow
      const link = mapStoredLink(row)
      if (link.controlAdminId !== controlAdminId || row.desktop_user_exists !== true) {
        throw new GfsDesktopOperatorLinkError(
          'malformed_link',
          'operator-link lookup returned a malformed identity pair'
        )
      }
      if (row.control_admin_exists !== true) {
        throw new GfsDesktopOperatorLinkError(
          'control_admin_not_found',
          'operator link references a missing Control Admin'
        )
      }
      // Status reads deliberately preserve a structurally valid tombstone for
      // the Control UI. Request-time authority still uses resolveActiveLink(),
      // which rejects every non-active generation or admin.
      return link
    } catch (error) {
      if (error instanceof GfsDesktopOperatorLinkError) throw error
      throw new GfsDesktopOperatorLinkError(
        'resolution_failed',
        'failed to read GFS Desktop operator link for Control Admin',
        { cause: error }
      )
    }
  }

  /**
   * The link of a member account, active or not, with what a reactivation has to
   * repeat. It can be one of the old account that the member was. Null when the id
   * is not an administrator and has no link: the id of an old account is neither,
   * unless a member has the same one.
   *
   * An active link comes first, then the newest. The generation does not say which
   * is newer, because each lineage counts for itself.
   */
  async getLinkForCanonicalAdmin(userIdInput: string): Promise<{
    parentGeneration: string
    link: GfsMemberDesktopOperatorLink | null
  } | null> {
    const userId = requireUuid(userIdInput, 'userId')
    const { rows } = await this.dependencies.readDb.query(
      `SELECT parent.admin_authority_generation::text AS parent_generation,
              parent.is_administrator AND parent.lifecycle_state = 'active' AS administers,
              link.*
         FROM users parent
         LEFT JOIN LATERAL (
           SELECT ${LINK_COLUMNS}
             FROM gfs_desktop_operator_links
            WHERE ${OF_PARENT}
            ORDER BY ${CURRENT_LINK_FIRST}
            LIMIT 1
         ) link ON true
        WHERE parent.id = $1::uuid`,
      [userId]
    )
    const row = rows[0] as
      | (StoredLinkRow & { parent_generation: string; administers: boolean })
      | undefined
    if (!row) return null
    const link = row.id === null ? null : requireMemberLink(readStoredLink(row))
    if (!link && !row.administers) return null
    return { parentGeneration: row.parent_generation, link }
  }

  /** The state of the link of each of these members, as getLinkForCanonicalAdmin finds it. */
  async getLinkStatesOfCanonicalAdmins(
    userIds: readonly string[]
  ): Promise<Map<string, 'active' | 'revoked'>> {
    const { rows } = await this.dependencies.readDb.query(
      `SELECT parent.id::text AS "userId", link.state
         FROM users parent
        CROSS JOIN LATERAL (
           SELECT state
             FROM gfs_desktop_operator_links
            WHERE ${ofParent('parent.id')}
            ORDER BY ${CURRENT_LINK_FIRST}
            LIMIT 1
         ) link
        WHERE parent.id = ANY($1::uuid[])`,
      [userIds]
    )
    return new Map(
      (rows as { userId: string; state: 'active' | 'revoked' }[]).map(({ userId, state }) => [
        userId,
        state,
      ])
    )
  }

  async getActiveRowVersionForControlAdmin(controlAdminIdInput: string): Promise<number | null> {
    const controlAdminId = requireUuid(controlAdminIdInput, 'controlAdminId')
    const result = await this.dependencies.readDb.query(
      `SELECT row_version
         FROM gfs_desktop_operator_links
        WHERE control_admin_id = $1::uuid AND state = 'active'
        LIMIT 1`,
      [controlAdminId]
    )
    if (result.rows.length === 0) return null
    return requireRowVersion((result.rows[0] as { row_version?: unknown }).row_version)
  }
}

export const gfsDesktopOperatorLinkService = new GfsDesktopOperatorLinkService()

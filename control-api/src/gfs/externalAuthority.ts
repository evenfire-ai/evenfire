import type { NextFunction, Request, Response } from 'express'
import {
  type FilesystemActionAuthorityV2,
  type GfsPathBinding,
  type GfsScope,
  signGfsToken,
} from '../auth/gfsToken.js'
import { config } from '../config.js'
import { type DbClient, type DbTransactionClient, pool, withTransaction } from '../db.js'
import type { ExternalSessionAuthentication } from '../services/auth/externalSessionAuthentication.js'
import {
  externalSessionDatabaseFailure,
  isExternalSessionBackendUnavailableError,
} from '../services/auth/sessionDatabaseFailure.js'
import {
  type GfsActiveMemberLink,
  type GfsDesktopOperatorLink,
  GfsDesktopOperatorLinkError,
  gfsDesktopOperatorLinkService,
} from '../services/gfsDesktopOperatorLinkService.js'
import type { AuthorityState } from '../services/identity/authorityMode.js'
import { currentAuthority } from '../services/identity/currentAuthority.js'
import { lockPrincipals } from '../services/identity/principalLocks.js'

export type ExternalGfsUserAuthority = {
  kind: 'user-session'
  desktopUserId: string
  tokenSubject: string
  authGeneration?: number
}

type LinkedAdminAuthority = {
  kind: 'linked-admin'
  desktopUserId: string
  /** The administrator at the other end of the link: a member account with a regime. */
  controlAdminId: string
  tokenSubject: string
  authoritySource: 'linked-admin'
  linkLineageId: string
  linkGeneration: number
  desktopUserGeneration: number
}

/** Linked to an old administrator account. Counts while those administer. */
export type ExternalGfsOldAccountLink = LinkedAdminAuthority & {
  regime?: undefined
  authGeneration?: number
  controlAdminGeneration: number
}

/** Linked to a member account that administers. */
export type ExternalGfsMemberLink = LinkedAdminAuthority & {
  regime: 'canonical_admin'
  /** users.admin_authority_generation of the administrator. */
  adminGeneration: string
}

export type ExternalGfsLinkedAdminAuthority = ExternalGfsOldAccountLink | ExternalGfsMemberLink

export type ExternalGfsAuthority = ExternalGfsUserAuthority | ExternalGfsLinkedAdminAuthority

export type AuthenticatedExternalSession = Extract<
  ExternalSessionAuthentication,
  { status: 'authenticated' }
>

export type ExternalGfsUserTokenInput = Readonly<{
  subject: string
  drive: string
  scopes: readonly GfsScope[]
  pathBindings?: readonly GfsPathBinding[]
  actionAuthority?: FilesystemActionAuthorityV2
}>

/**
 * Sign a user-plane GFS token for the session this request authenticated. The
 * signing read compares that session's generation (V1 `authGeneration`, V2
 * `session_version`) with the current row and refuses on any difference; GFSC
 * re-reads users.lifecycle_version on every request, so a change after signing
 * fails closed there.
 *
 * The V1 read also checks external_v1_session_revocations for the
 * authenticated token hash (same predicate as the V1 session validator), so a
 * single-token V1 logout that commits between the session middleware and this
 * read refuses the mint. The V2 read joins the authenticated session row and
 * detects a per-session revocation the same way.
 *
 * The signed bytes remain private to this function until COMMIT succeeds, so a
 * lost/uncertain commit cannot be reported as a usable GFS credential.
 */
export async function signCurrentExternalGfsUserToken(
  authentication: AuthenticatedExternalSession | undefined,
  input: ExternalGfsUserTokenInput
): Promise<{ token: string; expiresInSeconds: number } | null> {
  if (!authentication) return null
  const context = authentication.authorityContext
  const tokenClaims = authentication.tokenClaims
  const hasLegacySubject = 'userId' in tokenClaims
  const tokenSubject = hasLegacySubject ? tokenClaims.userId : tokenClaims.sub
  const expiresAt = authentication.tokenClaims.exp
  if (
    context.contract !== authentication.contract ||
    (authentication.contract === 'v1') !== hasLegacySubject ||
    context.userId !== input.subject ||
    tokenSubject !== context.userId ||
    typeof expiresAt !== 'number' ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt < 1
  ) {
    return null
  }

  return unavailableWithoutDatabase(() =>
    withTransaction(
      async transaction => {
        // One unlocked statement per mint (M-30). V1 reads the token's
        // revocation and V2 the authenticated session row in the same snapshot
        // as the user row.
        const result =
          context.contract === 'v1'
            ? await transaction.query(
                `SELECT lifecycle_state, lifecycle_version, clock_timestamp() AS db_now,
                        EXISTS (
                          SELECT 1
                            FROM external_v1_session_revocations r
                           WHERE r.token_hash = $2
                             AND r.user_id = $1
                             AND r.expires_at > clock_timestamp()
                        ) AS token_revoked
                   FROM users
                  WHERE id = $1`,
                [context.userId, context.tokenHash]
              )
            : await transaction.query(
                `SELECT u.lifecycle_state, u.lifecycle_version, clock_timestamp() AS db_now,
                        s.revoked_at, s.session_version,
                        s.absolute_expires_at, s.idle_expires_at
                   FROM users u
                   JOIN external_user_sessions s ON s.sid = $2 AND s.user_id = u.id
                  WHERE u.id = $1`,
                [context.userId, context.sid]
              )
        const row = result.rows[0] as
          | {
              lifecycle_state?: unknown
              lifecycle_version?: unknown
              db_now?: Date | string
              token_revoked?: unknown
              revoked_at?: unknown
              session_version?: unknown
              absolute_expires_at?: unknown
              idle_expires_at?: unknown
            }
          | undefined
        if (!row) return null
        const generation = Number(row.lifecycle_version)
        const dbNow = timestampOf(row.db_now)
        if (
          row.lifecycle_state !== 'active' ||
          !Number.isSafeInteger(generation) ||
          generation < 1 ||
          !Number.isFinite(dbNow.getTime()) ||
          expiresAt * 1000 <= dbNow.getTime()
        ) {
          return null
        }
        if (context.contract === 'v1') {
          // Only an explicit false from the EXISTS proves the token is not revoked.
          if (row.token_revoked !== false || generation !== context.authGeneration) return null
        } else {
          // Same expiry rules as the V2 session validator
          // (userSessionService.ts validateLoadedSession), judged against the
          // one db_now read above. Mint stays read-only: it refuses and leaves
          // the revocation write to the validator.
          const absoluteExpiresAt = timestampOf(row.absolute_expires_at)
          const idleExpiresAt = timestampOf(row.idle_expires_at)
          if (
            row.revoked_at !== null ||
            Number(row.session_version) !== context.sessionVersion ||
            !Number.isFinite(absoluteExpiresAt.getTime()) ||
            !Number.isFinite(idleExpiresAt.getTime()) ||
            dbNow.getTime() >= absoluteExpiresAt.getTime() ||
            dbNow.getTime() >= idleExpiresAt.getTime()
          ) {
            return null
          }
        }

        return signGfsToken({
          subject: input.subject,
          drive: input.drive,
          scopes: input.scopes,
          ...(input.pathBindings === undefined ? {} : { pathBindings: input.pathBindings }),
          ...(input.actionAuthority === undefined
            ? {}
            : { actionAuthority: input.actionAuthority }),
          authGeneration: generation,
          principalType: 'user',
        })
      },
      undefined,
      { onDatabaseFailure: externalSessionDatabaseFailure }
    )
  )
}

/**
 * Whether a link still gives the rights of its administrator: they are one, the
 * Desktop user is the same as before, and the link between them is active. One
 * statement reads all of it. currentAuthority also compares the record with the
 * release floor, which the statement cannot do.
 */
export async function memberLinkIsCurrent(
  db: Pick<DbClient, 'query'>,
  link: ExternalGfsMemberLink
): Promise<boolean> {
  if ((await currentAuthority(db)).mode !== 'canonical') return false
  const { rows } = await db.query(
    `SELECT 1
       FROM identity_authority authority
       JOIN gfs_desktop_operator_links links
         ON links.user_id = $1::uuid AND links.canonical_admin_user_id = $2::uuid
       JOIN users administrator ON administrator.id = links.canonical_admin_user_id
       JOIN users desktop ON desktop.id = links.user_id
      WHERE authority.mode = 'canonical'
        AND links.state = 'active'
        AND links.source = 'initial_setup'
        AND links.lineage_id = $3::uuid
        AND links.generation = $4
        AND administrator.lifecycle_state = 'active'
        AND administrator.is_administrator
        AND administrator.admin_authority_generation::text = $5
        AND desktop.lifecycle_state = 'active'
        AND desktop.lifecycle_version = $6`,
    [
      link.desktopUserId,
      link.controlAdminId,
      link.linkLineageId,
      link.linkGeneration,
      link.adminGeneration,
      link.desktopUserGeneration,
    ]
  )
  return rows.length === 1
}

/** memberLinkIsCurrent where an exception has to stop what follows. */
export async function assertMemberLinkCurrent(
  db: Pick<DbClient, 'query'>,
  link: ExternalGfsMemberLink
): Promise<void> {
  if (!(await memberLinkIsCurrent(db, link))) {
    throw new ExternalGfsAuthorityError(503, 'gfs_authority_unavailable')
  }
}

/**
 * Keeps a link current until the transaction ends, as assertProtectedAdmin does
 * for a session. It has to be the first call of the transaction, for the same
 * reasons. A demotion, a retirement and a change of the link are then committed
 * or undone, and any other waits. Only after that the link is compared.
 */
export async function assertMemberLinkHeld(
  db: DbTransactionClient,
  link: ExternalGfsMemberLink
): Promise<void> {
  await lockPrincipals(db, { population: false, userIds: [] }, link.controlAdminId)
  // Users before everything else, which is the order of lockPrincipals. The
  // Desktop user is no administrator here, so their row is enough.
  await db.query(`SELECT 1 FROM users WHERE id = $1::uuid FOR SHARE`, [link.desktopUserId])
  await db.query(
    `SELECT 1 FROM gfs_desktop_operator_links
      WHERE lineage_id = $1::uuid AND generation = $2
        FOR SHARE`,
    [link.linkLineageId, link.linkGeneration]
  )
  await assertMemberLinkCurrent(db, link)
}

/**
 * Sign the token with which a linked Desktop user acts as administrator, or null
 * when the link is not current. A link to a member account is compared in the
 * transaction that signs, and the token leaves it only after the commit. For an
 * old account gfsc compares the generations, as it does for both.
 */
export async function signLinkedAdminGfsToken(
  link: ExternalGfsLinkedAdminAuthority,
  input: { drive: string; scopes: readonly GfsScope[] }
): Promise<{ token: string; expiresInSeconds: number } | null> {
  const sign = () =>
    signGfsToken({
      subject: link.tokenSubject,
      ...input,
      ...(link.regime
        ? { adminGeneration: link.adminGeneration }
        : link.authGeneration === undefined
          ? {}
          : { authGeneration: link.authGeneration }),
      principalType: 'control-admin',
      brokeredAuthority: {
        desktopUserId: link.desktopUserId,
        controlAdminId: link.controlAdminId,
        authoritySource: link.authoritySource,
        linkLineageId: link.linkLineageId,
        linkGeneration: link.linkGeneration,
        desktopUserGeneration: link.desktopUserGeneration,
      },
    })
  if (!link.regime) return sign()
  return unavailableWithoutDatabase(() =>
    withTransaction(
      async db => ((await memberLinkIsCurrent(db, link)) ? sign() : null),
      undefined,
      { onDatabaseFailure: externalSessionDatabaseFailure }
    )
  )
}

/** A database that cannot be reached is a 503 for the external routes. */
async function unavailableWithoutDatabase<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (isExternalSessionBackendUnavailableError(error)) {
      throw new ExternalGfsAuthorityError(503, 'gfs_authority_unavailable', { cause: error })
    }
    throw error
  }
}

function timestampOf(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value ?? ''))
}

export class ExternalGfsAuthorityError extends Error {
  constructor(
    readonly status: 403 | 503,
    readonly code:
      | 'desktop_user_retired'
      | 'gfs_operator_link_invalid'
      | 'gfs_authority_unavailable',
    options?: { cause?: unknown }
  ) {
    super(code, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ExternalGfsAuthorityError'
  }
}

type AuthorityDependencies = {
  linkingEnabled: boolean
  /** The link to an old account, asked for while those administer. */
  resolveActiveLink(desktopUserId: string): Promise<GfsDesktopOperatorLink | null>
  /**
   * The link to a member account, asked for once those administer. Left out only by
   * isolated tests: the Desktop user is then an ordinary one.
   */
  resolveActiveMemberLink?(desktopUserId: string): Promise<GfsActiveMemberLink | null>
  /** Optional only for isolated tests; production always supplies this guard. */
  isDesktopUserActive?(desktopUserId: string): Promise<boolean>
  currentAuthority?(): Promise<AuthorityState>
}

// The production singleton always implements the lifecycle guard. The runtime
// structural check keeps isolated callers that provide the historic read-only
// link double from being misclassified as a database outage; it is not a
// production fallback for a failed lifecycle lookup (those still return 503).
const defaultDesktopUserLifecycleGuard =
  typeof (gfsDesktopOperatorLinkService as Partial<typeof gfsDesktopOperatorLinkService>)
    .isDesktopUserActive === 'function'
    ? (id: string) => gfsDesktopOperatorLinkService.isDesktopUserActive(id)
    : undefined

function userAuthority(desktopUserId: string, authGeneration?: number): ExternalGfsUserAuthority {
  return {
    kind: 'user-session',
    desktopUserId,
    tokenSubject: desktopUserId,
    ...(authGeneration === undefined ? {} : { authGeneration }),
  }
}

async function assertDesktopUserActive(
  desktopUserId: string,
  guard: AuthorityDependencies['isDesktopUserActive'] = defaultDesktopUserLifecycleGuard
): Promise<void> {
  if (!guard) return
  try {
    if (!(await guard(desktopUserId))) {
      throw new ExternalGfsAuthorityError(403, 'desktop_user_retired')
    }
  } catch (error) {
    if (error instanceof ExternalGfsAuthorityError) throw error
    throw new ExternalGfsAuthorityError(503, 'gfs_authority_unavailable', { cause: error })
  }
}

/**
 * User-plane token minting has no operator-link resolver mounted after it, so
 * it needs the same lifecycle check explicitly before signing a token.
 */
export async function assertExternalGfsUserActive(desktopUserId: string): Promise<void> {
  await assertDesktopUserActive(desktopUserId)
}

/** What answers for an authority that could not be read. */
async function readable<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    throw new ExternalGfsAuthorityError(503, 'gfs_authority_unavailable', { cause: error })
  }
}

/**
 * Whether a link that was resolved before still counts. One to an old account does
 * while those administer the deployment. One to a member account does while it is
 * current, see memberLinkIsCurrent. While nobody can say who administers, none does.
 */
export async function operatorLinkInEffect(
  link: ExternalGfsLinkedAdminAuthority
): Promise<boolean> {
  return readable(async () =>
    link.regime ? memberLinkIsCurrent(pool, link) : (await currentAuthority()).mode === 'legacy'
  )
}

/** A link that is there and cannot be used is a 403, and one that cannot be read a 503. */
async function resolvedLink<T>(resolve: () => Promise<T>): Promise<T> {
  try {
    return await resolve()
  } catch (error) {
    if (error instanceof GfsDesktopOperatorLinkError && error.code !== 'resolution_failed') {
      throw new ExternalGfsAuthorityError(403, 'gfs_operator_link_invalid', { cause: error })
    }
    throw new ExternalGfsAuthorityError(503, 'gfs_authority_unavailable', { cause: error })
  }
}

/**
 * Resolve the effective GFS authority for one authenticated Desktop user.
 *
 * A retired user is denied before the feature flag can select ordinary
 * user-session authority. The flag is otherwise checked before the persisted
 * link is read. An absent row means an ordinary user session, while any
 * malformed, conflicting, missing-admin, or inactive-admin row fails closed.
 * The record of the deployment says which administrators a link may name: old
 * accounts or member accounts. While it cannot be verified, or for a link of the
 * other kind, the user keeps ordinary access.
 */
export async function resolveExternalGfsAuthority(
  desktopUserId: string,
  dependencies: AuthorityDependencies = {
    linkingEnabled: config.desktopGfsOperatorLinkingEnabled === true,
    resolveActiveLink: id => gfsDesktopOperatorLinkService.resolveActiveLink(id),
    resolveActiveMemberLink: id => gfsDesktopOperatorLinkService.resolveActiveMemberLink(id),
    isDesktopUserActive: defaultDesktopUserLifecycleGuard,
  }
): Promise<ExternalGfsAuthority> {
  await assertDesktopUserActive(desktopUserId, dependencies.isDesktopUserActive)
  if (dependencies.linkingEnabled !== true) return userAuthority(desktopUserId)

  const { mode } = await readable(dependencies.currentAuthority ?? (() => currentAuthority()))
  if (mode === 'canonical') {
    const link = await resolvedLink(
      async () => (await dependencies.resolveActiveMemberLink?.(desktopUserId)) ?? null
    )
    return link ? memberLinkAuthority(desktopUserId, link) : userAuthority(desktopUserId)
  }
  if (mode !== 'legacy') return userAuthority(desktopUserId)

  const link = await resolvedLink(() => dependencies.resolveActiveLink(desktopUserId))
  if (!link) return userAuthority(desktopUserId)

  if (
    link.desktopUserId !== desktopUserId ||
    link.source !== 'initial_setup' ||
    !link.lineageId ||
    link.generation === undefined ||
    link.desktopUserGeneration === undefined ||
    link.controlAdminGeneration === undefined
  ) {
    throw new ExternalGfsAuthorityError(403, 'gfs_operator_link_invalid')
  }
  return {
    kind: 'linked-admin',
    desktopUserId,
    controlAdminId: link.controlAdminId,
    tokenSubject: link.controlAdminId,
    authoritySource: 'linked-admin',
    authGeneration: link.controlAdminGeneration,
    linkLineageId: link.lineageId,
    linkGeneration: link.generation,
    desktopUserGeneration: link.desktopUserGeneration,
    controlAdminGeneration: link.controlAdminGeneration,
  }
}

function memberLinkAuthority(
  desktopUserId: string,
  link: GfsActiveMemberLink
): ExternalGfsMemberLink {
  if (link.desktopUserId !== desktopUserId || link.source !== 'initial_setup') {
    throw new ExternalGfsAuthorityError(403, 'gfs_operator_link_invalid')
  }
  return {
    kind: 'linked-admin',
    regime: 'canonical_admin',
    desktopUserId,
    controlAdminId: link.canonicalAdminUserId,
    tokenSubject: link.canonicalAdminUserId,
    authoritySource: 'linked-admin',
    adminGeneration: link.adminGeneration,
    linkLineageId: link.lineageId,
    linkGeneration: link.generation,
    desktopUserGeneration: link.desktopUserGeneration,
  }
}

export type RequestWithExternalGfsAuthority = Request & {
  gfsAuthority?: ExternalGfsAuthority
}

/**
 * The GFS authority of an authenticated session. A user-session authority
 * carries the generation of the session itself (`authorityContext`), never one
 * re-read from request claims: gfsc denies a user token without it. A V2
 * session has no V1-style generation, so its authority carries none and its
 * tokens take the generation from the row they are minted against.
 */
export async function resolveExternalGfsAuthorityForSession(
  authentication: AuthenticatedExternalSession
): Promise<ExternalGfsAuthority> {
  const context = authentication.authorityContext
  const authority = await resolveExternalGfsAuthority(context.userId)
  if (authority.kind === 'user-session' && context.contract === 'v1') {
    authority.authGeneration = context.authGeneration
  }
  return authority
}

export async function attachExternalGfsAuthority(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authentication = (
    req as Request & { externalSessionAuthentication?: ExternalSessionAuthentication }
  ).externalSessionAuthentication
  if (authentication?.status !== 'authenticated') {
    res.status(401).json({ error: 'unauthenticated' })
    return
  }
  try {
    ;(req as RequestWithExternalGfsAuthority).gfsAuthority =
      await resolveExternalGfsAuthorityForSession(authentication)
    next()
  } catch (error) {
    if (error instanceof ExternalGfsAuthorityError) {
      res.status(error.status).json({ error: error.code })
      return
    }
    next(error)
  }
}

/** Session-plane guard for the user-only token endpoint. */
export async function attachExternalGfsUserLifecycle(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const desktopUserId = (req as Request & { externalAuth?: { userId?: string } }).externalAuth
    ?.userId
  if (!desktopUserId) {
    res.status(401).json({ error: 'unauthenticated' })
    return
  }
  try {
    await assertExternalGfsUserActive(desktopUserId)
    next()
  } catch (error) {
    if (error instanceof ExternalGfsAuthorityError) {
      res.status(error.status).json({ error: error.code })
      return
    }
    next(error)
  }
}

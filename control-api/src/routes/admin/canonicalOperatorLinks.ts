import {
  GfsDesktopOperatorLinkError,
  type GfsDesktopOperatorLinkErrorCode,
  gfsDesktopOperatorLinkService,
} from '../../services/gfsDesktopOperatorLinkService.js'
import type { CanonicalAdminProof } from '../../services/identity/adminProof.js'

type Answer = { status: number; body: Record<string, unknown> }

const NOT_FOUND: Answer = { status: 404, body: { error: 'not_found' } }

const STATUS: Partial<Record<GfsDesktopOperatorLinkErrorCode, number>> = {
  invalid_input: 400,
  canonical_admin_not_found: 404,
  desktop_user_not_found: 404,
  canonical_admin_inactive: 409,
  desktop_user_retired: 409,
  link_conflict: 409,
  malformed_link: 409,
}

async function answered(work: () => Promise<Answer>): Promise<Answer> {
  try {
    return await work()
  } catch (error) {
    const status = error instanceof GfsDesktopOperatorLinkError ? STATUS[error.code] : undefined
    if (status === undefined) throw error
    return { status, body: { error: (error as GfsDesktopOperatorLinkError).code } }
  }
}

/**
 * The operator-link routes for the session of a member account. There `adminId`
 * is the id of a member too. Whoever does not administer and has no link is not
 * found, and so is the id of an old account.
 *
 * Besides what an old account gets, the answer has the four values that a
 * reactivation sends back. `predecessorId` is the link that would get a
 * successor, so it is null while the link is active. `parentKind` is
 * `control_admin` for a link that names only the old account that the member was.
 */
export const readCanonicalOperatorLink = (adminId: string): Promise<Answer> =>
  answered(async () => {
    const parent = await gfsDesktopOperatorLinkService.getLinkForCanonicalAdmin(adminId)
    if (!parent) return NOT_FOUND
    const { link, parentGeneration } = parent
    return {
      status: 200,
      body: {
        gfsOperatorLinkStatus: link?.state ?? 'revoked',
        canonicalAdminUserId: adminId,
        parentKind: link && (link.canonicalAdminUserId ? 'canonical_admin' : 'control_admin'),
        desktopUserId: link?.desktopUserId ?? null,
        generation: link?.generation ?? null,
        rowVersion: link?.rowVersion ?? null,
        revocationReason: link?.revocationReason ?? null,
        parentGeneration,
        predecessorId: link?.state === 'revoked' ? link.id : null,
        lineageGeneration: link?.generation ?? null,
      },
    }
  })

export const revokeCanonicalOperatorLink = (
  proof: CanonicalAdminProof,
  adminId: string,
  input: { generation?: unknown; rowVersion?: unknown; reason: string }
): Promise<Answer> =>
  answered(async () => {
    const parent = await gfsDesktopOperatorLinkService.getLinkForCanonicalAdmin(adminId)
    if (!parent) return NOT_FOUND
    const { link } = parent
    if (link?.state !== 'active') {
      return {
        status: 200,
        body: {
          revoked: false,
          gfsOperatorLinkStatus: 'revoked',
          canonicalAdminUserId: adminId,
          desktopUserId: link?.desktopUserId ?? null,
          generation: link?.generation ?? null,
          rowVersion: link?.rowVersion ?? null,
        },
      }
    }
    const result = await gfsDesktopOperatorLinkService.unlink({
      proof,
      parent: { kind: 'canonical_admin', userId: adminId },
      desktopUserId: link.desktopUserId,
      generation: input.generation as number | undefined,
      rowVersion: input.rowVersion === undefined ? link.rowVersion : (input.rowVersion as number),
      reason: input.reason,
    })
    return {
      status: 200,
      body: {
        revoked: result.unlinked,
        gfsOperatorLinkStatus: 'revoked',
        canonicalAdminUserId: adminId,
        desktopUserId: link.desktopUserId,
        generation: result.link?.generation ?? link.generation,
        rowVersion: result.link?.rowVersion ?? null,
      },
    }
  })

/**
 * The service refuses a value that is missing or malformed. Only
 * `parentGeneration` has to have the exact type, a string: the two numbers can
 * also come as strings of digits.
 */
export const reactivateCanonicalOperatorLink = (
  proof: CanonicalAdminProof,
  adminId: string,
  input: {
    parentGeneration?: unknown
    predecessorId?: unknown
    lineageGeneration?: unknown
    rowVersion?: unknown
    reason: string
  }
): Promise<Answer> =>
  answered(async () => {
    if (!(await gfsDesktopOperatorLinkService.getLinkForCanonicalAdmin(adminId))) return NOT_FOUND
    const { link } = await gfsDesktopOperatorLinkService.reactivate({
      proof,
      parent: {
        kind: 'canonical_admin',
        userId: adminId,
        generation: input.parentGeneration as string,
      },
      predecessorId: input.predecessorId as string,
      lineageGeneration: input.lineageGeneration as number,
      rowVersion: input.rowVersion as number,
      reason: input.reason,
    })
    return {
      status: 200,
      body: {
        reactivated: true,
        gfsOperatorLinkStatus: 'active',
        canonicalAdminUserId: adminId,
        desktopUserId: link.desktopUserId,
        generation: link.generation,
        rowVersion: link.rowVersion,
      },
    }
  })

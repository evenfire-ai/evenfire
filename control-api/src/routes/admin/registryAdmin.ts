import type { Request } from 'express'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import { findAdminById } from '../../services/adminAuthService.js'
import type { RegistryAdmin } from '../../services/registryVoucher.js'

/**
 * The administrator of a request, as the Registry gets to know them. For a member
 * account the guard has just compared the proof with the database. An old account is
 * looked up, and has to be active.
 */
export async function registryAdminOf(req: Request): Promise<RegistryAdmin | null> {
  const session = (req as UiAuthedRequest).adminAuth
  if (session?.proof) return { id: session.proof.userId, proof: session.proof }
  const admin = session?.sub ? await findAdminById(session.sub) : null
  return admin?.status === 'active' ? admin : null
}

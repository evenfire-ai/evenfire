import type { CanonicalAdminProof } from '../../services/identity/adminProof.js'

export type AdminRole = 'admin'

export type AdminAuthClaims = {
  /** A legacy administrator, or the user where `proof` is set. */
  sub: string
  typ: 'user'
  role: AdminRole
  jti: string
  exp: number
  /** Only of a legacy administrator. */
  sessionVersion?: number
  /**
   * Only of an administrator who is a member account. An administrator session
   * has it exactly when the deployment uses member accounts.
   */
  proof?: CanonicalAdminProof
}

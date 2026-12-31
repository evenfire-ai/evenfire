import type { AdministratorInvitationRefusal } from '@lib/administratorInvitation.types'

export type AdministratorInvitationProps = {
  csrfToken: string
  email: string
  /** What a form that was sent without JavaScript brought back. */
  initialName: string
  initialRefusal: AdministratorInvitationRefusal | null
  token: string
}

export type InvitationRefusedProps = { code: string }

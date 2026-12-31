export type AdministratorInvitationAcceptance = {
  token: string
  email: string
  name: string
  password: string
}

export type AdministratorInvitationField = 'name' | 'password' | 'confirmPassword'

export type AdministratorInvitationRefusal = {
  /** A key of the texts. It can be in the address of the page, so it is never a sentence. */
  code: string
  field: AdministratorInvitationField | null
}

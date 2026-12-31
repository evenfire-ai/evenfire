export type InvitationFieldName =
  | 'username'
  | 'password'
  | 'confirmPassword'
  | 'memberPassword'
  | 'confirmMemberPassword'

export type InvitationRefusal = { code: string; field: InvitationFieldName | null }

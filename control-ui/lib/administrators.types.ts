/** What `GET /admin/control-admins` lists with unified accounts: member accounts that administer. */
export type Administrator = {
  /** The id of the member account, also in the paths of `/admin/users`. */
  id: string
  name: string | null
  email: string
  /** Decimal digits, too long for a number. */
  adminGeneration: string
  /** When the account was created. Since when somebody administers is not stored. */
  createdAt: string
  /** They have only prepared the installation for somebody else. */
  isSetupOnly: boolean
  gfsOperatorLinkStatus: 'none' | 'active' | 'revoked'
  /** The administrator who asks. */
  isCurrent: boolean
}

export type AdministratorInvitation = {
  id: string
  email: string
  /** `opened`: the link in the mail was used, but nobody has finished the account. */
  status: 'pending' | 'opened'
  expiresAt: string
  createdAt: string
  invitedBy: { id: string; displayName: string }
}

export type AdministratorList = {
  admins: Administrator[]
  invitations: AdministratorInvitation[]
}

/** Whose address it is, before somebody is invited or promoted. */
export type AddressLookup =
  | { kind: 'new_account' }
  | { kind: 'member'; userId: string; displayName: string | null; adminGeneration: string }
  | { kind: 'administrator'; userId: string }
  | { kind: 'removed' }

/** What the lookup has answered, sent back so that nothing else happens than was shown. */
export type ExpectedAccount = 'new_account' | { userId: string; adminGeneration: string }

export type DesignationResult = {
  outcome: 'changed' | 'already'
  userId: string
  generation: string
}

export type InvitationOutcome =
  | { kind: 'promoted'; result: DesignationResult }
  | {
      kind: 'invited'
      invitation: Pick<AdministratorInvitation, 'id' | 'email' | 'expiresAt' | 'createdAt'>
    }

/** The person that the administrator saw, and one key for all attempts of the same change. */
export type ObservedChange = {
  userId: string
  observedGeneration: string
  idempotencyKey: string
}

/** Who gets the mail to a new administrator, as the page has shown them. */
export type OnboardingMailRequest = ObservedChange & { observedEmail: string }

export type AddressChange = {
  userId: string
  observedGeneration: string
  observedEmail: string
  email: string
}

/** The link of the Desktop user who works with the rights of an administrator in EvenDrive. */
export type OperatorLink = {
  gfsOperatorLinkStatus: 'active' | 'revoked'
  /** The administrator whose rights it gives. */
  canonicalAdminUserId: string
  /** `control_admin`: it names only the old administrator account that this member had. */
  parentKind: 'canonical_admin' | 'control_admin' | null
  desktopUserId: string | null
  generation: number | null
  rowVersion: number | null
  revocationReason: string | null
  /** Decimal digits, sent back as they are. */
  parentGeneration: string
  /** The link that a reactivation continues. Null while the link is active. */
  predecessorId: string | null
  lineageGeneration: number | null
}

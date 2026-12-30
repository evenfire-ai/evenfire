/** Why an administrator cannot be moved yet, in the order in which a result lists them. */
export const BLOCKERS = [
  'EMAIL_MISSING',
  'ADDRESS_BINDING_CONFLICT',
  'SAME_PERSON_UNVERIFIED',
  'RETIRED_TARGET',
  'TARGET_USER_REMOVED',
  'TARGET_CHANGED',
  'LINKED_EMAIL_DIVERGENCE',
  'RELATIONSHIP_EMAIL_CONFLICT',
  'HISTORICAL_LINK_AMBIGUITY',
  'RELATIONSHIP_CONFLICT',
  'CREDENTIAL_CONFLICT',
  'CREDENTIAL_FORMAT_UNSUPPORTED',
  'CREDENTIAL_COMPATIBILITY_UNVERIFIED',
  'TARGET_CREDENTIAL_MISSING',
] as const
export type Blocker = (typeof BLOCKERS)[number]

/**
 * What a stored password is worth to member sign-in: `supported` is accepted,
 * `unsupported` is a known format or cost that it refuses, `unverified` cannot
 * be parsed, and `absent` means that there is none.
 */
export type CredentialClass = 'supported' | 'unsupported' | 'unverified' | 'absent'

/** How a member was matched to an administrator. classification.ts defines each one. */
export type Comparator =
  | 'exact'
  | 'lower'
  | 'lower_btrim'
  | 'js_trim_lower'
  | 'operator_link'
  | 'oidc_claim'
  | 'planned_address'

/** All that is kept of a password hash. observeSources drops the hash itself. */
export type CredentialFact = {
  class: CredentialClass
  algorithm: string | null
  cost: number | null
  /** Null for `absent` and `unverified`. */
  fingerprint: string | null
}

/**
 * An address as stored, and as the database lowercases it. PostgreSQL and
 * JavaScript do not lowercase every letter alike, so both answers are needed.
 */
export type AddressFact = {
  email: string
  emailLower: string
  emailLowerBtrim: string
}

export type AdminFact = (AddressFact | { [column in keyof AddressFact]: null }) & {
  id: string
  username: string
  role: string
  status: string
  sessionVersion: number
  credential: CredentialFact
}

/** Counters that rise with a change of the member. BIGINT columns, kept as text. */
export type UserGenerations = {
  lifecycleVersion: string
  /** Rises when the address, the password or the lifecycle changes. */
  passwordAuthGeneration: string
  adminAuthorityGeneration: string
}

export type UserFact = AddressFact &
  UserGenerations & {
    id: string
    lifecycleState: string
    credential: CredentialFact
  }

/** One generation of a link between a Desktop operator and an administrator. */
export type LinkFact = {
  id: string
  lineageId: string
  generation: number
  userId: string
  adminId: string
  source: string
  state: string
  rowVersion: string
}

/** A provider identity that signs in as a member. The provider's email is not stored. */
export type OidcFact = {
  connectionId: string
  issuer: string
  subject: string
  userId: string
}

/** A person's decision about one administrator, as `identity_migration_plans.resolution` holds it. */
export type StoredResolution = {
  /** `distinct_person`: the named member is somebody else. */
  disposition: 'same_person' | 'distinct_person'
  /**
   * Null names no member. It allows a new account in place of a member who was
   * removed, or who is retired and matches no more. For an active one, a
   * decision says that they are somebody else instead.
   */
  targetUserId: string | null
  /**
   * More members who are somebody else, whatever the disposition. This is the
   * way out when a link names the member of an earlier holder and the address
   * finds the administrator's own: `same_person` for the own one, with the
   * linked one in this list. A second account of the same person belongs here
   * too: it is not the one that is kept, and naming it merges nothing. One who
   * has the administrator's address stays in the way until an address changes.
   */
  distinctUserIds: string[]
  /**
   * The digest that the decision was taken on. The decision counts only while it
   * is current. Null once a classification with another digest was stored, so
   * that the decision does not count again when a fact goes back to its old
   * value. See `resolutionToStore`.
   */
  observedDigest: string | null
  /** The revision of the plan that it was taken on. It is stored with the next one. */
  observedRevision: number
  /**
   * The member that the plan named when the decision was taken. A decision
   * settles the removal of this member only, never that of a later one.
   */
  observedTargetUserId: string | null
  /** The counters of the member in `targetUserId` at that time. */
  targetGenerations: UserGenerations | null
  corroboration: { identityRecord: string; controlOfBothAccounts: string }
  reason: string
}

export type PlanFact = {
  legacyAdminId: string
  proposedUserId: string
  observedTargetUserId: string | null
  /** The members in the `contenders` column: those of the last classification. */
  contenderIds: string[]
  revision: number
  observationDigest: string
  resolution: StoredResolution | null
}

/** Everything that a classification reads, taken from one snapshot. */
export type SourceObservation = {
  admins: AdminFact[]
  users: UserFact[]
  links: LinkFact[]
  oidcLinks: OidcFact[]
  /** Members that were deleted for good, from the record of their retirement. */
  removedUserIds: string[]
  plans: PlanFact[]
}

/** A member who may be the administrator. */
export type Contender = {
  userId: string
  /** Empty for a member whom an earlier classification found and nothing matches now. */
  matchedBy: Comparator[]
  /** `deleted` for a member whose row is gone. */
  lifecycleState: string
}

export type AdminClassification = {
  classification: 'existing_user' | 'absent_user' | 'blocked' | 'disabled_source'
  /**
   * The member that this is about: one who was removed or matches no more and
   * still needs a decision, or else the match that a current decision names, or
   * else the only contender. Only `existing_user` says that it is the
   * administrator's account.
   */
  targetUserId: string | null
  blockers: Blocker[]
  /**
   * The matches that a decision leaves, and the members of earlier
   * classifications that still need one. The plan has to keep all of them, or
   * a member who matches no more is forgotten.
   */
  contenders: Contender[]
  source: CredentialClass
  target: CredentialClass | null
  digest: string
}

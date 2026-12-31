import { isSupportedMemberPasswordHash } from '../auth/passwordCredentialVerification.js'
import { sha256 } from './shared.js'
import {
  type AddressFact,
  type AdminClassification,
  type AdminFact,
  BLOCKERS,
  type Blocker,
  type Comparator,
  type Contender,
  type CredentialFact,
  type PlanFact,
  type SourceObservation,
  type StoredResolution,
  type UserFact,
  type UserGenerations,
} from './types.js'

const fingerprintOf = (hash: string) => sha256(`identity-migration-v1:${hash}`)

const BCRYPT = /^\$2[abxy]?\$(0[4-9]|[12]\d|3[01])\$[./A-Za-z0-9]{53}$/
const OTHER_ALGORITHM = /^\$(argon2(?:id|i|d)|scrypt|pbkdf2(?:-sha\d+)?)\$./

/**
 * What member sign-in would make of a stored hash. The fingerprint tells two
 * stored values apart, and its prefix keeps it from matching a fingerprint
 * that something else makes of the same value. A value in no known format gets
 * none: it may be a password that was put in the place of its hash, and a fast
 * hash of a password can be guessed.
 */
export function classifyCredential(hash: string | null): CredentialFact {
  if (!hash) return { class: 'absent', algorithm: null, cost: null, fingerprint: null }
  const cost = BCRYPT.exec(hash)?.[1]
  if (cost !== undefined) {
    return {
      class: isSupportedMemberPasswordHash(hash) ? 'supported' : 'unsupported',
      algorithm: 'bcrypt',
      cost: Number(cost),
      fingerprint: fingerprintOf(hash),
    }
  }
  const algorithm = OTHER_ALGORITHM.exec(hash)?.[1]
  return algorithm === undefined
    ? { class: 'unverified', algorithm: null, cost: null, fingerprint: null }
    : { class: 'unsupported', algorithm, cost: null, fingerprint: fingerprintOf(hash) }
}

/** Without a fingerprint nothing says that two values are equal. */
const isSamePassword = (one: CredentialFact, other: CredentialFact) =>
  one.fingerprint !== null && one.fingerprint === other.fingerprint

/** The address that an account made for this administrator would get. */
export const plannedAddress = (address: Pick<AddressFact, 'email'>) =>
  address.email.trim().toLowerCase()

/** Null for a missing address and for one of spaces only, which match nothing. */
function addressOf(fact: AdminFact | UserFact): AddressFact | null {
  return fact.email !== null && fact.email.trim() !== '' ? fact : null
}

/**
 * The ways in which the services compare two addresses today. Two addresses
 * match when any of their spellings under one comparison are equal. The
 * lowercase ones hold what the database answers and what JavaScript answers,
 * because statements mix the two and they differ for some letters. A match too
 * many asks a person; a match too few could give somebody a second account.
 *
 * - exact: `email = $1`
 * - lower: `lower(email) = lower($1)`, or `toLowerCase()` on both sides
 * - lower_btrim: `lower(btrim(email))`, which strips spaces only
 * - js_trim_lower: `trim().toLowerCase()`, which also strips tabs and newlines
 */
const SPELLINGS = {
  exact: address => [address.email],
  lower: address => [address.emailLower, address.email.toLowerCase()],
  lower_btrim: address => [
    address.emailLowerBtrim,
    address.email.toLowerCase().replace(/^ +| +$/g, ''),
  ],
  js_trim_lower: address => [address.emailLower.trim(), plannedAddress(address)],
} satisfies Partial<Record<Comparator, (address: AddressFact) => string[]>>

type AddressComparator = keyof typeof SPELLINGS
const ADDRESS_COMPARATORS = Object.keys(SPELLINGS) as AddressComparator[]

function addressMatches(one: AddressFact | null, other: AddressFact | null): AddressComparator[] {
  if (!one || !other) return []
  return ADDRESS_COMPARATORS.filter(comparator => {
    const spellings = SPELLINGS[comparator](one)
    return SPELLINGS[comparator](other).some(spelling => spellings.includes(spelling))
  })
}

const byText =
  <T>(text: (item: T) => string) =>
  (one: T, other: T) => {
    const [a, b] = [text(one), text(other)]
    return a < b ? -1 : a > b ? 1 : 0
  }

/**
 * Every member that any comparison matches, before a decision is applied.
 * Besides the address comparisons:
 *
 * - operator_link: a Desktop operator link names both, active or revoked
 * - oidc_claim: an OIDC sign-in with this address reaches the member, because
 *   it compares the claim like `lower`, or because the address is the subject
 *   of the member's provider identity
 * - planned_address: the member holds the exact address of a new account
 */
function matchesOf(admin: AdminFact, o: SourceObservation): Contender[] {
  const address = addressOf(admin)
  const subjects = address ? SPELLINGS.js_trim_lower(address) : []
  const linked = new Set(o.links.filter(link => link.adminId === admin.id).map(link => link.userId))
  const claimed = new Set(
    o.oidcLinks
      .filter(link => subjects.includes(link.subject.trim().toLowerCase()))
      .map(link => link.userId)
  )
  return o.users
    .map((user): Contender => {
      const matchedBy: Comparator[] = addressMatches(address, addressOf(user))
      if (linked.has(user.id)) matchedBy.push('operator_link')
      if (matchedBy.includes('lower') || claimed.has(user.id)) matchedBy.push('oidc_claim')
      if (address && user.email === plannedAddress(address)) matchedBy.push('planned_address')
      return { userId: user.id, matchedBy, lifecycleState: user.lifecycleState }
    })
    .filter(match => match.matchedBy.length > 0)
    .sort(byText(match => match.userId))
}

const hasAddress = (match: Contender) =>
  ADDRESS_COMPARATORS.some(comparator => match.matchedBy.includes(comparator))

/** Named by an operator link, or only by a provider identity. */
const isNamed = (match: Contender) =>
  match.matchedBy.includes('operator_link') || !hasAddress(match)

/**
 * SHA-256 over what this administrator's classification was read from:
 *
 *     identity-migration-observation-v1:{"admin":{...},"adminsAtAddress":[...],
 *     "contenders":[...],"observedTarget":...,"oidcLinks":[...],"links":[...]}
 *
 * The text is JSON without spaces. Keys come in the order written below, and
 * only these. Lists are sorted by id (provider identities by connection, issuer
 * and subject) in code unit order, and `matchedBy` in the order of the
 * comparators. A missing value is `null`, which no text can spell, since texts
 * are quoted. Any change of this form needs a new version in the prefix.
 *
 * `contenders` are all matches before a decision, `observedTarget` is the only
 * match if there is exactly one, and `links` are the links of any administrator
 * to a contender. Login counters, lockouts and times are left out, so a login
 * changes nothing.
 *
 * Plans and decisions are left out as well, and so are members whom only a
 * plan remembers. A decision is bound to the digest it was taken on, so a
 * digest that covered it would end it at once.
 */
function observationDigest(admin: AdminFact, matches: Contender[], o: SourceObservation): string {
  const matched = new Map(matches.map(match => [match.userId, match]))
  const material = {
    admin: {
      id: admin.id,
      email: admin.email,
      username: admin.username,
      role: admin.role,
      status: admin.status,
      sessionVersion: admin.sessionVersion,
      credentialClass: admin.credential.class,
      credentialFingerprint: admin.credential.fingerprint,
    },
    adminsAtAddress: o.admins
      .filter(other => other.id !== admin.id)
      .map(other => ({
        id: other.id,
        matchedBy: addressMatches(addressOf(admin), addressOf(other)),
      }))
      .filter(other => other.matchedBy.length > 0)
      .sort(byText(other => other.id)),
    contenders: o.users
      .filter(user => matched.has(user.id))
      .map(user => ({
        id: user.id,
        email: user.email,
        matchedBy: matched.get(user.id)!.matchedBy,
        lifecycleState: user.lifecycleState,
        lifecycleVersion: user.lifecycleVersion,
        passwordAuthGeneration: user.passwordAuthGeneration,
        adminAuthorityGeneration: user.adminAuthorityGeneration,
        credentialClass: user.credential.class,
        credentialFingerprint: user.credential.fingerprint,
      }))
      .sort(byText(user => user.id)),
    observedTarget: matches.length === 1 ? matches[0]!.userId : null,
    oidcLinks: o.oidcLinks
      .filter(link => matched.has(link.userId))
      .map(link => ({
        connectionId: link.connectionId,
        issuer: link.issuer,
        subject: link.subject,
        userId: link.userId,
      }))
      .sort(byText(link => JSON.stringify([link.connectionId, link.issuer, link.subject]))),
    links: o.links
      .filter(link => matched.has(link.userId))
      .map(link => ({
        id: link.id,
        lineageId: link.lineageId,
        generation: link.generation,
        userId: link.userId,
        adminId: link.adminId,
        source: link.source,
        state: link.state,
        rowVersion: link.rowVersion,
      }))
      .sort(byText(link => link.id)),
  }
  return sha256(`identity-migration-observation-v1:${JSON.stringify(material)}`)
}

/** What the sources and a current decision say about one administrator on their own. */
type View = {
  admin: AdminFact
  matches: Contender[]
  digest: string
  plan: PlanFact | null
  /** The stored decision, if it was taken on this digest and has both corroborations. */
  decision: StoredResolution | null
  /** The member that the decision says is the same person. */
  confirmed: Contender | null
  /** The members that the decision says are somebody else. */
  somebodyElse: ReadonlySet<string>
}

const isCorroborated = ({ corroboration }: StoredResolution) =>
  corroboration.identityRecord.trim() !== '' && corroboration.controlOfBothAccounts.trim() !== ''

/**
 * The decision to store together with a classification that has this digest. One
 * that was taken on another digest loses its own for good. An administrator
 * account can be handed to another person and get its old address back, which
 * also brings the old digest back, and the decision was not about that person.
 */
export function resolutionToStore(
  resolution: StoredResolution | null,
  digest: string
): StoredResolution | null {
  if (!resolution || resolution.observedDigest === digest) return resolution
  return { ...resolution, observedDigest: null }
}

/** The members that a stored decision says are somebody else, current or not. */
function somebodyElseOf(stored: StoredResolution | null): ReadonlySet<string> {
  if (!stored || !isCorroborated(stored)) return new Set()
  const { disposition, targetUserId, distinctUserIds } = stored
  if (disposition === 'same_person')
    return new Set(distinctUserIds.filter(id => id !== targetUserId))
  return new Set(targetUserId === null ? distinctUserIds : [targetUserId, ...distinctUserIds])
}

function viewOf(admin: AdminFact, o: SourceObservation): View {
  const matches = matchesOf(admin, o)
  const digest = observationDigest(admin, matches, o)
  const plan = o.plans.find(candidate => candidate.legacyAdminId === admin.id) ?? null
  const stored = plan?.resolution ?? null
  const decision = stored?.observedDigest === digest && isCorroborated(stored) ? stored : null
  const isSame = decision?.disposition === 'same_person'
  // A decision that calls one member both the same person and somebody else confirms nobody.
  const confirmed =
    (isSame &&
      matches.find(
        ({ userId }) =>
          userId === decision.targetUserId && !decision.distinctUserIds.includes(userId)
      )) ||
    null
  return {
    admin,
    matches,
    digest,
    plan,
    decision,
    confirmed,
    somebodyElse: somebodyElseOf(isSame && !confirmed ? null : decision),
  }
}

/**
 * The matches that a decision leaves. It can take away only a match without the
 * address, because one address cannot belong to two accounts: the members whom
 * it says are somebody else, and, when it confirms one of several members that
 * links name, the others that only a revoked link names. A member who is linked
 * now, or who signs in with the address through a provider identity, stays until
 * the decision names them.
 */
function contendersOf(view: View, o: SourceObservation): Contender[] {
  const { admin, matches, confirmed, somebodyElse } = view
  const isLinkedNow = (userId: string) =>
    o.links.some(
      link => link.adminId === admin.id && link.userId === userId && link.state === 'active'
    )
  return matches.filter(match => {
    if (hasAddress(match) || match === confirmed) return true
    if (somebodyElse.has(match.userId)) return false
    if (match.matchedBy.includes('oidc_claim') || isLinkedNow(match.userId)) return true
    return !(confirmed && isNamed(confirmed))
  })
}

/**
 * The members that this administrator's plan, decision or links know, and that
 * were removed or match no more, until a decision settles them. Without this, a
 * changed address would be enough to give a person a second account.
 *
 * A decision settles the member whom the plan named when it was taken, by
 * confirming another one or by naming nobody. Saying that a member is somebody
 * else settles them as well, also when the decision is out of date, but a
 * removal always needs a decision that was taken after it. A decision settles
 * nobody whom a later classification found again: the administrator account may
 * have been handed to that very person since.
 */
function unsettledOf(view: View, o: SourceObservation) {
  const { admin, matches, plan, decision, confirmed } = view
  const stored = plan?.resolution ?? null
  const somebodyElse = somebodyElseOf(stored)
  const isSettledNow = (userId: string) =>
    decision?.observedTargetUserId === userId &&
    (decision.targetUserId === null || confirmed !== null)
  // A decision is stored with the revision after the one it was taken on, so
  // any higher one comes from a later classification.
  const isFoundSince = (userId: string) =>
    !!plan?.contenderIds.includes(userId) && !!stored && plan.revision > stored.observedRevision + 1
  const known = new Set([
    plan?.observedTargetUserId,
    stored?.targetUserId,
    ...o.links.filter(link => link.adminId === admin.id).map(link => link.userId),
    ...(plan?.contenderIds ?? []),
  ])
  const removed: Contender[] = []
  const lost: Contender[] = []
  for (const userId of known) {
    if (!userId || (isSettledNow(userId) && !isFoundSince(userId))) continue
    const user = o.users.find(candidate => candidate.id === userId)
    if (!user || o.removedUserIds.includes(userId)) {
      removed.push({ userId, matchedBy: [], lifecycleState: 'deleted' })
    } else if (
      !matches.some(match => match.userId === userId) &&
      (!somebodyElse.has(userId) || isFoundSince(userId))
    ) {
      lost.push({ userId, matchedBy: [], lifecycleState: user.lifecycleState })
    }
  }
  return { removed, lost }
}

const sameGenerations = (one: UserGenerations | null, other: UserGenerations) =>
  one?.lifecycleVersion === other.lifecycleVersion &&
  one.passwordAuthGeneration === other.passwordAuthGeneration &&
  one.adminAuthorityGeneration === other.adminAuthorityGeneration

/** Whether another administrator, or the member confirmed for them, has an address of this one. */
function sharesAddress(view: View, o: SourceObservation): boolean {
  const addressOfMember = (userId: string | null | undefined) => {
    const member = o.users.find(user => user.id === userId)
    return member ? addressOf(member) : null
  }
  const own = [addressOf(view.admin), addressOfMember(view.confirmed?.userId)]
  const isOwn = (address: AddressFact | null) =>
    own.some(mine => addressMatches(mine, address).length > 0)
  return o.admins
    .filter(other => other.id !== view.admin.id)
    .some(other => {
      if (isOwn(addressOf(other))) return true
      const plan = o.plans.find(candidate => candidate.legacyAdminId === other.id)
      // Only a decision that is still current binds the member's address.
      return (
        isOwn(addressOfMember(plan?.resolution?.targetUserId)) &&
        viewOf(other, o).confirmed !== null
      )
    })
}

/**
 * Whether the member may belong to another administrator who is or was linked
 * to them. That link stops counting when a decision about the other
 * administrator says that the member is somebody else. A revoked one also stops
 * when that decision confirms another member, or while this administrator's own
 * link is active.
 */
function belongsToAnother(userId: string, view: View, o: SourceObservation): boolean {
  const links = o.links.filter(link => link.userId === userId)
  const linkedHere = links.some(link => link.adminId === view.admin.id && link.state === 'active')
  return links.some(link => {
    if (link.adminId === view.admin.id) return false
    if (linkedHere && link.state !== 'active') return false
    const other = o.admins.find(admin => admin.id === link.adminId)
    if (!other) return true
    const { confirmed, somebodyElse } = viewOf(other, o)
    if (somebodyElse.has(userId)) return false
    return link.state === 'active' || !confirmed || confirmed.userId === userId
  })
}

/**
 * Which member account is this administrator's, or what is in the way. When the
 * observation leaves a doubt, the answer is a blocker: a wrong match would
 * merge two people, and a missed one would give a person a second account.
 */
export function classifyAdmin(adminId: string, o: SourceObservation): AdminClassification {
  const admin = o.admins.find(candidate => candidate.id === adminId)
  if (!admin) throw new Error(`administrator ${adminId} is not in this observation`)
  const view = viewOf(admin, o)
  const { digest, plan, confirmed, somebodyElse } = view
  const contenders = contendersOf(view, o)
  const open = contenders.filter(contender => !somebodyElse.has(contender.userId))
  const { removed, lost } = unsettledOf(view, o)
  const unsettled = [...removed, ...lost]

  const targetUserId =
    unsettled[0]?.userId ??
    confirmed?.userId ??
    (contenders.length === 1 ? (open[0]?.userId ?? null) : null)
  // While a member is unsettled no account is chosen, so no password is judged.
  const target: UserFact | null =
    (unsettled.length === 0 && o.users.find(user => user.id === targetUserId)) || null

  const found = new Set<Blocker>()
  const add = (blocker: Blocker, applies: boolean) => {
    if (applies) found.add(blocker)
  }

  const address = addressOf(admin)
  const atAddress = contenders.filter(hasAddress)
  add('EMAIL_MISSING', address === null)
  add(
    'ADDRESS_BINDING_CONFLICT',
    atAddress.length > 1 ||
      atAddress.some(contender => somebodyElse.has(contender.userId)) ||
      sharesAddress(view, o)
  )
  add('SAME_PERSON_UNVERIFIED', confirmed === null && open.length > 0)

  const isActive = (contender: Contender) => contender.lifecycleState === 'active'
  add('RETIRED_TARGET', ![...contenders, ...lost].every(isActive))
  add('TARGET_USER_REMOVED', removed.length > 0)
  const stored = plan?.resolution
  const decidedUser =
    stored?.disposition === 'same_person' && o.users.find(user => user.id === stored.targetUserId)
  add(
    'TARGET_CHANGED',
    lost.some(isActive) ||
      (!!decidedUser && !sameGenerations(stored!.targetGenerations, decidedUser))
  )

  // A decision for one of the members that links name also settles which link counts.
  const named =
    confirmed && isNamed(confirmed)
      ? open.filter(match => match === confirmed || !hasAddress(match))
      : open.filter(isNamed)
  add('LINKED_EMAIL_DIVERGENCE', address !== null && named.some(match => !hasAddress(match)))
  add(
    'RELATIONSHIP_EMAIL_CONFLICT',
    named.length > 0 && atAddress.some(contender => !named.includes(contender))
  )
  add('HISTORICAL_LINK_AMBIGUITY', named.length > 1)
  add(
    'RELATIONSHIP_CONFLICT',
    open.some(contender => belongsToAnother(contender.userId, view, o))
  )

  add(
    'CREDENTIAL_CONFLICT',
    confirmed === null &&
      target !== null &&
      target.credential.class !== 'absent' &&
      admin.credential.class !== 'absent' &&
      !isSamePassword(target.credential, admin.credential)
  )
  // The password that would be kept: the member's, or the administrator's for a new account.
  const isNewAccount = contenders.length === 0 && unsettled.length === 0
  const kept = (target ?? (isNewAccount ? admin : null))?.credential.class
  add('CREDENTIAL_FORMAT_UNSUPPORTED', kept === 'unsupported')
  add('CREDENTIAL_COMPATIBILITY_UNVERIFIED', kept === 'unverified')
  add('TARGET_CREDENTIAL_MISSING', kept === 'absent')

  const disabled = admin.status !== 'active'
  const blockers = disabled ? [] : BLOCKERS.filter(blocker => found.has(blocker))
  return {
    classification: disabled
      ? 'disabled_source'
      : blockers.length > 0
        ? 'blocked'
        : contenders.length > 0
          ? 'existing_user'
          : 'absent_user',
    targetUserId,
    blockers,
    contenders: [
      ...contenders,
      ...unsettled.filter(({ userId }) => !contenders.some(match => match.userId === userId)),
    ].sort(byText(contender => contender.userId)),
    source: admin.credential.class,
    target: target?.credential.class ?? null,
    digest,
  }
}

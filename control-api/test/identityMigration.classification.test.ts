import { describe, expect, it } from 'vitest'
import bcrypt from 'bcryptjs'
import fc from 'fast-check'
import { createHash } from 'node:crypto'
import { isSupportedMemberPasswordHash } from '../src/services/auth/passwordCredentialVerification.js'
import {
  classifyAdmin,
  classifyCredential,
  resolutionToStore,
} from '../src/services/identityMigration/classification.js'
import type {
  AdminClassification,
  AdminFact,
  Blocker,
  LinkFact,
  OidcFact,
  PlanFact,
  SourceObservation,
  StoredResolution,
  UserFact,
} from '../src/services/identityMigration/types.js'

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

/** A bcrypt-shaped value, put together at runtime. Different labels give different values. */
function fixtureHash(label: string, cost = '12', version = '2b'): string {
  return ['', version, cost, sha256(`fixture-${label}`).slice(0, 53)].join('$')
}

const HASH_PREFIX = '$' + '2'

function storedAddress(email: string) {
  return {
    email,
    emailLower: email.toLowerCase(),
    emailLowerBtrim: email.replace(/^ +| +$/g, '').toLowerCase(),
  }
}

function admin(id: string, email: string | null, over: Partial<AdminFact> = {}): AdminFact {
  return {
    id,
    ...(email === null
      ? { email: null, emailLower: null, emailLowerBtrim: null }
      : storedAddress(email)),
    username: `name-of-${id}`,
    role: 'admin',
    status: 'active',
    sessionVersion: 1,
    credential: classifyCredential(fixtureHash(id)),
    ...over,
  } as AdminFact
}

function user(id: string, email: string, over: Partial<UserFact> = {}): UserFact {
  return {
    id,
    ...storedAddress(email),
    lifecycleState: 'active',
    lifecycleVersion: '1',
    passwordAuthGeneration: '1',
    adminAuthorityGeneration: '1',
    credential: classifyCredential(fixtureHash(id)),
    ...over,
  }
}

function link(adminId: string, userId: string, over: Partial<LinkFact> = {}): LinkFact {
  return {
    id: `link-${adminId}-${userId}`,
    lineageId: `lineage-${adminId}-${userId}`,
    generation: 1,
    userId,
    adminId,
    source: 'initial_setup',
    state: 'active',
    rowVersion: '1',
    ...over,
  }
}

function oidcLink(userId: string, subject: string): OidcFact {
  return { connectionId: 'fixture-idp', issuer: 'https://idp.example.com', subject, userId }
}

function observed(facts: Partial<SourceObservation>): SourceObservation {
  return {
    admins: [],
    users: [],
    links: [],
    oidcLinks: [],
    removedUserIds: [],
    plans: [],
    ...facts,
  }
}

const planOf = (o: SourceObservation, adminId: string) =>
  o.plans.find(plan => plan.legacyAdminId === adminId)

function withPlan(o: SourceObservation, plan: PlanFact): SourceObservation {
  const others = o.plans.filter(other => other.legacyAdminId !== plan.legacyAdminId)
  return { ...o, plans: [...others, plan] }
}

/** The plan row that a classification of this administrator leaves behind. */
function classified(o: SourceObservation, adminId: string): SourceObservation {
  const result = classifyAdmin(adminId, o)
  const plan = planOf(o, adminId)
  return withPlan(o, {
    legacyAdminId: adminId,
    proposedUserId: `proposed-for-${adminId}`,
    observedTargetUserId: result.targetUserId,
    contenderIds: result.contenders.map(contender => contender.userId),
    revision: (plan?.revision ?? 0) + 1,
    observationDigest: result.digest,
    resolution: resolutionToStore(plan?.resolution ?? null, result.digest),
  })
}

/** The plan row that a decision leaves behind when it was taken on this observation. */
function decided(
  before: SourceObservation,
  adminId: string,
  disposition: StoredResolution['disposition'],
  targetUserId: string | null,
  over: Partial<StoredResolution> = {}
): SourceObservation {
  const o = classified(before, adminId)
  const plan = planOf(o, adminId)!
  const target = o.users.find(candidate => candidate.id === targetUserId)
  return classified(
    withPlan(o, {
      ...plan,
      resolution: {
        disposition,
        targetUserId,
        distinctUserIds: [],
        observedDigest: plan.observationDigest,
        observedRevision: plan.revision,
        observedTargetUserId: plan.observedTargetUserId,
        targetGenerations: target
          ? {
              lifecycleVersion: target.lifecycleVersion,
              passwordAuthGeneration: target.passwordAuthGeneration,
              adminAuthorityGeneration: target.adminAuthorityGeneration,
            }
          : null,
        corroboration: {
          identityRecord: 'fixture: staff register entry',
          controlOfBothAccounts: 'fixture: signed in to both',
        },
        reason: 'fixture',
        ...over,
      },
    }),
    adminId
  )
}

/** The same observation with one user, administrator or link changed. */
function withUser(o: SourceObservation, id: string, over: Partial<UserFact>): SourceObservation {
  return { ...o, users: o.users.map(fact => (fact.id === id ? { ...fact, ...over } : fact)) }
}
function withAdmin(o: SourceObservation, id: string, over: Partial<AdminFact>): SourceObservation {
  return {
    ...o,
    admins: o.admins.map(fact => (fact.id === id ? ({ ...fact, ...over } as AdminFact) : fact)),
  }
}
function withoutUser(o: SourceObservation, id: string): SourceObservation {
  return {
    ...o,
    users: o.users.filter(fact => fact.id !== id),
    removedUserIds: [...o.removedUserIds, id],
  }
}

const blockersOf = (o: SourceObservation, adminId = 'ana') => classifyAdmin(adminId, o).blockers

function expectAbsent(o: SourceObservation, adminId = 'ana') {
  expect(classifyAdmin(adminId, o)).toMatchObject({
    classification: 'absent_user',
    targetUserId: null,
    blockers: [],
    contenders: [],
    source: 'supported',
    target: null,
  })
}

function expectExisting(o: SourceObservation, userId: string, adminId = 'ana') {
  expect(classifyAdmin(adminId, o)).toMatchObject({
    classification: 'existing_user',
    targetUserId: userId,
    blockers: [],
    contenders: [{ userId, lifecycleState: 'active' }],
    target: 'supported',
  })
}

const ANA = 'ana@example.com'
const BEA = 'bea@example.com'

/** One administrator and one member with the same address, and different passwords. */
const twins = () => observed({ admins: [admin('ana', ANA)], users: [user('member', ANA)] })

describe('classifyCredential', () => {
  it.each(['2a', '2b', '2y'])('bcrypt %s with cost 12 is supported', version => {
    const hash = fixtureHash('credential', '12', version)
    expect(classifyCredential(hash)).toEqual({
      class: 'supported',
      algorithm: 'bcrypt',
      cost: 12,
      fingerprint: sha256(`identity-migration-v1:${hash}`),
    })
  })

  it('a cost-10 hash is unsupported', () => {
    const hash = fixtureHash('credential', '10')
    expect(classifyCredential(hash)).toEqual({
      class: 'unsupported',
      algorithm: 'bcrypt',
      cost: 10,
      fingerprint: sha256(`identity-migration-v1:${hash}`),
    })
  })

  it.each([
    ['a bcrypt variant that sign-in refuses', fixtureHash('x', '12', '2x'), 'bcrypt', 12],
    [
      'argon2id',
      ['', 'argon2id', 'v=19', 'm=65536,t=3,p=4', 'fixture'].join('$'),
      'argon2id',
      null,
    ],
    ['scrypt', ['', 'scrypt', 'ln=16,r=8,p=1', 'fixture'].join('$'), 'scrypt', null],
    ['pbkdf2', ['', 'pbkdf2-sha256', '29000', 'fixture'].join('$'), 'pbkdf2-sha256', null],
  ])('%s is unsupported', (_name, hash, algorithm, cost) => {
    expect(classifyCredential(hash)).toMatchObject({ class: 'unsupported', algorithm, cost })
  })

  it.each([
    ['text', 'fixture-text'],
    ['a truncated bcrypt value', fixtureHash('x').slice(0, -1)],
    ['a bcrypt value with a line break', `${fixtureHash('x')}\n`],
    ['a cost that bcrypt does not have', fixtureHash('x', '99')],
    ['only spaces', '   '],
  ])('an unparseable hash is unverified, and has no fingerprint: %s', (_name, hash) => {
    expect(classifyCredential(hash)).toEqual({
      class: 'unverified',
      algorithm: null,
      cost: null,
      fingerprint: null,
    })
  })

  it.each([null, ''])('no stored password (%j) is absent', hash => {
    expect(classifyCredential(hash)).toEqual({
      class: 'absent',
      algorithm: null,
      cost: null,
      fingerprint: null,
    })
  })

  it('says supported exactly when member sign-in accepts the value', () => {
    const real = bcrypt.hashSync('fixture-password', 12)
    const lowCost = bcrypt.hashSync('fixture-password', 4)
    expect(isSupportedMemberPasswordHash(real)).toBe(true)
    expect(isSupportedMemberPasswordHash(lowCost)).toBe(false)
    const values = [real, lowCost, null, '', 'fixture-text', fixtureHash('x', '10'), `${real}\n`]
    for (const value of values) {
      expect(classifyCredential(value).class === 'supported').toBe(
        isSupportedMemberPasswordHash(value)
      )
    }
  })
})

describe('comparators', () => {
  const matchedBy = (
    adminEmail: string,
    member: UserFact,
    facts: Partial<SourceObservation> = {}
  ) =>
    classifyAdmin(
      'ana',
      observed({ admins: [admin('ana', adminEmail)], users: [member], ...facts })
    ).contenders[0]?.matchedBy

  it('exact, lower and the rest all name an identical address', () => {
    expect(matchedBy(ANA, user('member', ANA))).toEqual([
      'exact',
      'lower',
      'lower_btrim',
      'js_trim_lower',
      'oidc_claim',
      'planned_address',
    ])
  })

  it('lower: another case is not exact', () => {
    expect(matchedBy(ANA, user('member', 'Ana@Example.com'))).toEqual([
      'lower',
      'lower_btrim',
      'js_trim_lower',
      'oidc_claim',
    ])
  })

  // PostgreSQL maps U+0130 to a plain "i" in most locales; JavaScript adds a
  // combining dot. A database with the C locale lowercases ASCII only.
  it.each([
    ['lower', ''],
    ['lower_btrim', ' '],
    ['js_trim_lower', '\t'],
  ])('%s: uses both what the database and what JavaScript answer', (comparator, before) => {
    const dotted = user('member', `${before}\u0130da@example.com`, {
      emailLower: `${before}ida@example.com`,
      emailLowerBtrim: `${before}ida@example.com`.replace(/^ +/, ''),
    })
    expect(dotted.email.trim().toLowerCase()).not.toBe('ida@example.com')
    expect(matchedBy('ida@example.com', dotted)).toContain(comparator)

    const accented = user('member', `${before}\u00c9va@example.com`, {
      emailLower: `${before}\u00c9va@example.com`,
      emailLowerBtrim: `${before}\u00c9va@example.com`.replace(/^ +/, ''),
    })
    expect(matchedBy('\u00e9va@example.com', accented)).toContain(comparator)
  })

  it('lower_btrim: spaces around the address', () => {
    expect(matchedBy(ANA, user('member', ' Ana@example.com '))).toEqual([
      'lower_btrim',
      'js_trim_lower',
    ])
  })

  it('js_trim_lower: tabs and newlines, which btrim keeps', () => {
    expect(matchedBy(ANA, user('member', '\tana@example.com\n'))).toEqual(['js_trim_lower'])
  })

  it('operator_link: active or revoked, whatever the address', () => {
    const member = user('member', BEA)
    expect(matchedBy(ANA, member, { links: [link('ana', 'member')] })).toEqual(['operator_link'])
    expect(
      matchedBy(ANA, member, { links: [link('ana', 'member', { state: 'revoked' })] })
    ).toEqual(['operator_link'])
    expect(matchedBy(ANA, member, { links: [link('someone-else', 'member')] })).toBeUndefined()
  })

  it('oidc_claim: a linked provider identity whose subject is the address', () => {
    const member = user('member', BEA)
    expect(matchedBy(ANA, member, { oidcLinks: [oidcLink('member', 'Ana@example.com')] })).toEqual([
      'oidc_claim',
    ])
    expect(matchedBy(ANA, member, { oidcLinks: [oidcLink('member', 'opaque')] })).toBeUndefined()
  })

  it('planned_address: the member already holds the address a new account would get', () => {
    expect(matchedBy(' Ana@example.com', user('member', ANA))).toEqual([
      'lower_btrim',
      'js_trim_lower',
      'planned_address',
    ])
  })

  it('names nobody for another address, and lists contenders by user id', () => {
    expect(matchedBy(ANA, user('member', BEA))).toBeUndefined()
    const users = [user('member-2', 'ANA@example.com'), user('member-1', ANA)]
    const result = classifyAdmin('ana', observed({ admins: [admin('ana', ANA)], users }))
    expect(result.contenders.map(contender => contender.userId)).toEqual(['member-1', 'member-2'])
  })
})

describe('an administrator without a member account', () => {
  it('with a supported password and no match, is absent_user', () => {
    expectAbsent(observed({ admins: [admin('ana', ANA)], users: [user('other', BEA)] }))
  })

  it('EMAIL_MISSING: an administrator without an email is blocked and the others still classify', () => {
    const admins = [admin('ana', null), admin('blank', ' \t'), admin('bea', BEA)]
    // A member with an empty address is nobody's match.
    const o = observed({ admins, users: [user('member', '')] })
    for (const id of ['ana', 'blank']) {
      expect(classifyAdmin(id, o)).toMatchObject({
        classification: 'blocked',
        blockers: ['EMAIL_MISSING'],
        contenders: [],
      })
    }
    expectAbsent(o, 'bea')
    // Cleared by adding an address.
    expectAbsent(withAdmin(o, 'ana', storedAddress(ANA)))
  })

  it.each([
    ['CREDENTIAL_FORMAT_UNSUPPORTED', fixtureHash('old', '10')],
    ['CREDENTIAL_COMPATIBILITY_UNVERIFIED', 'fixture-text'],
    ['TARGET_CREDENTIAL_MISSING', ''],
  ] as const)('%s: the password a new account would get cannot be used', (blocker, hash) => {
    const o = observed({ admins: [admin('ana', ANA, { credential: classifyCredential(hash) })] })
    expect(classifyAdmin('ana', o)).toMatchObject({
      classification: 'blocked',
      blockers: [blocker],
      targetUserId: null,
      target: null,
    })
    // Cleared when the administrator sets a new one.
    expectAbsent(withAdmin(o, 'ana', { credential: classifyCredential(fixtureHash('new')) }))
  })
})

describe('SAME_PERSON_UNVERIFIED and CREDENTIAL_CONFLICT', () => {
  it('a match is blocked until a decision with both corroborations says it is the same person', () => {
    const o = twins()
    expect(classifyAdmin('ana', o)).toMatchObject({
      classification: 'blocked',
      targetUserId: 'member',
      blockers: ['SAME_PERSON_UNVERIFIED', 'CREDENTIAL_CONFLICT'],
      source: 'supported',
      target: 'supported',
    })
    expectExisting(decided(o, 'ana', 'same_person', 'member'), 'member')
  })

  it('an equal hash does not prove the same person', () => {
    const credential = classifyCredential(fixtureHash('copied'))
    const o = withUser(withAdmin(twins(), 'ana', { credential }), 'member', { credential })
    expect(blockersOf(o)).toEqual(['SAME_PERSON_UNVERIFIED'])
  })

  it('an initial_setup link alone does not prove the same person', () => {
    const o = { ...twins(), links: [link('ana', 'member', { source: 'initial_setup' })] }
    expect(blockersOf(o)).toEqual(['SAME_PERSON_UNVERIFIED', 'CREDENTIAL_CONFLICT'])
  })

  it.each([
    ['identityRecord', { identityRecord: ' ', controlOfBothAccounts: 'fixture' }],
    ['controlOfBothAccounts', { identityRecord: 'fixture', controlOfBothAccounts: '' }],
  ])('a decision without %s proves nothing', (_name, corroboration) => {
    const o = decided(twins(), 'ana', 'same_person', 'member', { corroboration })
    expect(blockersOf(o)).toContain('SAME_PERSON_UNVERIFIED')
  })

  it('two passwords without a fingerprint never count as equal', () => {
    const credential = classifyCredential('fixture-text')
    const o = withAdmin(withUser(twins(), 'member', { credential }), 'ana', { credential })
    expect(blockersOf(o)).toContain('CREDENTIAL_CONFLICT')
  })

  it('an administrator without a password has none that could differ', () => {
    const o = withAdmin(twins(), 'ana', { credential: classifyCredential('') })
    expect(blockersOf(o)).toEqual(['SAME_PERSON_UNVERIFIED'])
  })

  it('a decision taken on something else proves nothing', () => {
    const o = decided(twins(), 'ana', 'same_person', 'member')
    const changed = withAdmin(o, 'ana', { credential: classifyCredential(fixtureHash('new')) })
    expect(blockersOf(changed)).toEqual(['SAME_PERSON_UNVERIFIED', 'CREDENTIAL_CONFLICT'])
  })

  it('the member password is kept, so an old administrator hash does not matter', () => {
    const credential = classifyCredential(fixtureHash('old', '10'))
    const o = withAdmin(twins(), 'ana', { credential })
    expect(blockersOf(o)).not.toContain('CREDENTIAL_FORMAT_UNSUPPORTED')
    const settled = decided(o, 'ana', 'same_person', 'member')
    expectExisting(settled, 'member')
    expect(classifyAdmin('ana', settled).source).toBe('unsupported')
  })
})

describe('the password of the matching member', () => {
  it('TARGET_CREDENTIAL_MISSING: a matched member without a password is blocked, and clears once they set one', () => {
    // Also when the member can sign in with OIDC.
    const o = {
      ...withUser(twins(), 'member', { credential: classifyCredential(null) }),
      oidcLinks: [oidcLink('member', 'opaque')],
    }
    expect(classifyAdmin('ana', o)).toMatchObject({
      blockers: ['SAME_PERSON_UNVERIFIED', 'TARGET_CREDENTIAL_MISSING'],
      target: 'absent',
    })
    expect(blockersOf(decided(o, 'ana', 'same_person', 'member'))).toEqual([
      'TARGET_CREDENTIAL_MISSING',
    ])
    const set = withUser(o, 'member', {
      credential: classifyCredential(fixtureHash('set')),
      passwordAuthGeneration: '2',
    })
    expect(blockersOf(set)).not.toContain('TARGET_CREDENTIAL_MISSING')
    expectExisting(decided(set, 'ana', 'same_person', 'member'), 'member')
  })

  it.each([
    ['CREDENTIAL_FORMAT_UNSUPPORTED', fixtureHash('old', '10')],
    ['CREDENTIAL_COMPATIBILITY_UNVERIFIED', 'fixture-text'],
  ] as const)('%s: the member password that would be kept cannot be used', (blocker, hash) => {
    const o = withUser(twins(), 'member', { credential: classifyCredential(hash) })
    expect(blockersOf(decided(o, 'ana', 'same_person', 'member'))).toEqual([blocker])
    const set = withUser(o, 'member', {
      credential: classifyCredential(fixtureHash('set')),
      passwordAuthGeneration: '2',
    })
    expectExisting(decided(set, 'ana', 'same_person', 'member'), 'member')
  })
})

describe('ADDRESS_BINDING_CONFLICT', () => {
  it.each(['ANA@example.com', ' ana@example.com ', '\tana@example.com'])(
    'two administrators that differ by case or spaces are both blocked: %j',
    other => {
      const o = observed({ admins: [admin('ana', ANA), admin('bea', other)] })
      expect(blockersOf(o, 'ana')).toEqual(['ADDRESS_BINDING_CONFLICT'])
      expect(blockersOf(o, 'bea')).toEqual(['ADDRESS_BINDING_CONFLICT'])
      // Cleared by correcting one address.
      const corrected = withAdmin(o, 'bea', storedAddress(BEA))
      expectAbsent(corrected, 'ana')
      expectAbsent(corrected, 'bea')
    }
  )

  it('a disabled administrator holding the address still counts as a contender', () => {
    const o = observed({
      admins: [admin('ana', ANA), admin('gone', ` ${ANA}`, { status: 'disabled' })],
    })
    expect(blockersOf(o)).toEqual(['ADDRESS_BINDING_CONFLICT'])
  })

  it('two members with the address are a conflict that no decision settles', () => {
    const o = observed({
      admins: [admin('ana', ANA)],
      users: [user('member', ANA), user('double', 'ANA@example.com')],
    })
    expect(classifyAdmin('ana', o)).toMatchObject({
      targetUserId: null,
      target: null,
      blockers: ['ADDRESS_BINDING_CONFLICT', 'SAME_PERSON_UNVERIFIED'],
    })
    expect(blockersOf(decided(o, 'ana', 'same_person', 'member'))).toEqual([
      'ADDRESS_BINDING_CONFLICT',
    ])
    // Whose password would be kept is still open, so none is judged.
    const old = withAdmin(o, 'ana', { credential: classifyCredential(fixtureHash('old', '10')) })
    expect(blockersOf(old)).toEqual(blockersOf(o))
    const corrected = withUser(o, 'double', storedAddress(BEA))
    expectExisting(decided(corrected, 'ana', 'same_person', 'member'), 'member')
  })

  it('two plans that converge on one address are both blocked', () => {
    // Bea was decided to be the member that has the address of Ana.
    const o = observed({
      admins: [admin('ana', ANA), admin('bea', BEA)],
      users: [user('member', ANA)],
      links: [link('bea', 'member')],
    })
    const both = decided(decided(o, 'ana', 'same_person', 'member'), 'bea', 'same_person', 'member')
    expect(blockersOf(both, 'ana')).toContain('ADDRESS_BINDING_CONFLICT')
    expect(blockersOf(both, 'bea')).toContain('ADDRESS_BINDING_CONFLICT')
    // A plan whose decision was taken on something else holds no address.
    const stale = withAdmin(both, 'bea', { sessionVersion: 2 })
    expect(blockersOf(stale, 'ana')).not.toContain('ADDRESS_BINDING_CONFLICT')
  })

  it('two plans that converge on two spellings of one address are both blocked', () => {
    const o = observed({
      admins: [admin('ana', 'one@example.com'), admin('bea', 'two@example.com')],
      users: [user('member-1', 'shared@example.com'), user('member-2', ' Shared@example.com')],
      links: [link('ana', 'member-1'), link('bea', 'member-2')],
    })
    const both = decided(
      decided(o, 'ana', 'same_person', 'member-1'),
      'bea',
      'same_person',
      'member-2'
    )
    expect(blockersOf(both, 'ana')).toContain('ADDRESS_BINDING_CONFLICT')
    expect(blockersOf(both, 'bea')).toContain('ADDRESS_BINDING_CONFLICT')
  })

  it('an address match that belongs to somebody else stays blocked until one address changes', () => {
    const o = decided(twins(), 'ana', 'distinct_person', 'member')
    expect(classifyAdmin('ana', o)).toMatchObject({
      blockers: ['ADDRESS_BINDING_CONFLICT'],
      targetUserId: null,
      target: null,
      contenders: [{ userId: 'member' }],
    })
    expectAbsent(withUser(o, 'member', { ...storedAddress(BEA), passwordAuthGeneration: '2' }))
  })

  it('an address swap between two administrators clears', () => {
    const o = observed({ admins: [admin('ana', ANA), admin('bea', BEA)] })
    const before = classified(classified(o, 'ana'), 'bea')
    const swapped = withAdmin(
      withAdmin(before, 'ana', storedAddress(BEA)),
      'bea',
      storedAddress(ANA)
    )
    expectAbsent(swapped, 'ana')
    expectAbsent(swapped, 'bea')
  })
})

describe('a matching member who is retired, removed or changed', () => {
  const retired = { lifecycleState: 'retired', lifecycleVersion: '2' }

  it('RETIRED_TARGET: no decision clears it while the member still matches', () => {
    const o = withUser(twins(), 'member', retired)
    expect(blockersOf(o)).toContain('RETIRED_TARGET')
    expect(blockersOf(decided(o, 'ana', 'same_person', 'member'))).toEqual(['RETIRED_TARGET'])
    expect(blockersOf(decided(o, 'ana', 'distinct_person', null))).toContain('RETIRED_TARGET')
  })

  it.each<[string, SourceObservation]>([
    [
      'retired first',
      withAdmin(classified(withUser(twins(), 'member', retired), 'ana'), 'ana', storedAddress(BEA)),
    ],
    [
      'retired later',
      withUser(
        classified(withAdmin(classified(twins(), 'ana'), 'ana', storedAddress(BEA)), 'ana'),
        'member',
        retired
      ),
    ],
  ])('RETIRED_TARGET: another address needs a decision as well: %s', (_name, o) => {
    const blocked = {
      classification: 'blocked',
      blockers: ['RETIRED_TARGET'],
      targetUserId: 'member',
      contenders: [{ userId: 'member', matchedBy: [], lifecycleState: 'retired' }],
      target: null,
    }
    expect(classifyAdmin('ana', o)).toMatchObject(blocked)
    expect(classifyAdmin('ana', classified(classified(o, 'ana'), 'ana'))).toMatchObject(blocked)
    // It ends with a decision that allows a new account, or for another member.
    const allowed = decided(o, 'ana', 'distinct_person', null)
    expectAbsent(allowed)
    expectAbsent(classified(allowed, 'ana'))
    const present = { ...o, users: [...o.users, user('present', BEA)] }
    expect(blockersOf(present)).toEqual(['SAME_PERSON_UNVERIFIED', 'RETIRED_TARGET'])
    expectExisting(decided(present, 'ana', 'same_person', 'present'), 'present')
  })

  it('RETIRED_TARGET: counts for a retired member that only a link names', () => {
    const o = observed({
      admins: [admin('ana', ANA)],
      users: [user('member', BEA, { lifecycleState: 'retired' })],
      links: [link('ana', 'member', { state: 'revoked' })],
    })
    expect(blockersOf(o)).toContain('RETIRED_TARGET')
  })

  it('TARGET_USER_REMOVED: a removed member is never replaced without a new decision', () => {
    const o = withoutUser(decided(twins(), 'ana', 'same_person', 'member'), 'member')
    expect(classifyAdmin('ana', o)).toMatchObject({
      classification: 'blocked',
      blockers: ['TARGET_USER_REMOVED'],
      targetUserId: 'member',
      contenders: [{ userId: 'member', matchedBy: [], lifecycleState: 'deleted' }],
      target: null,
    })
    // Classifying again changes nothing.
    const again = classified(classified(o, 'ana'), 'ana')
    expect(blockersOf(again)).toEqual(['TARGET_USER_REMOVED'])
    // Cleared by a decision that allows a new account.
    expectAbsent(decided(again, 'ana', 'distinct_person', null))
  })

  it('TARGET_USER_REMOVED: also for a match that was only observed', () => {
    const o = withoutUser(classified(twins(), 'ana'), 'member')
    expect(blockersOf(o)).toEqual(['TARGET_USER_REMOVED'])
  })

  it('TARGET_USER_REMOVED: also when the plan has named nobody since the decision', () => {
    // A second member with the address appears, so the plan names no single one.
    const decision = decided(twins(), 'ana', 'same_person', 'member')
    const doubled = { ...decision, users: [...decision.users, user('double', ` ${ANA}`)] }
    const later = classified(doubled, 'ana')
    expect(planOf(later, 'ana')!.observedTargetUserId).toBeNull()
    const o = withoutUser({ ...later, users: decision.users }, 'member')
    const forgotten = withPlan(o, { ...planOf(o, 'ana')!, contenderIds: [] })
    expect(blockersOf(forgotten)).toEqual(['TARGET_USER_REMOVED'])
  })

  it('TARGET_USER_REMOVED: says nothing about a password, since no account is chosen', () => {
    const credential = classifyCredential(fixtureHash('old', '10'))
    const o = withoutUser(classified(withAdmin(twins(), 'ana', { credential }), 'ana'), 'member')
    expect(blockersOf(o)).toEqual(['TARGET_USER_REMOVED'])
  })

  it('TARGET_USER_REMOVED: also when nothing recorded the removal, or the id came back', () => {
    const o = withoutUser(classified(twins(), 'ana'), 'member')
    expect(blockersOf({ ...o, removedUserIds: [] })).toEqual(['TARGET_USER_REMOVED'])
    const back = { ...o, users: [user('member', ANA)] }
    expect(blockersOf(back)).toContain('TARGET_USER_REMOVED')
    expect(classifyAdmin('ana', back).contenders).toHaveLength(1)
  })

  it('TARGET_USER_REMOVED: a link to a user that is gone is not ignored', () => {
    const o = observed({ admins: [admin('ana', ANA)], links: [link('ana', 'gone')] })
    expect(blockersOf(o)).toEqual(['TARGET_USER_REMOVED'])
  })

  it('TARGET_USER_REMOVED: a new holder of the address needs a decision of their own', () => {
    const o = withoutUser(decided(twins(), 'ana', 'same_person', 'member'), 'member')
    const replaced = classified({ ...o, users: [user('newcomer', ANA)] }, 'ana')
    expect(classifyAdmin('ana', replaced)).toMatchObject({ targetUserId: 'member' })
    expect(blockersOf(replaced)).toEqual(
      expect.arrayContaining(['SAME_PERSON_UNVERIFIED', 'TARGET_USER_REMOVED'])
    )
    expectExisting(decided(replaced, 'ana', 'same_person', 'newcomer'), 'newcomer')
  })

  it('TARGET_USER_REMOVED: saying that the newcomer is somebody else does not settle it', () => {
    const o = withoutUser(decided(twins(), 'ana', 'same_person', 'member'), 'member')
    const linked = {
      ...o,
      users: [user('newcomer', BEA)],
      links: [link('ana', 'newcomer')],
    }
    expect(blockersOf(decided(linked, 'ana', 'distinct_person', 'newcomer'))).toEqual([
      'TARGET_USER_REMOVED',
    ])
  })

  it('TARGET_USER_REMOVED: an earlier decision does not settle a later removal', () => {
    // The first member is removed and a new account is allowed. Then a second
    // member appears and is removed, so the sources look the same as before.
    const first = withoutUser(classified(twins(), 'ana'), 'member')
    const allowed = decided(first, 'ana', 'distinct_person', null)
    const second = classified({ ...allowed, users: [user('second', ANA)] }, 'ana')
    const removed = withoutUser(second, 'second')
    expect(classifyAdmin('ana', removed).digest).toBe(classifyAdmin('ana', allowed).digest)
    expect(blockersOf(removed)).toEqual(['TARGET_USER_REMOVED'])
  })

  it('TARGET_USER_REMOVED: is not forgotten while the administrator is disabled', () => {
    const o = withoutUser(classified(twins(), 'ana'), 'member')
    const disabled = classified(withAdmin(o, 'ana', { status: 'disabled' }), 'ana')
    expect(classifyAdmin('ana', disabled).targetUserId).toBe('member')
    expect(blockersOf(withAdmin(disabled, 'ana', { status: 'active' }))).toEqual([
      'TARGET_USER_REMOVED',
    ])
  })

  it.each([
    [
      'password',
      { credential: classifyCredential(fixtureHash('new')), passwordAuthGeneration: '2' },
    ],
    ['lifecycle', { lifecycleVersion: '2' }],
    ['administrator authority', { adminAuthorityGeneration: '2' }],
  ])('TARGET_CHANGED: the %s of the member changed since the decision', (_name, change) => {
    const o = withUser(decided(twins(), 'ana', 'same_person', 'member'), 'member', change)
    expect(blockersOf(o)).toContain('TARGET_CHANGED')
    expect(blockersOf(classified(o, 'ana'))).toContain('TARGET_CHANGED')
    expectExisting(decided(o, 'ana', 'same_person', 'member'), 'member')
  })

  it('TARGET_CHANGED: the member of the decision no longer matches', () => {
    // Without this, Ana would get a second account.
    const o = withAdmin(decided(twins(), 'ana', 'same_person', 'member'), 'ana', storedAddress(BEA))
    expect(blockersOf(o)).toEqual(['TARGET_CHANGED'])
    expectAbsent(decided(o, 'ana', 'distinct_person', 'member'))
  })
})

describe('a member who was observed and matches no more', () => {
  const lost = {
    classification: 'blocked',
    targetUserId: 'member',
    blockers: ['TARGET_CHANGED'],
    contenders: [{ userId: 'member', matchedBy: [], lifecycleState: 'active' }],
    target: null,
  }

  it.each<[string, (o: SourceObservation) => SourceObservation]>([
    ['the administrator', o => withAdmin(o, 'ana', storedAddress(BEA))],
    ['the member', o => withUser(o, 'member', storedAddress(BEA))],
  ])('is not forgotten when the address of %s changes before a decision', (_name, change) => {
    const o = change(classified(twins(), 'ana'))
    expect(classifyAdmin('ana', o)).toMatchObject(lost)
    // Classifying again changes nothing, also while the administrator is disabled.
    const disabled = classified(
      withAdmin(classified(o, 'ana'), 'ana', { status: 'disabled' }),
      'ana'
    )
    expect(classifyAdmin('ana', withAdmin(disabled, 'ana', { status: 'active' }))).toMatchObject(
      lost
    )
    // It ends with a decision that they are somebody else, or with equal addresses and a decision.
    expectAbsent(decided(o, 'ana', 'distinct_person', 'member'))
    const { email } = o.admins[0]!
    const aligned = withUser(classified(o, 'ana'), 'member', storedAddress(email!))
    expect(blockersOf(aligned)).toEqual(['SAME_PERSON_UNVERIFIED', 'CREDENTIAL_CONFLICT'])
    expectExisting(decided(aligned, 'ana', 'same_person', 'member'), 'member')
  })

  it('is not forgotten when the plan names them only as its target', () => {
    const o = withAdmin(classified(twins(), 'ana'), 'ana', storedAddress(BEA))
    const plan = { ...planOf(o, 'ana')!, contenderIds: [] }
    expect(classifyAdmin('ana', withPlan(o, plan))).toMatchObject(lost)
  })

  it('is not settled by a decision about an unrelated member', () => {
    const o = withAdmin(decided(twins(), 'ana', 'same_person', 'member'), 'ana', storedAddress(BEA))
    expect(classifyAdmin('ana', o)).toMatchObject(lost)
    const unrelated = { ...o, users: [...o.users, user('unrelated', 'unrelated@example.com')] }
    expect(
      classifyAdmin('ana', decided(unrelated, 'ana', 'distinct_person', 'unrelated'))
    ).toMatchObject(lost)
  })

  it('is not forgotten when there were several contenders', () => {
    // The link names somebody else, and the address the member of the administrator.
    const o = observed({
      admins: [admin('ana', ANA)],
      users: [user('member', ANA), user('linked', BEA)],
      links: [link('ana', 'linked')],
    })
    const moved = withUser(classified(o, 'ana'), 'member', storedAddress('new@example.com'))
    expect(blockersOf(moved)).toContain('TARGET_CHANGED')
    const decision = decided(moved, 'ana', 'distinct_person', 'linked')
    expect(classifyAdmin('ana', decision)).toMatchObject(lost)
    // Two decisions in a row settle both.
    const settled = decided(moved, 'ana', 'distinct_person', 'member')
    expect(classifyAdmin('ana', settled).contenders).toMatchObject([{ userId: 'linked' }])
    expectAbsent(decided(settled, 'ana', 'distinct_person', 'linked'))
  })

  it('needs one decision for each of several removed members', () => {
    const o = observed({
      admins: [admin('ana', ANA)],
      users: [user('member', ANA), user('double', ` ${ANA}`)],
    })
    const removed = withoutUser(withoutUser(classified(o, 'ana'), 'member'), 'double')
    expect(classifyAdmin('ana', removed)).toMatchObject({
      blockers: ['TARGET_USER_REMOVED'],
      targetUserId: 'double',
      contenders: [
        { userId: 'double', matchedBy: [], lifecycleState: 'deleted' },
        { userId: 'member', matchedBy: [], lifecycleState: 'deleted' },
      ],
    })
    const one = decided(removed, 'ana', 'distinct_person', null)
    expect(classifyAdmin('ana', one)).toMatchObject({
      blockers: ['TARGET_USER_REMOVED'],
      targetUserId: 'member',
      contenders: [{ userId: 'member' }],
    })
    expectAbsent(decided(one, 'ana', 'distinct_person', null))
  })

  it('is settled by a decision for the member who has the address now', () => {
    const o = withAdmin(classified(twins(), 'ana'), 'ana', storedAddress(BEA))
    const replaced = { ...o, users: [...o.users, user('present', BEA)] }
    expect(classifyAdmin('ana', replaced)).toMatchObject({
      targetUserId: 'member',
      blockers: ['SAME_PERSON_UNVERIFIED', 'TARGET_CHANGED'],
      contenders: [{ userId: 'member' }, { userId: 'present' }],
    })
    expectExisting(decided(replaced, 'ana', 'same_person', 'present'), 'present')
  })

  it('is settled by an earlier decision that they are somebody else, but a removal is not', () => {
    const o = decided(twins(), 'ana', 'distinct_person', 'member')
    expectAbsent(classified(withUser(o, 'member', storedAddress(BEA)), 'ana'))
    const removed = withoutUser(o, 'member')
    expect(blockersOf(removed)).toEqual(['TARGET_USER_REMOVED'])
    expectAbsent(decided(removed, 'ana', 'distinct_person', null))
    // Without both corroborations that decision proves nothing.
    const unproven = decided(twins(), 'ana', 'distinct_person', 'member', {
      corroboration: { identityRecord: 'fixture', controlOfBothAccounts: ' ' },
    })
    expect(blockersOf(withUser(unproven, 'member', storedAddress(BEA)))).toEqual(['TARGET_CHANGED'])
  })

  describe('when a later classification found them again', () => {
    const lostAgain = (o: SourceObservation) =>
      withUser(o, 'member', storedAddress('new@example.com'))

    it('is not settled by an earlier decision that they are somebody else', () => {
      // The administrator account is handed over to the person whose member it was not.
      const before = decided(twins(), 'ana', 'distinct_person', 'member')
      const handedOver = withAdmin(before, 'ana', {
        ...storedAddress(BEA),
        sessionVersion: 2,
        credential: classifyCredential(fixtureHash('new holder')),
      })
      const settled = classified(handedOver, 'ana')
      expectAbsent(settled)
      const found = classified(withUser(settled, 'member', storedAddress(BEA)), 'ana')
      expect(blockersOf(found)).toContain('SAME_PERSON_UNVERIFIED')

      const o = lostAgain(found)
      expect(classifyAdmin('ana', o)).toMatchObject(lost)
      expect(classifyAdmin('ana', classified(classified(o, 'ana'), 'ana'))).toMatchObject(lost)
      // A new decision settles them, and still does after another classification.
      const again = decided(o, 'ana', 'distinct_person', 'member')
      expectAbsent(again)
      expectAbsent(classified(classified(again, 'ana'), 'ana'))
    })

    it('is not settled by an earlier decision when the facts are those of that time again', () => {
      const away = lostAgain(classified(twins(), 'ana'))
      for (const target of ['member', null]) {
        const before = decided(away, 'ana', 'distinct_person', target)
        expectAbsent(before)
        const found = classified(withUser(before, 'member', storedAddress(ANA)), 'ana')
        const o = lostAgain(found)
        expect(classifyAdmin('ana', o).digest).toBe(classifyAdmin('ana', before).digest)
        expect(classifyAdmin('ana', o)).toMatchObject(lost)
        expect(classifyAdmin('ana', classified(classified(o, 'ana'), 'ana'))).toMatchObject(lost)
      }
    })
  })

  it('is also named when a decision was for them and they were retired since', () => {
    const o = withUser(decided(twins(), 'ana', 'same_person', 'member'), 'member', {
      lifecycleState: 'retired',
      lifecycleVersion: '2',
    })
    const moved = withAdmin(classified(o, 'ana'), 'ana', storedAddress(BEA))
    expect(classifyAdmin('ana', moved)).toMatchObject({
      blockers: ['RETIRED_TARGET', 'TARGET_CHANGED'],
      targetUserId: 'member',
      contenders: [{ userId: 'member', matchedBy: [], lifecycleState: 'retired' }],
    })
  })
})

describe('a decision that a later classification overruled', () => {
  // An administrator account is handed over by a change of its address alone.
  // The digest is the old one again once the address goes back.
  const handOver = (o: SourceObservation) =>
    classified(withAdmin(o, 'ana', storedAddress(BEA)), 'ana')
  const goBack = (o: SourceObservation) => withAdmin(o, 'ana', storedAddress(ANA))

  it('does not hide the linked member of the new holder', () => {
    const o = observed({
      admins: [admin('ana', ANA)],
      users: [user('member', BEA)],
      links: [link('ana', 'member')],
    })
    const before = decided(o, 'ana', 'distinct_person', 'member')
    expectAbsent(before)
    const back = goBack(handOver(before))
    expect(classifyAdmin('ana', back).digest).toBe(classifyAdmin('ana', before).digest)
    expect(classifyAdmin('ana', back)).toMatchObject({
      targetUserId: 'member',
      blockers: ['SAME_PERSON_UNVERIFIED', 'LINKED_EMAIL_DIVERGENCE', 'CREDENTIAL_CONFLICT'],
    })
    expectAbsent(decided(back, 'ana', 'distinct_person', 'member'))
  })

  it('does not confirm the member of the former holder', () => {
    const before = decided(twins(), 'ana', 'same_person', 'member')
    expectExisting(before, 'member')
    const handedOver = handOver(before)
    expect(blockersOf(handedOver)).toEqual(['TARGET_CHANGED'])
    const back = goBack(handedOver)
    expect(classifyAdmin('ana', back).digest).toBe(classifyAdmin('ana', before).digest)
    expect(blockersOf(back)).toEqual(['SAME_PERSON_UNVERIFIED', 'CREDENTIAL_CONFLICT'])
    expectExisting(decided(back, 'ana', 'same_person', 'member'), 'member')
  })
})

describe('resolutionToStore', () => {
  const digest = 'a'.repeat(64)
  const resolution = planOf(decided(twins(), 'ana', 'same_person', 'member'), 'ana')!.resolution!

  it('keeps a decision that was taken on this digest, and none', () => {
    const current = { ...resolution, observedDigest: digest }
    expect(resolutionToStore(current, digest)).toEqual(current)
    expect(resolutionToStore(null, digest)).toBeNull()
  })

  it('takes the digest from any other decision, for good, and nothing else', () => {
    const ended = { ...resolution, observedDigest: null }
    expect(resolutionToStore(resolution, digest)).toEqual(ended)
    expect(resolutionToStore(ended, digest)).toEqual(ended)
    expect(resolution.observedDigest).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('operator links', () => {
  const linkedElsewhere = (state = 'active') =>
    observed({
      admins: [admin('ana', ANA)],
      users: [user('member', BEA)],
      links: [link('ana', 'member', { state })],
    })

  it('LINKED_EMAIL_DIVERGENCE: a revoked link to a user with another email is still a contender', () => {
    for (const o of [linkedElsewhere('active'), linkedElsewhere('revoked')]) {
      expect(classifyAdmin('ana', o)).toMatchObject({
        contenders: [{ userId: 'member', matchedBy: ['operator_link'] }],
        blockers: ['SAME_PERSON_UNVERIFIED', 'LINKED_EMAIL_DIVERGENCE', 'CREDENTIAL_CONFLICT'],
      })
    }
  })

  it('LINKED_EMAIL_DIVERGENCE: says nothing when the administrator has no address', () => {
    const o = observed({
      admins: [admin('ana', null)],
      users: [user('member', BEA)],
      links: [link('ana', 'member')],
    })
    expect(blockersOf(decided(o, 'ana', 'same_person', 'member'))).toEqual(['EMAIL_MISSING'])
  })

  it('LINKED_EMAIL_DIVERGENCE: needs equal addresses and a decision', () => {
    const o = linkedElsewhere()
    expect(blockersOf(decided(o, 'ana', 'same_person', 'member'))).toEqual([
      'LINKED_EMAIL_DIVERGENCE',
    ])
    const agreed = withUser(o, 'member', { ...storedAddress(ANA), passwordAuthGeneration: '2' })
    expectExisting(decided(agreed, 'ana', 'same_person', 'member'), 'member')
  })

  it('LINKED_EMAIL_DIVERGENCE: a decision that the linked member is somebody else clears it', () => {
    expectAbsent(decided(linkedElsewhere(), 'ana', 'distinct_person', 'member'))
    // The decision names that member only, and counts only for what it was taken on.
    expect(blockersOf(decided(linkedElsewhere(), 'ana', 'distinct_person', null))).toContain(
      'SAME_PERSON_UNVERIFIED'
    )
    const later = withUser(
      decided(linkedElsewhere(), 'ana', 'distinct_person', 'member'),
      'member',
      {
        passwordAuthGeneration: '2',
      }
    )
    expect(blockersOf(later)).toContain('SAME_PERSON_UNVERIFIED')
  })

  it('LINKED_EMAIL_DIVERGENCE: also for a provider identity on a member with another address', () => {
    const o = { ...linkedElsewhere(), links: [], oidcLinks: [oidcLink('member', ANA)] }
    expect(blockersOf(decided(o, 'ana', 'same_person', 'member'))).toEqual([
      'LINKED_EMAIL_DIVERGENCE',
    ])
    expectAbsent(decided(o, 'ana', 'distinct_person', 'member'))
  })

  it('LINKED_EMAIL_DIVERGENCE: confirming the linked member does not settle a provider identity on another one', () => {
    const o = observed({
      admins: [admin('ana', ANA)],
      users: [user('own', ANA), user('other', BEA)],
      links: [link('ana', 'own')],
      oidcLinks: [oidcLink('other', ANA)],
    })
    expect(classifyAdmin('ana', decided(o, 'ana', 'same_person', 'own'))).toMatchObject({
      contenders: [{ userId: 'other', matchedBy: ['oidc_claim'] }, { userId: 'own' }],
      blockers: ['LINKED_EMAIL_DIVERGENCE', 'HISTORICAL_LINK_AMBIGUITY'],
    })
    // The operator has to say who the other one is.
    expectExisting(decided(o, 'ana', 'same_person', 'own', { distinctUserIds: ['other'] }), 'own')
  })

  it('LINKED_EMAIL_DIVERGENCE: confirming one linked member settles a revoked link, but not an active one', () => {
    const linkedTo = (state: string) =>
      observed({
        admins: [admin('ana', ANA)],
        users: [user('own', ANA), user('other', BEA)],
        links: [link('ana', 'own', { state: 'revoked' }), link('ana', 'other', { state })],
      })
    expectExisting(decided(linkedTo('revoked'), 'ana', 'same_person', 'own'), 'own')
    const o = linkedTo('active')
    expect(classifyAdmin('ana', decided(o, 'ana', 'same_person', 'own'))).toMatchObject({
      contenders: [{ userId: 'other', matchedBy: ['operator_link'] }, { userId: 'own' }],
      blockers: ['LINKED_EMAIL_DIVERGENCE', 'HISTORICAL_LINK_AMBIGUITY'],
    })
    // The operator has to say who the linked one is.
    expectExisting(decided(o, 'ana', 'same_person', 'own', { distinctUserIds: ['other'] }), 'own')
  })

  it('RELATIONSHIP_EMAIL_CONFLICT: the link names one member and the address another', () => {
    const o = observed({
      admins: [admin('ana', ANA)],
      users: [user('linked', BEA), user('holder', ANA)],
      links: [link('ana', 'linked')],
    })
    expect(classifyAdmin('ana', o)).toMatchObject({
      targetUserId: null,
      blockers: [
        'SAME_PERSON_UNVERIFIED',
        'LINKED_EMAIL_DIVERGENCE',
        'RELATIONSHIP_EMAIL_CONFLICT',
      ],
    })
    // Deciding for either of them is not enough.
    expect(blockersOf(decided(o, 'ana', 'same_person', 'holder'))).toContain(
      'RELATIONSHIP_EMAIL_CONFLICT'
    )
    expect(blockersOf(decided(o, 'ana', 'same_person', 'linked'))).toContain(
      'RELATIONSHIP_EMAIL_CONFLICT'
    )
    // Correct the addresses, then decide.
    const corrected = withUser(
      withUser(o, 'holder', storedAddress('other@example.com')),
      'linked',
      storedAddress(ANA)
    )
    expectExisting(decided(corrected, 'ana', 'same_person', 'linked'), 'linked')
  })

  describe('a decision that also names linked members who are somebody else', () => {
    /** Handed over: the link still names the member of the former holder. */
    const handedOver = (over: Partial<UserFact> = {}) =>
      observed({
        admins: [admin('ana', ANA)],
        users: [user('former', BEA, over), user('member', ANA)],
        links: [link('ana', 'former')],
      })
    const naming = (...distinctUserIds: string[]) => ({ distinctUserIds })

    it.each([
      ['active', {}],
      ['retired', { lifecycleState: 'retired', lifecycleVersion: '2' }],
    ])(
      'takes a linked member who is %s away, and confirms the one with the address',
      (_name, over) => {
        const o = handedOver(over)
        expect(blockersOf(decided(o, 'ana', 'same_person', 'member'))).toEqual(
          expect.arrayContaining(['LINKED_EMAIL_DIVERGENCE', 'RELATIONSHIP_EMAIL_CONFLICT'])
        )
        const decision = decided(o, 'ana', 'same_person', 'member', naming('former'))
        expectExisting(decision, 'member')
        expectExisting(classified(decision, 'ana'), 'member')
      }
    )

    it('counts only while the decision is current and has both corroborations', () => {
      const decision = decided(handedOver(), 'ana', 'same_person', 'member', naming('former'))
      const changed = withUser(decision, 'former', { passwordAuthGeneration: '2' })
      expect(blockersOf(changed)).toContain('RELATIONSHIP_EMAIL_CONFLICT')
      const unproven = decided(handedOver(), 'ana', 'same_person', 'member', {
        ...naming('former'),
        corroboration: { identityRecord: '', controlOfBothAccounts: 'fixture' },
      })
      expect(blockersOf(unproven)).toContain('RELATIONSHIP_EMAIL_CONFLICT')
    })

    it('counts only for the members that it names', () => {
      const o = handedOver()
      const two = {
        ...o,
        users: [...o.users, user('older', 'old@example.com')],
        links: [...o.links, link('ana', 'older', { state: 'revoked' })],
      }
      expect(blockersOf(decided(two, 'ana', 'same_person', 'member', naming('former')))).toEqual([
        'LINKED_EMAIL_DIVERGENCE',
        'RELATIONSHIP_EMAIL_CONFLICT',
      ])
      expectExisting(
        decided(two, 'ana', 'same_person', 'member', naming('former', 'older')),
        'member'
      )
    })

    it('does not count for a member who has the address', () => {
      const o = handedOver()
      const shared = { ...o, users: [...o.users, user('double', 'ANA@example.com')] }
      expect(
        blockersOf(decided(shared, 'ana', 'same_person', 'member', naming('former', 'double')))
      ).toEqual(['ADDRESS_BINDING_CONFLICT'])
    })

    it('does not count for the member whom it calls the same person', () => {
      const o = handedOver()
      const both = decided(o, 'ana', 'same_person', 'member', naming('former', 'member'))
      expect(classifyAdmin('ana', both)).toMatchObject({
        blockers: expect.arrayContaining(['SAME_PERSON_UNVERIFIED', 'RELATIONSHIP_EMAIL_CONFLICT']),
        contenders: [{ userId: 'former' }, { userId: 'member' }],
      })
      // Nor does it make that member forgotten once their address changes.
      const moved = withUser(both, 'member', storedAddress('new@example.com'))
      expect(blockersOf(moved)).toContain('TARGET_CHANGED')
    })

    it('counts for nothing when the member it confirms is not a match', () => {
      const o = handedOver()
      const unrelated = { ...o, users: [...o.users, user('unrelated', 'other@example.com')] }
      const decision = decided(unrelated, 'ana', 'same_person', 'unrelated', naming('former'))
      expect(classifyAdmin('ana', decision).contenders).toMatchObject([
        { userId: 'former', matchedBy: ['operator_link'] },
        { userId: 'member' },
        { userId: 'unrelated', matchedBy: [] },
      ])
    })

    it('allows a new account when all linked members are somebody else', () => {
      const o = observed({
        admins: [admin('ana', ANA)],
        users: [user('former', BEA), user('older', 'old@example.com')],
        links: [link('ana', 'former'), link('ana', 'older', { state: 'revoked' })],
      })
      expect(blockersOf(decided(o, 'ana', 'distinct_person', 'former'))).toContain(
        'SAME_PERSON_UNVERIFIED'
      )
      expectAbsent(decided(o, 'ana', 'distinct_person', 'former', naming('older')))
    })

    it('settles a member who matches no more, also when it is out of date', () => {
      const o = withUser(
        classified(handedOver(), 'ana'),
        'member',
        storedAddress('new@example.com')
      )
      const known = { ...o, users: [...o.users, user('present', ANA)] }
      expect(blockersOf(known)).toContain('TARGET_CHANGED')
      expectExisting(
        decided(known, 'ana', 'same_person', 'present', naming('former', 'member')),
        'present'
      )
      const shared = { ...handedOver(), users: [...handedOver().users, user('double', ` ${ANA}`)] }
      const decision = decided(shared, 'ana', 'same_person', 'member', naming('former', 'double'))
      const corrected = withUser(decision, 'double', storedAddress('new@example.com'))
      expect(blockersOf(corrected)).not.toContain('TARGET_CHANGED')
    })

    it('gives the linked member up for the administrator whose member they are', () => {
      const o = {
        ...handedOver(),
        admins: [admin('ana', ANA), admin('bea', BEA)],
      }
      const beaDecided = decided(o, 'bea', 'same_person', 'former')
      expect(blockersOf(beaDecided, 'bea')).toEqual(['RELATIONSHIP_CONFLICT'])
      const settled = decided(beaDecided, 'ana', 'same_person', 'member', naming('former'))
      expectExisting(settled, 'member', 'ana')
      expectExisting(settled, 'former', 'bea')
    })
  })

  it('HISTORICAL_LINK_AMBIGUITY: old links name two members, until a decision names one', () => {
    const o = observed({
      admins: [admin('ana', ANA)],
      users: [user('member', ANA), user('older', BEA)],
      links: [link('ana', 'member'), link('ana', 'older', { state: 'revoked' })],
    })
    expect(blockersOf(o)).toContain('HISTORICAL_LINK_AMBIGUITY')
    expectExisting(decided(o, 'ana', 'same_person', 'member'), 'member')
    expect(blockersOf(decided(o, 'ana', 'distinct_person', 'older'))).not.toContain(
      'HISTORICAL_LINK_AMBIGUITY'
    )
    // The older one has another address, so choosing it is not the end.
    expect(blockersOf(decided(o, 'ana', 'same_person', 'older'))).toEqual([
      'LINKED_EMAIL_DIVERGENCE',
      'RELATIONSHIP_EMAIL_CONFLICT',
    ])
  })

  it('two generations of one link are not an ambiguity', () => {
    const o = {
      ...twins(),
      links: [
        link('ana', 'member', { state: 'revoked', rowVersion: '2' }),
        link('ana', 'member', { id: 'link-second', generation: 2 }),
      ],
    }
    expectExisting(decided(o, 'ana', 'same_person', 'member'), 'member')
  })

  it('RELATIONSHIP_CONFLICT: two administrators are linked to one member', () => {
    const both = observed({
      admins: [admin('ana', ANA), admin('bea', BEA)],
      users: [user('member', ANA)],
      links: [link('ana', 'member'), link('bea', 'member')],
    })
    expect(blockersOf(both, 'ana')).toContain('RELATIONSHIP_CONFLICT')
    expect(blockersOf(both, 'bea')).toContain('RELATIONSHIP_CONFLICT')
    expect(blockersOf(decided(both, 'ana', 'same_person', 'member'))).toEqual([
      'RELATIONSHIP_CONFLICT',
    ])
    // Cleared for Ana by revoking the wrong link. Bea has a revoked link to somebody else's account.
    const revoked = {
      ...both,
      links: [link('ana', 'member'), link('bea', 'member', { state: 'revoked', rowVersion: '2' })],
    }
    expectExisting(decided(revoked, 'ana', 'same_person', 'member'), 'member')
    expect(blockersOf(revoked, 'bea')).toContain('RELATIONSHIP_CONFLICT')
    // With both links revoked, neither says whose the member is.
    const neither = { ...revoked, links: both.links.map(fact => ({ ...fact, state: 'revoked' })) }
    expect(blockersOf(neither, 'ana')).toContain('RELATIONSHIP_CONFLICT')
    expect(blockersOf(neither, 'bea')).toContain('RELATIONSHIP_CONFLICT')
    expectAbsent(decided(revoked, 'bea', 'distinct_person', 'member'), 'bea')
  })

  it('RELATIONSHIP_CONFLICT: the address of one administrator finds the member linked to another', () => {
    // An administrator changes their address and somebody else gets the old one.
    const facts = (state: string) =>
      observed({
        admins: [admin('ana', ANA), admin('bea', BEA)],
        users: [user('member', ANA)],
        links: [link('bea', 'member', { state })],
      })
    for (const state of ['active', 'revoked']) {
      const o = decided(facts(state), 'ana', 'same_person', 'member')
      expect(blockersOf(o)).toEqual(['RELATIONSHIP_CONFLICT'])
      // It is settled when a decision says that the member is not Bea.
      expectExisting(decided(o, 'bea', 'distinct_person', 'member'), 'member')
    }
  })

  it('RELATIONSHIP_CONFLICT: a decision for another member gives the linked one up', () => {
    const o = observed({
      admins: [admin('ana', ANA), admin('bea', BEA)],
      users: [user('member', ANA), user('bea-member', BEA)],
      links: [
        link('bea', 'member', { state: 'revoked' }),
        link('bea', 'bea-member', { state: 'active' }),
      ],
    })
    const settled = decided(o, 'ana', 'same_person', 'member')
    expect(blockersOf(settled)).toEqual(['RELATIONSHIP_CONFLICT'])
    expectExisting(decided(settled, 'bea', 'same_person', 'bea-member'), 'member')
  })

  it.each(['active', 'disabled'])(
    'RELATIONSHIP_CONFLICT: an active link of another administrator (%s) counts until they name the member',
    status => {
      const o = observed({
        admins: [admin('ana', ANA), admin('bea', BEA, { status })],
        users: [user('member', ANA), user('bea-member', BEA)],
        links: [link('bea', 'member'), link('bea', 'bea-member', { state: 'revoked' })],
      })
      const settled = decided(o, 'ana', 'same_person', 'member')
      const unnamed = decided(settled, 'bea', 'same_person', 'bea-member')
      expect(blockersOf(unnamed)).toEqual(['RELATIONSHIP_CONFLICT'])
      const named = decided(settled, 'bea', 'same_person', 'bea-member', {
        distinctUserIds: ['member'],
      })
      expectExisting(named, 'member')
      if (status === 'active') {
        expect(blockersOf(unnamed, 'bea')).not.toEqual([])
        expectExisting(named, 'bea-member', 'bea')
      } else expect(classifyAdmin('bea', named).classification).toBe('disabled_source')
    }
  )
})

describe('a disabled administrator', () => {
  it('is disabled_source, never absent_user, and has no blockers', () => {
    const o = observed({ admins: [admin('ana', ANA, { status: 'disabled' })] })
    expect(classifyAdmin('ana', o)).toMatchObject({
      classification: 'disabled_source',
      blockers: [],
      targetUserId: null,
    })
    const matched = withAdmin(twins(), 'ana', { status: 'disabled' })
    expect(classifyAdmin('ana', matched)).toMatchObject({
      classification: 'disabled_source',
      blockers: [],
      targetUserId: 'member',
      contenders: [{ userId: 'member' }],
    })
    expect(classifyAdmin('ana', decided(matched, 'ana', 'same_person', 'member'))).toMatchObject({
      classification: 'disabled_source',
    })
  })
})

describe('the digest', () => {
  /** Every field once, with two rows in each list. */
  const full = () =>
    observed({
      admins: [admin('ana', ANA), admin('ben', 'ANA@example.com'), admin('cid', ` ${ANA}`)],
      users: [
        user('member', ANA, { credential: classifyCredential(null) }),
        user('linked', BEA),
        user('unrelated', 'unrelated@example.com'),
      ],
      links: [
        link('ana', 'linked'),
        link('dan', 'member', { state: 'revoked', rowVersion: '2' }),
        link('dan', 'unrelated'),
      ],
      oidcLinks: [
        oidcLink('member', 'subject-2'),
        { ...oidcLink('member', 'subject-1'), connectionId: 'second-idp' },
        oidcLink('unrelated', 'subject-3'),
      ],
    })
  const digestOf = (o: SourceObservation) => classifyAdmin('ana', o).digest

  it('is the SHA-256 of the documented text', () => {
    const { ana, linked } = { ana: full().admins[0]!, linked: full().users[1]! }
    const text =
      'identity-migration-observation-v1:' +
      '{"admin":{"id":"ana","email":"ana@example.com","username":"name-of-ana","role":"admin",' +
      '"status":"active","sessionVersion":1,"credentialClass":"supported",' +
      `"credentialFingerprint":"${ana.credential.fingerprint}"},` +
      '"adminsAtAddress":[{"id":"ben","matchedBy":["lower","lower_btrim","js_trim_lower"]},' +
      '{"id":"cid","matchedBy":["lower_btrim","js_trim_lower"]}],' +
      '"contenders":[{"id":"linked","email":"bea@example.com","matchedBy":["operator_link"],' +
      '"lifecycleState":"active","lifecycleVersion":"1","passwordAuthGeneration":"1",' +
      '"adminAuthorityGeneration":"1","credentialClass":"supported",' +
      `"credentialFingerprint":"${linked.credential.fingerprint}"},` +
      '{"id":"member","email":"ana@example.com","matchedBy":["exact","lower","lower_btrim",' +
      '"js_trim_lower","oidc_claim","planned_address"],"lifecycleState":"active",' +
      '"lifecycleVersion":"1","passwordAuthGeneration":"1","adminAuthorityGeneration":"1",' +
      '"credentialClass":"absent","credentialFingerprint":null}],' +
      '"observedTarget":null,' +
      '"oidcLinks":[{"connectionId":"fixture-idp","issuer":"https://idp.example.com",' +
      '"subject":"subject-2","userId":"member"},{"connectionId":"second-idp",' +
      '"issuer":"https://idp.example.com","subject":"subject-1","userId":"member"}],' +
      '"links":[{"id":"link-ana-linked","lineageId":"lineage-ana-linked","generation":1,' +
      '"userId":"linked","adminId":"ana","source":"initial_setup","state":"active",' +
      '"rowVersion":"1"},{"id":"link-dan-member","lineageId":"lineage-dan-member",' +
      '"generation":1,"userId":"member","adminId":"dan","source":"initial_setup",' +
      '"state":"revoked","rowVersion":"2"}]}'
    expect(digestOf(full())).toBe(sha256(text))
  })

  it('names the only match as the observed target', () => {
    const { ana, member } = { ana: twins().admins[0]!, member: twins().users[0]! }
    const text =
      'identity-migration-observation-v1:' +
      '{"admin":{"id":"ana","email":"ana@example.com","username":"name-of-ana","role":"admin",' +
      '"status":"active","sessionVersion":1,"credentialClass":"supported",' +
      `"credentialFingerprint":"${ana.credential.fingerprint}"},"adminsAtAddress":[],` +
      '"contenders":[{"id":"member","email":"ana@example.com","matchedBy":["exact","lower",' +
      '"lower_btrim","js_trim_lower","oidc_claim","planned_address"],"lifecycleState":"active",' +
      '"lifecycleVersion":"1","passwordAuthGeneration":"1","adminAuthorityGeneration":"1",' +
      `"credentialClass":"supported","credentialFingerprint":"${member.credential.fingerprint}"}],` +
      '"observedTarget":"member","oidcLinks":[],"links":[]}'
    expect(digestOf(twins())).toBe(sha256(text))
  })

  it('does not depend on the order of the rows', () => {
    const o = full()
    const reversed = observed({
      admins: [...o.admins].reverse(),
      users: [...o.users].reverse(),
      links: [...o.links].reverse(),
      oidcLinks: [...o.oidcLinks].reverse(),
    })
    expect(digestOf(reversed)).toBe(digestOf(o))
  })

  const otherHash = classifyCredential(fixtureHash('changed'))
  const linkChanged = (over: Partial<LinkFact>) => (o: SourceObservation) => ({
    ...o,
    links: o.links.map((fact, index) => (index === 0 ? { ...fact, ...over } : fact)),
  })
  const oidcChanged = (over: Partial<OidcFact>) => (o: SourceObservation) => ({
    ...o,
    oidcLinks: o.oidcLinks.map((fact, index) => (index === 0 ? { ...fact, ...over } : fact)),
  })
  const adminChanged = (over: Partial<AdminFact>) => (o: SourceObservation) =>
    withAdmin(o, 'ana', over)
  const memberChanged = (over: Partial<UserFact>) => (o: SourceObservation) =>
    withUser(o, 'member', over)

  it.each<[string, (o: SourceObservation) => SourceObservation]>([
    ['admin email', adminChanged(storedAddress('Ana@example.com'))],
    ['admin username', adminChanged({ username: 'other' })],
    ['admin role', adminChanged({ role: 'other' })],
    ['admin status', adminChanged({ status: 'disabled' })],
    ['admin session version', adminChanged({ sessionVersion: 2 })],
    ['admin fingerprint', adminChanged({ credential: otherHash })],
    [
      'admin credential class',
      o => adminChanged({ credential: { ...o.admins[0]!.credential, class: 'unverified' } })(o),
    ],
    [
      'another administrator at the address',
      o => withAdmin(o, 'ben', storedAddress('ben@example.com')),
    ],
    ['member email', memberChanged(storedAddress('Ana@example.com'))],
    ['member lifecycle', memberChanged({ lifecycleState: 'retired' })],
    ['member lifecycle version', memberChanged({ lifecycleVersion: '2' })],
    ['member password generation', memberChanged({ passwordAuthGeneration: '2' })],
    ['member administrator generation', memberChanged({ adminAuthorityGeneration: '2' })],
    ['member password', memberChanged({ credential: otherHash })],
    ['a new contender', o => ({ ...o, users: [...o.users, user('new', 'aNa@example.com')] })],
    ['a lost contender', o => withoutUser(o, 'member')],
    ['OIDC connection', oidcChanged({ connectionId: 'other' })],
    ['OIDC issuer', oidcChanged({ issuer: 'https://other.example.com' })],
    ['OIDC subject', oidcChanged({ subject: 'other' })],
    ['a new OIDC link', o => ({ ...o, oidcLinks: [...o.oidcLinks, oidcLink('linked', 'new')] })],
    ['link id', linkChanged({ id: 'other' })],
    ['link lineage', linkChanged({ lineageId: 'other' })],
    ['link generation', linkChanged({ generation: 2 })],
    ['link source', linkChanged({ source: 'other' })],
    ['link state', linkChanged({ state: 'revoked' })],
    ['link version', linkChanged({ rowVersion: '2' })],
    [
      'a link of another administrator',
      o => ({ ...o, links: [...o.links, link('eva', 'member')] }),
    ],
  ])('changes with: %s', (_name, change) => {
    expect(digestOf(change(full()))).not.toBe(digestOf(full()))
  })

  it('changes with a comparator result, also when the address and the contenders stay', () => {
    const o = observed({
      admins: [admin('ana', 'ida@example.com')],
      users: [user('member', '\u0130da@example.com')],
      links: [link('ana', 'member')],
    })
    // The database lowercases that letter to a plain "i".
    const answered = withUser(o, 'member', { emailLower: 'ida@example.com' })
    expect(classifyAdmin('ana', o).contenders[0]!.matchedBy).toEqual(['operator_link'])
    expect(digestOf(answered)).not.toBe(digestOf(o))
  })

  it('tells a missing address from the text "null"', () => {
    const none = observed({ admins: [admin('ana', null)] })
    const text = observed({ admins: [admin('ana', 'null')] })
    expect(digestOf(none)).not.toBe(digestOf(text))
  })

  it('does not change with a plan, a decision or an unrelated account', () => {
    const o = full()
    const before = digestOf(o)
    expect(digestOf(classified(o, 'ana'))).toBe(before)
    expect(digestOf(decided(o, 'ana', 'same_person', 'member'))).toBe(before)
    expect(digestOf(decided(o, 'ana', 'distinct_person', 'linked'))).toBe(before)
    expect(digestOf(decided(o, 'ben', 'same_person', 'member'))).toBe(before)
    expect(digestOf(withUser(o, 'unrelated', { credential: otherHash }))).toBe(before)
  })
})

describe('every combination', () => {
  const EMAILS = [ANA, 'ANA@example.com', ` ${ANA}`, `\t${ANA}`, BEA]
  const key = (email: string) => email.trim().toLowerCase()
  const SUPPORTED = [fixtureHash('one'), fixtureHash('two')]
  const HASHES = [...SUPPORTED, ...SUPPORTED, fixtureHash('x', '10'), 'fixture', null]
  const ADMIN_IDS = ['admin-1', 'admin-2', 'admin-3']
  const USER_IDS = ['user-1', 'user-2', 'user-3']
  // Each of these alone keeps an account from being settled.
  const seldom = fc.constantFrom(false, false, false, true)

  const scenario = fc.record({
    admins: fc.array(
      fc.record({
        email: fc.constantFrom(null, ...EMAILS),
        hash: fc.constantFrom(...HASHES),
        disabled: seldom,
        decision: fc.option(
          fc.record({
            disposition: fc.constantFrom('same_person' as const, 'distinct_person' as const),
            // The first one exists most often.
            target: fc.constantFrom(null, 'user-1', 'user-1', ...USER_IDS),
            distinct: fc.subarray(USER_IDS),
            stale: seldom,
          }),
          { freq: 9 }
        ),
      }),
      { minLength: 1, maxLength: 3 }
    ),
    users: fc.array(
      fc.record({
        email: fc.constantFrom(...EMAILS, 'cid@example.com'),
        hash: fc.constantFrom(...HASHES),
        retired: seldom,
        removedLater: seldom,
      }),
      { maxLength: 3 }
    ),
    links: fc.array(
      fc.record({
        admin: fc.constantFrom(...ADMIN_IDS),
        user: fc.constantFrom(...USER_IDS),
        active: fc.boolean(),
      }),
      { maxLength: 3 }
    ),
    identities: fc.array(
      fc.record({ user: fc.constantFrom(...USER_IDS), subject: fc.constantFrom(ANA, BEA) }),
      { maxLength: 2 }
    ),
  })

  it('never merges two people and never plans a second account for one person', () => {
    const reached = { existing_user: 0, absent_user: 0, blocked: 0, disabled_source: 0 }
    fc.assert(
      fc.property(scenario, input => {
        const users = input.users.map((fact, index) =>
          user(USER_IDS[index]!, fact.email, {
            lifecycleState: fact.retired ? 'retired' : 'active',
            credential: classifyCredential(fact.hash),
          })
        )
        const admins = input.admins.map((fact, index) =>
          admin(ADMIN_IDS[index]!, fact.email, {
            status: fact.disabled ? 'disabled' : 'active',
            credential: classifyCredential(fact.hash),
          })
        )
        const links = input.links
          .filter(
            fact =>
              admins.some(known => known.id === fact.admin) &&
              users.some(known => known.id === fact.user)
          )
          .map((fact, index) =>
            link(fact.admin, fact.user, {
              id: `link-${index}`,
              state: fact.active ? 'active' : 'revoked',
            })
          )
        const oidcLinks = input.identities
          .filter(fact => users.some(known => known.id === fact.user))
          .map(fact => oidcLink(fact.user, fact.subject))
        let o = observed({ admins, users, links, oidcLinks })
        input.admins.forEach((fact, index) => {
          if (!fact.decision) return
          o = decided(o, ADMIN_IDS[index]!, fact.decision.disposition, fact.decision.target, {
            // Naming the target here as well would confirm nobody.
            distinctUserIds: fact.decision.distinct.filter(id => id !== fact.decision!.target),
            ...(fact.decision.stale ? { observedDigest: '0'.repeat(64) } : {}),
          })
        })
        input.users.forEach((fact, index) => {
          const id = USER_IDS[index]!
          if (fact.removedLater && !links.some(known => known.userId === id)) o = withoutUser(o, id)
        })

        const results = new Map<string, AdminClassification>()
        for (const source of o.admins) results.set(source.id, classifyAdmin(source.id, o))

        for (const source of o.admins) {
          const result = results.get(source.id)!
          reached[result.classification]++
          expect(result.digest).toMatch(/^[0-9a-f]{64}$/)
          expect(result.classification === 'blocked').toBe(result.blockers.length > 0)
          expect(result.classification === 'disabled_source').toBe(source.status === 'disabled')

          const plan = planOf(o, source.id)
          const decision =
            plan?.resolution?.observedDigest === result.digest ? plan.resolution : null
          const holders = o.users.filter(
            fact => source.email !== null && key(fact.email) === key(source.email)
          )
          const links = o.links.filter(fact => fact.adminId === source.id)
          const linked = links.map(fact => fact.userId)
          const linkedNow = links.filter(fact => fact.state === 'active').map(fact => fact.userId)
          const signsInWithAddress = o.oidcLinks
            .filter(fact => source.email !== null && key(fact.subject) === key(source.email))
            .map(fact => fact.userId)
            .filter(userId => o.users.some(fact => fact.id === userId))
          const somebodyElse = [
            ...(decision?.distinctUserIds ?? []),
            ...(decision?.disposition === 'distinct_person' ? [decision.targetUserId] : []),
          ]

          if (result.classification === 'existing_user') {
            const target = o.users.find(fact => fact.id === result.targetUserId)!
            expect(decision).toMatchObject({ disposition: 'same_person', targetUserId: target.id })
            expect(target).toMatchObject({
              lifecycleState: 'active',
              credential: { class: 'supported' },
            })
            expect(holders).toEqual([target])
          }
          if (result.classification === 'absent_user') {
            expect(source.credential.class).toBe('supported')
            expect(source.email).not.toBeNull()
            expect(holders).toEqual([])
            // Whoever a link names was decided to be somebody else.
            for (const userId of linked) expect(somebodyElse).toContain(userId)
            // A member that was this administrator's is not silently replaced.
            const known = plan?.observedTargetUserId
            if (known) expect(o.removedUserIds).not.toContain(known)
          }
          if (['existing_user', 'absent_user'].includes(result.classification)) {
            // Nobody else who is linked now or signs in with this address goes without an answer.
            for (const userId of [...linkedNow, ...signsInWithAddress]) {
              if (userId !== result.targetUserId) expect(somebodyElse).toContain(userId)
            }
            for (const other of o.admins) {
              if (other.id === source.id) continue
              expect(other.email === null || key(other.email) !== key(source.email!)).toBe(true)
              const theirs = results.get(other.id)!
              if (theirs.classification === 'existing_user') {
                expect(theirs.targetUserId).not.toBe(result.targetUserId)
              }
            }
          }
        }
      }),
      { numRuns: 5_000, seed: 20261229 }
    )
    expect(Math.min(...Object.values(reached))).toBeGreaterThan(10)
  })
})

describe('every decision about members that links and provider identities name', () => {
  const MEMBERS = ['member-1', 'member-2', 'member-3']
  const member = fc.record({
    link: fc.constantFrom(null, 'active', 'revoked'),
    signsInWithAddress: fc.boolean(),
  })
  // Two members with the address are never settled, so at most one has it.
  const facts = fc.record({
    holder: fc.constantFrom(null, ...MEMBERS),
    members: fc.tuple(member, member, member),
  })
  const decision = fc.record({
    disposition: fc.constantFrom('same_person' as const, 'distinct_person' as const),
    target: fc.constantFrom(null, ...MEMBERS),
    distinct: fc.subarray(MEMBERS),
  })

  it('answers for every member who is linked now or signs in with the address', () => {
    const reached = { existing_user: 0, absent_user: 0, namedBesideLinked: 0 }
    fc.assert(
      fc.property(facts, decision, ({ holder, members }, choice) => {
        const claimed = MEMBERS.filter((_, index) => members[index]!.signsInWithAddress)
        const o = decided(
          observed({
            admins: [admin('ana', ANA)],
            users: MEMBERS.map(id => user(id, id === holder ? ANA : `${id}@example.com`)),
            links: MEMBERS.flatMap((id, index) => {
              const state = members[index]!.link
              return state ? [link('ana', id, { state })] : []
            }),
            oidcLinks: claimed.map(id => oidcLink(id, ANA)),
          }),
          'ana',
          choice.disposition,
          choice.target,
          { distinctUserIds: choice.distinct }
        )
        const { classification, targetUserId } = classifyAdmin('ana', o)
        if (classification !== 'existing_user' && classification !== 'absent_user') return
        reached[classification]++
        const named = [
          ...choice.distinct,
          choice.disposition === 'distinct_person' && choice.target,
        ]
        const linkedNow = MEMBERS.filter((_, index) => members[index]!.link === 'active')
        const others = [...claimed, ...linkedNow].filter(id => id !== targetUserId)
        for (const id of others) expect(named).toContain(id)
        const isLinked = o.links.some(fact => fact.userId === targetUserId)
        if (isLinked && others.length > 0) reached.namedBesideLinked++
      }),
      { numRuns: 5_000, seed: 20261229 }
    )
    expect(Math.min(...Object.values(reached))).toBeGreaterThan(20)
  })
})

describe('every history', () => {
  const PEOPLE = ['ana', 'bea', 'cid']
  const ADDRESSES = [ANA, BEA, 'cid@example.com', 'team@example.com']
  const homeOf = (person: string) => `${person}@example.com`

  /**
   * Accounts, the person behind each one, and what an operator was told about
   * whom. Only the test knows the people. Every change of a fact goes through
   * here, and raises the counters that the database raises.
   */
  class History {
    o: SourceObservation
    readonly personOf = new Map<string, string>()
    /** Per administrator: the members that a stored classification could see. */
    readonly seen = new Map<string, Set<string>>()
    /** Per administrator: the members that a decision answered for since they were last seen. */
    readonly answered = new Map<string, Set<string>>()
    /**
     * Per administrator: the digest that the plan had when the account was handed
     * over with its password, until a classification stores another one.
     */
    private readonly unnoticed = new Map<string, string>()
    private readonly decidedAddress = new Map<string, string>()
    private count = 0

    /** Everybody starts at their own address, some of them with a member account. */
    constructor(adminPeople: string[], memberPeople: string[]) {
      const admins = adminPeople.map((person, index) => admin(`admin-${index}`, homeOf(person)))
      admins.forEach(({ id }, index) => {
        this.personOf.set(id, adminPeople[index]!)
        this.seen.set(id, new Set())
        this.answered.set(id, new Set())
      })
      this.o = observed({ admins })
      for (const person of memberPeople) this.join(person, homeOf(person))
    }

    /** Spellings differ by spaces only, because no two rows may have the same text. */
    moveAdmin(id: string, address: string) {
      const spelled = `${'\t'.repeat(Number(id.slice(-1)))}${address}`
      this.o = withAdmin(this.o, id, storedAddress(spelled))
    }
    /** The address of the last decision comes back, and with it perhaps the old digest. */
    moveBack(id: string) {
      const address = this.decidedAddress.get(id)
      if (address) this.o = withAdmin(this.o, id, storedAddress(address))
    }
    moveMember(id: string, address: string) {
      const { passwordAuthGeneration } = this.memberOf(id)
      this.o = withUser(this.o, id, {
        ...storedAddress(`${' '.repeat(Number(id.split('-')[1]))}${address}`),
        passwordAuthGeneration: `${Number(passwordAuthGeneration) + 1}`,
      })
    }
    memberOf = (id: string) => this.o.users.find(fact => fact.id === id)!

    /**
     * Another person takes the administrator account over: with a new password, or
     * by a change of the address alone, which is classified at once or not.
     *
     * What was answered for the former holder stays answered here, as it does in
     * the plan. So `check` does not notice when the new holder is somebody whom an
     * earlier decision ruled out, and whom nothing matches at the moment.
     */
    handOver(id: string, person: string, address: string, how: 'password' | 'seen' | 'unseen') {
      this.personOf.set(id, person)
      this.moveAdmin(id, address)
      if (how === 'password') {
        const credential = classifyCredential(fixtureHash(`${id}-${this.count++}`))
        const { sessionVersion } = this.o.admins.find(fact => fact.id === id)!
        this.o = withAdmin(this.o, id, { credential, sessionVersion: sessionVersion + 1 })
        return
      }
      const plan = planOf(this.o, id)
      if (plan) this.unnoticed.set(id, plan.observationDigest)
      if (how === 'seen') this.classify(id)
    }

    /**
     * Whether nothing shows that the account has a new holder: they kept the
     * password, no classification has stored another digest since the handover,
     * and every fact is again as the plan has it. If the plan has a decision for the
     * former holder, it then still counts, and no rule over these facts could tell.
     * `check` leaves out an administrator for exactly as long as this holds. Without
     * a decision that counts, nothing can be wrong, so `check` looks.
     */
    isUnnoticed(adminId: string): boolean {
      const digest = this.unnoticed.get(adminId)
      if (digest === undefined || classifyAdmin(adminId, this.o).digest !== digest) return false
      return planOf(this.o, adminId)?.resolution?.observedDigest === digest
    }

    /** A person has one active member account at a time. */
    join(person: string, address: string) {
      if (this.activeMemberOf(person)) return
      const id = `member-${this.count++}`
      this.personOf.set(id, person)
      this.o = { ...this.o, users: [...this.o.users, user(id, 'new@example.com')] }
      this.moveMember(id, address)
    }
    activeMemberOf = (person: string) =>
      this.o.users.find(
        fact => fact.lifecycleState === 'active' && this.personOf.get(fact.id) === person
      )

    /** A member with a link or a provider identity is retired, any other one is deleted. */
    leave(id: string, hasProviderIdentity: boolean) {
      if (this.memberOf(id).lifecycleState !== 'active') return
      if (hasProviderIdentity || this.o.links.some(fact => fact.userId === id)) {
        this.o = withUser(this.o, id, { lifecycleState: 'retired', lifecycleVersion: '2' })
      } else {
        this.o = withoutUser(this.o, id)
      }
    }

    link(adminId: string, userId: string) {
      if (this.o.links.some(fact => fact.adminId === adminId && fact.userId === userId)) return
      this.o = { ...this.o, links: [...this.o.links, link(adminId, userId)] }
    }
    revoke(adminId: string) {
      const links = this.o.links.map(fact =>
        fact.adminId === adminId ? { ...fact, state: 'revoked', rowVersion: '2' } : fact
      )
      this.o = { ...this.o, links }
    }

    classify(adminId: string) {
      const { email } = this.o.admins.find(fact => fact.id === adminId)!
      for (const { id, email: theirs } of this.o.users) {
        const isLinked = this.o.links.some(fact => fact.adminId === adminId && fact.userId === id)
        if (!isLinked && theirs.trim() !== email!.trim()) continue
        this.seen.get(adminId)!.add(id)
        // Whoever is found again needs a new answer.
        this.answered.get(adminId)!.delete(id)
      }
      if (!this.isUnnoticed(adminId)) this.unnoticed.delete(adminId)
      this.o = classified(this.o, adminId)
    }

    decide(
      adminId: string,
      disposition: StoredResolution['disposition'],
      targetUserId: string | null,
      distinctUserIds: string[]
    ) {
      this.classify(adminId)
      const result = classifyAdmin(adminId, this.o)
      const answered = this.answered.get(adminId)!
      // Whom the result shows as the target although nothing matches them any more.
      const shown = result.contenders.find(
        ({ userId, matchedBy }) => userId === result.targetUserId && matchedBy.length === 0
      )
      if (shown && (disposition === 'same_person' || targetUserId === null)) {
        answered.add(shown.userId)
      }
      for (const id of distinctUserIds) answered.add(id)
      if (disposition === 'same_person') answered.delete(targetUserId!)
      else if (targetUserId) answered.add(targetUserId)
      this.o = decided(this.o, adminId, disposition, targetUserId, { distinctUserIds })
      // Whoever decides knows who holds the account now.
      this.unnoticed.delete(adminId)
      this.decidedAddress.set(adminId, this.o.admins.find(fact => fact.id === adminId)!.email!)
    }

    /** What an operator who knows the people could decide now. */
    truthfulDecisions(adminId: string): Parameters<History['decide']>[] {
      const person = this.personOf.get(adminId)
      const isOwn = (id: string) => this.personOf.get(id) === person
      const { contenders, targetUserId } = classifyAdmin(adminId, classified(this.o, adminId))
      const others = this.o.users.map(fact => fact.id).filter(id => !isOwn(id))
      const own = contenders.filter(({ userId, matchedBy }) => isOwn(userId) && matchedBy.length)
      const active = this.activeMemberOf(person!)?.id
      const lists = [others, others.slice(1), []]
      return lists.flatMap(list => [
        ...own.map(({ userId }) => [adminId, 'same_person', userId, list] as const),
        ...others.map(id => [adminId, 'distinct_person', id, list] as const),
        // This allows a new account, so it must not be about the member that the person uses.
        ...(targetUserId === null || targetUserId !== active
          ? [[adminId, 'distinct_person', null, list] as const]
          : []),
      ]) as Parameters<History['decide']>[]
    }

    check() {
      const existing: string[] = []
      for (const { id } of this.o.admins) {
        if (this.isUnnoticed(id)) continue
        const person = this.personOf.get(id)
        const { classification, targetUserId } = classifyAdmin(id, this.o)
        if (classification === 'existing_user') {
          expect(this.personOf.get(targetUserId!)).toBe(person)
          expect(this.memberOf(targetUserId!).lifecycleState).toBe('active')
          existing.push(targetUserId!)
        }
        if (classification === 'absent_user') {
          const forgotten = [...this.seen.get(id)!].filter(
            member => this.personOf.get(member) === person && !this.answered.get(id)!.has(member)
          )
          expect(forgotten).toEqual([])
        }
      }
      expect(new Set(existing).size).toBe(existing.length)
    }

    /** Corrects every address, then decides truthfully for as long as something is in the way. */
    finish() {
      for (const { id } of this.o.users) {
        const person = this.personOf.get(id)!
        const isCurrent = this.activeMemberOf(person)?.id === id
        this.moveMember(id, isCurrent ? homeOf(person) : `${id}@example.com`)
      }
      for (const { id } of this.o.admins) {
        this.o = withAdmin(this.o, id, { status: 'active' })
        this.moveAdmin(id, homeOf(this.personOf.get(id)!))
      }
      for (let round = 0; round < 8; round++) {
        for (const { id } of this.o.admins) {
          const { blockers, contenders, targetUserId } = classifyAdmin(id, this.o)
          if (blockers.length === 0) continue
          const person = this.personOf.get(id)!
          const own = this.activeMemberOf(person)?.id
          const others = contenders
            .filter(({ userId }) => this.personOf.get(userId) !== person)
            .filter(({ lifecycleState }) => lifecycleState !== 'deleted')
            .map(({ userId }) => userId)
          const isShown = contenders.some(
            ({ userId, matchedBy }) => userId === targetUserId && matchedBy.length === 0
          )
          if (own) this.decide(id, 'same_person', own, others)
          else if (isShown && !others.includes(targetUserId!))
            this.decide(id, 'distinct_person', null, [])
          else if (others.length > 0)
            this.decide(id, 'distinct_person', others[0]!, others.slice(1))
        }
      }
    }
  }

  const number = fc.nat({ max: 60 })
  const steps = fc.array(
    fc.tuple(
      fc.constantFrom(
        ...(['classify', 'classify', 'decide', 'decide', 'move admin', 'move member'] as const),
        ...(['hand over', 'hand over', 'move back', 'move back'] as const),
        ...(['join', 'join', 'leave', 'link', 'revoke', 'disable', 'enable'] as const)
      ),
      number,
      number,
      number
    ),
    { minLength: 3, maxLength: 16 }
  )
  const twoAdmins = fc.tuple(fc.constantFrom(...PEOPLE), fc.constantFrom(...PEOPLE))
  const histories = fc.tuple(twoAdmins, fc.subarray(PEOPLE), steps)

  type Step = [kind: string, one: number, two: number, three: number]
  function play([admins, members, moves]: [string[], string[], Step[]]): History {
    const history = new History(admins, members)
    for (const [kind, one, two, three] of moves) {
      const pick = <T>(list: readonly T[], index: number) => list[index % list.length]
      const adminId = `admin-${one % 2}`
      const memberId = pick(history.o.users, two)?.id
      const address = pick(ADDRESSES, three)!
      const person = pick(PEOPLE, two)!
      if (kind === 'classify') history.classify(adminId)
      if (kind === 'decide') {
        const decision = pick(history.truthfulDecisions(adminId), two * 61 + three)
        if (decision) history.decide(...decision)
      }
      if (kind === 'move admin') history.moveAdmin(adminId, address)
      if (kind === 'move back') history.moveBack(adminId)
      if (kind === 'hand over') {
        const how = pick(['password', 'seen', 'unseen'] as const, one >> 1)!
        const others = PEOPLE.filter(name => name !== history.personOf.get(adminId))
        history.handOver(adminId, pick(others, two)!, address, how)
      }
      if (kind === 'join') history.join(person, address)
      if (kind === 'revoke') history.revoke(adminId)
      if (kind === 'disable') history.o = withAdmin(history.o, adminId, { status: 'disabled' })
      if (kind === 'enable') history.o = withAdmin(history.o, adminId, { status: 'active' })
      if (memberId && kind === 'move member') history.moveMember(memberId, address)
      if (memberId && kind === 'leave') history.leave(memberId, three % 2 === 0)
      if (memberId && kind === 'link') history.link(adminId, memberId)
      history.check()
    }
    return history
  }

  it('never merges two people, and never forgets a member of the administrator', () => {
    fc.assert(
      fc.property(histories, input => {
        play(input)
      }),
      { numRuns: 5_000, seed: 5 }
    )
  })

  it('ends at the right account once the addresses are correct and the decisions truthful', () => {
    const reached = { existing_user: 0, absent_user: 0, retired: 0 }
    fc.assert(
      fc.property(histories, input => {
        const history = play(input)
        const [one, other] = history.o.admins.map(({ id }) => history.personOf.get(id)!)
        // One person with two administrator accounts needs one of them to go first.
        if (one === other) return
        history.finish()
        history.check()
        for (const { id } of history.o.admins) {
          const person = history.personOf.get(id)!
          const isRetired = (userId: string) =>
            history.memberOf(userId).lifecycleState === 'retired' &&
            history.personOf.get(userId) === person
          // Somebody who is linked to their own retired account waits until it is restored.
          if (history.o.links.some(fact => fact.adminId === id && isRetired(fact.userId))) continue
          if (history.o.users.some(fact => isRetired(fact.id))) reached.retired++
          const own = history.activeMemberOf(person)
          if (own) expectExisting(history.o, own.id, id)
          else expectAbsent(history.o, id)
          reached[own ? 'existing_user' : 'absent_user']++
        }
      }),
      { numRuns: 3_000, seed: 7 }
    )
    expect(Math.min(reached.existing_user, reached.absent_user)).toBeGreaterThan(500)
    expect(reached.retired).toBeGreaterThan(100)
  })
})

describe('the result', () => {
  it('no result contains "$2"', () => {
    const hash = fixtureHash('secret')
    expect(hash).toContain(HASH_PREFIX)
    const o = withUser(twins(), 'member', { credential: classifyCredential(hash) })
    const result = classifyAdmin('ana', o)
    expect(result.target).toBe('supported')
    expect(JSON.stringify([result, o])).not.toContain(HASH_PREFIX)
  })

  it('lists blockers in one order and each once', () => {
    const o = observed({
      admins: [admin('ana', ANA), admin('bea', 'ANA@example.com')],
      users: [
        user('holder', ANA),
        user('double', ` ${ANA}`),
        user('linked', BEA, { lifecycleState: 'retired' }),
        user('older', 'old@example.com'),
      ],
      links: [link('ana', 'linked'), link('ana', 'older'), link('bea', 'holder')],
    })
    const expected: Blocker[] = [
      'ADDRESS_BINDING_CONFLICT',
      'SAME_PERSON_UNVERIFIED',
      'RETIRED_TARGET',
      'LINKED_EMAIL_DIVERGENCE',
      'RELATIONSHIP_EMAIL_CONFLICT',
      'HISTORICAL_LINK_AMBIGUITY',
      'RELATIONSHIP_CONFLICT',
    ]
    expect(blockersOf(o)).toEqual(expected)
  })

  it('refuses an administrator that was not observed', () => {
    expect(() => classifyAdmin('nobody', twins())).toThrow('not in this observation')
  })
})

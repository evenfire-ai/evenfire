import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
  type BindingCorroboration,
  REGISTRY_EVIDENCE_TEMPLATE_DIGEST,
  type RegistryEvidenceResult,
  type RegistryExpectation,
  type RegistryTranscript,
  verifyRegistryEvidence,
} from '../src/services/identityMigration/registryEvidence.js'

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

const NOW = new Date('2026-12-29T12:00:00.000Z')
const DEPLOYMENT = 'd0000000-0000-4000-8000-000000000001'
const OTHER_DEPLOYMENT = 'd0000000-0000-4000-8000-000000000002'
const KEY = 'e0000000-0000-4000-8000-000000000001'
const NEXT_KEY = 'e0000000-0000-4000-8000-000000000002'
const FOREIGN_KEY = 'e0000000-0000-4000-8000-000000000003'
const ORG = '0a000000-0000-4000-8000-000000000001'
const OTHER_ORG = '0a000000-0000-4000-8000-000000000002'
const OWNER = 'a0000000-0000-4000-8000-000000000001'
const MEMBER = 'a0000000-0000-4000-8000-000000000002'
const ABSENT = 'a0000000-0000-4000-8000-000000000003'

type Observation = Omit<
  RegistryTranscript,
  'templateDigest' | 'contentDigest' | 'accessReference' | 'planRevisions'
>

const REFERENCE: RegistryTranscript['accessReference'] = {
  cluster: 'registry-prod',
  database: 'registry',
  release: '1.2.3',
  auditReference: 'A. Reader, database access log entry 42',
}

/** What the query prints for three administrators, one of them without an account here. */
function observation(): Observation {
  return {
    deploymentId: DEPLOYMENT,
    orgId: ORG,
    status: 'approved',
    designatedSub: OWNER,
    signingKeyIds: [KEY, NEXT_KEY],
    capturedAt: '2026-12-29T11:50:00.000Z',
    subjects: [
      {
        sub: OWNER,
        accounts: [
          {
            binding: 'bound',
            role: 'owner',
            tokens: [
              {
                class: 'voucher_exchange',
                readOnly: false,
                count: 2,
                lastExpiresAt: '2027-03-01T00:00:00.000Z',
              },
            ],
            keys: { count: 2, withoutExpiry: 1, lastExpiresAt: '2030-01-01T00:00:00.000Z' },
            grants: 1,
          },
        ],
        accountsInOtherDeployments: 2,
      },
      {
        sub: MEMBER,
        accounts: [
          {
            binding: 'legacy',
            role: null,
            tokens: [],
            keys: { count: 0, withoutExpiry: 0, lastExpiresAt: null },
            grants: 0,
          },
        ],
        accountsInOtherDeployments: 0,
      },
      { sub: ABSENT, accounts: [], accountsInOtherDeployments: 1 },
    ],
  }
}

/**
 * The digest of observation(), made with `jq -jcS . observation.json | shasum -a 256`
 * and not with this code.
 */
const OBSERVATION_DIGEST = 'b7d9be47ce5043ed0a1f320f1eeb5d9d80219ec024b562edb4a5d10538c33162'

/** JSON without spaces and with sorted keys, written here a second time on purpose. */
function sorted(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sorted).join(',')}]`
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  const entries = Object.entries(value).sort(([one], [other]) => (one < other ? -1 : 1))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${sorted(item)}`).join(',')}}`
}

/** A transcript whose digest fits its content, so that only the change itself can be refused. */
function transcript(
  change: Partial<Observation> = {},
  frame: Partial<RegistryTranscript> = {}
): RegistryTranscript {
  return sealed({ ...observation(), ...change }, frame)
}

function sealed(content: Observation, frame: Partial<RegistryTranscript> = {}): RegistryTranscript {
  return {
    ...content,
    templateDigest: REGISTRY_EVIDENCE_TEMPLATE_DIGEST,
    contentDigest: sha256(sorted(content)),
    accessReference: REFERENCE,
    planRevisions: { [OWNER]: 3, [MEMBER]: 1, [ABSENT]: 7 },
    ...frame,
  }
}

function managed(change: Partial<BindingCorroboration> = {}): BindingCorroboration {
  return {
    source: 'managed_deployment_get',
    deploymentId: DEPLOYMENT,
    status: 'approved',
    designatedSub: OWNER,
    observedAt: '2026-12-29T11:51:00.000Z',
    ...change,
  }
}

const selfHosted = (change: Partial<BindingCorroboration> = {}) =>
  managed({ source: 'self_hosted_status', designatedSub: null, ...change })

type Managed = Extract<RegistryExpectation, { connection: 'managed' }>
type SelfHosted = Extract<RegistryExpectation, { connection: 'self_hosted' }>

const plans = {
  affectedSubs: [OWNER, MEMBER, ABSENT],
  templateDigest: REGISTRY_EVIDENCE_TEMPLATE_DIGEST,
  planRevisions: { [OWNER]: 3, [MEMBER]: 1, [ABSENT]: 7 },
}

const verify = (
  input: unknown,
  change: Partial<Managed> = {},
  now: Date = NOW
): RegistryEvidenceResult =>
  verifyRegistryEvidence(
    input,
    { connection: 'managed', keyId: KEY, corroboration: managed(), ...plans, ...change },
    now
  )

const verifySelfHosted = (
  input: unknown,
  change: Partial<SelfHosted> = {}
): RegistryEvidenceResult =>
  verifyRegistryEvidence(
    input,
    {
      connection: 'self_hosted',
      keyId: KEY,
      deploymentId: DEPLOYMENT,
      connectionStatus: 'connected',
      corroboration: selfHosted(),
      ...plans,
      ...change,
    },
    NOW
  )

const refusedFor = (cause: string) => ({ trust: 'REGISTRY_EVIDENCE_UNVERIFIED', cause })

/** Every place in a JSON value, as the list of keys that leads to it. */
function placesIn(value: unknown, path: string[] = []): string[][] {
  if (value === null || typeof value !== 'object') return [path]
  const inside = Object.entries(value).flatMap(([key, item]) => placesIn(item, [...path, key]))
  return path.length > 0 ? [path, ...inside] : inside
}

/** A copy of the value in which one place holds something else, or nothing at all. */
function withPlace<T>(value: T, path: string[], replacement: unknown): T {
  const copy = structuredClone(value)
  const last = path[path.length - 1]!
  let parent = copy as Record<string, unknown>
  for (const key of path.slice(0, -1)) parent = parent[key] as Record<string, unknown>
  if (replacement === undefined) delete parent[last]
  else parent[last] = replacement
  return copy
}

describe('Registry evidence', () => {
  it('is corroborated when the transcript, the plans and the second source agree', () => {
    expect(verify(transcript())).toEqual({
      trust: 'CORROBORATED',
      facts: {
        ...observation(),
        contentDigest: OBSERVATION_DIGEST,
        corroboratedBy: 'managed_deployment_get',
      },
    })
  })

  describe('without a Registry connection', () => {
    const none: RegistryExpectation = { connection: 'none' }

    it('no Registry connection is NOT_APPLICABLE, and claiming it with one is refused', () => {
      expect(verifyRegistryEvidence(null, none, NOW)).toEqual({ trust: 'NOT_APPLICABLE' })
      for (const claim of [
        null,
        undefined,
        'NOT_APPLICABLE',
        [],
        {},
        none,
        { trust: 'NOT_APPLICABLE' },
      ]) {
        expect(verify(claim)).toMatchObject({ trust: 'REGISTRY_EVIDENCE_UNVERIFIED' })
      }
      expect(verify(null)).toEqual(refusedFor('template_mismatch'))
      expect(verify({ ...transcript(), trust: 'NOT_APPLICABLE' })).toEqual(
        refusedFor('template_mismatch')
      )
    })

    it('ignores a transcript that is sent all the same', () => {
      expect(verifyRegistryEvidence(transcript(), none, NOW)).toEqual({ trust: 'NOT_APPLICABLE' })
    })
  })

  describe('template_mismatch', () => {
    it('refuses a transcript of another query', () => {
      expect(verify(transcript({}, { templateDigest: sha256('another query') }))).toEqual(
        refusedFor('template_mismatch')
      )
    })

    it('refuses the reviewed query of another release', () => {
      expect(verify(transcript(), { templateDigest: sha256('the next release') })).toEqual(
        refusedFor('template_mismatch')
      )
    })
  })

  describe('digest_mismatch', () => {
    it('accepts the digest that jq and shasum give', () => {
      expect(verify(transcript({}, { contentDigest: OBSERVATION_DIGEST }))).toMatchObject({
        trust: 'CORROBORATED',
      })
    })

    it('does not depend on the order of the keys, which a JSONB column changes', () => {
      const { subjects, ...rest } = transcript()
      const reordered = {
        subjects: subjects.map(subject => Object.fromEntries(Object.entries(subject).reverse())),
        ...Object.fromEntries(Object.entries(rest).reverse()),
      }
      expect(verify(reordered)).toMatchObject({ trust: 'CORROBORATED' })
    })

    it('refuses content that changed after the digest was made', () => {
      const changed = transcript()
      changed.subjects[0]!.accounts[0]!.role = 'member'
      expect(verify(changed)).toEqual(refusedFor('digest_mismatch'))
    })

    it('refuses a new time on an old capture', () => {
      expect(verify({ ...transcript(), capturedAt: '2026-12-29T11:59:00.000Z' })).toEqual(
        refusedFor('digest_mismatch')
      )
    })
  })

  describe('binding_mismatch', () => {
    it('accepts 100 signing keys, and refuses one more', () => {
      const others = (count: number) =>
        Array.from(
          { length: count },
          (_, i) => `e0000000-0000-4000-9000-${String(i).padStart(12, '0')}`
        )
      expect(verify(transcript({ signingKeyIds: [KEY, ...others(99)] }))).toMatchObject({
        trust: 'CORROBORATED',
      })
      expect(verify(transcript({ signingKeyIds: [KEY, ...others(100)] }))).toEqual(
        refusedFor('binding_mismatch')
      )
    })

    it('refuses a transcript about another deployment', () => {
      const change = { deploymentId: OTHER_DEPLOYMENT }
      expect(verifySelfHosted(transcript(change), { corroboration: selfHosted(change) })).toEqual(
        refusedFor('binding_mismatch')
      )
    })

    it('refuses evidence taken before the connection was replaced', () => {
      expect(verifySelfHosted(transcript(), { deploymentId: OTHER_DEPLOYMENT })).toEqual(
        refusedFor('binding_mismatch')
      )
    })

    it('knows a managed deployment by its key id, and says which deployment it is', () => {
      const change = { deploymentId: OTHER_DEPLOYMENT }
      expect(verify(transcript(change), { corroboration: managed(change) })).toMatchObject({
        trust: 'CORROBORATED',
        facts: { deploymentId: OTHER_DEPLOYMENT, signingKeyIds: [KEY, NEXT_KEY] },
      })
    })

    it.each([
      ['a managed deployment', verify],
      ['a self-hosted deployment', verifySelfHosted],
    ])('accepts any live key of %s, and no other', (_, check) => {
      for (const keyId of [KEY, NEXT_KEY]) {
        expect(check(transcript(), { keyId })).toMatchObject({ trust: 'CORROBORATED' })
      }
      for (const keyId of [FOREIGN_KEY, '', ' ', undefined as unknown as string]) {
        expect(check(transcript(), { keyId })).toEqual(refusedFor('binding_mismatch'))
      }
      expect(check(transcript({ signingKeyIds: [NEXT_KEY, FOREIGN_KEY] }))).toEqual(
        refusedFor('binding_mismatch')
      )
    })

    it.each([
      ['no key', []],
      ['nothing', undefined],
      ['one text in place of a list', KEY],
      ['a key id that is no id', [KEY, 'any text at all']],
      ['an empty key id', ['']],
    ])('refuses a transcript that lists %s', (_, signingKeyIds) => {
      const input = transcript({ signingKeyIds: signingKeyIds as string[] })
      expect(verify(input)).toEqual(refusedFor('binding_mismatch'))
      expect(verify(input, { keyId: '' })).toEqual(refusedFor('binding_mismatch'))
      expect(verifySelfHosted(input)).toEqual(refusedFor('binding_mismatch'))
    })

    it.each(['pending', 'rejected', 'suspended', 'APPROVED', ''])(
      'refuses a deployment whose status in the Registry is "%s"',
      status => {
        expect(verify(transcript({ status }), { corroboration: managed({ status }) })).toEqual(
          refusedFor('binding_mismatch')
        )
      }
    )

    it.each(['pending', 'approved'] as const)(
      'refuses a connection that is only "%s" here',
      connectionStatus => {
        expect(verifySelfHosted(transcript(), { connectionStatus })).toEqual(
          refusedFor('binding_mismatch')
        )
      }
    )

    it('refuses a designated administrator that is no id, also when both sources agree', () => {
      const designatedSub = 'any text at all'
      const corroboration = managed({ designatedSub })
      expect(verify(transcript({ designatedSub }), { corroboration })).toEqual(
        refusedFor('binding_mismatch')
      )
    })

    it('refuses a deployment id that is no id, also when both sources agree', () => {
      const change = { deploymentId: 'any text at all' }
      expect(verify(transcript(change), { corroboration: managed(change) })).toEqual(
        refusedFor('binding_mismatch')
      )
    })

    it('refuses a deployment without an organization', () => {
      const orgId = null as unknown as string
      expect(verify(transcript({ orgId }))).toEqual(refusedFor('binding_mismatch'))
    })
  })

  describe('stale', () => {
    it('evidence 15 minutes and 1 second old is stale', () => {
      const capturedAt = '2026-12-29T11:44:59.000Z'
      expect(verify(transcript({ capturedAt }))).toEqual(refusedFor('stale'))
    })

    it('accepts evidence that is exactly 15 minutes old, and not a millisecond more', () => {
      const limit = transcript({ capturedAt: '2026-12-29T11:45:00.000Z' })
      expect(verify(limit)).toMatchObject({ trust: 'CORROBORATED' })
      expect(verify(limit, {}, new Date(NOW.getTime() + 1))).toEqual(refusedFor('stale'))
    })

    it('goes stale on a later read, although nothing else changed', () => {
      const stored = transcript()
      expect(verify(stored)).toMatchObject({ trust: 'CORROBORATED' })
      expect(verify(stored, {}, new Date('2026-12-29T12:06:00.000Z'))).toEqual(refusedFor('stale'))
    })

    it.each([
      ['in the future', '2026-12-29T12:00:00.001Z'],
      ['without a zone', '2026-12-29T11:50:00.000'],
      ['on a day that does not exist', '2026-02-30T11:50:00.000Z'],
      ['that is no date', 'ten minutes ago'],
      ['that is empty', ''],
    ])('refuses a time of capture %s', (_, capturedAt) => {
      expect(verify(transcript({ capturedAt }))).toEqual(refusedFor('stale'))
    })

    it.each(['2026-12-29T11:44:59.000Z', '2026-12-29T12:00:00.001Z', 'just now'])(
      'refuses a second source observed at "%s"',
      observedAt => {
        expect(verify(transcript(), { corroboration: managed({ observedAt }) })).toEqual(
          refusedFor('stale')
        )
      }
    )

    it('accepts nothing when the current time is not known', () => {
      expect(verify(transcript(), {}, new Date(Number.NaN))).toEqual(refusedFor('stale'))
    })
  })

  describe('plan_revision_mismatch', () => {
    it.each([
      ['another revision', { [OWNER]: 4, [MEMBER]: 1, [ABSENT]: 7 }],
      ['a missing plan', { [OWNER]: 3, [MEMBER]: 1 }],
      ['an extra plan', { [OWNER]: 3, [MEMBER]: 1, [ABSENT]: 7, [OTHER_DEPLOYMENT]: 1 }],
      ['another plan in place of one', { [OWNER]: 3, [MEMBER]: 1, [OTHER_DEPLOYMENT]: 7 }],
      ['a name that every object has', { [OWNER]: 3, [MEMBER]: 1, constructor: 7 }],
      ['no plan', {}],
    ])('refuses %s, whichever side has it', (_, planRevisions) => {
      expect(verify(transcript({}, { planRevisions }))).toEqual(
        refusedFor('plan_revision_mismatch')
      )
      expect(verify(transcript(), { planRevisions })).toEqual(refusedFor('plan_revision_mismatch'))
    })
  })

  describe('incomplete_subjects', () => {
    const [owner, member, absent] = observation().subjects

    it('an empty result needs an explicit absence row per subject', () => {
      expect(verify(transcript({ subjects: [] }))).toEqual(refusedFor('incomplete_subjects'))
      const subjects = [OWNER, MEMBER, ABSENT].map(sub => ({
        sub,
        accounts: [],
        accountsInOtherDeployments: 0,
      }))
      expect(verify(transcript({ subjects }))).toMatchObject({ trust: 'CORROBORATED' })
    })

    it.each([
      ['a missing subject', [owner!, member!]],
      ['a subject given twice', [owner!, member!, absent!, absent!]],
      ['a subject twice in place of another', [owner!, member!, member!]],
      ['an unexpected subject', [owner!, member!, absent!, { ...absent!, sub: OTHER_DEPLOYMENT }]],
    ])('refuses %s', (_, subjects) => {
      expect(verify(transcript({ subjects }))).toEqual(refusedFor('incomplete_subjects'))
    })

    it('accepts two accounts of one administrator, and refuses a third', () => {
      const [bound] = owner!.accounts
      const [legacy] = member!.accounts
      const having = (...accounts: Observation['subjects'][number]['accounts']) =>
        verify(transcript({ subjects: [{ ...owner!, accounts }, member!, absent!] }))
      expect(having(bound!, legacy!)).toMatchObject({ trust: 'CORROBORATED' })
      expect(having(bound!, legacy!, legacy!)).toEqual(refusedFor('incomplete_subjects'))
    })

    it('accepts four entries for tokens, and refuses a fifth', () => {
      const [bound] = owner!.accounts
      const [token] = bound!.tokens
      const having = (count: number) => {
        const tokens = Array.from({ length: count }, () => token!)
        const accounts = [{ ...bound!, tokens }]
        return verify(transcript({ subjects: [{ ...owner!, accounts }, member!, absent!] }))
      }
      expect(having(4)).toMatchObject({ trust: 'CORROBORATED' })
      expect(having(5)).toEqual(refusedFor('incomplete_subjects'))
    })

    it('accepts 1000 administrators, and refuses one more', () => {
      const having = (count: number) => {
        const subs = Array.from(
          { length: count },
          (_, i) => `a0000000-0000-4000-9000-${String(i).padStart(12, '0')}`
        )
        const subjects = subs.map(sub => ({ ...absent!, sub }))
        return verify(transcript({ subjects }), { affectedSubs: subs })
      }
      expect(having(1000)).toMatchObject({ trust: 'CORROBORATED' })
      expect(having(1001)).toEqual(refusedFor('incomplete_subjects'))
    })

    it('says that an administrator without an account here has one elsewhere', () => {
      const subjects = [owner!, member!, { ...absent!, accountsInOtherDeployments: 2 }]
      const result = verify(transcript({ subjects }))
      expect(result).toMatchObject({ trust: 'CORROBORATED', facts: { subjects } })
    })

    it.each([undefined, null, -1, 1.5, '1', [OTHER_DEPLOYMENT]])(
      'refuses %j as the number of accounts in other deployments',
      count => {
        const place = ['subjects', '2', 'accountsInOtherDeployments']
        expect(verify(sealed(withPlace(observation(), place, count)))).toEqual(
          refusedFor('incomplete_subjects')
        )
      }
    )

    it('refuses the output of a run without subjects', () => {
      const subjects = null as unknown as Observation['subjects']
      expect(verify(transcript({ subjects }))).toEqual(refusedFor('incomplete_subjects'))
    })
  })

  describe('missing_access_reference', () => {
    // Put together here, because no file may hold what looks like a credential.
    const PASSWORD = ['pass', 'word'].join('')
    const CLIENT_SECRET = ['client', 'secret'].join('_')
    const USER_TOKEN = sha256('fixture').slice(0, 48)
    const databaseUrl = (account: string) => ['postgres', `//${account}@db.test/registry`].join(':')
    const PARTS = ['cluster', 'database', 'release', 'auditReference'] as const
    const refused = refusedFor('missing_access_reference')
    const having = (accessReference: unknown) =>
      verify({ ...transcript(), accessReference } as RegistryTranscript)
    /** The results for the same text in each of the four parts, with the others in order. */
    const inEachPart = (text: unknown) => PARTS.map(part => having({ ...REFERENCE, [part]: text }))

    it.each([undefined, null, '', ' ', ' \n', '-', '( / ) .', 42, ['registry-prod']])(
      'needs every part, and refuses %j in place of one',
      value => {
        expect(inEachPart(value)).toEqual(PARTS.map(() => refused))
      }
    )

    it('refuses one text in place of the four parts, and a part that is not asked for', () => {
      for (const reference of [
        'Registry production database, release 1.2.3, access log entry 42',
        Object.values(REFERENCE),
        { ...REFERENCE, note: 'fixture' },
        {},
        null,
        undefined,
      ]) {
        expect(having(reference)).toEqual(refused)
      }
    })

    it.each([
      ['an organization key', ['ef', 'rk_', 'fixture'].join('')],
      ['a signed token', ['ey', 'Jfixture', '.', 'ey', 'Jfixture', '.fixture'].join('')],
      ['a user token', USER_TOKEN],
      ['a user token in capital letters', USER_TOKEN.toUpperCase()],
      ['a user token after an underscore', `token_${USER_TOKEN}`],
      ['a user token before an underscore', `${USER_TOKEN}_1`],
      ['a user token between other letters', `x${USER_TOKEN}z`],
      ['a private key', ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ')],
      ['a database URL with a password', databaseUrl('reader:fixture')],
      ['a database URL with only a password', databaseUrl(':fixture')],
      ['an account with a password and a host', 'reader:fixture@db.test'],
      ['connection parameters', `${PASSWORD}=fixture host=db.test`],
      ['short connection parameters', 'Pwd=fixture'],
      ['a password in JSON', JSON.stringify({ [PASSWORD]: 'fixture' })],
      ['a password on a command line', `psql --${PASSWORD} fixture`],
      ['a password in the environment', `PG${PASSWORD.toUpperCase()}=fixture`],
      ['a header with a password', ['Authorization:', 'Basic', 'fixture'].join(' ')],
      ['a header with a token', ['Bearer', 'fixture'].join(' ')],
      ['a token as a parameter', ['token', 'fixture'].join('=')],
      ['a client credential', `${CLIENT_SECRET}=fixture`],
    ])('refuses a reference that holds %s, and does not repeat it', (_, credential) => {
      expect(inEachPart(`signed in with ${credential}`)).toEqual(PARTS.map(() => refused))
    })

    it.each([
      PASSWORD,
      'passphrase',
      'passwd',
      'pwd',
      'Secret',
      CLIENT_SECRET,
      'BEARER',
      'basic',
      'Authorization',
      `PG${PASSWORD.toUpperCase()}`,
    ])('refuses the word %s, whatever follows it', word => {
      expect(inEachPart(`log entry 42, ${word}: fixture`)).toEqual(PARTS.map(() => refused))
    })

    it.each([
      [
        'wide letters',
        [...PASSWORD].map(c => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join(''),
      ],
      [
        'mathematical letters',
        [...PASSWORD].map(c => String.fromCodePoint(c.charCodeAt(0) + 0x1d3b9)).join(''),
      ],
      ['an old form of the letter s', PASSWORD.replace('s', '\u017f')],
      ['an invisible mark inside', PASSWORD.split('').join('\u034f')],
      ['an invisible letter inside', PASSWORD.split('').join('\u3164')],
      ['wide letters in a prefix', ['\uff45\uff46', 'rk_fixture'].join('')],
      ['an invisible mark in a token', USER_TOKEN.replace(/^.{9}/, '$&\ufe0f')],
    ])('refuses a word that is written with %s', (_, word) => {
      expect(inEachPart(`log entry 42, ${word}`)).toEqual(PARTS.map(() => refused))
    })

    it.each(['\u034f', '\u3164', ' \ufe0f '])('refuses a part that only looks empty: %j', text => {
      expect(inEachPart(text)).toEqual(PARTS.map(() => refused))
    })

    it.each([...`=@%'"\`{}[]<>\\|&?!*$~^\n\r\t\u00a0\u2028`])(
      'refuses the character %j',
      character => {
        for (const text of [`log entry${character}42`, `log entry 42${character}`]) {
          expect(inEachPart(text)).toEqual(PARTS.map(() => refused))
        }
      }
    )

    it.each([
      ['a hash next to an underscore', `entry_${sha256('a')}_1, ${sha256('b').toUpperCase()}`],
      ['a commit and an image', `commit ${sha256('a').slice(0, 40)}, image sha256:${sha256('b')}`],
      [
        'the id of an audit entry',
        `cluster audit log, 2026-12-29T11:50:00.123Z, entry ${DEPLOYMENT}`,
      ],
      ['a ticket URL with a port', 'https://tickets.test:8443/browse/OPS-42#comment_7'],
      ['a name with accents', 'Zoë Núñez (on call); prod-eu/registry, Registry 1.2.3+4'],
      ['a name with combined accents', 'Zoë Núñez'.normalize('NFD')],
      ['a name in other letters', '佐藤 花子, Олена Коваль, ﬁona'],
    ])('accepts a reference with %s', (_, text) => {
      for (const result of inEachPart(text)) expect(result).toMatchObject({ trust: 'CORROBORATED' })
    })

    it('accepts 500 characters in a part, and refuses more without cutting them', () => {
      const text = 'log entry 42 '.repeat(40)
      for (const result of inEachPart(text.slice(0, 500))) {
        expect(result).toMatchObject({ trust: 'CORROBORATED' })
      }
      expect(inEachPart(text.slice(0, 501))).toEqual(PARTS.map(() => refused))
    })
  })

  describe('uncorroborated_binding', () => {
    it("an operator's transcript without independent corroboration stays unverified", () => {
      for (const corroboration of [null, undefined, {}, 'checked by hand', transcript()]) {
        expect(verify(transcript(), { corroboration })).toEqual(
          refusedFor('uncorroborated_binding')
        )
      }
    })

    it.each([
      ['about another deployment', managed({ deploymentId: OTHER_DEPLOYMENT })],
      ['with another status', managed({ status: 'suspended' })],
      ['with another designated administrator', managed({ designatedSub: MEMBER })],
      ['without the designated administrator', managed({ designatedSub: null })],
      ['with another organization', managed({ orgId: OTHER_ORG })],
      ['with an organization that is no id', managed({ orgId: '' })],
      ['from the transcript itself', { ...managed(), source: 'operator_statement' }],
      ['with more than it may hold', { ...managed(), note: 'fixture' }],
    ])('refuses a second source %s', (_, corroboration) => {
      expect(verify(transcript(), { corroboration })).toEqual(refusedFor('uncorroborated_binding'))
    })

    it('accepts a second source with the same organization, and one that names none', () => {
      for (const corroboration of [managed({ orgId: ORG }), managed()]) {
        expect(verify(transcript(), { corroboration })).toMatchObject({ trust: 'CORROBORATED' })
      }
    })

    it('refuses the second source of the other kind of deployment', () => {
      const status = selfHosted({ designatedSub: OWNER })
      expect(verify(transcript(), { corroboration: status })).toEqual(
        refusedFor('uncorroborated_binding')
      )
      expect(verifySelfHosted(transcript(), { corroboration: managed() })).toEqual(
        refusedFor('uncorroborated_binding')
      )
    })

    it('refuses a second source that names another deployment than the transcript', () => {
      const corroboration = managed({ deploymentId: OTHER_DEPLOYMENT })
      expect(verify(transcript(), { corroboration })).toEqual(refusedFor('uncorroborated_binding'))
      expect(verify(transcript({ deploymentId: OTHER_DEPLOYMENT }))).toEqual(
        refusedFor('uncorroborated_binding')
      )
    })

    it('takes the designated administrator of a self-hosted deployment from the transcript', () => {
      for (const designatedSub of [null, OWNER]) {
        expect(
          verifySelfHosted(transcript(), { corroboration: selfHosted({ designatedSub }) })
        ).toMatchObject({
          trust: 'CORROBORATED',
          facts: { designatedSub: OWNER, corroboratedBy: 'self_hosted_status' },
        })
      }
      expect(
        verifySelfHosted(transcript(), { corroboration: selfHosted({ designatedSub: MEMBER }) })
      ).toEqual(refusedFor('uncorroborated_binding'))
    })

    it('accepts a deployment without a designated administrator when both sources say so', () => {
      const none = transcript({ designatedSub: null })
      expect(verify(none, { corroboration: managed({ designatedSub: null }) })).toMatchObject({
        trust: 'CORROBORATED',
        facts: { designatedSub: null },
      })
      expect(verify(none)).toEqual(refusedFor('uncorroborated_binding'))
    })
  })

  describe('any single change', () => {
    const REPLACEMENTS = [undefined, null, '', 'x', 1.5, -1, true, [], {}, { extra: 1 }]

    it.each([
      ['managed', verify],
      ['self-hosted', verifySelfHosted],
    ])('of a %s transcript is refused, unless it is another access reference', (_, check) => {
      const whole = transcript()
      for (const place of placesIn(whole)) {
        for (const replacement of REPLACEMENTS) {
          const name = `${place.join('.')} = ${JSON.stringify(replacement)}`
          const result = check(withPlace(whole, place, replacement))
          const accepted = place[0] === 'accessReference' && place.length > 1 && replacement === 'x'
          const unchanged =
            JSON.stringify(withPlace(whole, place, replacement)) === JSON.stringify(whole)
          expect(result.trust, name).toBe(
            accepted || unchanged ? 'CORROBORATED' : 'REGISTRY_EVIDENCE_UNVERIFIED'
          )
        }
      }
    })

    it('of the shape is refused even with a digest that fits', () => {
      const whole = observation()
      for (const place of placesIn(whole)) {
        for (const replacement of [undefined, 'x', 1.5, -1, { extra: 1 }]) {
          const name = `${place.join('.')} = ${JSON.stringify(replacement)}`
          const result = verify(sealed(withPlace(whole, place, replacement)))
          expect(result.trust, name).toBe('REGISTRY_EVIDENCE_UNVERIFIED')
        }
      }
    })

    it('of the second source is refused', () => {
      const whole = managed()
      for (const place of placesIn(whole)) {
        for (const replacement of REPLACEMENTS) {
          const corroboration = withPlace(whole, place, replacement)
          expect(verify(transcript(), { corroboration }).trust, place.join('.')).toBe(
            'REGISTRY_EVIDENCE_UNVERIFIED'
          )
        }
      }
    })
  })

  describe('a field that the query does not print', () => {
    const value = 'fixture-value-that-must-not-come-back'

    it.each([
      ['the transcript', [], 'template_mismatch'],
      ['a subject', ['subjects', '0'], 'incomplete_subjects'],
      ['an account', ['subjects', '0', 'accounts', '0'], 'incomplete_subjects'],
      ['a token class', ['subjects', '0', 'accounts', '0', 'tokens', '0'], 'incomplete_subjects'],
      ['the keys', ['subjects', '0', 'accounts', '0', 'keys'], 'incomplete_subjects'],
    ])('is refused in %s, and its value is not repeated', (_, place, cause) => {
      const content = withPlace(observation(), [...place, 'tokenHash'], value)
      expect(verify(sealed(content))).toEqual(refusedFor(cause))
    })

    it('is refused with a cause also when every object has something of that name', () => {
      const content = withPlace(observation(), ['constructor'], value)
      expect(verify(sealed(content))).toEqual(refusedFor('template_mismatch'))
    })
  })

  it('leaves the access reference out of the facts', () => {
    const result = JSON.stringify(verify(transcript()))
    expect(result).not.toContain('accessReference')
    for (const text of Object.values(REFERENCE)) expect(result).not.toContain(text)
  })
})

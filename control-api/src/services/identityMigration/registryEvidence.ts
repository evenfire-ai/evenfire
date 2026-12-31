import { z } from 'zod'
import type { RegistryConnectionRow } from '../registryConnectionDb.js'
import { fieldOf, sha256 } from './shared.js'

/** SHA-256 of the only query that counts. The operator of the Registry has the query. */
export const REGISTRY_EVIDENCE_TEMPLATE_DIGEST =
  'c2927d5f2b485d814159eb174fc403c8a05cb1afed07ab95856056d695481994'

const MAX_AGE_MS = 15 * 60 * 1000

/**
 * Upper limits for what is stored with an attestation. More than this is refused
 * and never cut.
 */
const MAX_PLAIN_TEXT_LENGTH = 500
const MAX_SUBJECTS = 1000
const MAX_SIGNING_KEYS = 100
const MAX_ACCOUNTS = 2
const MAX_TOKEN_GROUPS = 4

/** One account that the Registry holds for an administrator. */
export type RegistryAccount = {
  /** One of the words of the query. The operator of the Registry knows what each one says. */
  binding: 'bound' | 'adoptable' | 'legacy'
  /** The role in the deployment's organization. Null for an account outside it. */
  role: 'owner' | 'member' | null
  /** Tokens that are valid at the time of capture, in groups. */
  tokens: {
    class: 'voucher_exchange' | 'successor'
    readOnly: boolean
    count: number
    lastExpiresAt: string
  }[]
  /** Organization keys of the account that still work. */
  keys: { count: number; withoutExpiry: number; lastExpiresAt: string | null }
  /** How often the account gave access to another organization. */
  grants: number
}

/**
 * What the query prints. `subjects` names every administrator, also those without
 * an account. `accountsInOtherDeployments` counts the accounts with the same id
 * that belong to another deployment: an earlier registration of this installation,
 * or another installation with the same ids. Nothing else is said about them here.
 */
export type RegistryObservation = {
  deploymentId: string
  orgId: string
  /** The status in the Registry, or `suspended`. */
  status: string
  designatedSub: string | null
  /** The keys whose vouchers the Registry accepts for this deployment. Ids only. */
  signingKeyIds: string[]
  capturedAt: string
  subjects: { sub: string; accounts: RegistryAccount[]; accountsInOtherDeployments: number }[]
}

/**
 * Which database of the Registry was read, and where that access is recorded. Only
 * the form of the four texts is checked here. Whether the log has the entry is for
 * the administrator to check who records the attestation.
 */
export type RegistryAccessReference = {
  cluster: string
  database: string
  /** The release of the Registry. */
  release: string
  /** Who read the database, the access log with the id of the entry, and a ticket. */
  auditReference: string
}

/**
 * The output of the query with what the operator adds to it. An operator cannot
 * say here that the check does not apply: see RegistryExpectation.
 */
export type RegistryTranscript = RegistryObservation & {
  templateDigest: string
  contentDigest: string
  accessReference: RegistryAccessReference
  /** The revision of every administrator's plan, by the id of the administrator. */
  planRevisions: Record<string, number>
}

/**
 * What a second source says about the deployment. A self-hosted one knows neither
 * `orgId` nor `designatedSub`. An `orgId` that is given has to fit.
 */
export type BindingCorroboration = {
  source: 'managed_deployment_get' | 'self_hosted_status'
  deploymentId: string
  orgId?: string | undefined
  status: string
  designatedSub: string | null
  observedAt: string
}

/**
 * What Control API knows about its own connection to the Registry, never what an
 * operator says about it.
 *
 * - none: there is no `registry_connection` row, and the managed voucher key and
 *   its key id are both unset. Any one of the three means a connection. This is
 *   the only way to NOT_APPLICABLE. It says nothing about a connection that was
 *   removed. So the attestation also has to state "never connected" or
 *   "disconnected", with a reason, and that is not checked here.
 * - self_hosted: the row holds the key that signs vouchers. `keyId`,
 *   `deploymentId` and `connectionStatus` are from that row.
 * - managed: the configuration holds the key, and `keyId` is the configured key
 *   id, empty if it is unset. Control API does not know the id of the deployment
 *   here, so there is no field for it. The transcript names the deployment, the
 *   key id shows that it is this one, and the second source has to name it too.
 *
 * With both a row and a configured key, REGISTRY_CONNECTION_MODE says which one
 * signs vouchers.
 */
export type RegistryExpectation =
  | { connection: 'none' }
  | ((
      | {
          connection: 'self_hosted'
          keyId: string
          deploymentId: string
          connectionStatus: RegistryConnectionRow['status']
        }
      | { connection: 'managed'; keyId: string }
    ) & {
      affectedSubs: string[]
      templateDigest: string
      planRevisions: Record<string, number>
      /** A BindingCorroboration as it was sent. It is checked here, like the transcript. */
      corroboration: unknown
    })

/**
 * Why evidence does not count, in the order of the checks. The first one that
 * applies is the answer.
 *
 * - template_mismatch: no transcript, not in the form of the query, or of another query
 * - digest_mismatch: the content is not the content that the digest was made of
 * - binding_mismatch: another deployment, one without the key that Control API signs
 *   with, or one that is not in service on both sides
 * - stale: a time that is too old, in the future or unreadable
 * - plan_revision_mismatch: a plan that is changed, missing or extra
 * - incomplete_subjects: an administrator who is missing, given twice or not expected
 * - missing_access_reference: a part is missing, or is not the plain text that is allowed
 * - uncorroborated_binding: no second source, the one of the other kind of deployment,
 *   or one that says something else
 *
 * A single field that cannot be read has the cause in CAUSE_OF_FIELD, and that
 * comes before all others. The age of the second source is checked last.
 */
export type RegistryEvidenceCause =
  | 'template_mismatch'
  | 'digest_mismatch'
  | 'binding_mismatch'
  | 'stale'
  | 'plan_revision_mismatch'
  | 'incomplete_subjects'
  | 'missing_access_reference'
  | 'uncorroborated_binding'

const CAUSE_OF_FIELD: Record<keyof RegistryTranscript, RegistryEvidenceCause> = {
  deploymentId: 'binding_mismatch',
  orgId: 'binding_mismatch',
  status: 'binding_mismatch',
  designatedSub: 'binding_mismatch',
  signingKeyIds: 'binding_mismatch',
  capturedAt: 'stale',
  subjects: 'incomplete_subjects',
  templateDigest: 'template_mismatch',
  contentDigest: 'digest_mismatch',
  accessReference: 'missing_access_reference',
  planRevisions: 'plan_revision_mismatch',
}

/** Holds no credential, and neither the access reference nor anything that was refused. */
export type RegistryFacts = RegistryObservation & {
  contentDigest: string
  corroboratedBy: BindingCorroboration['source']
}

export type RegistryEvidenceResult =
  | { trust: 'NOT_APPLICABLE' }
  | { trust: 'CORROBORATED'; facts: RegistryFacts }
  | { trust: 'REGISTRY_EVIDENCE_UNVERIFIED'; cause: RegistryEvidenceCause }

/**
 * Every part of the access reference is plain text. Connection strings, parameters
 * and JSON need other characters, and the words often stand next to a credential.
 * This does not find every credential: one that stands alone or behind another word
 * looks like the id of a log entry. So whoever writes one has to read it once more.
 */
const PLAIN_TEXT = /^[\p{L}\p{M}0-9 .,:;/#_\-()+]*$/u
const CREDENTIAL_WORD = /password|passphrase|passwd|pwd|secret|bearer|basic|authorization/i
/** An organization key, a signed token or a private key. */
const CREDENTIAL = /efrk_|eyJ|-----BEGIN/
/** A row of digits that can be a token. A longer or shorter one is a hash or an id. */
const USER_TOKEN = /(?<![0-9a-f])[0-9a-f]{48}(?![0-9a-f])/i

/** The text as it reads: letters in their plain form, without characters that do not show. */
const asItReads = (text: string) =>
  text.replace(/\p{Default_Ignorable_Code_Point}/gu, '').normalize('NFKC')

function isPlainText(text: string): boolean {
  const read = asItReads(text)
  return (
    PLAIN_TEXT.test(text) &&
    /[\p{L}\p{N}]/u.test(read) &&
    ![CREDENTIAL_WORD, CREDENTIAL, USER_TOKEN].some(pattern => pattern.test(read))
  )
}

export const plainText = z.string().max(MAX_PLAIN_TEXT_LENGTH).refine(isPlainText)
const time = z.iso.datetime()
const count = z.int().nonnegative()

/**
 * Unknown fields are refused, and every text that reaches the facts is an id, a
 * date, one of the listed words or equal to what Control API expects. So nothing
 * else can be stored or shown with a transcript.
 */
export const registryTranscriptSchema = z.strictObject({
  deploymentId: z.guid(),
  orgId: z.guid(),
  status: z.string(),
  designatedSub: z.guid().nullable(),
  signingKeyIds: z.array(z.guid()).max(MAX_SIGNING_KEYS),
  capturedAt: time,
  subjects: z
    .array(
      z.strictObject({
        sub: z.string(),
        accounts: z
          .array(
            z.strictObject({
              binding: z.enum(['bound', 'adoptable', 'legacy']),
              role: z.enum(['owner', 'member']).nullable(),
              tokens: z
                .array(
                  z.strictObject({
                    class: z.enum(['voucher_exchange', 'successor']),
                    readOnly: z.boolean(),
                    count,
                    lastExpiresAt: time,
                  })
                )
                .max(MAX_TOKEN_GROUPS),
              keys: z.strictObject({ count, withoutExpiry: count, lastExpiresAt: time.nullable() }),
              grants: count,
            })
          )
          .max(MAX_ACCOUNTS),
        accountsInOtherDeployments: count,
      })
    )
    .max(MAX_SUBJECTS),
  templateDigest: z.string(),
  contentDigest: z.string(),
  accessReference: z.strictObject({
    cluster: plainText,
    database: plainText,
    release: plainText,
    auditReference: plainText,
  }),
  planRevisions: z.record(z.string(), z.int()),
}) satisfies z.ZodType<RegistryTranscript>

export const bindingCorroborationSchema = z.strictObject({
  source: z.enum(['managed_deployment_get', 'self_hosted_status']),
  deploymentId: z.string(),
  orgId: z.string().optional(),
  status: z.string(),
  designatedSub: z.string().nullable(),
  observedAt: time,
}) satisfies z.ZodType<BindingCorroboration>

const unverified = (cause: RegistryEvidenceCause): RegistryEvidenceResult => ({
  trust: 'REGISTRY_EVIDENCE_UNVERIFIED',
  cause,
})

/** The field that holds the first problem, or the name of one that is not known. */
const firstFieldOf = (error: z.ZodError) => fieldOf(error.issues[0]!).split('.')[0]!

/**
 * SHA-256 over the output of the query as JSON without spaces, with the keys of
 * every object sorted and lists in their order, and no newline at the end.
 * `jq -jcS` writes the same.
 */
function digestOf(observation: RegistryObservation): string {
  const text = JSON.stringify(observation, (_, value: unknown) =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([one], [other]) => (one < other ? -1 : 1)))
      : value
  )
  return sha256(text)
}

/**
 * Whether something observed at that time still counts at `now`. The same limit
 * holds for an attestation. A comparison with a time that is not a number is
 * false, so it never counts as recent.
 */
export function isRecent(text: string, now: Date): boolean {
  const age = now.getTime() - Date.parse(text)
  return age >= 0 && age <= MAX_AGE_MS
}

type Connected = Exclude<RegistryExpectation, { connection: 'none' }>

const SECOND_SOURCE = {
  managed: 'managed_deployment_get',
  self_hosted: 'self_hosted_status',
} satisfies Record<Connected['connection'], BindingCorroboration['source']>

/** The id of the key shows whether the evidence is about the deployment that signs here. */
function isOwnDeployment(observation: RegistryObservation, expected: Connected): boolean {
  if (!observation.signingKeyIds.includes(expected.keyId)) return false
  return (
    expected.connection === 'managed' ||
    (observation.deploymentId === expected.deploymentId &&
      expected.connectionStatus === 'connected')
  )
}

const sameTexts = (one: string[], other: string[]) =>
  JSON.stringify([...one].sort()) === JSON.stringify([...other].sort())

const revisionsAsTexts = (revisions: Record<string, number>) =>
  Object.entries(revisions).map(entry => JSON.stringify(entry))

/**
 * Whether what an operator read in the Registry may be relied on now. It has to
 * be checked again at every use, because it goes stale by itself.
 *
 * The digests show that the content was not mixed up on the way. They do not
 * show who made it. The second source confirms the deployment only. What is said
 * about the accounts rests on the query and the access reference alone.
 * CORROBORATED says nothing about containment, which stays open.
 */
export function verifyRegistryEvidence(
  input: unknown,
  expected: RegistryExpectation,
  now: Date
): RegistryEvidenceResult {
  if (expected.connection === 'none') return { trust: 'NOT_APPLICABLE' }

  const parsed = registryTranscriptSchema.safeParse(input)
  if (!parsed.success) {
    const field = firstFieldOf(parsed.error)
    const isKnown = Object.hasOwn(CAUSE_OF_FIELD, field)
    return unverified(
      isKnown ? CAUSE_OF_FIELD[field as keyof RegistryTranscript] : 'template_mismatch'
    )
  }
  const { templateDigest, contentDigest, accessReference, planRevisions, ...observation } =
    parsed.data

  if (templateDigest !== expected.templateDigest) return unverified('template_mismatch')
  if (contentDigest !== digestOf(observation)) return unverified('digest_mismatch')
  if (observation.status !== 'approved' || !isOwnDeployment(observation, expected)) {
    return unverified('binding_mismatch')
  }
  if (!isRecent(observation.capturedAt, now)) return unverified('stale')
  if (!sameTexts(revisionsAsTexts(planRevisions), revisionsAsTexts(expected.planRevisions))) {
    return unverified('plan_revision_mismatch')
  }
  const subs = observation.subjects.map(subject => subject.sub)
  if (!sameTexts(subs, expected.affectedSubs)) return unverified('incomplete_subjects')

  const second = bindingCorroborationSchema.safeParse(expected.corroboration)
  if (!second.success) {
    return unverified(
      firstFieldOf(second.error) === 'observedAt' ? 'stale' : 'uncorroborated_binding'
    )
  }
  const { source, deploymentId, orgId, status, designatedSub, observedAt } = second.data
  const namesNobody = source === 'self_hosted_status' && designatedSub === null
  if (
    source !== SECOND_SOURCE[expected.connection] ||
    deploymentId !== observation.deploymentId ||
    (orgId !== undefined && orgId !== observation.orgId) ||
    status !== observation.status ||
    (designatedSub !== observation.designatedSub && !namesNobody)
  ) {
    return unverified('uncorroborated_binding')
  }
  if (!isRecent(observedAt, now)) return unverified('stale')

  return {
    trust: 'CORROBORATED',
    facts: { ...observation, contentDigest, corroboratedBy: source },
  }
}

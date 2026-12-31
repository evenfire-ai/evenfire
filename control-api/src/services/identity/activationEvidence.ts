import { z } from 'zod'
import { DEPLOYMENT_ID } from '../../deploymentId.js'
import { stableStringify } from '../../utils/stableStringify.js'
import { isRecent, plainText } from '../identityMigration/registryEvidence.js'
import { fieldOf, sha256 } from '../identityMigration/shared.js'

const digest = z.string().regex(/^[0-9a-f]{64}$/)
const time = z.iso.datetime()
/** Names of objects in the cluster. */
const objectName = z.string().regex(/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/)

/**
 * What the switch needs and cannot find in the database. Whoever runs the
 * installation puts it together just before.
 *
 * Unknown fields are refused, and every text is an id, a digest, a time, the name of
 * an object or plain text without an address. So no secret gets in by mistake, and
 * the receipt can repeat what is here.
 */
const activationEvidenceSchema = z.strictObject({
  deploymentId: z.string().regex(DEPLOYMENT_ID),
  /** From the manifest that was attested. */
  manifest: z.strictObject({
    digest,
    approved: z.array(
      z.strictObject({
        legacyAdminId: z.guid(),
        userId: z.guid(),
        branch: z.enum(['existing_user', 'absent_user']),
      })
    ),
  }),
  /** The output of readOpenChannelAgentsCli.js in a pod that serves. */
  openChannelAgents: z.strictObject({
    agents: z.array(
      z.strictObject({
        agentName: objectName,
        channelName: objectName,
        contextRef: objectName.nullable(),
      })
    ),
    readAt: time,
  }),
  /**
   * That there is no connection to the Registry, through which the old administrators
   * could keep access. The switch asks for one all the same. `evidenceDigest` is the
   * SHA-256 of the record that shows it.
   */
  registry: z.strictObject({
    status: z.literal('not_applicable'),
    evidenceDigest: digest,
    approvedBy: plainText,
    observedAt: time,
  }),
  /** Whether somebody was about to get the installation handed over. */
  handover: z.strictObject({
    status: z.enum(['settled', 'not_applicable']),
    reference: plainText,
    observedAt: time,
  }),
  /** The digest of the listed addresses, once somebody has looked at each of them. */
  reviewedAddresses: digest.optional(),
})

export type ActivationEvidence = z.infer<typeof activationEvidenceSchema>

/**
 * The evidence, or the first field that is missing or not in its form. Of an unknown one
 * it says only where it is: its name is what somebody has typed.
 */
export function readEvidence(
  input: unknown
): { evidence: ActivationEvidence } | { invalidField: string } {
  const parsed = activationEvidenceSchema.safeParse(input)
  if (parsed.success) return { evidence: parsed.data }
  const issue = parsed.error.issues[0]!
  if (issue.code !== 'unrecognized_keys') return { invalidField: fieldOf(issue) }
  const parent = issue.path.join('.')
  return { invalidField: parent ? `unknown field in ${parent}` : 'unknown field' }
}

/** Tells the evidence of one switch from any other, whatever the order of its keys. */
export const digestOfEvidence = (evidence: ActivationEvidence): string =>
  sha256(`identity-activation-evidence-v1:${stableStringify(evidence)}`)

/** The times in the evidence that are not from the last 15 minutes. */
export function staleFields(evidence: ActivationEvidence, now: Date): string[] {
  const times = {
    'openChannelAgents.readAt': evidence.openChannelAgents.readAt,
    'registry.observedAt': evidence.registry.observedAt,
    'handover.observedAt': evidence.handover.observedAt,
  }
  return Object.entries(times)
    .filter(([, text]) => !isRecent(text, now))
    .map(([field]) => field)
}

import { z } from 'zod'
import { writtenText } from './planStore.js'
import {
  type BindingCorroboration,
  type RegistryExpectation,
  type RegistryTranscript,
  bindingCorroborationSchema,
  plainText,
  registryTranscriptSchema,
} from './registryEvidence.js'

/** The entry of the release floor that refuses every release without this schema. */
const SCHEMA_FLOOR_ENTRY = 'control-api:identity-foundation'

/** Why something cannot be stated for this installation. */
type NotApplicable = { notApplicable: string }
/** A check that somebody made, and where its result is recorded. */
type Check = { result: 'passed' | 'failed'; reference: string }
type Version = { version: string }

/**
 * The pods of one role, and what each of them exports as
 * `gfs_identity_schema_prepared`. The Service answers with one pod only, so
 * every pod is read on its own. Null stands for a pod without this series: its
 * image is older. That is not the 0 of a pod that looked and found the schema
 * missing, and neither of the two counts.
 */
type GfsPods = { podCount: number; pods: { name: string; prepared: 0 | 1 | null }[] }

/**
 * What Control API cannot see and an administrator states. Every field is
 * required. The values are stored as they were given, also those that keep the
 * manifest blocked: see `openFacts`.
 *
 * An installation without the Global File System states a reason in place of its
 * image, its pods and its check, and only for all three together.
 */
export type Attestation = {
  /** The digest of the manifest that the administrator has read. The statement is about that one only. */
  observedDigest: string
  /** The release or commit whose list of identity readers and writers was compared with this installation. */
  censusVersion: string
  /** The images that run, each with a version or a digest. */
  releasePins: {
    controlApi: string
    gfsController: string | NotApplicable
    workflowRecipes: string
  }
  /** `requiredCapabilities` of the ConfigMap `control-api-release-floor`, empty if there is none. */
  floorState: { requiredCapabilities: string }
  gfsIdentitySchema: { writer: GfsPods; reader: GfsPods } | NotApplicable
  /**
   * An older release that still ran against this schema, read its data and signed
   * people in. This belongs to a pair of releases: where nobody has checked it,
   * the reason says so, and never that it has passed.
   */
  oldReaderSmoke: (Check & { release: string }) | NotApplicable
  /** An open file watch and the feed of changes in Control UI, after the migration. */
  watchAndFeed: Check | NotApplicable
  backupReference: string
  /** That the backup in `backupReference` can be restored. */
  restoreCheck: Check
  /** Who repairs the installation if a later step fails. */
  recoveryOwner: string
  /** A sign-in through the OIDC provider that came back to this installation. */
  oidcCallback: Check | NotApplicable
  managedServiceVersion: Version | NotApplicable
  memberRegistrationVersion: Version | NotApplicable
  /**
   * The evidence from the Registry, with whether the administrator has seen the
   * entry in the access log that it names. An installation without a connection has no
   * evidence and states with a reason how that is: it was never connected, or it was
   * connected and then disconnected.
   */
  registry:
    | {
        transcript: RegistryTranscript
        corroboration: BindingCorroboration
        accessLogEntrySeen: boolean
      }
    | { neverConnected: string }
    | { disconnected: string }
}

const notApplicable = z.strictObject({ notApplicable: writtenText })
const check = z.strictObject({ result: z.enum(['passed', 'failed']), reference: plainText })
const version = z.strictObject({ version: plainText })

/** The name of an image. There is no room for a user or a password in it. */
const image = z
  .string()
  .max(512)
  .regex(
    /^[a-z0-9][a-z0-9.-]*(:\d{1,5})?(\/[a-z0-9][a-z0-9._-]*)*(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(@sha256:[0-9a-f]{64})?$/
  )

const gfsPods = z.strictObject({
  podCount: z.int().nonnegative().max(1000),
  pods: z
    .array(
      z.strictObject({
        name: z
          .string()
          .max(253)
          .regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/),
        prepared: z.union([z.literal(0), z.literal(1), z.null()]),
      })
    )
    .max(1000),
})

const isLeftOut = (fact: object | string): fact is NotApplicable =>
  typeof fact === 'object' && 'notApplicable' in fact

/** Unknown fields are refused, so that nothing is stored that nobody checks. */
export const attestationSchema = z
  .strictObject({
    observedDigest: z.string().regex(/^[0-9a-f]{64}$/),
    censusVersion: plainText,
    releasePins: z.strictObject({
      controlApi: image,
      gfsController: z.union([image, notApplicable]),
      workflowRecipes: image,
    }),
    floorState: z.strictObject({
      requiredCapabilities: z
        .string()
        .max(1000)
        .regex(/^[a-z0-9:, -]*$/),
    }),
    gfsIdentitySchema: z.union([
      z.strictObject({ writer: gfsPods, reader: gfsPods }),
      notApplicable,
    ]),
    oldReaderSmoke: z.union([check.extend({ release: plainText }), notApplicable]),
    watchAndFeed: z.union([check, notApplicable]),
    backupReference: plainText,
    restoreCheck: check,
    recoveryOwner: writtenText,
    oidcCallback: z.union([check, notApplicable]),
    managedServiceVersion: z.union([version, notApplicable]),
    memberRegistrationVersion: z.union([version, notApplicable]),
    registry: z.union([
      z.strictObject({
        transcript: registryTranscriptSchema,
        corroboration: bindingCorroborationSchema,
        accessLogEntrySeen: z.boolean(),
      }),
      z.strictObject({ neverConnected: writtenText }),
      z.strictObject({ disconnected: writtenText }),
    ]),
  })
  .superRefine(({ gfsIdentitySchema, releasePins, watchAndFeed }, context) => {
    // Pods without an image, or a check without pods: one of them is not true.
    const parts: [string[], object | string][] = [
      [['releasePins', 'gfsController'], releasePins.gfsController],
      [['watchAndFeed'], watchAndFeed],
    ]
    for (const [path, fact] of parts) {
      if (isLeftOut(fact) !== isLeftOut(gfsIdentitySchema)) {
        context.addIssue({ code: 'custom', path, message: 'does not fit gfsIdentitySchema' })
      }
    }
  }) satisfies z.ZodType<Attestation>

const hasPassed = (fact: Check | NotApplicable) => isLeftOut(fact) || fact.result === 'passed'

/** `latest`, or no tag at all, names another image tomorrow. */
const isPinned = (reference: string) =>
  reference.includes('@sha256:') || /:(?!latest$)[^:/]+$/.test(reference)

function isPrepared({ writer, reader }: { writer: GfsPods; reader: GfsPods }): boolean {
  const pods = [...writer.pods, ...reader.pods]
  return (
    [writer, reader].every(role => role.podCount > 0 && role.pods.length === role.podCount) &&
    new Set(pods.map(pod => pod.name)).size === pods.length &&
    pods.every(pod => pod.prepared === 1)
  )
}

/**
 * The fields of an attestation whose values do not let anybody go on: a check
 * that failed, a pod that is missing or not prepared, no release floor. They are
 * recorded all the same, because they are true, and because a newer attestation
 * is the way to take an older one back.
 *
 * With `hasStoredFiles` nobody can leave out the Global File System, with
 * `hasMemberSignIn` nobody the sign-in through the OIDC provider, and with
 * `hadRegistryEvidence` nobody can say that there was never a connection. That it
 * was disconnected is true then too, as long as there is none.
 */
export function openFacts(
  facts: Attestation,
  {
    connection,
    hasStoredFiles,
    hasMemberSignIn,
    hadRegistryEvidence,
  }: {
    connection: RegistryExpectation['connection']
    hasStoredFiles: boolean
    hasMemberSignIn: boolean
    hadRegistryEvidence: boolean
  }
): (keyof Attestation)[] {
  const { releasePins, gfsIdentitySchema, watchAndFeed, oidcCallback } = facts
  const floor = facts.floorState.requiredCapabilities.split(',').map(entry => entry.trim())
  const holds: Partial<Record<keyof Attestation, boolean>> = {
    releasePins: Object.values(releasePins).every(pin =>
      isLeftOut(pin) ? !hasStoredFiles : isPinned(pin)
    ),
    floorState: floor.includes(SCHEMA_FLOOR_ENTRY),
    gfsIdentitySchema: isLeftOut(gfsIdentitySchema)
      ? !hasStoredFiles
      : isPrepared(gfsIdentitySchema),
    oldReaderSmoke: hasPassed(facts.oldReaderSmoke),
    watchAndFeed: isLeftOut(watchAndFeed) ? !hasStoredFiles : hasPassed(watchAndFeed),
    restoreCheck: hasPassed(facts.restoreCheck),
    oidcCallback: isLeftOut(oidcCallback) ? !hasMemberSignIn : hasPassed(oidcCallback),
    registry:
      'transcript' in facts.registry
        ? connection !== 'none' && facts.registry.accessLogEntrySeen
        : connection === 'none' && ('disconnected' in facts.registry || !hadRegistryEvidence),
  }
  return (Object.keys(holds) as (keyof Attestation)[]).filter(field => !holds[field])
}

/** Characters that do not show, or that change how a terminal or a page shows the others. */
const HIDDEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu

/**
 * The fields that have a reason in place of a fact, by name, each with its reason.
 * `registry` is one of them when it says that there was never a connection, and
 * `registry.disconnected` when there was one. Nobody can check a reason here, so the
 * manifest shows it to whoever approves the later switch. It is the text that an
 * administrator wrote, up to the length that `writtenText` allows.
 */
export function leftOutFacts(attestation: Attestation): Record<string, string> {
  const { releasePins, registry, ...facts } = attestation
  const stated = {
    ...facts,
    'releasePins.gfsController': releasePins.gfsController,
    ...('neverConnected' in registry && { registry: { notApplicable: registry.neverConnected } }),
    ...('disconnected' in registry && {
      'registry.disconnected': { notApplicable: registry.disconnected },
    }),
  }
  return Object.fromEntries(
    Object.entries(stated)
      .flatMap(([field, fact]) => (isLeftOut(fact) ? [[field, fact.notApplicable] as const] : []))
      .map(([field, reason]) => [field, reason.replace(HIDDEN, '\uFFFD')] as const)
      .sort(([a], [b]) => (a < b ? -1 : 1))
  )
}

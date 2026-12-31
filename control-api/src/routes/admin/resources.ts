import { type NextFunction, type Request, type Response, Router } from 'express'
import { config } from '../../config.js'
import {
  type DbClient,
  type DbTransactionClient,
  advisoryLockModelNames,
  assertCarrierTransactionAlive,
  boundCarrierTransactionIdleTimeout,
  pool,
  withTransaction,
} from '../../db.js'
import { asyncHandler } from '../../http/asyncHandler.js'
import { safeErrorLogMessage } from '../../http/errorHandler.js'
import { enforceNamespace } from '../../http/namespaceAudit.js'
import { validateCommunicationChannelSpec } from '../../http/validateCommunicationChannelSpec.js'
import {
  stripLegacyMcpServerSpecFields,
  validateMcpServerSpecPreflight,
} from '../../http/validateMcpServerSpec.js'
import { K8sGateway } from '../../k8s.js'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import { deriveOAuthEncryptionKey } from '../../oauth/encryption.js'
import { uninstallMcpServer } from '../../oauth/mcpServerUninstall.js'
import { deleteSharedGrantsForContextExcept } from '../../oauth/store.js'
import { rootLogger } from '../../observability/logger.js'
import { contextAllowlist } from '../../services/access/mcpInvocable.js'
import { readCommunicationChannelAccessMode } from '../../services/communicationChannelAccess.js'
import {
  type CommunicationChannelAccessResolution,
  type CommunicationChannelGrant,
  resolveCommunicationChannelCreate,
  resolveCommunicationChannelUpdate,
} from '../../services/communicationChannelAccessSave.js'
import {
  CommunicationChannelFieldDroppedError,
  type PreparedCommunicationChannelGrant,
  prepareCommunicationChannelGrant,
  writeCommunicationChannel,
} from '../../services/communicationChannelGrantCarrier.js'
import { disableCommunicationChannelAccounts } from '../../services/externalChannelIdentityService.js'
import { deleteRefusedMessagesOfChannel } from '../../services/externalChannelRefusedMessages.js'
import { buildApprovalChangeSummary } from '../../services/hostApprovalAudit.js'
import { ApprovalRequiresVersionError } from '../../services/hostApprovalRules.js'
import {
  HostSchemaFieldsRejectedError,
  hostSchemaFieldsRejectedBody,
} from '../../services/hostFieldValidation.js'
import { stripHookRefFromHosts } from '../../services/hostGuardrailRefs.js'
import { actingAdmin } from '../../services/identity/adminActor.js'
import {
  adminRoute,
  beforeAdminEffect,
  withEffectCheck,
  writeInWaitingTransaction,
} from '../../services/identity/adminEffect.js'
import { KubernetesWriteUnknownError } from '../../services/identity/adminWriteLimit.js'
import { readLiveMcpServerUid } from '../../services/liveMcpServer.js'
import {
  K8sConflictError,
  K8sNotFoundError,
  type MutableResourceSnapshot,
} from '../../services/resourceService.js'
import { captureSecretForCleanup } from '../../services/secretCleanup.js'
import { secretKeyNames } from '../../services/secretKeyNames.js'
import {
  type SlackEmailPermissionVerdict,
  checkSlackEmailPermissionForOpening,
} from '../../services/slackEmailPermissionForOpening.js'
import {
  checkAttachedSlackApp,
  checkSlackAppPerChannel,
  isSlackChannel,
} from '../../services/slackSharedWorkspaceCheck.js'
import {
  ClerumResourceType,
  type ResourcePreconditions,
  type SecretPreconditions,
} from '../../types.js'
import { mapWithConcurrencyLimit } from '../../utils/mapWithConcurrencyLimit.js'
import {
  CATALOG_ANNOTATION_PREFIX,
  becomesCatalogRemoteOAuthInstance,
  catalogInstanceIdentityChanges,
  isCatalogRemoteOAuthInstance,
} from './catalogRemoteOAuth.js'
import {
  createResourceAsAdmin,
  deleteResourceAsAdmin,
  updateResourceAsAdmin,
} from './checkedResourceWrites.js'
import {
  registerCommunicationChannelCredentialsRoutes,
  sendSlackAppCheckRefusal,
  validateCommunicationChannelCredentials,
} from './communicationChannelCredentials.js'
import {
  sendChannelNameTaken,
  sendChannelNotFound,
  sendCredentialRequired,
} from './communicationChannelRefusals.js'
import { registerCommunicationChannelRefusedMessagesRoute } from './communicationChannelRefusedMessages.js'
import {
  ccCredentialsSecretName,
  communicationChannelCredentialsSecretRefError,
  extractK8sStatusCode,
  preserveCommunicationChannelCredentialsSecretRef,
} from './communicationChannelSpecHelpers.js'
import { enumerateHostModelReferences } from './hostModelReferences.js'
import { validateHostSecretRef } from './hostSecrets.js'
import {
  HOST_APPROVAL_CHANNEL_LOOKUP_TIMEOUT_MS,
  type HostWriteWarning,
  createHostValidationDeps,
  hasActiveFixedModeChannel,
  hostApprovalCappingNeedsLookup,
  hostApprovalCappingWarnings,
  validateHostSpec,
} from './hostSpecValidation.js'
import {
  type HostSpecIncoherenceToleratedEvent,
  emitHostSpecIncoherenceTolerated,
} from './hostWriteGateAudit.js'
import { collectResourceSpecFieldIssues, validateResourceName } from './resourceFieldValidation.js'

export const adminResourcesLogger = rootLogger.child({ module: 'admin-resources' })
const log = adminResourcesLogger

/** Fields of a channel that an older CRD drops from a write without an error. */
const CHANNEL_FIELDS_A_CRD_MAY_DROP: Readonly<Record<string, readonly string[]>> = {
  access: ['mode'],
  telegramSettings: ['botHandle', 'replyOnlyWhenMentioned'],
  slackSettings: [
    'workspaceId',
    'botHandle',
    'replyOnlyWhenMentioned',
    'replyInThreads',
    'readableExternalBots',
  ],
  teamsSettings: ['appName', 'appId', 'tenantId', 'replyOnlyWhenMentioned'],
}

type CommunicationChannelSpecSnapshot = {
  spec: Record<string, unknown>
  uid?: string
  resourceVersion?: string
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

const SPEC_REQUIRED_ISSUES = [{ field: 'spec', message: 'spec is required' }]

/**
 * A Host or CommunicationChannel write must carry a `spec` object (`spec: {}`
 * is one). Every Host guard below is gated on `body.spec`, so a body without a
 * spec object would otherwise skip all of them (field validation, model
 * allowlist, secretRef, approval rules). The CommunicationChannel spec guards
 * are gated on it too, and a channel PUT with no `spec` would replace the
 * stored spec, `credentialsSecretRef` included, by nothing: the channel's
 * credentials Secret would stay behind with no channel that references it,
 * outside the one-Slack-app check. Contexts and McpServers are not covered.
 */
function bodyLacksRequiredSpec(plural: string, body: { spec?: unknown } | undefined): boolean {
  return (
    (plural === 'hosts' || plural === 'communicationchannels') && recordValue(body?.spec) === null
  )
}

function resourcePreconditionsFromResource(resource: unknown): ResourcePreconditions | undefined {
  const metadata = recordValue((resource as { metadata?: unknown } | null)?.metadata)
  const uid = metadata?.uid
  const resourceVersion = metadata?.resourceVersion
  if (typeof uid !== 'string' || !uid || typeof resourceVersion !== 'string' || !resourceVersion) {
    return undefined
  }
  return { uid, resourceVersion }
}

function credentialPreconditionsFromObject(object: unknown): SecretPreconditions | undefined {
  const metadata = recordValue((object as { metadata?: unknown } | null)?.metadata)
  const flat = recordValue(object)
  const uid = typeof flat?.uid === 'string' ? flat.uid : metadata?.uid
  const resourceVersion =
    typeof flat?.resourceVersion === 'string' ? flat.resourceVersion : metadata?.resourceVersion
  if (typeof uid !== 'string' || !uid || typeof resourceVersion !== 'string' || !resourceVersion) {
    return undefined
  }
  return { uid, resourceVersion }
}

function droppedCommunicationChannelField(
  requestedSpec: Record<string, unknown>,
  persisted: unknown
): string | null {
  const persistedSpec = recordValue((persisted as { spec?: unknown } | null)?.spec) || {}

  for (const [settingsKey, fields] of Object.entries(CHANNEL_FIELDS_A_CRD_MAY_DROP)) {
    const requestedSettings = recordValue(requestedSpec[settingsKey])
    if (!requestedSettings) continue
    const persistedSettings = recordValue(persistedSpec[settingsKey])

    for (const field of fields) {
      if (requestedSettings[field] === undefined) continue
      // A missing mode means `members`, so a dropped `members` loses nothing.
      if (
        settingsKey === 'access' &&
        field === 'mode' &&
        readCommunicationChannelAccessMode(requestedSpec) ===
          readCommunicationChannelAccessMode(persistedSpec)
      ) {
        continue
      }
      if (persistedSettings?.[field] === undefined) return `spec.${settingsKey}.${field}`
    }
  }

  return null
}

function sendPrunedProviderSettingError(res: Response, field: string): void {
  log.warn({ field }, 'CommunicationChannel field was pruned')
  res.status(409).json({
    code: 'communication_channel_crd_outdated',
    error:
      `CommunicationChannel ${field} was not persisted by Kubernetes. ` +
      'Apply the latest clerum-crds before creating or updating this provider.',
  })
}

async function rollbackCommunicationChannelCreate(
  gateway: K8sGateway,
  name: string,
  namespace: string,
  resourcePreconditions?: ResourcePreconditions
): Promise<void> {
  if (resourcePreconditions) {
    try {
      await gateway.deleteResource('communicationchannels', name, namespace, resourcePreconditions)
    } catch (err) {
      log.warn({ name, err }, 'CommunicationChannel create rollback failed')
    }
  } else {
    log.warn({ name }, 'CommunicationChannel create rollback skipped: identity unavailable')
  }
}

async function loadCommunicationChannelSpecSnapshot(
  gateway: K8sGateway,
  name: string,
  namespace: string
): Promise<CommunicationChannelSpecSnapshot | null> {
  try {
    const existing = await gateway.getResource('communicationchannels', name, namespace)
    const spec = recordValue((existing as { spec?: unknown } | null)?.spec)
    const identity = resourcePreconditionsFromResource(existing)
    return {
      spec: spec ? { ...spec } : {},
      ...(identity ?? {}),
    }
  } catch (err) {
    if (extractK8sStatusCode(err) === 404) return null
    throw err
  }
}

async function restoreCommunicationChannel(
  gateway: K8sGateway,
  name: string,
  namespace: string,
  snapshot: CommunicationChannelSpecSnapshot | null,
  resourcePreconditions?: ResourcePreconditions
): Promise<void> {
  if (!snapshot) return
  if (!resourcePreconditions?.uid || !resourcePreconditions.resourceVersion) {
    log.warn({ name }, 'CommunicationChannel rollback skipped: identity unavailable')
    return
  }
  try {
    const restored = await gateway.updateResource(
      'communicationchannels',
      name,
      {
        metadata: resourcePreconditions,
        spec: snapshot.spec,
      },
      namespace
    )
    const missingField = droppedCommunicationChannelField(snapshot.spec, restored)
    if (missingField) {
      log.warn({ name, field: missingField }, 'CommunicationChannel rollback did not restore field')
    }
  } catch (err) {
    log.warn({ name, err }, 'CommunicationChannel rollback failed')
  }
}

/**
 * Answers a save whose access change was refused, before anything is written.
 * Returns the resolution of a save that goes on, or null.
 */
function acceptedAccess(
  res: Response,
  resolution: CommunicationChannelAccessResolution
): { spec: Record<string, unknown>; grant: CommunicationChannelGrant | null } | null {
  switch (resolution.kind) {
    case 'resolved':
      return resolution
    case 'invalid':
      res.status(422).json({ errors: resolution.errors })
      return null
    case 'base_changed':
      res.status(409).json({ error: 'conflict', reason: 'access_base_changed' })
      return null
    case 'access_change_required':
      res.status(409).json({
        error: 'conflict',
        reason: 'access_change_required',
        message:
          'This save would give the agent to every active member. Reload the page and save again.',
      })
      return null
  }
}

/**
 * Checks the agent and the people of the grants that go with a save, and answers
 * the save when one of them is refused. Nothing is written yet at this point.
 */
async function prepareGrantOrRefuse(
  gateway: K8sGateway,
  req: UiAuthedRequest,
  res: Response,
  grant: CommunicationChannelGrant | null
): Promise<{ grant: PreparedCommunicationChannelGrant | null } | null> {
  if (!grant) return { grant: null }
  if (!req.adminAuth?.sub) {
    res.status(401).json({ error: 'Unauthorized' })
    return null
  }
  const prepared = await prepareCommunicationChannelGrant({
    gateway,
    grant,
    operatorSub: actingAdmin(req.adminAuth),
  })
  if (prepared.kind === 'ready') return { grant: prepared.grant }
  if (prepared.kind === 'host_missing') {
    res.status(422).json({ errors: prepared.errors })
  } else {
    const { userIds, teamIds } = prepared
    res.status(422).json({ error: 'access_subject_not_found', userIds, teamIds })
  }
  return null
}

/** The stored channel, with what the save did besides writing it. */
function communicationChannelSaveBody(
  saved: { channel: unknown; usersGranted: number },
  grant: CommunicationChannelGrant | null,
  accessChange: unknown
): unknown {
  const grantedEveryone = grant?.subjects.kind === 'every_active_user'
  if (accessChange === undefined && !grantedEveryone) return saved.channel
  return {
    ...(saved.channel as Record<string, unknown>),
    ...(accessChange === undefined ? {} : { accessChangeApplied: true }),
    ...(grantedEveryone
      ? { grantedEveryone: { agent: grant.agentName, users: saved.usersGranted } }
      : {}),
  }
}

/**
 * Deploy-order guard for the additive context `spec.displayName` field (PR #304).
 *
 * `spec.displayName` is a new, optional, additive field on the context CRD. If a
 * create/update carries a non-empty `spec.displayName` but the CRD applied to
 * the cluster does NOT yet declare the field (deploy-order skew: control-ui
 * writes the field before the CRD update lands), the apiserver PRUNES the
 * unknown field SILENTLY and returns success — the display name is lost with no
 * error surfaced to the operator.
 *
 * This is a pure read-after-write check: it compares the value the caller sent
 * against the object the apiserver actually persisted. A create/replace returns
 * the persisted object AFTER pruning, so this reuses that response with NO extra
 * apiserver read (preserving the N1 single-read-per-PUT optimization).
 *
 * STRICTLY SCOPED to `contexts` + `spec.displayName` — the only additive field
 * at pruning risk in this PR. Do NOT generalize to other fields or resources:
 * that would be a decision module (which fields, precedence) requiring its own
 * mini-spec, not a one-field hardening net.
 */
function contextDisplayNameNotPersisted(
  requestedSpec: Record<string, unknown>,
  persisted: unknown
): boolean {
  const requested = requestedSpec.displayName
  // Only fire when the caller actually asked for a non-empty display name.
  if (typeof requested !== 'string' || requested.trim() === '') return false
  const persistedSpec = recordValue((persisted as { spec?: unknown } | null)?.spec) || {}
  // Missing (pruned) OR differs from what was sent — either way it did not
  // round-trip. displayName is stored verbatim (free text, no server-side
  // normalization), so a mismatch here means loss, not transformation.
  return persistedSpec.displayName !== requested
}

function sendPrunedDisplayNameError(res: Response): void {
  log.warn('Context spec.displayName was pruned by the apiserver (CRD outdated)')
  res.status(409).json({
    code: 'context_crd_outdated',
    error:
      'Context spec.displayName was not persisted by Kubernetes; the context CRD does not ' +
      'support spec.displayName. Apply the latest clerum-crds (which add spec.displayName) ' +
      'before setting a display name.',
  })
}

/**
 * Best-effort rollback of a context whose create silently dropped
 * `spec.displayName`. Unlike the update path, a POST is NOT idempotent: leaving
 * the pruned context in place would make the operator's retry (after applying
 * the CRD) collide with a 409 AlreadyExists. Deleting it restores a clean retry
 * path. Mirrors rollbackCommunicationChannelCreate.
 */
async function rollbackPrunedContextCreate(
  gateway: K8sGateway,
  name: string,
  namespace: string,
  resourcePreconditions?: ResourcePreconditions
): Promise<void> {
  if (!resourcePreconditions) {
    log.warn({ name }, 'Context pruned-displayName rollback skipped: identity unavailable')
    return
  }
  try {
    await gateway.deleteResource('contexts', name, namespace, resourcePreconditions)
  } catch (err) {
    log.warn({ name, err }, 'Context pruned-displayName rollback failed')
  }
}

/**
 * Return true if the CC spec has at least one non-empty provider array
 * (telegram, slack, teams, or email). These are the providers that require a
 * credentials Secret to function; a CC without any provider is valid
 * (e.g. a bare hostRef-only CC for future configuration).
 */
function ccSpecHasProvider(spec: Record<string, unknown>): boolean {
  const telegramSettings = recordValue(spec.telegramSettings)
  const slackSettings = recordValue(spec.slackSettings)
  const teamsSettings = recordValue(spec.teamsSettings)
  return (
    (Array.isArray(spec.telegram) && spec.telegram.length > 0) ||
    (Array.isArray(spec.slack) && spec.slack.length > 0) ||
    (Array.isArray(spec.teams) && spec.teams.length > 0) ||
    (Array.isArray(spec.email) && spec.email.length > 0) ||
    !!telegramSettings?.botHandle ||
    !!slackSettings?.workspaceId ||
    !!slackSettings?.botHandle ||
    !!teamsSettings?.appName ||
    !!teamsSettings?.appId ||
    !!teamsSettings?.tenantId
  )
}

function ccSpecHasTelegramProvider(spec: Record<string, unknown>): boolean {
  const telegramSettings = recordValue(spec.telegramSettings)
  return (Array.isArray(spec.telegram) && spec.telegram.length > 0) || !!telegramSettings?.botHandle
}

function ccSpecHasSlackProvider(spec: Record<string, unknown>): boolean {
  const slackSettings = recordValue(spec.slackSettings)
  return (
    (Array.isArray(spec.slack) && spec.slack.length > 0) ||
    !!slackSettings?.workspaceId ||
    !!slackSettings?.botHandle
  )
}

/**
 * Whether a save opens a Slack channel to everyone: the channel it leaves runs
 * Slack and is open, and the stored one (null on a create) did not run Slack,
 * was not open, or belonged to another agent. Reply flags alone do not run
 * Slack: channel-reader starts no Slack adapter for them.
 */
function opensSlackChannelToEveryone(
  spec: Record<string, unknown>,
  storedSpec: Record<string, unknown> | null
): boolean {
  const isOpenSlack = (of: Record<string, unknown>): boolean =>
    ccSpecHasSlackProvider(of) && readCommunicationChannelAccessMode(of) === 'workspace'
  if (!isOpenSlack(spec)) return false
  return storedSpec === null || !isOpenSlack(storedSpec) || storedSpec.hostRef !== spec.hostRef
}

/**
 * Answers a save that the email permission check refuses, before anything is
 * written. Returns false when the check lets the save go on.
 */
function sendSlackEmailPermissionRefusal(
  res: Response,
  verdict: SlackEmailPermissionVerdict
): boolean {
  switch (verdict.kind) {
    case 'granted':
      return false
    case 'missing':
      res.status(409).json({
        code: 'slack_email_permission_required',
        error:
          'The channel was not saved: its Slack app does not have the users:read.email permission, ' +
          'so it cannot be set to "Everyone in Evenfire". Add the permission, reinstall the app and ' +
          'save the bot token again. In a workspace your company does not administer, choose "Only ' +
          'selected members and teams".',
      })
      return true
    case 'noToken':
      sendCredentialRequired(
        res,
        'slack-bot-token',
        'credentials["slack-bot-token"] is required for this CommunicationChannel provider'
      )
      return true
    case 'tokenRejected':
      res.status(400).json({
        code: 'slack_bot_token_rejected',
        error: `Slack rejected this channel's bot token: ${verdict.providerError}.`,
        providerError: verdict.providerError,
      })
      return true
    case 'unavailable':
      res.status(503).json({
        code: 'slack_email_permission_check_unavailable',
        error:
          'control-api could not check that the Slack app of this channel has the users:read.email ' +
          'permission: Slack gave no usable answer, or control-api could not read the credentials ' +
          'Secret of this channel. This request saved nothing. Try again.',
      })
      return true
  }
}

function ccSpecHasTeamsProvider(spec: Record<string, unknown>): boolean {
  const teamsSettings = recordValue(spec.teamsSettings)
  return (
    (Array.isArray(spec.teams) && spec.teams.length > 0) ||
    !!teamsSettings?.appName ||
    !!teamsSettings?.appId ||
    !!teamsSettings?.tenantId
  )
}

function missingCreateCredentialKey(
  spec: Record<string, unknown>,
  credentials: Record<string, string>
): string | null {
  if (ccSpecHasTelegramProvider(spec) && !credentials['telegram-bot-token']) {
    return 'telegram-bot-token'
  }
  if (ccSpecHasSlackProvider(spec)) {
    for (const key of ['slack-signing-secret', 'slack-bot-token']) {
      if (!credentials[key]) return key
    }
  }
  if (ccSpecHasTeamsProvider(spec) && !credentials['teams-app-password']) {
    return 'teams-app-password'
  }
  return null
}

const PROVIDER_REQUIRED_KEYS: Record<string, string[]> = {
  telegram: ['telegram-bot-token'],
  slack: ['slack-bot-token', 'slack-signing-secret'],
  teams: ['teams-app-password'],
  email: ['email-username', 'email-password'],
}

function providersEnabled(spec: Record<string, unknown> | null): Set<string> {
  const enabled = new Set<string>()
  if (!spec) return enabled
  if (ccSpecHasTelegramProvider(spec)) enabled.add('telegram')
  if (ccSpecHasSlackProvider(spec)) enabled.add('slack')
  if (ccSpecHasTeamsProvider(spec)) enabled.add('teams')
  if (Array.isArray(spec.email) && spec.email.length > 0) enabled.add('email')
  return enabled
}

/** `missingKey` is set only when the cause is a credential that is not there. */
type ProviderTransitionIssue = { error: string; missingKey?: string }

function sendProviderTransitionIssue(res: Response, issue: ProviderTransitionIssue): void {
  if (issue.missingKey) sendCredentialRequired(res, issue.missingKey, issue.error)
  else res.status(400).json({ error: issue.error })
}

/**
 * Validate providers that go absent -> present. Returns what is wrong, or null.
 *
 * Deliberately scoped to the transition: a channel already missing keys in a
 * cluster stays editable, and enabling a NEW provider without its credentials is
 * refused. Presence of `credentialsSecretRef` proves nothing, which is why the
 * pre-existing POST guard missed this entirely — the channel that motivated this
 * (#312) already had a ref, holding only its Telegram token, and still accepted a
 * Slack App Name.
 *
 * Fails CLOSED: an unreadable Secret rejects the write. Refusing a write on a
 * read failure is safe; assuming the keys are there is how a channel ends up
 * advertising a provider it cannot serve.
 */
async function providerTransitionIssue(
  gateway: K8sGateway,
  nextSpec: Record<string, unknown>,
  previousSpec: Record<string, unknown> | null,
  credentials: Record<string, string> | undefined,
  namespace: string
): Promise<ProviderTransitionIssue | null> {
  const previouslyEnabled = providersEnabled(previousSpec)
  const added = [...providersEnabled(nextSpec)].filter(p => !previouslyEnabled.has(p))
  if (added.length === 0) return null

  const secretName = (nextSpec.credentialsSecretRef as { name?: string } | undefined)?.name?.trim()
  let existingKeys: string[] = []
  if (secretName) {
    try {
      existingKeys = await secretKeyNames(gateway, secretName, namespace)
    } catch {
      return {
        error: `Cannot read the credentials Secret "${secretName}" to validate the new provider. Fix access to that Secret, or supply the credentials with this request.`,
      }
    }
  }

  for (const provider of added) {
    for (const key of PROVIDER_REQUIRED_KEYS[provider] || []) {
      // Trimmed, because this reads the RAW envelope while the Secret is written
      // from the CLEANED values: `validateCommunicationChannelCredentials` drops
      // whitespace-only entries, so a truthy "   " here would satisfy the guard
      // and then never reach the Secret. A present-but-non-string value (e.g. a
      // number) is NOT "missing" though: it's `validateCommunicationChannelCredentials`
      // below that owns rejecting the wrong type with its own 400, so this only
      // calls `.trim()` once `typeof` has confirmed there's a string to trim.
      const rawValue = credentials?.[key]
      const isMissing = rawValue === undefined || (typeof rawValue === 'string' && !rawValue.trim())
      if (isMissing && !existingKeys.includes(key)) {
        return {
          error: `credentials["${key}"] is required to enable the ${provider} provider on this CommunicationChannel`,
          missingKey: key,
        }
      }
    }
  }
  return null
}

// workflowrecipes is handled by recipes.ts (canonical sandbox-recipes route).
// workflowrecipepolicies is read inline by the recipes policy-invariant
// helper and does not need generic admin CRUD routing.
// sharedfilesystems is handled by sharedFilesystems.ts (admin-only writes
// + token mint + reverse proxy to the per-SFS wfc).
type AdminResourceType = Exclude<
  ClerumResourceType,
  'workflowrecipes' | 'workflowrecipepolicies' | 'sharedfilesystems'
>

const RESOURCE_MAP: Record<string, AdminResourceType> = {
  hosts: 'hosts',
  contexts: 'contexts',
  communicationchannels: 'communicationchannels',
  'communication-channels': 'communicationchannels',
  mcpservers: 'mcpservers',
  'mcp-servers': 'mcpservers',
  llmhooks: 'llmhooks',
  'llm-hooks': 'llmhooks',
}

function resourceNamespace(plural: AdminResourceType): string {
  switch (plural) {
    case 'hosts':
      return config.hostsNamespace
    case 'contexts':
      return config.contextsNamespace
    case 'communicationchannels':
      return config.communicationChannelsNamespace
    case 'mcpservers':
      return config.mcpServersNamespace
    case 'llmhooks':
      return config.llmHooksNamespace
  }
}

function communicationChannelMatchesConfirmedUser(item: unknown, userId: string): boolean {
  const spec = (item as { spec?: Record<string, unknown> } | null)?.spec
  if (!spec) return false
  const groups = [
    ...(Array.isArray(spec.telegram) ? spec.telegram : []),
    ...(Array.isArray(spec.slack) ? spec.slack : []),
    ...(Array.isArray(spec.teams) ? spec.teams : []),
    ...(Array.isArray(spec.email) ? spec.email : []),
  ]
  return groups.some(group => {
    if (!group || typeof group !== 'object') return false
    return String((group as { confirmedByUserId?: unknown }).confirmedByUserId || '') === userId
  })
}

const RESOURCE_PATTERN =
  '/admin/:resource(hosts|contexts|communication-channels|communicationchannels|mcp-servers|mcpservers)'

// LlmHook guardrail CRs get READ + DELETE only through the generic router.
// Creation/update goes through the org-scoped registry `install-hook` saga
// (registry.ts) so the install-time trust_level + image-allowlist preflight
// cannot be bypassed by a raw POST/PUT — the same reason recipes are not in the
// generic CRUD pattern. This lane powers the control-ui cluster-wide list, the
// per-hook status detail, and uninstall.
const LLMHOOK_PATTERN = '/admin/:resource(llmhooks|llm-hooks)'

/** Resolve the plural type and canonical namespace for a resource route param. */
function resolveResource(param: string): { plural: AdminResourceType; ns: string } | null {
  const plural = RESOURCE_MAP[param]
  if (!plural) return null
  return { plural, ns: resourceNamespace(plural) }
}

// R1-H3 fase 1: a Host write (create/update) validates its model references and
// writes the CR INSIDE a carrier transaction that holds the per-model-name
// advisory lock across the K8s write, so a concurrent llm-model disable/delete
// cannot strand a reference (INV-1). `validateHostSpec` returning an issue must
// abort the whole thing WITHOUT persisting: it throws this so `withTransaction`
// rolls back (releasing the lock) and the caller answers 422 with the issue.
class HostSpecInvalidError extends Error {
  constructor(readonly issue: { errors: Array<{ field: string; message: string }> }) {
    super('host_spec_invalid')
    this.name = 'HostSpecInvalidError'
  }
}

// Every distinct model NAME a Host spec references (primary + allowedModels +
// fallbacks). Reuses the single Host-reference enumeration (regla D4); the raw
// model name is what the advisory lock keys on (adenda A1). Dedup + total order
// are handled by `advisoryLockModelNames`.
function hostModelLockNames(spec: unknown): string[] {
  return enumerateHostModelReferences(spec).map(ref => ref.model)
}

// Bind the Host-spec validation gates to the carrier TRANSACTION client so the
// allowlist reads happen under the advisory lock, on the same connection. BOTH
// `isModelAllowed` (the fail-closed gate) AND `getModelAllowlistState` (the
// stale-warning lookup) are bound — leaving the latter defaulted would let
// `maybeWarnStale` escape to the global pool under the lock (adenda A3).
function hostValidationDeps(db: DbClient) {
  return createHostValidationDeps(db)
}

/**
 * Right before each attempt of a Host write. The check of the administrator uses
 * the client of the open transaction and is the last question: the transaction has
 * just proved that it still holds the lock.
 */
function beforeHostWrite(req: Request, db: DbTransactionClient): () => Promise<void> {
  return async () => {
    await assertCarrierTransactionAlive(db)
    await beforeAdminEffect(req, db)
  }
}

// Bounds the per-write fan-out of McpServer reads; a Context write rarely adds
// more than a handful of servers at once.
const ADDED_MCP_SERVER_READ_CONCURRENCY = 4
// Each added name costs one apiserver read, so the count per write is capped well
// above any real allowlist edit.
const MAX_ADDED_MCP_SERVERS_PER_WRITE = 256

/**
 * The servers a Context write adds to `spec.mcpServers`, sorted: in the incoming
 * spec and not in the current one. With no current spec (create, or a PUT whose
 * Context could not be read) every name counts as added.
 */
function addedContextMcpServers(
  nextSpec: Record<string, unknown> | undefined,
  currentSpec: Record<string, unknown> | null
): string[] {
  const current = contextAllowlist({ spec: currentSpec ?? undefined })
  return [...contextAllowlist({ spec: nextSpec })].filter(name => !current.has(name)).sort()
}

/**
 * The names among `added` with no live McpServer. Only added names are checked: a
 * name an earlier writer left behind must not lock the Context's other fields.
 * Without this check, an enable built from a list read before an uninstall lands
 * on a Context the uninstall never touched (it only rewrites Contexts that held
 * the name), and the next install under that name comes back already enabled. A
 * read error other than 404 propagates, so the write fails instead of passing an
 * unverified name.
 */
async function mcpServersWithoutLiveCr(
  gateway: K8sGateway,
  added: readonly string[]
): Promise<string[]> {
  // The shared helper rejects on the first error but lets its other workers keep
  // draining the list; once the write is going to fail, the remaining reads are
  // wasted apiserver calls.
  let failed = false
  const uids = await mapWithConcurrencyLimit(
    added,
    ADDED_MCP_SERVER_READ_CONCURRENCY,
    async name => {
      if (failed) return undefined
      try {
        return await readLiveMcpServerUid(gateway, name, config.mcpServersNamespace)
      } catch (err) {
        failed = true
        throw err
      }
    }
  )
  return added.filter((_, index) => uids[index] === undefined)
}

/**
 * Answers the request and returns true when the Context write may not proceed:
 * too many added names to verify, or an added name with no live McpServer.
 */
async function refuseUnverifiedAddedMcpServers(
  gateway: K8sGateway,
  res: Response,
  added: readonly string[]
): Promise<boolean> {
  if (added.length > MAX_ADDED_MCP_SERVERS_PER_WRITE) {
    res.status(422).json({
      error: 'too_many_mcp_servers',
      limit: MAX_ADDED_MCP_SERVERS_PER_WRITE,
      message: `a single write may add at most ${MAX_ADDED_MCP_SERVERS_PER_WRITE} connectors to a context`,
    })
    return true
  }
  const unknown = await mcpServersWithoutLiveCr(gateway, added)
  if (unknown.length === 0) return false
  res.status(422).json({
    error: 'unknown_mcp_server',
    mcpServers: unknown,
    message: 'one or more connectors no longer exist; reload and try again',
  })
  return true
}

/**
 * Whether a generic McpServer create claims a catalog remote-OAuth identity. Only
 * the catalog install saga creates those, and it does not go through this route.
 */
function claimsCatalogRemoteOAuthIdentity(body: {
  metadata?: object
  spec?: Record<string, unknown>
}): boolean {
  const oauth = recordValue(body.spec?.oauth)
  if (oauth?.source !== 'remote') return false
  const annotations = recordValue(
    (body.metadata as { annotations?: unknown } | undefined)?.annotations
  )
  return Object.keys(annotations ?? {}).some(key => key.startsWith(CATALOG_ANNOTATION_PREFIX))
}

type ContextGrantPurgeSource = 'context_create' | 'context_update' | 'context_delete'

/**
 * After a Context write the apiserver accepted, remove the shared OAuth grants
 * of that Context whose server is not in `keep`. The broker already refuses
 * such a grant; removing it is what stops it serving again, without a new
 * consent, once the server is re-enabled or the Context is recreated under the
 * same name.
 *
 * Never throws: the write already happened, so a failed purge must not change
 * the response. The periodic shared-grant sweep removes what is left only while
 * no live Context enables the server under that name: once one does (the
 * server re-enabled, or the Context recreated with it), the row is served
 * again and the sweep keeps it.
 *
 * The rows are keyed by the McpServers' namespace, not the Contexts' one.
 */
async function purgeContextSharedGrants(
  db: DbClient,
  reqLog: Pick<typeof log, 'info' | 'warn'>,
  context: string,
  keep: readonly string[],
  source: ContextGrantPurgeSource
): Promise<void> {
  try {
    const purged = await deleteSharedGrantsForContextExcept(db, {
      namespace: config.mcpServersNamespace,
      contextName: context,
      keep,
    })
    for (const row of purged) {
      reqLog.info(
        {
          event: 'oauth_shared_grant_purged',
          mcpServerName: row.mcpServerName,
          contextName: row.contextName,
          bootstrappedBy: row.bootstrappedBy,
          source,
        },
        'purged a shared OAuth grant the Context no longer enables'
      )
    }
  } catch (err) {
    reqLog.warn({ err, context }, 'shared_grant_purge_failed')
  }
}

export function createAdminResourcesRouter(
  gateway: K8sGateway,
  deps: {
    /** DB for the OAuth grant purge and the McpServer uninstall; defaults to the shared pool. */
    oauthDb?: DbClient
  } = {}
): Router {
  const router = Router()
  // Uses the module-level `log` (= exported `adminResourcesLogger`). A local
  // child here would shadow it with a different instance, so handler logs would
  // bypass any spy/redaction attached to the exported logger.
  // Reliable local revocation of a remote server's DCR client on uninstall; the
  // AS-side RFC 7592 delete is courtesy (real pinned transport in production).
  const oauthEncryptionKey = deriveOAuthEncryptionKey(config.oauthEncryptionKey)
  const oauthDb: DbClient = deps.oauthDb ?? { query: (text, values) => pool.query(text, values) }

  // The channel list decides capping warnings and must finish before the model
  // lock. A list inside the lock can outlive idle_in_transaction_session_timeout:
  // Postgres drops the lock, a concurrent disable can commit, and the Host write
  // would still go out. A failed or timed-out list is the same unchecked warning
  // as before. SELECT 1 runs immediately before the apiserver call. A create or
  // replace that is already in flight can still finish after that session ends.
  function approvalCappingWarningsForHost(
    hostSpec: Record<string, unknown>,
    stored: Record<string, unknown> | undefined,
    hostName: string
  ) {
    return hostApprovalCappingWarnings({
      incoming: hostSpec,
      stored,
      hostName,
      hasActiveFixedModeChannel: name =>
        hasActiveFixedModeChannel(
          gateway,
          config.communicationChannelsNamespace,
          name,
          AbortSignal.timeout(HOST_APPROVAL_CHANNEL_LOOKUP_TIMEOUT_MS)
        ),
    })
  }

  // The channel list stays before the model lock. `unchecked` means that list
  // failed. `not-needed` means the pre-lock spec had no capping change, so no
  // list was started. Boolean `false` means the list ran and found no active
  // channel. The update compares again under the lock and must not start
  // another list there.
  type HostChannelLookup = 'not-needed' | 'unchecked' | boolean

  async function readHostChannelLookup(
    hostSpec: Record<string, unknown>,
    stored: Record<string, unknown> | undefined,
    hostName: string
  ): Promise<HostChannelLookup> {
    if (!hostApprovalCappingNeedsLookup(hostSpec, stored)) return 'not-needed'
    try {
      return await hasActiveFixedModeChannel(
        gateway,
        config.communicationChannelsNamespace,
        hostName,
        AbortSignal.timeout(HOST_APPROVAL_CHANNEL_LOOKUP_TIMEOUT_MS)
      )
    } catch (err) {
      // The warning helper later sees only the stand-in error thrown under the
      // lock. Keep the list's own failure here so a timeout and an apiserver
      // error stay distinguishable.
      log.warn(
        {
          err: safeErrorLogMessage(err),
          host: hostName,
          event: 'host_approval_channel_lookup_failed',
        },
        'CommunicationChannel list failed before the model lock'
      )
      return 'unchecked'
    }
  }

  function cappingWarningsForStoredSpec(
    hostSpec: Record<string, unknown>,
    stored: Record<string, unknown> | undefined,
    hostName: string,
    lookup: HostChannelLookup
  ) {
    return hostApprovalCappingWarnings({
      incoming: hostSpec,
      stored,
      hostName,
      hasActiveFixedModeChannel: async () => {
        if (lookup === 'unchecked' || lookup === 'not-needed') {
          // A list under the lock is what RP-01 removed. `not-needed` means the
          // pre-lock spec had no capping change, so no list was started; a
          // fresh spec that now has one is reported as unchecked.
          throw new Error(
            lookup === 'unchecked'
              ? 'channel lookup failed before the model lock'
              : 'channel lookup was not run before the model lock'
          )
        }
        return lookup
      },
    })
  }

  /**
   * Saves a channel. The stored channel is read once: it decides what the save
   * does to the access, it is what the write must still find, and it is what a
   * failed save puts back.
   */
  async function updateCommunicationChannel(
    req: UiAuthedRequest,
    res: Response,
    name: string,
    ns: string,
    body: {
      metadata?: {
        labels?: Record<string, string>
        annotations?: Record<string, string>
        resourceVersion?: string
      }
      spec: Record<string, unknown>
      accessChange?: unknown
    }
  ): Promise<void> {
    const { accessChange, ...channelBody } = body
    // Before any read: a falsy ref would otherwise pass for an absent one below.
    const requestedRefError = communicationChannelCredentialsSecretRefError(name, body.spec)
    if (requestedRefError) {
      res.status(400).json({ error: requestedRefError })
      return
    }

    // A channel that does not exist is answered here. The loader gives null only
    // for a 404 that is not a `K8sNotFoundError`; then there is no access to
    // resolve, and the write below answers.
    let snapshot: CommunicationChannelSpecSnapshot | null
    try {
      snapshot = await loadCommunicationChannelSpecSnapshot(gateway, name, ns)
    } catch (err) {
      if (sendChannelNotFound(req, res, err)) return
      throw err
    }
    const access = snapshot
      ? acceptedAccess(
          res,
          resolveCommunicationChannelUpdate({
            stored: snapshot.spec,
            requested: body.spec,
            accessChange,
          })
        )
      : { spec: body.spec, grant: null }
    if (!access) return

    // On the resolved spec: the stored mode can make a body invalid, and a
    // `spec.access` that is not used must not refuse the save.
    const errors = validateCommunicationChannelSpec(access.spec)
    if (errors.length > 0) {
      res.status(422).json({ errors })
      return
    }

    const nextSpec = await preserveCommunicationChannelCredentialsSecretRef(
      gateway,
      name,
      ns,
      access.spec,
      snapshot?.spec ?? null
    )
    // Checked again on the spec to be written: the stored ref carried into it may
    // name another Secret.
    const carriedRefError = communicationChannelCredentialsSecretRefError(name, nextSpec)
    if (carriedRefError) {
      res.status(400).json({ error: carriedRefError })
      return
    }

    // Without a snapshot every provider reads as newly added, so this check would
    // answer a PUT to a missing channel with `credentials[...] is required`
    // instead of the 404 updateResource is about to produce.
    if (snapshot) {
      // nextSpec, not body.spec: the ref the write will actually carry is the
      // preserved one, and that is the Secret whose keys decide whether a newly
      // enabled provider can work.
      const transitionIssue = await providerTransitionIssue(
        gateway,
        nextSpec,
        snapshot.spec,
        undefined,
        ns
      )
      if (transitionIssue) {
        sendProviderTransitionIssue(res, transitionIssue)
        return
      }
      // This check calls Slack only for a PUT whose result has Slack on with a
      // Secret reference the stored channel did not have with Slack on.
      const attachedVerdict = await checkAttachedSlackApp(
        gateway,
        { namespace: ns, name },
        nextSpec,
        snapshot.spec ?? null
      )
      if (sendSlackAppCheckRefusal(res, ns, attachedVerdict)) return
      if (opensSlackChannelToEveryone(nextSpec, snapshot.spec)) {
        const verdict = await checkSlackEmailPermissionForOpening(
          gateway,
          { namespace: ns, name },
          nextSpec
        )
        if (sendSlackEmailPermissionRefusal(res, verdict)) return
      }
    }

    const prepared = await prepareGrantOrRefuse(gateway, req, res, access.grant)
    if (!prepared) return

    const updateBody = {
      ...channelBody,
      metadata: {
        ...body.metadata,
        ...(snapshot?.uid ? { uid: snapshot.uid } : {}),
        ...(body.metadata?.resourceVersion || !snapshot?.resourceVersion
          ? {}
          : { resourceVersion: snapshot.resourceVersion }),
      },
      spec: nextSpec,
    }
    try {
      const saved = await writeCommunicationChannel({
        grant: prepared.grant,
        write: options =>
          options
            ? gateway.updateResource('communicationchannels', name, updateBody, ns, options)
            : updateResourceAsAdmin(req, gateway, 'communicationchannels', name, updateBody, ns),
        check: db => beforeAdminEffect(req, db),
        findDroppedField: updated => droppedCommunicationChannelField(nextSpec, updated),
        undoWrite: updated =>
          restoreCommunicationChannel(
            gateway,
            name,
            ns,
            snapshot,
            resourcePreconditionsFromResource(updated)
          ),
        // An open channel without its grants must not stay. A list entry without
        // its grant admits only a person who already has the agent, and the page
        // can grant it again.
        undoOnFailedCommit: prepared.grant?.subjects.kind === 'every_active_user',
      })
      res.status(200).json(communicationChannelSaveBody(saved, prepared.grant, accessChange))
    } catch (err) {
      if (err instanceof CommunicationChannelFieldDroppedError) {
        sendPrunedProviderSettingError(res, err.field)
        return
      }
      // AP-6: the resource changed after it was read. Machine-readable so the UI
      // can tell the operator to reload, and never retried here with the stale body.
      if (err instanceof K8sConflictError) {
        res.status(409).json({ error: 'conflict', reason: 'resource_changed' })
        return
      }
      if (sendChannelNotFound(req, res, err)) return
      throw err
    }
  }

  // Middleware: enforce namespace per resource type and audit any injection attempt.
  // Uses enforceNamespace() consistently with all other admin routers.
  router.use(RESOURCE_PATTERN, (req: Request, _res: Response, next: NextFunction) => {
    const resolved = resolveResource(req.params.resource)
    if (resolved) {
      enforceNamespace(resolved.ns)(req, _res, next)
    } else {
      next()
    }
  })

  router.get(
    RESOURCE_PATTERN,
    asyncHandler(async (req, res) => {
      const { plural, ns } = resolveResource(req.params.resource)!
      let items = await gateway.listResource(plural, ns)
      const confirmedByUserId =
        typeof req.query.confirmedByUserId === 'string' ? req.query.confirmedByUserId.trim() : ''
      if (plural === 'communicationchannels' && confirmedByUserId) {
        items = items.filter(item =>
          communicationChannelMatchesConfirmedUser(item, confirmedByUserId)
        )
      }
      res.status(200).json({ items })
    })
  )

  router.post(
    RESOURCE_PATTERN,
    adminRoute('outside', async (req, res) => {
      const { plural, ns } = resolveResource(req.params.resource)!
      const body = req.body as {
        metadata: { name: string }
        spec: Record<string, unknown> & {
          envSecret?: { name?: unknown }
        }
        credentials?: Record<string, string>
        accessChange?: unknown
      }
      // Fase 6 soft-quarantine warnings granted during Host validation, and the
      // capping check's approval_ceiling_lowered, approval_policy_restricted,
      // approval_channel_capped or approval_channels_unchecked warnings, returned
      // in the 201 body only after the CR persists (below). Empty for every
      // non-host create.
      const hostWarnings: HostWriteWarning[] = []

      // FIX-A1: validate metadata.name (RFC1123) for ALL plurals BEFORE any spec
      // validation or side effect (e.g. CC credentials Secret creation). An
      // invalid name would otherwise reach K8s and its 422 would collapse to 500.
      const nameIssue = validateResourceName(body.metadata?.name)
      if (nameIssue) {
        res.status(422).json(nameIssue)
        return
      }

      if (bodyLacksRequiredSpec(plural, body)) {
        res.status(422).json({ errors: SPEC_REQUIRED_ISSUES })
        return
      }

      // F0.3: identifier/display field validation for hosts + contexts (create =
      // no ratchet; every present field is validated).
      if ((plural === 'hosts' || plural === 'contexts') && body.spec) {
        const fieldIssues = collectResourceSpecFieldIssues(
          plural,
          body.spec,
          null,
          body.metadata.name
        )
        if (fieldIssues.length > 0) {
          res.status(422).json({ errors: fieldIssues })
          return
        }
      }

      if (
        plural === 'contexts' &&
        (await refuseUnverifiedAddedMcpServers(
          gateway,
          res,
          addedContextMcpServers(body.spec, null)
        ))
      ) {
        return
      }

      let channelGrant: CommunicationChannelGrant | null = null
      if (plural === 'communicationchannels' && body.spec) {
        const errors = validateCommunicationChannelSpec(body.spec)
        if (errors.length > 0) {
          res.status(422).json({ errors })
          return
        }
        const access = acceptedAccess(
          res,
          resolveCommunicationChannelCreate({
            requested: body.spec,
            accessChange: body.accessChange,
          })
        )
        if (!access) return
        channelGrant = access.grant

        // Checked on the ref the request carries, before the transition check below
        // reads the Secret that ref names.
        const secretRefError = communicationChannelCredentialsSecretRefError(
          body.metadata.name,
          body.spec
        )
        if (secretRefError) {
          res.status(400).json({ error: secretRefError })
          return
        }

        // B4: a CC with a provider (telegram/slack/teams/email) must not be created
        // without credentials. Require EITHER a `credentials` envelope on the
        // request OR a `credentialsSecretRef` already present in the spec.
        if (ccSpecHasProvider(body.spec) && !body.credentials && !body.spec.credentialsSecretRef) {
          res.status(400).json({
            error:
              'A CommunicationChannel with a provider (telegram, slack, teams, or email) requires ' +
              'credentials. Supply a "credentials" envelope on the request; it is stored in the ' +
              `Secret "${ccCredentialsSecretName(body.metadata.name)}". A ` +
              '"spec.credentialsSecretRef" satisfies this only when it names that Secret.',
          })
          return
        }

        // Every declared provider is new on create, so the whole spec is the
        // transition. A credentialsSecretRef satisfies the guard above without
        // proving the Secret behind it holds this provider's keys.
        const transitionIssue = await providerTransitionIssue(
          gateway,
          body.spec,
          null,
          body.credentials,
          ns
        )
        if (transitionIssue) {
          sendProviderTransitionIssue(res, transitionIssue)
          return
        }
        // A create without credentials can turn Slack on over a Secret left
        // from an earlier channel: its bot token is checked like a sent one.
        const createdName = body.metadata?.name
        if (createdName && !body.credentials) {
          const attachedVerdict = await checkAttachedSlackApp(
            gateway,
            { namespace: ns, name: createdName },
            body.spec,
            null
          )
          if (sendSlackAppCheckRefusal(res, ns, attachedVerdict)) return
          if (opensSlackChannelToEveryone(body.spec, null)) {
            const verdict = await checkSlackEmailPermissionForOpening(
              gateway,
              { namespace: ns, name: createdName },
              body.spec
            )
            if (sendSlackEmailPermissionRefusal(res, verdict)) return
          }
        }
      }

      if (plural === 'communicationchannels' && body.credentials) {
        const credentialValidation = validateCommunicationChannelCredentials(body.credentials)
        if (!credentialValidation.ok) {
          res.status(400).json({ error: credentialValidation.error })
          return
        }
        const missingKey = missingCreateCredentialKey(body.spec, credentialValidation.values)
        if (missingKey) {
          sendCredentialRequired(
            res,
            missingKey,
            `credentials["${missingKey}"] is required for this CommunicationChannel provider`
          )
          return
        }
        const ccName = body.metadata?.name
        if (!ccName) {
          res.status(400).json({ error: 'metadata.name is required' })
          return
        }
        // One Slack app per External channel, checked when the created spec has
        // Slack on, before anything is written: a refused create leaves no
        // Secret behind.
        const botToken = credentialValidation.values['slack-bot-token']
        if (botToken !== undefined && isSlackChannel(body.spec)) {
          const slackAppVerdict = await checkSlackAppPerChannel(
            gateway,
            { namespace: ns, name: ccName },
            botToken
          )
          if (sendSlackAppCheckRefusal(res, ns, slackAppVerdict)) return
        }
        if (opensSlackChannelToEveryone(body.spec, null)) {
          const verdict = await checkSlackEmailPermissionForOpening(
            gateway,
            { namespace: ns, name: ccName },
            body.spec,
            credentialValidation.values
          )
          if (sendSlackEmailPermissionRefusal(res, verdict)) return
        }
        const prepared = await prepareGrantOrRefuse(gateway, req, res, channelGrant)
        if (!prepared) return
        const secretName = ccCredentialsSecretName(ccName)
        let createdCredentialPreconditions: SecretPreconditions | undefined
        const credentialSecret = {
          name: secretName,
          namespace: ns,
          type: 'Opaque',
          stringData: credentialValidation.values,
        }
        let createdCredential: unknown
        try {
          createdCredential = await withEffectCheck(req, check =>
            check
              ? gateway.createSecret(credentialSecret, undefined, check)
              : gateway.createSecret(credentialSecret)
          )
        } catch (err) {
          if (sendChannelNameTaken(req, res, err)) return
          throw err
        }
        createdCredentialPreconditions = credentialPreconditionsFromObject(createdCredential)
        // Inject credentialsSecretRef into the CC spec; strip the non-CRD
        // `credentials` envelope and `accessChange` so they do not leak into
        // the CustomObjects API call.
        const { credentials: _credentials, accessChange, ...rest } = body
        const ccBody = {
          ...rest,
          spec: {
            ...rest.spec,
            credentialsSecretRef: { name: secretName },
          },
        }
        try {
          const saved = await writeCommunicationChannel({
            grant: prepared.grant,
            write: options =>
              options
                ? gateway.createResource(plural, ccBody, ns, options)
                : createResourceAsAdmin(req, gateway, plural, ccBody, ns),
            check: db => beforeAdminEffect(req, db),
            findDroppedField: created => droppedCommunicationChannelField(ccBody.spec, created),
            // The channel only: the catch below removes the Secret.
            undoWrite: created =>
              rollbackCommunicationChannelCreate(
                gateway,
                ccName,
                ns,
                resourcePreconditionsFromResource(created)
              ),
            undoOnFailedCommit: true,
          })
          res.status(201).json(communicationChannelSaveBody(saved, prepared.grant, accessChange))
        } catch (err) {
          // Best-effort rollback, also for somebody who is no administrator any more.
          // 404 from a stale Secret read or a
          // missing-secret race is tolerable — log and bubble the
          // original CRD error up so the caller sees the failure cause.
          if (err instanceof KubernetesWriteUnknownError) {
            // The channel may exist, and would then have lost its credentials.
            log.warn({ secretName }, 'CommunicationChannel credentials kept: create without answer')
          } else if (createdCredentialPreconditions) {
            try {
              await gateway.deleteSecret(secretName, ns, createdCredentialPreconditions)
            } catch (rollbackErr) {
              log.warn(
                { secretName, err: rollbackErr },
                'CommunicationChannel credentials rollback failed'
              )
            }
          } else {
            log.warn(
              { secretName },
              'CommunicationChannel credentials rollback skipped: identity unavailable'
            )
          }
          if (err instanceof CommunicationChannelFieldDroppedError) {
            sendPrunedProviderSettingError(res, err.field)
            return
          }
          if (sendChannelNameTaken(req, res, err)) return
          throw err
        }
        return
      }

      if (plural === 'communicationchannels' && body.spec) {
        const prepared = await prepareGrantOrRefuse(gateway, req, res, channelGrant)
        if (!prepared) return
        const { accessChange, ...channelBody } = body
        try {
          const saved = await writeCommunicationChannel({
            grant: prepared.grant,
            write: options =>
              options
                ? gateway.createResource(plural, channelBody, ns, options)
                : createResourceAsAdmin(req, gateway, plural, channelBody, ns),
            check: db => beforeAdminEffect(req, db),
            findDroppedField: created =>
              droppedCommunicationChannelField(channelBody.spec, created),
            undoWrite: created =>
              rollbackCommunicationChannelCreate(
                gateway,
                channelBody.metadata.name,
                ns,
                resourcePreconditionsFromResource(created)
              ),
            undoOnFailedCommit: true,
          })
          res.status(201).json(communicationChannelSaveBody(saved, prepared.grant, accessChange))
        } catch (err) {
          if (err instanceof CommunicationChannelFieldDroppedError) {
            sendPrunedProviderSettingError(res, err.field)
            return
          }
          if (sendChannelNameTaken(req, res, err)) return
          throw err
        }
        return
      }

      // Host create (R1-H3 fase 1): validate + CREATE the CR INSIDE a carrier
      // transaction that HOLDS the per-model-name advisory lock across the K8s
      // write, so a concurrent llm-model disable/delete cannot strand the new
      // reference (INV-1). The impact gate on the reductor side takes the SAME
      // lock and LISTs Hosts live, so whichever side commits first wins and the
      // loser re-reads under the lock and aborts.
      if (plural === 'hosts' && body.spec) {
        const hostSpec = body.spec
        let created: unknown
        // Before the lock. Create compares with the unset spec. A failed or
        // timed-out list gives each capping change approval_channels_unchecked.
        const cappingWarnings = await approvalCappingWarningsForHost(
          hostSpec,
          undefined,
          body.metadata.name
        )
        try {
          created = await withTransaction(async db => {
            // Bound idle-in-transaction tenancy first (the lock is held across the
            // live K8s write), then acquire the model-name locks in total order.
            await boundCarrierTransactionIdleTimeout(db)
            await advisoryLockModelNames(db, hostModelLockNames(hostSpec))
            // Create: no stored CR, so the no-worsening tolerance (Pieza D) can
            // never apply — a fresh Host may not introduce a disabled model. The
            // allowlist gates read UNDER the lock (deps bound to `db`).
            const issue = await validateHostSpec(hostSpec, hostValidationDeps(db), {
              hostRef: { namespace: ns, name: body.metadata.name },
              // Fase 6: a fresh Host has no stored CR, so EVERY assignment is new —
              // a stale enabled model warns (never blocks). Emitted after the CR
              // lands (below), so a rejected write surfaces no warning.
              warnings: hostWarnings,
            })
            if (issue) throw new HostSpecInvalidError(issue)
            // Anti-spoofing: an existing secretRef target must be an LLM host
            // Secret. Kept before the write and inside the lock so precedence
            // (spec issue → secretRef issue) is byte-identical to before.
            const secretRefIssue = await validateHostSecretRef(gateway, hostSpec)
            if (secretRefIssue) throw new HostSpecInvalidError(secretRefIssue)
            hostWarnings.push(...cappingWarnings)
            // K8s write INSIDE the held lock: the COMMIT that releases the lock
            // happens only after the CR is durable. The alive check runs inside
            // the write, after the host-intent append.
            return writeInWaitingTransaction(beforeHostWrite(req, db), beforeKubernetesWrite =>
              gateway.createResource(plural, body, ns, {
                approvalChangeSummary: buildApprovalChangeSummary({
                  before: undefined,
                  after: hostSpec.approval,
                  host: body.metadata?.name,
                }),
                beforeKubernetesWrite,
              })
            )
          })
        } catch (err) {
          if (err instanceof HostSpecInvalidError) {
            res.status(422).json(err.issue)
            return
          }
          // The create set spec.approval and was sent with strict field
          // validation: the cluster's Host CRD lacks a field it carries.
          if (err instanceof HostSchemaFieldsRejectedError) {
            res.status(422).json(hostSchemaFieldsRejectedBody(err.paths))
            return
          }
          throw err
        }
        res
          .status(201)
          .json(
            hostWarnings.length > 0
              ? { ...(created as Record<string, unknown>), warnings: hostWarnings }
              : created
          )
        return
      }

      // Early validation for McpServer specs — UX safety net + defense-in-depth.
      // HCC reconciler also sanitizes as a backstop.
      if (plural === 'mcpservers' && body.spec) {
        if (claimsCatalogRemoteOAuthIdentity(body)) {
          res.status(400).json({
            error: 'catalog_annotations_not_allowed',
            message:
              'a remote-OAuth connector with catalog annotations can only be installed from the catalog',
          })
          return
        }
        body.spec = stripLegacyMcpServerSpecFields(body.spec)
        const errors = await validateMcpServerSpecPreflight(body.spec, {
          allowedImagePrefixes: config.allowedPluginImagePrefixes,
          enforceImageAllowlist: config.enforcePluginImageAllowlist,
        })
        if (errors.length > 0) {
          res.status(422).json({ errors })
          return
        }

        // Missing envSecret refs are allowed at creation time so Connector
        // Secrets can be completed from the Secrets UI after the McpServer CRD
        // exists. HCC/Kubernetes still fail closed until the Secret is added.
      }

      // The point of no return: what follows completes the create, or takes it back.
      const created = await createResourceAsAdmin(req, gateway, plural, body, ns)
      // Before any guard that answers an error: the Context now exists, so every
      // grant row under its name is from an earlier Context of the same name.
      if (plural === 'contexts') {
        await purgeContextSharedGrants(
          oauthDb,
          req.log ?? log,
          body.metadata.name,
          [],
          'context_create'
        )
      }
      if (
        plural === 'contexts' &&
        body.spec &&
        contextDisplayNameNotPersisted(body.spec, created)
      ) {
        await rollbackPrunedContextCreate(
          gateway,
          body.metadata.name,
          ns,
          resourcePreconditionsFromResource(created)
        )
        sendPrunedDisplayNameError(res)
        return
      }
      // Host CR persisted: attach any Fase 6 warnings additively (older clients
      // ignore the field). Absent when there is nothing to warn about.
      res
        .status(201)
        .json(
          hostWarnings.length > 0
            ? { ...(created as Record<string, unknown>), warnings: hostWarnings }
            : created
        )
    })
  )

  router.get(
    `${RESOURCE_PATTERN}/:name`,
    asyncHandler(async (req, res) => {
      const { plural, ns } = resolveResource(req.params.resource)!
      const resource = await gateway.getResource(plural, req.params.name, ns)
      res.status(200).json(resource)
    })
  )

  router.put(
    `${RESOURCE_PATTERN}/:name`,
    adminRoute('outside', async (req, res) => {
      const { plural, ns } = resolveResource(req.params.resource)!
      const body = req.body as {
        metadata?: {
          labels?: Record<string, string>
          annotations?: Record<string, string>
          uid?: string
          resourceVersion?: string
        }
        spec: Record<string, unknown>
        accessChange?: unknown
      }
      if (bodyLacksRequiredSpec(plural, body)) {
        res.status(422).json({ errors: SPEC_REQUIRED_ISSUES })
        return
      }
      if (plural === 'communicationchannels' && body.spec) {
        await updateCommunicationChannel(req, res, req.params.name, ns, body)
        return
      }

      // Pieza D tolerations granted during Host validation, emitted only after
      // the CR persists (below). Empty for every non-host / non-tolerated write.
      const hostTolerations: HostSpecIncoherenceToleratedEvent[] = []
      // Fase 6 soft-quarantine warnings and the capping check's
      // approval_ceiling_lowered, approval_policy_restricted,
      // approval_channel_capped or approval_channels_unchecked warnings, returned
      // in the 200 body only after the CR persists (below).
      // Empty for every non-host write and every write with nothing to warn of.
      const hostWarnings: HostWriteWarning[] = []

      // N1 — the CR read by the ratchet below is the single pre-write read for
      // hosts + contexts. For CONTEXTS it is handed to updateResource
      // (preReadCurrent, see below) so the PUT reads the apiserver ONCE, not
      // twice. For HOSTS it also feeds the Pieza D tolerance (storedHostSpec,
      // below) — but the host write goes through the carrier transaction, whose
      // updateResource deliberately reads afresh UNDER the advisory lock (INV-1:
      // a pre-lock snapshot would reopen the availability race the lock closes),
      // so preReadCurrent is not used there. Undefined for non hosts/contexts
      // plurals and on the 404 path, where updateResource reads afresh and
      // surfaces the real 404.
      let ratchetCurrent: MutableResourceSnapshot | undefined

      // F0.3 RATCHET: for hosts + contexts, validate an identifier/display field
      // ONLY IF its value changed vs the current CR, so a legacy resource whose
      // spec.host / contextId is out of norm is never blocked for other edits.
      if ((plural === 'hosts' || plural === 'contexts') && body.spec) {
        let currentSpec: Record<string, unknown> | null = null
        try {
          const current = (await gateway.getResource(plural, req.params.name, ns)) as
            | (MutableResourceSnapshot & { spec?: Record<string, unknown> })
            | null
          currentSpec = recordValue(current?.spec)
          ratchetCurrent = current ?? undefined
        } catch (err) {
          // Missing resource: fall through with currentSpec=null (validate every
          // present field). The subsequent updateResource surfaces the real 404.
          // getResource wraps a namespaced 404 as K8sNotFoundError (httpStatus),
          // which extractK8sStatusCode does not read, so check both.
          if (!(err instanceof K8sNotFoundError) && extractK8sStatusCode(err) !== 404) throw err
        }
        const fieldIssues = collectResourceSpecFieldIssues(
          plural,
          body.spec,
          currentSpec,
          req.params.name
        )
        if (fieldIssues.length > 0) {
          res.status(422).json({ errors: fieldIssues })
          return
        }
      }

      // Reuses the ratchet read above. A Context it could not read counts every
      // name as added: the write is about to 404 anyway, and a Context created in
      // between must not take an unverified name.
      if (
        plural === 'contexts' &&
        (await refuseUnverifiedAddedMcpServers(
          gateway,
          res,
          addedContextMcpServers(body.spec, recordValue(ratchetCurrent?.spec))
        ))
      ) {
        return
      }

      // The McpServer read by the catalog-identity guard below; handed to
      // updateResource so the PUT still reads the apiserver once.
      let mcpServerCurrent: MutableResourceSnapshot | undefined
      // Same early validation for McpServer updates. A PUT replaces the whole spec, so
      // a client resending the spec it read would otherwise carry the legacy fields on.
      if (plural === 'mcpservers') {
        // A replace without a spec object would skip every check below and still
        // overwrite the CR.
        const spec = recordValue(body.spec)
        if (!spec) {
          res.status(400).json({ error: 'invalid_request', message: 'spec must be an object' })
          return
        }
        body.spec = stripLegacyMcpServerSpecFields(spec)
        const errors = await validateMcpServerSpecPreflight(body.spec, {
          allowedImagePrefixes: config.allowedPluginImagePrefixes,
          enforceImageAllowlist: config.enforcePluginImageAllowlist,
        })
        if (errors.length > 0) {
          res.status(422).json({ errors })
          return
        }

        // A 404 propagates as the response. Falling through would let
        // updateResource read again and replace an object created after this
        // read, which no check here has seen.
        mcpServerCurrent = (await gateway.getResource(
          plural,
          req.params.name,
          ns
        )) as MutableResourceSnapshot
        // Answered here rather than left to the CRD's CEL rules: those pin only part
        // of the identity, and an edit page saving a spec read before an uninstall
        // and reinstall must not rewrite the new install's URL or catalog identity.
        // A CR that is not yet an instance is checked too: the identity must not be
        // acquired here either, or the guard would protect a forged one from then on.
        const mcpServerNext = {
          metadata: {
            annotations: (recordValue(body.metadata?.annotations) ?? undefined) as
              | Record<string, string>
              | undefined,
          },
          spec: body.spec,
        }
        const isCatalogInstance = isCatalogRemoteOAuthInstance(mcpServerCurrent)
        if (
          isCatalogInstance ||
          becomesCatalogRemoteOAuthInstance(mcpServerCurrent, mcpServerNext)
        ) {
          const fields = catalogInstanceIdentityChanges(mcpServerCurrent, mcpServerNext)
          if (fields.length > 0) {
            ;(req.log ?? log).warn(
              { event: 'catalog_instance_identity_change_refused', name: req.params.name, fields },
              'generic McpServer update refused: it would change a catalog instance identity'
            )
            res.status(409).json({
              error: 'catalog_instance_immutable',
              fields,
              message: isCatalogInstance
                ? 'the identity of a catalog connector cannot be edited; uninstall it and install again'
                : 'a catalog connector identity can only be created by installing from the catalog',
            })
            return
          }
        }
      }

      // Host update (R1-H3 fase 1): validate + REPLACE the CR INSIDE a carrier
      // transaction holding the per-model-name advisory lock across the K8s write,
      // exactly like create. The revalidation under the lock reuses the SAME
      // `validateHostSpec` — which already encapsulates the no-worsening tolerance
      // (Pieza D) — so the tolerance is preserved, not tightened (mini-spec §7).
      if (plural === 'hosts' && body.spec) {
        const hostSpec = body.spec
        // The stored CR lets the write gate tolerate a pre-existing
        // model_not_allowed incoherence this write does not worsen (Pieza D — the
        // editability trap). The channel list uses the ratchet snapshot, which
        // is taken before the lock. Tolerance does not: it uses the spec read
        // under the lock, so a version-less PUT cannot put back a model another
        // writer already removed. A missing fresh read skips tolerance.
        const storedHostSpec: Record<string, unknown> | undefined =
          recordValue(ratchetCurrent?.spec) ?? undefined
        let updated: unknown
        // The list is before the lock. The warning comparison is not: a
        // version-less PUT can still succeed when its approval equals a newer
        // stored block, and a warning built from the pre-lock snapshot would
        // name a change this caller did not make.
        const channelLookup = await readHostChannelLookup(hostSpec, storedHostSpec, req.params.name)
        try {
          updated = await withTransaction(async db => {
            await boundCarrierTransactionIdleTimeout(db)
            // Lock the models the INCOMING spec references — a newly added
            // reference is the only one this write can strand.
            await advisoryLockModelNames(db, hostModelLockNames(hostSpec))
            let fresh: (MutableResourceSnapshot & { spec?: Record<string, unknown> }) | undefined
            try {
              fresh = (await gateway.getResource(
                'hosts',
                req.params.name,
                ns
              )) as MutableResourceSnapshot & { spec?: Record<string, unknown> }
            } catch (err) {
              // A missing Host still has to reach the secretRef check, which
              // answers 422 before updateResource's 404. Same as the ratchet read.
              if (!(err instanceof K8sNotFoundError) && extractK8sStatusCode(err) !== 404) {
                throw err
              }
            }
            const freshSpec = recordValue(fresh?.spec) ?? undefined
            const cappingWarnings = await cappingWarningsForStoredSpec(
              hostSpec,
              freshSpec,
              req.params.name,
              channelLookup
            )
            const issue = await validateHostSpec(hostSpec, hostValidationDeps(db), {
              stored: freshSpec,
              hostRef: { namespace: ns, name: req.params.name },
              // Sink for tolerations granted by validation; emitted below ONLY
              // after the CR persists (mini-spec 01), so a secretRef 422 or a K8s
              // conflict leaves no audit record.
              tolerations: hostTolerations,
              // Fase 6 warnings: a NEW assignment of an enabled-but-stale model
              // warns (never blocks). A live reference already in the stored CR is
              // not revalidated. Returned in the body only after the CR persists.
              warnings: hostWarnings,
            })
            if (issue) throw new HostSpecInvalidError(issue)
            const secretRefIssue = await validateHostSecretRef(gateway, hostSpec)
            if (secretRefIssue) throw new HostSpecInvalidError(secretRefIssue)
            hostWarnings.push(...cappingWarnings)
            // `fresh` was read under this lock. Reuse it so the version rule
            // sees the same spec the warnings were built from. The alive check
            // runs inside the write, after the host-intent append.
            return writeInWaitingTransaction(beforeHostWrite(req, db), beforeKubernetesWrite =>
              gateway.updateResource(plural, req.params.name, body, ns, {
                ...(fresh ? { preReadCurrent: fresh } : {}),
                beforeKubernetesWrite,
                // The summary uses the spec read under the lock, the same one the
                // warnings used. Only a versioned PUT can change spec.approval.
                // A version-less PUT records no summary.
                approvalChangeSummary: body.metadata?.resourceVersion
                  ? buildApprovalChangeSummary({
                      before: freshSpec?.approval,
                      after: hostSpec.approval,
                      host: req.params.name,
                    })
                  : undefined,
              })
            )
          })
        } catch (err) {
          if (err instanceof HostSpecInvalidError) {
            res.status(422).json(err.issue)
            return
          }
          // AP-6: the caller sent the resourceVersion it read and the resource
          // changed underneath it. Machine-readable so the UI can tell the operator
          // to reload — never retried server-side with the stale body.
          if (err instanceof K8sConflictError) {
            res.status(409).json({ error: 'conflict', reason: 'resource_changed' })
            return
          }
          // Version rule: a version-less PUT whose spec.approval differs
          // from the stored block, compared literally, is refused.
          if (err instanceof ApprovalRequiresVersionError) {
            res.status(409).json({ error: 'conflict', reason: 'approval_requires_version' })
            return
          }
          // The PUT changed spec.approval and was sent with strict field
          // validation: the cluster's Host CRD lacks a field it carries.
          if (err instanceof HostSchemaFieldsRejectedError) {
            res.status(422).json(hostSchemaFieldsRejectedBody(err.paths))
            return
          }
          throw err
        }
        // Host CR persisted: NOW emit any Pieza D tolerations (never before the
        // write lands, so a K8s conflict/error leaves no audit record).
        for (const event of hostTolerations) emitHostSpecIncoherenceTolerated(event)
        res
          .status(200)
          .json(
            hostWarnings.length > 0
              ? { ...(updated as Record<string, unknown>), warnings: hostWarnings }
              : updated
          )
        return
      }

      // The replace must land on the object the checks above read, never on one
      // recreated under the same name in between; a uid the caller sent is kept,
      // so its own precondition still applies.
      const updateBody = mcpServerCurrent?.metadata?.uid
        ? {
            ...body,
            metadata: {
              ...body.metadata,
              uid: body.metadata?.uid || mcpServerCurrent.metadata.uid,
            },
          }
        : body
      try {
        // The contexts ratchet and the McpServer guard each hand off their read. The
        // point of no return: the grants removed below belong to this write.
        const preReadCurrent = ratchetCurrent ?? mcpServerCurrent
        const updated = preReadCurrent
          ? await updateResourceAsAdmin(req, gateway, plural, req.params.name, updateBody, ns, {
              preReadCurrent,
            })
          : await updateResourceAsAdmin(req, gateway, plural, req.params.name, updateBody, ns)
        // Before the displayName guard, whose 409 is answered after the spec has
        // persisted. The allowlist kept is the persisted one, not the request's.
        if (plural === 'contexts') {
          await purgeContextSharedGrants(
            oauthDb,
            req.log ?? log,
            req.params.name,
            [...contextAllowlist(updated as { spec?: { mcpServers?: unknown } })],
            'context_update'
          )
        }
        // Host CR persisted: NOW emit any Pieza D tolerations (never before the
        // write lands, so a K8s conflict/error leaves no audit record).
        for (const event of hostTolerations) emitHostSpecIncoherenceTolerated(event)
        if (
          plural === 'contexts' &&
          body.spec &&
          contextDisplayNameNotPersisted(body.spec, updated)
        ) {
          // Deliberately NO spec restore (unlike a channel update): the
          // context's other spec fields persisted legitimately, and a PUT is
          // idempotent — once the operator applies the CRD and replays the same
          // request, spec.displayName round-trips and the whole spec converges.
          // Restoring the prior spec would instead discard those legitimate
          // edits. The loud 409 is the recovery signal.
          sendPrunedDisplayNameError(res)
          return
        }
        res
          .status(200)
          .json(
            hostWarnings.length > 0
              ? { ...(updated as Record<string, unknown>), warnings: hostWarnings }
              : updated
          )
      } catch (err) {
        // AP-6: the caller sent the resourceVersion it read and the resource
        // changed underneath it. Machine-readable so the UI can tell the
        // operator to reload — never retried server-side with the stale body.
        if (err instanceof K8sConflictError) {
          res.status(409).json({ error: 'conflict', reason: 'resource_changed' })
          return
        }
        throw err
      }
    })
  )

  router.delete(
    `${RESOURCE_PATTERN}/:name`,
    adminRoute('outside', async (req, res) => {
      const { plural, ns } = resolveResource(req.params.resource)!
      const name = req.params.name

      if (plural === 'mcpservers') {
        const outcome = await withEffectCheck(req, (...check) =>
          uninstallMcpServer(
            {
              gateway,
              db: oauthDb,
              encryptionKey: oauthEncryptionKey,
              dcrDeps: { logger: log },
              contextsNamespace: resourceNamespace('contexts'),
              logger: log,
            },
            { name, namespace: ns },
            ...check
          )
        )
        if (outcome.status === 'completed') {
          res.status(200).json(outcome.crDeleteResponse)
          return
        }
        if (outcome.status === 'incomplete') {
          res.status(503).json({
            error: 'mcp_server_uninstall_incomplete',
            outcome: 'repair_required',
            pending: outcome.pending,
            deleted: outcome.deleted,
          })
          return
        }
        if (outcome.status === 'not_found') {
          // Every cleanup runs before the CR delete, so a missing CR means "already clean"
          // or "deleted out of band". Cleaning by name here would have no uid to fence
          // by: it could delete a CR a reinstall recreated after this read, or the Secret
          // a pre-registered reinstall creates before its CR.
          throw new K8sNotFoundError(`mcpservers/${name} not found`)
        }
        const unhandled: never = outcome
        throw new Error(`unhandled mcp-server uninstall outcome: ${JSON.stringify(unhandled)}`)
      }

      // CommunicationChannel: read the credentialsSecretRef name FIRST (we
      // can't read the CC after it's deleted), then delete the CC, then
      // delete the Secret. The CC-first order means HCC's SecretInformer
      // observes the Secret DELETED event when no CC references it anymore,
      // so reconcileChannelReaderRevision short-circuits cleanly with zero
      // CCs — no transient "patch with sha256 of empty data" annotation
      // roll. Tradeoff: if Secret delete fails after CC delete, an orphan
      // Secret survives. It does nothing while no CC references it, but once
      // a channel of the same name exists again, a spec PUT, or the create
      // when it names the Secret in `spec.credentialsSecretRef`, attaches it;
      // the one-Slack-app check runs when that save has Slack on
      // (`checkAttachedSlackApp`).
      // It is still easier to clean up than an orphan CC.
      // A ref that names another Secret is not cleaned up: that Secret is not
      // this channel's, so it is neither read nor deleted.
      let ccSecretRefName: string | undefined
      let foreignSecretRefName: string | undefined
      let ccUid: string | undefined
      if (plural === 'communicationchannels') {
        try {
          const { metadata, spec } = (await gateway.getResource(plural, name, ns)) as {
            metadata?: { uid?: string }
            spec?: { credentialsSecretRef?: { name?: string } }
          }
          ccUid = metadata?.uid
          const storedRefName = spec?.credentialsSecretRef?.name
          if (storedRefName && communicationChannelCredentialsSecretRefError(name, spec)) {
            foreignSecretRefName = storedRefName
          } else {
            ccSecretRefName = storedRefName
          }
        } catch (err) {
          if (extractK8sStatusCode(err) !== 404) {
            throw err
          }
        }
      }

      // Capture the credential Secret identity BEFORE deleting the parent CR: a
      // same-name Secret created in the gap belongs to a different owner, and a
      // name-addressed delete afterwards would remove it.
      const ccSecretCleanup =
        plural === 'communicationchannels' && ccSecretRefName
          ? await captureSecretForCleanup(gateway, ccSecretRefName, ns, log)
          : null

      // The point of no return: all that follows cleans up after this delete.
      const deleted = await deleteResourceAsAdmin(req, gateway, plural, name, ns)
      if (plural === 'contexts') {
        await purgeContextSharedGrants(oauthDb, req.log ?? log, name, [], 'context_delete')
      }

      if (foreignSecretRefName) {
        log.warn(
          {
            channel: name,
            secretName: foreignSecretRefName,
            namespace: ns,
            reason: 'foreign-credentials-secret-ref',
          },
          'Skipped CommunicationChannel credentials Secret cleanup'
        )
      }

      if (plural === 'communicationchannels' && ccSecretRefName && ccSecretCleanup) {
        if (ccSecretCleanup.status !== 'ready') {
          log.warn(
            { secretName: ccSecretRefName, namespace: ns, reason: ccSecretCleanup.status },
            'Skipped CommunicationChannel credentials Secret cleanup'
          )
        } else {
          try {
            await gateway.deleteSecret(ccSecretRefName, ns, ccSecretCleanup.precondition)
            log.info(
              { secretName: ccSecretRefName, namespace: ns },
              'Deleted CommunicationChannel credentials Secret'
            )
          } catch (err) {
            if (extractK8sStatusCode(err) === 404) {
              log.info(
                { secretName: ccSecretRefName, namespace: ns },
                'CommunicationChannel credentials Secret already gone'
              )
            } else {
              // CC is already gone; log and swallow so the operator gets a 200
              // and can clean the orphan Secret manually if needed.
              log.error(
                { secretName: ccSecretRefName, namespace: ns, err },
                'CommunicationChannel delete succeeded but credentials cleanup failed'
              )
            }
          }
        }
      }

      if (plural === 'communicationchannels') {
        // The channel's account rows can no longer authorize; disable them,
        // clear preferences that point at them and drop its unmatched senders and
        // lookup pauses. Identities stay. A failure here is the route's error: the CR is gone
        // and the operator must see that the rows were not disabled.
        const disabledAccounts = await disableCommunicationChannelAccounts(`${ns}/${name}`)
        log.info(
          { communicationChannelRef: `${ns}/${name}`, disabledAccounts },
          'Disabled the deleted CommunicationChannel account rows'
        )
        // By the uid read before the delete: a channel created again with this
        // name has another uid and keeps its own refused messages. No page shows
        // the rows of a deleted channel and the retention deletes them, so a
        // failure here is logged, and the route answers for the delete.
        if (ccUid) {
          try {
            await deleteRefusedMessagesOfChannel(ccUid)
          } catch (err) {
            log.error(
              { communicationChannelRef: `${ns}/${name}`, err },
              'CommunicationChannel delete succeeded but the cleanup of its refused messages failed'
            )
          }
        }
      }

      res.status(200).json(deleted)
    })
  )

  registerCommunicationChannelCredentialsRoutes(router, gateway)
  registerCommunicationChannelRefusedMessagesRoute(router, gateway)

  // ── LlmHook guardrail CRs: read + delete only (see LLMHOOK_PATTERN) ──────────
  router.use(LLMHOOK_PATTERN, (req: Request, _res: Response, next: NextFunction) => {
    const resolved = resolveResource(req.params.resource)
    if (resolved) {
      enforceNamespace(resolved.ns)(req, _res, next)
    } else {
      next()
    }
  })

  // Cluster-wide list (control-ui hooks dashboard).
  router.get(
    LLMHOOK_PATTERN,
    asyncHandler(async (req, res) => {
      const { plural, ns } = resolveResource(req.params.resource)!
      const items = await gateway.listResource(plural, ns)
      res.status(200).json({ items })
    })
  )

  // Single hook (status detail / digest drift).
  router.get(
    `${LLMHOOK_PATTERN}/:name`,
    asyncHandler(async (req, res) => {
      const { plural, ns } = resolveResource(req.params.resource)!
      const resource = await gateway.getResource(plural, req.params.name, ns)
      res.status(200).json(resource)
    })
  )

  // Uninstall. Referential integrity (§8.2): strip the `{id}` reference from every
  // referencing Host's guardrails.hooks FIRST, so no dangling ref is ever visible
  // (mcp-host can't fail-closed on a vanished CR — N11), THEN delete the LlmHook
  // CR; host-context-controller garbage-collects the shared pod once the last
  // referencing hook is gone. That delete is the point of no return: a Host without
  // the reference is a finished step, and repeating the request goes on from there.
  router.delete(
    `${LLMHOOK_PATTERN}/:name`,
    adminRoute('outside', async (req, res) => {
      const { plural, ns } = resolveResource(req.params.resource)!
      const unlinkedHosts = await withEffectCheck(req, (...check) =>
        stripHookRefFromHosts(gateway, req.params.name, config.hostsNamespace, ...check)
      )
      const deleted = await deleteResourceAsAdmin(req, gateway, plural, req.params.name, ns)
      res.status(200).json({ ...(deleted as object), unlinkedHosts })
    })
  )

  return router
}

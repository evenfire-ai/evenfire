import { type Request, type Response, Router } from 'express'
import { config } from '../../config.js'
import { pool } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import { mcpHostHttpMetrics } from '../../middleware/mcpHostHttpMetrics.js'
import { requireMcpHostJwt } from '../../middleware/mcpHostJwtAuth.js'
import {
  createRateLimitEnforcer,
  rateLimitMiddleware,
} from '../../middleware/rateLimitMiddleware.js'
import type { CommunicationChannelAccessRefusal } from '../../services/communicationChannelAccess.js'
import {
  createCommunicationChannelOwnerCache,
  hostOwnsCommunicationChannel,
  isCommunicationChannelRefWellFormed,
  readCommunicationChannelOwner,
} from '../../services/communicationChannelReader.js'
import { isExcludedTelegramAccount } from '../../services/externalChannelExclusions.js'
import { resolveExternalChannelSender } from '../../services/externalChannelIdentityService.js'
import { externalChannelMediumAdapterFor } from '../../services/externalChannelMediumAdapters.js'
import {
  parseRefusedMessageCopy,
  recordRefusedMessage,
} from '../../services/externalChannelRefusedMessages.js'
import {
  acknowledgeNotificationDelivery,
  claimNotificationDeliveries,
  failNotificationDelivery,
  normalizeNotificationDeliveryMedium,
  resolvePendingWorkflowApprovalDelivery,
} from '../../services/notificationDeliveryQueueService.js'
import { classifySlackContextSenders } from '../../services/slackContextSenders.js'
import { classifyTeamsContextSenders } from '../../services/teamsContextSenders.js'
import type { DirectRunAttributionBindingService } from '../../services/tracing/directRunAttributionBindingService.js'
import {
  InvalidWorkflowApprovalRunBindingError,
  InvalidWorkflowTriggerIntentError,
  allowlistCheck,
  cancelRequest,
  createApprovalRequest,
  getApprovalRecipeBinding,
  getStatus,
  isRetiredUser,
  parseWorkflowTriggerIntent,
  triggerGrantCheck,
} from '../../services/userApprovalRequestService.js'
import {
  confirmMediumLinkSessionFromReader,
  linkSessionConfirmSenderKey,
  parseLinkSessionConfirmRequest,
} from '../../services/workflowApprovalMediumLinkSessionService.js'
import {
  type ProviderTargetBindingInput,
  findVerifiedOperationalMediumAccount,
} from '../../services/workflowApprovalMediumOperationalIdentityService.js'
import {
  addSlackTargetAssociation,
  resolveSlackCommunicationChannelTarget,
} from '../../services/workflowApprovalMediumSlackVerificationService.js'
import {
  addTeamsTargetAssociation,
  resolveTeamsCommunicationChannelTarget,
} from '../../services/workflowApprovalMediumTeamsVerificationService.js'
import {
  confirmTelegramProviderEventChallenge,
  normalizeTelegramIdentity,
  telegramCodeConfirmSenderKey,
} from '../../services/workflowApprovalMediumTelegramProviderEventService.js'
import { readTelegramCommunicationChannelAccess } from '../../services/workflowApprovalMediumTelegramVerificationService.js'
import { recordProviderApprovalDecision } from '../../services/workflowApprovalProviderDecisionService.js'
import { verifyTelegramOperationalChannelBinding } from '../../services/workflowApprovalTelegramChannelGateService.js'
import type { TriggerBody } from '../../services/workflows/types.js'
import { createWorkflowTriggerApprovalRequest } from '../../services/workflows/workflowTriggerApprovalService.js'
import {
  WorkflowTriggerHttpError,
  validateMcpHostWorkflowTriggerApprovalRunIntent,
} from '../../services/workflows/workflowTriggerService.js'
import {
  type McpHostAccessClaims,
  getMcpHostCallerKey,
  mcpHostRateLimitBucketKey,
} from '../../utils/auth/mcpHostJwtToken.js'
import {
  requireMcpHostControlScope,
  requireMcpHostControlWorkflowCaller,
} from '../workflows/shared/auth.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PROVIDER_IDENTITY_PART_MAX = 256
const WORKFLOW_TRIGGER_RUN_INTENT_MAX_BYTES = 64 * 1024

type ParsedWorkflowTriggerRunIntent =
  | { ok: true; body: TriggerBody | null }
  | { ok: false; status: number; error: string }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function parseOptionalObjectField(
  record: Record<string, unknown>,
  key: string
): { ok: true; value?: Record<string, unknown> } | { ok: false; error: string } {
  const value = record[key]
  if (value === undefined || value === null) return { ok: true }
  if (!isPlainObject(value)) return { ok: false, error: `${key} must be an object` }
  return { ok: true, value }
}

function parseWorkflowTriggerRunIntent(value: unknown): ParsedWorkflowTriggerRunIntent {
  if (value === undefined || value === null) return { ok: true, body: null }
  if (!isPlainObject(value)) {
    return { ok: false, status: 400, error: 'workflowTriggerRunIntent must be an object' }
  }
  if (JSON.stringify(value).length > WORKFLOW_TRIGGER_RUN_INTENT_MAX_BYTES) {
    return { ok: false, status: 400, error: 'workflowTriggerRunIntent exceeds maximum size' }
  }

  const allowedKeys = new Set(['inputs', 'intermediateParameters', 'outputOverrides'])
  const unknownKey = Object.keys(value).find(key => !allowedKeys.has(key))
  if (unknownKey) {
    return {
      ok: false,
      status: 400,
      error: 'workflowTriggerRunIntent contains unrecognized fields',
    }
  }

  const inputs = parseOptionalObjectField(value, 'inputs')
  if (!inputs.ok) return { ok: false, status: 400, error: inputs.error }
  const intermediateParameters = parseOptionalObjectField(value, 'intermediateParameters')
  if (!intermediateParameters.ok) {
    return { ok: false, status: 400, error: intermediateParameters.error }
  }
  const outputOverrides = parseOptionalObjectField(value, 'outputOverrides')
  if (!outputOverrides.ok) return { ok: false, status: 400, error: outputOverrides.error }

  return {
    ok: true,
    body: {
      ...(inputs.value ? { inputs: inputs.value } : {}),
      ...(intermediateParameters.value
        ? { intermediateParameters: intermediateParameters.value }
        : {}),
      ...(outputOverrides.value ? { outputOverrides: outputOverrides.value } : {}),
    },
  }
}

function isProviderIdentityPartTooLong(value: string | null): boolean {
  return value !== null && value.trim().length > PROVIDER_IDENTITY_PART_MAX
}

function providerChannelIds(query: unknown): string[] {
  if (Array.isArray(query)) {
    return query
      .flatMap(value => String(value).split(','))
      .map(value => value.trim())
      .filter(Boolean)
  }
  if (typeof query === 'string') {
    return query
      .split(',')
      .map(value => value.trim())
      .filter(Boolean)
  }
  return []
}

function singleQueryString(query: unknown): string | null {
  if (Array.isArray(query)) {
    const first = query.find(value => String(value).trim())
    return first === undefined ? null : String(first).trim()
  }
  return typeof query === 'string' && query.trim() ? query.trim() : null
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function requestBodyRecord(body: unknown): Record<string, unknown> {
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {}
}

function isDeliveryAuthInputError(err: unknown): err is Error {
  return (
    err instanceof Error &&
    (err.message === 'unsupported_notification_medium' ||
      err.message === 'provider_channel_id_required' ||
      err.message === 'provider_channel_id_limit_exceeded' ||
      err.message === 'communication_channel_ref_required' ||
      err.message === 'provider_user_id_required' ||
      err.message === 'provider_workspace_id_required' ||
      err.message === 'host_ref_required' ||
      err.message === 'recipe_name_required')
  )
}

function statusForProviderEventError(error: string): number {
  switch (error) {
    case 'invalid_code':
    case 'invalid_provider_identity':
    case 'invalid_receiver_identity':
      return 400
    case 'challenge_not_found':
    case 'telegram_target_not_found':
      return 404
    case 'challenge_expired':
    case 'challenge_consumed':
    case 'telegram_target_not_ready':
    case 'telegram_identity_already_verified':
      return 409
    default:
      return 400
  }
}

function providerIdentityString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function parseProviderTarget(value: unknown): ProviderTargetBindingInput | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const target = {
    hostRef: providerIdentityString(record, 'hostRef'),
    communicationChannelNamespace: providerIdentityString(record, 'communicationChannelNamespace'),
    communicationChannelName: providerIdentityString(record, 'communicationChannelName'),
    providerBotId: providerIdentityString(record, 'providerBotId'),
    providerBotUsername: providerIdentityString(record, 'providerBotUsername'),
    // Figure D: the reader propagates the provider action channelAlias here
    // (providerTarget.communicationChannelAlias). It is the ONLY providerTarget
    // field a Figure D telegram decision carries, so it MUST be parsed —
    // otherwise the authoritative D1 STRICT binding (resolveChannelRefByAlias)
    // never resolves and every Figure D approval fails medium_identity_not_verified.
    communicationChannelAlias: providerIdentityString(record, 'communicationChannelAlias'),
  }
  if (!Object.values(target).some(Boolean)) return null
  return {
    ...(target.communicationChannelAlias
      ? { communicationChannelAlias: target.communicationChannelAlias }
      : {}),
    ...(target.hostRef ? { hostRef: target.hostRef } : {}),
    ...(target.communicationChannelNamespace
      ? { communicationChannelNamespace: target.communicationChannelNamespace }
      : {}),
    ...(target.communicationChannelName
      ? { communicationChannelName: target.communicationChannelName }
      : {}),
    ...(target.providerBotId ? { providerBotId: target.providerBotId } : {}),
    ...(target.providerBotUsername ? { providerBotUsername: target.providerBotUsername } : {}),
  }
}

function isProviderTargetTooLong(target: ProviderTargetBindingInput | null): boolean {
  return Object.values(target ?? {}).some(
    value => typeof value === 'string' && isProviderIdentityPartTooLong(value)
  )
}

/**
 * The most sender ids one Slack context senders request may carry: N at its
 * highest (channel-reader `MAX_SLACK_CONTEXT_MAX_MESSAGES`, 1000) plus the
 * thread root, the most distinct senders one Slack context read can hold.
 * channel-reader (`SLACK_CONTEXT_MAX_SENDER_IDS`) sends at most the same number.
 */
const SLACK_CONTEXT_SENDER_IDS_MAX = 1001

type SlackContextSendersBody = {
  hostRef: string
  communicationChannelRef: string
  providerWorkspaceId: string
  senderIds: string[]
}

/**
 * `{ providerTarget, providerWorkspaceId, senderIds }`: the receiving channel
 * named by `providerTarget` (namespace and name), the read's Slack workspace,
 * and 1 to 1001 distinct sender ids. A missing `providerTarget.hostRef` is
 * left to the caller's `hostRefs` check, as on the resolve route.
 */
function parseSlackContextSendersBody(
  body: unknown
): { ok: true; parsed: SlackContextSendersBody } | { ok: false; error: string } {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const providerTarget = parseProviderTarget(record.providerTarget)
  const namespace = providerTarget?.communicationChannelNamespace ?? ''
  const name = providerTarget?.communicationChannelName ?? ''
  if (!namespace || !name) {
    return { ok: false, error: 'providerTarget communication channel is required' }
  }
  const providerWorkspaceId =
    typeof record.providerWorkspaceId === 'string' ? record.providerWorkspaceId : ''
  if (!providerWorkspaceId.trim()) {
    return { ok: false, error: 'slack workspace identity is required' }
  }
  if (
    isProviderTargetTooLong(providerTarget) ||
    isProviderIdentityPartTooLong(providerWorkspaceId)
  ) {
    return { ok: false, error: 'provider identity exceeds maximum length' }
  }
  const senderIds = record.senderIds
  if (
    !Array.isArray(senderIds) ||
    senderIds.length < 1 ||
    senderIds.length > SLACK_CONTEXT_SENDER_IDS_MAX ||
    !senderIds.every(
      (id): id is string => typeof id === 'string' && !!id && !isProviderIdentityPartTooLong(id)
    ) ||
    new Set(senderIds).size !== senderIds.length
  ) {
    return {
      ok: false,
      error: `senderIds must be 1 to ${SLACK_CONTEXT_SENDER_IDS_MAX} distinct sender ids`,
    }
  }
  return {
    ok: true,
    parsed: {
      hostRef: providerTarget?.hostRef ?? '',
      communicationChannelRef: `${namespace}/${name}`,
      providerWorkspaceId,
      senderIds,
    },
  }
}

/**
 * The most ids one Teams context senders request may carry, both lists
 * together: the authors of a thread's first post and of N messages at its
 * highest (channel-reader `MAX_TEAMS_CONTEXT_MAX_MESSAGES`, 500), and as many
 * quoted authors. channel-reader (`TEAMS_CONTEXT_MAX_SENDER_IDS`) sends at most
 * the same number.
 */
const TEAMS_CONTEXT_SENDER_IDS_MAX = 1002

const LOWER_CASE_GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function areDistinctLowerCaseGuids(ids: unknown[]): ids is string[] {
  return (
    ids.every(id => typeof id === 'string' && LOWER_CASE_GUID_RE.test(id)) &&
    new Set(ids).size === ids.length
  )
}

type TeamsContextSendersBody = {
  hostRef: string
  communicationChannelRef: string
  providerWorkspaceId: string
  userIds: string[]
  applicationIds: string[]
}

/**
 * `{ providerTarget, providerWorkspaceId, userIds, applicationIds }`: the
 * receiving channel named by `providerTarget` (namespace and name), the read's
 * tenant, and the people and apps to classify: lower-case GUIDs, distinct in
 * each list, 1 to 1002 in both together. A missing `providerTarget.hostRef` is
 * left to the caller's `hostRefs` check, as on the Slack route.
 */
function parseTeamsContextSendersBody(
  body: unknown
): { ok: true; parsed: TeamsContextSendersBody } | { ok: false; error: string } {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const providerTarget = parseProviderTarget(record.providerTarget)
  const namespace = providerTarget?.communicationChannelNamespace ?? ''
  const name = providerTarget?.communicationChannelName ?? ''
  if (!namespace || !name) {
    return { ok: false, error: 'providerTarget communication channel is required' }
  }
  const providerWorkspaceId =
    typeof record.providerWorkspaceId === 'string' ? record.providerWorkspaceId : ''
  if (!providerWorkspaceId.trim()) {
    return { ok: false, error: 'teams tenant identity is required' }
  }
  if (
    isProviderTargetTooLong(providerTarget) ||
    isProviderIdentityPartTooLong(providerWorkspaceId)
  ) {
    return { ok: false, error: 'provider identity exceeds maximum length' }
  }
  const { userIds, applicationIds } = record
  if (
    !Array.isArray(userIds) ||
    !Array.isArray(applicationIds) ||
    userIds.length + applicationIds.length < 1 ||
    userIds.length + applicationIds.length > TEAMS_CONTEXT_SENDER_IDS_MAX ||
    !areDistinctLowerCaseGuids(userIds) ||
    !areDistinctLowerCaseGuids(applicationIds)
  ) {
    return {
      ok: false,
      error: `userIds and applicationIds must be lists of distinct lower-case GUIDs, 1 to ${TEAMS_CONTEXT_SENDER_IDS_MAX} together`,
    }
  }
  return {
    ok: true,
    parsed: {
      hostRef: providerTarget?.hostRef ?? '',
      communicationChannelRef: `${namespace}/${name}`,
      providerWorkspaceId,
      userIds,
      applicationIds,
    },
  }
}

type ProviderIdentityParts = {
  medium: string
  providerUserId: string
  providerWorkspaceId: string | null
  providerDirectoryUserId: string | null
  serviceUrl: string | null
  providerChannelId: string | null
  providerChannelType: string | null
  providerEventId: string | null
  providerTarget: ProviderTargetBindingInput | null
}

type ProviderTraceBinding = {
  runId: string
  sessionId: string
  origin: 'channel_event'
}

export function parseProviderTraceBinding(
  body: unknown
): { ok: true; binding: ProviderTraceBinding | null } | { ok: false; status: 400; error: string } {
  const record = isPlainObject(body) ? body : {}
  const value = record.traceBinding
  if (value === undefined || value === null) return { ok: true, binding: null }
  if (!isPlainObject(value)) {
    return { ok: false, status: 400, error: 'traceBinding must be an object' }
  }
  const allowedKeys = new Set(['runId', 'sessionId', 'origin'])
  if (
    Object.keys(value).length !== allowedKeys.size ||
    Object.keys(value).some(key => !allowedKeys.has(key))
  ) {
    return { ok: false, status: 400, error: 'traceBinding contains unrecognized fields' }
  }
  const runId = providerIdentityString(value, 'runId')
  const sessionId = providerIdentityString(value, 'sessionId')
  if (
    !runId ||
    !UUID_RE.test(runId) ||
    !sessionId ||
    sessionId.length > 256 ||
    value.origin !== 'channel_event'
  ) {
    return { ok: false, status: 400, error: 'invalid channel trace binding' }
  }
  return { ok: true, binding: { runId, sessionId, origin: 'channel_event' } }
}

export async function bindVerifiedProviderTraceAttribution(input: {
  binding: ProviderTraceBinding | null
  callerHostRef: string
  providerHostRef: string | null | undefined
  identityIssuer: string
  accountUserId: string
  service: Pick<DirectRunAttributionBindingService, 'bind'>
}): Promise<'not_requested' | 'host_mismatch' | 'bound'> {
  if (!input.binding) return 'not_requested'
  const providerHostRef = input.providerHostRef?.trim() || ''
  if (!providerHostRef || providerHostRef !== input.callerHostRef) return 'host_mismatch'
  await input.service.bind({
    ...input.binding,
    hostRef: input.callerHostRef,
    identityIssuer: input.identityIssuer,
    actorHumanSub: input.accountUserId,
    userId: input.accountUserId,
    teamId: null,
  })
  return 'bound'
}

function parseProviderIdentityFromBody(
  body: unknown,
  options: { requireEventId?: boolean } = {}
): { ok: true; identity: ProviderIdentityParts } | { ok: false; status: number; error: string } {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const providerIdentity = record.providerIdentity
  if (!providerIdentity || typeof providerIdentity !== 'object') {
    return { ok: false, status: 400, error: 'providerIdentity is required' }
  }

  const identity = providerIdentity as Record<string, unknown>
  // The routes that read this value and the services they call compare the
  // trimmed, lower-case medium, so the body's spelling is reduced to it once.
  const medium = typeof identity.medium === 'string' ? identity.medium.trim().toLowerCase() : ''
  const providerUserId = typeof identity.providerUserId === 'string' ? identity.providerUserId : ''
  const providerWorkspaceId =
    typeof identity.providerWorkspaceId === 'string' ? identity.providerWorkspaceId : null
  const providerChannelId =
    typeof identity.providerChannelId === 'string' ? identity.providerChannelId : null
  const providerChannelType =
    typeof identity.providerChannelType === 'string' ? identity.providerChannelType : null
  const providerTarget = parseProviderTarget(identity.providerTarget)
  const providerEventId =
    typeof identity.providerEventId === 'string' ? identity.providerEventId : null
  const rawProviderDirectoryUserId = identity.providerDirectoryUserId
  let providerDirectoryUserId: string | null = null
  if (rawProviderDirectoryUserId !== undefined && rawProviderDirectoryUserId !== null) {
    if (
      typeof rawProviderDirectoryUserId !== 'string' ||
      !UUID_RE.test(rawProviderDirectoryUserId.trim())
    ) {
      return { ok: false, status: 400, error: 'invalid_provider_directory_user_id' }
    }
    providerDirectoryUserId = rawProviderDirectoryUserId.trim()
  }
  const serviceUrl =
    typeof identity.serviceUrl === 'string' && identity.serviceUrl.trim()
      ? identity.serviceUrl.trim()
      : null

  if (!providerUserId.trim() || (options.requireEventId && !providerEventId?.trim())) {
    return {
      ok: false,
      status: 400,
      error: options.requireEventId
        ? 'provider identity user and event are required'
        : 'provider identity user is required',
    }
  }
  if (
    isProviderIdentityPartTooLong(providerUserId) ||
    isProviderIdentityPartTooLong(providerWorkspaceId) ||
    isProviderIdentityPartTooLong(providerChannelId) ||
    isProviderIdentityPartTooLong(providerChannelType) ||
    isProviderTargetTooLong(providerTarget)
  ) {
    return { ok: false, status: 400, error: 'provider identity exceeds maximum length' }
  }
  if ((medium === 'slack' || medium === 'teams') && !providerWorkspaceId?.trim()) {
    return {
      ok: false,
      status: 400,
      error:
        medium === 'teams'
          ? 'teams tenant identity is required'
          : 'slack workspace identity is required',
    }
  }
  if (!providerChannelId?.trim()) {
    return { ok: false, status: 400, error: 'provider channel identity is required' }
  }

  return {
    ok: true,
    identity: {
      medium,
      providerUserId,
      providerWorkspaceId,
      providerDirectoryUserId,
      serviceUrl,
      providerChannelId,
      providerChannelType,
      providerEventId,
      providerTarget,
    },
  }
}

function isWorkflowTriggerApprovalForCaller(
  claims: Pick<McpHostAccessClaims, 'recipeNamespace' | 'recipeName' | 'sub' | 'hostRefs'>,
  expected: { recipeNamespace: string; recipeName: string },
  payload: unknown
): boolean {
  const trigger = parseWorkflowTriggerIntent(payload)
  const callerKey = getMcpHostCallerKey(claims)
  return (
    expected.recipeNamespace === config.sandboxNamespace &&
    trigger?.namespace === expected.recipeNamespace &&
    trigger.name === expected.recipeName &&
    trigger.caller === callerKey
  )
}

function canCreateApprovalForRecipe(
  claims: Pick<McpHostAccessClaims, 'recipeNamespace' | 'recipeName' | 'sub' | 'hostRefs'>,
  expected: { recipeNamespace: string; recipeName: string },
  payload: unknown
): boolean {
  if (
    claims.recipeNamespace === expected.recipeNamespace &&
    claims.recipeName === expected.recipeName
  ) {
    return true
  }

  return isWorkflowTriggerApprovalForCaller(claims, expected, payload)
}

function canAccessApprovalBinding(
  claims: Pick<McpHostAccessClaims, 'recipeNamespace' | 'recipeName' | 'sub' | 'hostRefs'>,
  binding: {
    recipeNamespace: string
    recipeName: string
    triggerNamespace?: string | null
    triggerName?: string | null
    triggerCaller?: string | null
  }
): boolean {
  if (
    claims.recipeNamespace === binding.recipeNamespace &&
    claims.recipeName === binding.recipeName
  ) {
    return true
  }
  const callerKey = getMcpHostCallerKey(claims)
  return (
    binding.recipeNamespace === config.sandboxNamespace &&
    binding.triggerNamespace === binding.recipeNamespace &&
    binding.triggerName === binding.recipeName &&
    binding.triggerCaller === callerKey
  )
}

/** How long the Slack and Teams delivery claim, ack and fail trust the owner Host read for a CommunicationChannel. */
const COMMUNICATION_CHANNEL_OWNER_TTL_MS = 30_000
const COMMUNICATION_CHANNEL_OWNER_MAX_ENTRIES = 1024
/** Link-session code confirm attempts one sender may make in one channel through one caller per limiter window. */
const LINK_SESSION_CONFIRM_ATTEMPTS_PER_WINDOW = 5

function classifyMcpHostCaller(
  callerKey: string
): 'sandbox-workflow-recipe' | 'first-party-mcp-host' {
  return callerKey.startsWith(`${config.sandboxNamespace}/`)
    ? 'sandbox-workflow-recipe'
    : 'first-party-mcp-host'
}

export function createUserApprovalRequestsRoutes(
  gateway: K8sGateway,
  directRunAttributionBindingService: DirectRunAttributionBindingService
): Router {
  const router = Router()
  // The caller key is known only after the handler authenticates the caller,
  // so these routes use the enforcer instead of the middleware. One instance
  // serves five routes (the two resolves, the Slack and the Teams context
  // senders, and the notification claim): they share the
  // `medium-resolve:<caller>` bucket. The Slack/Teams and Telegram code confirm
  // routes share another instance and their own Host bucket,
  // `code-confirm-host:<caller>`.
  // A 503 would fail the approval a user is waiting on, so while Postgres
  // cannot count, the limit is counted in this process's memory.
  const enforceMediumResolveRateLimit = createRateLimitEnforcer({
    bucketType: 'mcp_host_workflow_approval_medium_resolve',
    maxPerMinute: config.approvalRlRequestPerMin,
    onBackendUnavailable: 'process-memory',
  })
  const enforceMediumResolve = (req: Request, res: Response, callerKey: string) =>
    enforceMediumResolveRateLimit(req, res, `medium-resolve:${callerKey}`)
  const enforceCodeConfirmHostRateLimit = createRateLimitEnforcer({
    bucketType: 'mcp_host_workflow_approval_code_confirm_host',
    maxPerMinute: config.approvalRlRequestPerMin,
    onBackendUnavailable: 'process-memory',
  })
  const enforceCodeConfirmHost = (req: Request, res: Response, callerKey: string) =>
    enforceCodeConfirmHostRateLimit(req, res, `code-confirm-host:${callerKey}`)
  // Link-session code confirm attempts, counted per sender in a channel through
  // one caller in PostgreSQL only: a request that cannot be counted is refused.
  const enforceLinkSessionConfirmAttempts = createRateLimitEnforcer({
    bucketType: 'mcp_host_workflow_approval_link_session_confirm',
    maxPerMinute: LINK_SESSION_CONFIRM_ATTEMPTS_PER_WINDOW,
    onBackendUnavailable: 'closed',
    onLimited: (_req, res, retryAfterSeconds) => {
      res.status(429).json({ ok: false, error: 'link_session_rate_limited', retryAfterSeconds })
    },
  })
  // Telegram code confirm attempts, counted per sender for each confirming Host
  // in PostgreSQL only: a request that cannot be counted is refused.
  const enforceTelegramCodeConfirmAttempts = createRateLimitEnforcer({
    bucketType: 'mcp_host_workflow_approval_telegram_code_confirm',
    maxPerMinute: config.approvalRlTelegramCodeConfirmSenderPerMin,
    onBackendUnavailable: 'closed',
    onLimited: (_req, res, retryAfterSeconds) => {
      res.status(429).json({ error: 'telegram_code_confirm_rate_limited', retryAfterSeconds })
    },
  })
  // channel-reader claims each polled Slack and Teams channel every cycle, so the claim,
  // ack and fail routes keep the owner of each CommunicationChannel for a short
  // time instead of reading it from the apiserver on every request. The resolve
  // path does not use it and reads the owner live.
  const communicationChannelOwners = createCommunicationChannelOwnerCache({
    ttlMs: COMMUNICATION_CHANNEL_OWNER_TTL_MS,
    maxEntries: COMMUNICATION_CHANNEL_OWNER_MAX_ENTRIES,
    readOwner: communicationChannelRef =>
      readCommunicationChannelOwner({ gateway, communicationChannelRef }),
    now: () => performance.now(),
  })

  router.post(
    '/workflow-approvals/request',
    mcpHostHttpMetrics('user_approval_requests_request'),
    requireMcpHostJwt,
    rateLimitMiddleware({
      bucketType: 'recipe_request',
      maxPerMinute: config.approvalRlRequestPerMin,
      getBucketKey: req => {
        const auth = req.mcpHostJwt
        /* v8 ignore next -- requireMcpHostJwt runs before this rate limiter. */
        if (!auth) return null
        return mcpHostRateLimitBucketKey('recipe', auth)
      },
      onBackendUnavailable: 'process-memory',
    }),
    (req, res, next) => {
      void (async () => {
        try {
          const auth = req.mcpHostJwt!
          const {
            target,
            payload,
            correlation,
            workflowRunBindingProof,
            ttlSeconds,
            recipeNamespace: bodyRecipeNamespace,
            recipeName: bodyRecipeName,
            /* v8 ignore next -- express.json sets req.body to an object for JSON requests. */
          } = req.body ?? {}

          if (
            typeof bodyRecipeNamespace !== 'string' ||
            !bodyRecipeNamespace.trim() ||
            typeof bodyRecipeName !== 'string' ||
            !bodyRecipeName.trim()
          ) {
            return res
              .status(400)
              .json({ error: 'recipeNamespace and recipeName are required in body' })
          }
          const approvalRecipe = {
            recipeNamespace: bodyRecipeNamespace.trim(),
            recipeName: bodyRecipeName.trim(),
          }
          if (!canCreateApprovalForRecipe(auth, approvalRecipe, payload)) {
            req.log?.info(
              {
                event: 'auth_denied',
                reason: 'recipe_binding_mismatch',
                route: 'user_approval_requests_request',
                jti: auth.jti,
                sub: auth.sub,
                recipeNamespace: auth.recipeNamespace,
                recipeName: auth.recipeName,
              },
              'recipe binding mismatch on /request'
            )
            return res.status(400).json({ error: 'recipe_binding_mismatch' })
          }

          const idempotencyKey = String(req.header('idempotency-key') || '').trim()
          const rawTargetUserId = target?.userId
          const rawTargetTeamId = target?.teamId
          const hasTargetUserId =
            rawTargetUserId !== undefined &&
            rawTargetUserId !== null &&
            String(rawTargetUserId).trim() !== ''
          const hasTargetTeamId =
            rawTargetTeamId !== undefined &&
            rawTargetTeamId !== null &&
            String(rawTargetTeamId).trim() !== ''

          if (!idempotencyKey) {
            return res.status(400).json({ error: 'Idempotency-Key header is required' })
          }
          if (idempotencyKey.length > 256) {
            return res
              .status(400)
              .json({ error: 'Idempotency-Key exceeds maximum length of 256 characters' })
          }
          if (!target || hasTargetUserId === hasTargetTeamId) {
            return res
              .status(400)
              .json({ error: 'target must contain exactly one of userId or teamId' })
          }
          if (
            hasTargetUserId &&
            (typeof rawTargetUserId !== 'string' || !UUID_RE.test(rawTargetUserId.trim()))
          ) {
            return res.status(400).json({ error: 'Invalid userId format, expected UUID' })
          }
          if (
            hasTargetTeamId &&
            (typeof rawTargetTeamId !== 'string' || !UUID_RE.test(rawTargetTeamId.trim()))
          ) {
            return res.status(400).json({ error: 'Invalid teamId format, expected UUID' })
          }

          const targetUserId = hasTargetUserId ? rawTargetUserId.trim() : undefined
          const targetTeamId = hasTargetTeamId ? rawTargetTeamId.trim() : undefined

          if (!payload || typeof payload.message !== 'string') {
            return res.status(400).json({ error: 'payload.message is required' })
          }
          if (payload.message.length > 10_000) {
            return res
              .status(400)
              .json({ error: 'payload.message exceeds maximum length of 10000 characters' })
          }
          if (payload.metadata && JSON.stringify(payload.metadata).length > 1024) {
            return res.status(400).json({ error: 'payload.metadata exceeds maximum size of 1KB' })
          }
          if (correlation && JSON.stringify(correlation).length > 1024) {
            return res.status(400).json({ error: 'correlation exceeds maximum size of 1KB' })
          }
          if (
            workflowRunBindingProof !== undefined &&
            (typeof workflowRunBindingProof !== 'string' ||
              !UUID_RE.test(workflowRunBindingProof.trim()))
          ) {
            return res.status(400).json({ error: 'workflowRunBindingProof must be a UUID' })
          }
          if (ttlSeconds !== undefined) {
            if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
              return res.status(400).json({ error: 'ttlSeconds must be a positive integer' })
            }
            if (ttlSeconds > config.userApprovalRequestMaxTtlSec) {
              return res.status(400).json({
                error: `ttlSeconds exceeds maximum of ${config.userApprovalRequestMaxTtlSec}`,
              })
            }
          }

          const allowedKeys = new Set(['message', 'options', 'metadata'])
          if (Object.keys(payload).some(k => !allowedKeys.has(k))) {
            return res.status(400).json({
              error: 'payload contains unrecognized fields. Allowed: message, options, metadata',
            })
          }
          const parsedRunIntent = parseWorkflowTriggerRunIntent(
            (req.body as Record<string, unknown>)?.workflowTriggerRunIntent
          )
          if (!parsedRunIntent.ok) {
            return res.status(parsedRunIntent.status).json({ error: parsedRunIntent.error })
          }
          const workflowTriggerApprovalForCaller = isWorkflowTriggerApprovalForCaller(
            auth,
            approvalRecipe,
            payload
          )
          if (parsedRunIntent.body && !workflowTriggerApprovalForCaller) {
            return res.status(400).json({
              error: 'workflowTriggerRunIntent requires payload.metadata.workflowTrigger',
            })
          }

          const allowed = await allowlistCheck(
            approvalRecipe.recipeNamespace,
            approvalRecipe.recipeName,
            targetUserId,
            targetTeamId
          )
          if (!allowed) {
            req.log?.info(
              {
                event: 'auth_denied',
                reason: 'allowlist_miss',
                route: 'user_approval_requests_request',
              },
              'auth denied'
            )
            return res.status(403).json({ error: 'Target not in allowlist for this recipe' })
          }

          // A removed member can never decide: the request would stay pending until it expires.
          // Checked after the allowlist so a removed id and an unknown id answer alike (403).
          if (targetUserId && (await isRetiredUser(targetUserId))) {
            req.log?.info(
              {
                event: 'auth_denied',
                reason: 'approval_target_retired',
                route: 'user_approval_requests_request',
              },
              'auth denied'
            )
            return res.status(422).json({ error: 'approval_target_retired' })
          }

          if (workflowTriggerApprovalForCaller) {
            const triggerGrantAllowed = await triggerGrantCheck(
              approvalRecipe.recipeNamespace,
              approvalRecipe.recipeName,
              targetUserId,
              targetTeamId
            )
            if (!triggerGrantAllowed) {
              req.log?.info(
                {
                  event: 'auth_denied',
                  reason: 'trigger_grant_miss',
                  route: 'user_approval_requests_request',
                },
                'auth denied'
              )
              return res.status(403).json({ error: 'Target not authorized to trigger this recipe' })
            }
          }

          if (workflowTriggerApprovalForCaller && parsedRunIntent.body) {
            const callerKey = getMcpHostCallerKey(auth)
            const triggerIntent = parseWorkflowTriggerIntent(payload)
            const runIntent = await validateMcpHostWorkflowTriggerApprovalRunIntent({
              gateway,
              recipeNamespace: approvalRecipe.recipeNamespace,
              recipeName: approvalRecipe.recipeName,
              callerKey,
              body: parsedRunIntent.body,
              requesterUserId: triggerIntent?.requesterUserId,
              targetUserId,
              targetTeamId,
            })
            const result = await createWorkflowTriggerApprovalRequest({
              recipeNamespace: approvalRecipe.recipeNamespace,
              recipeName: approvalRecipe.recipeName,
              callerKey,
              targetUserId,
              targetTeamId,
              payload,
              idempotencyKey,
              correlation,
              runIntent,
            })

            if (result.kind === 'mismatch') {
              return res.status(422).json({
                error: 'idempotency_key_payload_mismatch',
                approvalRequestId: result.approvalRequestId,
                status: result.status,
                ...(result.reason ? { reason: result.reason } : {}),
              })
            }
            if (result.kind === 'run') {
              return res.status(409).json({
                approvalRequestId: result.row.approval_request_id,
                status: 'consumed',
              })
            }

            req.log?.info(
              {
                event: 'workflow_trigger_approval_request_created',
                recipeNamespace: approvalRecipe.recipeNamespace,
                recipeName: approvalRecipe.recipeName,
                callerKey,
                callerType: classifyMcpHostCaller(callerKey),
                approvalRequestId: result.approvalRequestId,
                targetUserId: targetUserId ?? null,
                targetTeamId: targetTeamId ?? null,
                jti: auth.jti,
                sub: auth.sub,
              },
              'workflow trigger approval request created'
            )

            return res.status(result.existing ? 409 : 200).json({
              approvalRequestId: result.approvalRequestId,
              status: result.status,
              expiresAt: result.expiresAt,
            })
          }

          let result: Awaited<ReturnType<typeof createApprovalRequest>>
          try {
            result = await createApprovalRequest({
              recipeNamespace: approvalRecipe.recipeNamespace,
              recipeName: approvalRecipe.recipeName,
              targetUserId,
              targetTeamId,
              payload,
              idempotencyKey,
              correlation,
              runBindingProof:
                typeof workflowRunBindingProof === 'string'
                  ? workflowRunBindingProof.trim()
                  : undefined,
              ttlSeconds,
            })
          } catch (err) {
            if (err instanceof InvalidWorkflowTriggerIntentError) {
              return res.status(400).json({ error: 'Invalid payload.metadata.workflowTrigger' })
            }
            if (err instanceof InvalidWorkflowApprovalRunBindingError) {
              return res.status(409).json({ error: 'workflow_approval_run_binding_invalid' })
            }
            throw err
          }

          if ('mismatch' in result) {
            return res.status(422).json({
              error: 'idempotency_key_payload_mismatch',
              approvalRequestId: result.existingId,
              status: result.existingStatus,
            })
          }
          if ('existing' in result) {
            return res.status(409).json({ approvalRequestId: result.id, status: result.status })
          }

          const callerKey = getMcpHostCallerKey(auth)
          req.log?.info(
            {
              event: 'approval_request_created',
              recipeNamespace: approvalRecipe.recipeNamespace,
              recipeName: approvalRecipe.recipeName,
              callerKey,
              callerType: classifyMcpHostCaller(callerKey),
              approvalRequestId: result.id,
              targetUserId: targetUserId ?? null,
              targetTeamId: targetTeamId ?? null,
              jti: auth.jti,
              sub: auth.sub,
            },
            'approval request created'
          )

          return res.status(200).json({
            approvalRequestId: result.id,
            status: result.status,
            expiresAt: result.expiresAt,
          })
        } catch (err) {
          if (err instanceof WorkflowTriggerHttpError) {
            res.status(err.status).json(err.body)
            return
          }
          next(err)
        }
      })()
    }
  )

  router.get(
    '/workflow-approvals/:id/status',
    mcpHostHttpMetrics('user_approval_requests_status'),
    requireMcpHostJwt,
    (req, res, next) => {
      void (async () => {
        try {
          const auth = req.mcpHostJwt!
          /* v8 ignore next -- Express only reaches this route when :id exists. */
          const approvalId = String(req.params?.id || '').trim()
          if (!UUID_RE.test(approvalId)) {
            return res.status(400).json({ error: 'Invalid approval id format' })
          }

          const binding = await getApprovalRecipeBinding(approvalId)
          if (!binding) {
            return res.status(404).json({ error: 'Not found' })
          }
          if (!canAccessApprovalBinding(auth, binding)) {
            req.log?.info(
              {
                event: 'auth_denied',
                reason: 'binding_mismatch',
                route: 'user_approval_requests_status',
                approvalRequestId: approvalId,
                jti: auth.jti,
                sub: auth.sub,
                recipeNamespace: auth.recipeNamespace,
                recipeName: auth.recipeName,
              },
              'recipe binding mismatch on /status'
            )
            return res.status(403).json({ error: 'binding_mismatch' })
          }

          const approval = await getStatus(approvalId, binding.recipeNamespace, binding.recipeName)
          if (!approval) {
            return res.status(404).json({ error: 'Not found' })
          }
          return res.status(200).json({
            status: approval.status,
            expiresAt: approval.expiresAt,
            decisionMaker: approval.decisionMaker,
          })
        } catch (err) {
          next(err)
        }
      })()
    }
  )

  router.post(
    '/workflow-approval-mediums/resolve',
    mcpHostHttpMetrics('mcp_host_workflow_approval_medium_resolve'),
    (req, res, next) => {
      void (async () => {
        try {
          const caller = requireMcpHostControlWorkflowCaller(req, res)
          if (!caller) return
          if (!requireMcpHostControlScope(caller, res, 'workflow:approval:resolve')) return
          const callerKey = getMcpHostCallerKey(caller.claims)
          if (!(await enforceMediumResolve(req, res, callerKey))) return

          const parsedIdentity = parseProviderIdentityFromBody(req.body)
          if (!parsedIdentity.ok) {
            return res.status(parsedIdentity.status).json({ error: parsedIdentity.error })
          }
          const parsedTraceBinding = parseProviderTraceBinding(req.body)
          if (!parsedTraceBinding.ok) {
            return res.status(parsedTraceBinding.status).json({ error: parsedTraceBinding.error })
          }
          const parsedMessage = parseRefusedMessageCopy((req.body as { message?: unknown }).message)
          if (!parsedMessage.ok) {
            return res.status(400).json({ error: parsedMessage.error })
          }
          const {
            medium,
            providerUserId,
            providerWorkspaceId,
            providerDirectoryUserId,
            serviceUrl,
            providerChannelId,
            providerChannelType,
            providerTarget,
          } = parsedIdentity.identity

          // Answers a refused sender. When the request carries the message, it is
          // stored first, for the Refusals page. The stored reason is the refusal
          // of the access check when there is one; the answer never names it.
          const refuse = async (
            status: 403 | 404 | 502,
            error: string,
            accessRefusal: CommunicationChannelAccessRefusal | null
          ) => {
            if (parsedMessage.message) {
              await recordRefusedMessage({
                gateway,
                medium,
                sender: { providerUserId, providerWorkspaceId, providerDirectoryUserId },
                conversationId: providerChannelId!,
                target: providerTarget,
                message: parsedMessage.message,
                reason: accessRefusal ?? error,
              })
            }
            return res.status(status).json({ error })
          }

          // A caller resolves senders only for a Host it owns: the target Host
          // must be one of the caller's hostRefs, for every medium.
          const targetHostRef = providerTarget?.hostRef?.trim() || ''
          if (!targetHostRef || !caller.claims.hostRefs.includes(targetHostRef)) {
            return res.status(403).json({ error: 'communication_channel_access_denied' })
          }

          // Every medium with an adapter resolves through its external channel
          // identity (account row, identity, email lookup); see
          // resolveExternalChannelSender. Telegram keeps the account lookup here.
          const adapter = externalChannelMediumAdapterFor(medium)
          let resolvedUserId: string
          if (adapter) {
            const resolved = await resolveExternalChannelSender(
              {
                providerUserId,
                providerWorkspaceId,
                providerDirectoryUserId,
                serviceUrl,
                providerChannelId: providerChannelId!,
                providerChannelType,
                providerTarget,
              },
              { gateway },
              adapter
            )
            if (!resolved.ok) {
              return await refuse(
                resolved.status,
                resolved.error,
                resolved.error === 'communication_channel_access_denied'
                  ? resolved.accessRefusal
                  : null
              )
            }
            resolvedUserId = resolved.userId
          } else {
            // Resolve the account by provider identity first. The current channel,
            // bot binding, and user access are enforced below against providerTarget;
            // keeping the account lookup identity-only avoids the legacy NULL channel
            // reference lockout while still failing closed on current authorization.
            const account = await findVerifiedOperationalMediumAccount(
              {
                medium,
                providerUserId,
                providerWorkspaceId,
                providerDirectoryUserId,
                providerChannelId: providerChannelId!,
                providerChannelType,
                providerTarget,
              },
              undefined,
              null,
              { channelBinding: 'identity-only' }
            )
            if (!account) {
              // An exclusion ends the rows of the account, so its messages arrive here.
              if (
                medium === 'telegram' &&
                (await isExcludedTelegramAccount(pool, providerUserId.trim()))
              ) {
                return await refuse(403, 'communication_channel_access_denied', 'excluded')
              }
              return await refuse(404, 'medium_account_not_found', null)
            }

            if (medium === 'telegram') {
              const binding = await verifyTelegramOperationalChannelBinding({
                gateway,
                providerChannelId: providerChannelId!,
                providerChannelType,
                providerTarget,
                communicationChannelRef: account.communicationChannelRef,
                accountUserId: account.userId,
                providerUserId,
                requireAccountMatch: false,
              })
              if (!binding.ok) {
                return await refuse(403, binding.error, null)
              }
              const hostRef = providerTarget?.hostRef?.trim() || ''
              const channelName = providerTarget?.communicationChannelName?.trim() || ''
              const channelNamespace = providerTarget?.communicationChannelNamespace?.trim() || ''
              if (!hostRef || !channelName || !channelNamespace) {
                return await refuse(403, 'communication_channel_access_denied', null)
              }
              const access = await readTelegramCommunicationChannelAccess({
                gateway,
                userId: account.userId,
                hostRef,
                channelName,
                channelNamespace,
              })
              if (!access.allowed) {
                return await refuse(
                  403,
                  'communication_channel_access_denied',
                  access.accessRefusal
                )
              }
            }
            resolvedUserId = account.userId
          }

          const traceBindingResult = await bindVerifiedProviderTraceAttribution({
            binding: parsedTraceBinding.binding,
            callerHostRef: callerKey,
            providerHostRef: providerTarget?.hostRef,
            identityIssuer: config.jwtIssuer,
            accountUserId: resolvedUserId,
            service: directRunAttributionBindingService,
          })
          if (traceBindingResult === 'host_mismatch') {
            return res.status(403).json({ error: 'trace_binding_host_mismatch' })
          }

          return res.status(200).json({ userId: resolvedUserId })
        } catch (err) {
          next(err)
        }
      })()
    }
  )

  // Sender classification of a Slack context read (channel-reader through the
  // Host). The answer holds only sender ids the request sent. Never a 404: the
  // Host reads a 404 as an older control-api.
  router.post(
    '/workflow-approval-mediums/slack/context-senders',
    mcpHostHttpMetrics('mcp_host_workflow_approval_medium_slack_context_senders'),
    (req, res, next) => {
      void (async () => {
        try {
          const caller = requireMcpHostControlWorkflowCaller(req, res)
          if (!caller) return
          if (!requireMcpHostControlScope(caller, res, 'workflow:approval:resolve')) return
          const callerKey = getMcpHostCallerKey(caller.claims)
          if (!(await enforceMediumResolve(req, res, callerKey))) return

          const body = parseSlackContextSendersBody(req.body)
          if (!body.ok) return res.status(400).json({ error: body.error })
          const { hostRef, communicationChannelRef, providerWorkspaceId, senderIds } = body.parsed

          if (!hostRef || !caller.claims.hostRefs.includes(hostRef)) {
            return res.status(403).json({ error: 'communication_channel_access_denied' })
          }
          // The receiving channel must belong to that Host before any identity
          // row, channel spec or Secret is read.
          if (
            !(await hostOwnsCommunicationChannel({ gateway, hostRef, communicationChannelRef }))
          ) {
            return res.status(403).json({ error: 'communication_channel_access_denied' })
          }

          const result = await classifySlackContextSenders(
            { receivingChannelRef: communicationChannelRef, providerWorkspaceId, senderIds },
            { gateway }
          )
          if (!result.ok) return res.status(result.status).json({ error: result.error })
          return res.status(200).json(result.answer)
        } catch (err) {
          next(err)
        }
      })()
    }
  )

  // Sender classification of a Teams context read (channel-reader through the
  // Host), with the checks of the Slack route in the same order. The answer
  // holds only ids the request sent. Never a 404: the Host reads a 404 as an
  // older control-api.
  router.post(
    '/workflow-approval-mediums/teams/context-senders',
    mcpHostHttpMetrics('mcp_host_workflow_approval_medium_teams_context_senders'),
    (req, res, next) => {
      void (async () => {
        try {
          const caller = requireMcpHostControlWorkflowCaller(req, res)
          if (!caller) return
          if (!requireMcpHostControlScope(caller, res, 'workflow:approval:resolve')) return
          const callerKey = getMcpHostCallerKey(caller.claims)
          if (!(await enforceMediumResolve(req, res, callerKey))) return

          const body = parseTeamsContextSendersBody(req.body)
          if (!body.ok) return res.status(400).json({ error: body.error })
          const { hostRef, communicationChannelRef, providerWorkspaceId, userIds, applicationIds } =
            body.parsed

          if (!hostRef || !caller.claims.hostRefs.includes(hostRef)) {
            return res.status(403).json({ error: 'communication_channel_access_denied' })
          }
          // The receiving channel must belong to that Host before any identity
          // row or other channel is read.
          if (
            !(await hostOwnsCommunicationChannel({ gateway, hostRef, communicationChannelRef }))
          ) {
            return res.status(403).json({ error: 'communication_channel_access_denied' })
          }

          const result = await classifyTeamsContextSenders(
            {
              receivingChannelRef: communicationChannelRef,
              providerWorkspaceId,
              userIds,
              applicationIds,
            },
            { gateway }
          )
          if (!result.ok) return res.status(result.status).json({ error: result.error })
          return res.status(200).json(result.answer)
        } catch (err) {
          next(err)
        }
      })()
    }
  )

  router.get(
    '/workflow-approval-notifications/deliveries',
    mcpHostHttpMetrics('mcp_host_workflow_approval_notification_claim'),
    (req, res, next) => {
      void (async () => {
        try {
          const caller = requireMcpHostControlWorkflowCaller(req, res)
          if (!caller) return
          if (!requireMcpHostControlScope(caller, res, 'workflow:approval:resolve')) return
          const callerKey = getMcpHostCallerKey(caller.claims)
          if (!(await enforceMediumResolve(req, res, callerKey))) return

          // A medium with an adapter (Slack, Teams) claims per
          // CommunicationChannel, and only the channel records its owner Host:
          // the caller must own the polled channel, as read within the last 30
          // seconds, before any delivery of it is claimed. Ack and fail check
          // the owner of the channel the delivery was claimed through against
          // the same cache.
          const adapter = externalChannelMediumAdapterFor(
            normalizeNotificationDeliveryMedium(req.query.medium)
          )
          const communicationChannelRef = singleQueryString(req.query.communicationChannelRef)
          if (
            adapter !== null &&
            communicationChannelRef !== null &&
            !(await communicationChannelOwners.ownerIs(communicationChannelRef, callerKey))
          ) {
            res.status(403).json({ error: 'communication_channel_access_denied' })
            return
          }

          const deliveries = await claimNotificationDeliveries({
            medium: req.query.medium,
            providerChannelIds: providerChannelIds(req.query.providerChannelId),
            providerWorkspaceId: singleQueryString(req.query.providerWorkspaceId),
            communicationChannelRef,
            hostRef: callerKey,
            limit: req.query.limit,
            adapter,
          })
          res.status(200).json({ deliveries })
        } catch (err) {
          if (isDeliveryAuthInputError(err)) {
            res.status(400).json({ error: err.message })
            return
          }
          next(err)
        }
      })()
    }
  )

  router.post(
    '/workflow-approval-notifications/deliveries/:id/ack',
    mcpHostHttpMetrics('mcp_host_workflow_approval_notification_ack'),
    (req, res, next) => {
      void (async () => {
        try {
          const caller = requireMcpHostControlWorkflowCaller(req, res)
          if (!caller) return
          if (!requireMcpHostControlScope(caller, res, 'workflow:approval:resolve')) return

          const id = String(req.params.id || '').trim()
          if (!UUID_RE.test(id)) {
            res.status(400).json({ error: 'Invalid delivery id format' })
            return
          }
          const body = requestBodyRecord(req.body)
          const callerKey = getMcpHostCallerKey(caller.claims)
          const ok = await acknowledgeNotificationDelivery({
            id,
            medium: body.medium,
            providerUserId: body.providerUserId,
            providerChannelId: body.providerChannelId,
            providerWorkspaceId: nullableString(body.providerWorkspaceId),
            hostRef: callerKey,
            adapter: externalChannelMediumAdapterFor(
              normalizeNotificationDeliveryMedium(body.medium)
            ),
            ownsCommunicationChannel: ref => communicationChannelOwners.ownerIs(ref, callerKey),
          })
          res.status(ok ? 204 : 404).send()
        } catch (err) {
          if (isDeliveryAuthInputError(err)) {
            res.status(400).json({ error: err.message })
            return
          }
          next(err)
        }
      })()
    }
  )

  router.post(
    '/workflow-approval-notifications/deliveries/:id/fail',
    mcpHostHttpMetrics('mcp_host_workflow_approval_notification_fail'),
    (req, res, next) => {
      void (async () => {
        try {
          const caller = requireMcpHostControlWorkflowCaller(req, res)
          if (!caller) return
          if (!requireMcpHostControlScope(caller, res, 'workflow:approval:resolve')) return

          const id = String(req.params.id || '').trim()
          if (!UUID_RE.test(id)) {
            res.status(400).json({ error: 'Invalid delivery id format' })
            return
          }
          const body = requestBodyRecord(req.body)
          const callerKey = getMcpHostCallerKey(caller.claims)
          const ok = await failNotificationDelivery({
            id,
            medium: body.medium,
            providerUserId: body.providerUserId,
            providerChannelId: body.providerChannelId,
            providerWorkspaceId: nullableString(body.providerWorkspaceId),
            hostRef: callerKey,
            adapter: externalChannelMediumAdapterFor(
              normalizeNotificationDeliveryMedium(body.medium)
            ),
            ownsCommunicationChannel: ref => communicationChannelOwners.ownerIs(ref, callerKey),
          })
          res.status(ok ? 204 : 404).send()
        } catch (err) {
          if (isDeliveryAuthInputError(err)) {
            res.status(400).json({ error: err.message })
            return
          }
          next(err)
        }
      })()
    }
  )

  router.post(
    '/workflow-approval-mediums/link-sessions/confirm',
    mcpHostHttpMetrics('mcp_host_workflow_approval_medium_link_session_confirm'),
    (req, res, next) => {
      void (async () => {
        try {
          const caller = requireMcpHostControlWorkflowCaller(req, res)
          if (!caller) return
          if (!requireMcpHostControlScope(caller, res, 'workflow:approval:resolve')) return
          const callerKey = getMcpHostCallerKey(caller.claims)

          const body = requestBodyRecord(req.body)
          const medium = String(body.medium || '')
            .trim()
            .toLowerCase()
          const nonce = String(body.nonce || '').trim()
          let providerDirectoryUserId: string | null = null
          if (body.providerDirectoryUserId !== undefined && body.providerDirectoryUserId !== null) {
            if (
              typeof body.providerDirectoryUserId !== 'string' ||
              !UUID_RE.test(body.providerDirectoryUserId.trim())
            ) {
              return res
                .status(400)
                .json({ ok: false, error: 'invalid_provider_directory_user_id' })
            }
            providerDirectoryUserId = body.providerDirectoryUserId.trim()
          }
          const identityInput = {
            medium,
            providerUserId: String(body.providerUserId || '').trim(),
            providerWorkspaceId: nullableString(body.providerWorkspaceId),
            providerDirectoryUserId,
            providerChannelId: nullableString(body.providerChannelId),
            communicationChannelRef: nullableString(body.communicationChannelRef),
          }
          let parseOutcome:
            | { threw: false; parsed: ReturnType<typeof parseLinkSessionConfirmRequest> }
            | { threw: true; error: unknown }
          try {
            parseOutcome = {
              threw: false,
              parsed: parseLinkSessionConfirmRequest({ nonce, identity: identityInput }),
            }
          } catch (err) {
            parseOutcome = { threw: true, error: err }
          }

          // Only a well-formed body counts its sender, before the Host limit is checked.
          if (
            !parseOutcome.threw &&
            parseOutcome.parsed.ok &&
            isCommunicationChannelRefWellFormed(
              parseOutcome.parsed.request.identity.communicationChannelRef
            )
          ) {
            if (
              !(await enforceLinkSessionConfirmAttempts(
                req,
                res,
                linkSessionConfirmSenderKey(callerKey, parseOutcome.parsed.request.identity)
              ))
            ) {
              return
            }
          }

          if (!(await enforceCodeConfirmHost(req, res, callerKey))) return

          if (parseOutcome.threw) throw parseOutcome.error
          const parsed = parseOutcome.parsed
          if (!parsed.ok) {
            return res
              .status(parsed.error === 'teams_directory_id_missing' ? 409 : 400)
              .json({ ok: false, error: parsed.error })
          }
          const communicationChannelRef = parsed.request.identity.communicationChannelRef

          // A code is confirmed only through the Host that owns its channel.
          const owner = await readCommunicationChannelOwner({ gateway, communicationChannelRef })
          if (owner.kind === 'malformed') {
            return res.status(400).json({ ok: false, error: 'invalid_communication_channel_ref' })
          }
          if (owner.kind === 'not_found') {
            return res.status(404).json({ ok: false, error: 'communication_channel_not_found' })
          }
          if (owner.kind === 'no_owner' || !caller.claims.hostRefs.includes(owner.owner)) {
            return res.status(403).json({ ok: false, error: 'channel_host_not_allowed' })
          }
          // The reader accepted the ref as exactly `namespace/name`.
          const [refNamespace, refName] = communicationChannelRef.split('/') as [string, string]

          let validatedSlackTarget: Awaited<
            ReturnType<typeof resolveSlackCommunicationChannelTarget>
          > | null = null
          let validatedTeamsTarget: Awaited<
            ReturnType<typeof resolveTeamsCommunicationChannelTarget>
          > | null = null
          const result = await confirmMediumLinkSessionFromReader({
            nonce,
            identity: identityInput,
            adapter: externalChannelMediumAdapterFor(medium),
            validateSession:
              medium === 'slack' || medium === 'teams'
                ? async (userId, identity) => {
                    const channelNamespace = refNamespace
                    const channelName = refName
                    try {
                      const target =
                        medium === 'teams'
                          ? await resolveTeamsCommunicationChannelTarget({
                              gateway,
                              userId,
                              channelNamespace,
                              channelName,
                            })
                          : await resolveSlackCommunicationChannelTarget({
                              gateway,
                              userId,
                              channelNamespace,
                              channelName,
                            })
                      if (medium === 'teams') {
                        validatedTeamsTarget = target as Awaited<
                          ReturnType<typeof resolveTeamsCommunicationChannelTarget>
                        >
                      } else {
                        validatedSlackTarget = target as Awaited<
                          ReturnType<typeof resolveSlackCommunicationChannelTarget>
                        >
                      }
                      if (
                        identity.providerWorkspaceId !== nullableString(body.providerWorkspaceId)
                      ) {
                        return { ok: false, error: 'link_session_workspace_mismatch' }
                      }
                      return { ok: true }
                    } catch (err) {
                      return {
                        ok: false,
                        error:
                          err instanceof Error
                            ? err.message
                            : medium === 'teams'
                              ? 'teams_target_not_found'
                              : 'slack_target_not_found',
                      }
                    }
                  }
                : undefined,
          })
          if (!result.ok) {
            const status =
              result.error === 'link_session_not_found'
                ? 404
                : result.error === 'link_session_expired' ||
                    result.error === 'link_session_consumed' ||
                    result.error === 'medium_identity_already_bound' ||
                    result.error === 'teams_directory_id_missing' ||
                    result.error === 'link_session_workspace_mismatch' ||
                    result.error === 'link_session_channel_mismatch'
                  ? 409
                  : result.error === 'slack_target_not_found'
                    ? 404
                    : result.error === 'slack_target_not_ready'
                      ? 409
                      : result.error === 'teams_target_not_found'
                        ? 404
                        : result.error === 'teams_target_not_ready'
                          ? 409
                          : 400
            return res.status(status).json({ ok: false, error: result.error })
          }
          if (medium === 'slack' && communicationChannelRef) {
            const [channelNamespace, channelName] = communicationChannelRef.split('/')
            const account = result.account as
              | {
                  userId?: string
                  providerUserId?: string
                  providerWorkspaceId?: string | null
                  providerChannelId?: string | null
                }
              | undefined
            if (
              channelNamespace &&
              channelName &&
              account?.userId &&
              account.providerUserId &&
              account.providerWorkspaceId &&
              account.providerChannelId
            ) {
              const target =
                validatedSlackTarget ??
                (await resolveSlackCommunicationChannelTarget({
                  gateway,
                  userId: account.userId,
                  channelNamespace,
                  channelName,
                }))
              await addSlackTargetAssociation(gateway, target, {
                userId: account.userId,
                providerUserId: account.providerUserId,
                providerWorkspaceId: account.providerWorkspaceId,
                providerChannelId: account.providerChannelId,
                providerChannelType: nullableString(body.providerChannelType),
                providerChannelTitle: nullableString(body.providerChannelTitle),
              })
            }
          }
          if (medium === 'teams' && communicationChannelRef) {
            const [channelNamespace, channelName] = communicationChannelRef.split('/')
            const account = result.account as
              | {
                  userId?: string
                  providerUserId?: string
                  providerWorkspaceId?: string | null
                  providerChannelId?: string | null
                }
              | undefined
            if (
              channelNamespace &&
              channelName &&
              account?.userId &&
              account.providerUserId &&
              account.providerWorkspaceId &&
              account.providerChannelId
            ) {
              const target =
                validatedTeamsTarget ??
                (await resolveTeamsCommunicationChannelTarget({
                  gateway,
                  userId: account.userId,
                  channelNamespace,
                  channelName,
                }))
              await addTeamsTargetAssociation(gateway, target, {
                userId: account.userId,
                providerUserId: account.providerUserId,
                providerWorkspaceId: account.providerWorkspaceId,
                providerChannelId: account.providerChannelId,
                providerChannelType: nullableString(body.providerChannelType),
                providerChannelTitle: nullableString(body.providerChannelTitle),
                providerTeamId: nullableString(body.providerTeamId),
                providerTeamsChannelId: nullableString(body.providerTeamsChannelId),
                serviceUrl: nullableString(body.serviceUrl),
              })
            }
          }
          return res.status(200).json({ ok: true, account: result.account })
        } catch (err) {
          next(err)
        }
      })()
    }
  )

  router.post(
    '/workflow-approval-mediums/telegram/challenges/confirm-provider-event',
    mcpHostHttpMetrics('mcp_host_workflow_approval_medium_telegram_confirm'),
    (req, res, next) => {
      void (async () => {
        try {
          const caller = requireMcpHostControlWorkflowCaller(req, res)
          if (!caller) return
          if (!requireMcpHostControlScope(caller, res, 'workflow:approval:resolve')) return
          const callerKey = getMcpHostCallerKey(caller.claims)

          const body = requestBodyRecord(req.body)
          const code = String(body.code || '').trim()
          const providerUserId = String(body.providerUserId || '').trim()
          const providerChannelId = String(body.providerChannelId || '').trim()
          const providerChannelType = String(body.providerChannelType || '').trim()
          const providerChannelTitle = nullableString(body.providerChannelTitle)
          const providerChannelHandle = nullableString(body.providerChannelHandle)
          const codeValid = /^\d{6}$/.test(code)
          const identity = normalizeTelegramIdentity({
            providerUserId,
            providerChannelId,
            providerChannelType,
            providerChannelTitle,
            providerChannelHandle,
          })

          // Only a well-formed body counts its sender, before the Host limit is checked.
          if (codeValid && identity) {
            if (
              !(await enforceTelegramCodeConfirmAttempts(
                req,
                res,
                telegramCodeConfirmSenderKey(callerKey, identity.providerUserId)
              ))
            ) {
              return
            }
          }
          if (!(await enforceCodeConfirmHost(req, res, callerKey))) return

          if (!codeValid) return res.status(400).json({ error: 'invalid_code' })
          if (!identity) return res.status(400).json({ error: 'invalid_provider_identity' })
          const result = await confirmTelegramProviderEventChallenge({
            gateway,
            callerHostRefs: caller.claims.hostRefs,
            code,
            providerUserId,
            providerChannelId,
            providerChannelType,
            providerChannelTitle,
            providerChannelHandle,
            providerTarget: body.providerTarget,
            providerTargets: body.providerTargets,
          })
          if (!result.ok) {
            return res
              .status(statusForProviderEventError(result.error))
              .json({ error: result.error })
          }
          return res.status(200).json({
            ok: true,
            accountId: result.accountId,
            userEmail: result.userEmail,
          })
        } catch (err) {
          next(err)
        }
      })()
    }
  )

  router.post(
    '/workflow-approvals/pending/resolve',
    mcpHostHttpMetrics('mcp_host_workflow_approval_pending_resolve'),
    (req, res, next) => {
      void (async () => {
        try {
          const caller = requireMcpHostControlWorkflowCaller(req, res)
          if (!caller) return
          if (!requireMcpHostControlScope(caller, res, 'workflow:approval:resolve')) return
          const callerKey = getMcpHostCallerKey(caller.claims)
          if (!(await enforceMediumResolve(req, res, callerKey))) return

          const parsedIdentity = parseProviderIdentityFromBody(req.body)
          if (!parsedIdentity.ok) {
            return res.status(parsedIdentity.status).json({ error: parsedIdentity.error })
          }
          const body =
            req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {}
          const recipeName = typeof body.recipeName === 'string' ? body.recipeName.trim() : ''
          const result = await resolvePendingWorkflowApprovalDelivery({
            medium: parsedIdentity.identity.medium,
            providerUserId: parsedIdentity.identity.providerUserId,
            providerWorkspaceId: parsedIdentity.identity.providerWorkspaceId,
            providerChannelId: parsedIdentity.identity.providerChannelId,
            hostRef: callerKey,
            recipeName,
          })
          if (result.status === 'not_found') {
            return res.status(404).json({ error: 'pending_workflow_approval_not_found' })
          }
          if (result.status === 'ambiguous') {
            return res.status(409).json({ error: 'pending_workflow_approval_ambiguous' })
          }
          return res.status(200).json({ approvalRequestId: result.approvalRequestId })
        } catch (err) {
          if (
            err instanceof Error &&
            (err.message === 'unsupported_notification_medium' ||
              err.message === 'provider_channel_id_required' ||
              err.message === 'provider_user_id_required' ||
              err.message === 'provider_workspace_id_required' ||
              err.message === 'host_ref_required' ||
              err.message === 'recipe_name_required')
          ) {
            return res.status(400).json({ error: err.message })
          }
          next(err)
        }
      })()
    }
  )

  router.post(
    '/workflow-approvals/:id/provider-decision',
    mcpHostHttpMetrics('mcp_host_workflow_approval_provider_decision'),
    rateLimitMiddleware({
      bucketType: 'recipe_request',
      maxPerMinute: config.approvalRlRequestPerMin,
      getBucketKey: req => {
        const approvalId = String(req.params?.id || '').trim()
        return approvalId ? `provider-decision:${approvalId}` : null
      },
      onBackendUnavailable: 'process-memory',
    }),
    (req, res, next) => {
      void (async () => {
        try {
          const caller = requireMcpHostControlWorkflowCaller(req, res)
          if (!caller) return
          if (!requireMcpHostControlScope(caller, res, 'workflow:approval:decide')) return

          const approvalId = String(req.params?.id || '').trim()
          if (!UUID_RE.test(approvalId)) {
            return res.status(400).json({ error: 'Invalid approval id format' })
          }

          const { decision, note } = req.body ?? {}
          if (decision !== 'approve' && decision !== 'deny') {
            return res.status(400).json({ error: "decision must be 'approve' or 'deny'" })
          }
          const parsedIdentity = parseProviderIdentityFromBody(req.body, { requireEventId: true })
          if (!parsedIdentity.ok) {
            return res.status(parsedIdentity.status).json({ error: parsedIdentity.error })
          }
          if (note && String(note).length > 1000) {
            return res.status(400).json({ error: 'note exceeds maximum length of 1000 characters' })
          }
          const {
            medium,
            providerUserId,
            providerWorkspaceId,
            providerDirectoryUserId,
            serviceUrl,
            providerChannelId,
            providerChannelType,
            providerEventId,
            providerTarget,
          } = parsedIdentity.identity

          const result = await recordProviderApprovalDecision({
            approvalRequestId: approvalId,
            decision,
            caller: caller.claims,
            mediumIdentity: {
              medium,
              providerUserId,
              providerWorkspaceId,
              providerDirectoryUserId,
              providerChannelId,
              providerChannelType,
              providerTarget,
            },
            gateway,
            providerEventId: providerEventId ?? '',
            serviceUrl,
            note: note ? String(note) : null,
          })

          if (!result.ok) {
            return res.status(result.status).json({ error: result.error })
          }

          return res.status(200).json({
            success: true,
            duplicate: result.duplicate,
            ...(result.status ? { status: result.status } : {}),
            ...(result.run ? { run: result.run } : {}),
          })
        } catch (err) {
          next(err)
        }
      })()
    }
  )

  router.post(
    '/workflow-approvals/:id/cancel',
    mcpHostHttpMetrics('user_approval_requests_cancel'),
    requireMcpHostJwt,
    (req, res, next) => {
      void (async () => {
        try {
          const auth = req.mcpHostJwt!
          const callerKey = getMcpHostCallerKey(auth)
          /* v8 ignore next -- Express only reaches this route when :id exists. */
          const approvalId = String(req.params?.id || '').trim()
          if (!UUID_RE.test(approvalId)) {
            return res.status(400).json({ error: 'Invalid approval id format' })
          }

          const binding = await getApprovalRecipeBinding(approvalId)
          if (!binding) {
            return res.status(404).json({ error: 'not_found' })
          }
          if (!canAccessApprovalBinding(auth, binding)) {
            req.log?.info(
              {
                event: 'auth_denied',
                reason: 'binding_mismatch',
                route: 'user_approval_requests_cancel',
                approvalRequestId: approvalId,
                jti: auth.jti,
                sub: auth.sub,
                recipeNamespace: auth.recipeNamespace,
                recipeName: auth.recipeName,
              },
              'recipe binding mismatch on /cancel'
            )
            return res.status(403).json({ error: 'binding_mismatch' })
          }

          const result = await cancelRequest(
            approvalId,
            binding.recipeNamespace,
            binding.recipeName,
            {
              cancelledBy: callerKey,
              correlationId: req.correlationId ?? null,
            }
          )
          if (!result.ok) {
            const status = result.error === 'not_found' ? 404 : 409
            return res.status(status).json({ error: result.error })
          }

          req.log?.info(
            {
              event: 'approval_request_cancelled',
              approvalRequestId: approvalId,
              cancelledBy: callerKey,
              jti: auth.jti,
              sub: auth.sub,
              recipeNamespace: auth.recipeNamespace,
              recipeName: auth.recipeName,
            },
            'approval request cancelled'
          )
          return res.status(200).json({ status: 'cancelled' })
        } catch (err) {
          next(err)
        }
      })()
    }
  )

  return router
}

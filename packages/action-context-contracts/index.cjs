'use strict'

const { createHash } = require('node:crypto')

const ACTION_CONTEXT_VERSION = 2
const ACTION_OPERATION_SCOPE_PREFIX = 'action:'
const ACTION_TARGET_HASH_PREFIX = 'ath2_'
const ACTION_BEHAVIOR_HASH_PREFIX = 'bh2_'
const ACTION_AUTHORITY_CHECKPOINT_PATH = '/api/v1/internal/action-authority/checkpoint'
const HOST_EDGE_ASSERTION_HEADER = 'x-clerum-edge-assertion'
const HOST_EDGE_ASSERTION_AUDIENCE = 'evenfire-host-runtime-edge'
const HOST_EDGE_ASSERTION_JWT_TYPE = 'host-edge-assertion+jwt'
const HOST_EDGE_ASSERTION_CLAIM_TYPE = 'host_edge_assertion'
const HOST_EDGE_ASSERTION_MAX_TTL_SECONDS = 300
const HOST_EDGE_ASSERTION_MAX_IAT_SKEW_SECONDS = 5
const HOST_EDGE_ASSERTION_V1_CLAIM_KEYS = Object.freeze([
  'typ',
  'v',
  'iss',
  'aud',
  'sub',
  'host',
  'jti',
  'iat',
  'exp',
  'teamId',
  'scopes',
])
const HOST_EDGE_ASSERTION_V2_CLAIM_KEYS = Object.freeze([
  'typ',
  'v',
  'iss',
  'aud',
  'sub',
  'host',
  'jti',
  'iat',
  'exp',
  'operationId',
  'delegationJti',
  'sid',
  'sessionVersion',
  'accessPathId',
  'pathKind',
  'effectiveTeamId',
  'resource',
  'targetHash',
  'authorizationRevision',
  'behaviorBindingHash',
  'checkedAt',
])
// Scope a V1 edge assertion must list for each Host route that admits caller rpc-proxy. Each value
// is the scope rpc-proxy requires on every request it forwards to that Host route. A
// `POST /v1/runtime/messages` body that carries `approvalMode` also needs the scope of the
// approval-mode PATCH row, which the Host message handler checks. rpc-proxy and the Host both read
// their route scopes from this map.
const HOST_EDGE_RPC_PROXY_ROUTE_SCOPES = Object.freeze({
  'GET /v1/runtime/status': 'host:status:read',
  'GET /v1/runtime/activity': 'host:activity:read',
  'GET /v1/runtime/activity/stream': 'host:activity:read',
  'POST /v1/runtime/messages': 'host:message:invoke',
  'POST /v1/runtime/approvals/approve': 'host:approval:write',
  'POST /v1/runtime/approvals/deny': 'host:approval:write',
  'POST /v1/runtime/questions/answer': 'host:approval:write',
  'GET /v1/runtime/sessions/search': 'host:session:read',
  'GET /v1/runtime/sessions': 'host:session:read',
  'GET /v1/runtime/sessions/:agent/:chatId/messages': 'host:session:read',
  'GET /v1/runtime/sessions/:agent/:chatId/context-breakdown': 'host:session:read',
  'GET /v1/runtime/tasks/:taskId/result': 'host:message:invoke',
  'POST /v1/runtime/tasks/:taskId/cancel': 'host:message:invoke',
  'GET /v1/runtime/models': 'host:session:read',
  'POST /v1/runtime/model': 'host:model:write',
  'PATCH /v1/runtime/sessions/:agent/:chatId/name': 'host:session:write',
  'PATCH /v1/runtime/sessions/:agent/:chatId/approval-mode': 'host:approval:write',
  'GET /v1/runtime/tasks/:taskId/progress/stream': 'host:activity:read',
  'GET /v1/runtime/artifacts': 'host:task:read',
  'GET /v1/runtime/artifacts/:filename/download': 'host:task:read',
})
const ACTION_AUTHORITY_DESTINATION_KINDS = Object.freeze(['host', 'mcp_server'])
const MAX_TARGET_FIELDS = 12
const MAX_TARGET_VALUE_LENGTH = 1024
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/u
const TARGET_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9]{0,63}$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const NAMESPACED_REF_PATTERN =
  /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/
const DNS_COMPONENT_PATTERN = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/
const UUID_FIELDS = new Set([
  'approvalId',
  'approvalRequestId',
  'grantId',
  'messageId',
  'notificationId',
  'parentResourceId',
  'resourceId',
  'runId',
  'shareId',
  'uploadId',
])
const DNS_COMPONENT_FIELDS = new Set([
  'contextName',
  'contextNamespace',
  'recipeName',
  'recipeNamespace',
  'serverName',
  'serverNamespace',
  'sharedFileSystemName',
  'sharedFileSystemNamespace',
])
const BOOLEAN_FIELDS = new Set(['includeDescendants', 'inherit'])
const AUTHORIZATION_REVISION_PATTERN = /^ar1_[A-Za-z0-9_-]{43}$/
const ACCESS_PATH_ID_PATTERN = /^ap1_[A-Za-z0-9_-]{43}$/
const BEHAVIOR_BINDING_HASH_PATTERN = /^bh2_[A-Za-z0-9_-]{43}$/

// Host-route deterministic request validation shared by RPC Proxy admission
// preflight and MCP Host's independently enforced runtime boundary.
const MAX_SESSION_TITLE_CODE_POINTS = 120
const MAX_SESSION_TITLE_BYTES = 512

function normalizeSessionTitle(input) {
  return input
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .replace(/\p{C}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function validateSessionRenameTitle(value) {
  const rawTitle = typeof value === 'string' ? value : ''
  const title = normalizeSessionTitle(rawTitle)
  const exceedsCodePointLimit =
    title.length > MAX_SESSION_TITLE_CODE_POINTS * 2 ||
    Array.from(title).length > MAX_SESSION_TITLE_CODE_POINTS
  if (
    title.length === 0 ||
    exceedsCodePointLimit ||
    Buffer.byteLength(title, 'utf8') > MAX_SESSION_TITLE_BYTES
  ) {
    return Object.freeze({ ok: false, error: 'invalid title' })
  }
  return Object.freeze({ ok: true, title })
}

function validateHostModelSelectionRequest(value) {
  const body = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : ''
  const model = typeof body.model === 'string' ? body.model.trim() : ''
  if (!chatId) return Object.freeze({ ok: false, error: 'chatId is required' })
  if (!model) return Object.freeze({ ok: false, error: 'model is required' })
  if (
    body.expectedRevision !== undefined &&
    (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0)
  ) {
    return Object.freeze({ ok: false, error: 'expectedRevision must be a non-negative integer' })
  }
  return Object.freeze({
    ok: true,
    chatId,
    model,
    ...(body.expectedRevision === undefined ? {} : { expectedRevision: body.expectedRevision }),
  })
}

function validateHostApprovalRequestId(value) {
  if (!value) {
    return Object.freeze({ ok: false, error: 'Missing userId or requestId' })
  }
  return Object.freeze({ ok: true, requestId: value })
}

function edgeAssertionFailure(error) {
  return Object.freeze({ ok: false, error })
}

function isWholeSeconds(value) {
  return Number.isSafeInteger(value) && value > 0
}

// A clock in seconds stays below this bound until the year 5138. `Date.now()`, which is in
// milliseconds, has been above it since 1973, so a millisecond clock is refused.
const VERIFIER_CLOCK_MAX_SECONDS = 99_999_999_999

function isVerifierClockSeconds(value) {
  return isWholeSeconds(value) && value <= VERIFIER_CLOCK_MAX_SECONDS
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function sameJsonValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right)
}

/**
 * Checks the claims of a verified Host edge assertion. The signature, algorithm, header type,
 * issuer, audience and expiry are checked by the JWT verifier before this runs; this function
 * re-checks the registered claims it receives in the decoded payload, the exact key set of the
 * declared version, the lifetime bound, an `iat` no more than
 * HOST_EDGE_ASSERTION_MAX_IAT_SKEW_SECONDS ahead of the verifier clock, and the binding to the
 * request (`expected`).
 *
 * expected: { v, iss, host, sub } plus, for v 1, { teamId, requiredScope } and, for v 2, every
 * bound V2 claim (operationId ... checkedAt).
 * nowSeconds: the verifier clock in whole seconds since the epoch; required. A millisecond clock
 * such as Date.now() is refused.
 */
function validateHostEdgeAssertionClaims(payload, expected, nowSeconds) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return edgeAssertionFailure('payload must be an object')
  }
  if (!expected || (expected.v !== 1 && expected.v !== 2)) {
    return edgeAssertionFailure('expected version must be 1 or 2')
  }
  if (!isVerifierClockSeconds(nowSeconds)) {
    return edgeAssertionFailure('verifier clock must be whole seconds')
  }
  if (payload.v !== expected.v) return edgeAssertionFailure('version mismatch')
  const keys =
    expected.v === 1 ? HOST_EDGE_ASSERTION_V1_CLAIM_KEYS : HOST_EDGE_ASSERTION_V2_CLAIM_KEYS
  const payloadKeys = Object.keys(payload)
  if (payloadKeys.length !== keys.length || !keys.every(key => Object.hasOwn(payload, key))) {
    return edgeAssertionFailure('claim keys do not match the declared version')
  }
  if (payload.typ !== HOST_EDGE_ASSERTION_CLAIM_TYPE) return edgeAssertionFailure('typ mismatch')
  if (payload.aud !== HOST_EDGE_ASSERTION_AUDIENCE) return edgeAssertionFailure('aud mismatch')
  if (!isNonEmptyString(payload.iss) || payload.iss !== expected.iss) {
    return edgeAssertionFailure('iss mismatch')
  }
  if (!isNonEmptyString(payload.jti) || !UUID_PATTERN.test(payload.jti)) {
    return edgeAssertionFailure('jti must be a UUID')
  }
  if (!isWholeSeconds(payload.iat) || !isWholeSeconds(payload.exp)) {
    return edgeAssertionFailure('iat and exp must be whole seconds')
  }
  const lifetime = payload.exp - payload.iat
  if (lifetime < 1 || lifetime > HOST_EDGE_ASSERTION_MAX_TTL_SECONDS) {
    return edgeAssertionFailure('lifetime out of bounds')
  }
  if (payload.iat > nowSeconds + HOST_EDGE_ASSERTION_MAX_IAT_SKEW_SECONDS) {
    return edgeAssertionFailure('iat is in the future')
  }
  if (!isNonEmptyString(payload.host) || payload.host !== expected.host) {
    return edgeAssertionFailure('host mismatch')
  }
  if (!isNonEmptyString(payload.sub) || payload.sub !== expected.sub) {
    return edgeAssertionFailure('sub mismatch')
  }
  if (expected.v === 1) {
    if (payload.teamId !== null && typeof payload.teamId !== 'string') {
      return edgeAssertionFailure('teamId must be a string or null')
    }
    if (payload.teamId !== (expected.teamId ?? null)) return edgeAssertionFailure('teamId mismatch')
    if (
      !Array.isArray(payload.scopes) ||
      payload.scopes.length === 0 ||
      !payload.scopes.every(isNonEmptyString)
    ) {
      return edgeAssertionFailure('scopes must be a non-empty array of strings')
    }
    if (!isNonEmptyString(expected.requiredScope)) {
      return edgeAssertionFailure('expected requiredScope is missing')
    }
    if (!payload.scopes.includes(expected.requiredScope)) {
      return edgeAssertionFailure('route scope missing')
    }
    return Object.freeze({ ok: true })
  }
  for (const key of HOST_EDGE_ASSERTION_V2_CLAIM_KEYS.slice(9)) {
    if (!Object.hasOwn(expected, key)) return edgeAssertionFailure(`expected ${key} is missing`)
    if (!sameJsonValue(payload[key], expected[key])) return edgeAssertionFailure(`${key} mismatch`)
  }
  return Object.freeze({ ok: true })
}

function sessionsCursorScope(userSub, agent) {
  return createHash('sha256')
    .update(JSON.stringify([userSub, agent ?? null]))
    .digest('base64url')
    .slice(0, 24)
}

function decodeSessionsCursor(cursor, expectedScope) {
  if (!cursor) return null
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    const milliseconds = typeof parsed.updatedAt === 'string' ? Date.parse(parsed.updatedAt) : NaN
    if (
      parsed.version !== 1 ||
      typeof parsed.scope !== 'string' ||
      parsed.scope.length === 0 ||
      (expectedScope !== undefined && parsed.scope !== expectedScope) ||
      typeof parsed.updatedAt !== 'string' ||
      !Number.isFinite(milliseconds) ||
      new Date(milliseconds).toISOString() !== parsed.updatedAt ||
      typeof parsed.key !== 'string' ||
      parsed.key.length === 0
    ) {
      return null
    }
    return Object.freeze({
      version: 1,
      scope: parsed.scope,
      updatedAt: parsed.updatedAt,
      key: parsed.key,
    })
  } catch {
    return null
  }
}

function encodeSessionsCursor(updatedAt, key, scope = 'unscoped') {
  return Buffer.from(JSON.stringify({ version: 1, scope, updatedAt, key }), 'utf8').toString(
    'base64url'
  )
}

function validateHostActivityLimit(value) {
  const limit = Number(value || '50')
  if (!Number.isFinite(limit) || limit <= 0) {
    return Object.freeze({ ok: false, error: 'limit must be a positive number' })
  }
  return Object.freeze({ ok: true, limit })
}

const ACCESS_RESOURCE_TYPES = Object.freeze([
  'user',
  'team',
  'host',
  'context',
  'mcp_server',
  'workflow_recipe',
  'workflow_run',
  'workflow_artifact',
  'workflow_approval',
  'gfs_resource',
  'shared_filesystem',
  'sandbox_app',
  'chat',
  'runtime_session',
  'notification',
])
const accessResourceTypes = new Set(ACCESS_RESOURCE_TYPES)

// This is the one wire-level operation identifier source. Control API's
// exhaustive policy registry is checked bijectively against it at module load.
const ACTION_OPERATION_IDS = Object.freeze([
  'host.status.read',
  'host.health.read',
  'host.wake',
  'host.manage',
  'mcp.catalog.read',
  'mcp.invoke',
  'mcp.tools.read',
  'context.use',
  'context.manage',
  'chat.read',
  'chat.message.invoke',
  'task.read',
  'task.manage',
  'model.read',
  'model.select',
  'session.read',
  'session.manage',
  'host.activity.read',
  'host.activity.read_all',
  'workflow.read',
  'workflow.trigger',
  'workflow.run.manage',
  'workflow.artifact.list',
  'workflow.artifact.read',
  'workflow.artifact.delete',
  'workflow.approval.decide',
  'workflow.approval.consume',
  'gfs.read',
  'gfs.write',
  'gfs.delete',
  'gfs.manage_acl',
  'gfs.share',
  'shared_filesystem.read',
  'shared_filesystem.write',
  'sandbox.catalog.read',
  'sandbox.open',
  'sandbox.reconnect',
  'sandbox.oauth.vend',
  'sandbox.oauth.disconnect',
  'remote_desktop.status',
  'remote_desktop.open',
  'remote_desktop.reconnect',
  'notification.read',
])

const operationIds = new Set(ACTION_OPERATION_IDS)
const ACTION_OPERATION_SCOPES = Object.freeze(
  ACTION_OPERATION_IDS.map(operationId => `${ACTION_OPERATION_SCOPE_PREFIX}${operationId}`)
)

class ActionTargetWireError extends Error {
  constructor() {
    super('action_target_invalid')
    this.name = 'ActionTargetWireError'
    this.code = 'invalid'
  }
}

class ActionOperationTargetError extends Error {
  constructor(code) {
    super(`Action operation target ${code}`)
    this.name = 'ActionOperationTargetError'
    this.code = code
  }
}

function isActionOperationId(value) {
  return typeof value === 'string' && operationIds.has(value)
}

function requireActionOperationId(value) {
  if (!isActionOperationId(value)) throw new Error('action_operation_unknown')
  return value
}

function actionOperationScope(operationId) {
  return `${ACTION_OPERATION_SCOPE_PREFIX}${requireActionOperationId(operationId)}`
}

function parseActionOperationScope(value) {
  if (typeof value !== 'string' || !value.startsWith(ACTION_OPERATION_SCOPE_PREFIX)) return null
  const operationId = value.slice(ACTION_OPERATION_SCOPE_PREFIX.length)
  if (!isActionOperationId(operationId) || value !== actionOperationScope(operationId)) return null
  return operationId
}

function parseActionOperationScopes(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > ACTION_OPERATION_IDS.length) {
    throw new Error('action_operation_scopes_invalid')
  }
  const scopes = []
  const parsedOperationIds = []
  const seen = new Set()
  for (const raw of value) {
    const operationId = parseActionOperationScope(raw)
    if (!operationId || seen.has(operationId)) throw new Error('action_operation_scopes_invalid')
    seen.add(operationId)
    scopes.push(actionOperationScope(operationId))
    parsedOperationIds.push(operationId)
  }
  return Object.freeze({
    scopes: Object.freeze(scopes),
    operationIds: Object.freeze(parsedOperationIds),
  })
}

function canonicalActionTarget(value) {
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ActionTargetWireError()
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) throw new ActionTargetWireError()
  const entries = Object.entries(value)
  if (entries.length > MAX_TARGET_FIELDS) throw new ActionTargetWireError()
  const canonical = Object.create(null)
  for (const [key, raw] of entries.sort(([left], [right]) => left.localeCompare(right))) {
    if (!TARGET_KEY_PATTERN.test(key) || typeof raw !== 'string') throw new ActionTargetWireError()
    const normalized = raw.trim()
    if (
      !normalized ||
      normalized.length > MAX_TARGET_VALUE_LENGTH ||
      CONTROL_CHARACTER_PATTERN.test(normalized)
    ) {
      throw new ActionTargetWireError()
    }
    canonical[key] = normalized
  }
  return Object.freeze(canonical)
}

function canonicalActionTargetJson(value) {
  return JSON.stringify(canonicalActionTarget(value))
}

function hashActionTarget(value) {
  return (
    ACTION_TARGET_HASH_PREFIX +
    createHash('sha256').update(canonicalActionTargetJson(value), 'utf8').digest('base64url')
  )
}

const BEHAVIOR_DIMENSION_KEYS = Object.freeze([
  'budget',
  'credentialPolicy',
  'approvalPolicy',
  'filesystemScope',
  'runtime',
  'providerModelPolicy',
  'audit',
])

function canonicalBehaviorDimension(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('behavior_dimension_invalid')
  }
  if (value.state === 'unknown' && Object.keys(value).length === 1) return ['unknown']
  if (
    value.state === 'known' &&
    Object.keys(value).length === 2 &&
    (value.value === null ||
      (typeof value.value === 'string' &&
        value.value.length <= 4096 &&
        !CONTROL_CHARACTER_PATTERN.test(value.value)))
  ) {
    return ['known', value.value]
  }
  throw new Error('behavior_dimension_invalid')
}

function canonicalActionBehaviorBinding(input) {
  if (
    !input ||
    typeof input !== 'object' ||
    typeof input.accessPathId !== 'string' ||
    !/^ap1_[A-Za-z0-9_-]{43}$/.test(input.accessPathId) ||
    typeof input.authorizationRevision !== 'string' ||
    !/^ar1_[A-Za-z0-9_-]{43}$/.test(input.authorizationRevision) ||
    !input.behavior ||
    typeof input.behavior !== 'object' ||
    !Array.isArray(input.behavior.capabilities)
  ) {
    throw new Error('behavior_binding_invalid')
  }
  const capabilities = []
  for (const capability of input.behavior.capabilities) {
    if (
      typeof capability !== 'string' ||
      !capability ||
      capability.length > 128 ||
      CONTROL_CHARACTER_PATTERN.test(capability)
    ) {
      throw new Error('behavior_binding_invalid')
    }
    capabilities.push(capability)
  }
  const canonicalCapabilities = [...new Set(capabilities)].sort()
  const dimensions = BEHAVIOR_DIMENSION_KEYS.map(key =>
    canonicalBehaviorDimension(input.behavior[key])
  )
  return JSON.stringify([
    'action_behavior_binding_v2',
    input.accessPathId,
    input.authorizationRevision,
    canonicalCapabilities,
    dimensions,
  ])
}

function actionBehaviorBindingHash(input) {
  return (
    ACTION_BEHAVIOR_HASH_PREFIX +
    createHash('sha256').update(canonicalActionBehaviorBinding(input), 'utf8').digest('base64url')
  )
}

class ActionAuthorityCheckpointWireError extends Error {
  constructor() {
    super('action_authority_checkpoint_invalid')
    this.name = 'ActionAuthorityCheckpointWireError'
    this.code = 'invalid'
  }
}

function hasExactKeys(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const actual = Object.keys(value).sort()
  const canonicalExpected = [...expected].sort()
  return (
    actual.length === canonicalExpected.length &&
    actual.every((key, index) => key === canonicalExpected[index])
  )
}

function checkpointString(value, maximum = 512) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maximum &&
    !CONTROL_CHARACTER_PATTERN.test(value)
  )
}

function validateCheckpointTimestamp(value) {
  return checkpointString(value, 64) && Number.isFinite(Date.parse(value))
}

function isCompactJws(value) {
  return (
    typeof value === 'string' &&
    value.length <= 8192 &&
    /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)
  )
}

function isHostMessageAdmissionReceipt(value) {
  return isCompactJws(value)
}

function validateHostMessageAdmissionContext(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !hasExactKeys(
      value,
      value.receipt === undefined
        ? ['sendNonce', 'delegationExpiresAt']
        : ['sendNonce', 'delegationExpiresAt', 'receipt']
    ) ||
    typeof value.sendNonce !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(value.sendNonce) ||
    !Number.isSafeInteger(value.delegationExpiresAt) ||
    value.delegationExpiresAt < 1 ||
    (value.receipt !== undefined && !isHostMessageAdmissionReceipt(value.receipt))
  ) {
    throw new ActionAuthorityCheckpointWireError()
  }
  return Object.freeze({
    sendNonce: value.sendNonce,
    delegationExpiresAt: value.delegationExpiresAt,
    ...(value.receipt !== undefined ? { receipt: value.receipt } : {}),
  })
}

function createMessageRetryHostWakeRequest(sourceBinding) {
  if (
    !sourceBinding ||
    sourceBinding.operationId !== 'chat.message.invoke' ||
    Object.hasOwn(sourceBinding, 'hostMessageAdmission') ||
    !sourceBinding.target ||
    typeof sourceBinding.target.hostRef !== 'string' ||
    !sourceBinding.target.hostRef
  ) {
    throw new ActionAuthorityCheckpointWireError()
  }
  return Object.freeze({ sourceBinding, wakeReason: 'message_retry' })
}

function validateActionAuthorityHostWakeRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ActionAuthorityCheckpointWireError()
  }
  if (hasExactKeys(value, ['binding', 'wakeReason'])) {
    if (
      typeof value.wakeReason !== 'string' ||
      !['explicit', 'message_retry', 'task_retry', 'session_retry'].includes(value.wakeReason)
    ) {
      throw new ActionAuthorityCheckpointWireError()
    }
    return Object.freeze({ kind: 'direct', binding: value.binding, wakeReason: value.wakeReason })
  }
  if (
    hasExactKeys(value, ['sourceBinding', 'wakeReason']) &&
    value.wakeReason === 'message_retry'
  ) {
    const sourceBinding = value.sourceBinding
    if (
      !sourceBinding ||
      typeof sourceBinding !== 'object' ||
      Array.isArray(sourceBinding) ||
      sourceBinding.operationId !== 'chat.message.invoke' ||
      Object.hasOwn(sourceBinding, 'hostMessageAdmission')
    ) {
      throw new ActionAuthorityCheckpointWireError()
    }
    return Object.freeze({ kind: 'message_retry', sourceBinding, wakeReason: 'message_retry' })
  }
  throw new ActionAuthorityCheckpointWireError()
}

function deriveMessageRetryHostWakeCheckpoint(sourceBinding, canonicalHostRef) {
  if (
    !sourceBinding ||
    sourceBinding.operationId !== 'chat.message.invoke' ||
    Object.hasOwn(sourceBinding, 'hostMessageAdmission') ||
    !sourceBinding.target ||
    sourceBinding.target.hostRef !== canonicalHostRef
  ) {
    throw new ActionAuthorityCheckpointWireError()
  }
  const target = canonicalActionTarget({
    hostRef: canonicalHostRef,
    wakeReason: 'message_retry',
  })
  const targetHash = hashActionTarget(target)
  return Object.freeze({
    ...sourceBinding,
    operationId: 'host.wake',
    target,
    targetHash,
    domain: Object.freeze({ ...sourceBinding.domain, targetHash }),
  })
}

function validateSelectedPathBehavior(value) {
  if (!hasExactKeys(value, BEHAVIOR_DIMENSION_KEYS)) return false
  try {
    for (const key of BEHAVIOR_DIMENSION_KEYS) canonicalBehaviorDimension(value[key])
    return true
  } catch {
    return false
  }
}

function validateCheckpointDestination(value) {
  if (value === null) return null
  if (!hasExactKeys(value, ['kind', 'ref', 'url'])) throw new ActionAuthorityCheckpointWireError()
  if (!ACTION_AUTHORITY_DESTINATION_KINDS.includes(value.kind)) {
    throw new ActionAuthorityCheckpointWireError()
  }
  if (
    !checkpointString(value.ref, 507) ||
    !NAMESPACED_REF_PATTERN.test(value.ref) ||
    !checkpointString(value.url, 2048)
  ) {
    throw new ActionAuthorityCheckpointWireError()
  }
  let url
  try {
    url = new URL(value.url)
  } catch {
    throw new ActionAuthorityCheckpointWireError()
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new ActionAuthorityCheckpointWireError()
  }
  return Object.freeze({ kind: value.kind, ref: value.ref, url: value.url })
}

function validateActionAuthorityCheckpointResponse(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 2) {
    throw new ActionAuthorityCheckpointWireError()
  }
  if (value.status === 'allowed') {
    if (
      !hasExactKeys(
        value,
        [
          'version',
          'status',
          'authorizationRevision',
          'behaviorBindingHash',
          'behavior',
          'checkedAt',
          'validUntil',
          'attribution',
          'destination',
        ].concat(
          value.hostMessageAdmissionReceipt === undefined ? [] : ['hostMessageAdmissionReceipt'],
          value.hostEdgeAssertion === undefined ? [] : ['hostEdgeAssertion']
        )
      ) ||
      !AUTHORIZATION_REVISION_PATTERN.test(value.authorizationRevision) ||
      !BEHAVIOR_BINDING_HASH_PATTERN.test(value.behaviorBindingHash) ||
      !validateSelectedPathBehavior(value.behavior) ||
      !validateCheckpointTimestamp(value.checkedAt) ||
      (value.validUntil !== null && !validateCheckpointTimestamp(value.validUntil)) ||
      (value.hostMessageAdmissionReceipt !== undefined &&
        !isHostMessageAdmissionReceipt(value.hostMessageAdmissionReceipt)) ||
      (value.hostEdgeAssertion !== undefined &&
        (!isCompactJws(value.hostEdgeAssertion) ||
          !value.destination ||
          value.destination.kind !== 'host')) ||
      (value.validUntil !== null && Date.parse(value.validUntil) < Date.parse(value.checkedAt)) ||
      !hasExactKeys(value.attribution, [
        'userId',
        'sid',
        'sessionVersion',
        'accessPathId',
        'pathKind',
        'effectiveTeamId',
      ]) ||
      !UUID_PATTERN.test(value.attribution.userId) ||
      !UUID_PATTERN.test(value.attribution.sid) ||
      !Number.isSafeInteger(value.attribution.sessionVersion) ||
      value.attribution.sessionVersion < 1 ||
      !ACCESS_PATH_ID_PATTERN.test(value.attribution.accessPathId) ||
      (value.attribution.pathKind !== 'direct' && value.attribution.pathKind !== 'team') ||
      (value.attribution.effectiveTeamId !== null &&
        !UUID_PATTERN.test(value.attribution.effectiveTeamId)) ||
      (value.attribution.pathKind === 'direct' && value.attribution.effectiveTeamId !== null) ||
      (value.attribution.pathKind === 'team' && value.attribution.effectiveTeamId === null)
    ) {
      throw new ActionAuthorityCheckpointWireError()
    }
    const destination = validateCheckpointDestination(value.destination)
    return Object.freeze({
      ...value,
      behavior: Object.freeze(value.behavior),
      attribution: Object.freeze(value.attribution),
      destination,
    })
  }
  const exactOutcomes = {
    denied: { keys: ['version', 'status', 'code'], code: 'forbidden' },
    not_found: { keys: ['version', 'status', 'code'], code: 'not_found' },
    invalid_binding: { keys: ['version', 'status', 'code'], code: 'invalid_binding' },
    access_path_stale: {
      keys: ['version', 'status', 'code', 'currentAuthorizationRevision'],
      code: 'access_path_stale',
    },
    authority_unavailable: {
      keys: ['version', 'status', 'code', 'retryable'],
      code: 'authority_unavailable',
    },
  }
  const expected = exactOutcomes[value.status]
  if (
    !expected ||
    !hasExactKeys(value, expected.keys) ||
    value.code !== expected.code ||
    (value.status === 'access_path_stale' &&
      !AUTHORIZATION_REVISION_PATTERN.test(value.currentAuthorizationRevision)) ||
    (value.status === 'authority_unavailable' && value.retryable !== true)
  ) {
    throw new ActionAuthorityCheckpointWireError()
  }
  return Object.freeze({ ...value })
}

function validateHostMessageAdmissionFailureResponse(value) {
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.error === 'Too Many Requests' &&
    hasExactKeys(value, ['error', 'retryAfterSeconds']) &&
    Number.isSafeInteger(value.retryAfterSeconds) &&
    value.retryAfterSeconds > 0
  ) {
    return Object.freeze({
      error: 'Too Many Requests',
      retryAfterSeconds: value.retryAfterSeconds,
    })
  }
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.error === 'host_message_admission_unavailable' &&
    hasExactKeys(value, ['error'])
  ) {
    return Object.freeze({ error: 'host_message_admission_unavailable' })
  }
  throw new ActionAuthorityCheckpointWireError()
}

function validateHostRpcAdmissionFailureResponse(value) {
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.error === 'Too Many Requests' &&
    hasExactKeys(value, ['error', 'retryAfterSeconds']) &&
    Number.isSafeInteger(value.retryAfterSeconds) &&
    value.retryAfterSeconds > 0
  ) {
    return Object.freeze({ error: 'Too Many Requests', retryAfterSeconds: value.retryAfterSeconds })
  }
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.error === 'host_rpc_admission_unavailable' &&
    hasExactKeys(value, ['error'])
  ) {
    return Object.freeze({ error: 'host_rpc_admission_unavailable' })
  }
  throw new ActionAuthorityCheckpointWireError()
}

function boundedResourceText(value, code, maximum) {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (!normalized || normalized.length > maximum || CONTROL_CHARACTER_PATTERN.test(normalized)) {
    throw new Error(code)
  }
  return normalized
}

function isAccessResourceType(value) {
  return typeof value === 'string' && accessResourceTypes.has(value)
}

function requireAccessResourceType(value) {
  if (!isAccessResourceType(value)) throw new Error('resource_type_invalid')
  return value
}

function validateLogicalResourceId(type, logicalId) {
  if (
    ['user', 'team', 'workflow_run', 'workflow_approval', 'gfs_resource', 'notification'].includes(
      type
    )
  ) {
    if (!UUID_PATTERN.test(logicalId)) throw new Error('resource_logical_id_invalid')
    return
  }
  if (
    [
      'host',
      'context',
      'mcp_server',
      'workflow_recipe',
      'shared_filesystem',
      'sandbox_app',
    ].includes(type) &&
    (!NAMESPACED_REF_PATTERN.test(logicalId) || logicalId.length > 507)
  ) {
    throw new Error('resource_logical_id_invalid')
  }
}

function canonicalResourceIdentity(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('resource_invalid')
  }
  const environmentId = boundedResourceText(input.environmentId, 'environment_id_invalid', 512)
  const type = requireAccessResourceType(input.type)
  const logicalId = boundedResourceText(input.logicalId, 'resource_logical_id_invalid', 1024)
  validateLogicalResourceId(type, logicalId)
  const displayName =
    input.displayName === undefined
      ? logicalId
      : boundedResourceText(input.displayName, 'resource_display_name_invalid', 512)
  const providerUid =
    input.providerUid === undefined || input.providerUid === null
      ? undefined
      : boundedResourceText(input.providerUid, 'resource_provider_uid_invalid', 256)
  return Object.freeze({
    environmentId,
    type,
    canonicalId: `${type}:${logicalId}`,
    logicalId,
    displayName,
    ...(providerUid ? { providerUid } : {}),
  })
}

function validateCanonicalResourceIdentity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('resource_invalid')
  }
  const allowed = new Set([
    'environmentId',
    'type',
    'canonicalId',
    'logicalId',
    'displayName',
    'providerUid',
  ])
  if (Object.keys(value).some(key => !allowed.has(key))) throw new Error('resource_invalid')
  const canonical = canonicalResourceIdentity(value)
  if (
    value.canonicalId !== canonical.canonicalId ||
    value.environmentId !== canonical.environmentId ||
    value.logicalId !== canonical.logicalId ||
    value.displayName !== canonical.displayName ||
    value.type !== canonical.type ||
    (value.providerUid ?? undefined) !== canonical.providerUid
  ) {
    throw new Error('resource_noncanonical')
  }
  return canonical
}

function targetSchema(required, optional = [], enums = {}, resourceBinding, mode = 'object') {
  return Object.freeze({
    mode,
    required: Object.freeze([...required]),
    optional: Object.freeze([...optional]),
    enums: Object.freeze(
      Object.fromEntries(
        Object.entries(enums).map(([field, values]) => [field, Object.freeze([...values])])
      )
    ),
    ...(resourceBinding ? { resourceBinding: Object.freeze(resourceBinding) } : {}),
  })
}

const noTarget = targetSchema([], [], {}, undefined, 'none')
const hostBinding = Object.freeze({ mode: 'field', field: 'hostRef' })
const recipeBinding = Object.freeze({
  mode: 'namespaced_fields',
  namespaceField: 'recipeNamespace',
  nameField: 'recipeName',
})

const wireDefinitions = []
function targets(operationIdsForSchema, resourceTypes, schema) {
  for (const operationId of operationIdsForSchema) {
    wireDefinitions.push(
      Object.freeze({
        operationId: requireActionOperationId(operationId),
        resourceTypes: Object.freeze([...resourceTypes]),
        targetSchema: schema,
      })
    )
  }
}

targets(
  [
    'host.status.read',
    'host.health.read',
    'remote_desktop.status',
    'remote_desktop.open',
    'remote_desktop.reconnect',
  ],
  ['host'],
  targetSchema(['hostRef'], [], {}, hostBinding)
)
targets(
  ['host.wake'],
  ['host'],
  targetSchema(
    ['hostRef', 'wakeReason'],
    [],
    { wakeReason: ['explicit', 'message_retry', 'task_retry', 'session_retry'] },
    hostBinding
  )
)
targets(['host.manage'], ['host'], targetSchema(['hostRef', 'action'], [], {}, hostBinding))
targets(['mcp.catalog.read'], ['mcp_server'], noTarget)
targets(
  ['mcp.invoke'],
  ['mcp_server'],
  targetSchema(
    ['serverNamespace', 'serverName', 'toolName'],
    [],
    {},
    { mode: 'namespaced_fields', namespaceField: 'serverNamespace', nameField: 'serverName' }
  )
)
targets(
  ['mcp.tools.read'],
  ['mcp_server'],
  targetSchema(
    ['serverNamespace', 'serverName'],
    [],
    {},
    { mode: 'namespaced_fields', namespaceField: 'serverNamespace', nameField: 'serverName' }
  )
)
targets(
  ['context.use', 'context.manage'],
  ['context'],
  targetSchema(
    ['contextNamespace', 'contextName', 'action'],
    ['relatedResourceType', 'relatedResourceId'],
    {},
    { mode: 'namespaced_fields', namespaceField: 'contextNamespace', nameField: 'contextName' }
  )
)
targets(['chat.read'], ['chat'], targetSchema(['hostRef', 'agent', 'chatId']))
targets(
  ['chat.message.invoke'],
  ['host'],
  targetSchema(
    ['hostRef', 'channelType', 'channelId', 'messageId'],
    [],
    { channelType: ['rpc'] },
    hostBinding
  )
)
targets(['task.read'], ['runtime_session'], targetSchema(['hostRef', 'taskId'], ['artifactName']))
targets(
  ['task.manage'],
  ['runtime_session'],
  targetSchema(['hostRef', 'taskId', 'action'], ['approvalRequestId'], {
    action: ['cancel', 'approve', 'deny', 'answer'],
  })
)
targets(['model.read'], ['runtime_session'], targetSchema(['hostRef', 'agent', 'chatId']))
targets(
  ['model.select'],
  ['runtime_session'],
  targetSchema(['hostRef', 'agent', 'chatId', 'provider', 'model'])
)
targets(['session.read'], ['runtime_session'], targetSchema(['hostRef'], ['agent', 'chatId']))
targets(
  ['session.manage'],
  ['runtime_session'],
  targetSchema(['hostRef', 'agent', 'chatId', 'action'])
)
targets(
  ['host.activity.read'],
  ['host'],
  targetSchema(['hostRef', 'visibility'], [], { visibility: ['caller_path'] }, hostBinding)
)
targets(
  ['host.activity.read_all'],
  ['host'],
  targetSchema(['hostRef', 'visibility'], [], { visibility: ['host_all'] }, hostBinding)
)
targets(
  ['workflow.read'],
  ['workflow_recipe', 'workflow_run'],
  targetSchema(['recipeNamespace', 'recipeName'], ['runId'])
)
targets(
  ['workflow.trigger'],
  ['workflow_recipe'],
  targetSchema(['recipeNamespace', 'recipeName'], [], {}, recipeBinding)
)
targets(
  ['workflow.run.manage'],
  ['workflow_run'],
  targetSchema(
    ['runId', 'action'],
    [],
    { action: ['cancel', 'resume', 'retry'] },
    { mode: 'field', field: 'runId' }
  )
)
targets(
  ['workflow.artifact.list'],
  ['workflow_run'],
  targetSchema(['runId'], [], {}, { mode: 'field', field: 'runId' })
)
targets(
  ['workflow.artifact.read', 'workflow.artifact.delete'],
  ['workflow_artifact'],
  targetSchema(['runId', 'artifactName'])
)
targets(
  ['workflow.approval.decide'],
  ['workflow_approval'],
  targetSchema(
    ['approvalId', 'decision'],
    [],
    { decision: ['approve', 'deny'] },
    { mode: 'field', field: 'approvalId' }
  )
)
targets(
  ['workflow.approval.consume'],
  ['workflow_approval'],
  targetSchema(
    ['approvalId', 'decision', 'recipeNamespace', 'recipeName'],
    [],
    { decision: ['approve'] },
    { mode: 'field', field: 'approvalId' }
  )
)
targets(
  ['gfs.read'],
  ['gfs_resource'],
  targetSchema(
    ['drive', 'resourceId'],
    ['canonicalPath'],
    {},
    { mode: 'field', field: 'resourceId' }
  )
)
targets(
  ['gfs.write'],
  ['gfs_resource'],
  targetSchema(
    ['drive', 'resourceId', 'action'],
    ['parentResourceId', 'canonicalPath', 'uploadId'],
    { action: ['create', 'update', 'upload', 'upload_part', 'finalize', 'copy', 'move'] },
    { mode: 'field', field: 'resourceId' }
  )
)
targets(
  ['gfs.delete'],
  ['gfs_resource'],
  targetSchema(['drive', 'resourceId'], [], {}, { mode: 'field', field: 'resourceId' })
)
targets(
  ['gfs.manage_acl'],
  ['gfs_resource'],
  targetSchema(
    ['drive', 'resourceId', 'action', 'subjectKey', 'permissions', 'inherit'],
    [],
    { action: ['grant', 'revoke'] },
    { mode: 'field', field: 'resourceId' }
  )
)
targets(
  ['gfs.share'],
  ['gfs_resource'],
  targetSchema(
    ['drive', 'resourceId', 'action'],
    ['shareId', 'permissions', 'includeDescendants'],
    { action: ['create', 'revoke'] },
    { mode: 'field', field: 'resourceId' }
  )
)
targets(
  ['shared_filesystem.read'],
  ['shared_filesystem'],
  targetSchema(
    [
      'sharedFileSystemNamespace',
      'sharedFileSystemName',
      'relationshipInstanceId',
      'canonicalRelativePath',
    ],
    [],
    {},
    {
      mode: 'namespaced_fields',
      namespaceField: 'sharedFileSystemNamespace',
      nameField: 'sharedFileSystemName',
    }
  )
)
targets(
  ['shared_filesystem.write'],
  ['shared_filesystem'],
  targetSchema(
    [
      'sharedFileSystemNamespace',
      'sharedFileSystemName',
      'relationshipInstanceId',
      'action',
      'canonicalRelativePath',
    ],
    ['destinationPath'],
    { action: ['upload', 'replace', 'mkdir', 'move', 'delete'] },
    {
      mode: 'namespaced_fields',
      namespaceField: 'sharedFileSystemNamespace',
      nameField: 'sharedFileSystemName',
    }
  )
)
targets(['sandbox.catalog.read'], ['sandbox_app'], noTarget)
targets(
  ['sandbox.open', 'sandbox.reconnect'],
  ['sandbox_app'],
  targetSchema(['recipeNamespace', 'recipeName'], [], {}, recipeBinding)
)
targets(
  ['sandbox.oauth.vend'],
  ['sandbox_app'],
  targetSchema(['recipeNamespace', 'recipeName', 'oauthClientId'], [], {}, recipeBinding)
)
targets(
  ['sandbox.oauth.disconnect'],
  ['sandbox_app'],
  targetSchema(['recipeNamespace', 'recipeName', 'oauthClientId'], [], {}, recipeBinding)
)
targets(
  ['notification.read'],
  ['notification'],
  targetSchema([], ['notificationId'], {}, undefined, 'optional_object')
)

const wireRegistry = new Map(
  wireDefinitions.map(definition => [definition.operationId, definition])
)
if (
  wireRegistry.size !== ACTION_OPERATION_IDS.length ||
  ACTION_OPERATION_IDS.some(operationId => !wireRegistry.has(operationId))
) {
  throw new Error('action_operation_wire_registry_incomplete')
}

const ACTION_OPERATION_WIRE_DEFINITIONS = Object.freeze(
  ACTION_OPERATION_IDS.map(operationId => wireRegistry.get(operationId))
)

function getActionOperationWireDefinition(operationId) {
  const definition = wireRegistry.get(requireActionOperationId(operationId))
  if (!definition) throw new Error('action_operation_unknown')
  return definition
}

function validateOperationField(field, value) {
  if (UUID_FIELDS.has(field) && !UUID_PATTERN.test(value)) {
    throw new ActionOperationTargetError('invalid')
  }
  if (field === 'hostRef' && !NAMESPACED_REF_PATTERN.test(value)) {
    throw new ActionOperationTargetError('invalid')
  }
  if (DNS_COMPONENT_FIELDS.has(field) && !DNS_COMPONENT_PATTERN.test(value)) {
    throw new ActionOperationTargetError('invalid')
  }
  if (BOOLEAN_FIELDS.has(field) && value !== 'true' && value !== 'false') {
    throw new ActionOperationTargetError('invalid')
  }
}

function validateActionOperationTarget(input) {
  const definition = getActionOperationWireDefinition(input.operationId)
  if (
    !input.resource ||
    typeof input.resource !== 'object' ||
    typeof input.resource.type !== 'string' ||
    typeof input.resource.logicalId !== 'string' ||
    !definition.resourceTypes.includes(input.resource.type)
  ) {
    throw new ActionOperationTargetError('resource_mismatch')
  }
  const schema = definition.targetSchema
  if (schema.mode === 'none') {
    if (input.operationTarget !== undefined && input.operationTarget !== null) {
      throw new ActionOperationTargetError('unsupported')
    }
    return null
  }
  if (input.operationTarget === undefined || input.operationTarget === null) {
    if (schema.mode === 'optional_object') return null
    throw new ActionOperationTargetError('missing')
  }
  let target
  try {
    target = canonicalActionTarget(input.operationTarget)
  } catch {
    throw new ActionOperationTargetError('invalid')
  }
  if (!target) throw new ActionOperationTargetError('missing')
  const allowed = new Set([...schema.required, ...schema.optional])
  if (
    schema.required.some(field => !(field in target)) ||
    Object.keys(target).some(field => !allowed.has(field))
  ) {
    throw new ActionOperationTargetError('invalid')
  }
  for (const [field, value] of Object.entries(target)) {
    validateOperationField(field, value)
    const accepted = schema.enums[field]
    if (accepted && !accepted.includes(value)) throw new ActionOperationTargetError('invalid')
  }
  const binding = schema.resourceBinding
  if (binding) {
    const identity =
      binding.mode === 'field'
        ? target[binding.field]
        : `${target[binding.namespaceField]}/${target[binding.nameField]}`
    if (identity !== input.resource.logicalId) {
      throw new ActionOperationTargetError('resource_mismatch')
    }
  }
  return target
}

function boundedMcpComponent(value) {
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (
    !normalized ||
    normalized.length > 253 ||
    !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(normalized)
  ) {
    return null
  }
  return normalized
}

function classifyMcpCallerOperation(input) {
  const serverNamespace = boundedMcpComponent(input && input.serverNamespace)
  const serverName = boundedMcpComponent(input && input.serverName)
  if (!serverNamespace || !serverName || typeof input.method !== 'string') {
    return Object.freeze({ status: 'denied', code: 'invalid_mcp_request' })
  }
  if (input.method === 'initialize' || input.method === 'notifications/initialized') {
    return Object.freeze({ status: 'denied', code: 'internal_protocol_method' })
  }
  if (input.method === 'tools/list') {
    return Object.freeze({
      status: 'classified',
      operationId: 'mcp.tools.read',
      target: Object.freeze({ serverName, serverNamespace }),
    })
  }
  if (input.method === 'tools/call') {
    const params = input.params
    const toolName =
      params &&
      typeof params === 'object' &&
      !Array.isArray(params) &&
      typeof params.name === 'string'
        ? params.name.trim()
        : ''
    if (
      !toolName ||
      toolName.length > MAX_TARGET_VALUE_LENGTH ||
      CONTROL_CHARACTER_PATTERN.test(toolName)
    ) {
      return Object.freeze({ status: 'denied', code: 'invalid_mcp_request' })
    }
    return Object.freeze({
      status: 'classified',
      operationId: 'mcp.invoke',
      target: Object.freeze({ serverName, serverNamespace, toolName }),
    })
  }
  return Object.freeze({ status: 'denied', code: 'unclassified_mcp_method' })
}

module.exports = {
  ACTION_CONTEXT_VERSION,
  ACTION_AUTHORITY_CHECKPOINT_PATH,
  HOST_EDGE_ASSERTION_HEADER,
  HOST_EDGE_ASSERTION_AUDIENCE,
  HOST_EDGE_ASSERTION_JWT_TYPE,
  HOST_EDGE_ASSERTION_CLAIM_TYPE,
  HOST_EDGE_ASSERTION_MAX_TTL_SECONDS,
  HOST_EDGE_ASSERTION_MAX_IAT_SKEW_SECONDS,
  HOST_EDGE_ASSERTION_V1_CLAIM_KEYS,
  HOST_EDGE_ASSERTION_V2_CLAIM_KEYS,
  HOST_EDGE_RPC_PROXY_ROUTE_SCOPES,
  validateHostEdgeAssertionClaims,
  ACTION_AUTHORITY_DESTINATION_KINDS,
  ACTION_BEHAVIOR_HASH_PREFIX,
  ACCESS_RESOURCE_TYPES,
  ACTION_OPERATION_IDS,
  ACTION_OPERATION_SCOPES,
  ACTION_OPERATION_SCOPE_PREFIX,
  ACTION_OPERATION_WIRE_DEFINITIONS,
  ACTION_TARGET_HASH_PREFIX,
  ActionTargetWireError,
  ActionOperationTargetError,
  ActionAuthorityCheckpointWireError,
  actionBehaviorBindingHash,
  actionOperationScope,
  canonicalActionBehaviorBinding,
  canonicalResourceIdentity,
  canonicalActionTarget,
  canonicalActionTargetJson,
  classifyMcpCallerOperation,
  getActionOperationWireDefinition,
  hashActionTarget,
  isActionOperationId,
  parseActionOperationScope,
  parseActionOperationScopes,
  isAccessResourceType,
  requireAccessResourceType,
  requireActionOperationId,
  validateActionOperationTarget,
  validateActionAuthorityCheckpointResponse,
  validateHostMessageAdmissionContext,
  validateHostMessageAdmissionFailureResponse,
  validateHostRpcAdmissionFailureResponse,
  MAX_SESSION_TITLE_CODE_POINTS,
  MAX_SESSION_TITLE_BYTES,
  normalizeSessionTitle,
  validateSessionRenameTitle,
  validateHostModelSelectionRequest,
  validateHostApprovalRequestId,
  sessionsCursorScope,
  decodeSessionsCursor,
  encodeSessionsCursor,
  validateHostActivityLimit,
  createMessageRetryHostWakeRequest,
  validateActionAuthorityHostWakeRequest,
  deriveMessageRetryHostWakeCheckpoint,
  validateCanonicalResourceIdentity,
  validateLogicalResourceId,
}

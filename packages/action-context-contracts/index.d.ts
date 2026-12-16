export declare const ACTION_CONTEXT_VERSION: 2
export declare const ACTION_OPERATION_SCOPE_PREFIX: 'action:'
export declare const ACTION_TARGET_HASH_PREFIX: 'ath2_'
export declare const ACTION_BEHAVIOR_HASH_PREFIX: 'bh2_'
export declare const ACTION_AUTHORITY_CHECKPOINT_PATH: '/api/v1/internal/action-authority/checkpoint'
export declare const HOST_EDGE_ASSERTION_HEADER: 'x-clerum-edge-assertion'
export declare const HOST_EDGE_ASSERTION_AUDIENCE: 'evenfire-host-runtime-edge'
export declare const HOST_EDGE_ASSERTION_JWT_TYPE: 'host-edge-assertion+jwt'
export declare const HOST_EDGE_ASSERTION_CLAIM_TYPE: 'host_edge_assertion'
export declare const HOST_EDGE_ASSERTION_MAX_TTL_SECONDS: 300
export declare const HOST_EDGE_ASSERTION_MAX_IAT_SKEW_SECONDS: 5
export declare const HOST_EDGE_ASSERTION_V1_CLAIM_KEYS: readonly [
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
]
export declare const HOST_EDGE_ASSERTION_V2_CLAIM_KEYS: readonly [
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
]
export type HostEdgeRpcProxyRoute =
  | 'GET /v1/runtime/status'
  | 'GET /v1/runtime/activity'
  | 'GET /v1/runtime/activity/stream'
  | 'POST /v1/runtime/messages'
  | 'POST /v1/runtime/approvals/approve'
  | 'POST /v1/runtime/approvals/deny'
  | 'POST /v1/runtime/questions/answer'
  | 'GET /v1/runtime/sessions/search'
  | 'GET /v1/runtime/sessions'
  | 'GET /v1/runtime/sessions/:agent/:chatId/messages'
  | 'GET /v1/runtime/sessions/:agent/:chatId/context-breakdown'
  | 'GET /v1/runtime/tasks/:taskId/result'
  | 'POST /v1/runtime/tasks/:taskId/cancel'
  | 'GET /v1/runtime/models'
  | 'POST /v1/runtime/model'
  | 'PATCH /v1/runtime/sessions/:agent/:chatId/name'
  | 'PATCH /v1/runtime/sessions/:agent/:chatId/approval-mode'
  | 'GET /v1/runtime/tasks/:taskId/progress/stream'
  | 'GET /v1/runtime/artifacts'
  | 'GET /v1/runtime/artifacts/:filename/download'
export type HostEdgeRpcProxyScope =
  | 'host:status:read'
  | 'host:activity:read'
  | 'host:message:invoke'
  | 'host:approval:write'
  | 'host:session:read'
  | 'host:session:write'
  | 'host:model:write'
  | 'host:task:read'
export declare const HOST_EDGE_RPC_PROXY_ROUTE_SCOPES: Readonly<
  Record<HostEdgeRpcProxyRoute, HostEdgeRpcProxyScope>
>
export interface HostEdgeAssertionV1Claims {
  typ: 'host_edge_assertion'
  v: 1
  iss: string
  aud: 'evenfire-host-runtime-edge'
  sub: string
  host: string
  jti: string
  iat: number
  exp: number
  teamId: string | null
  scopes: string[]
}
export interface HostEdgeAssertionV2BoundClaims {
  operationId: ActionOperationId
  delegationJti: string
  sid: string
  sessionVersion: number
  accessPathId: string
  pathKind: 'direct' | 'team'
  effectiveTeamId: string | null
  resource: CanonicalResourceIdentityWire
  targetHash: string
  authorizationRevision: string
  behaviorBindingHash: string
  checkedAt: string
}
export interface HostEdgeAssertionV2Claims extends HostEdgeAssertionV2BoundClaims {
  typ: 'host_edge_assertion'
  v: 2
  iss: string
  aud: 'evenfire-host-runtime-edge'
  sub: string
  host: string
  jti: string
  iat: number
  exp: number
}
export type HostEdgeAssertionExpectation =
  | { v: 1; iss: string; host: string; sub: string; teamId: string | null; requiredScope: string }
  | ({ v: 2; iss: string; host: string; sub: string } & HostEdgeAssertionV2BoundClaims)
export declare function validateHostEdgeAssertionClaims(
  payload: unknown,
  expected: HostEdgeAssertionExpectation,
  nowSeconds: number
): Readonly<{ ok: true } | { ok: false; error: string }>
export declare const ACTION_AUTHORITY_DESTINATION_KINDS: readonly ['host', 'mcp_server']
export declare const ACCESS_RESOURCE_TYPES: readonly [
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
]

export declare const ACTION_OPERATION_IDS: readonly [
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
]

export type ActionOperationId = (typeof ACTION_OPERATION_IDS)[number]
export type ActionOperationScope = `action:${ActionOperationId}`
export type CanonicalActionTarget = Readonly<Record<string, string>> | null
export declare const ACTION_OPERATION_SCOPES: readonly ActionOperationScope[]

export type ExactOperationTargetSchemaWire = Readonly<{
  mode: 'none' | 'object' | 'optional_object'
  required: readonly string[]
  optional: readonly string[]
  enums: Readonly<Record<string, readonly string[]>>
  resourceBinding?:
    | Readonly<{ mode: 'field'; field: string }>
    | Readonly<{ mode: 'namespaced_fields'; namespaceField: string; nameField: string }>
}>

export type ActionOperationWireDefinition = Readonly<{
  operationId: ActionOperationId
  resourceTypes: readonly string[]
  targetSchema: ExactOperationTargetSchemaWire
}>

export declare const ACTION_OPERATION_WIRE_DEFINITIONS: readonly ActionOperationWireDefinition[]

export type AccessResourceTypeWire = (typeof ACCESS_RESOURCE_TYPES)[number]
export type CanonicalResourceIdentityWire = Readonly<{
  environmentId: string
  type: AccessResourceTypeWire
  canonicalId: string
  logicalId: string
  displayName: string
  providerUid?: string
}>

export type BehaviorDimensionWire =
  | Readonly<{ state: 'known'; value: string | null }>
  | Readonly<{ state: 'unknown' }>

export type SelectedPathBehaviorWire = Readonly<{
  budget: BehaviorDimensionWire
  credentialPolicy: BehaviorDimensionWire
  approvalPolicy: BehaviorDimensionWire
  filesystemScope: BehaviorDimensionWire
  runtime: BehaviorDimensionWire
  providerModelPolicy: BehaviorDimensionWire
  audit: BehaviorDimensionWire
}>

export type AccessPathBehaviorWire = SelectedPathBehaviorWire &
  Readonly<{ capabilities: readonly string[] }>

export type TrustedEdgeActionContextV2 = Readonly<{
  version: 2
  userId: string
  sid: string
  sessionVersion: number
  delegationJti: string
  operationId: ActionOperationId
  resource: CanonicalResourceIdentityWire
  target: CanonicalActionTarget
  targetHash: string
  accessPathId: string
  authorizationRevision: string
  pathKind: 'direct' | 'team'
  effectiveTeamId: string | null
  behaviorBindingHash: string
  behavior: SelectedPathBehaviorWire
  checkedAt: string
  expiresAt: string
}>

export type AuthorityBindingV2 = Readonly<{
  version: 2
  userId: string
  sid: string
  sessionVersion: number
  delegationJti: string
  operationId: ActionOperationId
  resource: CanonicalResourceIdentityWire
  target: CanonicalActionTarget
  targetHash: string
  accessPathId: string
  authorizationRevision: string
  pathKind: 'direct' | 'team'
  effectiveTeamId: string | null
  behaviorBindingHash: string
}>

export type DelegationV2IssuanceResponse = Readonly<{
  delegationToken: string
  messageId?: string
}>

export type ActionAuthorityCheckpointRequestV2 = Readonly<{
  version: 2
  principal: Readonly<{ sub: string; sid: string; sessionVersion: number }>
  delegationJti: string
  resource: CanonicalResourceIdentityWire
  operationId: ActionOperationId
  target: CanonicalActionTarget
  targetHash: string
  accessPathId: string
  authorizationRevision: string
  behaviorBindingHash: string
  hostMessageAdmission?: Readonly<{
    sendNonce: string
    delegationExpiresAt: number
    receipt?: string
  }>
  domain: Readonly<{
    service: string
    resource: CanonicalResourceIdentityWire
    targetHash: string
  }>
}>

export type HostMessageAdmissionCheckpointContext = Readonly<{
  sendNonce: string
  delegationExpiresAt: number
  receipt?: string
}>

export type ActionAuthorityWakeReason =
  | 'explicit'
  | 'message_retry'
  | 'task_retry'
  | 'session_retry'

export type ActionAuthorityHostWakeRequestV2 =
  | Readonly<{ binding: ActionAuthorityCheckpointRequestV2; wakeReason: ActionAuthorityWakeReason }>
  | Readonly<{
      sourceBinding: ActionAuthorityCheckpointRequestV2
      wakeReason: 'message_retry'
    }>

export type ParsedActionAuthorityHostWakeRequestV2 =
  | Readonly<{
      kind: 'direct'
      binding: ActionAuthorityCheckpointRequestV2
      wakeReason: ActionAuthorityWakeReason
    }>
  | Readonly<{
      kind: 'message_retry'
      sourceBinding: ActionAuthorityCheckpointRequestV2
      wakeReason: 'message_retry'
    }>

export type ActionAuthorityCheckpointResponseV2 =
  | Readonly<{
      version: 2
      status: 'allowed'
      authorizationRevision: string
      behaviorBindingHash: string
      behavior: SelectedPathBehaviorWire
      checkedAt: string
      validUntil: string | null
      attribution: Readonly<{
        userId: string
        sid: string
        sessionVersion: number
        accessPathId: string
        pathKind: 'direct' | 'team'
        effectiveTeamId: string | null
      }>
      destination: null | Readonly<{ kind: 'host' | 'mcp_server'; ref: string; url: string }>
      hostMessageAdmissionReceipt?: string
      /** Present only on an allowed checkpoint whose destination is a Host. */
      hostEdgeAssertion?: string
    }>
  | Readonly<{ version: 2; status: 'denied'; code: 'forbidden' }>
  | Readonly<{ version: 2; status: 'not_found'; code: 'not_found' }>
  | Readonly<{
      version: 2
      status: 'access_path_stale'
      code: 'access_path_stale'
      currentAuthorizationRevision: string
    }>
  | Readonly<{
      version: 2
      status: 'authority_unavailable'
      code: 'authority_unavailable'
      retryable: true
    }>
  | Readonly<{ version: 2; status: 'invalid_binding'; code: 'invalid_binding' }>

export declare class ActionTargetWireError extends Error {
  readonly code: 'invalid'
}

export declare class ActionOperationTargetError extends Error {
  readonly code: 'missing' | 'invalid' | 'unsupported' | 'resource_mismatch'
}

export declare class ActionAuthorityCheckpointWireError extends Error {
  readonly code: 'invalid'
}

export declare function validateActionAuthorityCheckpointResponse(
  value: unknown
): ActionAuthorityCheckpointResponseV2

export type HostMessageAdmissionFailureResponse =
  | Readonly<{ error: 'Too Many Requests'; retryAfterSeconds: number }>
  | Readonly<{ error: 'host_message_admission_unavailable' }>

export declare function validateHostMessageAdmissionFailureResponse(
  value: unknown
): HostMessageAdmissionFailureResponse

export type HostRpcAdmissionFailureResponse =
  | Readonly<{ error: 'Too Many Requests'; retryAfterSeconds: number }>
  | Readonly<{ error: 'host_rpc_admission_unavailable' }>

export declare function validateHostRpcAdmissionFailureResponse(
  value: unknown
): HostRpcAdmissionFailureResponse

export declare function validateHostMessageAdmissionContext(
  value: unknown
): HostMessageAdmissionCheckpointContext

export declare function createMessageRetryHostWakeRequest(
  sourceBinding: ActionAuthorityCheckpointRequestV2
): ActionAuthorityHostWakeRequestV2

export declare function validateActionAuthorityHostWakeRequest(
  value: unknown
): ParsedActionAuthorityHostWakeRequestV2

export declare function deriveMessageRetryHostWakeCheckpoint(
  sourceBinding: ActionAuthorityCheckpointRequestV2,
  canonicalHostRef: string
): ActionAuthorityCheckpointRequestV2

export declare function isActionOperationId(value: unknown): value is ActionOperationId
export declare function requireActionOperationId(value: unknown): ActionOperationId
export declare function actionOperationScope(operationId: ActionOperationId): ActionOperationScope
export declare function parseActionOperationScope(value: unknown): ActionOperationId | null
export declare function parseActionOperationScopes(value: unknown): Readonly<{
  scopes: readonly ActionOperationScope[]
  operationIds: readonly ActionOperationId[]
}>
export declare function canonicalActionTarget(value: unknown): CanonicalActionTarget
export declare function canonicalActionTargetJson(value: unknown): string
export declare function hashActionTarget(value: unknown): string
export declare function canonicalActionBehaviorBinding(input: {
  accessPathId: string
  authorizationRevision: string
  behavior: AccessPathBehaviorWire
}): string
export declare function actionBehaviorBindingHash(input: {
  accessPathId: string
  authorizationRevision: string
  behavior: AccessPathBehaviorWire
}): string
export declare function isAccessResourceType(value: unknown): value is AccessResourceTypeWire
export declare function requireAccessResourceType(value: unknown): AccessResourceTypeWire
export declare function validateLogicalResourceId(
  type: AccessResourceTypeWire,
  logicalId: string
): void
export declare function canonicalResourceIdentity(input: {
  environmentId: unknown
  type: unknown
  logicalId: unknown
  displayName?: unknown
  providerUid?: unknown
}): CanonicalResourceIdentityWire
export declare function validateCanonicalResourceIdentity(
  value: unknown
): CanonicalResourceIdentityWire
export declare function getActionOperationWireDefinition(
  operationId: ActionOperationId
): ActionOperationWireDefinition
export declare function validateActionOperationTarget(input: {
  operationId: ActionOperationId
  resource: Readonly<{ type: string; logicalId: string }>
  operationTarget?: unknown
}): CanonicalActionTarget

export type McpCallerOperationClassification =
  | Readonly<{
      status: 'classified'
      operationId: 'mcp.invoke'
      target: Readonly<{ serverNamespace: string; serverName: string; toolName: string }>
    }>
  | Readonly<{
      status: 'classified'
      operationId: 'mcp.tools.read'
      target: Readonly<{ serverNamespace: string; serverName: string }>
    }>
  | Readonly<{
      status: 'denied'
      code: 'invalid_mcp_request' | 'internal_protocol_method' | 'unclassified_mcp_method'
    }>

export declare function classifyMcpCallerOperation(input: {
  serverNamespace: unknown
  serverName: unknown
  method: unknown
  params?: unknown
}): McpCallerOperationClassification

export declare const MAX_SESSION_TITLE_CODE_POINTS: 120
export declare const MAX_SESSION_TITLE_BYTES: 512
export declare function normalizeSessionTitle(input: string): string
export declare function validateSessionRenameTitle(
  value: unknown
): Readonly<{ ok: true; title: string }> | Readonly<{ ok: false; error: 'invalid title' }>
export declare function validateHostModelSelectionRequest(value: unknown):
  | Readonly<{
      ok: true
      chatId: string
      model: string
      expectedRevision?: number
    }>
  | Readonly<{
      ok: false
      error:
        | 'chatId is required'
        | 'model is required'
        | 'expectedRevision must be a non-negative integer'
    }>

export declare function validateHostApprovalRequestId(
  value: unknown
):
  | Readonly<{ ok: true; requestId: unknown }>
  | Readonly<{ ok: false; error: 'Missing userId or requestId' }>

export type SessionsCursorWire = Readonly<{
  version: 1
  scope: string
  updatedAt: string
  key: string
}>
export declare function sessionsCursorScope(userSub: string, agent?: string): string
export declare function decodeSessionsCursor(
  cursor: string | undefined,
  expectedScope?: string
): SessionsCursorWire | null
export declare function encodeSessionsCursor(updatedAt: string, key: string, scope?: string): string
export declare function validateHostActivityLimit(
  value: unknown
):
  | Readonly<{ ok: true; limit: number }>
  | Readonly<{ ok: false; error: 'limit must be a positive number' }>

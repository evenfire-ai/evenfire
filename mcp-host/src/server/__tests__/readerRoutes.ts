/**
 * Every runtime route whose guard admits a caller other than rpc-proxy (a
 * reader caller), with the callers its guard admits and its kind.
 *
 * - `edgeRuntimeAuth.registrations.test.ts` pins the callers to the guards the
 *   server registers, so a new reader route fails there until it is listed.
 * - `main.readerChannel.test.ts` sends each route a reader request that names
 *   `rpc` and pins the kind to what the route answers. For each `decides` and
 *   `reads-task` route it also sends every reader caller the route admits,
 *   naming `rpc` and naming no channel, and one naming its own channel.
 */

/**
 * What a reader caller can do on a route:
 * - `decides`: decide an approval-map entry. A reader caller must name a
 *   non-empty channel type other than rpc (handleApprovalRoute), or it gets
 *   403 `Runtime edge channel required`.
 * - `reads-task`: read a task's result or progress stream. The same refusal
 *   applies (runtimeCallerCanReadTask in main.ts): the task is not found, and
 *   `runtime_reader_channel_refused` is logged.
 * - `other`: neither.
 */
export type ReaderRouteKind = 'decides' | 'reads-task' | 'other'

export type ReaderCaller = 'channel-reader' | 'workflow-approval-request-reader'

export interface ReaderRoute {
  callers: Array<'rpc-proxy' | ReaderCaller>
  kind: ReaderRouteKind
}

export const READER_ROUTES: Record<string, ReaderRoute> = {
  'POST /v1/runtime/messages': {
    callers: ['rpc-proxy', 'channel-reader', 'workflow-approval-request-reader'],
    kind: 'other',
  },
  'POST /v1/runtime/channel-attachments/ingest': { callers: ['channel-reader'], kind: 'other' },
  'POST /v1/runtime/approvals/approve': {
    callers: ['rpc-proxy', 'channel-reader'],
    kind: 'decides',
  },
  'POST /v1/runtime/approvals/deny': { callers: ['rpc-proxy', 'channel-reader'], kind: 'decides' },
  'POST /v1/runtime/provider-messages/authorize': {
    callers: ['channel-reader', 'workflow-approval-request-reader'],
    kind: 'other',
  },
  'POST /v1/runtime/provider-messages/context-senders': {
    callers: ['channel-reader'],
    kind: 'other',
  },
  'POST /v1/runtime/provider-messages/teams-context-senders': {
    callers: ['channel-reader'],
    kind: 'other',
  },
  // A workflow approval is decided by control-api, not in the Host approval map.
  'POST /v1/runtime/workflow-approvals/decide': {
    callers: ['channel-reader', 'workflow-approval-request-reader'],
    kind: 'other',
  },
  'POST /v1/runtime/workflow-approval-mediums/link-sessions/confirm': {
    callers: ['channel-reader', 'workflow-approval-request-reader'],
    kind: 'other',
  },
  'POST /v1/runtime/workflow-approvals/resolve': { callers: ['channel-reader'], kind: 'other' },
  'POST /v1/runtime/workflow-results/latest': { callers: ['channel-reader'], kind: 'other' },
  'POST /v1/runtime/workflow-approval-notifications/claim': {
    callers: ['channel-reader'],
    kind: 'other',
  },
  'POST /v1/runtime/workflow-approval-notifications/deliveries/:id/:action': {
    callers: ['channel-reader'],
    kind: 'other',
  },
  'POST /v1/runtime/workflow-approval-mediums/telegram/challenges/confirm-provider-event': {
    callers: ['channel-reader'],
    kind: 'other',
  },
  'GET /v1/runtime/tasks/:taskId/result': {
    callers: ['rpc-proxy', 'channel-reader', 'workflow-approval-request-reader'],
    kind: 'reads-task',
  },
  // Cron result routes do not read tasks.
  'GET /v1/runtime/cron/results': { callers: ['channel-reader'], kind: 'other' },
  'DELETE /v1/runtime/cron/results/:taskId': { callers: ['channel-reader'], kind: 'other' },
  'GET /v1/runtime/tasks/:taskId/progress/stream': {
    callers: ['rpc-proxy', 'channel-reader', 'workflow-approval-request-reader'],
    kind: 'reads-task',
  },
}

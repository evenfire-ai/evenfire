/**
 * Pre-migration-020 rows captured from MB code, not hand-written.
 *
 * Source: mcp-host at MB `2c6e524097d9f8041fff04535bdf943c39740bea`, whose
 * migrations stop at `019-sessions-approval-mode`. One Telegram conversation
 * (sender `700100`; its base session key is the same at MB and at this head,
 * and since this change a turn through a CommunicationChannel runs in a separate
 * per-CC session, by owner ruling) was
 * driven through MB's `ConversationManager` over the SQLite store:
 * - `idle`: `getOrCreate` with the options of MB's `TaskExecutor.run`,
 *   `startTurn` (MB auto-title), `completeTurn`;
 * - `pending`: `getOrCreate`, `startTurn`, `suspendForApproval` with
 *   `approval.sourceMessage = sourceMessageForResume(message)` and
 *   `approval.task_budget` stamped from MB's `TaskExecutionBudget.pause()`
 *   after one iteration plus an empty attachment read ledger (MB's
 *   `need_approval` path, `taskExecutor.ts:1563-1571@MB`). MB persists neither
 *   `linkedUserId` nor `providerIdentity` in the source message.
 * The session key is MB's `resolveTaskSessionKey` (`taskExecutor.ts:204-212@MB`).
 * Every table with rows was dumped (`messages_fts` is rebuilt by its triggers).
 * Capture output sha256: 5850b642f115fc092dbc72640e031bac044a1e2975bb49599f7f4c06e345cdc3.
 */
export const PRE020_MB_SHA = '2c6e524097d9f8041fff04535bdf943c39740bea'

/** Epoch seconds of the capture; tests shift time columns by `now - PRE020_CAPTURED_AT`. */
export const PRE020_CAPTURED_AT = 1796038203.207

export const PRE020_SESSION_KEY = '700100:telegram:700100:default'

export const PRE020_SOURCE_MESSAGE = {
  content: 'Please schedule the weekly report',
  channelType: 'telegram',
  channelId: '700100',
  sender: '700100',
  messageId: 'tg-upgrade-1',
  hostRef: 'ns/host-upgrade',
} as const

export type Pre020Rows = Record<string, Array<Record<string, unknown>>>

export const PRE020_MIGRATIONS = [
  '001-initial-schema',
  '002-active-task-id',
  '003-sessions-state-index',
  '004-sessions-awaiting-approval-index',
  '005-messages-token-usage',
  '006-sessions-cache-reported',
  '007-sessions-model-selections',
  '008-active-trace-context',
  '009-session-summary-indexes',
  '010-materialized-session-summaries',
  '011-session-summary-user-activity-index',
  '012-session-ownership-backfill',
  '013-pending-approval-connect',
  '014-pending-approval-task-budget',
  '015-session-model-selection-revision',
  '016-pending-approval-authorization-scope',
  '017-session-parent-index',
  '018-session-denied-tools',
  '019-sessions-approval-mode',
] as const

export const PRE020_IDLE_ROWS: Pre020Rows = {
  messages: [
    {
      id: 1,
      session_id: 'conv-700100:telegram:700100:default-1796038203200',
      ordinal: 0,
      role: 'user',
      content: 'Please schedule the weekly report',
      content_parts: null,
      tool_call_id: null,
      tool_calls: null,
      tool_name: null,
      timestamp: 1796038203.2,
      token_count: null,
      finish_reason: null,
      spillover_ref: null,
      is_error: 0,
      turn_number: 1,
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
    },
    {
      id: 2,
      session_id: 'conv-700100:telegram:700100:default-1796038203200',
      ordinal: 1,
      role: 'assistant',
      content: 'The weekly report is scheduled.',
      content_parts: null,
      tool_call_id: null,
      tool_calls: null,
      tool_name: null,
      timestamp: 1796038203.201,
      token_count: null,
      finish_reason: 'stop',
      spillover_ref: null,
      is_error: 0,
      turn_number: 1,
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
    },
  ],
  sessions: [
    {
      id: 'conv-700100:telegram:700100:default-1796038203200',
      session_key: '700100:telegram:700100:default',
      source: 'telegram',
      user_id: '700100',
      team_id: null,
      channel_type: 'telegram',
      channel_id: '700100',
      thread_id: null,
      model: 'gpt-4o',
      system_prompt_stable_hash: null,
      parent_session_id: null,
      started_at: 1796038203.2,
      ended_at: null,
      end_reason: null,
      message_count: 2,
      tool_call_count: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      title: 'Please schedule the weekly report',
      state: 'idle',
      active_task_id: null,
      cache_tokens_reported: 0,
      model_selections: null,
      active_trace_context: null,
      last_activity_at: 1796038203.201,
      turn_count: 1,
      model_selection_revision: 0,
      denied_tools: null,
      approval_mode: 'manual',
    },
  ],
}

export const PRE020_PENDING_ROWS: Pre020Rows = {
  messages: [
    {
      id: 1,
      session_id: 'conv-700100:telegram:700100:default-1796038203206',
      ordinal: 0,
      role: 'user',
      content: 'Please schedule the weekly report',
      content_parts: null,
      tool_call_id: null,
      tool_calls: null,
      tool_name: null,
      timestamp: 1796038203.206,
      token_count: null,
      finish_reason: null,
      spillover_ref: null,
      is_error: 0,
      turn_number: 1,
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
    },
  ],
  pending_approvals: [
    {
      request_id: 'req-mb-pre020-1',
      session_id: 'conv-700100:telegram:700100:default-1796038203206',
      task_id: 'task-mb-pending',
      tool_name: 'clerum__cron_manage',
      tool_call_id: 'call-mb-1',
      parameters: '{"action":"create","schedule":"0 9 * * 1"}',
      description: 'Create a weekly cron job',
      context_snapshot: '[{"role":"user","content":"Please schedule the weekly report"}]',
      completed_results: null,
      intent_summary: null,
      source_message:
        '{"content":"Please schedule the weekly report","channelType":"telegram","channelId":"700100","sender":"700100","timestamp":"2026-11-20T10:00:00.000Z","messageId":"tg-upgrade-1","hostRef":"ns/host-upgrade"}',
      registered_at: 1796038203.207,
      expires_at: 1796643003.207,
      trace_context: null,
      reason: null,
      mcp_server_name: null,
      task_budget:
        '{"elapsedActiveMs":0,"iterationsUsed":1,"durationMs":86400000,"maxIterations":1000,"attachmentReadLedger":{"reads":0,"spentTokens":0,"bytesRead":0}}',
      authorization_scope: 'turn_tools',
    },
  ],
  sessions: [
    {
      id: 'conv-700100:telegram:700100:default-1796038203206',
      session_key: '700100:telegram:700100:default',
      source: 'telegram',
      user_id: '700100',
      team_id: null,
      channel_type: 'telegram',
      channel_id: '700100',
      thread_id: null,
      model: 'gpt-4o',
      system_prompt_stable_hash: null,
      parent_session_id: null,
      started_at: 1796038203.206,
      ended_at: null,
      end_reason: null,
      message_count: 1,
      tool_call_count: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      title: 'Please schedule the weekly report',
      state: 'awaiting_approval',
      active_task_id: 'task-mb-pending',
      cache_tokens_reported: 0,
      model_selections: null,
      active_trace_context: null,
      last_activity_at: 1796038203.206,
      turn_count: 1,
      model_selection_revision: 0,
      denied_tools: null,
      approval_mode: 'manual',
    },
  ],
}

import type { PendingApproval, ToolResult } from '../core/types'
import { channelRetainedImageParts, projectChannelRetainedMessages } from './channelImageProjection'
import {
  gfsImageParts,
  gfsReference,
  projectGfsMessages,
  projectGfsReceipt,
} from './messageProjection'

function projectResult(result: ToolResult): ToolResult {
  const removed = result.attachments?.filter(a => a.visualSource?.kind === 'gfs') ?? []
  if (!removed.length) return result
  const attachments = result.attachments?.filter(a => a.visualSource?.kind !== 'gfs')
  const sources = removed.flatMap(a => (a.visualSource?.kind === 'gfs' ? [a.visualSource] : []))
  const reason = 'new_gfs_read_required_after_suspension'
  let content: string | undefined
  for (const source of sources) {
    // Use the same identity validation and receipt demotion as message history.
    // A mismatched source must fail rather than silently relabel retained bytes.
    content = projectGfsReceipt(result.content, source, reason) ?? content
  }
  // Legacy tool results without structured receipts retain their existing
  // bounded references; only governed workspace receipts keep local usability.
  content ??= JSON.stringify({
    delivery: 'reference_only',
    reason,
    resources: sources.map(gfsReference),
  })
  return {
    tool_call_id: result.tool_call_id,
    name: result.name,
    content,
    rawContent: content,
    is_error: result.is_error,
    ...(result.metadata ? { metadata: result.metadata } : {}),
    attachments: attachments?.length ? attachments : undefined,
    ...(result.answeredInSnapshot ? { answeredInSnapshot: true as const } : {}),
  }
}

/** Preserve approval identity/order while removing transient GFS and channel-retained image payloads. */
export function projectGfsApproval(approval: PendingApproval): PendingApproval {
  const selectedGfs = new Set(gfsImageParts(approval.context_snapshot))
  const afterGfs = projectGfsMessages(
    approval.context_snapshot,
    selectedGfs,
    'new_gfs_read_required_after_suspension'
  )
  const selectedChannel = new Set(channelRetainedImageParts(afterGfs))
  const contextSnapshot = projectChannelRetainedMessages(
    afterGfs,
    selectedChannel,
    'suspended_for_approval'
  )
  return {
    request_id: approval.request_id,
    tool_name: approval.tool_name,
    tool_call_id: approval.tool_call_id,
    description: approval.description,
    parameters: approval.parameters,
    context_snapshot: contextSnapshot,
    ...(approval.completed_results
      ? { completed_results: approval.completed_results.map(projectResult) }
      : {}),
    attachments: approval.attachments?.filter(a => a.visualSource?.kind !== 'gfs'),
    ...(approval.sourceMessage ? { sourceMessage: approval.sourceMessage } : {}),
    ...(approval.task_budget ? { task_budget: approval.task_budget } : {}),
    ...(approval.legacy_budget ? { legacy_budget: approval.legacy_budget } : {}),
    ...(approval.replaces_request_id ? { replaces_request_id: approval.replaces_request_id } : {}),
    ...(approval.tool_kind ? { tool_kind: approval.tool_kind } : {}),
    ...(approval.tool_source_ref !== undefined
      ? { tool_source_ref: approval.tool_source_ref }
      : {}),
    ...(approval.intent_summary ? { intent_summary: approval.intent_summary } : {}),
    ...(approval.traceContext !== undefined ? { traceContext: approval.traceContext } : {}),
    ...(approval.reason ? { reason: approval.reason } : {}),
    ...(approval.authorization_scope ? { authorization_scope: approval.authorization_scope } : {}),
    ...(approval.mcpServerName ? { mcpServerName: approval.mcpServerName } : {}),
    ...(approval.reask ? { reask: approval.reask } : {}),
    ...(approval.gate_cause ? { gate_cause: approval.gate_cause } : {}),
    ...(approval.shellCard ? { shellCard: approval.shellCard } : {}),
  }
}

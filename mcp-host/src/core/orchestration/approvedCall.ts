/**
 * The approved-call sequence: the steps that run a call a person allowed,
 * outside the tool-use loop, and rebuild the frozen request around its
 * result. Every input comes in as an argument, so a caller passes its own
 * loop config and its own spillover resolver.
 *
 * The caller keeps its own bookkeeping around these steps: the progress
 * bookends, the execution-time checks, attachment collection, the one-shot
 * clear of the pending approval, a `connect_required` re-suspension, and a
 * result that ends the turn.
 */
import type { ChatMessage, PendingApproval, ToolResult } from '../types'
import type { LoopConfig } from './loopConfig'
import { approvedToolResultTransform } from './toolCallPolicy'
import { executeSingleTool, validateToolLinkages } from './toolUseLoop'
import { appendToolResults, requestImageUsage, unansweredBatchResults } from './toolUseLoopMessages'

/**
 * IronClaw invariant #2 (P.3 §4.3): resolve any spillover refs in the
 * approval's batch results BEFORE the approved tool executes. A dead ref (TTL
 * expired or GC'd) makes `resolve` throw `ApprovalExpiredError`, which is not
 * caught here: the caller ends the turn. What executes must equal what the
 * person approved, and re-running prior tools to regenerate the blob could
 * yield different output (web page changed, file modified).
 *
 * `completed` is `approval.completed_results` with each ref's blob body
 * swapped in for its content; the refs stay on the results. A result that
 * went through a post_tool_use hook has no ref (`executeSingleTool`), so it
 * keeps the content the hook returned. `batch` is the part of it the frozen
 * messages do not answer yet.
 */
export async function resolveApprovedBatch(
  approval: PendingApproval,
  resolve: (m: { content: string; spillover_ref?: string }) => Promise<string>
): Promise<{ completed: ToolResult[]; batch: ToolResult[] }> {
  const completed: ToolResult[] = []
  for (const tr of approval.completed_results ?? []) {
    const resolvedContent = await resolve({
      content: tr.content,
      spillover_ref: tr.spillover_ref,
    })
    completed.push({ ...tr, content: resolvedContent })
  }
  return { completed, batch: unansweredBatchResults(approval.context_snapshot, completed) }
}

/**
 * Run the approved call with its frozen arguments. The frozen request is its
 * messages plus the batch results before this call; its images count toward
 * the request's image usage. The result gets the same post_tool_use redaction
 * as a call the loop admits.
 */
export async function executeApprovedTool(
  approval: PendingApproval,
  loopConfig: LoopConfig,
  batch: ToolResult[]
): Promise<ToolResult> {
  const call = {
    id: approval.tool_call_id,
    name: approval.tool_name,
    arguments: approval.parameters,
  }
  return executeSingleTool(
    call,
    loopConfig,
    undefined,
    approvedToolResultTransform(call, loopConfig),
    requestImageUsage(approval.context_snapshot, batch)
  )
}

/**
 * Rebuild the request after the approved call: the frozen messages, then the
 * batch results they do not answer yet (P1, A-1), then the approved call's
 * result. Spillover refs are dropped, so the rebuilt tool messages carry
 * none. The batch is appended the way the loop appends it, image parts
 * included: a visual read's pages reach the model and match the image count
 * the approved call was given (review M1). The scratch collection starts from
 * the turn's attachments before this batch, the state the loop's own append
 * would have seen. IronClaw invariant #1: the frozen messages stay verbatim,
 * so the tool links still validate.
 */
export function approvedCallMessages(
  approval: PendingApproval,
  batch: ToolResult[],
  result: ToolResult,
  imageSourceIdentity: boolean
): ChatMessage[] {
  const messages: ChatMessage[] = [...approval.context_snapshot]
  appendToolResults(
    messages,
    [...batch, result].map(entry => ({
      ...entry,
      spillover_ref: undefined,
    })),
    [...(approval.attachments ?? [])],
    imageSourceIdentity
  )
  validateToolLinkages(messages)
  return messages
}

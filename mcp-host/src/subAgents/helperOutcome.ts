import { LlmErrorCode } from '../core/errors'
import type { Attachment } from '../core/types'
import { HELPER_TEXT_MAX_CHARS } from './limits'

export type HelperStatus = 'completed' | 'timed_out' | 'cancelled' | 'failed' | 'refused'
export type HelperFailReason =
  | 'parent_budget'
  | 'token_budget'
  | 'iteration_limit'
  | 'context_overflow'
  | 'error'

/** One call the helper could not run because it needs the person's approval. */
export interface NeedsApprovalEntry {
  tool: string
  arguments: Record<string, unknown>
  reason: 'approval_required' | 'connect_required'
  arguments_redacted?: true
  arguments_truncated?: true
}

export interface HelperResult {
  label: string
  status: HelperStatus
  reason?: HelperFailReason
  answer: string
  partial: boolean
  needs_approval: NeedsApprovalEntry[]
  needs_approval_omitted?: number
  denied: []
  files: string[]
  /** Internal: the spawn tool removes it from the JSON it returns. */
  attachments: Attachment[]
}

const TRUNCATED_SUFFIX = '\n[truncated]'

/** Cuts the answer at HELPER_TEXT_MAX_CHARS code points. */
export function truncateAnswer(text: string): string {
  const points = [...text]
  if (points.length <= HELPER_TEXT_MAX_CHARS) return text
  return points.slice(0, HELPER_TEXT_MAX_CHARS).join('') + TRUNCATED_SUFFIX
}

const OVERFLOW_MESSAGE = /context[ _-]?length|context window|maximum context|too many tokens/i

export function isContextOverflowError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const { code, message } = err as { code?: unknown; message?: unknown }
  if (code === LlmErrorCode.ContextLengthExceeded) return true
  return typeof message === 'string' && OVERFLOW_MESSAGE.test(message)
}

const ERROR_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/

/**
 * What a helper log line may say about an error: its class and, when it has
 * one, its code. Never the message, which can carry content the helper read.
 * A code that is not a short identifier is left out for the same reason.
 */
export function errorLogFields(err: unknown): { error_type: string; error_code?: string } {
  const errorType = err instanceof Error ? err.name : typeof err
  const code =
    typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined
  const text = typeof code === 'number' ? String(code) : code
  return typeof text === 'string' && ERROR_CODE_PATTERN.test(text)
    ? { error_type: errorType, error_code: text }
    : { error_type: errorType }
}

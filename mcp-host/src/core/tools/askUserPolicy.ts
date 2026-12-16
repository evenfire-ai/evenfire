import {
  isWorkflowListIntent,
  shouldRecoverWorkflowArtifactTextResponse,
  shouldRecoverWorkflowTriggerTextResponse,
} from '../orchestration/toolUseLoopIntentRecovery'

export const ASK_USER_TOOL_NAME = 'ask_user'
export const ASK_USER_COMPLETED_CAP = 3
export const ASK_USER_WAIT_MS = 15 * 60 * 1000

const SECRET =
  /\b(?:bearer\s+\S+|sk-[a-z0-9]|ghp_[a-z0-9]|xox[baprs]-[a-z0-9])|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:password|pwd)\s*[:=]\s*\S{8,}/i
const INTERNAL_ID = /\b(?:namespace|run[\s_-]?id|target[\s_-]?id|approval[\s_-]?id)\b/i
// An answer discloses an id when the term introduces a value, including
// "the namespace is prod". A sentence that only mentions the word does not.
const DISCLOSED_INTERNAL_ID =
  /\b(?:namespace|run[\s_-]?id|target[\s_-]?id|approval[\s_-]?id)\s*(?::\s*|\s+(?:is|are|equals)\s+|\s+)[A-Za-z0-9][\w./:-]*[.!?]?\s*$/i

export type AskUserAnswer =
  | { status: 'answered'; selection: string }
  | { status: 'answered'; text: string }
  | { status: 'skipped' }
  | { status: 'timed_out' }
  | { status: 'unavailable' }

export interface AskUserQuestion {
  question: string
  options?: string[]
}

export function workflowTurnBlocksAskUser(userText: string): boolean {
  if (isWorkflowListIntent(userText)) return true
  if (shouldRecoverWorkflowArtifactTextResponse(userText)) return true
  return shouldRecoverWorkflowTriggerTextResponse(userText, '')
}

export function askUserTextRejected(value: string): boolean {
  return SECRET.test(value) || INTERNAL_ID.test(value)
}

/** A person's reply. A bare mention of "namespace" in a sentence is kept. */
export function askUserAnswerRejected(value: string): boolean {
  return SECRET.test(value) || DISCLOSED_INTERNAL_ID.test(value)
}

export function parseAskUserQuestion(args: Record<string, unknown>): AskUserQuestion | string {
  const question = typeof args.question === 'string' ? args.question.trim() : ''
  if (!question) return 'question is required'
  if (askUserTextRejected(question)) return 'question is not allowed'
  const rawOptions = args.options
  if (rawOptions === undefined) return { question }
  if (!Array.isArray(rawOptions)) return 'options must be an array'
  const options = rawOptions.map(item => (typeof item === 'string' ? item.trim() : ''))
  if (options.length < 2 || options.length > 4) return 'options must contain 2 to 4 choices'
  if (options.some(option => option.length === 0)) return 'options must be non-empty strings'
  if (options.some(askUserTextRejected)) return 'option is not allowed'
  return { question, options }
}

export function evaluateAskUserCall(input: {
  args: Record<string, unknown>
  blocked: boolean
  completed: number
  open: boolean
  promptVisible: boolean
}): { error: string } | { question: AskUserQuestion } {
  if (!input.promptVisible || input.blocked) return { error: 'unavailable' }
  if (input.open) return { error: 'a question is already open' }
  if (input.completed >= ASK_USER_COMPLETED_CAP) return { error: 'ask limit for this turn' }
  const parsed = parseAskUserQuestion(input.args)
  if (typeof parsed === 'string') return { error: parsed }
  return { question: parsed }
}

/** A typed credential is skipped. The raw value is not returned. */
export function normalizeQuestionAnswer<T extends AskUserAnswer>(
  answer: T
): T | { status: 'skipped' } {
  if (answer.status !== 'answered') return answer
  const value = 'text' in answer ? answer.text : 'selection' in answer ? answer.selection : ''
  if (!askUserAnswerRejected(value)) return answer
  return { status: 'skipped' }
}

/**
 * Questions wait 15 minutes even when the approval timeout is unset.
 * Other suspensions keep the approval timeout (unset means no timer).
 */
export function suspensionExpiresAt(
  now: number,
  reason: string | undefined,
  approvalTimeoutMs: number
): number | undefined {
  if (reason === 'question_required') return now + ASK_USER_WAIT_MS
  return approvalTimeoutMs > 0 ? now + approvalTimeoutMs : undefined
}

export function askUserResultJson(answer: AskUserAnswer): string {
  return JSON.stringify(answer)
}

export function countAnsweredAskUser(
  messages: ReadonlyArray<{
    role?: string
    name?: string
    content?: string
    loopInjected?: boolean
  }>
): number {
  // The cap is for this user turn. Earlier turns stay in the same history.
  // A loop-injected recovery message is not a new turn.
  let start = 0
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role === 'user' && message.loopInjected !== true) {
      start = index + 1
      break
    }
  }
  return messages
    .slice(start)
    .filter(
      message =>
        message.role === 'tool' &&
        message.name === ASK_USER_TOOL_NAME &&
        typeof message.content === 'string' &&
        message.content.includes('"status":"answered"')
    ).length
}

export function childToolNames(parent: readonly string[]): string[] {
  return parent.filter(name => name !== ASK_USER_TOOL_NAME)
}

export function questionDelivery(ordinal: number): 'edit-status' | 'new-message' {
  return ordinal <= 1 ? 'edit-status' : 'new-message'
}

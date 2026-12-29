import { type Conversation, ConversationState } from '../core/types'

/**
 * How a helper's conversation view treats each `Conversation` field.
 * - `delegate-rw`: live get and set on the parent object.
 * - `delegate-ro`: live get on the parent object; assignment throws.
 * - `own`: lives on the helper's own object.
 * The record is exhaustive, so a new `Conversation` field fails the typecheck
 * until it is classified here.
 */
export type HelperFieldKind = 'delegate-rw' | 'delegate-ro' | 'own'

export const HELPER_CONVERSATION_FIELDS: Record<keyof Conversation, HelperFieldKind> = {
  auto_shell_grants: 'delegate-rw',
  last_effective_approval_mode: 'delegate-rw',
  input_tokens: 'delegate-rw',
  output_tokens: 'delegate-rw',
  cache_read_tokens: 'delegate-rw',
  cache_write_tokens: 'delegate-rw',
  cacheTokensReported: 'delegate-rw',

  id: 'delegate-ro',
  user_id: 'delegate-ro',
  session_key: 'delegate-ro',
  approval_mode: 'delegate-ro',
  channel_type: 'delegate-ro',
  linked_user_id: 'delegate-ro',
  auto_approved_tools: 'delegate-ro',
  task_approved_tools: 'delegate-ro',
  denials: 'delegate-ro',
  traceContext: 'delegate-ro',
  modelSelections: 'delegate-ro',
  modelSelectionRevision: 'delegate-ro',
  title: 'delegate-ro',
  activeTaskId: 'delegate-ro',

  state: 'own',
  turns: 'own',
  pending_approval: 'own',
  task_git_redirected: 'own',
  git_redirect_pending: 'own',
  guardrail_doom_loop: 'own',
  created_at: 'own',
  updated_at: 'own',
  compactionState: 'own',
  contextBreakdown: 'own',
  dynamicToolsBridgeActive: 'own',
}

/**
 * The conversation object a helper's approval gate and task brake read.
 * Grant containers, denials, mode fields and token counters are accessors on
 * the parent (never copies), so the helper can never hold a grant the parent
 * does not hold, and a mode change the helper observes clears the parent's
 * mode-scoped grants. Everything else is the helper's own state.
 */
export function createHelperConversation(parent: Conversation): Conversation {
  const now = new Date()
  const view = {
    state: ConversationState.Idle,
    turns: [],
    created_at: now,
    updated_at: now,
  } as unknown as Conversation

  for (const [name, kind] of Object.entries(HELPER_CONVERSATION_FIELDS) as Array<
    [keyof Conversation, HelperFieldKind]
  >) {
    if (kind === 'own') continue
    const get = () => parent[name]
    const set =
      kind === 'delegate-rw'
        ? (value: unknown) => {
            ;(parent as unknown as Record<string, unknown>)[name] = value
          }
        : () => {
            throw new Error(`helper conversation field ${name} is read-only`)
          }
    Object.defineProperty(view, name, { get, set, enumerable: true, configurable: false })
  }
  return view
}

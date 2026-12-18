import { describe, expect, it } from 'vitest'
import { evaluateTaskBrake, snapshotTaskTokenBaseline } from '../../budget/taskBrake'
import { syncEffectiveMode } from '../../core/approval/grantMemory'
import { makeFakeConversation } from '../../core/conversation/__testing__/makeFakeConversation'
import { type Conversation, ConversationState } from '../../core/types'
import { HELPER_CONVERSATION_FIELDS, createHelperConversation } from '../helperConversation'

function parentWithGrants(opts: { wholeShell: boolean; last: Conversation['approval_mode'] }) {
  return makeFakeConversation({
    last_effective_approval_mode: opts.last,
    auto_shell_grants: { wholeTool: opts.wholeShell, commands: new Set(['ls']) },
    task_approved_tools: new Set(['git_read', 'cron_manage']),
  })
}

describe('createHelperConversation', () => {
  it('grant containers are the parent objects, read live', () => {
    const p = makeFakeConversation({ task_approved_tools: new Set(), denials: new Map() })
    const h = createHelperConversation(p)
    expect(h.auto_approved_tools).toBe(p.auto_approved_tools)
    expect(h.task_approved_tools).toBe(p.task_approved_tools)
    expect(h.denials).toBe(p.denials)
    p.auto_approved_tools.add('x')
    expect(h.auto_approved_tools.has('x')).toBe(true)
    expect(h.id).toBe(p.id)
    expect(h.user_id).toBe(p.user_id)
  })

  it('the parent reassigns auto_shell_grants and creates denials after the view exists; the view sees both', () => {
    const p = makeFakeConversation()
    const h = createHelperConversation(p)
    expect(h.denials).toBeUndefined()
    const grants = { wholeTool: true, commands: new Set(['a']) }
    p.auto_shell_grants = grants
    p.denials = new Map([['shell_exec', null]])
    p.approval_mode = 'auto'
    expect(h.auto_shell_grants).toBe(grants)
    expect(h.denials).toBe(p.denials)
    expect(h.approval_mode).toBe('auto')
  })

  it('a mode change seen by the helper clears the parent mode-scoped grants', () => {
    const p = parentWithGrants({ wholeShell: true, last: 'auto' })
    p.auto_approved_tools.add('shell_exec')
    const h = createHelperConversation(p)
    syncEffectiveMode(h, 'manual')
    expect(p.auto_shell_grants.wholeTool).toBe(false)
    expect(p.auto_shell_grants.commands.size).toBe(0)
    expect(p.last_effective_approval_mode).toBe('manual')
    expect(p.auto_approved_tools.has('shell_exec')).toBe(false)
    expect(p.task_approved_tools?.has('git_read')).toBe(false)
    expect(p.task_approved_tools?.has('cron_manage')).toBe(true)
    expect(h.last_effective_approval_mode).toBe('manual')
  })

  it('token counters add up on the parent', () => {
    const p = makeFakeConversation({ input_tokens: 10 })
    const h = createHelperConversation(p)
    h.input_tokens = (h.input_tokens ?? 0) + 5
    h.output_tokens = 7
    h.cache_read_tokens = 3
    h.cache_write_tokens = 2
    h.cacheTokensReported = true
    expect(p.input_tokens).toBe(15)
    expect(p.output_tokens).toBe(7)
    expect(p.cache_read_tokens).toBe(3)
    expect(p.cache_write_tokens).toBe(2)
    expect(p.cacheTokensReported).toBe(true)
    p.output_tokens = 100
    expect(h.output_tokens).toBe(100)
  })

  it("own state stays the helper's", () => {
    const p = makeFakeConversation({ state: ConversationState.Processing })
    const h = createHelperConversation(p)
    h.pending_approval = { tool_name: 'x' } as unknown as Conversation['pending_approval']
    h.guardrail_doom_loop = { count: 3 }
    h.contextBreakdown = { total: 1 } as unknown as Conversation['contextBreakdown']
    h.task_git_redirected = new Set(['git log'])
    h.git_redirect_pending = true
    h.compactionState = {} as Conversation['compactionState']
    h.state = ConversationState.AwaitingApproval
    h.turns.push({} as Conversation['turns'][number])
    expect(p.pending_approval).toBeUndefined()
    expect(p.guardrail_doom_loop).toBeUndefined()
    expect(p.contextBreakdown).toBeUndefined()
    expect(p.task_git_redirected).toBeUndefined()
    expect(p.git_redirect_pending).toBeUndefined()
    expect(p.compactionState).toBeUndefined()
    expect(p.state).toBe(ConversationState.Processing)
    expect(p.turns).toHaveLength(0)
    expect(h.turns).not.toBe(p.turns)
  })

  it('assigning a read-only delegated field throws', () => {
    const p = makeFakeConversation()
    const h = createHelperConversation(p)
    const original = p.auto_approved_tools
    expect(() => {
      ;(h as any).auto_approved_tools = new Set()
    }).toThrow('helper conversation field auto_approved_tools is read-only')
    expect(() => {
      ;(h as any).denials = new Map()
    }).toThrow(/read-only/)
    expect(() => {
      ;(h as any).task_approved_tools = new Set()
    }).toThrow(/read-only/)
    expect(p.auto_approved_tools).toBe(original)
    expect(p.denials).toBeUndefined()
  })

  it('evaluateTaskBrake on the helper uses the parent counters and baseline', () => {
    const p = makeFakeConversation({ input_tokens: 1000, output_tokens: 500 })
    const h = createHelperConversation(p)
    const baseline = snapshotTaskTokenBaseline(h)
    expect(baseline.input_tokens).toBe(1000)
    expect(evaluateTaskBrake({ baseline, maxTaskTokens: 100 }, h)).toBeNull()
    p.input_tokens = 1090
    h.output_tokens = 520
    expect(evaluateTaskBrake({ baseline, maxTaskTokens: 100 }, h)).toEqual({
      unit: 'tokens',
      limit: 100,
      spent: 110,
    })
  })

  it('classifies every Conversation field exactly as the brief tables', () => {
    const kind = (k: string) => (HELPER_CONVERSATION_FIELDS as Record<string, string>)[k]
    for (const k of [
      'auto_shell_grants',
      'last_effective_approval_mode',
      'input_tokens',
      'output_tokens',
      'cache_read_tokens',
      'cache_write_tokens',
      'cacheTokensReported',
    ]) {
      expect(kind(k)).toBe('delegate-rw')
    }
    for (const k of [
      'id',
      'user_id',
      'session_key',
      'approval_mode',
      'channel_type',
      'linked_user_id',
      'auto_approved_tools',
      'task_approved_tools',
      'denials',
      'traceContext',
      'modelSelections',
      'modelSelectionRevision',
      'title',
      'activeTaskId',
    ]) {
      expect(kind(k)).toBe('delegate-ro')
    }
    for (const k of [
      'state',
      'turns',
      'pending_approval',
      'guardrail_doom_loop',
      'task_git_redirected',
      'git_redirect_pending',
      'compactionState',
      'contextBreakdown',
      'dynamicToolsBridgeActive',
      'created_at',
      'updated_at',
    ]) {
      expect(kind(k)).toBe('own')
    }
  })
})

import { describe, expect, it } from 'vitest'
import { ConversationState, FinishReason } from '../types'

describe('FinishReason', () => {
  it('should have correct string values for JSON serialization', () => {
    expect(FinishReason.Stop).toBe('stop')
    expect(FinishReason.Length).toBe('length')
    expect(FinishReason.ToolUse).toBe('tool_use')
    expect(FinishReason.ContentFilter).toBe('content_filter')
    expect(FinishReason.Unknown).toBe('unknown')
  })
})

describe('ConversationState', () => {
  it('should have correct string values', () => {
    expect(ConversationState.Idle).toBe('idle')
    expect(ConversationState.Processing).toBe('processing')
    expect(ConversationState.AwaitingApproval).toBe('awaiting_approval')
  })

  it('should have exactly 3 states (not more)', () => {
    const values = Object.values(ConversationState)
    expect(values).toHaveLength(3)
  })
})

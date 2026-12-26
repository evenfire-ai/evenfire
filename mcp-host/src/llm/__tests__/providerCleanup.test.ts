import { describe, expect, it, vi } from 'vitest'
import { ClaudeProvider } from '../claude'
import { OpenAIProvider } from '../openai'

describe('provider type', () => {
  it('each provider reports its own type', () => {
    const openaiClient = { chat: { completions: { create: vi.fn() } } }
    const claudeClient = { messages: { create: vi.fn() } }
    const openai = new OpenAIProvider(openaiClient as any, 'gpt-4o')
    const claude = new ClaudeProvider(claudeClient as any, 'claude-3-5-sonnet-20241022')
    expect(openai.getProviderType()).toBe('openai')
    expect(claude.getProviderType()).toBe('claude')
  })
})

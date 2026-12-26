/**
 * Phase 7 regression test: Provider cleanup validation.
 *
 * Verifies that legacy LLMProvider methods (chat, chatWithTools, chatStream)
 * and types (OpenAITool, ClaudeTool, ToolCallHandler) have been removed,
 * while SingleTurnProvider methods remain intact.
 */
import { describe, expect, it, vi } from 'vitest'
import { ClaudeProvider } from '../claude'
import { OpenAIProvider } from '../openai'

describe('Provider cleanup — legacy methods removed', () => {
  it('OpenAIProvider should NOT have chat() method', () => {
    const client = { chat: { completions: { create: vi.fn() } } }
    const provider = new OpenAIProvider(client as any, 'gpt-4o')
    expect((provider as any).chat).toBeUndefined()
  })

  it('OpenAIProvider should NOT have chatWithTools() method', () => {
    const client = { chat: { completions: { create: vi.fn() } } }
    const provider = new OpenAIProvider(client as any, 'gpt-4o')
    expect((provider as any).chatWithTools).toBeUndefined()
  })

  it('OpenAIProvider should NOT have chatStream() method', () => {
    const client = { chat: { completions: { create: vi.fn() } } }
    const provider = new OpenAIProvider(client as any, 'gpt-4o')
    expect((provider as any).chatStream).toBeUndefined()
  })

  it('ClaudeProvider should NOT have chat() method', () => {
    const client = { messages: { create: vi.fn() } }
    const provider = new ClaudeProvider(client as any, 'claude-3-5-sonnet-20241022')
    expect((provider as any).chat).toBeUndefined()
  })

  it('ClaudeProvider should NOT have chatWithTools() method', () => {
    const client = { messages: { create: vi.fn() } }
    const provider = new ClaudeProvider(client as any, 'claude-3-5-sonnet-20241022')
    expect((provider as any).chatWithTools).toBeUndefined()
  })

  it('ClaudeProvider should NOT have chatStream() method', () => {
    const client = { messages: { create: vi.fn() } }
    const provider = new ClaudeProvider(client as any, 'claude-3-5-sonnet-20241022')
    expect((provider as any).chatStream).toBeUndefined()
  })
})

describe('Provider cleanup — SingleTurnProvider methods survive', () => {
  it('Both providers should retain getProviderType()', () => {
    const openaiClient = { chat: { completions: { create: vi.fn() } } }
    const claudeClient = { messages: { create: vi.fn() } }
    const openai = new OpenAIProvider(openaiClient as any, 'gpt-4o')
    const claude = new ClaudeProvider(claudeClient as any, 'claude-3-5-sonnet-20241022')
    expect(openai.getProviderType()).toBe('openai')
    expect(claude.getProviderType()).toBe('claude')
  })
})

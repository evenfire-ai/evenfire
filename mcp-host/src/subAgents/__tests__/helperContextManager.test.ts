import { describe, expect, it, vi } from 'vitest'
import { makeFakeConversation } from '../../core/conversation/__testing__/makeFakeConversation'
import { PressureContextManager } from '../../core/extensions/contextManager'
import type { LlmPort } from '../../core/interfaces'
import type { TokenCounter } from '../../core/tokenizer/tokenCounter'
import type { ChatMessage } from '../../core/types'
import { createHelperContextManager } from '../helperContextManager'

function messages(turns: number): ChatMessage[] {
  const out: ChatMessage[] = [{ role: 'system', content: 'sys' }]
  for (let i = 0; i < turns; i++) {
    out.push({ role: 'user', content: `q${i}` }, { role: 'assistant', content: `a${i}` })
  }
  return out
}

const llmPort = {
  complete: vi.fn().mockResolvedValue({ content: 'SUMMARY', usage: undefined }),
  completeWithTools: vi.fn(),
  modelName: () => 'fake-model',
} as unknown as LlmPort

const tokenCounter = {
  providerName: 'unknown',
  modelName: 'fake-model',
  count: async (m: ChatMessage[]) => m.length,
  countSync: (m: ChatMessage[]) => m.length,
  warmup: async () => {},
  recordObservedUsage: () => {},
  lastObservedInputTokens: () => null,
} as unknown as TokenCounter

describe('helper context manager', () => {
  it('the helper context manager compacts over its threshold and keeps the parent maxMessages', async () => {
    const onCompactionEffective = vi.fn()
    const emitted: string[] = []
    const events = {
      emit: (e: { type: string }) => emitted.push(e.type),
      on: () => {},
      off: () => {},
    }
    const manager = createHelperContextManager({
      parentOptions: { maxMessages: 10, onCompactionEffective },
      maxTokens: 1_000_000,
      llmPort,
      tokenCounter,
      events,
      taskId: 'T1',
    })
    const input = messages(20)
    // Tokens are far under the window; only the parent's maxMessages makes it compact.
    const out = await manager.manage(input, makeFakeConversation())
    expect(out.length).toBeLessThan(input.length)
    // 41 messages against maxMessages 10 is the truncate tier, which never
    // calls the observer. The summarize-tier case below checks that the
    // helper drops it.
    expect(onCompactionEffective).not.toHaveBeenCalled()

    const small = messages(2)
    expect(await manager.manage(small, makeFakeConversation())).toBe(small)
  })

  it('a summarizing helper compaction does not call the parent observer (positive control: the parent manager does)', async () => {
    // 91 messages against maxMessages 100: pressure 0.91, the summarize tier.
    const input = messages(45)
    const port = () =>
      ({
        complete: vi.fn().mockResolvedValue({ content: 'SUMMARY', usage: undefined }),
        completeWithTools: vi.fn(),
        modelName: () => 'fake-model',
      }) as unknown as LlmPort

    const parentObserver = vi.fn()
    const parent = new PressureContextManager(1_000_000, undefined, port(), tokenCounter, {
      maxMessages: 100,
      onCompactionEffective: parentObserver,
    })
    await parent.manage(input, makeFakeConversation())
    expect(parentObserver).toHaveBeenCalledTimes(1)
    expect(parentObserver.mock.calls[0][0]).toMatchObject({ tier: 'summarize' })

    const onCompactionEffective = vi.fn()
    const helperPort = port()
    const helper = createHelperContextManager({
      parentOptions: { maxMessages: 100, onCompactionEffective },
      maxTokens: 1_000_000,
      llmPort: helperPort,
      tokenCounter,
      events: { emit: () => {}, on: () => {}, off: () => {} },
      taskId: 'T1',
    })
    const out = await helper.manage(input, makeFakeConversation())
    expect(out.length).toBeLessThan(input.length)
    // The summary ran, so the helper compacted on the summarize tier.
    expect(vi.mocked(helperPort.complete)).toHaveBeenCalled()
    expect(onCompactionEffective).not.toHaveBeenCalled()
  })

  it('has no workspace, so compaction writes no daily log', async () => {
    const manager = createHelperContextManager({
      parentOptions: { maxMessages: 10 },
      maxTokens: 1_000_000,
      llmPort,
      tokenCounter,
      events: { emit: () => {}, on: () => {}, off: () => {} },
      taskId: 'T1',
    })
    expect((manager as unknown as { workspace?: unknown }).workspace).toBeUndefined()
  })
})

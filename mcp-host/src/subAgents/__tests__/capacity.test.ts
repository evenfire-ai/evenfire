import { describe, expect, it } from 'vitest'
import { AgentStateMachine } from '../../agent/stateMachine'
import type { TaskExecutor } from '../../agent/taskExecutor'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { chainUsesOauthBroker, isOauthBrokerProvider } from '../../llm/oauthBroker'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task } from '../../queue/types'
import { HelperCapacity } from '../capacity'
import { HelperModelGate } from '../modelGate'

describe('HelperCapacity', () => {
  it('admits up to the cap and partial-admits the rest', () => {
    const c = new HelperCapacity(8)
    expect(c.admit(4)).toBe(4)
    expect(c.admit(4)).toBe(4)
    expect(c.admit(1)).toBe(0)
    c.release()
    expect(c.admit(3)).toBe(1)
    expect(c.running).toBe(8)
  })

  it('defaults to 8 and never goes below zero', () => {
    const c = new HelperCapacity()
    expect(c.admit(20)).toBe(8)
    for (let i = 0; i < 10; i++) c.release()
    expect(c.running).toBe(0)
  })
})

describe('oauth broker helpers', () => {
  it('chainUsesOauthBroker sees a fallback broker', () => {
    expect(chainUsesOauthBroker('anthropic', ['codex-subscription'])).toBe(true)
    expect(chainUsesOauthBroker('grok-subscription', [])).toBe(true)
    expect(chainUsesOauthBroker('anthropic', ['openai'])).toBe(false)
    expect(isOauthBrokerProvider('openai')).toBe(false)
  })
})

describe('AgentStateMachine helper wiring', () => {
  it('passes the per-process capacity and gate to every executor', () => {
    const agent = new AgentStateMachine(new MessageQueue(), new TaskLifecycle(), {
      autoStart: false,
    })
    agent.setLLMProvider(
      { completeSingleTurn: () => undefined, getProviderType: () => 'openai' as const } as never,
      'gpt-4o'
    )
    const make = (id: string): { helperCapacity?: unknown; helperModelGate?: unknown } => {
      const task = {
        id,
        source: 'channel',
        status: 'processing',
        priority: 'normal',
        createdAt: new Date(),
        conversationHistory: [],
      } as unknown as Task
      const executor = (
        agent as unknown as { createTaskExecutor(t: Task): TaskExecutor }
      ).createTaskExecutor(task)
      return (executor as unknown as { deps: never }).deps
    }
    const a = make('task-cap-a')
    const b = make('task-cap-b')
    expect(a.helperCapacity).toBeInstanceOf(HelperCapacity)
    expect(a.helperModelGate).toBeInstanceOf(HelperModelGate)
    expect(b.helperCapacity).toBe(a.helperCapacity)
    expect(b.helperModelGate).toBe(a.helperModelGate)
  })
})

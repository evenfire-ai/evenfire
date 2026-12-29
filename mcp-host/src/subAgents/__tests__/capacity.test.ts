import { describe, expect, it } from 'vitest'
import { AgentStateMachine } from '../../agent/stateMachine'
import type { TaskExecutor } from '../../agent/taskExecutor'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { chainUsesOauthBroker, isOauthBrokerProvider } from '../../llm/oauthBroker'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task } from '../../queue/types'
import { HelperCapacity, type HelperSlot } from '../capacity'
import { HelperModelGate } from '../modelGate'

describe('HelperCapacity', () => {
  it('admits slots up to the cap and partial-admits the rest', () => {
    const c = new HelperCapacity(8)
    const first = c.admitSlots(4)
    expect(first).toHaveLength(4)
    expect(c.admitSlots(4)).toHaveLength(4)
    expect(c.admitSlots(1)).toHaveLength(0)
    first[0]!.release()
    expect(c.admitSlots(3)).toHaveLength(1)
    expect(c.running).toBe(8)
  })

  it('defaults to 8 and never goes below zero', () => {
    const c = new HelperCapacity()
    const slots = c.admitSlots(20)
    expect(slots).toHaveLength(8)
    for (let i = 0; i < 10; i++) for (const slot of slots) slot.release()
    expect(c.running).toBe(0)
  })
})

describe('HelperCapacity slots', () => {
  const never = new AbortController().signal

  it('one giveBack leaves 7 and admitSlots(1) gets the slot', () => {
    const c = new HelperCapacity(8)
    const slots = c.admitSlots(8)
    expect(slots).toHaveLength(8)
    expect(c.running).toBe(8)
    slots[0]!.giveBack()
    expect(slots[0]!.held).toBe(false)
    expect(c.running).toBe(7)
    expect(c.admitSlots(1)).toHaveLength(1)
    expect(c.running).toBe(8)
  })

  it('retake waits FIFO and beats a later admitSlots', async () => {
    const c = new HelperCapacity(2)
    const [a, b] = c.admitSlots(2) as [HelperSlot, HelperSlot]
    a.giveBack()
    b.giveBack()
    const [x, y] = c.admitSlots(2) as [HelperSlot, HelperSlot]
    const order: string[] = []
    const ra = a.retake(never).then(() => order.push('a'))
    const rb = b.retake(never).then(() => order.push('b'))
    expect(c.admitSlots(1)).toHaveLength(0)
    x.release()
    await ra
    expect(a.held).toBe(true)
    expect(order).toEqual(['a'])
    expect(c.admitSlots(1)).toHaveLength(0)
    y.release()
    await rb
    expect(order).toEqual(['a', 'b'])
    expect(c.running).toBe(2)
  })

  it('a slot freed by another slot release goes to the oldest waiter', async () => {
    const c = new HelperCapacity(1)
    const [a] = c.admitSlots(1) as [HelperSlot]
    a.giveBack()
    const [b] = c.admitSlots(1) as [HelperSlot]
    expect(b).toBeDefined()
    const r = a.retake(never)
    expect(c.admitSlots(1)).toHaveLength(0)
    b.release()
    await r
    expect(a.held).toBe(true)
    expect(c.running).toBe(1)
  })

  it('retake takes a free slot at once', async () => {
    const c = new HelperCapacity(2)
    const [a] = c.admitSlots(1) as [HelperSlot]
    a.giveBack()
    await a.retake(never)
    expect(a.held).toBe(true)
    expect(c.running).toBe(1)
  })

  it('releasing a slot that was given back frees nothing', () => {
    const c = new HelperCapacity(8)
    const slots = c.admitSlots(8)
    slots[0]!.giveBack()
    slots[0]!.release()
    slots[0]!.release()
    expect(c.running).toBe(7)
    slots[1]!.release()
    slots[1]!.release()
    expect(c.running).toBe(6)
  })

  it('an aborted retake rejects and leaves no dead waiter', async () => {
    const c = new HelperCapacity(8)
    const slots = c.admitSlots(8)
    slots[0]!.giveBack()
    const [filler] = c.admitSlots(1) as [HelperSlot]
    const ac = new AbortController()
    const pending = slots[0]!.retake(ac.signal)
    const reason = new Error('stop')
    ac.abort(reason)
    await expect(pending).rejects.toBe(reason)
    expect(slots[0]!.held).toBe(false)
    filler.release()
    expect(c.running).toBe(7)
    expect(c.admitSlots(1)).toHaveLength(1)
  })

  it('an already-aborted retake rejects at once and holds nothing', async () => {
    const c = new HelperCapacity(1)
    const [a] = c.admitSlots(1) as [HelperSlot]
    a.giveBack()
    const ac = new AbortController()
    ac.abort()
    await expect(a.retake(ac.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(a.held).toBe(false)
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

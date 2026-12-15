import { describe, expect, it, vi } from 'vitest'
import { SimpleEventEmitter } from '../../core/orchestration/eventEmitter'
import type { AgentEvent } from '../../core/types'
import { type HelperGovernedSink, createHelperEventEmitter } from '../helperEvents'

const NOW = new Date('2026-12-15T10:00:00.000Z')

function ev(type: AgentEvent['type'], data: Record<string, unknown>): AgentEvent {
  return { type, data, timestamp: NOW }
}

function setup(helperKey: string, consume: () => void = () => {}) {
  const coreEvents = new SimpleEventEmitter()
  const forwarded: AgentEvent[] = []
  for (const t of [
    'loop:iteration',
    'llm:completed',
    'tool:completed',
    'tool:called',
    'tool:approval_needed',
  ] as const) {
    coreEvents.on(t, e => forwarded.push(e))
  }
  const record = vi.fn()
  const governed: HelperGovernedSink = { record }
  const emitter = createHelperEventEmitter({
    taskId: 'T1',
    helperKey,
    coreEvents,
    consumeParentIteration: consume,
    governed,
  })
  return { emitter, forwarded, record }
}

describe('helper event emitter', () => {
  it('two helpers at the same loop iteration and frozen clock record distinct keys with the marker', () => {
    const a = setup('h1')
    const b = setup('h2')
    for (const s of [a, b]) {
      s.emitter.emit(ev('loop:iteration', { iteration: 0, messageCount: 1 }))
      s.emitter.emit(ev('llm:completed', { iteration: 0 }))
    }
    const ka = a.record.mock.calls[0]![1] as string
    const kb = b.record.mock.calls[0]![1] as string
    expect(ka).toBe(`task:T1:helper:h1:llm:${NOW.getTime()}-1`)
    expect(kb).toBe(`task:T1:helper:h2:llm:${NOW.getTime()}-1`)
    expect(ka).not.toBe(kb)
    expect(a.record.mock.calls[0]![0]).toBe('llm_call')
    expect(a.record.mock.calls[0]![2]).toEqual({ status: 'succeeded', attempt: 1, helper: 'h1' })
    expect(a.forwarded.find(e => e.type === 'llm:completed')!.data.helper).toBe('h1')
  })

  it('the llm key uses the cumulative count across re-entries', () => {
    const { emitter, record } = setup('h1')
    emitter.emit(ev('loop:iteration', { iteration: 0 }))
    emitter.emit(ev('loop:iteration', { iteration: 1 }))
    emitter.emit(ev('loop:iteration', { iteration: 0 }))
    emitter.emit(ev('llm:completed', { iteration: 0 }))
    expect(record.mock.calls[0]![1]).toBe(`task:T1:helper:h1:llm:${NOW.getTime()}-3`)
    expect(record.mock.calls[0]![2]).toMatchObject({ attempt: 3 })
    expect(emitter.iterations()).toBe(3)
  })

  it('loop:iteration consumes the parent budget and its throw propagates', () => {
    const consume = vi.fn()
    const { emitter, forwarded } = setup('h1', consume)
    emitter.emit(ev('loop:iteration', { iteration: 0 }))
    expect(consume).toHaveBeenCalledTimes(1)
    expect(emitter.iterations()).toBe(1)

    consume.mockImplementation(() => {
      throw new Error('parent budget')
    })
    expect(() => emitter.emit(ev('loop:iteration', { iteration: 1 }))).toThrow('parent budget')
    // The failed iteration is neither counted nor forwarded.
    expect(emitter.iterations()).toBe(1)
    expect(forwarded.filter(e => e.type === 'loop:iteration')).toHaveLength(1)
  })

  it('tool:approval_needed never reaches coreEvents; tool:called and tool:completed do, marked', () => {
    const { emitter, forwarded, record } = setup('h1')
    emitter.emit(ev('tool:approval_needed', { toolName: 'x' }))
    emitter.emit(ev('tool:called', { toolName: 'x' }))
    emitter.emit(
      ev('tool:completed', {
        toolName: 'x',
        toolCallId: 'c1',
        is_error: true,
        toolKind: 'mcp_server_tool',
        toolSourceRef: ' srv ',
      })
    )
    expect(forwarded.map(e => e.type)).toEqual(['tool:called', 'tool:completed'])
    expect(forwarded.every(e => e.data.helper === 'h1')).toBe(true)
    expect(record).toHaveBeenCalledTimes(1)
    expect(record).toHaveBeenCalledWith(
      'tool_call',
      'task:T1:helper:h1:tool:c1',
      {
        status: 'failed',
        tool_name: 'x',
        tool_kind: 'mcp_server_tool',
        tool_source_ref: 'srv',
        helper: 'h1',
      },
      NOW
    )
  })

  it('on and off act on the helper own listeners', () => {
    const { emitter } = setup('h1')
    const h = vi.fn()
    emitter.on('tool:called', h)
    emitter.emit(ev('tool:called', { toolName: 'x' }))
    expect(h).toHaveBeenCalledTimes(1)
    emitter.off('tool:called', h)
    emitter.emit(ev('tool:called', { toolName: 'x' }))
    expect(h).toHaveBeenCalledTimes(1)
  })
})

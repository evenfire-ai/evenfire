import { describe, expect, it, vi } from 'vitest'
import { SimpleEventEmitter } from '../../core/orchestration/eventEmitter'
import type { AgentEvent } from '../../core/types'
import {
  GOVERNED_SOURCE_EVENT_ID_MAX_CHARS,
  type HelperGovernedSink,
  createHelperEventEmitter,
} from '../helperEvents'

const NOW = new Date('2026-12-15T10:00:00.000Z')

/**
 * Copied from control-api, the source of truth:
 * control-api/src/services/tracing/workflowRunBindingResolver.ts:15-16
 * (`TASK_EVENT_SOURCE`). An mcp-host run event whose source id does not match
 * gets no binding, so control-api refuses it and mcp-host drops it.
 */
const CONTROL_API_TASK_EVENT_SOURCE =
  /^task:([^:]{1,128}):(start|end|llm:[^:]+|tool:[^:]+|approval:[^:]+:[^:]+)$/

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
    const a = setup('1-0')
    const b = setup('1-1')
    for (const s of [a, b]) {
      s.emitter.emit(ev('loop:iteration', { iteration: 0, messageCount: 1 }))
      s.emitter.emit(ev('llm:completed', { iteration: 0 }))
    }
    const ka = a.record.mock.calls[0]![1] as string
    const kb = b.record.mock.calls[0]![1] as string
    expect(ka).toBe(`task:T1:llm:h1-0-${NOW.getTime()}-1`)
    expect(kb).toBe(`task:T1:llm:h1-1-${NOW.getTime()}-1`)
    expect(ka).not.toBe(kb)
    expect(a.record.mock.calls[0]![0]).toBe('llm_call')
    expect(a.record.mock.calls[0]![2]).toEqual({ status: 'succeeded', attempt: 1 })
    expect(a.forwarded.find(e => e.type === 'llm:completed')!.data.helper).toBe('1-0')
  })

  it('the llm key uses the cumulative count across re-entries', () => {
    const { emitter, record } = setup('1-0')
    emitter.emit(ev('loop:iteration', { iteration: 0 }))
    emitter.emit(ev('loop:iteration', { iteration: 1 }))
    emitter.emit(ev('loop:iteration', { iteration: 0 }))
    emitter.emit(ev('llm:completed', { iteration: 0 }))
    expect(record.mock.calls[0]![1]).toBe(`task:T1:llm:h1-0-${NOW.getTime()}-3`)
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
    const { emitter, forwarded, record } = setup('1-0')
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
    expect(forwarded.every(e => e.data.helper === '1-0')).toBe(true)
    expect(record).toHaveBeenCalledTimes(1)
    expect(record).toHaveBeenCalledWith(
      'tool_call',
      'task:T1:tool:h1-0-c1',
      {
        status: 'failed',
        tool_name: 'x',
        tool_kind: 'mcp_server_tool',
        tool_source_ref: 'srv',
      },
      NOW
    )
  })

  describe('source event ids match control-api TASK_EVENT_SOURCE', () => {
    const TASK = 'ab4f0a62-3c4e-4f9b-9d51-1f1b9c2a7e10'
    function keysFor(helperKey: string, completed: Record<string, unknown>, taskId = TASK) {
      const coreEvents = new SimpleEventEmitter()
      const record = vi.fn()
      const emitter = createHelperEventEmitter({
        taskId,
        helperKey,
        coreEvents,
        consumeParentIteration: () => {},
        governed: { record },
      })
      emitter.emit(ev('loop:iteration', { iteration: 0 }))
      emitter.emit(ev('llm:completed', { iteration: 0 }))
      emitter.emit(ev('tool:completed', { toolName: 'system_info', ...completed }))
      const ids = record.mock.calls.map(call => call[1] as string)
      return { llm: ids[0]!, tool: ids[1]! }
    }

    function occurrence(id: string): string | undefined {
      return CONTROL_API_TASK_EVENT_SOURCE.exec(id)?.[2]
    }

    it('llm and tool ids of a helper resolve to the task, as the parent ids do', () => {
      const { llm, tool } = keysFor('1-0', { toolCallId: 'call_abc123' })
      expect(llm).toBe(`task:${TASK}:llm:h1-0-${NOW.getTime()}-1`)
      expect(tool).toBe(`task:${TASK}:tool:h1-0-call_abc123`)
      for (const id of [llm, tool]) {
        expect(CONTROL_API_TASK_EVENT_SOURCE.exec(id)?.[1]).toBe(TASK)
      }
      expect(occurrence(llm)).toBe(`llm:h1-0-${NOW.getTime()}-1`)
      expect(occurrence(tool)).toBe('tool:h1-0-call_abc123')
      // The parent's own shapes, for comparison.
      expect(occurrence(`task:${TASK}:llm:${NOW.getTime()}-0`)).toBeDefined()
      expect(occurrence(`task:${TASK}:tool:call_abc123`)).toBeDefined()
    })

    it('a call id with a colon, and the colon fallback for a missing call id, stay inside the grammar and distinct', () => {
      const colon = keysFor('2-3', { toolCallId: 'srv:call:7' }).tool
      const underscore = keysFor('2-3', { toolCallId: 'srv_call_7' }).tool
      const escapedLookalike = keysFor('2-3', { toolCallId: 'srv%3Acall%3A7' }).tool
      const fallback = keysFor('2-3', {}).tool
      for (const id of [colon, underscore, escapedLookalike, fallback]) {
        expect(occurrence(id)).toMatch(/^tool:h2-3-/)
      }
      expect(colon).toBe(`task:${TASK}:tool:h2-3-srv%3Acall%3A7`)
      expect(fallback).toBe(`task:${TASK}:tool:h2-3-system_info%3A${NOW.getTime()}`)
      expect(new Set([colon, underscore, escapedLookalike]).size).toBe(3)
    })

    it('an over-long call id under a 128-character task id stays within 256 characters, distinct and inside the grammar', () => {
      const longTask = 't'.repeat(128)
      const a = keysFor('1-0', { toolCallId: `${'x'.repeat(300)}a` }, longTask).tool
      const b = keysFor('1-0', { toolCallId: `${'x'.repeat(300)}b` }, longTask).tool
      const shortCall = keysFor('1-0', { toolCallId: 'call_1' }, longTask)
      for (const id of [a, b, shortCall.llm, shortCall.tool]) {
        expect(id.length).toBeLessThanOrEqual(GOVERNED_SOURCE_EVENT_ID_MAX_CHARS)
        expect(CONTROL_API_TASK_EVENT_SOURCE.exec(id)?.[1]).toBe(longTask)
      }
      expect(a.length).toBe(GOVERNED_SOURCE_EVENT_ID_MAX_CHARS)
      expect(a).not.toBe(b)
      expect(shortCall.tool).toBe(`task:${longTask}:tool:h1-0-call_1`)
    })
  })

  describe('approval request id on an approved tool call', () => {
    const completed = (id: string) =>
      ev('tool:completed', { toolCallId: id, toolName: 'shell_exec', is_error: false })

    it('after correlateApproval the tool_call for that id carries the request id, and the next one carries none', () => {
      const { emitter, record } = setup('1-0')
      emitter.correlateApproval('c1', 'r1')
      emitter.emit(completed('c1'))
      emitter.emit(completed('c1'))
      const toolCalls = record.mock.calls.filter(call => call[0] === 'tool_call')
      expect(toolCalls).toHaveLength(2)
      expect(toolCalls[0]![4]).toBe('r1')
      expect(toolCalls[1]![4]).toBeUndefined()
    })

    it('a correlation waits for its own call id and does not leak onto another call or an llm_call', () => {
      const { emitter, record } = setup('1-0')
      emitter.correlateApproval('c1', 'r1')
      emitter.emit(ev('llm:completed', { iteration: 0 }))
      emitter.emit(completed('c2'))
      emitter.emit(completed('c1'))
      expect(record.mock.calls.map(call => [call[0], call[4]])).toEqual([
        ['llm_call', undefined],
        ['tool_call', undefined],
        ['tool_call', 'r1'],
      ])
    })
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

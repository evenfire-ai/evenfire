import { afterEach, describe, expect, it, vi } from 'vitest'
import { VISUAL_INPUT_LIMITS } from '../../visualInput/policy'
import {
  TaskExecutionBudget,
  TaskLimitError,
  parseTaskExecutionBudget,
} from '../taskExecutionBudget'

afterEach(() => vi.useRealTimers())
describe('TaskExecutionBudget', () => {
  it('reports the same remaining active deadline across approval pause and restore', () => {
    vi.useFakeTimers()
    let now = 0
    const first = new TaskExecutionBudget(100, 2, () => now)
    first.start(new AbortController())
    now = 25
    expect(first.remainingDurationMs).toBe(75)
    const saved = first.pause()
    now = 10000
    expect(first.remainingDurationMs).toBe(75)
    const restored = new TaskExecutionBudget(200, 4, () => now)
    restored.restore(saved)
    expect(restored.remainingDurationMs).toBe(75)
    restored.start(new AbortController())
    now += 20
    expect(restored.remainingDurationMs).toBe(55)
    now += 80
    expect(restored.remainingDurationMs).toBe(0)
    restored.pause()
  })
  it('retains consumption across approvals and restart, excluding approval wait', async () => {
    vi.useFakeTimers()
    let now = 0
    const first = new TaskExecutionBudget(100, 2, () => now)
    first.start(new AbortController())
    first.consumeIteration()
    now = 40
    const saved = first.pause()
    now = 10000
    const restored = new TaskExecutionBudget(200, 20, () => now)
    restored.restore(saved)
    expect(restored.durationMs).toBe(100)
    expect(restored.maxIterations).toBe(2)
    const controller = new AbortController()
    restored.start(controller)
    restored.consumeIteration()
    expect(restored.remainingIterations).toBe(0)
    expect(() => restored.consumeIteration()).toThrow(TaskLimitError)
    await vi.advanceTimersByTimeAsync(59)
    expect(controller.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(controller.signal.reason.code).toBe('TASK_DURATION_LIMIT')
    restored.pause()
    expect(vi.getTimerCount()).toBe(0)
  })
  it('clears its timer on successful completion', async () => {
    vi.useFakeTimers()
    const budget = new TaskExecutionBudget(100, 2)
    const controller = new AbortController()
    budget.start(controller)
    budget.pause()
    await vi.advanceTimersByTimeAsync(200)
    expect(controller.signal.aborted).toBe(false)
  })
  it('refuses exhausted restored time before work starts', () => {
    const budget = new TaskExecutionBudget(100, 2)
    budget.restore({ elapsedActiveMs: 100, iterationsUsed: 1, durationMs: 100, maxIterations: 2 })
    expect(() => budget.start(new AbortController())).toThrow(TaskLimitError)
  })
  describe('clock-only pause', () => {
    function active(duration = 100) {
      vi.useFakeTimers()
      let now = 0
      const budget = new TaskExecutionBudget(duration, 5, () => now)
      const controller = new AbortController()
      budget.start(controller)
      return {
        budget,
        controller,
        advance(ms: number) {
          now += ms
          vi.advanceTimersByTime(ms)
        },
      }
    }
    it('stops the clock and clears the timer while paused', () => {
      const { budget, controller, advance } = active()
      advance(40)
      budget.pauseClock()
      advance(10 * budget.remainingDurationMs)
      expect(budget.remainingDurationMs).toBe(60)
      expect(controller.signal.aborted).toBe(false)
    })
    it('aborts after the remaining time once resumed', () => {
      const { budget, controller, advance } = active()
      advance(40)
      budget.pauseClock()
      advance(5000)
      budget.resumeClock(controller)
      advance(59)
      expect(controller.signal.aborted).toBe(false)
      advance(1)
      expect(controller.signal.aborted).toBe(true)
      expect(controller.signal.reason).toBeInstanceOf(TaskLimitError)
    })
    it('keeps the same visualInputs open across pause and resume', () => {
      const { budget, controller, advance } = active()
      const visualInputs = budget.visualInputs
      advance(10)
      budget.pauseClock()
      expect(budget.visualInputs).toBe(visualInputs)
      expect(visualInputs.isClosed).toBe(false)
      budget.resumeClock(controller)
      expect(budget.visualInputs).toBe(visualInputs)
      expect(() => budget.visualInputs.consumeRead(1)).not.toThrow()
      expect(budget.visualInputs.readBytes).toBe(1)
    })
    it('treats a double pause and a double resume as no-ops', () => {
      const { budget, controller, advance } = active()
      advance(30)
      budget.pauseClock()
      advance(1000)
      budget.pauseClock()
      expect(budget.remainingDurationMs).toBe(70)
      budget.resumeClock(controller)
      advance(20)
      budget.resumeClock(controller)
      expect(budget.remainingDurationMs).toBe(50)
      advance(50)
      expect(controller.signal.aborted).toBe(true)
    })
    it('aborts instead of throwing when resuming a spent budget', () => {
      vi.useFakeTimers()
      const budget = new TaskExecutionBudget(100, 2, () => 0)
      budget.restore({ elapsedActiveMs: 100, iterationsUsed: 0, durationMs: 100, maxIterations: 2 })
      const controller = new AbortController()
      expect(() => budget.resumeClock(controller)).not.toThrow()
      expect(controller.signal.aborted).toBe(true)
      expect(controller.signal.reason).toBeInstanceOf(TaskLimitError)
    })
  })
  it.each([
    null,
    {},
    { elapsedActiveMs: -1, iterationsUsed: 0 },
    { elapsedActiveMs: 0, iterationsUsed: NaN },
    {
      elapsedActiveMs: 0,
      iterationsUsed: 0,
      durationMs: 1,
      maxIterations: 1,
      visualReadBytes: VISUAL_INPUT_LIMITS.readBytesPerTurn + 1,
    },
  ])('rejects invalid durable accounting %s', value => {
    expect(() => parseTaskExecutionBudget(value)).toThrow('Invalid task execution budget')
  })
})

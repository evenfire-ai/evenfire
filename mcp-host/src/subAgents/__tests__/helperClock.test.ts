import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHelperClock } from '../helperClock.js'

describe('createHelperClock', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('aborts after limitMs of running time with a TimeoutError reason', () => {
    const clock = createHelperClock(1000)
    vi.advanceTimersByTime(999)
    expect(clock.signal.aborted).toBe(false)
    vi.advanceTimersByTime(1)
    expect(clock.signal.aborted).toBe(true)
    expect(clock.signal.reason).toBeInstanceOf(DOMException)
    expect((clock.signal.reason as DOMException).name).toBe('TimeoutError')
  })

  it('does not count paused time', () => {
    const clock = createHelperClock(1000)
    vi.advanceTimersByTime(100)
    clock.pause()
    vi.advanceTimersByTime(10_000)
    expect(clock.signal.aborted).toBe(false)
    clock.resume()
    vi.advanceTimersByTime(899)
    expect(clock.signal.aborted).toBe(false)
    vi.advanceTimersByTime(1)
    expect(clock.signal.aborted).toBe(true)
  })

  it('pause and resume are idempotent', () => {
    const clock = createHelperClock(1000)
    vi.advanceTimersByTime(100)
    clock.pause()
    vi.advanceTimersByTime(50)
    clock.pause()
    vi.advanceTimersByTime(5000)
    clock.resume()
    vi.advanceTimersByTime(300)
    clock.resume()
    vi.advanceTimersByTime(599)
    expect(clock.signal.aborted).toBe(false)
    vi.advanceTimersByTime(1)
    expect(clock.signal.aborted).toBe(true)
  })

  it('dispose clears the timer without aborting, and later calls do nothing', () => {
    const clock = createHelperClock(1000)
    expect(vi.getTimerCount()).toBe(1)
    clock.dispose()
    expect(vi.getTimerCount()).toBe(0)
    clock.pause()
    clock.resume()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(5000)
    expect(clock.signal.aborted).toBe(false)
  })

  it('resume after an abort does nothing', () => {
    const clock = createHelperClock(100)
    vi.advanceTimersByTime(100)
    expect(clock.signal.aborted).toBe(true)
    clock.resume()
    expect(vi.getTimerCount()).toBe(0)
  })
})

export type TimerId = number

type Timer = { id: TimerId; at: number; fn: () => void; label: string }

/**
 * Three clocks that move only when a test moves them: the server's wall clock, the client's wall
 * clock, which may be wrong by `clientSkewMs`, and the monotonic one, on which every timer runs and
 * which stops while the machine sleeps.
 */
export class SimClock {
  clientSkewMs = 0
  private mono = 0
  private timers: Timer[] = []
  private nextId = 1

  constructor(private trueMs = Date.UTC(2026, 11, 22, 12)) {}

  serverNow(): number {
    return this.trueMs
  }

  clientNow(): number {
    return this.trueMs + this.clientSkewMs
  }

  monoNow(): number {
    return this.mono
  }

  setTimeout(fn: () => void, ms: number, label: string): TimerId {
    const id = this.nextId++
    this.timers.push({ id, at: this.mono + Math.max(0, ms), fn, label })
    return id
  }

  clearTimeout(id: TimerId | null): void {
    this.timers = this.timers.filter(t => t.id !== id)
  }

  pendingTimers(): ReadonlyArray<Readonly<Omit<Timer, 'fn'>>> {
    return this.timers
  }

  private next(): Timer | null {
    // `timers` keeps the order in which they were set, which breaks the ties.
    return this.timers.reduce<Timer | null>((a, b) => (a && a.at <= b.at ? a : b), null)
  }

  nextTimerAt(): number | null {
    return this.next()?.at ?? null
  }

  /** Runs the earliest timer due by `limit`, at its own instant. False when there is none. */
  fireNextDue(limit: number): boolean {
    const timer = this.next()
    if (!timer || timer.at > limit) return false
    this.clearTimeout(timer.id)
    this.moveTo(timer.at)
    timer.fn()
    return true
  }

  /** Moves every clock on to the monotonic instant `mono`, without running timers. */
  moveTo(mono: number): void {
    if (mono <= this.mono) return
    this.trueMs += mono - this.mono
    this.mono = mono
  }

  /** The machine sleeps: time passes for everyone but the timers. */
  sleep(ms: number): void {
    this.trueMs += ms
  }
}

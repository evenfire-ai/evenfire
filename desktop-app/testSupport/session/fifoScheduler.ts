import type { StepScheduler } from './simNetwork.js'

type Step = { label: string; release: () => void; done: Promise<unknown> }

/** No test needs as many, nor waits as long for a step that somebody is about to ask for. */
const MAX_STEPS = 100_000
const MAX_EMPTY_WAITS = 1_000

const flush = () => new Promise<void>(resolve => setImmediate(resolve))

/** Runs the steps in the order in which they were asked for, or one by its label. */
export class FifoScheduler implements StepScheduler {
  private steps: Step[] = []
  private ran = 0
  private emptyWaits = 0

  schedule<T>(task: Promise<T>, label = ''): Promise<T> {
    let release!: () => void
    const done = new Promise<void>(resolve => (release = resolve)).then(() => task)
    this.steps.push({ label, release, done })
    return done
  }

  count(): number {
    return this.steps.length
  }

  labels(): string[] {
    return this.steps.map(step => step.label)
  }

  private async runAt(index: number): Promise<void> {
    this.ran += 1
    this.emptyWaits = 0
    if (this.ran > MAX_STEPS)
      throw new Error(`steps without end, the last: ${this.steps[index]!.label}`)
    const [step] = this.steps.splice(index, 1)
    step!.release()
    await step!.done
    await flush()
  }

  /** Runs the first pending step whose label starts with `label`. */
  async release(label: string): Promise<void> {
    await flush()
    const index = this.steps.findIndex(step => step.label.startsWith(label))
    if (index < 0) throw new Error(`no step ${label} in ${this.labels().join(', ')}`)
    await this.runAt(index)
  }

  /**
   * With no step it lets the event loop turn: a caller that loops until one appears would otherwise
   * keep it from ever appearing, and no timeout could stop that loop.
   */
  async waitNext(n: number): Promise<void> {
    if (this.steps.length === 0) {
      this.emptyWaits += 1
      if (this.emptyWaits > MAX_EMPTY_WAITS)
        throw new Error('waiting for a step that nobody asks for')
      return flush()
    }
    for (let i = 0; i < n && this.steps.length > 0; i += 1) await this.runAt(0)
  }

  async waitIdle(): Promise<void> {
    while (this.steps.length > 0) await this.runAt(0)
  }

  async waitFor<T>(p: Promise<T>): Promise<T> {
    const own = this.steps.findIndex(step => step.done === p)
    if (own >= 0) {
      await this.runAt(own)
      return p
    }
    let done = false
    const settled = () => (done = true)
    p.then(settled, settled)
    while (!done && this.steps.length > 0) await this.runAt(0)
    return p
  }
}

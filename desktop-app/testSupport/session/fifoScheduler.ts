import type { StepScheduler } from './simNetwork.js'

type Step = { label: string; release: () => void; done: Promise<unknown> }

const flush = () => new Promise<void>(resolve => setImmediate(resolve))

/** Runs the steps in the order in which they were asked for, or one by its label. */
export class FifoScheduler implements StepScheduler {
  private steps: Step[] = []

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

  async waitNext(n: number): Promise<void> {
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

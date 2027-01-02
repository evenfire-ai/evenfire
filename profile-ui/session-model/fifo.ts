import type { Scheduler } from 'fast-check'
import type { World } from './world'

/** Lets a test decide by name what happens next. By default, the oldest thing first. */
export class Fifo {
  private waiting: { label: string; go: () => void }[] = []

  asScheduler(): Scheduler {
    return this as unknown as Scheduler
  }
  schedule(task: Promise<void>, label: string): Promise<void> {
    return new Promise(resolve => {
      void task.then(() => this.waiting.push({ label, go: resolve }))
    })
  }
  count(): number {
    return this.waiting.length
  }
  async waitNext(n: number): Promise<void> {
    for (let i = 0; i < n; i += 1) this.waiting.shift()?.go()
  }
  labels(): string[] {
    return this.waiting.map(t => t.label)
  }
  /** Runs the first waiting task whose label matches, leaving the rest where they are. */
  async only(w: World, label: RegExp): Promise<void> {
    await w.flush()
    const at = this.waiting.findIndex(t => label.test(t.label))
    if (at < 0) throw new Error(`nothing matches ${label} in:\n${this.labels().join('\n')}`)
    this.waiting.splice(at, 1)[0]!.go()
    await w.flush()
  }
  /** Runs these in this order with nothing in between: what each one starts overlaps. */
  async together(w: World, labels: RegExp[]): Promise<void> {
    await w.flush()
    const tasks = labels.map(label => this.waiting.find(t => label.test(t.label)))
    if (tasks.includes(undefined)) throw new Error(`missing one in:\n${this.labels().join('\n')}`)
    this.waiting = this.waiting.filter(t => !tasks.includes(t))
    for (const t of tasks) t!.go()
    await w.flush()
  }
  /** Runs in order until a task that matches is next. */
  async until(w: World, label: RegExp): Promise<void> {
    await w.flush()
    while (this.waiting[0] && !label.test(this.waiting[0].label)) {
      this.waiting.shift()!.go()
      await w.flush()
    }
    if (!this.waiting[0]) throw new Error(`${label} never came`)
  }
}

import type { act } from './commands'
import type { Answer } from './fakeServer'
import { Fifo } from './fifo'
import { violations } from './oracle'
import { type Op, type Request, World, type WorldOptions } from './world'

/** One world in which the test decides the order. */
export class Bench {
  readonly f = new Fifo()
  readonly w: World

  private constructor(o: Partial<WorldOptions>) {
    this.w = new World(this.f.asScheduler(), {
      tabs: 2,
      locks: 'ok',
      edgeAhead: 0,
      cookie: 'ana',
      storage: 'ok',
      ...o,
    })
  }
  static async open(o: Partial<WorldOptions> = {}): Promise<Bench> {
    const b = new Bench(o)
    await b.w.settle()
    return b
  }

  async run(...commands: ReturnType<typeof act.rest>[]): Promise<void> {
    for (const c of commands) await c.run({}, this.w)
  }
  op(kind: string): Op {
    return this.w.ops.filter(o => o.kind === kind).at(-1)!
  }
  sent(path: string): Request[] {
    return this.w.requests.filter(r => r.path === path)
  }
  paths(from = 0): string[] {
    return this.w.requests.slice(from).map(r => r.path)
  }
  /** Lets everything happen except what matches, which stays on its way. */
  async allBut(label: RegExp): Promise<void> {
    await this.w.flush()
    const other = new RegExp(`^(?!.*(?:${label.source}))`)
    while (this.f.labels().some(l => other.test(l))) await this.f.only(this.w, other)
  }
  /** The next request that matches takes this long to arrive. */
  async slow(label: RegExp, ms: number): Promise<void> {
    await this.f.until(this.w, new RegExp(`${label.source} #\\d+ arrives`))
    await this.w.advance(ms)
  }
  /** Changes the answers of one route. */
  answers(path: string, change: (a: Answer) => Answer): void {
    const { server } = this.w
    const handle = server.handle.bind(server)
    server.handle = (method, p, cookie, body, asksV2) => {
      const answer = handle(method, p, cookie, body, asksV2)
      return p === path ? change(answer) : answer
    }
  }
  count(type: string): number {
    return this.w.seen.filter(e => e.type === type).length
  }
  /** Invariants broken, and the accepted cases that had to be invoked. */
  verdict(): { broken: string[]; excused: string[] } {
    const before = new Map(this.w.counts)
    const broken = violations(this.w).map(v => `${v.invariant}: ${v.detail}`)
    const excused = [...this.w.counts.keys()].filter(
      k => k.startsWith('accepted') && this.w.counts.get(k) !== before.get(k)
    )
    return { broken, excused }
  }
}

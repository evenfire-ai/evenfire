import type { SessionCredential } from '../../src/session/sessionCredential.js'
import { FifoScheduler } from './fifoScheduler.js'
import { SessionOracle, renewAt } from './sessionOracle.js'
import { SessionWorld } from './sessionWorld.js'
import type { RequestRecord, Route } from './simNetwork.js'

export const MIN = 60_000
export const KIB = 1024
export const MIB = 1024 * KIB

export const flush = () => new Promise<void>(resolve => setImmediate(resolve))

/** A signed-in desktop whose steps run in the order they were asked for. */
export class SessionScenario {
  readonly scheduler = new FifoScheduler()
  readonly world: SessionWorld
  readonly oracle: SessionOracle

  constructor(options: { maxLatencyMs?: number } = {}) {
    this.world = new SessionWorld(this.scheduler, options)
    this.oracle = new SessionOracle(this.world)
  }

  static async signedIn(options: { maxLatencyMs?: number } = {}): Promise<SessionScenario> {
    const scenario = new SessionScenario(options)
    scenario.world.login('u1')
    await scenario.world.settle()
    return scenario
  }

  get desktop() {
    return this.world.desktop
  }

  get core() {
    return this.world.desktop.core
  }

  /** The current token; throws when there is no session. */
  get credential(): SessionCredential {
    const { credential } = this.core
    if (!credential) throw new Error('there is no session')
    return credential
  }

  requests(route: Route): RequestRecord[] {
    return this.world.network.log.filter(l => l.route === route)
  }

  count(route: Route): number {
    return this.requests(route).length
  }

  get reuses(): string[] {
    return this.world.network.servers.flatMap(s => s.reuses.map(r => r.tag))
  }

  /** How many times the server's end of `sid` ended it here. */
  timesEnded(sid: string): number {
    return this.world.processes.flatMap(p => p.ended).filter(e => e.sid === sid).length
  }

  async toDeadline(offsetMs = 0): Promise<void> {
    await this.world.advanceTo(renewAt(this.credential), offsetMs)
  }

  /** Keeps the commit queue until the returned function is called. */
  async holdQueue(): Promise<() => void> {
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    void this.desktop.commit(() => held)
    await flush()
    return release
  }
}

/** The value of `promise` once it settles, and undefined until then. */
export function outcomeOf<T>(promise: Promise<T>): { value?: T; error?: unknown } {
  const outcome: { value?: T; error?: unknown } = {}
  promise.then(
    value => (outcome.value = value),
    error => (outcome.error = error)
  )
  return outcome
}

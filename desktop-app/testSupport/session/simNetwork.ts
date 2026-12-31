import {
  FakeSessionServer,
  type Reply,
  type SessionServerFaults,
  claimsOf,
  noFaults,
} from './fakeSessionServer.js'
import { INGRESS_BUFFER_BYTES, tokenCheckDelayMs } from './fakeSessionServerDriver.js'
import type { SimClock } from './simClock.js'

/** What the model needs of `fc.scheduler()`: it decides the order in which steps happen. */
export type StepScheduler = {
  schedule<T>(task: Promise<T>, label?: string): Promise<T>
  count(): number
  waitNext(n: number): Promise<void>
  waitIdle(): Promise<void>
  waitFor<T>(p: Promise<T>): Promise<T>
}

export type SimProcess = { id: number; alive: boolean }

export type Route =
  | 'login'
  | 'renew'
  | 'me'
  | 'protected'
  | 'notifications'
  | 'watchOpen'
  | 'watchPut'
  | 'logout'

/** One request as the network saw it. Instants are the server's; `order` breaks their ties. */
export type RequestRecord = {
  /** Its kind and its number, for example `renew#4`. */
  tag: string
  route: Route
  process: number
  env: number
  token?: string
  jti?: string
  sid?: string
  /** The session its flow belongs to, when it is bound to one. */
  forSid?: string
  bodyBytes: number
  bytesPerSecond: number
  order: number
  dispatchedAt: number
  arrivedAt?: number
  arrivedOrder?: number
  /** What the server answered, whether or not the answer reached the client. */
  status?: number
  retryAfterMs?: number
  /** The token of a 200. */
  issued?: string
  answeredAt?: number
  answeredOrder?: number
  /** The client stopped waiting for the answer, or its connection broke. */
  givenUp?: boolean
  endedAt?: number
  endedOrder?: number
}

export type SimReply = { status: number; token?: string; retryAfterMs?: number }

export type SimRequest = {
  route: Route
  /** The kind in the tag; the route when absent. */
  kind?: string
  token?: string
  restBaseUrl: string
  userName?: string
  forSid?: string
  bodyBytes?: number
  bytesPerSecond?: number
  signal?: AbortSignal
  /** The connection breaks this long after the dispatch, once the server has answered. */
  cutAfterMs?: number
}

export class ConnectionLost extends Error {}

/** Requests in one instant that no real burst reaches. */
export const BURST_MAX = 500

const forever = <T>() => new Promise<T>(() => {})

export const restBaseUrlOf = (env: number) => `http://rest-${env}.test`

/** The network between the simulated desktop and the servers of its two environments. */
export class SimNetwork {
  readonly faults: SessionServerFaults = noFaults()
  readonly servers: readonly [FakeSessionServer, FakeSessionServer]
  readonly log: RequestRecord[] = []
  /** Steps the clock may not pass: each one ends within its time, whatever the scheduler does. */
  readonly bounded = new Map<Promise<unknown>, number>()
  /** A loop cut short because it never let the time move. */
  readonly runaways: Route[] = []
  down = false
  /** The next request of `route` hangs on one of its ways until the scheduler releases it. */
  stallNext: { route: Route; leg: 'request' | 'response' } | null = null
  /** The answer to the next request of `route` takes `ms`, whatever else the scheduler does. */
  slowNext: { route: Route; ms: number } | null = null
  /** The next request of this route gets a 401 although the session is alive. */
  refuseNext: Route | null = null
  private orders = 0
  private tags = 0
  private burst = { at: -1, count: 0 }
  private readonly dropped = new Set<Promise<unknown>>()
  private readonly legs = new Set<Promise<unknown>>()
  private readonly bodies = new Map<() => void, SimProcess>()

  constructor(
    readonly clock: SimClock,
    readonly scheduler: StepScheduler,
    readonly maxLatencyMs = 1_500
  ) {
    const now = () => clock.serverNow()
    this.servers = [
      new FakeSessionServer(now, {}, this.faults),
      new FakeSessionServer(now, { prefix: 'b-' }, this.faults),
    ]
  }

  /** Total order of what happens: the clock does not tell two things of one instant apart. */
  nextOrder(): number {
    return (this.orders += 1)
  }

  /** The server that issued `token` or holds the session `sid`. */
  issuerOf(sid: string | undefined): FakeSessionServer {
    return this.servers.find(server => sid !== undefined && server.rows.has(sid)) ?? this.servers[0]
  }

  nameOf(id: string | undefined): string {
    return (id && this.servers.map(s => s.nameOf(id)).find(Boolean)) || 'none'
  }

  /** A step of the scheduler that ends before the clock passes `withinMs`; null: no limit. */
  async step(label: string, withinMs: number | null): Promise<void> {
    await this.boundedStep(label, withinMs)
  }

  private async boundedStep(label: string, withinMs: number | null, leg = false): Promise<boolean> {
    const step = this.scheduler.schedule(Promise.resolve(), label)
    if (withinMs !== null) this.bounded.set(step, this.clock.monoNow() + withinMs)
    if (leg) this.legs.add(step)
    await step
    this.bounded.delete(step)
    this.legs.delete(step)
    return !this.dropped.delete(step)
  }

  /** The machine goes to sleep: every connection breaks. */
  dropConnections(): void {
    for (const leg of this.legs) this.dropped.add(leg)
    for (const close of [...this.bodies.keys()]) close()
  }

  /** The process ends: what it was sending never reaches the server. */
  dropProcess(process: SimProcess): void {
    for (const [close, owner] of [...this.bodies]) if (owner === process) close()
  }

  private serve(request: SimRequest, record: RequestRecord): Reply {
    const server = this.servers[record.env]!
    const { token } = request
    if (request.route === 'login') return server.login(request.userName!)
    if (request.route === 'renew') return server.renew(token, record.tag)
    if (request.route === 'me') return server.me(token, record.tag)
    if (request.route === 'logout') return server.logout(token, record.tag)
    if (request.route === 'watchOpen')
      return this.refuses('watchOpen', server.openWatch(token!, record.tag))
    const answer = server.protectedRoute(token, record.tag)
    return this.refuses(request.route, answer)
  }

  private refuses(route: Route, answer: Reply): Reply {
    const once = this.refuseNext === route
    if (once) this.refuseNext = null
    return answer.status === 200 && (once || this.faults.refusingRoutes.has(route))
      ? { status: 401, body: { error: 'Unauthorized' }, headers: {} }
      : answer
  }

  private arrive(request: SimRequest, record: RequestRecord): SimReply {
    record.arrivedAt = this.clock.serverNow()
    record.arrivedOrder = this.nextOrder()
    const { status, body, headers } = this.serve(request, record)
    record.status = status
    const retryAfter = headers['retry-after']
    if (retryAfter !== undefined) record.retryAfterMs = Number(retryAfter) * 1000
    const { token } = body as { token?: string }
    record.issued = token
    return { status, token, retryAfterMs: record.retryAfterMs }
  }

  /** Rejects with `ConnectionLost` when no answer came. A dead process hears nothing. */
  request(process: SimProcess, request: SimRequest): Promise<SimReply> {
    if (!process.alive) return forever()
    const record = this.dispatch(process, request)
    if (this.runsAway(record)) return forever()
    const { signal } = request
    return new Promise((resolve, reject) => {
      const end = () => {
        record.endedAt ??= this.clock.serverNow()
        record.endedOrder ??= this.nextOrder()
        signal?.removeEventListener('abort', giveUp)
      }
      const giveUp = () => {
        record.givenUp = true
        end()
        if (process.alive) reject(new ConnectionLost())
      }
      signal?.addEventListener('abort', giveUp, { once: true })
      const exchange = request.bodyBytes
        ? this.sendWithBody(process, request, record)
        : this.exchange(request, record)
      void exchange.then(
        reply => {
          if (!process.alive || record.givenUp) return
          record.answeredAt = this.clock.serverNow()
          record.answeredOrder = this.nextOrder()
          end()
          resolve(reply)
        },
        () => {
          if (process.alive && !record.givenUp) giveUp()
        }
      )
    })
  }

  private dispatch(process: SimProcess, request: SimRequest): RequestRecord {
    const { token } = request
    const claims = token ? claimsOf(token) : undefined
    const env = [0, 1].find(n => restBaseUrlOf(n) === request.restBaseUrl)
    if (env === undefined) throw new Error(`no server at ${request.restBaseUrl}`)
    const record: RequestRecord = {
      tag: `${request.kind ?? request.route}#${(this.tags += 1)}`,
      route: request.route,
      process: process.id,
      env,
      token,
      jti: claims?.jti,
      sid: claims?.sid,
      forSid: request.forSid,
      bodyBytes: request.bodyBytes ?? 0,
      bytesPerSecond: request.bytesPerSecond ?? Infinity,
      order: this.nextOrder(),
      dispatchedAt: this.clock.serverNow(),
    }
    this.log.push(record)
    return record
  }

  private runsAway({ route, dispatchedAt }: RequestRecord): boolean {
    if (this.burst.at !== dispatchedAt) this.burst = { at: dispatchedAt, count: 0 }
    this.burst.count += 1
    if (this.burst.count === BURST_MAX + 1) this.runaways.push(route)
    return this.burst.count > BURST_MAX
  }

  private async exchange(request: SimRequest, record: RequestRecord): Promise<SimReply> {
    const stalled = this.stallNext?.route === request.route ? this.stallNext.leg : null
    if (stalled) this.stallNext = null
    const slowMs = this.slowNext?.route === request.route ? this.slowNext.ms : null
    if (slowMs !== null) this.slowNext = null
    const leg = async (way: 'request' | 'response') => {
      const limit = stalled === way ? null : this.maxLatencyMs
      if (!(await this.boundedStep(`${record.tag}:${way}`, limit, true))) throw new ConnectionLost()
    }
    if (this.down) {
      await leg('request')
      throw new ConnectionLost()
    }
    await leg('request')
    const reply = this.arrive(request, record)
    if (request.cutAfterMs !== undefined) {
      const left = record.dispatchedAt + request.cutAfterMs - this.clock.serverNow()
      await new Promise<void>(resolve => this.clock.setTimeout(resolve, left, 'cut'))
      throw new ConnectionLost()
    }
    if (slowMs !== null) {
      const wait = new Promise<void>(resolve => this.clock.setTimeout(resolve, slowMs, 'slow'))
      this.legs.add(wait)
      await wait
      this.legs.delete(wait)
      if (this.dropped.delete(wait)) throw new ConnectionLost()
      return reply
    }
    await leg('response')
    return reply
  }

  /** The token is checked while the body is still coming, and the answer comes at its end. */
  private sendWithBody(
    process: SimProcess,
    request: SimRequest,
    record: RequestRecord
  ): Promise<SimReply> {
    const { bodyBytes, bytesPerSecond } = record
    const latency = this.maxLatencyMs / 2
    const checkMs = tokenCheckDelayMs(bodyBytes, bytesPerSecond, INGRESS_BUFFER_BYTES, latency)
    const endMs = Math.max(checkMs, latency + (bodyBytes / bytesPerSecond) * 1000) + 1
    return new Promise((resolve, reject) => {
      if (this.down) return reject(new ConnectionLost())
      let reply: SimReply
      const check = this.clock.setTimeout(
        () => (reply = this.arrive(request, record)),
        checkMs,
        'body'
      )
      const end = this.clock.setTimeout(
        () => {
          this.bodies.delete(close)
          void this.boundedStep(`${record.tag}:response`, this.maxLatencyMs, true).then(through =>
            through ? resolve(reply) : reject(new ConnectionLost())
          )
        },
        endMs,
        'body'
      )
      const close = () => {
        this.clock.clearTimeout(check)
        this.clock.clearTimeout(end)
        this.bodies.delete(close)
        reject(new ConnectionLost())
      }
      this.bodies.set(close, process)
      request.signal?.addEventListener('abort', close, { once: true })
    })
  }
}

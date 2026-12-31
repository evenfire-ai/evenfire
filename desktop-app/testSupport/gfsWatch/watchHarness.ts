import { randomUUID } from 'node:crypto'
import {
  type GfsWatchClient,
  type GfsWatchLogger,
  type GfsWatchSessionVerdict,
  createGfsWatchClient,
} from '../../src/gfs/watchClient.js'
import { bindingOf, decodeJwtPayload } from '../../src/gfs/watchProtocol.js'
import { requestJson } from '../../src/httpClient.js'
import { sessionUuid, testSessionToken } from '../sessionTokens.js'
import { currentTest } from './currentTest.js'
import { FakeOwner } from './fakeOwner.js'
import { FakeWatchServer } from './fakeWatchServer.js'
import { USER_A } from './sessionTokens.js'
import { VirtualClock, type VirtualTimer, seededRandom } from './virtualClock.js'
import { settle, wireLedger } from './wireLedger.js'

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * The real watch client with the real `fetch` and `requestJson` against a
 * fake watch over HTTP, and every client timer on a virtual clock. Real I/O
 * is awaited with `settle()`, which waits until no request is on the wire and
 * nothing observable moves, and throws when that does not happen in time.
 */
export class WatchHarness {
  clock = new VirtualClock()
  server = new FakeWatchServer()
  client!: GfsWatchClient
  owners = new Map<number, FakeOwner>()
  hopDepth = 0
  /** Session checks the client asked for, and what the app answers to each. */
  verdicts = 0
  /** The tokens the client said the server refused. */
  refusedTokens: string[] = []
  verdict: GfsWatchSessionVerdict | (() => Promise<GfsWatchSessionVerdict>) = 'alive'
  /** What a request waits for before it gets the token. */
  tokenGate: Promise<void> | null = null
  logs: Array<{ level: 'warn' | 'error'; message: string; meta?: Record<string, unknown> }> = []
  unhandled: unknown[] = []
  private onUnhandled = (reason: unknown) => this.unhandled.push(reason)
  /** The session token as the app holds it: the client is told of a change, never of the token. */
  appToken: string | null = null
  /** Runs between a GET's response arriving and the client's handler seeing it. */
  beforeGetResponse: (() => void) | null = null
  /** PUT requests started and neither settled nor aborted; and its maximum. */
  putsInFlight = 0
  maxPutsInFlight = 0

  constructor(private seed = 1) {}

  async start(opts: { random?: () => number } = {}): Promise<this> {
    process.on('unhandledRejection', this.onUnhandled)
    await this.server.start()
    const log: GfsWatchLogger = {
      warn: (message, meta) => this.logs.push({ level: 'warn', message, meta }),
      error: (message, meta) => this.logs.push({ level: 'error', message, meta }),
    }
    const get = wireLedger.fetch(currentTest)
    const put = wireLedger.requestJson(currentTest, requestJson)
    this.client = createGfsWatchClient({
      baseUrl: () => this.server.baseUrl,
      fetch: (input, init) =>
        get(input, init).then(async res => {
          const hook = this.beforeGetResponse
          this.beforeGetResponse = null
          try {
            hook?.()
          } catch (error) {
            // The client never gets this response: release its body so the server sees the
            // close. A rejected cancel replaces the hook's error; the client logs either one.
            await res.body?.cancel(error)
            throw error
          }
          return res
        }),
      requestJson: (method, url, options) => {
        let open = true
        const done = () => {
          if (!open) return
          open = false
          this.putsInFlight -= 1
        }
        this.putsInFlight += 1
        this.maxPutsInFlight = Math.max(this.maxPutsInFlight, this.putsInFlight)
        options.signal.addEventListener('abort', done)
        const p = put(method, url, options)
        p.then(done, done)
        return p
      },
      clock: this.clock,
      random: opts.random ?? seededRandom(this.seed),
      log,
      sendWithSession: async request => {
        if (this.tokenGate) await this.tokenGate
        if (this.appToken === null) throw new Error('Not authenticated')
        return request(this.appToken)
      },
      readHopDepth: () => this.hopDepth,
      onRefused: token => {
        this.refusedTokens.push(token)
        return this.answerCheck()
      },
      checkSession: () => this.answerCheck(),
    })
    return this
  }

  private async answerCheck(): Promise<GfsWatchSessionVerdict> {
    this.verdicts += 1
    const asked = this.appToken
    const verdict = typeof this.verdict === 'function' ? await this.verdict() : this.verdict
    // The app answers `ended` once it has ended the session it asked about.
    if (verdict === 'ended' && this.appToken === asked) this.install(null)
    return verdict
  }

  async stop(): Promise<void> {
    this.client.dispose()
    try {
      await this.settle()
    } finally {
      await this.server.stop()
      await sleep(5)
      process.off('unhandledRejection', this.onUnhandled)
    }
  }

  /**
   * Another token of the session `sid` of `userId`, as a renewal issues it:
   * every call is a distinct token, and the same user has one `sid` by default.
   */
  token(userId = USER_A, sv = 1, sid = sessionUuid(`watch session of ${userId}`)): string {
    return testSessionToken('watch', { userId, sv, sid, jti: randomUUID() })
  }

  /** The app's session token setter: the client learns of every change of token. */
  install(token: string | null): void {
    if (token === this.appToken) return
    this.appToken = token
    this.client.onSession(token === null ? null : { binding: bindingOf(token) })
  }

  /** A sign-in: a session of its own, also when the user is the same. */
  async login(userId = USER_A): Promise<string> {
    const token = this.token(userId, 1, randomUUID())
    await this.publish(token)
    return token
  }

  /** The session's token is replaced by a renewal: same user, `sid` and `sv`. */
  async renew(): Promise<string> {
    const claims = decodeJwtPayload(this.appToken)
    const token = this.token(String(claims?.sub), Number(claims?.sv), String(claims?.sid))
    await this.publish(token)
    return token
  }

  async publish(token: string | null): Promise<void> {
    this.install(token)
    await this.settle()
  }

  owner(id = 1): FakeOwner {
    let o = this.owners.get(id)
    if (!o) {
      o = new FakeOwner(id)
      this.owners.set(id, o)
    }
    return o
  }

  /** The renderer's `setSubscriptions` with the `userId` of the current session. */
  async subscribe(keys: string[], id = 1, userId?: string): Promise<{ sessionExpired: boolean }> {
    const o = this.owner(id)
    const uid = userId ?? this.client.inspect().session?.binding?.userId ?? null
    const r = this.client.setSubscriptions(o, { keys, userId: uid }, o.frameToken)
    await this.settle()
    return r
  }

  isPending(handle: unknown): boolean {
    return this.clock.isPending(handle)
  }

  /**
   * Waits until no request is on the wire and neither the client, the server
   * nor the owners change for a few rounds of real I/O; throws after `maxMs`.
   */
  async settle(maxMs = 3_000): Promise<void> {
    await settle({ signature: () => this.signature(), maxMs })
  }

  private signature(): string {
    const st = this.client.inspect()
    const link = st.link as { kind: string; g?: number }
    return JSON.stringify([
      link.kind,
      link.g,
      st.put?.phase,
      st.put?.seq,
      st.sent,
      this.server.gets.length,
      this.server.gets.filter(g => g.closed).length,
      this.server.puts.length,
      this.server.puts.filter(p => p.closed || p.answered).length,
      this.server.conns.map(c => [c.alive, c.lastSeq]),
      [...this.owners.values()].map(o => o.events.length),
      this.clock.pending().length,
      this.verdicts,
      st.stop?.cause,
    ])
  }

  /** Fires the earliest pending timer (optionally only those matching) and settles. */
  async fireNext(filter?: (t: VirtualTimer) => boolean): Promise<VirtualTimer | undefined> {
    const t = this.clock.pending().find(x => (filter ? filter(x) : true))
    if (!t) return undefined
    this.clock.fire(t)
    await this.settle()
    return t
  }

  /**
   * Advances virtual time by `ms`, firing every timer due on the way. With
   * `heartbeats`, the server writes a heartbeat on every live stream each
   * `heartbeatMs`, as the registry does.
   */
  async advance(ms: number, opts: { heartbeats?: boolean } = {}): Promise<void> {
    const end = this.clock.elapsed + ms
    let nextBeat = new Map<string, number>()
    for (;;) {
      if (opts.heartbeats) {
        for (const c of this.server.openStreams()) {
          if (!nextBeat.has(c.connId)) nextBeat.set(c.connId, this.clock.elapsed + c.heartbeatMs)
        }
      }
      const t = this.clock.next()
      const beat = opts.heartbeats
        ? [...nextBeat.entries()]
            .sort((a, b) => a[1] - b[1])
            .find(([id]) => this.server.openStreams().some(c => c.connId === id))
        : undefined
      const tAt = t ? t.at : Infinity
      const bAt = beat ? beat[1] : Infinity
      const at = Math.min(tAt, bAt)
      if (at > end) break
      if (bAt <= tAt && beat) {
        this.clock.elapsed = Math.max(this.clock.elapsed, bAt)
        const conn = this.server.openStreams().find(c => c.connId === beat[0])
        nextBeat.set(beat[0], bAt + (conn?.heartbeatMs ?? 20_000))
        if (conn) this.server.frame({ type: 'heartbeat' }, conn)
      } else if (t) {
        this.clock.fire(t)
      }
      await this.settle()
      nextBeat = new Map(
        [...nextBeat].filter(([id]) => this.server.openStreams().some(c => c.connId === id))
      )
    }
    this.clock.elapsed = Math.max(this.clock.elapsed, end)
  }

  /** Polls real I/O until `pred` holds. */
  async until(pred: () => boolean, maxMs = 3_000): Promise<void> {
    const started = Date.now()
    while (!pred()) {
      if (Date.now() - started > maxMs) throw new Error('until: condition not reached')
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  }

  linkKind(): string {
    return this.client.inspect().link.kind
  }
}

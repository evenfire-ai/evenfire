import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import http from 'node:http'
import { StdioBridge } from '../src/bridge'
import { freePort } from './freePort'

interface ChildMessage {
  jsonrpc: '2.0'
  id?: number | string | null
  method?: string
  params?: { tag?: string }
}

// The child process is the only thing replaced: the SDK transport that owns it.
const child = vi.hoisted(() => ({ current: null as unknown }))
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class {
    stderr = null
    sent: ChildMessage[] = []
    onmessage?: (message: unknown) => void
    onclose?: () => void
    constructor() {
      child.current = this
    }
    async start() {}
    async send(message: ChildMessage) {
      this.sent.push(message)
    }
    async close() {
      this.onclose?.()
    }
  },
}))

interface FakeTransport {
  sent: ChildMessage[]
  onmessage: (message: unknown) => void
  onclose: () => void
}
const transport = () => child.current as FakeTransport

interface Reply {
  id: unknown
  result?: { tag?: string }
  error?: { code: number; message: string }
}
interface Call {
  clientId: number | string
  tag: string
  reply: Promise<Reply>
  /** What the reference model expects; undefined while the call is open. */
  expected?: { tag: string } | { error: string }
  /** The id and the process the message reached the child with. */
  childId: ChildMessage['id']
  owner: FakeTransport
}
type Model = Record<string, never>
interface Real {
  bridge: StdioBridge
  calls: Call[]
}

const seen = { sameIdOverlap: 0, timeouts: 0, exits: 0, lateAnswers: 0 }

function post(port: number, body: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', agent: false }, res => {
      let text = ''
      res.on('data', chunk => (text += chunk))
      res.on('end', () => resolve(JSON.parse(text) as Reply))
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

const open = (real: Real) => real.calls.filter(call => call.expected === undefined)
const pendingSize = (real: Real) =>
  (real.bridge as unknown as { pending: Map<unknown, unknown> }).pending.size

class Request implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly clientId: number | string,
    readonly schedule: (label: string) => Promise<void>,
    readonly answer: 'result' | 'error' | 'never'
  ) {}
  check = () => true
  async run(_m: Model, real: Real) {
    if (!real.bridge.isInitialized) return
    const owner = transport()
    const tag = `call-${real.calls.length}`
    if (open(real).some(call => call.clientId === this.clientId)) seen.sameIdOverlap++
    const reply = post(real.bridge.getPort(), {
      jsonrpc: '2.0',
      id: this.clientId,
      method: 'tools/call',
      params: { tag },
    })
    let message: ChildMessage | undefined
    await vi.waitFor(
      () => {
        message = owner.sent.find(m => m.params?.tag === tag)
        if (!message) throw new Error(`${tag} did not reach the child`)
      },
      { interval: 1 }
    )
    const call: Call = { clientId: this.clientId, tag, reply, childId: message!.id, owner }
    real.calls.push(call)
    if (this.answer === 'never') return
    void this.schedule(`answer ${tag}`).then(() => {
      // A process that has exited cannot answer.
      if (transport() !== owner || !real.bridge.isInitialized) return
      if (call.expected) seen.lateAnswers++
      else call.expected = this.answer === 'result' ? { tag } : { error: `failed ${tag}` }
      owner.onmessage(
        this.answer === 'result'
          ? { jsonrpc: '2.0', id: call.childId, result: { tag } }
          : { jsonrpc: '2.0', id: call.childId, error: { code: -32000, message: `failed ${tag}` } }
      )
    })
  }
  toString = () => `request(${JSON.stringify(this.clientId)}, ${this.answer})`
}

class ChildSpeaks implements fc.AsyncCommand<Model, Real> {
  constructor(readonly id: number) {}
  check = () => true
  async run(_m: Model, real: Real) {
    if (!real.bridge.isInitialized) return
    transport().onmessage({ jsonrpc: '2.0', id: this.id, method: 'roots/list' })
  }
  toString = () => `childRequest(${this.id})`
}

class ThirtySeconds implements fc.AsyncCommand<Model, Real> {
  check = () => true
  async run(_m: Model, real: Real) {
    for (const call of open(real)) {
      call.expected = { error: 'Request timeout' }
      seen.timeouts++
    }
    await vi.advanceTimersByTimeAsync(30_000)
  }
  toString = () => 'thirtySeconds'
}

class ChildExits implements fc.AsyncCommand<Model, Real> {
  check = () => true
  async run(_m: Model, real: Real) {
    if (!real.bridge.isInitialized) return
    for (const call of open(real)) call.expected = { error: 'stdio process closed' }
    seen.exits++
    transport().onclose()
    // The restart delay of the config below; far less than a request's 30 s.
    await vi.advanceTimersByTimeAsync(10)
  }
  toString = () => 'childExits'
}

describe('request correlation model', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('matches the reference model for any order of callers, answers, timeouts and child exits', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(
          fc.oneof(
            {
              weight: 6,
              arbitrary: fc.record({
                kind: fc.constant('request' as const),
                id: fc.constantFrom<number | string>(0, 1, 'a'),
                answer: fc.constantFrom('result' as const, 'error' as const, 'never' as const),
              }),
            },
            {
              weight: 2,
              arbitrary: fc.record({
                kind: fc.constant('childRequest' as const),
                id: fc.integer({ min: 0, max: 6 }),
              }),
            },
            { weight: 1, arbitrary: fc.constant({ kind: 'thirtySeconds' as const }) },
            { weight: 1, arbitrary: fc.constant({ kind: 'childExits' as const }) }
          ),
          { minLength: 1, maxLength: 14 }
        ),
        async (s, steps) => {
          const bridge = new StdioBridge({
            command: 'unused',
            args: [],
            port: await freePort(),
            healthPath: '/health',
            restartMax: 1000,
            restartDelay: 10,
            initTimeout: 1000,
            shutdownTimeout: 1000,
            logLevel: 'info',
          })
          await bridge.start()
          const real: Real = { bridge, calls: [] }
          const commands = steps.map(step => {
            if (step.kind === 'request') {
              return new Request(
                step.id,
                label => s.schedule(Promise.resolve(), label),
                step.answer
              )
            }
            if (step.kind === 'childRequest') return new ChildSpeaks(step.id)
            return step.kind === 'thirtySeconds' ? new ThirtySeconds() : new ChildExits()
          })
          try {
            await fc.scheduledModelRun(s, () => ({ model: {}, real }), commands)
            // At rest: every answer delivered, every timer fired.
            await s.waitIdle()
            await new ThirtySeconds().run({}, real)
            expect(pendingSize(real)).toBe(0)
            for (const call of real.calls) {
              const reply = await call.reply
              expect(reply.id).toBe(call.clientId)
              expect(
                reply.result ? { tag: reply.result.tag } : { error: reply.error?.message }
              ).toEqual(call.expected)
            }
          } finally {
            const stopped = bridge.stop()
            await vi.advanceTimersByTimeAsync(5000)
            await stopped
          }
        }
      ),
      { numRuns: 300 }
    )
    expect(seen.sameIdOverlap).toBeGreaterThan(0)
    expect(seen.timeouts).toBeGreaterThan(0)
    expect(seen.exits).toBeGreaterThan(0)
    expect(seen.lateAnswers).toBeGreaterThan(0)
  }, 60_000)
})

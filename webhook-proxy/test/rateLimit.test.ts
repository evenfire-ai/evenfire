import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import http, { type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { loadConfig } from '../src/config'
import { clientAddress, createRateLimiter } from '../src/rateLimit'
import { RegistryClient } from '../src/registry'
import { start } from '../src/server'

const SENDER_A = '203.0.113.10'
const SENDER_B = '203.0.113.20'

type Reply = { status: number; body: string; headers: http.IncomingHttpHeaders }

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from(
      { length: count },
      () =>
        new Promise<http.Server>((done, fail) => {
          const server = http.createServer()
          server.once('error', fail)
          server.listen(0, () => done(server))
        })
    )
  )
  const ports = servers.map(server => (server.address() as AddressInfo).port)
  await Promise.all(servers.map(server => new Promise(done => server.close(done))))
  return ports
}

/** Own proxy per test, because a test that uses up the budget affects the next one. */
async function startProxy(limit?: number) {
  const readerPaths: string[] = []
  const registryUrls: string[] = []
  const [httpPort, metricsPort, readerPort] = await freePorts(3)

  const reader = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      readerPaths.push(req.url || '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  await new Promise<void>(done => reader.listen(readerPort, done))
  cleanups.push(() => new Promise<void>(done => reader.close(() => done())))

  const config = {
    ...loadConfig(),
    httpPort,
    metricsPort,
    sandboxNamespace: 'sandbox-recipes',
    workflowApprovalReaderBaseUrl: `http://127.0.0.1:${readerPort}`,
  }
  if (limit !== undefined) config.rateLimitPerMinute = limit
  const registry = new RegistryClient(config, async url => {
    registryUrls.push(url)
    return { status: 404, body: JSON.stringify({ exists: false, reason: 'webhook_not_found' }) }
  })
  const handle = start(config, registry)
  cleanups.push(() => handle.close())

  function call(path: string, headers: Record<string, string> = {}, method = 'POST') {
    return new Promise<Reply>((done, fail) => {
      const req = http.request(
        { host: '127.0.0.1', port: httpPort, method, path, agent: false, headers },
        res => {
          const chunks: Buffer[] = []
          res.on('data', chunk => chunks.push(chunk as Buffer))
          res.on('end', () =>
            done({
              status: res.statusCode || 0,
              body: Buffer.concat(chunks).toString('utf8'),
              headers: res.headers,
            })
          )
        }
      )
      req.on('error', fail)
      req.end(method === 'POST' ? '{}' : undefined)
    })
  }

  return { call, readerPaths, registryUrls }
}

function from(address: string): Record<string, string> {
  return { 'x-forwarded-for': address }
}

describe('createRateLimiter', () => {
  it('refuses request N+1 of a window and accepts again in the next window', () => {
    vi.useFakeTimers()
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 2 })
    cleanups.push(() => limiter.stop())

    expect(limiter.check(SENDER_A)).toEqual({ allowed: true })
    expect(limiter.check(SENDER_A)).toEqual({ allowed: true })
    vi.advanceTimersByTime(20_000)
    expect(limiter.check(SENDER_A)).toEqual({
      allowed: false,
      retryAfterSeconds: 40,
      firstRefusal: true,
    })
    expect(limiter.check(SENDER_A)).toMatchObject({ allowed: false, firstRefusal: false })

    vi.advanceTimersByTime(40_000)
    expect(limiter.check(SENDER_A)).toEqual({ allowed: true })
  })

  it('removes expired addresses from memory and keeps current ones', () => {
    vi.useFakeTimers()
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 2 })
    cleanups.push(() => limiter.stop())

    limiter.check(SENDER_A)
    vi.advanceTimersByTime(30_000)
    limiter.check(SENDER_B)
    expect(limiter.size()).toBe(2)

    vi.advanceTimersByTime(30_000)
    expect(limiter.size()).toBe(1)
    vi.advanceTimersByTime(60_000)
    expect(limiter.size()).toBe(0)
  })

  it('stops its clean-up timer', () => {
    vi.useFakeTimers()
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 2 })
    expect(vi.getTimerCount()).toBe(1)
    limiter.stop()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('clientAddress', () => {
  it('uses the socket address when there is no forwarded entry', () => {
    const request = (forwarded?: string) =>
      ({
        headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
        socket: { remoteAddress: SENDER_B },
      }) as unknown as IncomingMessage

    expect(clientAddress(request())).toBe(SENDER_B)
    expect(clientAddress(request(''))).toBe(SENDER_B)
    expect(clientAddress(request(SENDER_A))).toBe(SENDER_A)
  })
})

describe('request limit per address', () => {
  it('stops reader webhooks over the limit before they are forwarded', async () => {
    const { call, readerPaths } = await startProxy(2)

    expect((await call('/webhooks/slack/one', from(SENDER_A))).status).toBe(200)
    expect((await call('/webhooks/teams/two', from(SENDER_A))).status).toBe(200)
    const refused = await call('/webhooks/telegram', from(SENDER_A))

    expect(refused.status).toBe(429)
    expect(JSON.parse(refused.body)).toEqual({ error: 'rate_limited' })
    const retryAfter = Number(refused.headers['retry-after'])
    expect(retryAfter).toBeGreaterThanOrEqual(1)
    expect(retryAfter).toBeLessThanOrEqual(60)
    expect(readerPaths).toEqual(['/webhooks/slack/one', '/webhooks/teams/two'])
  })

  it('stops recipe webhooks over the limit before the registry lookup', async () => {
    const { call, registryUrls } = await startProxy(2)
    const path = (id: string) => `/api/v1/webhook/sandbox-recipes/recipe/${id}`

    // Distinct ids, so the registry cache cannot hide a lookup.
    expect((await call(path('one'), from(SENDER_A))).status).toBe(404)
    expect((await call(path('two'), from(SENDER_A))).status).toBe(404)
    expect((await call(path('three'), from(SENDER_A))).status).toBe(429)

    expect(registryUrls.map(url => url.split('/').pop())).toEqual(['one', 'two'])
  })

  it('counts by the last forwarded address, which the sender cannot choose', async () => {
    const { call } = await startProxy(2)
    const path = '/webhooks/slack/one'

    expect((await call(path, from(`198.51.100.1, ${SENDER_A}`))).status).toBe(200)
    expect((await call(path, from(`198.51.100.2, ${SENDER_A}`))).status).toBe(200)
    expect((await call(path, from(`198.51.100.3, ${SENDER_A}`))).status).toBe(429)
    expect((await call(path, from(`198.51.100.3, ${SENDER_B}`))).status).toBe(200)
  })

  it('keeps answering health checks after the budget is used up', async () => {
    const { call } = await startProxy(1)

    expect((await call('/webhooks/telegram')).status).toBe(200)
    expect((await call('/webhooks/telegram')).status).toBe(429)
    expect((await call('/healthz', {}, 'GET')).status).toBe(200)
    expect((await call('/readyz', {}, 'GET')).status).toBe(200)
  })

  it('logs one line per address and window, without the address or the URL', async () => {
    const { call } = await startProxy(1)
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})

    for (let i = 0; i < 4; i++) await call('/webhooks/slack/private-id', from(SENDER_A))
    for (let i = 0; i < 3; i++) {
      await call('/api/v1/webhook/sandbox-recipes/recipe/private-id', from(SENDER_B))
    }

    const lines = output.mock.calls.map(([line]) => String(line))
    expect(lines.map(line => JSON.parse(line).msg)).toEqual([
      'rate_limited: path=reader',
      'rate_limited: path=recipe',
    ])
    for (const line of lines) {
      expect(line).not.toContain('private-id')
      expect(line).not.toContain(SENDER_A)
      expect(line).not.toContain(SENDER_B)
    }
  })

  it('takes the limit from the environment', async () => {
    expect(loadConfig().rateLimitPerMinute).toBe(600)
    vi.stubEnv('WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE', '1')
    const { call } = await startProxy()

    expect((await call('/webhooks/telegram', from(SENDER_A))).status).toBe(200)
    expect((await call('/webhooks/telegram', from(SENDER_A))).status).toBe(429)
  })

  it('is set in the deployed ConfigMap', () => {
    const manifest = readFileSync(
      resolve(__dirname, '../../deploy/base/webhook-ingress/webhook-proxy.yaml'),
      'utf8'
    )
    const configMap = manifest
      .split(/^---$/m)
      .find(doc => /^kind: ConfigMap$/m.test(doc) && /^ {2}name: webhook-proxy-config$/m.test(doc))
    expect(configMap).toMatch(/^ {2}WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE: "600"$/m)
  })
})

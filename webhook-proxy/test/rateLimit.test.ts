import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import http, { type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { loadConfig } from '../src/config'
import { clientAddress, createConcurrencyLimiter, createRateLimiter } from '../src/rateLimit'
import { RegistryClient } from '../src/registry'
import { start } from '../src/server'

const SENDER_A = '203.0.113.10'
const SENDER_B = '203.0.113.20'
// Two addresses of one /56 network, in different /64 networks, and one of the next /56.
const NETWORK_A = ['2001:db8:1:200::1', '2001:db8:1:2ff::1']
const NETWORK_B = '2001:db8:1:300::1'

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
async function startProxy(limit?: number, maxConcurrent?: number) {
  const readerPaths: string[] = []
  /** While true the reader keeps its requests open; `releaseReader` answers them. */
  const hold = { enabled: false }
  /** While true the reader closes the connection without an answer. */
  const broken = { enabled: false }
  const held: Array<() => void> = []
  const registryUrls: string[] = []
  const [httpPort, metricsPort, readerPort] = await freePorts(3)

  let started = 0
  const reader = http.createServer((req, res) => {
    started++
    req.resume()
    req.on('end', () => {
      readerPaths.push(req.url || '')
      if (broken.enabled) {
        req.socket.destroy()
        return
      }
      const answer = () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
      }
      if (hold.enabled) held.push(answer)
      else answer()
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
  if (maxConcurrent !== undefined) config.readerMaxConcurrentPerAddress = maxConcurrent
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

  function releaseReader() {
    hold.enabled = false
    for (const answer of held.splice(0)) answer()
  }

  /** A request the test ends or abandons itself. */
  function open(path: string, headers: Record<string, string>) {
    const req = http.request({
      host: '127.0.0.1',
      port: httpPort,
      method: 'POST',
      path,
      agent: false,
      headers,
    })
    req.on('error', (err: NodeJS.ErrnoException) => {
      // `destroy()` before an answer reports the closed socket here.
      if (err.code !== 'ECONNRESET') throw err
    })
    return req
  }

  return {
    call,
    open,
    readerPaths,
    readerStarted: () => started,
    registryUrls,
    hold,
    broken,
    releaseReader,
  }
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
    const deleted = vi.spyOn(Map.prototype, 'delete')
    const removed = () =>
      deleted.mock.calls.map(([key]) => key).filter(key => key === SENDER_A || key === SENDER_B)
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 2 })
    cleanups.push(() => limiter.stop())

    limiter.check(SENDER_A)
    vi.advanceTimersByTime(30_000)
    limiter.check(SENDER_B)
    expect(removed()).toEqual([])

    vi.advanceTimersByTime(30_000)
    expect(removed()).toEqual([SENDER_A])
    vi.advanceTimersByTime(60_000)
    expect(removed()).toEqual([SENDER_A, SENDER_B])
  })

  it('stops its clean-up timer', () => {
    vi.useFakeTimers()
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 2 })
    expect(vi.getTimerCount()).toBe(1)
    limiter.stop()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('createConcurrencyLimiter', () => {
  it('refuses above the maximum, reports the first refusal once and forgets idle addresses', () => {
    const limiter = createConcurrencyLimiter(1)
    const first = limiter.acquire(SENDER_A)
    if (!first.acquired) throw new Error('the first request must get a slot')

    expect(limiter.acquire(SENDER_A)).toEqual({ acquired: false, firstRefusal: true })
    expect(limiter.acquire(SENDER_A)).toEqual({ acquired: false, firstRefusal: false })
    expect(limiter.acquire(SENDER_B)).toMatchObject({ acquired: true })

    first.release()
    expect(limiter.acquire(SENDER_A)).toMatchObject({ acquired: true })
    // A first refusal again: the entry of the idle address was removed.
    expect(limiter.acquire(SENDER_A)).toEqual({ acquired: false, firstRefusal: true })
  })
})

describe('clientAddress', () => {
  const request = (forwarded?: string, remoteAddress: string | undefined = SENDER_B) =>
    ({
      headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
      socket: { remoteAddress },
    }) as unknown as IncomingMessage

  it('uses the socket address when there is no forwarded entry', () => {
    expect(clientAddress(request())).toBe(SENDER_B)
    expect(clientAddress(request(undefined, `::ffff:${SENDER_B}`))).toBe(SENDER_B)
    expect(clientAddress(request(''))).toBe(SENDER_B)
    expect(clientAddress(request(SENDER_A))).toBe(SENDER_A)
  })

  it.each([
    [NETWORK_A[0], '2001:db8:1:200::/56'],
    [NETWORK_A[1], '2001:db8:1:200::/56'],
    ['2001:0DB8:0001:02FF:0000:0000:0000:0001', '2001:db8:1:200::/56'],
    ['2001:db8:1:2ff:1:2:3:4', '2001:db8:1:200::/56'],
    [NETWORK_B, '2001:db8:1:300::/56'],
    ['2001:db8::', '2001:db8:0:0::/56'],
    ['::1', '0:0:0:0::/56'],
    ['fe80::1%eth0', 'fe80:0:0:0::/56'],
    ['::ffff:203.0.113.10', SENDER_A],
    ['::ffff:cb00:710a', SENDER_A],
    ['not-an-address', 'not-an-address'],
    ['a%b', 'a%b'],
  ])('counts %s as %s', (address, expected) => {
    expect(clientAddress(request(address))).toBe(expected)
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
    // Close to a whole window: the deployed limit is per minute.
    expect(retryAfter).toBeGreaterThanOrEqual(55)
    expect(retryAfter).toBeLessThanOrEqual(60)
    // A later accepted request gives a wrongly forwarded one the time to arrive.
    expect((await call('/webhooks/slack/later', from(SENDER_B))).status).toBe(200)
    expect(readerPaths).toEqual([
      '/webhooks/slack/one',
      '/webhooks/teams/two',
      '/webhooks/slack/later',
    ])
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

  it('counts the addresses of one IPv6 network as one client', async () => {
    const { call, readerPaths } = await startProxy(2)

    expect((await call('/webhooks/slack/one', from(NETWORK_A[0]))).status).toBe(200)
    expect((await call('/webhooks/slack/two', from(NETWORK_A[1]))).status).toBe(200)
    expect((await call('/webhooks/slack/three', from('2001:db8:1:2aa::1'))).status).toBe(429)
    expect((await call('/webhooks/slack/four', from(NETWORK_B))).status).toBe(200)
    expect(readerPaths).toEqual([
      '/webhooks/slack/one',
      '/webhooks/slack/two',
      '/webhooks/slack/four',
    ])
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

  it('does not start with a fractional limit', async () => {
    vi.stubEnv('WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE', '0.5')
    await expect(startProxy()).rejects.toThrow(
      'WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE must be a positive integer'
    )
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
    expect(configMap).toMatch(/^ {2}WEBHOOK_PROXY_READER_MAX_CONCURRENT_PER_ADDRESS: "40"$/m)
  })
})

describe('concurrent reader requests per address', () => {
  const slack = '/webhooks/slack/one'

  it('refuses a request above the maximum without forwarding it, and accepts again when one ends', async () => {
    const proxy = await startProxy(undefined, 2)
    proxy.hold.enabled = true
    const open = [
      proxy.call(slack, from(SENDER_A)),
      proxy.call('/webhooks/telegram', from(SENDER_A)),
    ]
    await vi.waitFor(() => expect(proxy.readerPaths).toHaveLength(2))

    const refused = await proxy.call('/webhooks/teams/refused', from(SENDER_A))
    expect(refused.status).toBe(429)
    expect(JSON.parse(refused.body)).toEqual({ error: 'rate_limited' })
    expect(refused.headers['retry-after']).toBe('1')

    proxy.releaseReader()
    expect((await Promise.all(open)).map(reply => reply.status)).toEqual([200, 200])
    expect((await proxy.call('/webhooks/slack/later', from(SENDER_A))).status).toBe(200)
    expect(proxy.readerPaths).toHaveLength(3)
    expect(proxy.readerPaths).toContain('/webhooks/slack/later')
  })

  it('does not count other addresses or recipe webhooks', async () => {
    const proxy = await startProxy(undefined, 1)
    proxy.hold.enabled = true
    const open = proxy.call(slack, from(SENDER_A))
    await vi.waitFor(() => expect(proxy.readerPaths).toHaveLength(1))
    expect((await proxy.call(slack, from(SENDER_A))).status).toBe(429)

    const other = proxy.call(slack, from(SENDER_B))
    await vi.waitFor(() => expect(proxy.readerPaths).toHaveLength(2))
    const recipe = '/api/v1/webhook/sandbox-recipes/recipe/one'
    expect((await proxy.call(recipe, from(SENDER_A))).status).toBe(404)
    expect(proxy.registryUrls).toHaveLength(1)

    proxy.releaseReader()
    expect((await open).status).toBe(200)
    expect((await other).status).toBe(200)
  })

  it('counts the addresses of one IPv6 network as one client', async () => {
    const proxy = await startProxy(undefined, 1)
    proxy.hold.enabled = true
    const open = proxy.call(slack, from(NETWORK_A[0]))
    await vi.waitFor(() => expect(proxy.readerPaths).toHaveLength(1))
    expect((await proxy.call(slack, from(NETWORK_A[1]))).status).toBe(429)

    const other = proxy.call(slack, from(NETWORK_B))
    await vi.waitFor(() => expect(proxy.readerPaths).toHaveLength(2))
    proxy.releaseReader()
    expect((await Promise.all([open, other])).map(reply => reply.status)).toEqual([200, 200])
  })

  it('keeps the slot until the reader answers when the sender leaves after sending the body', async () => {
    const proxy = await startProxy(undefined, 1)
    proxy.hold.enabled = true
    const sender = proxy.open(slack, from(SENDER_A))
    sender.end('{}')
    await vi.waitFor(() => expect(proxy.readerPaths).toHaveLength(1))

    sender.destroy()
    for (let i = 0; i < 5; i++) {
      expect((await proxy.call(slack, from(SENDER_A))).status).toBe(429)
    }
    expect(proxy.readerPaths).toHaveLength(1)

    proxy.releaseReader()
    await vi.waitFor(async () => expect((await proxy.call(slack, from(SENDER_A))).status).toBe(200))
  })

  it('frees the slot when the sender leaves before the body is complete', async () => {
    const proxy = await startProxy(undefined, 1)
    const sender = proxy.open(slack, { ...from(SENDER_A), 'content-length': '10' })
    sender.write('{')
    await vi.waitFor(() => expect(proxy.readerStarted()).toBe(1))
    expect((await proxy.call(slack, from(SENDER_A))).status).toBe(429)

    sender.destroy()
    await vi.waitFor(async () => expect((await proxy.call(slack, from(SENDER_A))).status).toBe(200))
  })

  it('frees the slot when the reader fails', async () => {
    const proxy = await startProxy(undefined, 1)
    proxy.broken.enabled = true
    expect((await proxy.call(slack, from(SENDER_A))).status).toBe(502)

    proxy.broken.enabled = false
    expect((await proxy.call(slack, from(SENDER_A))).status).toBe(200)
    expect(proxy.readerPaths).toHaveLength(2)
  })

  it('logs one line for repeated refusals, without the address or the URL', async () => {
    const proxy = await startProxy(undefined, 1)
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    proxy.hold.enabled = true
    const open = proxy.call('/webhooks/slack/private-id', from(SENDER_A))
    await vi.waitFor(() => expect(proxy.readerPaths).toHaveLength(1))

    for (let i = 0; i < 3; i++) {
      expect((await proxy.call('/webhooks/slack/private-id', from(SENDER_A))).status).toBe(429)
    }
    proxy.releaseReader()
    await open

    const lines = output.mock.calls.map(([line]) => String(line))
    expect(lines.map(line => JSON.parse(line).msg)).toEqual(['concurrency_limited: path=reader'])
    expect(lines[0]).not.toContain('private-id')
    expect(lines[0]).not.toContain(SENDER_A)
  })

  it('takes the maximum from the environment', async () => {
    expect(loadConfig().readerMaxConcurrentPerAddress).toBe(40)
    vi.stubEnv('WEBHOOK_PROXY_READER_MAX_CONCURRENT_PER_ADDRESS', '1')
    const proxy = await startProxy()
    proxy.hold.enabled = true
    const open = proxy.call(slack, from(SENDER_A))
    await vi.waitFor(() => expect(proxy.readerPaths).toHaveLength(1))

    expect((await proxy.call(slack, from(SENDER_A))).status).toBe(429)
    proxy.releaseReader()
    expect((await open).status).toBe(200)
  })
})

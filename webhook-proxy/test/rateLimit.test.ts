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
async function startProxy(limit?: number, maxConcurrent?: number, targetLimit?: number) {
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
  if (targetLimit !== undefined) config.targetRateLimitPerMinute = targetLimit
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

/** Keys the limiter stores for targets: base64url SHA-256 digests. */
const DIGEST_KEY = /^[A-Za-z0-9_-]{43}$/

describe('createRateLimiter', () => {
  it('refuses request N+1 of a target and accepts it again in the next window', () => {
    vi.useFakeTimers()
    const limiter = createRateLimiter({ windowMs: 60_000, maxPerAddress: 10, maxPerTarget: 2 })
    cleanups.push(() => limiter.stop())
    // Start the window after the clean-up timer, so the next window begins before the
    // clean-up removes this one: the new window must not keep its targets.
    vi.advanceTimersByTime(1_000)

    expect(limiter.check(SENDER_A, '/one')).toEqual({ allowed: true })
    expect(limiter.check(SENDER_A, '/one')).toEqual({ allowed: true })
    vi.advanceTimersByTime(20_000)
    expect(limiter.check(SENDER_A, '/one')).toEqual({
      allowed: false,
      limit: 'target',
      retryAfterSeconds: 40,
      firstRefusal: true,
    })
    expect(limiter.check(SENDER_A, '/one')).toMatchObject({ allowed: false, firstRefusal: false })
    expect(limiter.check(SENDER_A, '/two')).toEqual({ allowed: true })

    // The targets of an address end with its window.
    vi.advanceTimersByTime(40_000)
    expect(limiter.check(SENDER_A, '/one')).toEqual({ allowed: true })
  })

  it('refuses an address at its total across targets', () => {
    vi.useFakeTimers()
    const limiter = createRateLimiter({ windowMs: 60_000, maxPerAddress: 2, maxPerTarget: 5 })
    cleanups.push(() => limiter.stop())

    expect(limiter.check(SENDER_A, '/one')).toEqual({ allowed: true })
    expect(limiter.check(SENDER_A, '/two')).toEqual({ allowed: true })
    expect(limiter.check(SENDER_A, '/three')).toEqual({
      allowed: false,
      limit: 'address',
      retryAfterSeconds: 60,
      firstRefusal: true,
    })
    expect(limiter.check(SENDER_A, '/one')).toMatchObject({
      allowed: false,
      limit: 'address',
      firstRefusal: false,
    })
    expect(limiter.check(SENDER_B, '/three')).toEqual({ allowed: true })
  })

  it('keeps no counter for a target the address total refused', () => {
    const set = vi.spyOn(Map.prototype, 'set')
    const targetKeys = () =>
      set.mock.calls
        .map(([key]) => key)
        .filter(key => typeof key === 'string' && DIGEST_KEY.test(key))
    const limiter = createRateLimiter({ windowMs: 60_000, maxPerAddress: 2, maxPerTarget: 5 })
    cleanups.push(() => limiter.stop())

    limiter.check(SENDER_A, '/a')
    limiter.check(SENDER_A, '/b')
    expect(targetKeys()).toHaveLength(2)
    for (const target of ['/c', '/d', '/e']) {
      expect(limiter.check(SENDER_A, target)).toMatchObject({ allowed: false, limit: 'address' })
    }
    expect(targetKeys()).toHaveLength(2)
  })

  it('stores a fixed-size key for a target of any length', () => {
    const set = vi.spyOn(Map.prototype, 'set')
    const limiter = createRateLimiter({ windowMs: 60_000, maxPerAddress: 2, maxPerTarget: 5 })
    cleanups.push(() => limiter.stop())

    expect(limiter.check(SENDER_A, 'x'.repeat(8000))).toEqual({ allowed: true })
    const keys = set.mock.calls.map(([key]) => key).filter(key => typeof key === 'string')
    expect(keys.filter(key => DIGEST_KEY.test(key))).toHaveLength(1)
    expect(keys.filter(key => key.includes('xxxx'))).toEqual([])
  })

  it('removes expired addresses from memory and keeps current ones', () => {
    vi.useFakeTimers()
    const deleted = vi.spyOn(Map.prototype, 'delete')
    const removed = () =>
      deleted.mock.calls.map(([key]) => key).filter(key => key === SENDER_A || key === SENDER_B)
    const limiter = createRateLimiter({ windowMs: 60_000, maxPerAddress: 2, maxPerTarget: 2 })
    cleanups.push(() => limiter.stop())

    limiter.check(SENDER_A, '/one')
    vi.advanceTimersByTime(30_000)
    limiter.check(SENDER_B, '/one')
    expect(removed()).toEqual([])

    vi.advanceTimersByTime(30_000)
    expect(removed()).toEqual([SENDER_A])
    vi.advanceTimersByTime(60_000)
    expect(removed()).toEqual([SENDER_A, SENDER_B])
  })

  it('stops its clean-up timer', () => {
    vi.useFakeTimers()
    const limiter = createRateLimiter({ windowMs: 60_000, maxPerAddress: 2, maxPerTarget: 2 })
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

  it('logs which limit refused, once per window, without the address or the URL', async () => {
    const { call } = await startProxy(3, undefined, 1)
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    const recipe = (id: string) => `/api/v1/webhook/sandbox-recipes/recipe/${id}`

    const reader = []
    for (let i = 0; i < 3; i++) {
      reader.push((await call('/webhooks/slack/private-id', from(SENDER_A))).status)
    }
    expect(reader).toEqual([200, 429, 429])
    const recipes = []
    for (const id of ['private-id-1', 'private-id-2', 'private-id-3', 'private-id-4', 'private-id-4']) {
      recipes.push((await call(recipe(id), from(SENDER_B))).status)
    }
    expect(recipes).toEqual([404, 404, 404, 429, 429])

    const lines = output.mock.calls.map(([line]) => String(line))
    expect(lines.map(line => JSON.parse(line).msg)).toEqual([
      'rate_limited: path=reader limit=target',
      'rate_limited: path=recipe limit=address',
    ])
    for (const line of lines) {
      expect(line).not.toContain('private-id')
      expect(line).not.toContain(SENDER_A)
      expect(line).not.toContain(SENDER_B)
    }
  })

  it('takes the limit per address from the environment', async () => {
    expect(loadConfig().rateLimitPerMinute).toBe(3000)
    vi.stubEnv('WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE', '1')
    const { call } = await startProxy()

    expect((await call('/webhooks/telegram', from(SENDER_A))).status).toBe(200)
    expect((await call('/webhooks/slack/x', from(SENDER_A))).status).toBe(429)
  })

  it('takes the limit per target from the environment', async () => {
    expect(loadConfig().targetRateLimitPerMinute).toBe(600)
    vi.stubEnv('WEBHOOK_PROXY_TARGET_RATE_LIMIT_PER_MINUTE', '1')
    const { call } = await startProxy()

    expect((await call('/webhooks/slack/x', from(SENDER_A))).status).toBe(200)
    expect((await call('/webhooks/slack/x', from(SENDER_A))).status).toBe(429)
    expect((await call('/webhooks/slack/y', from(SENDER_A))).status).toBe(200)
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
    expect(configMap).toMatch(/^ {2}WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE: "3000"$/m)
    expect(configMap).toMatch(/^ {2}WEBHOOK_PROXY_TARGET_RATE_LIMIT_PER_MINUTE: "600"$/m)
    expect(configMap).toMatch(/^ {2}WEBHOOK_PROXY_READER_MAX_CONCURRENT_PER_ADDRESS: "40"$/m)
  })
})

describe('request limit per target', () => {
  const recipe = (id: string) => `/api/v1/webhook/sandbox-recipes/recipe/${id}`

  it('lets another target of the same address through when one target is at its limit', async () => {
    const { call, readerPaths } = await startProxy(10, undefined, 2)

    expect((await call('/webhooks/slack/one', from(SENDER_A))).status).toBe(200)
    expect((await call('/webhooks/slack/one', from(SENDER_A))).status).toBe(200)
    const refused = await call('/webhooks/slack/one', from(SENDER_A))
    expect(refused.status).toBe(429)
    expect(JSON.parse(refused.body)).toEqual({ error: 'rate_limited' })
    const retryAfter = Number(refused.headers['retry-after'])
    expect(retryAfter).toBeGreaterThanOrEqual(55)
    expect(retryAfter).toBeLessThanOrEqual(60)
    // The query and one trailing slash do not make a new target.
    expect((await call('/webhooks/slack/one?x=1', from(SENDER_A))).status).toBe(429)
    expect((await call('/webhooks/slack/one/', from(SENDER_A))).status).toBe(429)

    expect((await call('/webhooks/slack/two', from(SENDER_A))).status).toBe(200)
    expect(readerPaths).toEqual([
      '/webhooks/slack/one',
      '/webhooks/slack/one',
      '/webhooks/slack/two',
    ])
  })

  it('does not spend the address total on requests refused for their target', async () => {
    const { call, readerPaths } = await startProxy(4, undefined, 2)

    const one = []
    for (let i = 0; i < 7; i++) one.push((await call('/webhooks/slack/one', from(SENDER_A))).status)
    expect(one).toEqual([200, 200, 429, 429, 429, 429, 429])
    expect((await call('/webhooks/slack/two', from(SENDER_A))).status).toBe(200)
    expect((await call('/webhooks/slack/two', from(SENDER_A))).status).toBe(200)
    // The total acts at 4.
    expect((await call('/webhooks/slack/three', from(SENDER_A))).status).toBe(429)
    expect(readerPaths).toEqual([
      '/webhooks/slack/one',
      '/webhooks/slack/one',
      '/webhooks/slack/two',
      '/webhooks/slack/two',
    ])
  })

  it('forwards and counts a target id of 8000 characters', async () => {
    const { call, readerPaths } = await startProxy(10, undefined, 1)
    const long = `/webhooks/slack/${'x'.repeat(8000)}`
    const sibling = `/webhooks/slack/${'x'.repeat(7999)}y`

    expect((await call(long, from(SENDER_A))).status).toBe(200)
    expect((await call(long, from(SENDER_A))).status).toBe(429)
    expect((await call(sibling, from(SENDER_A))).status).toBe(200)
    expect(readerPaths).toEqual([long, sibling])
  })

  it.each([
    ['/nope', 404, 'not_found'],
    ['/api/v1/webhook/other-ns/recipe/id', 404, 'webhook_not_found'],
    ['/api/v1/webhook/sandbox-recipes/Bad_Name/id', 400, 'invalid_recipe_name'],
    ['/api/v1/webhook/sandbox-recipes/recipe/Bad_Id', 400, 'invalid_webhook_id'],
  ])('does not count %s, which the proxy answers by itself', async (path, status, error) => {
    const { call, registryUrls } = await startProxy(1, undefined, 1)

    for (let i = 0; i < 3; i++) {
      const reply = await call(path, from(SENDER_A))
      expect(reply.status).toBe(status)
      expect(JSON.parse(reply.body)).toEqual({ error })
    }
    expect(registryUrls).toEqual([])
    // The limiter is active, and the requests above spent nothing.
    expect((await call('/webhooks/slack/one', from(SENDER_A))).status).toBe(200)
    expect((await call('/webhooks/slack/one', from(SENDER_A))).status).toBe(429)
  })

  it('stops a recipe webhook at its own limit', async () => {
    const { call, registryUrls } = await startProxy(10, undefined, 2)

    // The second answer comes from the registry cache.
    expect((await call(recipe('one'), from(SENDER_A))).status).toBe(404)
    expect((await call(recipe('one'), from(SENDER_A))).status).toBe(404)
    expect((await call(recipe('one'), from(SENDER_A))).status).toBe(429)
    expect(registryUrls).toHaveLength(1)
    expect((await call(recipe('two'), from(SENDER_A))).status).toBe(404)
    expect(registryUrls).toHaveLength(2)
  })

  it('shares one total between reader and recipe webhooks', async () => {
    const { call, readerPaths, registryUrls } = await startProxy(2, undefined, 5)

    expect((await call('/webhooks/slack/one', from(SENDER_A))).status).toBe(200)
    expect((await call(recipe('one'), from(SENDER_A))).status).toBe(404)
    expect((await call('/webhooks/telegram', from(SENDER_A))).status).toBe(429)
    expect((await call(recipe('two'), from(SENDER_A))).status).toBe(429)
    expect(readerPaths).toEqual(['/webhooks/slack/one'])
    expect(registryUrls).toHaveLength(1)
  })

  it('checks the request limit before the concurrency limit', async () => {
    const proxy = await startProxy(1, 1)
    proxy.hold.enabled = true
    const open = proxy.call('/webhooks/slack/one', from(SENDER_A))
    await vi.waitFor(() => expect(proxy.readerPaths).toHaveLength(1))

    // Both limits refuse this one; the request limit answers, with its own Retry-After.
    const refused = await proxy.call('/webhooks/slack/two', from(SENDER_A))
    expect(refused.status).toBe(429)
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(55)

    proxy.releaseReader()
    expect((await open).status).toBe(200)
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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { isLocalOnlyProfileUiOrigin } from '@clerum/desktop-app-links'
import {
  DESKTOP_ENVIRONMENT_PATH,
  type ProfileOriginModules,
  cleanupProfileOriginModules,
  desktopEnvironmentBody,
  jsonResponse,
  loadProfileOriginModules,
  restOfDesktopEnvironmentRequest,
} from '../../testSupport/profileOriginTestEnv.js'

const REST_A = 'https://api.alpha.example.test'
const REST_B = 'https://api.bravo.example.test'
const ORIGIN_A = 'https://portal.alpha.example.test'
const ORIGIN_A2 = 'https://portal2.alpha.example.test'
const ORIGIN_B = 'https://portal.bravo.example.test'
const LOOPBACK_HOST = '127.0.0.1'

type FetchCall = { url: string; init: RequestInit | undefined }
type FetchHandler = (url: string, init: RequestInit | undefined) => Promise<Response>

let modules: ProfileOriginModules
let fetchCalls: FetchCall[]
let handler: FetchHandler

function stubFetch(): void {
  fetchCalls = []
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL, init?: RequestInit) => {
      const url = String(input)
      fetchCalls.push({ url, init })
      return handler(url, init)
    })
  )
}

/** Answers each REST from a table: a body value, `'absent'`, or a full override. */
function answerWith(
  table: Record<string, string | null | 'absent' | (() => Promise<Response>)>
): FetchHandler {
  return async url => {
    const rest = restOfDesktopEnvironmentRequest(url)
    if (rest === null || !(rest in table)) return jsonResponse({ error: 'not_found' }, 404)
    const entry = table[rest]
    if (typeof entry === 'function') return entry()
    return jsonResponse(desktopEnvironmentBody(rest, entry as string | null | 'absent'))
  }
}

async function useProfile(rest: string, appName = 'Profile'): Promise<void> {
  await modules.config.saveDesktopRuntimeConfig({
    externalRestApiBaseUrl: rest,
    rpcProxyBaseUrl: 'https://rpc.synthetic.example.test',
    appName,
  })
}

async function selectProfile(rest: string): Promise<void> {
  const option = modules.config
    .getDesktopRuntimeConfigState()
    .options.find(candidate => candidate.externalRestApiBaseUrl === rest)
  if (!option) throw new Error(`no profile for ${rest}`)
  await modules.config.selectDesktopRuntimeConfigOption(option.id)
}

function refresh(rest: string, timeoutMs?: number): Promise<void> {
  return modules.discovery.refreshProfileOrigin(rest, {
    client: modules.client,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  })
}

function storeFile(): string {
  return path.join(modules.config.runtimeConfigDirectoryPath(), 'profile-origins.json')
}

function restartStore(): void {
  modules.store.__resetProfileOriginStoreForTests()
  modules.discovery.__resetProfileOriginDiscoveryForTests()
}

function key(rest: string): string {
  const restKey = modules.store.profileOriginRestKey(rest)
  if (!restKey) throw new Error(`not canonical: ${rest}`)
  return restKey
}

function deferredResponse() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(done => {
    resolve = done
  })
  return { promise, resolve }
}

async function withGuard<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

beforeEach(async () => {
  modules = await loadProfileOriginModules()
  handler = answerWith({})
  stubFetch()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await cleanupProfileOriginModules()
})

describe('discovered Profile UI origin: switching environments (ESC-1, ESC-1b)', () => {
  it('ESC-1: a late response writes its own REST and the new active REST never reads it', async () => {
    await useProfile(REST_A, 'Alpha')
    await useProfile(REST_B, 'Bravo')
    await selectProfile(REST_A)
    const late = deferredResponse()
    handler = answerWith({ [REST_A]: () => late.promise })

    const pending = refresh(REST_A)
    await selectProfile(REST_B)
    late.resolve(jsonResponse(desktopEnvironmentBody(REST_A, ORIGIN_A)))
    await pending

    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBeNull()
    await selectProfile(REST_A)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_A)
  })

  it('ESC-1b: two RESTs on one host with different paths keep separate entries', async () => {
    const restPathA = 'https://api.shared.example.test/a'
    const restPathB = 'https://api.shared.example.test/b'
    await useProfile(restPathA, 'Path A')
    await useProfile(restPathB, 'Path B')
    handler = answerWith({ [restPathA]: ORIGIN_A, [restPathB]: ORIGIN_B })

    await Promise.all([refresh(restPathA), refresh(restPathB)])

    expect(fetchCalls.map(call => restOfDesktopEnvironmentRequest(call.url)).sort()).toEqual([
      restPathA,
      restPathB,
    ])
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_B)
    await selectProfile(restPathA)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_A)
  })
})

describe('discovered Profile UI origin: persistence (ESC-4, ESC-4b, ESC-4c)', () => {
  it('ESC-4: an orphaned temporary file from a crash leaves the previous snapshot', async () => {
    await useProfile(REST_A)
    handler = answerWith({ [REST_A]: ORIGIN_A })
    await refresh(REST_A)
    const committed = fs.readFileSync(storeFile(), 'utf8')

    fs.writeFileSync(`${storeFile()}.tmp`, '{"version":1,"entries":{"https://api.alpha.exa')
    restartStore()

    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_A)
    expect(fs.readFileSync(storeFile(), 'utf8')).toBe(committed)
  })

  it('ESC-4: a process that dies in the middle of a write keeps the previous snapshot', async () => {
    await useProfile(REST_A)
    handler = answerWith({ [REST_A]: ORIGIN_A })
    await refresh(REST_A)

    const realWriteFileSync = fs.writeFileSync
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((
      file: fs.PathOrFileDescriptor,
      data: string | NodeJS.ArrayBufferView,
      options?: fs.WriteFileOptions
    ) => {
      const text = String(data)
      realWriteFileSync(file, text.slice(0, Math.floor(text.length / 2)), options)
      throw new Error('synthetic process death during write')
    }) as typeof fs.writeFileSync)
    handler = answerWith({ [REST_A]: ORIGIN_A2 })
    await refresh(REST_A)
    expect(writeSpy).toHaveBeenCalled()
    writeSpy.mockRestore()

    restartStore()
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_A)
  })

  it('ESC-4b: a failed rename is repaired by the next mutation even when memory did not change', async () => {
    await useProfile(REST_A)
    handler = answerWith({ [REST_A]: ORIGIN_A })
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('synthetic EPERM'), { code: 'EPERM' })
    })

    await refresh(REST_A)
    expect(renameSpy).toHaveBeenCalledTimes(1)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_A)
    expect(fs.existsSync(storeFile())).toBe(false)

    await refresh(REST_A)
    restartStore()
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_A)
  })

  it('ESC-4b: an unreadable file is never overwritten during that session', async () => {
    await useProfile(REST_A)
    fs.mkdirSync(path.dirname(storeFile()), { recursive: true })
    const unreadable =
      '{"version":1,"entries":{"https://api.alpha.example.test":{"origin":"https://portal.alpha.example.test","fetchedAt":"2026-11-30T00:00:00.000Z"}}}'
    fs.writeFileSync(storeFile(), unreadable)
    restartStore()
    const realReadFileSync = fs.readFileSync
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((
      file: fs.PathOrFileDescriptor,
      options?: unknown
    ) => {
      if (String(file) === storeFile()) {
        throw Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' })
      }
      return realReadFileSync(file, options as never)
    }) as typeof fs.readFileSync)
    handler = answerWith({ [REST_A]: ORIGIN_B })

    await refresh(REST_A)
    expect(readSpy).toHaveBeenCalled()
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_B)
    readSpy.mockRestore()
    expect(fs.readFileSync(storeFile(), 'utf8')).toBe(unreadable)
  })

  it('ESC-4b: a file from another version is never overwritten during that session', async () => {
    await useProfile(REST_A)
    fs.mkdirSync(path.dirname(storeFile()), { recursive: true })
    const future = '{"version":2,"entries":{"https://api.alpha.example.test":{"o":"x"}}}'
    fs.writeFileSync(storeFile(), future)
    restartStore()
    handler = answerWith({ [REST_A]: ORIGIN_A })

    await refresh(REST_A)
    modules.discovery.retainProfileOriginsForRestUrls([])

    expect(fetchCalls).toHaveLength(1)
    expect(fs.readFileSync(storeFile(), 'utf8')).toBe(future)
  })

  it('ESC-4c: an entry on disk that fails the trust policy is dropped at load', async () => {
    await useProfile(REST_A)
    await useProfile(REST_B)
    fs.mkdirSync(path.dirname(storeFile()), { recursive: true })
    fs.writeFileSync(
      storeFile(),
      JSON.stringify({
        version: 1,
        entries: {
          [REST_A]: { origin: 'http://portal.alpha.example.test', fetchedAt: 'x' },
          [REST_B]: { origin: ORIGIN_B, fetchedAt: 'x' },
        },
      })
    )
    restartStore()

    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_B)
    await selectProfile(REST_A)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBeNull()
  })
})

describe('discovered Profile UI origin: what a response may change (ESC-5, ESC-9)', () => {
  async function startServer(
    respond: (req: http.IncomingMessage, res: http.ServerResponse, rest: string) => void
  ) {
    const requests: string[] = []
    const server = http.createServer((req, res) => {
      requests.push(String(req.url))
      respond(req, res, rest)
    })
    await new Promise<void>(resolve => server.listen(0, LOOPBACK_HOST, resolve))
    const { port } = server.address() as AddressInfo
    const rest = `http://${LOOPBACK_HOST}:${port}`
    return {
      rest,
      requests,
      close: () =>
        new Promise<void>(resolve => {
          server.closeAllConnections()
          server.close(() => resolve())
        }),
    }
  }

  it('ESC-5a: a redirect to a body naming the same REST is refused by a real server', async () => {
    vi.unstubAllGlobals()
    let redirect = true
    const server = await startServer((req, res, rest) => {
      if (req.url === DESKTOP_ENVIRONMENT_PATH && redirect) {
        res.writeHead(302, { location: '/moved' })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(desktopEnvironmentBody(rest, `http://${LOOPBACK_HOST}:4999`)))
    })
    try {
      await useProfile(server.rest)
      await refresh(server.rest)
      expect(server.requests).toEqual([DESKTOP_ENVIRONMENT_PATH])
      expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBeNull()

      redirect = false
      await refresh(server.rest)
      expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(`http://${LOOPBACK_HOST}:4999`)
    } finally {
      await server.close()
    }
  })

  it('ESC-5d: a body over 64 KB from a real server changes nothing; one under it is used', async () => {
    vi.unstubAllGlobals()
    const firstOrigin = `http://${LOOPBACK_HOST}:4997`
    const bigOrigin = `http://${LOOPBACK_HOST}:4998`
    const limit = 64 * 1024
    let answer: { origin: string; bodyBytes: number } = { origin: firstOrigin, bodyBytes: 0 }
    const server = await startServer((_req, res, rest) => {
      const body = desktopEnvironmentBody(rest, answer.origin)
      const bare = JSON.stringify({ ...body, padding: '' })
      const padding = 'x'.repeat(Math.max(0, answer.bodyBytes - Buffer.byteLength(bare)))
      const json = Buffer.from(JSON.stringify({ ...body, padding }))
      // Chunked, without content-length: the cap cannot lean on a declared size.
      res.writeHead(200, { 'content-type': 'application/json' })
      for (let offset = 0; offset < json.length; offset += 8 * 1024) {
        res.write(json.subarray(offset, offset + 8 * 1024))
      }
      res.end()
    })
    try {
      await useProfile(server.rest)
      await refresh(server.rest)
      expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(firstOrigin)
      const stored = fs.readFileSync(storeFile(), 'utf8')

      answer = { origin: bigOrigin, bodyBytes: limit + 1 }
      await refresh(server.rest)
      expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(firstOrigin)
      expect(fs.readFileSync(storeFile(), 'utf8')).toBe(stored)

      answer = { origin: bigOrigin, bodyBytes: limit - 1024 }
      await refresh(server.rest)
      expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(bigOrigin)
      expect(server.requests).toHaveLength(3)
    } finally {
      await server.close()
    }
  })

  it('ESC-5e: a body led by a UTF-8 BOM from a real server is used, as response.text() did', async () => {
    vi.unstubAllGlobals()
    const origin = `http://${LOOPBACK_HOST}:4996`
    const server = await startServer((_req, res, rest) => {
      const json = Buffer.from(JSON.stringify(desktopEnvironmentBody(rest, origin)))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), json]))
    })
    try {
      await useProfile(server.rest)
      await refresh(server.rest)
      expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(origin)
    } finally {
      await server.close()
    }
  })

  it('ESC-5b: a body that names another REST changes nothing', async () => {
    await useProfile(REST_A)
    handler = async () => jsonResponse(desktopEnvironmentBody(REST_B, ORIGIN_B))
    await refresh(REST_A)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBeNull()

    handler = answerWith({ [REST_A]: ORIGIN_A })
    await refresh(REST_A)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_A)
  })

  /**
   * Stores `trusted` for `rest`, then publishes `refused` and expects the entry gone: no read, an
   * empty file, and still nothing after a restart.
   */
  async function expectRefusalDrops(rest: string, trusted: string, refused: unknown) {
    handler = answerWith({ [rest]: trusted })
    await refresh(rest)
    expect(modules.discovery.getDiscoveredProfileUiOrigin(), String(refused)).toBe(trusted)

    handler = async () => jsonResponse(desktopEnvironmentBody(rest, refused))
    await refresh(rest)
    expect(modules.discovery.getDiscoveredProfileUiOrigin(), String(refused)).toBeNull()
    expect(JSON.parse(fs.readFileSync(storeFile(), 'utf8')), String(refused)).toEqual({
      version: 1,
      entries: {},
    })
    restartStore()
    expect(modules.discovery.getDiscoveredProfileUiOrigin(), String(refused)).toBeNull()
  }

  it('ESC-5c: a remote REST only keeps https origins that are not loopback', async () => {
    await useProfile(REST_A)
    const refused = [
      'http://portal.alpha.example.test',
      'https://localhost',
      `https://${LOOPBACK_HOST}:3001`,
      'https://portal.alpha.example.test/profile',
      'not a url',
    ]
    for (const untrusted of refused) await expectRefusalDrops(REST_A, ORIGIN_A, untrusted)

    handler = answerWith({ [REST_A]: 'https://PORTAL2.alpha.example.test:443/' })
    await refresh(REST_A)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_A2)
    expect(fetchCalls).toHaveLength(refused.length * 2 + 1)
  })

  it('ESC-5c: a loopback REST only keeps loopback origins, http or https', async () => {
    const loopbackRest = `http://${LOOPBACK_HOST}:4891`
    const loopbackOrigin = `http://localhost:4901`
    await useProfile(loopbackRest)
    await expectRefusalDrops(loopbackRest, loopbackOrigin, 'https://portal.production.example.test')

    handler = answerWith({ [loopbackRest]: `https://${LOOPBACK_HOST}:4902` })
    await refresh(loopbackRest)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(`https://${LOOPBACK_HOST}:4902`)
  })

  it('ESC-5c: a remote REST refuses every local-only origin, not only the loopback set', async () => {
    await useProfile(REST_A)
    const localOnly = [
      'https://127.0.0.2',
      'https://foo.localhost',
      'https://foo.localhost.',
      'https://localhost.localdomain',
      'https://ip6-localhost',
      'https://0.0.0.0',
      'https://[::]',
      'https://[::ffff:127.0.0.9]',
    ]
    for (const untrusted of localOnly) {
      expect(isLocalOnlyProfileUiOrigin(untrusted), untrusted).toBe(true)
      await expectRefusalDrops(REST_A, ORIGIN_A, untrusted)
    }
    expect(fetchCalls).toHaveLength(localOnly.length * 2)

    handler = answerWith({ [REST_A]: ORIGIN_A })
    await refresh(REST_A)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_A)
  })

  it('ESC-5c: a loopback REST still only keeps the short loopback set', async () => {
    const loopbackRest = `http://${LOOPBACK_HOST}:4891`
    const loopbackOrigin = 'http://localhost:4901'
    await useProfile(loopbackRest)

    for (const outsideShortSet of ['http://127.0.0.2:4902', 'http://foo.localhost:4902']) {
      await expectRefusalDrops(loopbackRest, loopbackOrigin, outsideShortSet)
    }
    handler = answerWith({ [loopbackRest]: 'http://[::1]:4903' })
    await refresh(loopbackRest)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe('http://[::1]:4903')
  })

  it('ESC-5f: a present value that is not a string drops the stored value', async () => {
    await useProfile(REST_A)
    const notStrings: unknown[] = [123, {}, [], true, '']
    for (const value of notStrings) await expectRefusalDrops(REST_A, ORIGIN_A, value)
    expect(fetchCalls).toHaveLength(notStrings.length * 2)
  })

  it('ESC-9: a server that omits the field keeps the stored value', async () => {
    await useProfile(REST_A)
    handler = answerWith({ [REST_A]: ORIGIN_A })
    await refresh(REST_A)
    handler = answerWith({ [REST_A]: 'absent' })
    await refresh(REST_A)

    expect(fetchCalls).toHaveLength(2)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_A)
    restartStore()
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_A)
  })

  it('ESC-9c: the last present answer wins and a missing field never brings a value back', async () => {
    await useProfile(REST_A)
    const refusedValue = 'http://portal.alpha.example.test'
    const reads: Array<string | null> = []
    for (const answer of [ORIGIN_A, refusedValue, ORIGIN_A, refusedValue, 'absent']) {
      handler = answerWith({ [REST_A]: answer })
      await refresh(REST_A)
      reads.push(modules.discovery.getDiscoveredProfileUiOrigin())
    }

    expect(fetchCalls).toHaveLength(5)
    expect(reads).toEqual([ORIGIN_A, null, ORIGIN_A, null, null])
    restartStore()
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBeNull()
  })

  it('ESC-9b: a server that sends null removes the stored value', async () => {
    await useProfile(REST_A)
    handler = answerWith({ [REST_A]: ORIGIN_A })
    await refresh(REST_A)
    handler = answerWith({ [REST_A]: null })
    await refresh(REST_A)

    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBeNull()
    restartStore()
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBeNull()
    expect(JSON.parse(fs.readFileSync(storeFile(), 'utf8'))).toEqual({ version: 1, entries: {} })
  })

  it('non-2xx, network failures and http REST outside loopback change nothing', async () => {
    const plainRest = 'http://api.plain.example.test'
    await useProfile(plainRest)
    await refresh(plainRest)
    await refresh(plainRest)
    expect(fetchCalls).toHaveLength(0)

    await useProfile(REST_A)
    handler = answerWith({ [REST_A]: ORIGIN_A })
    await refresh(REST_A)
    handler = async () => jsonResponse({ error: 'unavailable' }, 503)
    await refresh(REST_A)
    handler = async () => {
      throw new TypeError('fetch failed')
    }
    await refresh(REST_A)
    expect(fetchCalls).toHaveLength(3)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_A)
  })
})

describe('discovered Profile UI origin: bounded requests (ESC-6b)', () => {
  it('ESC-6b: a body that never finishes is cut by the timeout and frees the slot', async () => {
    vi.unstubAllGlobals()
    const requests: string[] = []
    const server = http.createServer((req, res) => {
      requests.push(String(req.url))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"appName":"Synthetic environment",')
    })
    await new Promise<void>(resolve => server.listen(0, LOOPBACK_HOST, resolve))
    const rest = `http://${LOOPBACK_HOST}:${(server.address() as AddressInfo).port}`
    try {
      await useProfile(rest)
      await withGuard(refresh(rest, 100), 5_000, 'first refresh')
      expect(requests).toHaveLength(1)
      await withGuard(refresh(rest, 100), 5_000, 'second refresh')
      expect(requests).toHaveLength(2)
      expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBeNull()
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})

describe('discovered Profile UI origin: unconfigured and unusable RESTs (ESC-10, ESC-13)', () => {
  it('ESC-10: an unconfigured app sends no discovery request', async () => {
    expect(modules.config.isDesktopRuntimeConfigured()).toBe(false)
    await refresh(modules.config.config.externalRestApiBaseUrl)
    await refresh(REST_A)
    expect(fetchCalls).toHaveLength(0)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBeNull()

    await useProfile(REST_A)
    handler = answerWith({ [REST_A]: ORIGIN_A })
    await refresh(REST_A)
    expect(fetchCalls).toHaveLength(1)
  })

  it('ESC-10: an unconfigured app reads no discovered origin, even for a REST that has one', async () => {
    const defaultRest = modules.config.config.externalRestApiBaseUrl
    const loopbackOrigin = 'http://localhost:4901'
    await useProfile(defaultRest)
    handler = answerWith({ [defaultRest]: loopbackOrigin })
    await refresh(defaultRest)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(loopbackOrigin)

    await modules.config.clearDesktopRuntimeConfigSelection()

    expect(modules.config.config.externalRestApiBaseUrl).toBe(defaultRest)
    expect(modules.config.isDesktopRuntimeConfigured()).toBe(false)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBeNull()
  })

  it('ESC-13: a REST that does not canonicalize neither throws nor fetches', async () => {
    await useProfile(REST_A)
    for (const rest of [
      'https://synthetic-user:synthetic-pass@api.alpha.example.test',
      'https://bad.host../',
      'not a url',
    ]) {
      await expect(refresh(rest)).resolves.toBeUndefined()
    }
    expect(fetchCalls).toHaveLength(0)
  })

  it('ESC-13: an active REST with credentials reads as no discovered origin', async () => {
    await cleanupProfileOriginModules()
    modules = await loadProfileOriginModules({
      env: {
        EXTERNAL_REST_API_BASE_URL: 'https://synthetic-user:synthetic-pass@api.alpha.example.test',
        RPC_PROXY_BASE_URL: 'https://rpc.synthetic.example.test',
      },
    })
    stubFetch()
    expect(modules.config.isDesktopRuntimeConfigured()).toBe(true)
    expect(modules.config.config.externalRestApiBaseUrl).toContain('synthetic-user')

    expect(() => modules.discovery.getDiscoveredProfileUiOrigin()).not.toThrow()
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBeNull()
    await expect(refresh(modules.config.config.externalRestApiBaseUrl)).resolves.toBeUndefined()
    expect(fetchCalls).toHaveLength(0)
  })
})

describe('discovered Profile UI origin: retain', () => {
  it('keeps only the listed RESTs and writes the result', async () => {
    await useProfile(REST_A)
    await useProfile(REST_B)
    handler = answerWith({ [REST_A]: ORIGIN_A, [REST_B]: ORIGIN_B })
    await Promise.all([refresh(REST_A), refresh(REST_B)])

    modules.discovery.retainProfileOriginsForRestUrls([`${REST_B}/`, 'not a url'])

    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_B)
    restartStore()
    expect(Object.keys(JSON.parse(fs.readFileSync(storeFile(), 'utf8')).entries)).toEqual([
      key(REST_B),
    ])
    await selectProfile(REST_A)
    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBeNull()
  })

  it('writes the file with owner-only permissions', async () => {
    await useProfile(REST_A)
    handler = answerWith({ [REST_A]: ORIGIN_A })
    await refresh(REST_A)
    if (process.platform !== 'win32') {
      expect(fs.statSync(storeFile()).mode & 0o777).toBe(0o600)
    }
    expect(fetchCalls[0]?.init?.redirect).toBe('error')
  })

  it('stays in memory under an explicit config file path', async () => {
    await cleanupProfileOriginModules()
    const seed = await loadProfileOriginModules()
    const explicitFile = path.join(seed.userDataDir, 'explicit', 'runtime.json')
    modules = await loadProfileOriginModules({
      userDataDir: seed.userDataDir,
      env: { CLERUM_DESKTOP_CONFIG_PATH: explicitFile },
    })
    stubFetch()
    await useProfile(REST_A)
    handler = answerWith({ [REST_A]: ORIGIN_A })
    await refresh(REST_A)

    expect(modules.discovery.getDiscoveredProfileUiOrigin()).toBe(ORIGIN_A)
    expect(fs.existsSync(path.join(path.dirname(explicitFile), 'profile-origins.json'))).toBe(false)
    expect(
      fs.existsSync(path.join(seed.userDataDir, 'runtime-configs', 'profile-origins.json'))
    ).toBe(false)
  })
})

describe('discovered Profile UI origin: logs', () => {
  const CONSOLE_METHODS = ['debug', 'info', 'log', 'warn', 'error'] as const
  type LogLine = { level: (typeof CONSOLE_METHODS)[number]; args: unknown[] }

  function captureLogs(): LogLine[] {
    const lines: LogLine[] = []
    for (const level of CONSOLE_METHODS) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push({ level, args })
      })
    }
    return lines
  }

  function linesWith(lines: LogLine[], message: string): LogLine[] {
    return lines.filter(line => String(line.args[0]).includes(message))
  }

  /** Stands in for a programming error past the request: no server answer reaches the outer catch. */
  async function refreshWithBrokenStore(rest: string): Promise<void> {
    const setOrigin = vi.spyOn(modules.store, 'setProfileOrigin').mockImplementation(() => {
      throw new Error('synthetic bug')
    })
    try {
      handler = answerWith({ [rest]: ORIGIN_A })
      await refresh(rest)
    } finally {
      setOrigin.mockRestore()
    }
  }

  it('an unexpected error in discovery or retain is a warning, not a debug line', async () => {
    const lines = captureLogs()
    await useProfile(REST_A)

    await refreshWithBrokenStore(REST_A)
    const restKey = vi.spyOn(modules.store, 'profileOriginRestKey').mockImplementation(() => {
      throw new Error('synthetic bug')
    })
    await expect(refresh(REST_A)).resolves.toBeUndefined()
    restKey.mockRestore()
    const retain = vi.spyOn(modules.store, 'retainProfileOrigins').mockImplementation(() => {
      throw new Error('synthetic bug')
    })
    expect(() => modules.discovery.retainProfileOriginsForRestUrls([REST_A])).not.toThrow()
    retain.mockRestore()

    for (const message of ['discovery failed', 'discovery skipped', 'retain skipped']) {
      expect(
        linesWith(lines, message).map(line => line.level),
        message
      ).toEqual(['warn'])
    }
  })

  it('no discovery log names the REST, only its kind and a hash', async () => {
    const plainRest = 'http://api.plain.example.test'
    const loopbackRest = 'http://127.0.0.1:4919'
    const lines = captureLogs()

    await useProfile(plainRest)
    await refresh(plainRest)

    await useProfile(REST_A)
    handler = async () => {
      throw new TypeError('fetch failed')
    }
    await refresh(REST_A)
    handler = async () => jsonResponse(desktopEnvironmentBody(REST_B, ORIGIN_B))
    await refresh(REST_A)
    handler = answerWith({ [REST_A]: 'http://portal.alpha.example.test' })
    await refresh(REST_A)
    await refreshWithBrokenStore(REST_A)

    await useProfile(loopbackRest)
    handler = async () => {
      throw new TypeError('fetch failed')
    }
    await refresh(loopbackRest)

    const logged = JSON.stringify(lines.map(line => line.args))
    for (const rest of [plainRest, REST_A, loopbackRest]) {
      expect(logged).not.toContain(new URL(rest).host)
    }
    const remoteLines = [
      'discovery request failed',
      'not from the requested REST',
      'refused by the trust policy',
      'discovery failed',
    ].map(message => {
      const [line] = linesWith(lines, message)
      expect(line?.args[1], message).toMatchObject({
        restKind: 'remote',
        restId: expect.any(String),
      })
      return line?.args[1] as { restId: string }
    })
    expect(new Set(remoteLines.map(fields => fields.restId)).size).toBe(1)
    const [plainLine] = linesWith(lines, 'not asking a plain-http REST')
    expect(plainLine?.args[1]).toMatchObject({ restKind: 'remote' })
    expect((plainLine?.args[1] as { restId: string }).restId).not.toBe(remoteLines[0]?.restId)
    expect(linesWith(lines, 'discovery request failed').at(-1)?.args[1]).toMatchObject({
      restKind: 'loopback',
    })
  })
})

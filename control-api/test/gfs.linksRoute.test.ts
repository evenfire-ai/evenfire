import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import {
  buildGfsResourceLinks,
  normalizeGfsResourceUri,
  parseGfsResourceLink,
} from '@clerum/desktop-app-links'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { rootLogger } from '../src/observability/logger.js'
import { toResolveView } from '../src/routes/gfs/resolve.js'
import { MockGateway } from './mockGateway.js'

// Authenticated requests get an admin session; unauthenticated ones run the
// real middleware, so the 401 below is the production decision, not a stub.
const uiAuth = vi.hoisted(() => ({ authenticated: true }))

vi.mock('../src/middleware/controlUIAuth.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/middleware/controlUIAuth.js')>()
  return {
    ...actual,
    requireAuthForControlUI: vi.fn((req: any, res: any, next: any) => {
      if (!uiAuth.authenticated) return actual.requireAuthForControlUI(req, res, next)
      req.adminAuth = { sub: 'operator', role: 'admin', jti: 'test-jti', exp: 9999999999 }
      next()
    }),
  }
})

// The canonical URI is the one `/gfs/resolve` hands to callers, so it comes
// from the same view builder instead of being spelled out here.
const VIEW = toResolveView({
  resourceId: '8f3c2e1a-4b5d-4c6a-9e7f-1a2b3c4d5e6f',
  drive: 'main',
  name: 'report.pdf',
  kind: 'file',
  pathCache: '/docs/report.pdf',
  bytes: 1,
  version: 1,
  updatedAt: '2026-01-01T00:00:00.000Z',
})
const RID = VIEW.rid
const URI = VIEW.gfsUri
const MIXED_CASE_RID = [...RID].map((c, i) => (i % 2 ? c.toUpperCase() : c)).join('')
const PUBLIC_BASE = 'https://profile.example.com/'

const originalBase = config.desktopProfileUiBaseUrl
const originalFlag = config.allowLoopbackProfileUi

function app() {
  return createApp(new MockGateway('mcp-server') as never)
}

function getLinks(uri?: string | string[]) {
  const req = request(app()).get('/api/v1/gfs/links')
  if (uri === undefined) return req
  return req.query({ uri })
}

function setBase(raw: string, allowLoopback = false): void {
  config.desktopProfileUiBaseUrl = raw
  config.allowLoopbackProfileUi = allowLoopback
}

beforeEach(() => {
  uiAuth.authenticated = true
  setBase(PUBLIC_BASE)
})

afterEach(() => {
  config.desktopProfileUiBaseUrl = originalBase
  config.allowLoopbackProfileUi = originalFlag
})

describe('GET /api/v1/gfs/links — 200', () => {
  it('returns exactly the links the package builds for the configured base', async () => {
    const res = await getLinks(URI)

    expect(res.status).toBe(200)
    expect(res.body).toEqual(buildGfsResourceLinks(PUBLIC_BASE, URI))
  })

  it('every emitted link opens the requested resource', async () => {
    const res = await getLinks(URI)

    expect(parseGfsResourceLink(res.body.webLink)).toEqual({ uri: URI })
    expect(parseGfsResourceLink(res.body.deepLink)).toEqual({ uri: URI })
    expect(new URL(res.body.webLink).origin).toBe('https://profile.example.com')
  })
})

describe('GET /api/v1/gfs/links — 400 uri_invalid', () => {
  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['not a gfs URI', 'https://example.com/file'],
    ['short rid', 'gfs://main/abc'],
    ['human form', `gfs://main/docs/report-${RID}`],
    ['web link instead of a gfs URI', `https://profile.example.com/open/files?uri=${URI}`],
    ['deep link instead of a gfs URI', `evenfire://files?uri=${URI}`],
    ['duplicated uri param', [URI, URI]],
    ['leading whitespace', ` ${URI}`],
    ['trailing whitespace', `${URI} `],
  ])('%s', async (_label, uri) => {
    const res = await getLinks(uri as string | string[] | undefined)

    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'uri_invalid' })
  })

  // `/gfs/resolve` looks these up by path, while the package normalizer would
  // lower-case the rid; emitting links for them would point at another resource.
  it.each([
    ['upper-case rid', `gfs://main/${RID.toUpperCase()}`],
    ['mixed-case rid', `gfs://main/${MIXED_CASE_RID}`],
    ['upper-case scheme', `GFS://main/${RID}`],
  ])('non-canonical %s', async (_label, uri) => {
    expect(normalizeGfsResourceUri(uri)).toBe(URI)

    const res = await getLinks(uri)

    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'uri_invalid' })
  })

  it('reports the bad URI before an unusable base', async () => {
    setBase('not a url')
    const res = await getLinks('gfs://main/abc')

    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'uri_invalid' })
  })
})

describe('GET /api/v1/gfs/links — 503 profile_ui_base_unconfigured', () => {
  // A base that only reaches the machine opening the link is a false link for
  // everyone else, so it counts as unconfigured unless the deploy opts in.
  const LOCAL_ONLY = [
    'http://127.0.0.1:3001',
    'http://localhost:3001',
    'http://app.localhost:3001',
    'http://0.0.0.0:3001',
    'http://127.0.0.2',
    'http://[::1]:3001',
    'http://[::ffff:127.0.0.1]',
    'http://LOCALHOST:3001/',
  ]

  it.each(LOCAL_ONLY)('local-only base %s without the flag', async base => {
    setBase(base, false)
    const res = await getLinks(URI)

    expect(res.status).toBe(503)
    expect(res.body).toEqual({ error: 'profile_ui_base_unconfigured' })
  })

  it.each(LOCAL_ONLY)('local-only base %s with the flag emits links', async base => {
    setBase(base, true)
    const res = await getLinks(URI)

    expect(res.status).toBe(200)
    expect(res.body).toEqual(buildGfsResourceLinks(base, URI))
    expect(parseGfsResourceLink(res.body.webLink)).toEqual({ uri: URI })
  })

  it.each([
    'not a url',
    '',
    'https://user:secret@profile.example.com',
    'https://profile.example.com/sub',
    'https://profile.example.com/?x=1',
    'ftp://profile.example.com',
  ])('structurally invalid base %j is unconfigured even with the flag', async base => {
    setBase(base, true)
    const res = await getLinks(URI)

    expect(res.status).toBe(503)
    expect(res.body).toEqual({ error: 'profile_ui_base_unconfigured' })
    expect(JSON.stringify(res.body)).not.toContain('secret')
  })
})

describe('GET /api/v1/gfs/links — unusable base warning', () => {
  // The route logs through `req.log`, a pino child the correlation middleware
  // builds per request. Pino gives each child its own level methods, so a spy
  // on `rootLogger.warn` would never see it: children are captured as they are
  // created, with the bindings each was built with. Any logger other than the
  // request's own child (rootLogger itself or a module child) drops the
  // correlation id, so the warning must come from a child bound to the id the
  // response echoes.
  const MESSAGE = 'profile ui base unusable for gfs share links'
  let warn: ReturnType<typeof vi.fn>
  let warnBindings: unknown[]
  let childSpy: ReturnType<typeof vi.spyOn>
  let rootWarnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warn = vi.fn()
    warnBindings = []
    const originalChild = rootLogger.child.bind(rootLogger)
    childSpy = vi.spyOn(rootLogger, 'child').mockImplementation(((
      ...args: Parameters<typeof originalChild>
    ) => {
      const child = originalChild(...args)
      child.warn = ((...warnArgs: unknown[]) => {
        warnBindings.push(args[0])
        return warn(...warnArgs)
      }) as never
      return child
    }) as never)
    rootWarnSpy = vi.spyOn(rootLogger, 'warn').mockImplementation(() => undefined as never)
  })

  afterEach(() => {
    childSpy.mockRestore()
    rootWarnSpy.mockRestore()
  })

  it.each([
    // A base with userinfo is structurally invalid; the warning must not echo it.
    [
      'invalid',
      'https://user:secret@profile.example.com',
      true,
      ['secret', 'user:', 'profile.example.com'],
    ],
    ['local_only', 'http://127.0.0.1:3001', false, ['127.0.0.1', '3001']],
  ] as const)(
    '%s base logs one warning with only the classification',
    async (reason, base, flag, leaks) => {
      setBase(base, flag)
      const res = await getLinks(URI)

      expect(res.status).toBe(503)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith({ reason }, MESSAGE)
      expect(rootWarnSpy).not.toHaveBeenCalled()
      expect(warnBindings).toEqual([{ correlationId: res.headers['x-correlation-id'] }])
      const logged = JSON.stringify(warn.mock.calls)
      expect(logged).not.toContain(base)
      for (const fragment of leaks) expect(logged).not.toContain(fragment)
    }
  )

  it('a usable base logs no warning', async () => {
    setBase('http://127.0.0.1:3001', true)
    const res = await getLinks(URI)

    expect(res.status).toBe(200)
    expect(res.body).toEqual(buildGfsResourceLinks('http://127.0.0.1:3001', URI))
    // The request did get a captured child logger, so silence is not a wiring gap.
    expect(childSpy).toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(rootWarnSpy).not.toHaveBeenCalled()
  })
})

describe('GET /api/v1/gfs/links — auth', () => {
  it.each([
    ['no session', {}],
    ['garbage session cookie', { Cookie: 'control_ui_admin_session=not-a-jwt' }],
    ['bearer header instead of the session cookie', { Authorization: 'Bearer not-a-jwt' }],
  ])('401 with %s, before any link or config detail', async (_label, headers) => {
    uiAuth.authenticated = false
    setBase('https://user:secret@profile.example.com', true)

    const res = await getLinks(URI).set(headers as Record<string, string>)

    expect(res.status).toBe(401)
    expect(res.body).toEqual({ error: 'Unauthorized' })
  })
})

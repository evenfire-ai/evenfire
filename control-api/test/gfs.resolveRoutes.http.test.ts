import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { buildGfsResourceLinks } from '@clerum/desktop-app-links'
import { createApp } from '../src/app.js'
import { DbResolveStore, ResolvedResource } from '../src/gfs/resolve.js'
import { toResolveView } from '../src/routes/gfs/resolve.js'
import { MockGateway } from './mockGateway.js'

vi.mock('../src/middleware/controlUIAuth.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/middleware/controlUIAuth.js')>()
  return {
    ...actual,
    requireAuthForControlUI: vi.fn((req: any, _res: any, next: any) => {
      req.adminAuth = { sub: 'operator', role: 'admin', jti: 'test-jti', exp: 9999999999 }
      next()
    }),
  }
})

const RESOURCE: ResolvedResource = {
  resourceId: '8f3c2e1a-4b5d-4c6a-9e7f-1a2b3c4d5e6f',
  drive: 'main',
  name: 'report.pdf',
  kind: 'file',
  pathCache: '/docs/report.pdf',
  bytes: 1,
  version: 1,
  updatedAt: '2026-01-01T00:00:00.000Z',
}
const VIEW = toResolveView(RESOURCE)
const URI = VIEW.gfsUri
// The links the product hands out for URI, built by the same package that
// `/gfs/links` uses, so the route is exercised with what callers really send.
const LINKS = buildGfsResourceLinks('https://profile.example.com/', URI)

// The DB store is stubbed at its ResolveStore seam: only the canonical
// (drive, rid) of RESOURCE resolves, so a 200 proves the route looked up the
// URI carried inside the link, not the link string itself.
beforeEach(() => {
  vi.spyOn(DbResolveStore.prototype, 'getByRid').mockImplementation(async (drive, rid) =>
    drive === VIEW.drive && rid === VIEW.rid ? RESOURCE : null
  )
  vi.spyOn(DbResolveStore.prototype, 'getByPath').mockResolvedValue(null)
})

afterEach(() => {
  vi.restoreAllMocks()
})

function resolve(uri: string) {
  return request(createApp(new MockGateway('mcp-server') as never))
    .get('/api/v1/gfs/resolve')
    .query({ uri })
}

describe('GET /api/v1/gfs/resolve — share links', () => {
  it.each([
    ['Profile UI web link', LINKS.webLink],
    ['evenfire:// deep link', LINKS.deepLink],
  ])('resolves a %s to the resource it wraps', async (_label, link) => {
    const res = await resolve(link)

    expect(res.status).toBe(200)
    expect(res.body).toEqual(VIEW)
  })

  it('resolves the bare gfs URI to the same view', async () => {
    const res = await resolve(URI)

    expect(res.status).toBe(200)
    expect(res.body).toEqual(VIEW)
  })

  it('answers path_invalid for a link that does not wrap a gfs URI', async () => {
    const res = await resolve('https://profile.example.com/open/files?uri=https://example.com/x')

    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'path_invalid' })
  })
})

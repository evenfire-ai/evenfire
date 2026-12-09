import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildGfsResourceLinks } from '@clerum/desktop-app-links'
import { resolveGfsShareCopy } from '@lib/gfsShareLink'

const GFS_URI = 'gfs://main/44444444444444444444444444444444'

function respondWith(body: string, status = 200, contentType = 'application/json') {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status, headers: { 'content-type': contentType } }))
  )
}

describe('resolveGfsShareCopy', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns the web link from the links route', async () => {
    const links = buildGfsResourceLinks('https://profile.example.test', GFS_URI)
    respondWith(JSON.stringify(links))

    await expect(resolveGfsShareCopy(GFS_URI)).resolves.toEqual({
      text: links.webLink,
      kind: 'web_link',
    })
  })

  // The route itself never answers 200 without a link; these stand for
  // something else on the path answering for it (a proxy page, an older API).
  it.each([
    ['an HTML page', '<!doctype html><title>Sign in</title>', 'text/html'],
    ['JSON without webLink', '{"deepLink":"evenfire://files?uri=x"}', 'application/json'],
    ['a non-http webLink', '{"webLink":"javascript:alert(1)"}', 'application/json'],
    ['an empty body', '', 'application/json'],
  ])('falls back to the gfs:// ID when a 200 carries %s', async (_label, body, contentType) => {
    respondWith(body, 200, contentType)

    await expect(resolveGfsShareCopy(GFS_URI)).resolves.toEqual({ text: GFS_URI, kind: 'id' })
  })
})

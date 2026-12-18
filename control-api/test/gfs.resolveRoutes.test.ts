import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { buildGfsResourceLinks, parseGfsResourceLink } from '@clerum/desktop-app-links'
import { GfsUriError, ResolveStore, ResolvedResource, resolveGfsUri } from '../src/gfs/resolve.js'
import { byPathToHttp, resolveUriToHttp, toResolveView } from '../src/routes/gfs/resolve.js'

const RID = '8f3c2e1a4b5d4c6a9e7f1a2b3c4d5e6f'
const UUID = '8f3c2e1a-4b5d-4c6a-9e7f-1a2b3c4d5e6f'

function res(partial: Partial<ResolvedResource> & { resourceId: string }): ResolvedResource {
  return {
    drive: 'main',
    name: 'n',
    kind: 'directory',
    pathCache: null,
    bytes: 0,
    version: 0,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  }
}

class FakeStore implements ResolveStore {
  byRid = new Map<string, ResolvedResource>()
  byPath = new Map<string, ResolvedResource>()
  async getByRid(_d: string, rid: string): Promise<ResolvedResource | null> {
    return this.byRid.get(rid) ?? null
  }
  async getByPath(_d: string, path: string): Promise<ResolvedResource | null> {
    return this.byPath.get(path) ?? null
  }
}

describe('toResolveView', () => {
  it('strips dashes to the canonical 32-hex rid and builds the gfs:// URI', () => {
    const view = toResolveView(res({ resourceId: UUID, drive: 'main', pathCache: '/org' }))
    expect(view.rid).toBe(RID)
    expect(view.gfsUri).toBe(`gfs://main/${RID}`)
    expect(view.path).toBe('/org')
    expect(view.bytes).toBe(0)
    expect(view.version).toBe(0)
    expect(view.updatedAt).toBe('2026-01-01T00:00:00.000Z')
    expect(view.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/)
  })
})

describe('resolveUriToHttp', () => {
  it('400 on missing/non-string uri', async () => {
    expect((await resolveUriToHttp(new FakeStore(), undefined)).status).toBe(400)
    expect((await resolveUriToHttp(new FakeStore(), '')).status).toBe(400)
  })

  it('400 path_invalid on a malformed gfs URI', async () => {
    const out = await resolveUriToHttp(new FakeStore(), 'not-a-gfs-uri')
    expect(out.status).toBe(400)
    expect(out.body).toMatchObject({ error: 'path_invalid' })
  })

  it('404 when nothing resolves', async () => {
    const out = await resolveUriToHttp(new FakeStore(), `gfs://main/${RID}`)
    expect(out.status).toBe(404)
  })

  it('200 + canonical view when the rid resolves', async () => {
    const store = new FakeStore()
    store.byRid.set(RID, res({ resourceId: UUID, drive: 'main', name: 'org', pathCache: '/org' }))
    const out = await resolveUriToHttp(store, `gfs://main/${RID}`)
    expect(out.status).toBe(200)
    expect(out.body).toMatchObject({
      gfsUri: `gfs://main/${RID}`,
      path: '/org',
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
  })
})

describe('byPathToHttp', () => {
  it('400 when drive or path is missing', async () => {
    expect((await byPathToHttp(new FakeStore(), undefined, '/org')).status).toBe(400)
    expect((await byPathToHttp(new FakeStore(), 'main', undefined)).status).toBe(400)
  })

  it('404 when the path does not resolve', async () => {
    expect((await byPathToHttp(new FakeStore(), 'main', '/missing')).status).toBe(404)
  })

  it('200 + view when the path resolves', async () => {
    const store = new FakeStore()
    store.byPath.set(
      '/org/eng',
      res({ resourceId: UUID, drive: 'main', name: 'eng', pathCache: '/org/eng' })
    )
    const out = await byPathToHttp(store, 'main', '/org/eng')
    expect(out.status).toBe(200)
    expect(out.body).toMatchObject({ name: 'eng', gfsUri: `gfs://main/${RID}` })
  })
})

// The route before it learned link formats, kept verbatim as the oracle for
// every input it already handled.
async function resolveUriToHttpBefore(store: ResolveStore, uri: unknown) {
  if (typeof uri !== 'string' || uri.length === 0) {
    return { status: 400, body: { error: 'missing_uri' } }
  }
  let resolved: ResolvedResource | null
  try {
    resolved = await resolveGfsUri(store, uri)
  } catch (err) {
    if (err instanceof GfsUriError) return { status: 400, body: { error: 'path_invalid' } }
    throw err
  }
  if (!resolved) return { status: 404, body: { error: 'not_found' } }
  return { status: 200, body: toResolveView(resolved) }
}

const OTHER_RID = '0123456789abcdef0123456789abcdef'
const OTHER_UUID = '01234567-89ab-cdef-0123-456789abcdef'

function seededStore(): FakeStore {
  const store = new FakeStore()
  store.byRid.set(RID, res({ resourceId: UUID, name: 'org', pathCache: '/org' }))
  // A file literally named after an upper-case rid only resolves by path; a
  // link parser applied to plain gfs:// input would turn it into a rid miss.
  store.byPath.set(
    `/${RID.toUpperCase()}`,
    res({ resourceId: OTHER_UUID, name: RID.toUpperCase(), pathCache: `/${RID.toUpperCase()}` })
  )
  store.byPath.set('/docs/report', res({ resourceId: OTHER_UUID, name: 'report' }))
  return store
}

const BASES = ['https://profile.example.com', 'http://profile.example.com:8443/']
const DRIVES = ['main', 'Main', 'team-x', 'a.b_c']
const ridArb = fc.constantFrom(RID, RID.toUpperCase(), OTHER_RID, 'f'.repeat(32), 'abc')
// Leading whitespace and scheme spellings the link parser tolerates, plus near
// misses it does not, so the property sees both sides of the bare-URI boundary.
const leadArb = fc.constantFrom('', '', ' ', '  ', '\t', '\n', '\u00a0', '\ufeff', '\u3000', 'x ')
const schemeArb = fc.constantFrom('gfs://', 'gfs://', 'GFS://', 'Gfs://', 'gFs://', 'gfs:/', 'gfs:')
const tailArb = fc.constantFrom('', ' ', '\t', '/')
const gfsArb = fc.oneof(
  fc
    .tuple(leadArb, schemeArb, fc.constantFrom(...DRIVES), ridArb, tailArb)
    .map(([lead, scheme, d, r, tail]) => `${lead}${scheme}${d}/${r}${tail}`),
  fc
    .tuple(leadArb, schemeArb, fc.constantFrom(...DRIVES), ridArb)
    .map(([lead, scheme, d, r]) => `${lead}${scheme}${d}/docs/report-${r}`),
  fc.constantFrom('gfs://main/docs/report', 'gfs://main', 'gfs://', `gfs://main/${RID} `)
)
const canonicalArb = fc
  .tuple(fc.constantFrom('main', 'team-x'), fc.constantFrom(RID, OTHER_RID))
  .map(([d, r]) => `gfs://${d}/${r}`)
const producedLinkArb = fc
  .tuple(fc.constantFrom(...BASES), canonicalArb, fc.boolean())
  .map(([base, uri, web]) => {
    const links = buildGfsResourceLinks(base, uri)
    return { uri, link: web ? links.webLink : links.deepLink }
  })
const linkArb = producedLinkArb.map(({ link }) => link)
// Spellings of a produced link the parser is meant to tolerate: surrounding
// whitespace that trim strips, and an upper-cased scheme/host (deep link
// `EVENFIRE://FILES`, web `HTTPS://HOST`).
const trimmableArb = fc.constantFrom('', ' ', '  ', '\t', '\n', '\u00a0', '\ufeff')
const tolerantLinkArb = fc
  .tuple(producedLinkArb, trimmableArb, trimmableArb, fc.boolean())
  .map(([{ uri, link }, lead, tail, upper]) => {
    const authorityEnd = link.startsWith('evenfire:') ? link.indexOf('?') : link.indexOf('/', 8)
    const spelled = upper
      ? link.slice(0, authorityEnd).toUpperCase() + link.slice(authorityEnd)
      : link
    return { uri, link: `${lead}${spelled}${tail}` }
  })
const mutatedLinkArb = fc
  .tuple(linkArb, fc.constantFrom('&x=1', '#frag', '&uri=gfs%3A%2F%2Fmain%2Fabc', '/', ' ', ''))
  .map(([link, suffix]) =>
    suffix === '/' ? link.replace('/open/files', '/open/files/') : `${link}${suffix}`
  )
const inputArb = fc.oneof(gfsArb, linkArb, mutatedLinkArb, fc.string(), fc.webUrl())

// Links written by hand rather than by the builder, so they reach spellings the
// builder never emits: a web link on any origin and port, a wrapped rid or
// scheme in upper case, a deep-link host in upper case and a `uri` value left
// unencoded. Each one carries the canonical URI it should resolve to, built
// here from its own parts. Near misses (`/OPEN/files`, a deep-link path or
// port, a short rid) stay in so the parser's rejections are exercised too.
const MIXED_RID = [...RID].map((c, i) => (i % 2 ? c.toUpperCase() : c)).join('')
const wrappedUriArb = fc
  .tuple(
    fc.constantFrom('gfs://', 'GFS://', 'Gfs://'),
    fc.constantFrom(...DRIVES),
    fc.constantFrom(RID, RID.toUpperCase(), MIXED_RID, OTHER_RID, 'abc')
  )
  .map(([scheme, drive, rid]) => ({
    scheme,
    drive,
    rid,
    raw: `${scheme}${drive}/${rid}`,
    uri: `gfs://${drive}/${rid.toLowerCase()}`,
    traits: [
      ...(scheme === 'gfs://' ? [] : ['upper-case-scheme']),
      ...(rid === rid.toLowerCase() ? [] : ['upper-case-rid']),
    ],
  }))
const uriParamArb = fc
  .tuple(wrappedUriArb, fc.constantFrom('encoded', 'unencoded', 'colon-only'))
  .map(([wrapped, encoding]) => ({
    ...wrapped,
    param:
      encoding === 'encoded'
        ? encodeURIComponent(wrapped.raw)
        : encoding === 'colon-only'
          ? `${wrapped.scheme.slice(0, -3)}%3A//${wrapped.drive}/${wrapped.rid}`
          : wrapped.raw,
    traits: encoding === 'unencoded' ? [...wrapped.traits, 'unencoded-uri'] : wrapped.traits,
  }))
const webWrappedArb = fc
  .tuple(
    fc.constantFrom('https', 'http', 'HTTPS', 'Http'),
    fc.domain(),
    fc.option(fc.integer({ min: 1, max: 65535 })),
    fc.constantFrom('/open/files', '/open/files', '/OPEN/files', '/open/files/'),
    uriParamArb
  )
  .map(([protocol, host, port, path, p]) => ({
    input: `${protocol}://${host}${port === null ? '' : `:${port}`}${path}?uri=${p.param}`,
    uri: p.uri,
    traits: ['web-link', ...(port === null ? [] : ['port']), ...p.traits],
  }))
const deepWrappedArb = fc
  .tuple(
    fc.constantFrom('evenfire', 'EVENFIRE'),
    fc.constantFrom('files', 'FILES', 'Files'),
    fc.constantFrom('', '', '/', ':80'),
    uriParamArb
  )
  .map(([scheme, host, suffix, p]) => ({
    input: `${scheme}://${host}${suffix}?uri=${p.param}`,
    uri: p.uri,
    traits: ['deep-link', ...p.traits],
  }))
const wrappedLinkArb = fc
  .tuple(fc.oneof(webWrappedArb, deepWrappedArb), trimmableArb, trimmableArb)
  .map(([link, lead, tail]) => ({ ...link, input: `${lead}${link.input}${tail}` }))

// Written apart from the route's own test on purpose: whatever the parser would
// read as a bare gfs URI once trimmed, in any letter case.
function looksLikeBareGfsUri(input: string): boolean {
  return input.trim().toLowerCase().startsWith('gfs://')
}

describe('resolveUriToHttp — link formats (I-14)', () => {
  it('keeps the old result for every bare gfs URI and every input the link parser rejects', async () => {
    await fc.assert(
      fc.asyncProperty(inputArb, async input => {
        if (!looksLikeBareGfsUri(input) && parseGfsResourceLink(input) !== null) return
        const store = seededStore()
        expect(await resolveUriToHttp(store, input)).toEqual(
          await resolveUriToHttpBefore(store, input)
        )
      }),
      { numRuns: 2000 }
    )
  })

  it('resolves every link the real builder produces like its canonical gfs:// URI', async () => {
    await fc.assert(
      fc.asyncProperty(tolerantLinkArb, async ({ uri, link }) => {
        const store = seededStore()
        expect(await resolveUriToHttp(store, link)).toEqual(
          await resolveUriToHttpBefore(store, uri)
        )
      }),
      { numRuns: 500 }
    )
  })

  it('resolves every link the parser accepts like the gfs:// URI it wraps', async () => {
    const accepted = new Set<string>()
    await fc.assert(
      fc.asyncProperty(wrappedLinkArb, async ({ input, uri, traits }) => {
        const parsed = parseGfsResourceLink(input)
        if (parsed === null || looksLikeBareGfsUri(input)) return
        traits.forEach(trait => accepted.add(trait))
        // The expected URI comes from the generator, not from the parser.
        expect(parsed).toEqual({ uri })
        const store = seededStore()
        expect(await resolveUriToHttp(store, input)).toEqual(
          await resolveUriToHttpBefore(store, uri)
        )
      }),
      { numRuns: 1000 }
    )
    // Guards against a generator drift that would leave the property vacuous
    // for the spellings it exists to cover.
    expect([...accepted].sort()).toEqual(
      [
        'deep-link',
        'port',
        'unencoded-uri',
        'upper-case-rid',
        'upper-case-scheme',
        'web-link',
      ].sort()
    )
  })

  it('a plain gfs:// URI never goes through the link parser', async () => {
    const out = await resolveUriToHttp(seededStore(), `gfs://main/${RID.toUpperCase()}`)
    expect(out.status).toBe(200)
    expect(out.body).toMatchObject({ name: RID.toUpperCase() })
  })

  it.each([
    ['leading space', ` gfs://main/${RID}`],
    ['leading tab', `\tgfs://main/${RID}`],
    ['upper-case scheme', `GFS://main/${RID}`],
    ['mixed-case scheme', `Gfs://main/${RID}`],
  ])('a bare gfs URI the old route rejected (%s) keeps its old result', async (_label, input) => {
    const expected = await resolveUriToHttpBefore(seededStore(), input)
    const out = await resolveUriToHttp(seededStore(), input)
    expect(out).toEqual(expected)
    // The link parser does accept this input, so the case is only meaningful
    // while the old result differs from resolving its canonical form.
    const canonical = await resolveUriToHttpBefore(seededStore(), `gfs://main/${RID}`)
    expect(parseGfsResourceLink(input)).toEqual({ uri: `gfs://main/${RID}` })
    expect(out).not.toEqual(canonical)
  })

  it.each([
    ['web link', buildGfsResourceLinks('https://profile.example.com', `gfs://main/${RID}`).webLink],
    [
      'deep link',
      buildGfsResourceLinks('https://profile.example.com', `gfs://main/${RID}`).deepLink,
    ],
    [
      'web link with surrounding spaces',
      `  ${buildGfsResourceLinks('https://p.example.com', `gfs://main/${RID}`).webLink} `,
    ],
    [
      'web link with an upper-case rid',
      `https://profile.example.com/open/files?uri=gfs%3A%2F%2Fmain%2F${RID.toUpperCase()}`,
    ],
  ])('200 + the canonical view for a %s', async (_label, link) => {
    const out = await resolveUriToHttp(seededStore(), link)
    expect(out.status).toBe(200)
    expect(out.body).toMatchObject({ gfsUri: `gfs://main/${RID}`, name: 'org' })
  })

  it.each([
    ['trailing slash', `https://profile.example.com/open/files/?uri=gfs%3A%2F%2Fmain%2F${RID}`],
    ['extra key', `https://profile.example.com/open/files?uri=gfs%3A%2F%2Fmain%2F${RID}&x=1`],
    [
      'duplicated uri',
      `https://profile.example.com/open/files?uri=gfs%3A%2F%2Fmain%2F${RID}&uri=gfs%3A%2F%2Fmain%2F${RID}`,
    ],
    ['userinfo', `https://u@profile.example.com/open/files?uri=gfs%3A%2F%2Fmain%2F${RID}`],
    [
      'human-form uri inside a web link',
      `https://profile.example.com/open/files?uri=gfs%3A%2F%2Fmain%2Fdocs%2Freport-${RID}`,
    ],
  ])('a link the parser rejects (%s) stays 400 path_invalid, as before', async (_label, link) => {
    const out = await resolveUriToHttp(seededStore(), link)
    expect(out).toEqual({ status: 400, body: { error: 'path_invalid' } })
  })
})

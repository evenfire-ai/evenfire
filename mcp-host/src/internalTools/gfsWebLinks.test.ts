import { beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import {
  buildGfsResourceWebLink,
  normalizeProfileUiOrigin,
  parseGfsResourceLink,
} from '@clerum/desktop-app-links'
import { type GfscProducer, type GfscResource, gfscProducer } from './__tests__/gfscProducer'
import {
  GFS_WEB_LINK_MAX_DEPTH,
  PROFILE_UI_LINK_ENV,
  gfsResourceWebLink,
  resolveProfileUiLinkBase,
  withGfsWebLinks,
} from './gfsWebLinks'

let producer: GfscProducer
beforeAll(async () => {
  producer = await gfscProducer()
})

const PROFILE_UI_PORT = 3001
const LOOPBACK_PROFILE_UI = `http://127.0.0.1:${PROFILE_UI_PORT}`
const BASE = 'https://profile.example.com'

const driveArb = fc.stringMatching(/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,14}[A-Za-z0-9])?$/)

const resourceArb: fc.Arbitrary<GfscResource> = fc.record({
  resourceId: fc.oneof(
    fc.uuid(),
    fc.uuid().map(id => id.replace(/-/g, ''))
  ),
  drive: driveArb,
  parentResourceId: fc.option(fc.uuid(), { nil: null }),
  name: fc.string({ minLength: 1, maxLength: 20 }),
  kind: fc.constantFrom('file' as const, 'directory' as const),
  pathCache: fc.option(fc.string({ maxLength: 30 }), { nil: null }),
  version: fc.nat(),
  bytes: fc.nat(),
  blobKey: fc.constant(null),
  contentSha256: fc.constant(null),
  deletedAt: fc.constant(null),
  updatedAt: fc
    .date({
      min: new Date('2020-01-01T00:00:00Z'),
      max: new Date('2030-01-01T00:00:00Z'),
      noInvalidDate: true,
    })
    .map(d => d.toISOString()),
})

// gfsc views come from the producer; everything else is an arbitrary JSON tree
// that also carries the keys the walker reads, with values of any shape.
function treeArb(): fc.Arbitrary<unknown> {
  const key = fc.oneof(
    fc.string({ maxLength: 8 }),
    fc.constantFrom('gfsUri', 'webLink', '__proto__', 'data', 'items', 'resource', 'source')
  )
  const { tree } = fc.letrec<{ tree: unknown }>(tie => ({
    tree: fc.oneof(
      { depthSize: 'small', withCrossShrink: true },
      fc.jsonValue({ maxDepth: 1 }),
      resourceArb.map(resource => producer.toView(resource)),
      resourceArb.map(resource => producer.ok(producer.toView(resource))),
      fc.array(tie('tree'), { maxLength: 4 }),
      fc.dictionary(key, tie('tree'), { maxKeys: 4, noNullPrototype: true }),
      fc.record({
        gfsUri: fc.oneof(
          fc.string(),
          resourceArb.map(resource => producer.toView(resource).gfsUri),
          resourceArb.map(resource => producer.toView(resource).gfsUri.toUpperCase())
        ),
        child: tie('tree'),
      }),
      fc.record({
        gfsUri: resourceArb.map(resource => producer.toView(resource).gfsUri),
        webLink: fc.jsonValue({ maxDepth: 0 }),
      })
    ),
  }))
  return tree
}

const baseArb = fc
  .oneof(
    fc.constantFrom(BASE, LOOPBACK_PROFILE_UI, 'https://p.example.org:8443'),
    fc.domain().map(domain => normalizeProfileUiOrigin(`https://${domain}`))
  )
  .filter((base): base is string => base !== null)

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

/** `linked` with every webLink the original did not have removed. */
function stripAdded(original: unknown, linked: unknown): unknown {
  if (Array.isArray(original) && Array.isArray(linked))
    return linked.map((item, index) => stripAdded(original[index], item))
  if (!isPlainObject(original) || !isPlainObject(linked)) return linked
  return Object.fromEntries(
    Object.entries(linked)
      .filter(([key]) => key !== 'webLink' || hasOwn(original, 'webLink'))
      .map(([key, value]) => [key, stripAdded(original[key], value)])
  )
}

/** Every webLink present in `linked` but not in `original`, with its sibling gfsUri and depth. */
function addedLinks(
  original: unknown,
  linked: unknown,
  depth = 0
): Array<{ webLink: unknown; gfsUri: unknown; depth: number }> {
  if (Array.isArray(original) && Array.isArray(linked))
    return linked.flatMap((item, index) => addedLinks(original[index], item, depth + 1))
  if (!isPlainObject(original) || !isPlainObject(linked)) return []
  const own =
    hasOwn(linked, 'webLink') && !hasOwn(original, 'webLink')
      ? [{ webLink: linked.webLink, gfsUri: linked.gfsUri, depth }]
      : []
  return [
    ...own,
    ...Object.keys(linked).flatMap(key => addedLinks(original[key], linked[key], depth + 1)),
  ]
}

/** Objects within the depth bound that hold a canonical gfsUri and no webLink. */
function linkableObjects(value: unknown, depth = 0): Array<Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || depth > GFS_WEB_LINK_MAX_DEPTH) return []
  if (Array.isArray(value)) return value.flatMap(item => linkableObjects(item, depth + 1))
  const record = value as Record<string, unknown>
  const own =
    typeof record.gfsUri === 'string' &&
    /^gfs:\/\/[^/]+\/[0-9a-f]{32}$/.test(record.gfsUri) &&
    parseGfsResourceLink(record.gfsUri)?.uri === record.gfsUri &&
    !hasOwn(record, 'webLink')
      ? [record]
      : []
  return [...own, ...Object.values(record).flatMap(child => linkableObjects(child, depth + 1))]
}

const json = (value: unknown) => JSON.stringify(value)

describe('withGfsWebLinks', () => {
  it('is the identity without a base', () => {
    fc.assert(
      fc.property(treeArb(), fc.constantFrom(null, undefined, ''), (value, base) => {
        expect(withGfsWebLinks(value, base)).toBe(value)
      }),
      { numRuns: 500 }
    )
  })

  it('only adds webLink keys: removing the added ones gives back the input, untouched', () => {
    fc.assert(
      fc.property(treeArb(), baseArb, (value, base) => {
        const before = json(value)
        const linked = withGfsWebLinks(value, base)
        expect(json(value)).toBe(before)
        expect(json(stripAdded(value, linked))).toBe(before)
      }),
      { numRuns: 2000 }
    )
  })

  it('is idempotent', () => {
    fc.assert(
      fc.property(treeArb(), baseArb, (value, base) => {
        const once = withGfsWebLinks(value, base)
        expect(json(withGfsWebLinks(once, base))).toBe(json(once))
      }),
      { numRuns: 2000 }
    )
  })

  it('links back to the sibling gfsUri, on the base, within the depth bound', () => {
    fc.assert(
      fc.property(treeArb(), baseArb, (value, base) => {
        for (const { webLink, gfsUri, depth } of addedLinks(value, withGfsWebLinks(value, base))) {
          expect(typeof webLink).toBe('string')
          expect(parseGfsResourceLink(webLink as string)?.uri).toBe(gfsUri)
          expect(new URL(webLink as string).origin).toBe(base)
          expect(depth).toBeLessThanOrEqual(GFS_WEB_LINK_MAX_DEPTH)
        }
      }),
      { numRuns: 2000 }
    )
  })

  it('links every canonical gfsUri within the depth bound that has no webLink', () => {
    fc.assert(
      fc.property(treeArb(), baseArb, (value, base) => {
        const expected = linkableObjects(value).length
        expect(addedLinks(value, withGfsWebLinks(value, base))).toHaveLength(expected)
      }),
      { numRuns: 2000 }
    )
  })

  it('links every view gfsc produces', () => {
    fc.assert(
      fc.property(resourceArb, baseArb, (resource, base) => {
        const view = producer.toView(resource)
        const linked = withGfsWebLinks(producer.ok(view), base) as { data: { webLink?: string } }
        expect(parseGfsResourceLink(linked.data.webLink ?? '')?.uri).toBe(view.gfsUri)
      }),
      { numRuns: 500 }
    )
  })

  it('keeps a webLink that is already there', () => {
    const view = producer.toView({
      resourceId: '0123456789abcdef0123456789abcdef',
      drive: 'main',
      parentResourceId: null,
      name: 'report.md',
      kind: 'file',
      pathCache: null,
      version: 1,
      bytes: 3,
      blobKey: null,
      contentSha256: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const linked = withGfsWebLinks({ ...view, webLink: 'https://elsewhere.example/x' }, BASE)
    expect(linked.webLink).toBe('https://elsewhere.example/x')
  })

  it('leaves a view below the depth bound as it is', () => {
    const view = producer.toView({
      resourceId: '0123456789abcdef0123456789abcdef',
      drive: 'main',
      parentResourceId: null,
      name: 'deep.md',
      kind: 'file',
      pathCache: null,
      version: 1,
      bytes: 3,
      blobKey: null,
      contentSha256: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const nest = (levels: number): unknown => (levels === 0 ? view : { next: nest(levels - 1) })
    const at = (value: unknown, levels: number): Record<string, unknown> =>
      levels === 0
        ? (value as Record<string, unknown>)
        : at((value as { next: unknown }).next, levels - 1)
    const shallow = withGfsWebLinks(nest(GFS_WEB_LINK_MAX_DEPTH), BASE)
    expect(at(shallow, GFS_WEB_LINK_MAX_DEPTH).webLink).toBeDefined()
    const deep = withGfsWebLinks(nest(GFS_WEB_LINK_MAX_DEPTH + 1), BASE)
    expect(at(deep, GFS_WEB_LINK_MAX_DEPTH + 1)).toEqual(view)
  })

  it('keeps a "__proto__" key as data', () => {
    const view = producer.toView({
      resourceId: '0123456789abcdef0123456789abcdef',
      drive: 'main',
      parentResourceId: null,
      name: 'proto.md',
      kind: 'file',
      pathCache: null,
      version: 1,
      bytes: 3,
      blobKey: null,
      contentSha256: null,
      deletedAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })
    const value = JSON.parse(`{"__proto__": ${JSON.stringify(view)}}`) as Record<string, unknown>
    const linked = withGfsWebLinks(value, BASE) as Record<string, unknown>
    expect(Object.getPrototypeOf(linked)).toBe(Object.prototype)
    expect(Object.keys(linked)).toEqual(['__proto__'])
    expect((linked['__proto__'] as { webLink?: string }).webLink).toBeDefined()
  })
})

describe('gfsResourceWebLink', () => {
  const rid = '0123456789abcdef0123456789abcdef'
  const dashed = '01234567-89ab-cdef-0123-456789abcdef'

  it('links the canonical URI of a reference, whatever form its resourceId takes', () => {
    for (const resourceId of [rid, dashed, rid.toUpperCase()]) {
      const webLink = gfsResourceWebLink(BASE, 'main', resourceId)
      expect(parseGfsResourceLink(webLink ?? '')?.uri).toBe(`gfs://main/${rid}`)
    }
  })

  it('gives no link for a resourceId or drive gfs URIs cannot carry', () => {
    expect(gfsResourceWebLink(BASE, 'main', 'report.md')).toBeNull()
    expect(gfsResourceWebLink(BASE, 'has space', rid)).toBeNull()
    expect(gfsResourceWebLink(BASE, '', rid)).toBeNull()
    // Witness: the canonical drive and rid do get a link.
    expect(gfsResourceWebLink(BASE, 'main', rid)).toBe(
      buildGfsResourceWebLink(BASE, `gfs://main/${rid}`)
    )
  })
})

describe('resolveProfileUiLinkBase', () => {
  const warn = () => ({ warn: vi.fn() })
  const env = (base?: string, flag?: string) => ({
    [PROFILE_UI_LINK_ENV.baseUrl]: base,
    [PROFILE_UI_LINK_ENV.allowLoopback]: flag,
  })

  it('normalizes a valid origin, silently', () => {
    const log = warn()
    expect(resolveProfileUiLinkBase(env(' https://Profile.Example.com:443/ '), log)).toBe(BASE)
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('has no base, silently, when the variable is unset or blank', () => {
    for (const base of [undefined, '', '   ']) {
      const log = warn()
      expect(resolveProfileUiLinkBase(env(base), log)).toBeNull()
      expect(log.warn).not.toHaveBeenCalled()
    }
    // Witness: a set variable does give a base.
    expect(resolveProfileUiLinkBase(env(BASE), warn())).toBe(BASE)
  })

  it('warns once and has no base for an invalid value, without logging it', () => {
    for (const base of [
      'profile.example.com',
      'https://user:secret@profile.example.com',
      'https://profile.example.com/app',
    ]) {
      const log = warn()
      expect(resolveProfileUiLinkBase(env(base, 'true'), log)).toBeNull()
      expect(log.warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(log.warn.mock.calls)).not.toContain('secret')
      expect(JSON.stringify(log.warn.mock.calls)).not.toContain(base)
    }
  })

  it('refuses a local-only base unless the loopback flag is exactly "true"', () => {
    for (const flag of [undefined, 'false', 'TRUE', ' true', '1']) {
      const log = warn()
      expect(resolveProfileUiLinkBase(env(LOOPBACK_PROFILE_UI, flag), log)).toBeNull()
      expect(log.warn).toHaveBeenCalledTimes(1)
    }
    const log = warn()
    expect(resolveProfileUiLinkBase(env(LOOPBACK_PROFILE_UI, 'true'), log)).toBe(
      LOOPBACK_PROFILE_UI
    )
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('treats every local-only form as loopback, including the ones only normalization reveals', () => {
    for (const base of [
      `http://0x7f.1:${PROFILE_UI_PORT}`,
      `http://LOCALHOST:${PROFILE_UI_PORT}`,
      'http://wiki.localhost',
      `http://[::1]:${PROFILE_UI_PORT}`,
    ]) {
      expect(resolveProfileUiLinkBase(env(base), warn())).toBeNull()
      expect(resolveProfileUiLinkBase(env(base, 'true'), warn())).not.toBeNull()
    }
  })

  it('ignores the flag for a base that is not local-only', () => {
    expect(resolveProfileUiLinkBase(env(BASE, 'true'), warn())).toBe(BASE)
    expect(resolveProfileUiLinkBase(env(BASE), warn())).toBe(BASE)
  })
})

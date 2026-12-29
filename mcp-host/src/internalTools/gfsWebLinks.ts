import {
  buildGfsResourceWebLink,
  isLocalOnlyProfileUiOrigin,
  normalizeGfsResourceUri,
  normalizeProfileUiOrigin,
} from '@clerum/desktop-app-links'
import { normalizeGfsRid } from '@clerum/gfs-interaction-policy'
import { logger } from '../logger'

/** Pod env HCC and WRC inject with the profile-ui origin for EvenDrive web links. */
export const PROFILE_UI_LINK_ENV = Object.freeze({
  baseUrl: 'MCP_HOST_PROFILE_UI_BASE_URL',
  allowLoopback: 'MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI',
})

/**
 * The profile-ui origin to build EvenDrive web links with, or null when there
 * is none to trust. A local-only origin (loopback, 0.0.0.0, *.localhost) only
 * works on the machine that opens the link, so a link built from it and sent
 * to Slack or email would point the reader at their own computer: it counts as
 * unconfigured unless the deployment opts in with the flag, which only local
 * clusters set.
 */
export function resolveProfileUiLinkBase(
  env: Readonly<Record<string, string | undefined>>,
  log: Pick<typeof logger, 'warn'> = logger
): string | null {
  const raw = env[PROFILE_UI_LINK_ENV.baseUrl]?.trim()
  if (!raw) return null
  const origin = normalizeProfileUiOrigin(raw)
  // The raw value is not logged: an invalid one may carry credentials.
  if (origin === null) {
    log.warn(
      { component: 'Config', configurationKey: PROFILE_UI_LINK_ENV.baseUrl },
      'Ignoring the profile-ui base: it is not an http(s) origin; EvenDrive web links are off'
    )
    return null
  }
  if (isLocalOnlyProfileUiOrigin(origin) && env[PROFILE_UI_LINK_ENV.allowLoopback] !== 'true') {
    log.warn(
      {
        component: 'Config',
        configurationKey: PROFILE_UI_LINK_ENV.baseUrl,
        flag: PROFILE_UI_LINK_ENV.allowLoopback,
      },
      'Ignoring the profile-ui base: it is local-only and the loopback flag is off; EvenDrive web links are off'
    )
    return null
  }
  return origin
}

/**
 * The web link of a gfs URI, or null. Only a URI already in canonical form
 * gets one: canonicalizing would lower-case the rid, so the link could name a
 * different resource than the `gfsUri` it sits next to.
 */
export function gfsWebLink(base: string, gfsUri: string): string | null {
  if (normalizeGfsResourceUri(gfsUri) !== gfsUri) return null
  return buildGfsResourceWebLink(base, gfsUri)
}

/**
 * The web link of a resource known only by drive and resourceId, as the
 * turn-context reference lines carry it. Admission checked that resourceId
 * against gfsc's own rid after the same normalization, so the canonical URI
 * names the resource the line describes.
 */
export function gfsResourceWebLink(base: string, drive: string, resourceId: string): string | null {
  const rid = normalizeGfsRid(resourceId)
  if (rid === null) return null
  const uri = normalizeGfsResourceUri(`gfs://${drive}/${rid}`)
  return uri === null ? null : buildGfsResourceWebLink(base, uri)
}

// gfsc views sit at most four levels down (an envelope's data, a page's items,
// a save's resource); the bound only keeps a hostile or runaway payload from
// recursing without limit.
export const GFS_WEB_LINK_MAX_DEPTH = 8

/**
 * Adds a `webLink` next to every canonical `gfsUri` in a tool result, so the
 * model can hand a person a clickable link it never has to build. Nothing else
 * changes: no key is removed or rewritten, an existing `webLink` is kept, and
 * without a base the value comes back as is.
 */
export function withGfsWebLinks<T>(value: T, base: string | null | undefined): T {
  if (!base) return value
  return addWebLinks(value, base, 0) as T
}

function addWebLinks(value: unknown, base: string, depth: number): unknown {
  if (value === null || typeof value !== 'object' || depth > GFS_WEB_LINK_MAX_DEPTH) return value
  if (Array.isArray(value)) return value.map(item => addWebLinks(item, base, depth + 1))
  // Object.fromEntries defines own properties, so a "__proto__" key parsed
  // from JSON stays a plain key instead of replacing the prototype.
  const out: Record<string, unknown> = Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, addWebLinks(child, base, depth + 1)])
  )
  const gfsUri = (value as Record<string, unknown>).gfsUri
  if (typeof gfsUri === 'string' && !Object.prototype.hasOwnProperty.call(value, 'webLink')) {
    const webLink = gfsWebLink(base, gfsUri)
    if (webLink !== null) Object.defineProperty(out, 'webLink', webLinkProperty(webLink))
  }
  return out
}

function webLinkProperty(webLink: string): PropertyDescriptor {
  return { value: webLink, enumerable: true, writable: true, configurable: true }
}

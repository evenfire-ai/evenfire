'use strict'

const SANDBOX_UI_DEEP_LINK_HOST = 'app'
const SANDBOX_UI_DEEP_LINK_PROTOCOL = 'evenfire:'
const CLERUM_OAUTH_PROTOCOL = 'clerum:'
const SANDBOX_UI_WEB_LINK_PATH = '/open/apps'
const GFS_RESOURCE_DEEP_LINK_HOST = 'files'
const GFS_RESOURCE_WEB_LINK_PATH = '/open/files'
const DESKTOP_ENVIRONMENT_DEEP_LINK_HOST = 'desktop-environment'
const DESKTOP_SETUP_DEEP_LINK_HOST = 'desktop-setup'
const MAX_APP_SEGMENT_LENGTH = 253
const MAX_APP_ROUTE_LENGTH = 4096
const MAX_TEAM_ID_LENGTH = 255
const APP_SEGMENT_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/
const TEAM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const ROUTE_UNSAFE_CHAR_PATTERN = /[\u0000-\u001f\u007f\u2028\u2029]/
const PERCENT_ESCAPE_PATTERN = /%[0-9a-f]{2}/i
const RECURSIVE_ROUTE_ESCAPE_PATTERN =
  /%(?:25)*(?:00|0a|0d|1c|1d|1e|1f|23|2e|2f|3f|5c|7f|e2%80%a8|e2%80%a9)/i
const MAX_ROUTE_SEGMENT_DECODE_DEPTH = 6

function isValidAppSegment(value) {
  return (
    value.length > 0 && value.length <= MAX_APP_SEGMENT_LENGTH && APP_SEGMENT_PATTERN.test(value)
  )
}

function normalizeTeamId(rawTeamId) {
  const teamId = String(rawTeamId || '').trim()
  if (!teamId) return ''
  if (teamId.length > MAX_TEAM_ID_LENGTH || !TEAM_ID_PATTERN.test(teamId)) return null
  return teamId
}

function isUnsafeRouteSegment(rawSegment) {
  let segment = rawSegment
  for (let depth = 0; depth <= MAX_ROUTE_SEGMENT_DECODE_DEPTH; depth += 1) {
    if (segment === '.' || segment === '..' || segment.trim() !== segment) return true
    if (
      segment.includes('/') ||
      segment.includes('\\') ||
      segment.includes('?') ||
      segment.includes('#') ||
      ROUTE_UNSAFE_CHAR_PATTERN.test(segment)
    ) {
      return true
    }
    if (!PERCENT_ESCAPE_PATTERN.test(segment)) return false
    let decoded
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      return true
    }
    if (decoded === segment) return false
    segment = decoded
  }
  return RECURSIVE_ROUTE_ESCAPE_PATTERN.test(segment)
}

function canonicalizeRouteSegment(rawSegment) {
  let segment = rawSegment
  for (let depth = 0; depth <= MAX_ROUTE_SEGMENT_DECODE_DEPTH; depth += 1) {
    if (isUnsafeRouteSegment(segment)) return null
    if (!PERCENT_ESCAPE_PATTERN.test(segment)) return segment
    let decoded
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      return null
    }
    if (decoded === segment) return segment
    segment = decoded
  }
  return PERCENT_ESCAPE_PATTERN.test(segment) ? null : segment
}

function normalizeSandboxUiRoute(rawPath) {
  const routePath = String(rawPath || '')
  if (!routePath) return undefined
  if (
    routePath.length > MAX_APP_ROUTE_LENGTH ||
    !routePath.startsWith('/') ||
    routePath.startsWith('//') ||
    routePath.includes('\\') ||
    routePath.includes('?') ||
    routePath.includes('#') ||
    ROUTE_UNSAFE_CHAR_PATTERN.test(routePath)
  ) {
    return null
  }
  const canonicalSegments = []
  for (const segment of routePath.split('/')) {
    const canonicalSegment = canonicalizeRouteSegment(segment)
    if (canonicalSegment === null) return null
    canonicalSegments.push(canonicalSegment)
  }
  const canonicalPath = canonicalSegments.join('/')
  if (canonicalPath.length > MAX_APP_ROUTE_LENGTH) return null
  return canonicalPath
}

function validateParts(parts) {
  const recipeNs = String(parts.recipeNs || '').trim()
  const recipeName = String(parts.recipeName || '').trim()
  const routePath = normalizeSandboxUiRoute(parts.path)
  const teamId = normalizeTeamId(parts.teamId)
  if (
    !isValidAppSegment(recipeNs) ||
    !isValidAppSegment(recipeName) ||
    routePath === null ||
    teamId === null
  ) {
    return null
  }
  return { recipeNs, recipeName, path: routePath, teamId: teamId || undefined }
}

function buildSandboxUiDeepLink(parts) {
  const valid = validateParts(parts)
  if (!valid) throw new Error('Cannot create a deep link for this app route')
  const url = new URL(
    `${SANDBOX_UI_DEEP_LINK_PROTOCOL}//${SANDBOX_UI_DEEP_LINK_HOST}/` +
      `${encodeURIComponent(valid.recipeNs)}/${encodeURIComponent(valid.recipeName)}`
  )
  if (valid.path) url.searchParams.set('path', valid.path)
  if (valid.teamId) url.searchParams.set('team', valid.teamId)
  return url.toString()
}

function buildSandboxUiWebLink(profileUiBaseUrl, parts) {
  const valid = validateParts(parts)
  if (!valid) throw new Error('Cannot create a deep link for this app route')
  const origin = normalizeProfileUiOrigin(profileUiBaseUrl)
  if (!origin) throw new Error('Cannot create a shareable link for this desktop environment')
  const webLink = new URL(
    `${SANDBOX_UI_WEB_LINK_PATH}/${encodeURIComponent(valid.recipeNs)}/` +
      encodeURIComponent(valid.recipeName),
    origin
  )
  const search = new URLSearchParams()
  if (valid.path) search.set('path', valid.path)
  if (valid.teamId) search.set('team', valid.teamId)
  webLink.search = search.toString()
  return webLink.toString()
}

function parseSandboxUiDeepLink(rawUrl) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (
    parsed.protocol !== SANDBOX_UI_DEEP_LINK_PROTOCOL ||
    parsed.hostname.toLowerCase() !== SANDBOX_UI_DEEP_LINK_HOST ||
    parsed.port
  ) {
    return null
  }
  // The canonical app target has exactly two path segments. Reject a trailing
  // slash explicitly so producers and consumers cannot disagree on identity.
  if (parsed.pathname.endsWith('/')) return null

  const segments = parsed.pathname.split('/')
  if (segments.length !== 3 || segments[0] !== '' || !segments[1] || !segments[2]) return null
  let recipeNs
  let recipeName
  try {
    recipeNs = decodeURIComponent(segments[1] || '')
    recipeName = decodeURIComponent(segments[2] || '')
  } catch {
    return null
  }
  const valid = validateParts({
    recipeNs,
    recipeName,
    path: parsed.searchParams.get('path') || undefined,
    teamId: parsed.searchParams.get('team') || undefined,
  })
  if (!valid) return null
  return {
    appRef: `${valid.recipeNs}/${valid.recipeName}`,
    ...(valid.path ? { path: valid.path } : {}),
    ...(valid.teamId ? { teamId: valid.teamId } : {}),
  }
}

function sandboxUiDeepLinkTargetsEqual(left, right) {
  return (
    left.appRef.toLowerCase() === right.appRef.toLowerCase() &&
    (left.path || '') === (right.path || '') &&
    (left.teamId || '') === (right.teamId || '')
  )
}

function normalizeGfsResourceUri(rawUri) {
  if (typeof rawUri !== 'string' || rawUri.length > 1024) return null
  const match =
    /^gfs:\/\/([A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?)\/([0-9a-f]{32})$/i.exec(rawUri)
  if (!match) return null
  const drive = match[1]
  const rid = match[2]
  if (!drive || !rid) return null
  return `gfs://${drive}/${rid.toLowerCase()}`
}

function buildGfsResourceDeepLink(uri) {
  const canonicalUri = normalizeGfsResourceUri(uri)
  if (!canonicalUri) throw new Error('Cannot create a deep link for this resource')
  const url = new URL(`evenfire://${GFS_RESOURCE_DEEP_LINK_HOST}`)
  url.searchParams.set('uri', canonicalUri)
  return url.toString()
}

// Structural check only. Whether a loopback or plain-http origin may be published or stored is
// the consumer's trust decision, which depends on where the value came from.
function normalizeProfileUiOrigin(raw) {
  if (typeof raw !== 'string') return null
  let url
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    return null
  }
  return url.origin
}

const LOOPBACK_PROFILE_UI_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

// Classifies only; each producer decides what a loopback origin means for it. The host set matches
// the desktop's trust policy on purpose, so both sides agree on what "loopback" is.
function isLoopbackProfileUiOrigin(raw) {
  const origin = normalizeProfileUiOrigin(raw)
  return origin !== null && LOOPBACK_PROFILE_UI_HOSTNAMES.has(new URL(origin).hostname)
}

const LOCAL_ONLY_IPV4_FIRST_OCTETS = new Set([0, 127])
const LOCAL_ONLY_IPV6_HOSTNAMES = new Set(['[::1]', '[::]'])
const IPV4_HOSTNAME_PATTERN = /^(\d{1,3})\.\d{1,3}\.\d{1,3}\.\d{1,3}$/
const IPV4_MAPPED_HOSTNAME_PATTERN = /^\[::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}\]$/
// Loopback aliases that stock /etc/hosts files ship (Debian, RHEL, Docker images). They resolve to
// the machine opening the link just like localhost, and a base copied from a container can carry one.
const LOCAL_ONLY_HOSTS_FILE_ALIASES = new Set([
  'localhost.localdomain',
  'localhost6',
  'localhost6.localdomain6',
  'ip6-localhost',
  'ip6-loopback',
])

// Kept apart from isLoopbackProfileUiOrigin on purpose. That set allows (the desktop trusts it), so
// staying short fails closed there. A producer uses this one to deny, so it must be the wide set:
// folding them together would loosen one side or the other.
function isLocalOnlyProfileUiOrigin(raw) {
  const origin = normalizeProfileUiOrigin(raw)
  if (origin === null) return false
  const hostname = new URL(origin).hostname
  if (LOCAL_ONLY_IPV6_HOSTNAMES.has(hostname)) return true
  const ipv4 = IPV4_HOSTNAME_PATTERN.exec(hostname)
  if (ipv4) return LOCAL_ONLY_IPV4_FIRST_OCTETS.has(Number(ipv4[1]))
  const mapped = IPV4_MAPPED_HOSTNAME_PATTERN.exec(hostname)
  if (mapped) return LOCAL_ONLY_IPV4_FIRST_OCTETS.has(Number.parseInt(mapped[1], 16) >> 8)
  const name = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname
  return (
    name === 'localhost' || name.endsWith('.localhost') || LOCAL_ONLY_HOSTS_FILE_ALIASES.has(name)
  )
}

function buildGfsResourceWebLink(profileUiBaseUrl, uri) {
  const canonicalUri = normalizeGfsResourceUri(uri)
  if (!canonicalUri) throw new Error('Cannot create a deep link for this resource')
  const origin = normalizeProfileUiOrigin(profileUiBaseUrl)
  if (!origin) throw new Error('Cannot create a shareable link for this desktop environment')
  const webLink = new URL(GFS_RESOURCE_WEB_LINK_PATH, origin)
  webLink.searchParams.set('uri', canonicalUri)
  return webLink.toString()
}

// No resource kind: the link must not claim one, the opener learns it from the resolve.
function buildGfsResourceLinks(profileUiBaseUrl, uri) {
  return {
    webLink: buildGfsResourceWebLink(profileUiBaseUrl, uri),
    deepLink: buildGfsResourceDeepLink(uri),
  }
}

function parseGfsResourceDeepLink(rawUrl) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (
    parsed.protocol !== SANDBOX_UI_DEEP_LINK_PROTOCOL ||
    parsed.hostname.toLowerCase() !== GFS_RESOURCE_DEEP_LINK_HOST ||
    parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '' ||
    parsed.hash ||
    [...parsed.searchParams.keys()].some(key => key !== 'uri') ||
    parsed.searchParams.getAll('uri').length !== 1
  ) {
    return null
  }
  const uri = normalizeGfsResourceUri(parsed.searchParams.get('uri'))
  return uri ? { uri } : null
}

function parseGfsResourceLink(rawLink) {
  if (typeof rawLink !== 'string' || rawLink.length > 4096) return null
  const value = rawLink.trim()
  const uri = normalizeGfsResourceUri(value)
  if (uri) return { uri }

  const desktopTarget = parseGfsResourceDeepLink(value)
  if (desktopTarget) return desktopTarget

  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return null
  }
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== GFS_RESOURCE_WEB_LINK_PATH ||
    parsed.hash ||
    [...parsed.searchParams.keys()].some(key => key !== 'uri') ||
    parsed.searchParams.getAll('uri').length !== 1
  ) {
    return null
  }

  const webUri = normalizeGfsResourceUri(parsed.searchParams.get('uri'))
  return webUri ? { uri: webUri } : null
}

// Installed desktops parse these links with the rules below, so the builders must keep emitting
// the exact same bytes and the parsers must stay as tolerant as the shipped desktop router:
// port, userinfo, path, hash and unknown keys are ignored, and the first repeated key wins.
function parseDesktopHandoffQuery(rawUrl, host) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  // `evenfire:` is not a special scheme, so `URL` keeps the host's original case.
  if (parsed.protocol !== SANDBOX_UI_DEEP_LINK_PROTOCOL || parsed.hostname.toLowerCase() !== host) {
    return null
  }
  return parsed.searchParams
}

// The object literal fixes key order and drops anything else the caller passes. Values are not
// coerced: a caller passing a non-string gets the same `URLSearchParams` stringification as before.
function buildDesktopEnvironmentDeepLink(parts) {
  const params = new URLSearchParams({
    externalRestApiBaseUrl: parts.externalRestApiBaseUrl,
    tenantName: parts.tenantName,
  })
  return `${SANDBOX_UI_DEEP_LINK_PROTOCOL}//${DESKTOP_ENVIRONMENT_DEEP_LINK_HOST}?${params.toString()}`
}

function parseDesktopEnvironmentDeepLink(rawUrl) {
  const params = parseDesktopHandoffQuery(rawUrl, DESKTOP_ENVIRONMENT_DEEP_LINK_HOST)
  if (!params) return null
  const externalRestApiBaseUrl = params.get('externalRestApiBaseUrl') || ''
  // `appName` is the legacy alias for `tenantName`; older producers may still emit it.
  const appName = params.get('tenantName') || params.get('appName') || ''
  if (!externalRestApiBaseUrl) return null
  return { externalRestApiBaseUrl, appName }
}

// `encodeURIComponent`, not `URLSearchParams`: they differ on space and on `!'()*`, and the
// emitted link must stay byte-identical. A lone surrogate throws URIError, as it always has.
function buildDesktopSetupDeepLink(target) {
  return (
    `${SANDBOX_UI_DEEP_LINK_PROTOCOL}//${DESKTOP_SETUP_DEEP_LINK_HOST}` +
    `?email=${encodeURIComponent(target.email)}` +
    `&authorizationToken=${encodeURIComponent(target.authorizationToken)}`
  )
}

function parseDesktopSetupDeepLink(rawUrl) {
  const params = parseDesktopHandoffQuery(rawUrl, DESKTOP_SETUP_DEEP_LINK_HOST)
  if (!params) return null
  const email = params.get('email') || ''
  const authorizationToken = params.get('authorizationToken') || ''
  if (!email || !authorizationToken) return null
  return { email, authorizationToken }
}

module.exports = {
  CLERUM_OAUTH_PROTOCOL,
  DESKTOP_ENVIRONMENT_DEEP_LINK_HOST,
  DESKTOP_SETUP_DEEP_LINK_HOST,
  GFS_RESOURCE_DEEP_LINK_HOST,
  GFS_RESOURCE_WEB_LINK_PATH,
  SANDBOX_UI_DEEP_LINK_HOST,
  SANDBOX_UI_DEEP_LINK_PROTOCOL,
  SANDBOX_UI_WEB_LINK_PATH,
  buildSandboxUiDeepLink,
  buildSandboxUiWebLink,
  buildGfsResourceDeepLink,
  buildGfsResourceLinks,
  buildGfsResourceWebLink,
  buildDesktopEnvironmentDeepLink,
  buildDesktopSetupDeepLink,
  normalizeSandboxUiRoute,
  normalizeGfsResourceUri,
  normalizeProfileUiOrigin,
  isLoopbackProfileUiOrigin,
  isLocalOnlyProfileUiOrigin,
  parseGfsResourceDeepLink,
  parseGfsResourceLink,
  parseDesktopEnvironmentDeepLink,
  parseDesktopSetupDeepLink,
  parseSandboxUiDeepLink,
  sandboxUiDeepLinkTargetsEqual,
}

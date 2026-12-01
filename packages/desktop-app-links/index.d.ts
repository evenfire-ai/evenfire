export declare const CLERUM_OAUTH_PROTOCOL: 'clerum:'
export declare const SANDBOX_UI_DEEP_LINK_HOST: 'app'
export declare const SANDBOX_UI_DEEP_LINK_PROTOCOL: 'evenfire:'
export declare const SANDBOX_UI_WEB_LINK_PATH: '/open/apps'
export declare const GFS_RESOURCE_DEEP_LINK_HOST: 'files'
export declare const GFS_RESOURCE_WEB_LINK_PATH: '/open/files'
export declare const DESKTOP_ENVIRONMENT_DEEP_LINK_HOST: 'desktop-environment'
export declare const DESKTOP_SETUP_DEEP_LINK_HOST: 'desktop-setup'

export type SandboxUiDeepLinkTarget = {
  appRef: string
  path?: string
  teamId?: string
}

export type SandboxUiDeepLinkEnvelope = SandboxUiDeepLinkTarget & {
  id: number
}

export type GfsResourceDeepLinkTarget = {
  uri: string
}

export type GfsResourceDeepLinkEnvelope = GfsResourceDeepLinkTarget & {
  id: number
  /** Main-issued renderer navigation generation captured when this link activates. */
  userNavigationGenerationAtActivation: number
}

export type SandboxUiDeepLinkParts = {
  recipeNs: string
  recipeName: string
  /** Optional client-side SPA pathname. Query strings and fragments are not shared. */
  path?: string
  teamId?: string
}

export function normalizeSandboxUiRoute(rawPath?: string): string | undefined | null
export function buildSandboxUiDeepLink(parts: SandboxUiDeepLinkParts): string
/** Accepts exactly the bases that `normalizeProfileUiOrigin` accepts, like `buildGfsResourceWebLink`. */
export function buildSandboxUiWebLink(
  profileUiBaseUrl: string,
  parts: SandboxUiDeepLinkParts
): string
export function parseSandboxUiDeepLink(rawUrl: string): SandboxUiDeepLinkTarget | null
export function sandboxUiDeepLinkTargetsEqual(
  left: SandboxUiDeepLinkTarget,
  right: SandboxUiDeepLinkTarget
): boolean
export function normalizeGfsResourceUri(uri: string): string | null
export function buildGfsResourceDeepLink(uri: string): string
export function buildGfsResourceWebLink(profileUiBaseUrl: string, uri: string): string

export type GfsResourceLinks = {
  webLink: string
  deepLink: string
}

/**
 * Returns the canonical origin (lower-case host, default port dropped, no trailing slash) of a
 * root-mounted HTTP(S) Profile UI, or `null` for anything else: non-strings, blank strings, or a
 * parsed URL with userinfo, a path other than `/`, a query or a fragment. Empty markers
 * (`https://@p`, `https://p/?`, `https://p/#`) and dot segments that resolve to the root
 * (`https://p/..`) parse to none of those, so they are accepted. It does not judge loopback hosts
 * or plain `http:`; that trust policy belongs to the consumer, which must apply it to the returned
 * origin and use only that value, never `raw`: hex or short IPv4, IPv4-mapped IPv6 and IDN hosts
 * are rewritten (`https://0x7f.1` becomes `https://127.0.0.1`, IDN becomes punycode). A
 * trailing-dot host stays a distinct origin.
 */
export function normalizeProfileUiOrigin(raw: unknown): string | null
/**
 * `true` only when `raw` normalizes to a Profile UI origin whose host is `localhost`, `127.0.0.1`
 * or `[::1]` (after normalization, so `http://127.1` counts). Other local addresses such as
 * `127.0.0.2` or `*.localhost` do not. It classifies only: whether a loopback origin may be
 * published is the consumer's decision. `false` also when `raw` does not normalize, so call
 * `normalizeProfileUiOrigin` first and reject `null` before reading `false` as "not loopback".
 */
export function isLoopbackProfileUiOrigin(raw: unknown): boolean
/**
 * `true` when `raw` normalizes to a Profile UI origin that only reaches the machine opening the
 * link: `localhost`, `*.localhost` (with or without a trailing dot), the stock `/etc/hosts` loopback
 * aliases (`localhost.localdomain`, `localhost6`, `localhost6.localdomain6`, `ip6-localhost`,
 * `ip6-loopback`), `127.0.0.0/8`, `0.0.0.0/8`, `[::1]`, `[::]`, and IPv4-mapped IPv6 in those
 * ranges. IPv4-compatible IPv6 such as `[::127.0.0.1]` (written `[::7f00:1]`) is left out on
 * purpose: RFC 4291 deprecates it and IP stacks do not route it to loopback. A superset of
 * `isLoopbackProfileUiOrigin` meant for producers that refuse to emit such a base; `false` for anything that does not normalize,
 * so call `normalizeProfileUiOrigin` first and reject `null` before reading `false` as "not local".
 */
export function isLocalOnlyProfileUiOrigin(raw: unknown): boolean
/** Throws the same errors as `buildGfsResourceWebLink` when the base or the URI is invalid. */
export function buildGfsResourceLinks(profileUiBaseUrl: string, uri: string): GfsResourceLinks
export function parseGfsResourceDeepLink(rawUrl: string): GfsResourceDeepLinkTarget | null
/** Accepts canonical GFS URIs, evenfire://files links, and Profile /open/files URLs. */
export function parseGfsResourceLink(rawLink: string): GfsResourceDeepLinkTarget | null

export type DesktopEnvironmentDeepLinkParts = {
  externalRestApiBaseUrl: string
  tenantName: string
}

export type DesktopEnvironmentDeepLinkTarget = {
  externalRestApiBaseUrl: string
  /** Read from `tenantName`, falling back to the legacy `appName` alias. */
  appName: string
}

export type DesktopSetupDeepLinkTarget = {
  email: string
  authorizationToken: string
}

export function buildDesktopEnvironmentDeepLink(parts: DesktopEnvironmentDeepLinkParts): string
export function parseDesktopEnvironmentDeepLink(
  rawUrl: string
): DesktopEnvironmentDeepLinkTarget | null
/** Throws `URIError` when a field contains a lone surrogate. */
export function buildDesktopSetupDeepLink(target: DesktopSetupDeepLinkTarget): string
export function parseDesktopSetupDeepLink(rawUrl: string): DesktopSetupDeepLinkTarget | null

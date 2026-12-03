import { createHash } from 'node:crypto'
import { AuthClient } from './authClient.js'
import { config, isDesktopRuntimeConfigured, isLoopbackDesktopRestEndpoint } from './config.js'
import { sameDesktopRestEndpoint } from './desktopEnvironmentUrl.js'
import {
  deleteProfileOrigin,
  getProfileOrigin,
  profileOriginRestKey,
  retainProfileOrigins,
  setProfileOrigin,
  trustedProfileUiOrigin,
} from './profileOriginStore.js'

export type ProfileOriginEnvironmentClient = Pick<AuthClient, 'getDesktopEnvironmentAt'>

export const PROFILE_ORIGIN_FETCH_TIMEOUT_MS = 10_000

const inFlight = new Set<string>()
const warnedHttpRest = new Set<string>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

/**
 * What a log may say about a REST. The URL itself can name a self-hosted private host, so logs carry
 * only whether it is loopback and a short hash that tells entries apart without revealing the host.
 */
function restLogFields(restKey: string): { restKind: 'loopback' | 'remote'; restId: string } {
  return {
    restKind: isLoopbackDesktopRestEndpoint(restKey) ? 'loopback' : 'remote',
    restId: createHash('sha256').update(restKey).digest('hex').slice(0, 12),
  }
}

function failureReason(error: unknown): string {
  if (isRecord(error) && typeof error.status === 'number') return `status ${error.status}`
  if (error instanceof Error) return error.name
  return 'unknown'
}

async function fetchAndStore(
  restKey: string,
  client: ProfileOriginEnvironmentClient,
  timeoutMs: number
): Promise<void> {
  let body: unknown
  try {
    body = await client.getDesktopEnvironmentAt(restKey, { timeoutMs })
  } catch (error) {
    console.debug('[profile-origin] discovery request failed', {
      ...restLogFields(restKey),
      reason: failureReason(error),
    })
    return
  }
  if (
    !isRecord(body) ||
    typeof body.externalRestApiBaseUrl !== 'string' ||
    !sameDesktopRestEndpoint(body.externalRestApiBaseUrl, restKey)
  ) {
    console.debug(
      '[profile-origin] discovery answer is not from the requested REST',
      restLogFields(restKey)
    )
    return
  }
  // A server that predates the field leaves it out. During a rollout an old pod can answer between
  // new ones, so a missing key must not erase what a new pod published. This check has to run
  // before the trust policy: a missing key reads as `undefined`, which the policy refuses, and a
  // refusal deletes.
  if (!Object.hasOwn(body, 'profileUiBaseUrl')) return
  if (body.profileUiBaseUrl === null) {
    deleteProfileOrigin(restKey)
    return
  }
  const origin = trustedProfileUiOrigin(restKey, body.profileUiBaseUrl)
  if (!origin) {
    // The server no longer publishes an origin this desktop can use. Keeping the previous one
    // would leave it in shared links with no expiry, so a refusal counts as `null`.
    console.warn(
      '[profile-origin] published origin refused by the trust policy; entry dropped',
      restLogFields(restKey)
    )
    deleteProfileOrigin(restKey)
    return
  }
  setProfileOrigin(restKey, origin)
}

/**
 * Asks `restUrl` which Profile UI origin it publishes and stores the answer under that REST. Callers
 * do not await it: login and restore must never wait for it. It never throws; the promise exists
 * for tests.
 */
export function refreshProfileOrigin(
  restUrl: string,
  options: { client?: ProfileOriginEnvironmentClient; timeoutMs?: number } = {}
): Promise<void> {
  try {
    // Without a configured environment the active REST is a default, not one the user chose.
    if (!isDesktopRuntimeConfigured()) return Promise.resolve()
    const restKey = profileOriginRestKey(restUrl)
    if (!restKey) return Promise.resolve()
    const protocol = new URL(restKey).protocol
    if (
      protocol !== 'https:' &&
      !(protocol === 'http:' && isLoopbackDesktopRestEndpoint(restKey))
    ) {
      if (protocol === 'http:' && !warnedHttpRest.has(restKey)) {
        warnedHttpRest.add(restKey)
        console.warn(
          '[profile-origin] not asking a plain-http REST for its Profile UI origin',
          restLogFields(restKey)
        )
      }
      return Promise.resolve()
    }
    if (inFlight.has(restKey)) return Promise.resolve()
    const client = options.client ?? new AuthClient()
    const timeoutMs = options.timeoutMs ?? PROFILE_ORIGIN_FETCH_TIMEOUT_MS
    inFlight.add(restKey)
    return fetchAndStore(restKey, client, timeoutMs)
      .catch(error => {
        console.debug('[profile-origin] discovery failed', {
          ...restLogFields(restKey),
          reason: failureReason(error),
        })
      })
      .finally(() => inFlight.delete(restKey))
  } catch (error) {
    console.debug('[profile-origin] discovery skipped', { reason: failureReason(error) })
    return Promise.resolve()
  }
}

/**
 * The origin the active REST published, read at call time so a switch is seen at once. `null` when
 * the app is not configured, when the active REST does not canonicalize, or when there is no entry.
 */
export function getDiscoveredProfileUiOrigin(): string | null {
  if (!isDesktopRuntimeConfigured()) return null
  const restKey = profileOriginRestKey(config.externalRestApiBaseUrl)
  return restKey ? getProfileOrigin(restKey) : null
}

/** Drops entries for RESTs no environment uses any more. Never throws. */
export function retainProfileOriginsForRestUrls(restUrls: Iterable<string>): void {
  try {
    const restKeys: string[] = []
    for (const restUrl of restUrls) {
      const restKey = profileOriginRestKey(restUrl)
      if (restKey) restKeys.push(restKey)
    }
    retainProfileOrigins(restKeys)
  } catch (error) {
    console.debug('[profile-origin] retain skipped', { reason: failureReason(error) })
  }
}

export function __resetProfileOriginDiscoveryForTests(): void {
  inFlight.clear()
  warnedHttpRest.clear()
}

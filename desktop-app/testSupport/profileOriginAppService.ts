import { vi } from 'vitest'
import {
  desktopEnvironmentBody,
  jsonResponse,
  restOfDesktopEnvironmentRequest,
} from './profileOriginTestEnv.js'

/**
 * Origin the pre-existing runtime discovery receives. That request asks the same endpoint but
 * follows redirects, so it is told apart by `redirect`. If its answer were ever adopted as the
 * Profile UI origin, this value would show up in a URL.
 */
export const LEGACY_DISCOVERY_ORIGIN = 'https://portal.legacy-discovery.example.test'

export type DiscoveryAnswer = string | null | 'absent' | 'hang' | (() => Promise<Response>)

export type ProfileOriginFetchStub = {
  /** Requests the Profile UI origin refresh sent (the ones that refuse redirects). */
  discoveryCalls: () => string[]
  answers: Record<string, DiscoveryAnswer>
}

/**
 * Replaces `fetch` and routes by request: Profile UI origin refreshes get the table's answer for
 * their REST; every other request to the endpoint gets a body naming the same REST and an origin
 * that must never be used; anything else is a 404.
 */
export function stubProfileOriginFetch(
  answers: Record<string, DiscoveryAnswer>
): ProfileOriginFetchStub {
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const rest = restOfDesktopEnvironmentRequest(url)
      if (rest !== null && init?.redirect === 'error') {
        calls.push(rest)
        const answer = stub.answers[rest]
        if (answer === undefined) return jsonResponse({ error: 'not_found' }, 404)
        if (answer === 'hang') return new Promise<Response>(() => undefined)
        if (typeof answer === 'function') return answer()
        return jsonResponse(desktopEnvironmentBody(rest, answer))
      }
      if (rest !== null) {
        return jsonResponse(desktopEnvironmentBody(rest, LEGACY_DISCOVERY_ORIGIN))
      }
      return jsonResponse({ error: 'not_found' }, 404)
    })
  )
  const stub: ProfileOriginFetchStub = { discoveryCalls: () => [...calls], answers }
  return stub
}

export function cleanupProfileOriginFetch(): void {
  vi.unstubAllGlobals()
}

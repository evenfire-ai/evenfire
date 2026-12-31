import { createLogger } from '../observability/logger'
import { signInternalControlJwt } from '../utils/internalControlSigner'

const DEFAULT_CONTROL_API_BASE_URL = 'http://control-api.control-plane.svc.cluster.local:8090'
const CHECK_PATH = '/api/v1/internal/admin-proof/check'
const REQUEST_TIMEOUT_MS = 3_000

const log = createLogger('wrc', 'adminProofCheck')

/** `unknown` when control-api did not say it. Then nothing may be read or deleted. */
export type AdminProofAnswer = 'current' | 'refused' | 'unknown'

/** Asks for the administrator for whom control-api has signed `delegationToken`. */
export type AdminProofCheck = (delegationToken: string) => Promise<AdminProofAnswer>

export function createAdminProofCheck(
  options: { baseUrl?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {}
): AdminProofCheck {
  const baseUrl = (
    options.baseUrl ??
    process.env.CONTROL_API_BASE_URL ??
    DEFAULT_CONTROL_API_BASE_URL
  ).replace(/\/+$/, '')
  const fetchImpl = options.fetchImpl ?? fetch

  return async delegationToken => {
    try {
      const response = await fetchImpl(`${baseUrl}${CHECK_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${signInternalControlJwt()}`,
        },
        body: JSON.stringify({ delegationToken }),
        // Also for the body of the answer.
        signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
      })
      if (response.status !== 200) throw new Error(`control-api answered ${response.status}`)
      const { current } = (await response.json()) as { current?: unknown }
      if (typeof current !== 'boolean') throw new Error('control-api answered something else')
      return current ? 'current' : 'refused'
    } catch (error) {
      log.error('Could not ask control-api whether an administrator still is one', { error })
      return 'unknown'
    }
  }
}

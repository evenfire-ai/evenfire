'use client'

import { useCallback, useEffect, useState } from 'react'
import { PUBLIC_TOKEN_TIMEOUT_MS } from '@constants/requestTimeouts'
import { controlApiUrl } from '../api'
import {
  CAPABILITIES_BEFORE_THE_ROUTE,
  IDENTITY_CAPABILITIES_PATH,
  type IdentityCapabilities,
  isMissingCapabilitiesRoute,
  parseIdentityCapabilities,
} from '../identityCapabilities'

export type IdentityCapabilitiesState = {
  /** Null until control-api has answered, and when `failed`. */
  capabilities: IdentityCapabilities | null
  /** No answer, or none that can be read. The mode `unavailable` is an answer. */
  failed: boolean
  /** While control-api is asked, also again. */
  loading: boolean
  /** Asks again, for "Try again" and after `saysIdentityCapabilitiesChanged`. */
  reload: () => void
}

// Not through apiGet, which ends every read when the session changes. This answer is the same
// for everybody, and the sign-in page asks while it is still checked whether there is a session.
async function readIdentityCapabilities(signal: AbortSignal): Promise<IdentityCapabilities> {
  const res = await fetch(controlApiUrl(IDENTITY_CAPABILITIES_PATH), {
    cache: 'no-store',
    credentials: 'include',
    signal: AbortSignal.any([signal, AbortSignal.timeout(PUBLIC_TOKEN_TIMEOUT_MS)]),
  })
  if (res.ok) return parseIdentityCapabilities(await res.json())
  // The answer of something else than control-api may be no JSON. That is a failure too.
  if (isMissingCapabilitiesRoute(res.status, await res.json())) {
    return CAPABILITIES_BEFORE_THE_ROUTE
  }
  throw new Error(`the identity capabilities answered ${res.status}`)
}

/** How administrators sign in and are managed now. Read when the page loads. */
export function useIdentityCapabilities(): IdentityCapabilitiesState {
  const [state, setState] = useState<Omit<IdentityCapabilitiesState, 'reload'>>({
    capabilities: null,
    failed: false,
    loading: true,
  })
  const [read, setRead] = useState(0)
  const reload = useCallback(() => setRead(previous => previous + 1), [])

  useEffect(() => {
    const controller = new AbortController()
    setState(previous => ({ ...previous, loading: true }))
    readIdentityCapabilities(controller.signal).then(
      capabilities => {
        if (!controller.signal.aborted) setState({ capabilities, failed: false, loading: false })
      },
      () => {
        // Whatever went wrong, the page only needs to know that nobody can tell the mode. The
        // old answer goes too: after a refusal it is known to be wrong.
        if (!controller.signal.aborted) {
          setState({ capabilities: null, failed: true, loading: false })
        }
      }
    )
    return () => controller.abort()
  }, [read])

  return { ...state, reload }
}

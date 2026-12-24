import { useCallback, useEffect, useState } from 'react'
import { apiGet, isSilentApiError } from '@lib/api'
import type { SlackEmailPermissionRead, SlackEmailPermissionState } from './types'

/** The body's state; `unknown` when the body is not the endpoint's shape. */
function permissionState(response: unknown): SlackEmailPermissionState {
  const state =
    response && typeof response === 'object' ? (response as { state?: unknown }).state : undefined
  return state === 'granted' || state === 'missing' ? state : 'unknown'
}

/**
 * Whether the Slack app of `channelName` holds `users:read.email`. Pass null
 * while the page does not need it: no request is made. The server asks Slack on
 * every call, so it is read once per channel and again only through `retry`.
 */
export function useSlackEmailPermission(channelName: string | null): SlackEmailPermissionRead {
  const [answer, setAnswer] = useState<{
    channelName: string
    attempt: number
    state: SlackEmailPermissionState
  } | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!channelName) return
    let cancelled = false
    async function read(name: string) {
      try {
        const response = await apiGet(
          `/api/v1/admin/communication-channels/${encodeURIComponent(name)}/slack-email-permission`
        )
        if (!cancelled) setAnswer({ channelName: name, attempt, state: permissionState(response) })
      } catch (error) {
        // A silent error is an expired session: the app is already redirecting.
        // Any other failure is shown as "could not be checked".
        if (cancelled || isSilentApiError(error)) return
        setAnswer({ channelName: name, attempt, state: 'unknown' })
      }
    }
    void read(channelName)
    return () => {
      cancelled = true
    }
  }, [channelName, attempt])

  const retry = useCallback(() => setAttempt(current => current + 1), [])
  const current = answer && answer.channelName === channelName ? answer : null
  return {
    view: current ? current.state : 'none',
    checking: current !== null && current.attempt !== attempt,
    retry,
  }
}

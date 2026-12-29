/** The answer of `GET /admin/communication-channels/:name/slack-email-permission`. */
export type SlackEmailPermissionState = 'granted' | 'missing' | 'unknown'

/**
 * What a page knows about the permission. `none`: no request was made, or the
 * first one is still in flight. `unknown` is also a failed request and a body
 * without a valid state, so neither reads as granted.
 */
export type SlackEmailPermissionView = 'none' | SlackEmailPermissionState

export type SlackEmailPermissionRead = {
  view: SlackEmailPermissionView
  /** A new check is in flight; `view` still holds the previous answer. */
  checking: boolean
  /** Asks again. */
  retry: () => void
}

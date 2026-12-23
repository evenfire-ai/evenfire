import React from 'react'

/** The scope a Slack app needs before control-api can link a sender by email. */
export const SLACK_EMAIL_SCOPE = 'users:read.email'

/**
 * The connect guide's section on turning on email linking. The anchor exists
 * on `main` only from the next promotion onward; until then the link opens the
 * document.
 */
export const SLACK_EMAIL_LINKING_RUNBOOK_URL =
  'https://github.com/evenfire-ai/evenfire/blob/main/docs/how-to/connect-slack.md#turn-on-email-linking'

/** The answer of `GET /admin/communication-channels/:name/slack-email-permission`. */
export type SlackEmailPermissionState = 'granted' | 'missing' | 'unknown'

/**
 * What the edit page knows about the permission:
 *   - `none`: no request was made (the stored channel is not Slack) or it is
 *     still in flight; nothing renders;
 *   - `answered`: control-api's state;
 *   - `failed`: the request failed or its body carried no valid state. That is
 *     shown as "cannot verify", with the reason, and never as granted.
 */
export type SlackEmailPermissionView =
  | { kind: 'none' }
  | { kind: 'answered'; state: SlackEmailPermissionState }
  | { kind: 'failed'; reason: string }

/** The body's state, or null when the body is not the endpoint's shape. */
export function readSlackEmailPermissionState(response: unknown): SlackEmailPermissionState | null {
  if (!response || typeof response !== 'object') return null
  const state = (response as { state?: unknown }).state
  return state === 'granted' || state === 'missing' || state === 'unknown' ? state : null
}

/**
 * The Slack email permission notice on the channel edit page. It makes no
 * request: the page reads the permission once per load and passes the result.
 * It disables nothing on the page: control-api refuses a save that opens the
 * channel to everyone without the permission, and the page shows that answer.
 * The fix is outside the page (add the scope, reinstall the app) and ends with
 * saving the bot token.
 */
export function SlackEmailPermissionNotice({ view }: { view: SlackEmailPermissionView }) {
  if (view.kind === 'none') return null
  if (view.kind === 'answered' && view.state === 'granted') return null
  if (view.kind === 'answered' && view.state === 'missing') {
    return (
      <div className="cu-banner cu-banner--error" role="alert">
        <p>
          This Slack app does not have the <code>{SLACK_EMAIL_SCOPE}</code> permission, which email
          linking requires. Without it the channel links nobody new by email; people already linked
          keep working, and new people link with a code. Without it this channel cannot be opened to
          &quot;Everyone in Evenfire&quot;; a channel that is already open stays open. To turn on
          email linking, add the scope, reinstall the app, and save the bot token again. In a
          workspace your company does not administer, leave the scope out: this message then stays.
        </p>
        <p>
          <a
            className="cu-link"
            href={SLACK_EMAIL_LINKING_RUNBOOK_URL}
            target="_blank"
            rel="noreferrer"
          >
            Turn on email linking
          </a>
        </p>
      </div>
    )
  }
  return (
    <div className="cu-banner cu-banner--warning" role="status">
      <p>
        Evenfire cannot verify the permission <code>{SLACK_EMAIL_SCOPE}</code> for this Slack app
        right now. Check that the bot token is saved and Slack is reachable, then reload the page.
      </p>
      {view.kind === 'failed' ? <p>{view.reason}</p> : null}
    </div>
  )
}

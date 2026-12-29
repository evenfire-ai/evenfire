import React from 'react'
import { SLACK_EMAIL_LINKING_RUNBOOK_URL, SLACK_EMAIL_SCOPE } from '@constants/slackEmailPermission'
import { Button } from '../ui'
import type { SlackEmailPermissionRead } from './types'

/**
 * Says that a channel's Slack app lacks `users:read.email`, or that this could
 * not be checked. The page reads the permission with `useSlackEmailPermission`
 * and passes the result. The notice disables nothing: the channel works without
 * the permission, and control-api refuses a save that opens the channel to
 * everyone. The fix is outside the page (add the permission, reinstall the app)
 * and ends with saving the bot token. While a check runs, Retry has
 * `aria-disabled`, not `disabled`, so the admin who pressed it keeps the focus.
 */
export function SlackEmailPermissionNotice({ view, checking, retry }: SlackEmailPermissionRead) {
  if (view === 'none' || view === 'granted') return null
  if (view === 'missing') {
    return (
      <div className="cu-warning-card" role="status">
        <strong>Email linking is off</strong>
        <span>
          This Slack app does not have the <code>{SLACK_EMAIL_SCOPE}</code> permission. People
          already linked keep working and new people link with a code, but the channel cannot be
          opened to &quot;Everyone in Evenfire&quot;. A channel that is already open stays open.
        </span>
        <span>
          To turn it on, add the permission, reinstall the app and save the bot token again. In a
          workspace your company does not administer, leave it off.{' '}
          <a
            className="cu-link"
            href={SLACK_EMAIL_LINKING_RUNBOOK_URL}
            target="_blank"
            rel="noreferrer"
          >
            Turn on email linking
          </a>
        </span>
      </div>
    )
  }
  return (
    <div className="cu-warning-card" role="status">
      <strong>Email linking could not be checked</strong>
      <span>
        Check that the bot token is saved and that Slack is reachable.{' '}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-disabled={checking || undefined}
          onClick={checking ? undefined : retry}
        >
          {checking ? 'Checking...' : 'Retry'}
        </Button>
      </span>
    </div>
  )
}

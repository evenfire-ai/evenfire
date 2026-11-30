import React from 'react'
import { SLACK_REPLY_TO_ALL_WARNING, SLACK_SHARED_WORKSPACE_RUNBOOK_URL } from '@constants/slack'

/**
 * The fixed warning for a Slack channel that replies to all messages. It makes
 * no request: whoever renders it decides when it applies. `channelNames` lists
 * the channels it is about, when it speaks for more than the one being edited.
 * The names are one line of text so a channel name elsewhere on the page stays
 * a single exact match.
 */
export function SlackReplyToAllWarning({ channelNames }: { channelNames?: string[] }) {
  return (
    <div className="cu-banner cu-banner--warning" role="status">
      <p>{SLACK_REPLY_TO_ALL_WARNING}</p>
      {channelNames && channelNames.length > 0 ? (
        <p>Slack channels that reply to all messages: {channelNames.join(', ')}</p>
      ) : null}
      <p>
        <a
          className="cu-link"
          href={SLACK_SHARED_WORKSPACE_RUNBOOK_URL}
          target="_blank"
          rel="noreferrer"
        >
          Several Slack apps in one workspace
        </a>
      </p>
    </div>
  )
}

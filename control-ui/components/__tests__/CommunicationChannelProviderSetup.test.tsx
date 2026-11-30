import React, { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { CommunicationChannelProvider } from '../../lib/communicationChannelProviders'
import { CommunicationChannelProviderSetup } from '../CommunicationChannelProviderSetup'
import type { ProviderDraft } from '../CommunicationChannelProviderSetup/types'
import { ToastProvider } from '../Toast'

afterEach(() => {
  cleanup()
})

/** The warning, the runbook URL and the panel copy are written out, not
 *  imported: the copy is the change, so a reworded component has to fail here. */
const REPLY_TO_ALL_WARNING =
  'This app replies to every message in its conversations. Slack apps that share a workspace must all reply only when mentioned; otherwise one message is answered by several apps.'
const RUNBOOK_URL =
  'https://github.com/evenfire-ai/evenfire/blob/main/docs/how-to/connect-slack.md#several-slack-apps-in-one-workspace'
/** The hint this warning replaced: control-api no longer refuses a save. */
const OLD_REFUSAL_HINT =
  "Slack apps that share a workspace must all reply only when mentioned. With this off, saving is refused while another Slack channel's app is in the same workspace."
const SLACK_PANEL_DESCRIPTION =
  'Install your Slack app in the workspace, then paste the Signing Secret and Bot User OAuth token.'
/** The panel description no longer says when the workspace is learned. */
const OLD_WORKSPACE_SENTENCE =
  'The workspace is detected when a user verifies a Slack conversation.'
const THREAD_MENTION_HINT =
  'Replies inside a thread still require a mention: even in a thread the app started, a follow-up that does not mention the app is ignored.'

const BASE_DRAFT: ProviderDraft = {
  slackBotHandle: 'Support Bot',
  slackReplyOnlyWhenMentioned: true,
  slackReplyInThreads: false,
  teamsAppName: '',
  teamsAppId: '',
  teamsTenantId: '',
  teamsReplyOnlyWhenMentioned: true,
  telegramBotHandle: '@support_bot',
  telegramReplyOnlyWhenMentioned: true,
}

function Harness({
  provider,
  initialDraft,
  slackReplyWarning,
}: {
  provider: CommunicationChannelProvider
  initialDraft: ProviderDraft
  slackReplyWarning: boolean
}) {
  const [draft, setDraft] = useState(initialDraft)
  return (
    <CommunicationChannelProviderSetup
      channelName="support-bot"
      activeProvider={provider}
      draft={draft}
      onChange={setDraft}
      onProviderChange={() => undefined}
      saving={false}
      credentials={null}
      slackReplyWarning={slackReplyWarning}
    />
  )
}

function renderSetup(
  provider: CommunicationChannelProvider,
  initialDraft: ProviderDraft,
  slackReplyWarning: boolean
) {
  render(
    <ToastProvider>
      <Harness
        provider={provider}
        initialDraft={initialDraft}
        slackReplyWarning={slackReplyWarning}
      />
    </ToastProvider>
  )
}

function chooseReplyBehavior(dropdownName: string, option: 'Only when mentioned' | 'All messages') {
  fireEvent.click(screen.getByRole('button', { name: dropdownName }))
  fireEvent.click(screen.getByRole('option', { name: option }))
}

describe('CommunicationChannelProviderSetup Slack reply rule', () => {
  it('Slack reply warning follows its prop', () => {
    renderSetup('slack', { ...BASE_DRAFT, slackReplyOnlyWhenMentioned: false }, true)

    expect(screen.getByRole('button', { name: 'Slack reply behavior' })).toHaveTextContent(
      'All messages'
    )
    expect(screen.getByText(REPLY_TO_ALL_WARNING)).toBeVisible()
    const link = screen.getByRole('link', { name: 'Several Slack apps in one workspace' })
    expect(link).toBeVisible()
    expect(link).toHaveAttribute('href', RUNBOOK_URL)
    expect(link).toHaveAttribute('target', '_blank')
    expect(screen.queryByText(OLD_REFUSAL_HINT)).not.toBeInTheDocument()
    cleanup()

    // The prop decides, not the selected option: the page owns the condition.
    renderSetup('slack', BASE_DRAFT, false)
    chooseReplyBehavior('Slack reply behavior', 'All messages')
    expect(screen.getByRole('button', { name: 'Slack reply behavior' })).toHaveTextContent(
      'All messages'
    )
    expect(screen.queryByText(REPLY_TO_ALL_WARNING)).not.toBeInTheDocument()
    expect(
      screen.queryByRole('link', { name: 'Several Slack apps in one workspace' })
    ).not.toBeInTheDocument()
    expect(screen.queryByText(OLD_REFUSAL_HINT)).not.toBeInTheDocument()
    cleanup()

    // A Telegram panel never shows the Slack warning.
    renderSetup('telegram', { ...BASE_DRAFT, telegramReplyOnlyWhenMentioned: false }, true)
    expect(screen.getByRole('button', { name: 'Telegram reply behavior' })).toHaveTextContent(
      'All messages'
    )
    expect(screen.queryByText(REPLY_TO_ALL_WARNING)).not.toBeInTheDocument()
    expect(screen.queryByText(OLD_REFUSAL_HINT)).not.toBeInTheDocument()
  })

  it('shows the thread mention hint only while Slack replies only when mentioned', () => {
    renderSetup('slack', BASE_DRAFT, false)

    expect(screen.getByRole('button', { name: 'Slack reply behavior' })).toHaveTextContent(
      'Only when mentioned'
    )
    expect(screen.getByText(THREAD_MENTION_HINT)).toBeInTheDocument()

    chooseReplyBehavior('Slack reply behavior', 'All messages')
    expect(screen.getByRole('button', { name: 'Slack reply behavior' })).toHaveTextContent(
      'All messages'
    )
    expect(screen.queryByText(THREAD_MENTION_HINT)).not.toBeInTheDocument()

    chooseReplyBehavior('Slack reply behavior', 'Only when mentioned')
    expect(screen.getByRole('button', { name: 'Slack reply behavior' })).toHaveTextContent(
      'Only when mentioned'
    )
    expect(screen.getByText(THREAD_MENTION_HINT)).toBeInTheDocument()
  })

  it('no longer says the workspace is detected at verification', () => {
    renderSetup('slack', BASE_DRAFT, false)

    expect(screen.getByText(SLACK_PANEL_DESCRIPTION)).toBeInTheDocument()
    expect(screen.queryByText(OLD_WORKSPACE_SENTENCE, { exact: false })).not.toBeInTheDocument()
  })
})

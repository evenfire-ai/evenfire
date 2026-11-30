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

/** The hint and the panel copy are written out, not imported: the copy is the
 *  change, so a reworded component has to fail here. */
const SHARED_WORKSPACE_HINT =
  "Every Slack app in one workspace must reply only when mentioned. With this off, saving is refused while another Slack channel's app is in the same workspace."
const SLACK_PANEL_DESCRIPTION =
  'Install your Slack app in the workspace, then paste the Signing Secret and Bot User OAuth token.'
/** control-api now reads the workspace from the bot token when a channel is saved,
 *  so the panel must no longer claim it is learned at verification. */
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
}: {
  provider: CommunicationChannelProvider
  initialDraft: ProviderDraft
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
    />
  )
}

function renderSetup(provider: CommunicationChannelProvider, initialDraft: ProviderDraft) {
  render(
    <ToastProvider>
      <Harness provider={provider} initialDraft={initialDraft} />
    </ToastProvider>
  )
}

function chooseReplyBehavior(dropdownName: string, option: 'Only when mentioned' | 'All messages') {
  fireEvent.click(screen.getByRole('button', { name: dropdownName }))
  fireEvent.click(screen.getByRole('option', { name: option }))
}

describe('CommunicationChannelProviderSetup Slack reply rule', () => {
  it('shows the shared-workspace hint only while Slack replies to all messages', () => {
    renderSetup('slack', BASE_DRAFT)

    const behavior = screen.getByRole('button', { name: 'Slack reply behavior' })
    expect(behavior).toHaveTextContent('Only when mentioned')
    expect(screen.getByText(THREAD_MENTION_HINT)).toBeInTheDocument()
    expect(screen.queryByText(SHARED_WORKSPACE_HINT)).not.toBeInTheDocument()

    chooseReplyBehavior('Slack reply behavior', 'All messages')
    expect(screen.getByRole('button', { name: 'Slack reply behavior' })).toHaveTextContent(
      'All messages'
    )
    expect(screen.getByText(SHARED_WORKSPACE_HINT)).toBeInTheDocument()
    expect(screen.queryByText(THREAD_MENTION_HINT)).not.toBeInTheDocument()

    chooseReplyBehavior('Slack reply behavior', 'Only when mentioned')
    expect(screen.getByRole('button', { name: 'Slack reply behavior' })).toHaveTextContent(
      'Only when mentioned'
    )
    expect(screen.getByText(THREAD_MENTION_HINT)).toBeInTheDocument()
    expect(screen.queryByText(SHARED_WORKSPACE_HINT)).not.toBeInTheDocument()
  })

  it('shows the hint when a channel is loaded with replies to all messages', () => {
    renderSetup('slack', { ...BASE_DRAFT, slackReplyOnlyWhenMentioned: false })

    expect(screen.getByRole('button', { name: 'Slack reply behavior' })).toHaveTextContent(
      'All messages'
    )
    expect(screen.getByText(SHARED_WORKSPACE_HINT)).toBeInTheDocument()
  })

  it('no longer says the workspace is detected at verification', () => {
    renderSetup('slack', BASE_DRAFT)

    expect(screen.getByText(SLACK_PANEL_DESCRIPTION)).toBeInTheDocument()
    expect(screen.queryByText(OLD_WORKSPACE_SENTENCE, { exact: false })).not.toBeInTheDocument()
  })

  it('keeps the hint off a Telegram channel that replies to all messages', () => {
    renderSetup('telegram', { ...BASE_DRAFT, telegramReplyOnlyWhenMentioned: false })

    expect(screen.getByRole('button', { name: 'Telegram reply behavior' })).toHaveTextContent(
      'All messages'
    )
    expect(screen.queryByText(SHARED_WORKSPACE_HINT)).not.toBeInTheDocument()
  })
})

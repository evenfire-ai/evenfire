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

/** The panel copy is written out, not imported: the copy is the change, so a
 *  reworded component has to fail here. */
const SLACK_PANEL_DESCRIPTION =
  'Install your Slack app in the workspace, then paste the Signing Secret and Bot User OAuth token. ' +
  'The workspace is detected when a user verifies a Slack conversation.'
/** The panel description says when the workspace is learned: at verification. */
const WORKSPACE_SENTENCE = 'The workspace is detected when a user verifies a Slack conversation.'
/**
 * The Slack mention rule, one sentence per clause of the rule: a thread the app
 * follows alone (answered without a mention), another bot named there (not
 * answered, thread shared), any other thread (mention needed), approval
 * commands (mention in every thread), and a one-to-one DM (no mention).
 */
const SLACK_MENTION_RULE_CLAUSES = [
  'In a thread this app follows alone, a follow-up that names no other bot is answered without a mention.',
  'A follow-up there that names another bot is not answered, and the thread becomes shared.',
  'In a thread the app does not follow, or shares with another bot, mention the app.',
  'Approval commands need a mention of the app in every thread.',
  'A one-to-one direct message needs no mention.',
]

const BASE_DRAFT: ProviderDraft = {
  slackBotHandle: 'Support Bot',
  slackReplyInThreads: false,
  slackReadableExternalBots: [],
  teamsAppName: '',
  teamsAppId: '',
  teamsTenantId: '',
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

function chooseOption(dropdownName: string, option: string) {
  fireEvent.click(screen.getByRole('button', { name: dropdownName }))
  fireEvent.click(screen.getByRole('option', { name: option }))
}

describe('CommunicationChannelProviderSetup Slack mention rule', () => {
  it('shows the mention rule for every Slack channel and offers no reply behavior', () => {
    renderSetup('slack', BASE_DRAFT)

    const rule = screen.getByTestId('slack-mention-rule')
    expect(rule).toHaveTextContent(SLACK_MENTION_RULE_CLAUSES.join(' '))
    for (const clause of SLACK_MENTION_RULE_CLAUSES) {
      expect(rule).toHaveTextContent(clause)
    }
    // Witness: the Slack panel rendered its other reply control.
    expect(screen.getByRole('button', { name: 'Slack reply location' })).toHaveTextContent(
      'In the conversation'
    )
    expect(screen.queryByRole('button', { name: 'Slack reply behavior' })).not.toBeInTheDocument()
    expect(screen.queryByText('Only when mentioned')).not.toBeInTheDocument()

    // The rule does not depend on the reply location.
    chooseOption('Slack reply location', 'In threads')
    expect(screen.getByRole('button', { name: 'Slack reply location' })).toHaveTextContent(
      'In threads'
    )
    expect(screen.getByTestId('slack-mention-rule')).toHaveTextContent(
      SLACK_MENTION_RULE_CLAUSES.join(' ')
    )
  })

  it('keeps the Telegram reply behavior and shows no Slack rule there', () => {
    renderSetup('telegram', { ...BASE_DRAFT, telegramReplyOnlyWhenMentioned: false })

    expect(screen.getByRole('button', { name: 'Telegram reply behavior' })).toHaveTextContent(
      'All messages'
    )
    chooseOption('Telegram reply behavior', 'Only when mentioned')
    expect(screen.getByRole('button', { name: 'Telegram reply behavior' })).toHaveTextContent(
      'Only when mentioned'
    )
    expect(screen.queryByTestId('slack-mention-rule')).not.toBeInTheDocument()
  })

  it('offers no reply behavior for Teams', () => {
    renderSetup('teams', BASE_DRAFT)

    // Witness: the Teams panel rendered.
    expect(document.getElementById('teams-app-name')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Reply behavior' })).not.toBeInTheDocument()
    expect(screen.queryByText('Only when mentioned')).not.toBeInTheDocument()
    expect(screen.queryByTestId('slack-mention-rule')).not.toBeInTheDocument()
  })

  it('says the workspace is detected at verification', () => {
    renderSetup('slack', BASE_DRAFT)

    expect(screen.getByText(SLACK_PANEL_DESCRIPTION)).toBeInTheDocument()
    expect(screen.getByText(WORKSPACE_SENTENCE, { exact: false })).toBeInTheDocument()
  })
})

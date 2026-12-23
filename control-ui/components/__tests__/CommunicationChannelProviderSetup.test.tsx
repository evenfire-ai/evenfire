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

/**
 * The Teams mention rule, one sentence per clause: channel and group chat
 * (mention), group chat (quote), a thread the bot follows alone, another bot
 * named there, typed approval commands against buttons, a one-to-one chat, and
 * the app permissions the unmentioned messages need.
 */
const TEAMS_MENTION_RULE_CLAUSES = [
  'In a channel or a group chat, mention the bot.',
  'In a group chat, quoting one of its messages also works.',
  'In a channel thread the bot follows alone, a reply that names no other bot is answered without a mention.',
  'A reply there that names another bot is answered only if it also mentions this bot, and the thread becomes shared: each reply then needs a mention.',
  "Typed approval commands need the bot's name in every channel and group chat; the approval buttons do not.",
  'A one-to-one chat needs no mention.',
  'Quotes and replies without a mention reach the bot only when the Teams app has the permissions ChatMessage.Read.Chat and ChannelMessage.Read.Group.',
  'Add them only after every Evenfire service is upgraded.',
]

const BASE_DRAFT: ProviderDraft = {
  slackBotHandle: 'Support Bot',
  slackReplyInThreads: false,
  slackReadableExternalBots: [],
  teamsAppName: '',
  teamsAppId: '',
  teamsTenantId: '',
  teamsReplyInThreads: true,
  telegramBotHandle: '@support_bot',
  telegramReplyOnlyWhenMentioned: true,
}

function Harness({
  provider,
  initialDraft,
  saving = false,
}: {
  provider: CommunicationChannelProvider
  initialDraft: ProviderDraft
  saving?: boolean
}) {
  const [draft, setDraft] = useState(initialDraft)
  return (
    <CommunicationChannelProviderSetup
      channelName="support-bot"
      activeProvider={provider}
      draft={draft}
      onChange={setDraft}
      onProviderChange={() => undefined}
      saving={saving}
      credentials={null}
    />
  )
}

function renderSetup(
  provider: CommunicationChannelProvider,
  initialDraft: ProviderDraft,
  saving = false
) {
  return render(
    <ToastProvider>
      <Harness provider={provider} initialDraft={initialDraft} saving={saving} />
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
    expect(screen.queryByTestId('teams-mention-rule')).not.toBeInTheDocument()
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

  it('shows the mention rule and the permissions it needs for a Teams channel', () => {
    renderSetup('teams', BASE_DRAFT)

    const rule = screen.getByTestId('teams-mention-rule')
    expect(rule).toHaveTextContent(TEAMS_MENTION_RULE_CLAUSES.join(' '))
  })

  it.each([
    ['slack', 'Slack reply location'],
    ['teams', 'Teams reply location'],
  ] as const)('locks the %s reply location while a save is in flight', (provider, name) => {
    const { unmount } = renderSetup(provider, BASE_DRAFT)
    expect(screen.getByRole('button', { name })).toBeEnabled()
    unmount()

    renderSetup(provider, BASE_DRAFT, true)
    expect(screen.getByRole('button', { name })).toBeDisabled()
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

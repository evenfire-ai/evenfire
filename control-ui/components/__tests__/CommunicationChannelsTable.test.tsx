import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse } from 'yaml'
import type { CommunicationChannelItem } from '../../lib/communicationChannels'
import { CommunicationChannelsTable } from '../CommunicationChannelsTable'
import { ToastProvider } from '../Toast'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function renderTable({
  items,
  onCopyChannel = vi.fn(),
}: {
  items: CommunicationChannelItem[]
  onCopyChannel?: (name: string, provider: 'telegram' | 'slack' | 'teams') => void
}) {
  return render(
    <ToastProvider>
      <CommunicationChannelsTable
        items={items}
        onChanged={vi.fn().mockResolvedValue(undefined)}
        onCopyChannel={onCopyChannel}
      />
    </ToastProvider>
  )
}

describe('CommunicationChannelsTable', () => {
  it('navigates the durable record row without activating from its action menu', () => {
    const onOpenChannel = vi.fn()
    render(
      <ToastProvider>
        <CommunicationChannelsTable
          items={[
            {
              metadata: { name: 'channel-a', namespace: 'channels' },
              spec: { hostRef: 'agent-a' },
            },
          ]}
          onChanged={vi.fn().mockResolvedValue(undefined)}
          onOpenChannel={onOpenChannel}
        />
      </ToastProvider>
    )

    const row = screen.getByText('channel-a').closest('tr')
    expect(row).toHaveAttribute('tabindex', '0')
    fireEvent.click(row!)
    fireEvent.keyDown(row!, { key: 'Enter' })
    fireEvent.keyDown(row!, { key: ' ' })
    expect(onOpenChannel).toHaveBeenCalledTimes(3)

    fireEvent.click(screen.getByRole('button', { name: 'Actions for channel channel-a' }))
    expect(onOpenChannel).toHaveBeenCalledTimes(3)
    expect(screen.getAllByRole('menuitem')[0]).toHaveTextContent('View details')
  })

  it('shows channel names and agents without a redundant provider column', () => {
    renderTable({
      items: [
        {
          metadata: { name: 'multi-provider-channel', namespace: 'channels' },
          spec: {
            hostRef: 'agent-a',
            telegramSettings: { botHandle: '@evenfire_bot' },
            slack: [{ channelId: 'C123' }],
            teamsSettings: { appId: 'app-123' },
          },
        },
      ],
    })

    expect(screen.getByRole('cell', { name: 'multi-provider-channel' })).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: 'agent-a' })).toBeInTheDocument()
    expect(screen.getAllByRole('columnheader')).toHaveLength(3)
    for (const removedHeading of ['Type', 'Telegram', 'Slack', 'Teams']) {
      expect(screen.queryByRole('columnheader', { name: removedHeading })).not.toBeInTheDocument()
    }
  })

  it('offers copy targets for providers not already configured on the channel', () => {
    const onCopyChannel = vi.fn()
    renderTable({
      onCopyChannel,
      items: [
        {
          metadata: { name: 'telegram-channel', namespace: 'channels' },
          spec: {
            access: {
              teams: ['team-a'],
              users: ['user-a'],
            },
            hostRef: 'agent-a',
            telegramSettings: {
              botHandle: '@evenfire_bot',
              replyOnlyWhenMentioned: true,
            },
          },
        },
      ],
    })

    fireEvent.click(screen.getByRole('button', { name: 'Actions for channel telegram-channel' }))

    expect(
      screen.queryByRole('menuitem', { name: 'Copy config into Telegram' })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy config into Slack' }))

    expect(onCopyChannel).toHaveBeenCalledWith('telegram-channel', 'slack')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('ignores default settings when offering copy targets for a Slack channel', () => {
    const onCopyChannel = vi.fn()
    renderTable({
      onCopyChannel,
      items: [
        {
          metadata: { name: 'slack-channel', namespace: 'channels' },
          spec: {
            access: {
              teams: ['team-a'],
              users: ['user-a'],
            },
            hostRef: 'agent-a',
            telegramSettings: {
              replyOnlyWhenMentioned: true,
            },
            slackSettings: {
              botHandle: 'Evenfire Test App',
              replyOnlyWhenMentioned: true,
              replyInThreads: true,
            },
          },
        },
      ],
    })

    fireEvent.click(screen.getByRole('button', { name: 'Actions for channel slack-channel' }))

    expect(
      screen.queryByRole('menuitem', { name: 'Copy config into Slack' })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy config into Telegram' }))

    expect(onCopyChannel).toHaveBeenCalledWith('slack-channel', 'telegram')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('offers copy targets for providers not already configured on a Teams channel', () => {
    const onCopyChannel = vi.fn()
    renderTable({
      onCopyChannel,
      items: [
        {
          metadata: { name: 'teams-channel', namespace: 'channels' },
          spec: {
            access: {
              teams: ['team-a'],
              users: ['user-a'],
            },
            hostRef: 'agent-a',
            teamsSettings: {
              appName: 'evenfire',
              appId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82',
              tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
            },
          },
        },
      ],
    })

    fireEvent.click(screen.getByRole('button', { name: 'Actions for channel teams-channel' }))

    expect(
      screen.queryByRole('menuitem', { name: 'Copy config into Microsoft Teams' })
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy config into Slack' }))

    expect(onCopyChannel).toHaveBeenCalledWith('teams-channel', 'slack')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Row actions kebab
// ─────────────────────────────────────────────────────────────────────────────
describe('CommunicationChannelsTable — row actions kebab', () => {
  function teamsChannelItem(): CommunicationChannelItem {
    return {
      metadata: { name: 'teams-channel', namespace: 'channels' },
      spec: { hostRef: 'agent-a', teamsSettings: { appId: 'app-123' } },
    } as unknown as CommunicationChannelItem
  }

  it('routes the View details menu item through the row navigation handler', () => {
    const onOpenChannel = vi.fn()
    render(
      <ToastProvider>
        <CommunicationChannelsTable
          items={[teamsChannelItem()]}
          onChanged={vi.fn().mockResolvedValue(undefined)}
          onOpenChannel={onOpenChannel}
          onRefresh={vi.fn()}
          refreshing={false}
        />
      </ToastProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Actions for channel teams-channel' }))

    const detailItems = screen.getAllByRole('menuitem', { name: 'View details' })
    const deleteItem = screen.getByRole('menuitem', { name: 'Delete' })
    expect(detailItems).toHaveLength(1)
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).not.toBeInTheDocument()
    expect(deleteItem).toHaveClass('eft-row-actions__item--danger')

    fireEvent.click(detailItems[0])
    expect(onOpenChannel).toHaveBeenCalledWith('teams-channel')
  })

  it('opens the confirm dialog when Delete is clicked on the kebab', () => {
    render(
      <ToastProvider>
        <CommunicationChannelsTable
          items={[teamsChannelItem()]}
          onChanged={vi.fn().mockResolvedValue(undefined)}
          onOpenChannel={vi.fn()}
          onRefresh={vi.fn()}
          refreshing={false}
        />
      </ToastProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Actions for channel teams-channel' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))

    expect(screen.getByRole('alertdialog')).toHaveTextContent(/Delete communication channel/)
  })

  it('still renders the kebab without a detail action when row navigation is omitted', () => {
    render(
      <ToastProvider>
        <CommunicationChannelsTable
          items={[teamsChannelItem()]}
          onChanged={vi.fn().mockResolvedValue(undefined)}
          onRefresh={vi.fn()}
          refreshing={false}
        />
      </ToastProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Actions for channel teams-channel' }))

    expect(screen.queryByRole('menuitem', { name: 'View details' })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument()
  })

  it('exposes each copy target as its own menu item inside the row kebab', () => {
    const onCopyChannel = vi.fn()
    render(
      <ToastProvider>
        <CommunicationChannelsTable
          items={[teamsChannelItem()]}
          onChanged={vi.fn().mockResolvedValue(undefined)}
          onCopyChannel={onCopyChannel}
          onRefresh={vi.fn()}
          refreshing={false}
        />
      </ToastProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Actions for channel teams-channel' }))

    // teams-channel is configured for Teams, so copy targets are Slack + Telegram
    expect(screen.getByRole('menuitem', { name: 'Copy config into Slack' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Copy config into Telegram' })).toBeInTheDocument()
    expect(
      screen.queryByRole('menuitem', { name: 'Copy config into Microsoft Teams' })
    ).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy config into Slack' }))
    expect(onCopyChannel).toHaveBeenCalledWith('teams-channel', 'slack')
  })

  it('disables copy-target items when onCopyChannel is not provided', () => {
    render(
      <ToastProvider>
        <CommunicationChannelsTable
          items={[teamsChannelItem()]}
          onChanged={vi.fn().mockResolvedValue(undefined)}
          onRefresh={vi.fn()}
          refreshing={false}
        />
      </ToastProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Actions for channel teams-channel' }))

    const slackCopy = screen.getByRole('menuitem', { name: 'Copy config into Slack' })
    const telegramCopy = screen.getByRole('menuitem', { name: 'Copy config into Telegram' })
    expect(slackCopy).toBeDisabled()
    expect(telegramCopy).toBeDisabled()
  })
})

describe('provider channel tabs', () => {
  it.each(['telegram', 'slack', 'teams'] as const)(
    'intentionally hides email-only and providerless records in the %s tab',
    provider => {
      const emailChannel = parse(
        readFileSync(
          resolve(
            __dirname,
            '../../../deploy/overlays/minikube/instances/communicationchannel.yaml'
          ),
          'utf8'
        )
      ) as CommunicationChannelItem
      // Copied verbatim from the producer-owned fixture in
      // control-api/test/routes.adminCommunicationChannelCredentials.test.ts:
      // "B4: POST CC with NO provider fields (hostRef only)" (head 9df4c4174).
      // That route test proves the API accepts this legacy providerless record.
      const providerlessChannel: CommunicationChannelItem = JSON.parse(
        readFileSync(resolve(__dirname, 'fixtures/communicationChannel.providerless.json'), 'utf8')
      )
      const supportedChannel: CommunicationChannelItem = {
        metadata: { name: 'fixture-supported', namespace: 'channels' },
        spec: { hostRef: 'agent-a', [provider]: [{ channelId: 'fixture-conversation' }] },
      }
      render(
        <ToastProvider>
          <CommunicationChannelsTable
            items={[emailChannel, providerlessChannel, supportedChannel]}
            provider={provider}
            onChanged={vi.fn()}
          />
        </ToastProvider>
      )

      expect(screen.getByText('Communication channels (1)')).toBeVisible()
      expect(screen.getByRole('cell', { name: 'fixture-supported' })).toBeVisible()
      expect(
        screen.getByRole('button', { name: 'Actions for channel fixture-supported' })
      ).toBeEnabled()
      for (const hidden of [emailChannel, providerlessChannel]) {
        expect(screen.queryByRole('cell', { name: hidden.metadata!.name })).not.toBeInTheDocument()
        expect(
          screen.queryByRole('button', { name: `Actions for channel ${hidden.metadata!.name}` })
        ).not.toBeInTheDocument()
      }
    }
  )

  it('separates provider references, preserves shared channels, and scopes search', () => {
    const items: CommunicationChannelItem[] = [
      {
        metadata: { name: 'telegram-only' },
        spec: { telegramSettings: { botHandle: '@fixture_bot' } },
      },
      {
        metadata: { name: 'slack-only' },
        spec: { slackSettings: { workspaceId: 'fixture-workspace' } },
      },
      { metadata: { name: 'teams-only' }, spec: { teamsSettings: { appId: 'fixture-app' } } },
      {
        metadata: { name: 'shared' },
        spec: {
          telegram: [{ channelId: 'fixture-chat' }],
          slack: [{ channelId: 'fixture-slack' }],
          teams: [{ channelId: 'fixture-teams' }],
        },
      },
    ]
    const view = (provider: 'telegram' | 'slack' | 'teams') => (
      <ToastProvider>
        <CommunicationChannelsTable items={items} provider={provider} onChanged={vi.fn()} />
      </ToastProvider>
    )
    const { rerender } = render(view('telegram'))
    expect(screen.getAllByRole('tab')).toHaveLength(3)
    expect(screen.getByRole('tab', { name: 'Telegram' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Slack' })).toHaveAttribute(
      'href',
      '/external-channels/providers/slack'
    )
    expect(screen.getByText('telegram-only')).toBeInTheDocument()
    expect(screen.getByText('shared')).toBeInTheDocument()
    expect(screen.queryByText('slack-only')).not.toBeInTheDocument()
    expect(screen.queryByText('teams-only')).not.toBeInTheDocument()

    rerender(view('slack'))
    expect(screen.getByRole('tab', { name: 'Slack' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('slack-only')).toBeInTheDocument()
    expect(screen.getByText('shared')).toBeInTheDocument()
    expect(screen.queryByText('telegram-only')).not.toBeInTheDocument()

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search communication channels' }), {
      target: { value: 'telegram-only' },
    })
    expect(screen.getByText('No channels match this search.')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search communication channels' }), {
      target: { value: '' },
    })
    rerender(view('teams'))
    expect(screen.getByRole('tab', { name: 'Microsoft Teams' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(screen.getByText('teams-only')).toBeInTheDocument()
    expect(screen.getByText('shared')).toBeInTheDocument()
    expect(screen.queryByText('slack-only')).not.toBeInTheDocument()
  })
})

describe('Slack reply-to-all banner', () => {
  /** Written out, not imported: the copy is the change. */
  const REPLY_TO_ALL_WARNING =
    'This app replies to every message in its conversations. Slack apps that share a workspace must all reply only when mentioned; otherwise one message is answered by several apps.'
  const RUNBOOK_URL =
    'https://github.com/evenfire-ai/evenfire/blob/main/docs/how-to/connect-slack.md#several-slack-apps-in-one-workspace'

  it('Slack tab lists the channels that reply to all messages', () => {
    const items: CommunicationChannelItem[] = [
      {
        metadata: { name: 'slack-a', namespace: 'channels' },
        spec: {
          hostRef: 'agent-a',
          slackSettings: { botHandle: 'App A', replyOnlyWhenMentioned: false },
        },
      },
      {
        metadata: { name: 'slack-b', namespace: 'channels' },
        spec: { hostRef: 'agent-a', slackSettings: { botHandle: 'App B' } },
      },
      {
        metadata: { name: 'slack-c', namespace: 'channels' },
        spec: {
          hostRef: 'agent-a',
          slackSettings: { botHandle: 'App C', replyOnlyWhenMentioned: true },
        },
      },
      {
        metadata: { name: 'telegram-t', namespace: 'channels' },
        spec: {
          hostRef: 'agent-a',
          telegramSettings: { botHandle: '@fixture_bot', replyOnlyWhenMentioned: false },
        },
      },
    ]
    const view = (provider: 'telegram' | 'slack') => (
      <ToastProvider>
        <CommunicationChannelsTable items={items} provider={provider} onChanged={vi.fn()} />
      </ToastProvider>
    )
    const { rerender } = render(view('slack'))

    for (const name of ['slack-a', 'slack-b', 'slack-c']) {
      expect(screen.getByRole('cell', { name })).toBeVisible()
    }
    const warning = screen.getByText(REPLY_TO_ALL_WARNING)
    expect(warning).toBeVisible()
    const banner = warning.closest('.cu-banner')
    expect(banner).not.toBeNull()
    expect(
      within(banner as HTMLElement).getByText(
        'Slack channels that reply to all messages: slack-a, slack-b'
      )
    ).toBeVisible()
    expect(banner).not.toHaveTextContent('slack-c')
    expect(
      within(banner as HTMLElement).getByRole('link', {
        name: 'Several Slack apps in one workspace',
      })
    ).toHaveAttribute('href', RUNBOOK_URL)
    expect(document.querySelectorAll('.cu-banner--warning')).toHaveLength(1)
    expect(screen.getAllByRole('columnheader')).toHaveLength(3)

    // A search narrows the table, not the banner.
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search communication channels' }), {
      target: { value: 'slack-c' },
    })
    expect(screen.getByRole('cell', { name: 'slack-c' })).toBeVisible()
    expect(screen.queryByRole('cell', { name: 'slack-a' })).not.toBeInTheDocument()
    expect(
      screen.getByText('Slack channels that reply to all messages: slack-a, slack-b')
    ).toBeVisible()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search communication channels' }), {
      target: { value: '' },
    })

    rerender(view('telegram'))
    expect(screen.getByRole('cell', { name: 'telegram-t' })).toBeVisible()
    expect(screen.queryByText(REPLY_TO_ALL_WARNING)).not.toBeInTheDocument()
  })

  it('shows no banner when every Slack channel replies only when mentioned', () => {
    render(
      <ToastProvider>
        <CommunicationChannelsTable
          items={[
            {
              metadata: { name: 'slack-c', namespace: 'channels' },
              spec: {
                hostRef: 'agent-a',
                slackSettings: { botHandle: 'App C', replyOnlyWhenMentioned: true },
              },
            },
          ]}
          provider="slack"
          onChanged={vi.fn()}
        />
      </ToastProvider>
    )

    expect(screen.getByRole('cell', { name: 'slack-c' })).toBeVisible()
    expect(screen.queryByText(REPLY_TO_ALL_WARNING)).not.toBeInTheDocument()
  })
})

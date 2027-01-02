import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse } from 'yaml'
import * as api from '../../lib/api'
import type {
  CommunicationChannelCondition,
  CommunicationChannelItem,
} from '../../lib/communicationChannels'
import { CommunicationChannelsContent } from '../CommunicationChannelsContent'
import { CommunicationChannelsTable } from '../CommunicationChannelsTable'
import { ToastProvider } from '../Toast'

const push = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
}))

vi.mock('@components/AuthGate', () => ({
  AuthGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('@components/DashboardLayout', () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return { ...actual, apiGet: vi.fn() }
})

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
            slackSettings: { workspaceId: 'T0EXAMPLE' },
            teamsSettings: { appId: 'app-123' },
          },
        },
      ],
    })

    expect(screen.getByRole('cell', { name: 'multi-provider-channel' })).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: 'agent-a' })).toBeInTheDocument()
    expect(screen.getAllByRole('columnheader')).toHaveLength(4)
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

  it('opens the refusals of the channel from its row menu, and nothing else', async () => {
    vi.mocked(api.apiGet).mockResolvedValue({ items: [teamsChannelItem()] })
    render(
      <ToastProvider>
        <CommunicationChannelsContent provider="teams" />
      </ToastProvider>
    )

    fireEvent.click(
      await screen.findByRole('button', { name: 'Actions for channel teams-channel' })
    )
    expect(screen.getAllByRole('menuitem')[1]).toHaveTextContent('Refusals')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Refusals' }))

    expect(push.mock.calls).toEqual([['/external-channels/teams-channel/refusals']])
  })

  it('opens the People page of the channel from its row menu', () => {
    const onOpenChannel = vi.fn()
    render(
      <ToastProvider>
        <CommunicationChannelsTable
          items={[teamsChannelItem()]}
          onChanged={vi.fn().mockResolvedValue(undefined)}
          onOpenChannel={onOpenChannel}
        />
      </ToastProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Actions for channel teams-channel' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'People' }))

    expect(push.mock.calls).toEqual([['/external-channels/teams-channel/people']])
    expect(onOpenChannel).not.toHaveBeenCalled()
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
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      "Deleting it does not remove anyone's access to the agent."
    )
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
        spec: {
          hostRef: 'agent-a',
          ...(provider === 'slack'
            ? { slackSettings: { botHandle: 'Fixture App' } }
            : { [provider]: [{ channelId: 'fixture-conversation' }] }),
        },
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
          slackSettings: { botHandle: 'Fixture App' },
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

  it('does not read a stored Slack list for the tab, the counts or the search', () => {
    const items: CommunicationChannelItem[] = [
      {
        metadata: { name: 'old-list', namespace: 'channels' },
        spec: {
          hostRef: 'agent-a',
          telegram: [{ channelId: 'fixture-chat' }],
          slack: [{ channelId: 'C0EXAMPLE' }],
        },
      },
      {
        metadata: { name: 'with-settings', namespace: 'channels' },
        spec: { hostRef: 'agent-b', slackSettings: { workspaceId: 'T0EXAMPLE' } },
      },
    ]
    const view = (provider?: 'slack') => (
      <ToastProvider>
        <CommunicationChannelsTable items={items} provider={provider} onChanged={vi.fn()} />
      </ToastProvider>
    )
    const { rerender } = render(view())
    const rowsFor = (query: string) => {
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search communication channels' }), {
        target: { value: query },
      })
      return ['old-list', 'with-settings'].filter(name => screen.queryByRole('cell', { name }))
    }

    // The Telegram conversation and its count of the same channel are still found.
    expect(rowsFor('')).toEqual(['old-list', 'with-settings'])
    expect(rowsFor('fixture-chat')).toEqual(['old-list'])
    expect(rowsFor('telegram: 1')).toEqual(['old-list'])
    expect(rowsFor('C0EXAMPLE')).toEqual([])
    expect(rowsFor('slack:')).toEqual([])

    expect(rowsFor('')).toEqual(['old-list', 'with-settings'])
    rerender(view('slack'))
    expect(rowsFor('')).toEqual(['with-settings'])
  })
})

describe('Slack tab without a reply-to-all banner', () => {
  it('shows no warning banner whatever the stored reply option, and search still filters', () => {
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

    // Witness: every Slack row rendered, with false, unset and true stored.
    for (const name of ['slack-a', 'slack-b', 'slack-c']) {
      expect(screen.getByRole('cell', { name })).toBeVisible()
    }
    expect(screen.getAllByRole('columnheader')).toHaveLength(4)
    expect(document.querySelectorAll('.cu-banner--warning')).toHaveLength(0)
    expect(screen.queryByText(/reply to all messages/)).not.toBeInTheDocument()
    expect(screen.queryByText(/replies to every message/)).not.toBeInTheDocument()

    // The provider rows still feed the search.
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search communication channels' }), {
      target: { value: 'slack-c' },
    })
    expect(screen.getByRole('cell', { name: 'slack-c' })).toBeVisible()
    expect(screen.queryByRole('cell', { name: 'slack-a' })).not.toBeInTheDocument()
    expect(screen.queryByRole('cell', { name: 'telegram-t' })).not.toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search communication channels' }), {
      target: { value: '' },
    })

    rerender(view('telegram'))
    expect(screen.getByRole('cell', { name: 'telegram-t' })).toBeVisible()
    expect(document.querySelectorAll('.cu-banner--warning')).toHaveLength(0)
  })
})

type JsonPatchOperation =
  | { op: 'test'; path: string; value: unknown }
  | { op: 'add'; path: string; value: unknown }

/**
 * Applies a JSON Patch the way the API server applies host-context-controller's
 * status write: `test` compares, and `add` needs the parent of its path to exist.
 */
function applyJsonPatch<T extends object>(resource: T, patch: JsonPatchOperation[]): T {
  const next = structuredClone(resource) as Record<string, unknown>
  for (const operation of patch) {
    const segments = operation.path.split('/').slice(1)
    const key = segments.pop()!
    let parent: Record<string, unknown> = next
    for (const segment of segments) {
      const child = parent[segment]
      if (!child || typeof child !== 'object') {
        throw new Error(`JSON Patch ${operation.op} ${operation.path}: the parent does not exist`)
      }
      parent = child as Record<string, unknown>
    }
    if (operation.op === 'test') {
      if (parent[key] !== operation.value) {
        throw new Error(`JSON Patch test ${operation.path} failed`)
      }
    } else {
      parent[key] = operation.value
    }
  }
  return next as T
}

type ChannelResource = CommunicationChannelItem & {
  metadata: { name: string; namespace: string; resourceVersion: string }
}

/**
 * A channel that names its own Secret, `cc-<name>-credentials`: the only name
 * for which host-context-controller writes SecretFound or SecretNotFound.
 */
function channelResource(name: string): ChannelResource {
  return {
    metadata: { name, namespace: 'channels', resourceVersion: '41' },
    spec: {
      hostRef: 'agent-a',
      credentialsSecretRef: { name: `cc-${name}-credentials` },
      telegramSettings: { botHandle: '@ops_bot' },
    },
  }
}

/** A channel that names no Secret: host-context-controller writes NoSecretRef for it. */
function channelWithoutSecretRef(name: string): ChannelResource {
  const resource = channelResource(name)
  delete resource.spec.credentialsSecretRef
  return resource
}

/** A channel that names another Secret: the only one that gets ReaderAccessNotGranted. */
function channelWithForeignSecretRef(name: string): ChannelResource {
  const resource = channelResource(name)
  resource.spec.credentialsSecretRef = { name: 'shared-bot-credentials' }
  return resource
}

/** The first status write on a channel that has no status object yet. */
function withFirstStatusWrite(
  resource: ChannelResource,
  conditions: CommunicationChannelCondition[]
): ChannelResource {
  return applyJsonPatch(resource, [
    { op: 'test', path: '/metadata/resourceVersion', value: resource.metadata.resourceVersion },
    { op: 'add', path: '/status', value: { conditions } },
  ])
}

function secretResolved(
  status: 'True' | 'False',
  reason: string,
  message: string
): CommunicationChannelCondition {
  return {
    type: 'SecretResolved',
    status,
    reason,
    message,
    lastTransitionTime: '2026-12-07T10:00:00Z',
  }
}

const CREDENTIAL_STATES = [
  {
    resource: channelResource('missing-secret'),
    condition: secretResolved(
      'False',
      'SecretNotFound',
      'Secret "channels/cc-missing-secret-credentials" was not found for Host "agent-a".'
    ),
    label: 'Missing Secret',
    tone: 'error',
  },
  {
    resource: channelWithForeignSecretRef('access-denied'),
    condition: secretResolved(
      'False',
      'ReaderAccessNotGranted',
      'Secret "channels/shared-bot-credentials" is not this channel\'s credentials Secret ("channels/cc-access-denied-credentials"). HCC grants the channel reader of Host "agent-a" access to a channel\'s own credentials Secret only, so this reference grants none.'
    ),
    label: 'Reader access failed',
    tone: 'error',
  },
  {
    resource: channelResource('secret-found'),
    condition: secretResolved(
      'True',
      'SecretFound',
      'Secret "channels/cc-secret-found-credentials" is available to the channel reader of Host "agent-a".'
    ),
    label: 'Credentials ready',
    tone: 'ready',
  },
  {
    resource: channelWithoutSecretRef('no-secret-ref'),
    condition: secretResolved(
      'True',
      'NoSecretRef',
      'No credentials Secret is referenced; the channel reader of Host "agent-a" needs none.'
    ),
    label: 'No credentials Secret',
    tone: 'unknown',
  },
] as const

function credentialsCell(channel: string): HTMLElement {
  const row = screen.getByText(channel).closest('tr')!
  const header = screen.getByRole('columnheader', { name: 'Credentials' }) as HTMLTableCellElement
  return row.cells[header.cellIndex]
}

describe('credentials badge', () => {
  it('shows each reader-credentials state with its label, tone and condition message', () => {
    renderTable({
      items: [
        ...CREDENTIAL_STATES.map(state => withFirstStatusWrite(state.resource, [state.condition])),
        channelResource('never-reconciled'),
      ],
    })

    expect(screen.getByRole('columnheader', { name: 'Credentials' })).toBeInTheDocument()
    for (const state of CREDENTIAL_STATES) {
      const badge = within(credentialsCell(state.resource.metadata.name)).getByText(state.label)
      expect(badge).toHaveAttribute('title', state.condition.message)
      expect(badge).toHaveClass(`cu-connector-badge--status-${state.tone}`)
    }
    const unknown = within(credentialsCell('never-reconciled')).getByText('Unknown')
    expect(unknown).toHaveClass('cu-connector-badge--status-unknown')
    expect(unknown).not.toHaveAttribute('title')
  })

  it('reads the first SecretResolved condition and shows Unknown for a state it does not name', () => {
    renderTable({
      items: [
        withFirstStatusWrite(channelResource('other-type-first'), [
          {
            type: 'Ready',
            status: 'False',
            reason: 'SecretNotFound',
            message: 'another condition type',
            lastTransitionTime: '2026-12-07T10:00:00Z',
          },
          CREDENTIAL_STATES[2].condition,
        ]),
        withFirstStatusWrite(channelResource('no-secret-resolved'), [
          {
            type: 'Ready',
            status: 'True',
            reason: 'Available',
            message: 'another condition type',
            lastTransitionTime: '2026-12-07T10:00:00Z',
          },
        ]),
        withFirstStatusWrite(channelResource('unnamed-reason'), [
          secretResolved('True', 'SomethingElse', 'A reason the badge does not name.'),
        ]),
        withFirstStatusWrite(channelResource('unknown-status'), [
          {
            ...secretResolved('False', 'SecretNotFound', 'Status Unknown.'),
            status: 'Unknown',
          },
        ]),
      ],
    })

    expect(within(credentialsCell('other-type-first')).getByText('Credentials ready')).toBeVisible()
    expect(within(credentialsCell('no-secret-resolved')).getByText('Unknown')).not.toHaveAttribute(
      'title'
    )
    expect(within(credentialsCell('unnamed-reason')).getByText('Unknown')).toHaveAttribute(
      'title',
      'A reason the badge does not name.'
    )
    expect(within(credentialsCell('unknown-status')).getByText('Unknown')).toHaveAttribute(
      'title',
      'Status Unknown.'
    )
  })
})

type PendingListRead = {
  resolve: (value: { items: CommunicationChannelItem[] }) => void
  reject: (error: Error) => void
}

describe('communication channels list status poll', () => {
  const LIST_PATH = '/api/v1/admin/communication-channels'
  const POLL_INTERVAL_MS = 10_000

  /** Drains chained microtasks without real timers. */
  async function flush(ticks = 6) {
    for (let i = 0; i < ticks; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await act(async () => {
        await Promise.resolve()
      })
    }
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('polls every 10 s and updates the badge without the loading state', async () => {
    const found = withFirstStatusWrite(channelResource('telegram-alerts'), [
      CREDENTIAL_STATES[2].condition,
    ])
    // A later write finds the status object and replaces the conditions.
    const missing = applyJsonPatch(
      { ...found, metadata: { ...found.metadata, resourceVersion: '42' } },
      [
        { op: 'test', path: '/metadata/resourceVersion', value: '42' },
        { op: 'add', path: '/status/conditions', value: [CREDENTIAL_STATES[0].condition] },
      ]
    )
    let resolvePoll: (value: { items: CommunicationChannelItem[] }) => void = () => {}
    vi.mocked(api.apiGet)
      .mockResolvedValueOnce({ items: [found] })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolvePoll = resolve
          })
      )
      .mockResolvedValue({ items: [missing] })

    render(
      <ToastProvider>
        <CommunicationChannelsContent provider="telegram" />
      </ToastProvider>
    )
    await flush()

    expect(api.apiGet).toHaveBeenCalledTimes(1)
    expect(within(credentialsCell('telegram-alerts')).getByText('Credentials ready')).toBeVisible()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    })

    // One list read per tick. While it is in flight the reload button stays
    // as it was and no loading row replaces the table.
    expect(api.apiGet).toHaveBeenCalledTimes(2)
    expect(api.apiGet).toHaveBeenLastCalledWith(LIST_PATH, {}, { signal: expect.any(AbortSignal) })
    expect(screen.getByRole('button', { name: 'Reload communication channels' })).toBeEnabled()
    expect(screen.queryByText('Loading communication channels…')).not.toBeInTheDocument()
    expect(within(credentialsCell('telegram-alerts')).getByText('Credentials ready')).toBeVisible()

    resolvePoll({ items: [missing] })
    await flush()

    const badge = within(credentialsCell('telegram-alerts')).getByText('Missing Secret')
    expect(badge).toHaveAttribute('title', CREDENTIAL_STATES[0].condition.message)
    expect(screen.getByRole('button', { name: 'Reload communication channels' })).toBeEnabled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    })
    expect(api.apiGet).toHaveBeenCalledTimes(3)
  })

  it.each([
    {
      outcome: 'resolves',
      settle: (poll: PendingListRead) =>
        poll.resolve({
          items: [channelResource('deleted-channel'), channelResource('kept-channel')],
        }),
    },
    {
      outcome: 'fails',
      settle: (poll: PendingListRead) => poll.reject(new Error('Service unavailable')),
    },
  ])('a poll that $outcome after a later reload changes nothing', async ({ settle }) => {
    let poll!: PendingListRead
    vi.mocked(api.apiGet)
      .mockResolvedValueOnce({
        items: [channelResource('deleted-channel'), channelResource('kept-channel')],
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            poll = { resolve, reject }
          })
      )
      .mockResolvedValueOnce({ items: [channelResource('kept-channel')] })

    render(
      <ToastProvider>
        <CommunicationChannelsContent provider="telegram" />
      </ToastProvider>
    )
    await flush()
    expect(screen.getByText('deleted-channel')).toBeVisible()

    // The poll is still in flight when the reload reads the list without the channel.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    })
    expect(api.apiGet).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Reload communication channels' }))
    await flush()
    expect(api.apiGet).toHaveBeenCalledTimes(3)
    expect(screen.queryByText('deleted-channel')).not.toBeInTheDocument()

    settle(poll)
    await flush()

    expect(api.apiGet).toHaveBeenCalledTimes(3)
    expect(screen.getByText('kept-channel')).toBeVisible()
    expect(screen.queryByText('deleted-channel')).not.toBeInTheDocument()
    expect(screen.queryByText('Service unavailable')).not.toBeInTheDocument()
  })
})

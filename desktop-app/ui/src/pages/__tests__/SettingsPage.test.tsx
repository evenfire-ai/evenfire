// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  DESKTOP_COMMANDS,
  formatDesktopShortcut,
  platformFromNavigator,
} from '../../../../src/desktopCommands'
import type {
  UpdateNotificationPreferencesInput,
  UserNotificationPreferences,
} from '../../../../src/types'
import { AuthContext, type AuthContextValue } from '../../contexts/AuthContext'
import { SettingsPage } from '../SettingsPage'
import type { SettingsPageProps } from '../SettingsPage.types'
import { defaultSettingsProps, makeAuthValue } from './__fixtures__/settingsPageProps'

function renderSettingsPage(auth?: Partial<AuthContextValue>) {
  return render(
    <AuthContext.Provider value={makeAuthValue(auth)}>
      <SettingsPage {...defaultSettingsProps} />
    </AuthContext.Provider>
  )
}

describe('SettingsPage', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'clerum', {
      configurable: true,
      value: {
        socialChannels: {
          getSummary: vi.fn(async () => ({ targets: [], accounts: [] })),
        },
        auth: {
          getDesktopAppInfo: vi.fn(async () => ({
            appName: 'Evenfire',
            version: '0.1.249',
            isPackaged: false,
          })),
          getDesktopReleaseStatus: vi.fn(async () => ({
            checked: true,
            currentVersion: '0.1.249',
            latestVersion: '0.1.250',
            minimumVersion: '0.1.250',
            updateRequired: true,
            releaseUrl: 'https://github.com/your-org/evenfire/releases/tag/desktop-app-0.1.250',
            releaseId: 'master-abc123',
            releaseTag: 'desktop-app-0.1.250',
            externalRestApiVersion: '0.1.50',
            rpcProxyVersion: '0.1.36',
          })),
          getDependenciesHealth: vi.fn(async () => ({
            externalRestApi: { ok: true },
            rpcProxy: { ok: true },
          })),
        },
      },
    })
  })

  afterEach(() => {
    cleanup()
    delete (window as { clerum?: unknown }).clerum
    vi.clearAllMocks()
  })

  it('shows endpoint diagnostics instead of the endpoint selector', async () => {
    const user = userEvent.setup()

    renderSettingsPage({
      runtimeConfigState: {
        configured: true,
        isLocalhost: true,
        selectorVisible: true,
        activeOptionId: '__localhost__',
        envKey: 'env-test-key',
        storagePath: '/tmp/evenfire-runtime-config',
        options: [
          {
            id: '__localhost__',
            label: 'Localhost',
            source: 'localhost',
            configPath: null,
            externalRestApiBaseUrl: 'http://127.0.0.1:8091',
            rpcProxyBaseUrl: 'http://127.0.0.1:8094',
            appName: 'Evenfire',
          },
        ],
      },
    })

    await user.click(screen.getByRole('tab', { name: 'Information' }))

    expect(screen.queryByRole('button', { name: 'Endpoint' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add custom endpoint' })).toBeNull()
    expect(await screen.findByText('0.1.249')).toBeTruthy()
    expect(screen.getByText('0.1.50')).toBeTruthy()
    expect(screen.getByText('0.1.36')).toBeTruthy()
    expect(screen.getByText('http://127.0.0.1:8091')).toBeTruthy()
    expect(screen.getByText('http://127.0.0.1:8094')).toBeTruthy()

    expect(vi.mocked(window.clerum.auth.getDesktopReleaseStatus)).toHaveBeenCalledTimes(1)
  })

  it('labels an exempted local build below the minimum desktop version', async () => {
    vi.mocked(window.clerum.auth.getDesktopReleaseStatus).mockResolvedValue({
      checked: true,
      currentVersion: '0.1.249',
      latestVersion: '0.1.250',
      minimumVersion: '0.1.250',
      updateRequired: false,
      reason: 'local_build_not_enforced',
      releaseUrl: 'https://github.com/your-org/evenfire/releases/tag/desktop-app-0.1.250',
    })
    const user = userEvent.setup()
    renderSettingsPage()

    await user.click(screen.getByRole('tab', { name: 'Information' }))

    const row = (await screen.findByText('Update required')).parentElement!
    expect(await within(row).findByText('Not enforced (local build)')).toBeTruthy()
  })

  it('renders the read-only Shortcuts tab from the authoritative registry', async () => {
    const user = userEvent.setup()
    renderSettingsPage()

    await user.click(screen.getByRole('tab', { name: 'Shortcuts' }))

    const visibleCommands = DESKTOP_COMMANDS.filter(
      command => command.visibleInSettings && command.defaultBinding
    )
    expect(screen.getAllByRole('row')).toHaveLength(visibleCommands.length + 1)
    const platform = platformFromNavigator(navigator.platform)
    for (const command of visibleCommands) {
      expect(screen.getByText(command.label)).toBeTruthy()
      expect(
        screen.getAllByText(formatDesktopShortcut(command.defaultBinding!, platform)).length
      ).toBeGreaterThan(0)
    }
    expect(screen.queryByRole('button', { name: /save|reset/i })).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  const renderChannelFallback = async (
    held: UserNotificationPreferences = {
      preferredMedium: null,
      channelFallbackEnabled: false,
      verifiedMedia: ['telegram', 'slack'],
    }
  ) => {
    const onSave = vi.fn<SettingsPageProps['onSaveChannelNotificationPreferences']>(
      async () => undefined
    )
    const user = userEvent.setup()
    render(
      <AuthContext.Provider value={makeAuthValue()}>
        <SettingsPage
          {...defaultSettingsProps}
          channelNotificationPreferences={held}
          onSaveChannelNotificationPreferences={onSave}
        />
      </AuthContext.Provider>
    )
    await user.click(screen.getByRole('tab', { name: 'Notifications' }))
    const section = within(screen.getByRole('region', { name: 'Channel fallback' }))
    const checkbox = section.getByRole('checkbox', {
      name: 'Allow Telegram, Slack or Teams fallback when desktop delivery is unavailable',
    }) as HTMLInputElement
    const select = section.getByRole('combobox', {
      name: 'Preferred fallback channel',
    }) as HTMLSelectElement
    return { onSave, user, section, checkbox, select }
  }

  it.each<{
    row: string
    held: Pick<UserNotificationPreferences, 'preferredMedium' | 'channelFallbackEnabled'>
    medium?: '' | 'telegram' | 'slack' | 'teams'
    toggle?: boolean
    body: UpdateNotificationPreferencesInput
  }>([
    {
      row: 'medium only, over a held true',
      held: { preferredMedium: null, channelFallbackEnabled: true },
      medium: 'slack',
      body: { preferredMedium: 'slack' },
    },
    {
      row: 'medium cleared only',
      held: { preferredMedium: 'telegram', channelFallbackEnabled: false },
      medium: '',
      body: { preferredMedium: null },
    },
    {
      row: 'fallback turned on',
      held: { preferredMedium: null, channelFallbackEnabled: false },
      toggle: true,
      body: { channelFallbackEnabled: true, channelFallbackOptIn: true },
    },
    {
      row: 'fallback turned off',
      held: { preferredMedium: null, channelFallbackEnabled: true },
      toggle: true,
      body: { channelFallbackEnabled: false },
    },
    {
      row: 'both',
      held: { preferredMedium: null, channelFallbackEnabled: false },
      medium: 'telegram',
      toggle: true,
      body: {
        preferredMedium: 'telegram',
        channelFallbackEnabled: true,
        channelFallbackOptIn: true,
      },
    },
  ])(
    'Save sends only the fields the user changed: $row',
    async ({ held, medium, toggle, body }) => {
      const { onSave, user, section, checkbox, select } = await renderChannelFallback({
        ...held,
        verifiedMedia: ['telegram', 'slack'],
      })
      expect(checkbox.checked).toBe(held.channelFallbackEnabled)
      expect(select.value).toBe(held.preferredMedium ?? '')
      if (medium !== undefined) await user.selectOptions(select, medium)
      if (toggle) await user.click(checkbox)
      await user.click(section.getByRole('button', { name: 'Save changes' }))
      expect(onSave).toHaveBeenCalledTimes(1)
      expect(onSave.mock.calls[0]![0]).toStrictEqual(body)
    }
  )

  it('lists a verified Teams account as Teams', async () => {
    const { select } = await renderChannelFallback({
      preferredMedium: null,
      channelFallbackEnabled: false,
      verifiedMedia: ['slack', 'teams'],
    })
    expect(Array.from(select.options, option => option.textContent)).toStrictEqual([
      'Most recently verified channel',
      'Slack',
      'Teams',
    ])
  })

  it('picking Teams saves teams', async () => {
    const { onSave, user, section, select } = await renderChannelFallback({
      preferredMedium: null,
      channelFallbackEnabled: false,
      verifiedMedia: ['slack', 'teams'],
    })
    await user.selectOptions(select, 'teams')
    await user.click(section.getByRole('button', { name: 'Save changes' }))
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave.mock.calls[0]![0]).toStrictEqual({ preferredMedium: 'teams' })

    // Producer round trip: the body Desktop sends is the body of the shared PUT
    // case row that control-api runs on real PostgreSQL.
    const table = JSON.parse(
      readFileSync(
        resolve(
          __dirname,
          '../../../../../tests/contracts/notification-preferences-put-cases.json'
        ),
        'utf8'
      )
    ) as { cases: Array<{ id: string; body: Record<string, unknown> }> }
    const row = table.cases.find(testCase => testCase.id === 'T2-teams-medium-only')
    if (!row) {
      throw new Error(
        `case T2-teams-medium-only is not in the PUT case table (${table.cases.length} cases loaded)`
      )
    }
    expect(onSave.mock.calls[0]![0]).toStrictEqual(row.body)
  })

  it('a stored Teams preference is shown as Teams', async () => {
    const { user, section, checkbox, select } = await renderChannelFallback({
      preferredMedium: 'teams',
      channelFallbackEnabled: false,
      verifiedMedia: ['slack', 'teams'],
    })
    expect(select.value).toBe('teams')
    expect(select.selectedOptions[0]?.textContent).toBe('Teams')
    expect(section.queryByRole('button', { name: 'Save changes' })).toBeNull()
    // Liveness: the same form offers Save once something changes.
    await user.click(checkbox)
    expect(section.getByRole('button', { name: 'Save changes' })).toBeTruthy()
  })

  it('saving the fallback over a stored Teams preference does not name the medium', async () => {
    const { onSave, user, section, checkbox } = await renderChannelFallback({
      preferredMedium: 'teams',
      channelFallbackEnabled: false,
      verifiedMedia: ['slack', 'teams'],
    })
    await user.click(checkbox)
    await user.click(section.getByRole('button', { name: 'Save changes' }))
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave.mock.calls[0]![0]).toStrictEqual({
      channelFallbackEnabled: true,
      channelFallbackOptIn: true,
    })
  })

  it('unchecking then checking the fallback again leaves nothing to save', async () => {
    const { onSave, user, section, checkbox } = await renderChannelFallback({
      preferredMedium: null,
      channelFallbackEnabled: true,
      verifiedMedia: ['telegram', 'slack'],
    })
    await user.click(checkbox)
    expect(section.getByRole('button', { name: 'Save changes' })).toBeTruthy()
    await user.click(checkbox)
    expect(checkbox.checked).toBe(true)
    expect(section.queryByRole('button', { name: 'Save changes' })).toBeNull()
    expect(onSave).not.toHaveBeenCalled()
  })

  it('the fallback checkbox shows the loaded server value', async () => {
    const user = userEvent.setup()
    const renderWith = (channelFallbackEnabled: boolean) => (
      <AuthContext.Provider value={makeAuthValue()}>
        <SettingsPage
          {...defaultSettingsProps}
          channelNotificationPreferences={{
            preferredMedium: null,
            channelFallbackEnabled,
            verifiedMedia: ['telegram'],
          }}
        />
      </AuthContext.Provider>
    )
    const { rerender } = render(renderWith(true))
    await user.click(screen.getByRole('tab', { name: 'Notifications' }))
    const checkboxName =
      'Allow Telegram, Slack or Teams fallback when desktop delivery is unavailable'

    expect((screen.getByRole('checkbox', { name: checkboxName }) as HTMLInputElement).checked).toBe(
      true
    )

    rerender(renderWith(false))

    expect((screen.getByRole('checkbox', { name: checkboxName }) as HTMLInputElement).checked).toBe(
      false
    )
  })

  it('opens Shortcuts when requested by a registered command', () => {
    render(
      <AuthContext.Provider value={makeAuthValue()}>
        <SettingsPage {...defaultSettingsProps} shortcutsFocusRequestId={1} />
      </AuthContext.Provider>
    )
    expect(screen.getByRole('tabpanel', { name: 'Shortcuts' })).toBeTruthy()
  })
})

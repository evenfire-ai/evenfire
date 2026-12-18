// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SIDEBAR_SESSION_PREVIEW_LIMIT } from '@constants/navigation'
import { SidebarNav } from '../SidebarNav'
import type { FileExplorerTreeProps } from '../SidebarNav/FileExplorerTree/types'
import type { SidebarNavProps } from '../SidebarNav/types'

const renameChat = vi.hoisted(() => vi.fn())
const sidebarNavChatState = vi.hoisted(() => ({
  latestChatSessions: [] as Array<{
    agentRef: string
    id: string
    title: string
    remote?: boolean
  }>,
  agentDisplayByName: {} as Record<string, string>,
  select: vi.fn(),
}))

// SidebarNav pulls from four contexts. Mock each module so we only render
// the logo block without standing up real providers, and so we never hit the
// "must be used within Provider" guards.
vi.mock('@contexts/AuthContext', () => ({
  useAuthContext: () => ({
    busy: false,
    me: { name: 'Test User', email: 'test@clerum.io' },
    handleLogout: vi.fn(),
  }),
}))
vi.mock('@contexts/ChatListContext', () => ({
  useChatListContext: () => ({
    activeChatId: null,
    latestChatSessions: sidebarNavChatState.latestChatSessions,
    latestChatSessionsLoading: false,
    // The sidebar is the only surface here: the union is `all`.
    sessionUnion: sidebarNavChatState.latestChatSessions,
    sessionStateByChatKey: {},
  }),
}))
vi.mock('@contexts/AgentChatActionsContext', () => ({
  useAgentChatActionsContext: () => ({
    captureChatDeleteFence: vi.fn(async () => {
      throw new Error('no delete target')
    }),
    handleRenameChatForAgent: renameChat,
    handleDeleteChatForAgent: vi.fn(),
  }),
}))
vi.mock('@contexts/NavigationContext', () => ({
  useNavigationContext: () => ({
    selectedAgent: null,
    handleSelectChatAgent: sidebarNavChatState.select,
  }),
}))
// The real hook reads the access catalog through TanStack Query.
vi.mock('@hooks/domain/useAgentsDataController', () => ({
  useAgentsDataController: () => ({
    agentDisplayByName: sidebarNavChatState.agentDisplayByName,
    // Every listed session's agent is in the access list, as the feeds keep it.
    agentNames: [...new Set(sidebarNavChatState.latestChatSessions.map(s => s.agentRef))],
  }),
}))
// The real tree pulls TanStack Query and GFS contexts; the sidebar tests only
// care that revealing it flips the explorer open, not what it renders.
vi.mock('../SidebarNav/FileExplorerTree', () => ({
  FileExplorerTree: ({ onOpenFolder, onOpenPreview }: FileExplorerTreeProps) => (
    <div data-testid="file-explorer-tree">
      <button data-testid="file-tree-open-folder" onClick={() => onOpenFolder('gfs://main/folder')}>
        Open folder
      </button>
      <button
        data-testid="file-tree-open-preview"
        onClick={() =>
          onOpenPreview({
            bytes: 12,
            gfsUri: 'gfs://main/readme.md',
            kind: 'markdown',
            name: 'readme.md',
          })
        }
      >
        Open preview
      </button>
    </div>
  ),
}))

function baseProps(overrides: Partial<SidebarNavProps> = {}): SidebarNavProps {
  return {
    navItem: 'chat',
    collapsed: false,
    compactMode: false,
    compactMenuOpen: false,
    onCompactMenuOpenChange: vi.fn(),
    resize: {
      width: 328,
      maxWidth: 460,
      cancelActiveDrag: vi.fn(),
      onPointerDown: vi.fn(),
      onPointerMove: vi.fn(),
      onPointerUp: vi.fn(),
      onPointerCancel: vi.fn(),
      onLostPointerCapture: vi.fn(),
      onKeyDown: vi.fn(),
    },
    activeSandboxUiApp: null,
    availableSandboxUiApps: [],
    onCollapsedChange: vi.fn(),
    onNewChat: vi.fn(),
    onOpenSandboxUiApp: vi.fn(),
    onSelect: vi.fn(),
    onShowAllSessions: vi.fn(),
    onOpenFilesSection: vi.fn(),
    onOpenPreviewSection: vi.fn(),
    pushToast: vi.fn(),
    ...overrides,
  }
}

describe('SidebarNav logo', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sidebarNavChatState.latestChatSessions = []
    sidebarNavChatState.agentDisplayByName = {}
    // jsdom does not implement matchMedia; SidebarNav reads it to detect the
    // mobile viewport. Stub it as a non-matching desktop viewport.
    if (!window.matchMedia) {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      })
    }
  })

  afterEach(() => {
    cleanup()
  })

  it.each(['Enter', 'Escape'])('returns focus to the row Rename button after %s', key => {
    sidebarNavChatState.latestChatSessions = [
      { agentRef: 'alpha', id: 'one', title: 'First' },
      { agentRef: 'alpha', id: 'two', title: 'Second' },
    ]
    render(<SidebarNav {...baseProps()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename First' }))
    const input = screen.getByRole('textbox', { name: 'Rename session' })
    expect(document.activeElement).toBe(input)
    fireEvent.keyDown(input, { key })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Rename First' }))
  })

  it('rejects malformed session identities before dispatching a rename', async () => {
    sidebarNavChatState.latestChatSessions = [{ agentRef: 'alpha', id: '', title: 'Broken' }]
    const pushToast = vi.fn()
    render(<SidebarNav {...baseProps({ pushToast })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename Broken' }))
    const input = screen.getByRole('textbox', { name: 'Rename session' })
    fireEvent.change(input, { target: { value: 'Updated' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(pushToast).toHaveBeenCalledWith('Could not rename the session.', 'error')
    )
    expect(renameChat).not.toHaveBeenCalled()
    expect(
      (screen.getByRole('textbox', { name: 'Rename session' }) as HTMLInputElement).value
    ).toBe('Updated')
  })

  it('S-8: a session row exposes Rename and Delete in the row itself, named after its session label, with no menu', () => {
    sidebarNavChatState.latestChatSessions = [
      { agentRef: 'alpha', id: 'one', title: 'Plan' },
      { agentRef: 'alpha', id: 'two', title: 'Plan' },
    ]
    sidebarNavChatState.agentDisplayByName = { alpha: 'Alpha' }
    const { container } = render(<SidebarNav {...baseProps()} />)
    const rows = screen.getAllByTestId('latest-session-row')
    // Tab order inside a row follows the DOM: Open, then Rename, then Delete.
    expect(
      rows.map(row =>
        [...row.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))
      )
    ).toEqual([
      ['Open Plan (Alpha · one)', 'Rename Plan (Alpha · one)', 'Delete Plan (Alpha · one)'],
      ['Open Plan (Alpha · two)', 'Rename Plan (Alpha · two)', 'Delete Plan (Alpha · two)'],
    ])
    for (const button of container.querySelectorAll('.nav-latest-session button'))
      expect(button.getAttribute('tabindex')).not.toBe('-1')
    expect(container.querySelector('.left-nav [role="menu"]')).toBeNull()
    expect(container.querySelector('.nav-latest-sessions [aria-haspopup]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Rename Plan (Alpha · two)' }))
    expect(screen.getByRole('textbox', { name: 'Rename session' })).toBeTruthy()
    expect(container.querySelector('.left-nav [role="menu"]')).toBeNull()
  })

  it('S-8: while a row is renamed its Rename and Delete do not exist; a rejected rename reopens the typed title', async () => {
    sidebarNavChatState.latestChatSessions = [
      { agentRef: 'alpha', id: 'one', title: 'First' },
      { agentRef: 'alpha', id: 'two', title: 'Second' },
    ]
    renameChat.mockRejectedValueOnce(new Error('rename unavailable'))
    const pushToast = vi.fn()
    render(<SidebarNav {...baseProps({ pushToast })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Rename First' }))
    expect(screen.queryByRole('button', { name: 'Rename First' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete First' })).toBeNull()
    // The other rows keep their actions.
    expect(screen.getByRole('button', { name: 'Delete Second' })).toBeTruthy()

    const input = screen.getByRole('textbox', { name: 'Rename session' })
    fireEvent.change(input, { target: { value: 'Renamed' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByRole('button', { name: 'Rename First' })).toBeTruthy()
    await waitFor(() =>
      expect(pushToast).toHaveBeenCalledWith('Could not rename the session.', 'error')
    )
    expect(renameChat).toHaveBeenCalledWith('alpha', 'one', 'Renamed')
    expect(
      (screen.getByRole('textbox', { name: 'Rename session' }) as HTMLInputElement).value
    ).toBe('Renamed')
    expect(screen.queryByRole('button', { name: 'Rename First' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete First' })).toBeNull()
  })

  it.each([
    [SIDEBAR_SESSION_PREVIEW_LIMIT, false],
    [SIDEBAR_SESSION_PREVIEW_LIMIT + 1, true],
  ])('C6: %i sessions preview at most the limit, with "Show all" %s', (count, toggle) => {
    expect(SIDEBAR_SESSION_PREVIEW_LIMIT).toBe(15)
    sidebarNavChatState.latestChatSessions = Array.from({ length: count }, (_, index) => ({
      agentRef: 'alpha',
      id: `chat-${index}`,
      title: `Chat ${index}`,
    }))
    const onShowAllSessions = vi.fn()
    render(<SidebarNav {...baseProps({ onShowAllSessions })} />)
    expect(
      screen.getAllByTestId('latest-session-row').map(row => row.getAttribute('data-chat-id'))
    ).toEqual(
      Array.from({ length: Math.min(count, SIDEBAR_SESSION_PREVIEW_LIMIT) }, (_, i) => `chat-${i}`)
    )
    const showAll = screen.queryByRole('button', { name: 'Show all' })
    expect(showAll !== null).toBe(toggle)
    if (showAll) {
      fireEvent.click(showAll)
      expect(onShowAllSessions).toHaveBeenCalledOnce()
    }
  })

  it('renders both theme lockup variants when expanded', () => {
    const { container } = render(<SidebarNav {...baseProps({ collapsed: false })} />)

    const light = container.querySelector<HTMLImageElement>('.sidebar-logo-lockup--light')
    const dark = container.querySelector<HTMLImageElement>('.sidebar-logo-lockup--dark')

    expect(light).not.toBeNull()
    expect(light?.getAttribute('src')).toBe('./logotype-light.svg')
    // Light variant is decorative; only the dark variant carries the brand name.
    expect(light?.getAttribute('alt')).toBe('')

    expect(dark).not.toBeNull()
    expect(dark?.getAttribute('src')).toBe('./logotype-dark.svg')
    expect(dark?.getAttribute('alt')).toBe('Evenfire')
  })

  it('still renders the square logo.svg mark (toggled by CSS, not the DOM)', () => {
    const { container } = render(<SidebarNav {...baseProps({ collapsed: true })} />)
    const mark = container.querySelector<HTMLImageElement>('.sidebar-logo-mark')
    expect(mark).not.toBeNull()
    expect(mark?.getAttribute('src')).toBe('./logo.svg')
    expect(mark?.getAttribute('alt')).toBe('')
  })

  it('does not render the legacy text wordmark', () => {
    const { container } = render(<SidebarNav {...baseProps()} />)
    expect(container.querySelector('.sidebar-logo-text')).toBeNull()
    expect(container.querySelector('.sidebar-logo-copy')).toBeNull()
  })

  it('renders EvenDrive as a top-level nav item labelled EvenDrive (not under Resources)', () => {
    render(<SidebarNav {...baseProps()} />)

    // EvenDrive is always visible as a primary nav destination — no menu opening needed.
    const filesItem = screen.getByTestId('nav-files')
    expect(filesItem.textContent).toContain('EvenDrive')
    expect(filesItem.textContent).not.toContain('Global File System')

    // Files is a top-level nav item, never nested inside the Settings popover.
    fireEvent.click(screen.getByTestId('nav-settings-menu'))
    const settingsMenu = document.querySelector('.sidebar-settings-menu')
    expect(settingsMenu?.querySelector('[data-testid="nav-files"]')).toBeNull()
  })

  it('mounts the hard-drive SVG inside the EvenDrive nav item so the icon is visible', () => {
    const { container } = render(<SidebarNav {...baseProps()} />)
    const filesLink = container.querySelector('[data-testid="nav-files"]')
    const icon = filesLink?.querySelector('.ui-nav-item__icon svg')
    expect(icon).toBeTruthy()
    expect(icon?.getAttribute('viewBox')).toBe('0 0 24 24')
    // Lucide hard-drive outline plus the separator line and two activity dots.
    // (Supersedes dev's paperclip alignment: this branch deliberately moved
    // the EvenDrive nav item to a hard-drive icon.)
    expect(icon?.querySelector('path')?.getAttribute('d')).toContain(
      'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89'
    )
    expect(icon?.querySelectorAll('line')).toHaveLength(3)
  })

  it('routes a controlled palette request through desktop collapse behavior', () => {
    const onCollapsedChange = vi.fn()
    const { rerender } = render(
      <SidebarNav {...baseProps({ onCollapsedChange, toggleRequestId: 0 })} />
    )

    rerender(<SidebarNav {...baseProps({ onCollapsedChange, toggleRequestId: 1 })} />)

    expect(onCollapsedChange).toHaveBeenCalledWith(true)
  })

  it('routes a controlled palette request through the compact overlay behavior', () => {
    vi.spyOn(window, 'matchMedia').mockImplementation(
      query =>
        ({
          matches: true,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as MediaQueryList
    )
    const onCollapsedChange = vi.fn()
    const { container, rerender } = render(
      <SidebarNav {...baseProps({ compactMode: true, onCollapsedChange, toggleRequestId: 0 })} />
    )

    const onCompactMenuOpenChange = vi.fn()
    rerender(
      <SidebarNav
        {...baseProps({
          compactMode: true,
          onCollapsedChange,
          onCompactMenuOpenChange,
          toggleRequestId: 1,
        })}
      />
    )

    expect(onCompactMenuOpenChange).toHaveBeenCalledWith(true)
    expect(container.querySelector('.left-nav')?.classList.contains('compact-open')).toBe(false)
    expect(onCollapsedChange).not.toHaveBeenCalled()
  })

  it('closes the compact overlay on Escape and restores the prior body scroll style', () => {
    document.body.style.overflow = 'clip'
    const onCompactMenuOpenChange = vi.fn()
    const props = baseProps({
      compactMode: true,
      compactMenuOpen: true,
      onCompactMenuOpenChange,
    })
    const { rerender } = render(<SidebarNav {...props} />)

    expect(
      screen.getByRole('navigation').closest('aside')?.classList.contains('compact-open')
    ).toBe(true)
    expect(document.body.style.overflow).toBe('hidden')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onCompactMenuOpenChange).toHaveBeenCalledWith(false, undefined)

    rerender(<SidebarNav {...props} compactMenuOpen={false} />)
    expect(document.body.style.overflow).toBe('clip')
    document.body.style.overflow = ''
  })

  it('closes the compact overlay after navigation', () => {
    const onSelect = vi.fn()
    const onCompactMenuOpenChange = vi.fn()
    render(
      <SidebarNav
        {...baseProps({
          compactMode: true,
          compactMenuOpen: true,
          onCompactMenuOpenChange,
          onSelect,
        })}
      />
    )

    fireEvent.click(screen.getByTestId('nav-files'))
    expect(onSelect).toHaveBeenCalledWith('files')
    expect(onCompactMenuOpenChange).toHaveBeenCalledWith(false, undefined)
  })

  it('clears local and mirrored compact Settings state on the explicit close control', () => {
    const onCompactMenuOpenChange = vi.fn()
    const onSettingsMenuOpenChange = vi.fn()
    const { container } = render(
      <SidebarNav
        {...baseProps({
          compactMode: true,
          compactMenuOpen: true,
          onCompactMenuOpenChange,
          onSettingsMenuOpenChange,
        })}
      />
    )

    const settings = screen.getByTestId('nav-settings-menu')
    fireEvent.click(settings)
    expect(settings.getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelector('.sidebar-settings-menu')).toBeTruthy()
    expect(onSettingsMenuOpenChange).toHaveBeenLastCalledWith(true)

    fireEvent.click(container.querySelector('.sidebar-compact-close') as HTMLElement)

    expect(onCompactMenuOpenChange).toHaveBeenCalledWith(false, undefined)
    expect(onSettingsMenuOpenChange).toHaveBeenLastCalledWith(false)
    expect(settings.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('.sidebar-settings-menu')).toBeNull()
  })

  it.each([
    ['Escape', 'escape'],
    ['the sidebar shortcut', 'shortcut'],
    ['ordinary route selection', 'route'],
    ['New Chat', 'new-chat'],
    ['session selection', 'session'],
    ['app selection', 'app'],
    ['folder opening', 'folder'],
    ['preview opening', 'preview'],
    ['logout', 'logout'],
  ] as const)('clears local and mirrored compact Settings state on %s', (_label, producer) => {
    const onCompactMenuOpenChange = vi.fn()
    const onSettingsMenuOpenChange = vi.fn()
    const onSelect = vi.fn()
    const onNewChat = vi.fn()
    const onOpenSandboxUiApp = vi.fn()
    const onOpenFilesSection = vi.fn()
    const onOpenPreviewSection = vi.fn()
    const app = {
      appRef: 'sandbox-recipes/alpha',
      label: 'Alpha',
      defaultPath: '/',
    }
    if (producer === 'session') {
      sidebarNavChatState.latestChatSessions = [
        { agentRef: 'agent-x', id: 'chat-1', title: 'Saved chat' },
      ]
    }
    const props = baseProps({
      navItem: producer === 'folder' || producer === 'preview' ? 'files' : 'chat',
      compactMode: true,
      compactMenuOpen: true,
      onCompactMenuOpenChange,
      onSettingsMenuOpenChange,
      onSelect,
      onNewChat,
      onOpenSandboxUiApp,
      onOpenFilesSection,
      onOpenPreviewSection,
      availableSandboxUiApps: producer === 'app' ? [app] : [],
      toggleRequestId: 0,
    })
    const { rerender } = render(<SidebarNav {...props} />)
    const settingsTrigger = screen.getByTestId('nav-settings-menu')
    fireEvent.click(settingsTrigger)
    expect(document.querySelector('.sidebar-settings-menu')).not.toBeNull()
    expect(settingsTrigger.getAttribute('aria-expanded')).toBe('true')
    expect(onSettingsMenuOpenChange).toHaveBeenLastCalledWith(true)

    switch (producer) {
      case 'escape':
        fireEvent.keyDown(document, { key: 'Escape' })
        break
      case 'shortcut':
        rerender(<SidebarNav {...props} toggleRequestId={1} />)
        break
      case 'route':
        fireEvent.click(screen.getByTestId('nav-agents'))
        break
      case 'new-chat':
        fireEvent.click(screen.getByTestId('nav-new-chat'))
        break
      case 'session':
        fireEvent.click(screen.getByRole('button', { name: 'Open Saved chat' }))
        break
      case 'app':
        fireEvent.click(screen.getByRole('button', { name: 'Open Alpha' }))
        break
      case 'folder':
      case 'preview':
        fireEvent.click(screen.getByTestId('nav-files-explorer-toggle'))
        fireEvent.click(
          screen.getByTestId(
            producer === 'folder' ? 'file-tree-open-folder' : 'file-tree-open-preview'
          )
        )
        break
      case 'logout':
        fireEvent.click(screen.getByTestId('logout-btn'))
        break
    }

    expect(document.querySelector('.sidebar-settings-menu')).toBeNull()
    expect(settingsTrigger.getAttribute('aria-expanded')).toBe('false')
    expect(onSettingsMenuOpenChange).toHaveBeenLastCalledWith(false)
    expect(onCompactMenuOpenChange).toHaveBeenLastCalledWith(
      false,
      producer === 'new-chat' ? 'preserve-destination-focus' : undefined
    )
    if (producer === 'route') expect(onSelect).toHaveBeenCalledWith('agents')
    if (producer === 'new-chat') expect(onNewChat).toHaveBeenCalledOnce()
    if (producer === 'app') expect(onOpenSandboxUiApp).toHaveBeenCalledWith(app)
    if (producer === 'folder') expect(onOpenFilesSection).toHaveBeenCalledOnce()
    if (producer === 'preview') expect(onOpenPreviewSection).toHaveBeenCalledOnce()
  })

  it('disambiguates duplicate agent and session names and retains identity on refresh', () => {
    sidebarNavChatState.latestChatSessions = [
      { agentRef: 'support', id: 'chat-1', title: 'Task' },
      { agentRef: 'support-prod', id: 'chat-2', title: 'Task' },
      { agentRef: 'support', id: 'chat-3', title: 'Task' },
    ]
    sidebarNavChatState.agentDisplayByName = { support: 'Support', 'support-prod': 'Support' }
    const view = render(<SidebarNav {...baseProps()} />)
    for (const name of [
      'Task (Support (support) · chat-1)',
      'Task (Support (support-prod) · chat-2)',
      'Task (Support (support) · chat-3)',
    ]) {
      fireEvent.click(screen.getByRole('button', { name: `Open ${name}` }))
    }
    expect(
      sidebarNavChatState.select.mock.calls.map(([ref, options]) => [ref, options.chatId])
    ).toEqual([
      ['support', 'chat-1'],
      ['support-prod', 'chat-2'],
      ['support', 'chat-3'],
    ])
    sidebarNavChatState.agentDisplayByName = { support: 'Renamed', 'support-prod': 'Production' }
    view.rerender(<SidebarNav {...baseProps()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Open Task (Renamed · chat-3)' }))
    expect(sidebarNavChatState.select).toHaveBeenLastCalledWith(
      'support',
      expect.objectContaining({ chatId: 'chat-3' })
    )
    expect(
      screen
        .getAllByTestId('latest-session-row')
        .map(row => [row.getAttribute('data-agent-ref'), row.getAttribute('data-chat-id')])
    ).toEqual([
      ['support', 'chat-1'],
      ['support-prod', 'chat-2'],
      ['support', 'chat-3'],
    ])
  })

  it('keeps composed session names distinct from legitimate titles resembling generated labels', () => {
    sidebarNavChatState.latestChatSessions = [
      { agentRef: 'support', id: 'chat-1', title: 'Task' },
      { agentRef: 'support', id: 'chat-2', title: 'Task' },
      { agentRef: 'other', id: 'chat-3', title: 'Task (Support · chat-1)' },
      { agentRef: 'other', id: 'chat-4', title: 'Task · Support · chat-1' },
    ]
    sidebarNavChatState.agentDisplayByName = { support: 'Support', other: 'Other' }
    render(<SidebarNav {...baseProps()} />)
    const rows = screen.getAllByTestId('latest-session-row')
    const names = rows.map(row =>
      row.querySelector('.nav-latest-session__main')!.getAttribute('aria-label')
    )
    expect(new Set(names).size).toBe(4)
    expect(rows[0]!.querySelector('.nav-latest-session__agent')!.textContent).toBe(
      'Support · chat-1; 2'
    )
    for (const name of names) fireEvent.click(screen.getByRole('button', { name: name! }))
    expect(
      sidebarNavChatState.select.mock.calls.map(([ref, options]) => [ref, options.chatId])
    ).toEqual([
      ['support', 'chat-1'],
      ['support', 'chat-2'],
      ['other', 'chat-3'],
      ['other', 'chat-4'],
    ])
  })

  it('labels a session row with the agent display name, falling back to its ref', () => {
    sidebarNavChatState.latestChatSessions = [
      { agentRef: 'product-agent', id: 'chat-1', title: 'Task Management' },
      { agentRef: 'profits', id: 'chat-2', title: 'Slack Agents Task' },
    ]
    sidebarNavChatState.agentDisplayByName = { 'product-agent': 'Product Agent' }
    render(<SidebarNav {...baseProps()} />)

    const rows = screen.getAllByTestId('latest-session-row')
    expect(rows.map(row => row.querySelector('.nav-latest-session__agent')?.textContent)).toEqual([
      'Product Agent',
      'profits',
    ])
    // The label is presentation only: the row still addresses the agent by ref.
    expect(rows.map(row => row.getAttribute('data-agent-ref'))).toEqual([
      'product-agent',
      'profits',
    ])
  })

  it('clears a desktop Settings submenu when compact mode begins with navigation closed', () => {
    const onCompactMenuOpenChange = vi.fn()
    const onSettingsMenuOpenChange = vi.fn()
    const props = baseProps({ onCompactMenuOpenChange, onSettingsMenuOpenChange })
    const { rerender } = render(<SidebarNav {...props} />)
    const settingsTrigger = screen.getByTestId('nav-settings-menu')
    fireEvent.click(settingsTrigger)
    expect(document.querySelector('.sidebar-settings-menu')).not.toBeNull()

    rerender(<SidebarNav {...props} compactMode compactMenuOpen={false} />)

    expect(document.querySelector('.sidebar-settings-menu')).toBeNull()
    expect(screen.getByTestId('nav-settings-menu').getAttribute('aria-expanded')).toBe('false')
    expect(onSettingsMenuOpenChange).toHaveBeenLastCalledWith(false)
    expect(onCompactMenuOpenChange).not.toHaveBeenCalled()
  })

  it('shows expanded navigation in compact mode without changing the desktop collapse preference', () => {
    const onCollapsedChange = vi.fn()
    const { container } = render(
      <SidebarNav
        {...baseProps({ collapsed: true, compactMode: true, compactMenuOpen: true })}
        onCollapsedChange={onCollapsedChange}
      />
    )

    expect(container.querySelector('.left-nav')?.classList.contains('collapsed')).toBe(false)
    expect(screen.getByTestId('nav-new-chat')).toBeTruthy()
    expect(onCollapsedChange).not.toHaveBeenCalled()
  })

  it('closes the compact overlay when starting a new chat', () => {
    const onCompactMenuOpenChange = vi.fn()
    const onNewChat = vi.fn()
    render(
      <SidebarNav
        {...baseProps({
          compactMode: true,
          compactMenuOpen: true,
          onCompactMenuOpenChange,
          onNewChat,
        })}
      />
    )

    fireEvent.click(screen.getByTestId('nav-new-chat'))

    expect(onNewChat).toHaveBeenCalledOnce()
    expect(onCompactMenuOpenChange).toHaveBeenCalledWith(false, 'preserve-destination-focus')
  })

  it('closes the compact overlay after opening a file-tree folder', () => {
    const onCompactMenuOpenChange = vi.fn()
    const onOpenFilesSection = vi.fn()
    const props = baseProps({
      navItem: 'files',
      compactMode: true,
      compactMenuOpen: true,
      onCompactMenuOpenChange,
      onOpenFilesSection,
    })
    const { rerender } = render(<SidebarNav {...props} />)

    fireEvent.click(screen.getByTestId('nav-files'))
    rerender(<SidebarNav {...props} />)
    onCompactMenuOpenChange.mockClear()
    fireEvent.click(screen.getByTestId('file-tree-open-folder'))

    expect(onOpenFilesSection).toHaveBeenCalledWith('gfs://main/folder')
    expect(onCompactMenuOpenChange).toHaveBeenCalledWith(false, undefined)
  })

  it('closes the compact overlay after opening a file-tree preview', () => {
    const onCompactMenuOpenChange = vi.fn()
    const onOpenPreviewSection = vi.fn()
    const props = baseProps({
      navItem: 'files',
      compactMode: true,
      compactMenuOpen: true,
      onCompactMenuOpenChange,
      onOpenPreviewSection,
    })
    const { rerender } = render(<SidebarNav {...props} />)

    fireEvent.click(screen.getByTestId('nav-files'))
    rerender(<SidebarNav {...props} />)
    onCompactMenuOpenChange.mockClear()
    fireEvent.click(screen.getByTestId('file-tree-open-preview'))

    expect(onOpenPreviewSection).toHaveBeenCalledWith({
      bytes: 12,
      gfsUri: 'gfs://main/readme.md',
      kind: 'markdown',
      name: 'readme.md',
    })
    expect(onCompactMenuOpenChange).toHaveBeenCalledWith(false, undefined)
  })
})

describe('SidebarNav new-chat affordance', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    if (!window.matchMedia) {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      })
    }
  })

  afterEach(() => {
    cleanup()
  })

  it('routes the new-chat button through the dedicated new-chat owner', () => {
    const onSelect = vi.fn()
    const onNewChat = vi.fn()
    render(<SidebarNav {...baseProps({ navItem: 'chat', onSelect })} onNewChat={onNewChat} />)

    const newChatBtn = screen.getByTestId('nav-new-chat')
    expect(newChatBtn).not.toBeNull()
    expect(newChatBtn.getAttribute('title')).toBe('New chat')

    fireEvent.click(newChatBtn)
    expect(onNewChat).toHaveBeenCalledOnce()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('renders exactly one new-chat button (on the chat nav row)', () => {
    // The chat nav item is always present in primaryItems, so the new-chat
    // affordance is rendered while expanded, regardless of which nav item is active.
    const { container } = render(<SidebarNav {...baseProps({ navItem: 'sandbox-ui' })} />)
    const newChatButtons = container.querySelectorAll('.nav-link-new-chat')
    expect(newChatButtons.length).toBe(1)
  })

  it('does not render the new-chat button when the sidebar is collapsed', () => {
    render(<SidebarNav {...baseProps({ collapsed: true })} />)

    expect(screen.queryByTestId('nav-new-chat')).toBeNull()
  })
})

describe('SidebarNav flattened resources menu', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    if (!window.matchMedia) {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      })
    }
  })

  afterEach(() => {
    cleanup()
  })

  it('exposes only Agents, Connectors and Plugins as data items, directly under Settings', () => {
    render(<SidebarNav {...baseProps()} />)

    // The three data items live inside the Settings popover, so open it first.
    fireEvent.click(screen.getByTestId('nav-settings-menu'))

    expect(screen.getByTestId('nav-agents')).not.toBeNull()
    expect(screen.getByTestId('nav-mcp-servers')).not.toBeNull()
    expect(screen.getByTestId('nav-workflows')).not.toBeNull()
  })

  it('no longer renders the Contexts or Teams menu entries', () => {
    render(<SidebarNav {...baseProps()} />)
    fireEvent.click(screen.getByTestId('nav-settings-menu'))

    expect(screen.queryByTestId('nav-contexts')).toBeNull()
    expect(screen.queryByTestId('nav-teams')).toBeNull()
  })

  it('removes the intermediate "Resources" submenu level entirely', () => {
    const { container } = render(<SidebarNav {...baseProps()} />)
    fireEvent.click(screen.getByTestId('nav-settings-menu'))

    // The "Resources" trigger and its submenu container are gone; the three
    // items hang directly off the Settings popover.
    expect(screen.queryByTestId('nav-data-menu')).toBeNull()
    expect(container.querySelector('.sidebar-data-submenu')).toBeNull()
  })

  it('renders the three data items as direct children of the Settings popover menu', () => {
    render(<SidebarNav {...baseProps()} />)
    fireEvent.click(screen.getByTestId('nav-settings-menu'))

    const settingsMenu = document.querySelector('.sidebar-settings-menu')
    expect(settingsMenu).not.toBeNull()
    // Direct descendants (no wrapping submenu element between them and the popover).
    for (const testId of ['nav-agents', 'nav-mcp-servers', 'nav-workflows']) {
      const item = screen.getByTestId(testId)
      expect(item.closest('.sidebar-data-submenu')).toBeNull()
      expect(settingsMenu?.contains(item)).toBe(true)
    }
  })

  it('marks the Settings popover active when on a data route', () => {
    render(<SidebarNav {...baseProps({ navItem: 'agents' })} />)
    const trigger = screen.getByTestId('nav-settings-menu')
    expect(trigger.classList.contains('active')).toBe(true)
  })
})

describe('SidebarNav Files label engages the file explorer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    if (!window.matchMedia) {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      })
    }
  })

  afterEach(() => {
    cleanup()
  })

  it('opens the files section and reveals the tree on a label click', () => {
    const onSelect = vi.fn()
    render(<SidebarNav {...baseProps({ onSelect })} />)

    // The tree starts collapsed to defer its discovery fetch.
    expect(screen.getByTestId('nav-files-explorer-toggle').getAttribute('aria-expanded')).toBe(
      'false'
    )
    expect(screen.queryByTestId('file-explorer-tree')).toBeNull()

    fireEvent.click(screen.getByTestId('nav-files'))

    // Navigation still fires, and the same click now exposes the tree.
    expect(onSelect).toHaveBeenCalledWith('files')
    expect(screen.getByTestId('nav-files-explorer-toggle').getAttribute('aria-expanded')).toBe(
      'true'
    )
    expect(screen.getByTestId('file-explorer-tree')).not.toBeNull()
  })

  it('never collapses an already-open tree on a second label click', () => {
    const onSelect = vi.fn()
    render(<SidebarNav {...baseProps({ onSelect })} />)

    // Open the tree via the chevron first.
    fireEvent.click(screen.getByTestId('nav-files-explorer-toggle'))
    expect(screen.getByTestId('nav-files-explorer-toggle').getAttribute('aria-expanded')).toBe(
      'true'
    )

    // Clicking the label again re-navigates but leaves the tree open.
    fireEvent.click(screen.getByTestId('nav-files'))
    expect(onSelect).toHaveBeenCalledWith('files')
    expect(screen.getByTestId('nav-files-explorer-toggle').getAttribute('aria-expanded')).toBe(
      'true'
    )
    expect(screen.getByTestId('file-explorer-tree')).not.toBeNull()
  })

  it('navigates without arming the tree while the sidebar is collapsed', () => {
    const onSelect = vi.fn()
    render(<SidebarNav {...baseProps({ onSelect, collapsed: true })} />)

    fireEvent.click(screen.getByTestId('nav-files'))

    // Navigation still fires, but the reveal is skipped: the tree cannot render
    // collapsed, so the label must not defer its discovery fetch to a later expand.
    expect(onSelect).toHaveBeenCalledWith('files')
    expect(screen.getByTestId('nav-files-explorer-toggle').getAttribute('aria-expanded')).toBe(
      'false'
    )
    expect(screen.queryByTestId('file-explorer-tree')).toBeNull()
  })

  it('keeps the chevron as the only control that collapses the tree', () => {
    render(<SidebarNav {...baseProps()} />)
    const toggle = screen.getByTestId('nav-files-explorer-toggle')

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByTestId('file-explorer-tree')).toBeNull()
  })
})

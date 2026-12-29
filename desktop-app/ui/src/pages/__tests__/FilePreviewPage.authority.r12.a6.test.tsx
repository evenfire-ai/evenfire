// @vitest-environment jsdom
import { useLayoutEffect } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AuthContext, type AuthContextValue } from '@contexts/AuthContext'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { desktopQueryKeys } from '@hooks/domain/queryKeys'
import { resetGfsMermaidForTests } from '@lib/gfsMermaid'
import { gfsSessionScope } from '@lib/gfsSessionAuthority'
import { GfsMarkdownPreviewBody } from '@/components/GfsMarkdownPreview/Body'
import {
  fakeMermaid,
  readDiagramImage,
} from '@/components/GfsMarkdownPreview/__fixtures__/fakeMermaid'
import {
  affordancesResult,
  downloadResult,
  heldAffordances,
  resolveDeniedMessage,
  resolveResource,
  resolvedFile,
} from '@/gfs/__fixtures__/gfsProducerFixtures'
import { FilePreviewPage } from '@/pages/FilePreviewPage'

vi.mock(
  'mermaid',
  async () =>
    (await import('@/components/GfsMarkdownPreview/__fixtures__/fakeMermaid')).fakeMermaidModule
)

const uri = 'gfs://main/0123456789abcdef0123456789abcdef'
const otherUri = 'gfs://main/fedcba9876543210fedcba9876543210'
const user = {
  id: 'spec-140-fixture',
  email: 'preview@example.test',
  name: 'Preview user',
  picture: null,
  teamId: 'preview-team',
  teamName: 'Preview team',
  role: 'member' as const,
}

// Use the same provider shape as the existing useGfsBrowserController suite.
function authValue(me: AuthContextValue['me']): AuthContextValue {
  return {
    booting: false,
    busy: false,
    statusText: '',
    statusTone: 'info',
    isAuthenticated: Boolean(me),
    sessionGeneration: 1,
    me,
    email: me?.email ?? '',
    password: '',
    desktopSetupAuthorizationToken: '',
    desktopSetupStarted: false,
    desktopEnvironmentSetupComplete: true,
    runtimeConfigSetupName: '',
    runtimeConfigSetupExternalRestApiBaseUrl: '',
    runtimeConfigSetupRpcProxyBaseUrl: '',
    authTransitioning: false,
    runtimeConfigState: null,
    desktopReleaseStatus: null,
    pendingDesktopEnvironmentSetup: null,
    backendSwitchHint: null,
    runtimeConfigMissing: false,
    showRuntimeConfigSelector: false,
    dependencyHealth: null,
    hasDependencyOutage: false,
    loginScreen: { kind: 'loading' },
    browserSignIn: { attemptId: null, phase: 'idle' },
    refreshLoginMethods: vi.fn(),
    setBooting: vi.fn(),
    setEmail: vi.fn(),
    setPassword: vi.fn(),
    setDesktopSetupAuthorizationToken: vi.fn(),
    setDesktopEnvironmentSetupComplete: vi.fn(),
    setPendingDesktopEnvironmentSetup: vi.fn(),
    setRuntimeConfigSetupName: vi.fn(),
    setRuntimeConfigSetupExternalRestApiBaseUrl: vi.fn(),
    setRuntimeConfigSetupRpcProxyBaseUrl: vi.fn(),
    setStatus: vi.fn(),
    loadSession: vi.fn(),
    handlePasswordLogin: vi.fn(),
    handleSwitchLoginBackend: vi.fn(),
    handleStartDesktopSetup: vi.fn(),
    handleCompleteDesktopSetup: vi.fn(),
    handleSaveRuntimeConfig: vi.fn(),
    handleDeleteRuntimeConfig: vi.fn(),
    handleSelectRuntimeConfig: vi.fn(),
    handleClearRuntimeConfigSelection: vi.fn(),
    handleCancelDesktopEnvironmentSetup: vi.fn(),
    handleConfirmDesktopEnvironmentSetup: vi.fn(),
    handleOpenDesktopRelease: vi.fn(),
    handleLogout: vi.fn(),
    handleStartBrowserSignIn: vi.fn(),
    handleCancelBrowserSignIn: vi.fn(),
  }
}

type Download = Awaited<ReturnType<typeof downloadResult>>
type Pending = {
  uri: string
  finish: (value: Download) => void
  fail: (error: Error) => void
}
const clients: QueryClient[] = []
const titlebars: HTMLElement[] = []
afterEach(() => {
  cleanup()
  clients.splice(0).forEach(client => client.clear())
  titlebars.splice(0).forEach(titlebar => titlebar.remove())
  Reflect.deleteProperty(window, 'clerum')
  vi.unstubAllGlobals()
  fakeMermaid.reset()
  resetGfsMermaidForTests()
})

beforeEach(() => {
  fakeMermaid.reset()
  resetGfsMermaidForTests(() => import('mermaid'))
})

async function previewBytes(text: string, resourceUri = uri) {
  const markdown = text.startsWith('# ') || text.startsWith('```') ? text : '# ' + text
  const data = new TextEncoder().encode(markdown).buffer as ArrayBuffer
  return downloadResult(
    resolvedFile('0123456789abcdef0123456789abcdef', 'report.md', {
      gfsUri: resourceUri,
      bytes: data.byteLength,
    }),
    data
  )
}

function preview() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  clients.push(client)
  const titlebar = document.createElement('div')
  document.body.appendChild(titlebar)
  titlebars.push(titlebar)
  const pending: Pending[] = []
  const commits: number[] = []
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      gfs: {
        downloadPreview: (requestedUri: string) =>
          new Promise<Download>((finish, fail) =>
            pending.push({ uri: requestedUri, finish, fail })
          ),
        resolve: async (requestedUri: string) =>
          resolveResource(
            resolvedFile('0123456789abcdef0123456789abcdef', 'report.md', {
              gfsUri: requestedUri,
              bytes: 64,
            })
          ),
        affordances: async () => affordancesResult(heldAffordances(['read'])),
      },
    },
  })
  function CommittedGeneration({ generation }: { generation: number }) {
    useLayoutEffect(() => {
      commits.push(generation)
    }, [generation])
    return null
  }
  const tree = (generation: number, version: number, resourceUri = uri) => (
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={{ ...authValue(user), sessionGeneration: generation }}>
        <CommittedGeneration generation={generation} />
        <FilePreviewPage
          byteLength={64}
          fileName="report.md"
          fileKind="markdown"
          gfsUri={resourceUri}
          reloadVersion={version}
          titlebarLeadingTarget={titlebar}
        />
      </AuthContext.Provider>
    </QueryClientProvider>
  )
  const view = render(tree(1, 1))
  const scope = gfsSessionScope({
    isAuthenticated: true,
    me: user,
    runtimeConfigState: null,
  })!
  return {
    pending,
    commits,
    refresh: () => fireEvent.click(within(titlebar).getByRole('button', { name: 'Refresh' })),
    view: (generation: number, version: number, resourceUri = uri) =>
      view.rerender(tree(generation, version, resourceUri)),
    access: (generation: number) =>
      client.getQueryData(desktopQueryKeys.gfsAccessState(scope, generation)),
  }
}

const visible = (label: string) => Boolean(screen.queryByRole('heading', { name: label, level: 1 }))
const diagramMarkdown = (label: string) =>
  `# ${label}\n\n\`\`\`mermaid\nflowchart LR\n  ${label} --> Done\n\`\`\`\n`
const shownDiagrams = () =>
  screen
    .queryAllByRole('img', { name: 'Mermaid diagram' })
    .map(image => readDiagramImage(image).source)

function stubResizeObserver() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
}

const authorityError = async () =>
  new Error(
    await resolveDeniedMessage(uri, { code: 'unauthorized', message: 'Session expired' }, 401)
  )

it.each([
  ['success', 'server reload'],
  ['session rejection', 'server reload'],
  ['success', 'manual Refresh'],
  ['session rejection', 'manual Refresh'],
] as const)(
  'ignores a previous-generation %s after direct generation commit during %s',
  async (outcome, source) => {
    const p = preview()
    const initial = await previewBytes('Previously accepted')
    const old = await previewBytes('Obsolete response')
    const current = await previewBytes('Current response')
    const failure = await authorityError()
    await act(async () => p.pending[0]!.finish(initial))
    expect(visible('Previously accepted')).toBe(true)
    const version = source === 'server reload' ? 2 : 1
    if (source === 'server reload') p.view(1, version)
    else p.refresh()
    await waitFor(() => expect(p.pending).toHaveLength(2))
    p.view(2, version)
    expect(p.commits).toEqual([1, 2])
    expect(p.access(2)).toBe('active')
    const oldBytesAtNewCommit = visible('Previously accepted')

    await act(async () => {
      if (outcome === 'success') p.pending[1]!.finish(old)
      else p.pending[1]!.fail(failure)
    })
    const afterObsolete = {
      staleDocument: visible('Obsolete response'),
      access: p.access(2),
    }
    // Collect both assertions even when the baseline cannot start a replacement.
    if (p.pending.length === 3) await act(async () => p.pending[2]!.finish(current))
    expect({
      ...afterObsolete,
      oldBytesAtNewCommit,
      currentRequested: p.pending.length === 3,
      currentVisible: visible('Current response'),
    }).toEqual({
      staleDocument: false,
      oldBytesAtNewCommit: false,
      access: 'active',
      currentRequested: true,
      currentVisible: true,
    })
  }
)

it.each(['success', 'session rejection'] as const)(
  'keeps the current preview when a version reload already overtook an old %s',
  async outcome => {
    const p = preview()
    const current = await previewBytes('Current response')
    const old = await previewBytes('Obsolete response')
    const failure = await authorityError()
    p.view(2, 2)
    await waitFor(() => expect(p.pending).toHaveLength(2))
    expect(p.commits).toEqual([1, 2])
    await act(async () => p.pending[1]!.finish(current))
    expect(visible('Current response')).toBe(true)
    await act(async () => {
      if (outcome === 'success') p.pending[0]!.finish(old)
      else p.pending[0]!.fail(failure)
    })
    expect(visible('Current response')).toBe(true)
    expect(visible('Obsolete response')).toBe(false)
    expect(p.access(2)).toBe('active')
  }
)

it('revokes only the current generation and clears its accepted preview on genuine rejection', async () => {
  const p = preview()
  const current = await previewBytes('Current response')
  const failure = await authorityError()
  p.view(2, 2)
  await act(async () => p.pending[1]!.finish(current))
  expect(visible('Current response')).toBe(true)
  p.view(2, 3)
  await act(async () => p.pending[2]!.fail(failure))
  await screen.findByText('File unavailable')
  expect(p.access(2)).toBe('revoked')
  expect(visible('Current response')).toBe(false)
  expect(p.access(1)).toBe('active')
})

it('drops stale opener input queued before the accepted document commits', async () => {
  stubResizeObserver()
  fakeMermaid.mode = 'immediate'
  const p = preview()
  const markdownA = diagramMarkdown('A')
  const markdownB = diagramMarkdown('B')
  await act(async () => p.pending[0]!.finish(await previewBytes(markdownA)))
  const openerA = await screen.findByRole('button', { name: 'Open Mermaid diagram preview' })
  expect(shownDiagrams()).toEqual(['flowchart LR\n  A --> Done\n'])

  p.view(1, 2)
  await waitFor(() => expect(p.pending).toHaveLength(2))
  const acceptedB = await previewBytes(markdownB)
  await act(async () => {
    p.pending[1]!.finish(acceptedB)
    await Promise.resolve()
    openerA.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })

  expect(
    screen.getByRole('article', { name: 'Markdown preview of report.md' }).textContent
  ).toContain('B')
  expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull()
})

it('starts identical-content recovery closed after a current authority rejection', async () => {
  stubResizeObserver()
  fakeMermaid.mode = 'immediate'
  const markdown = diagramMarkdown('Recovered')
  const pending: Pending[] = []
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      gfs: {
        downloadPreview: (requestedUri: string) =>
          new Promise<Download>((finish, fail) =>
            pending.push({ uri: requestedUri, finish, fail })
          ),
      },
    },
  })
  const element = (contentVersion: number) => (
    <section className="da-gfs-preview-page">
      <div className="da-gfs-preview-content">
        <GfsMarkdownPreviewBody
          byteLength={64}
          contentVersion={contentVersion}
          fileName="report.md"
          gfsUri={uri}
        />
      </div>
    </section>
  )
  const view = render(element(1))
  await act(async () => pending[0]!.finish(await previewBytes(markdown)))
  const opener = await screen.findByRole('button', { name: 'Open Mermaid diagram preview' })
  fireEvent.click(opener)
  expect(screen.getByRole('region', { name: 'Mermaid diagram' })).toBeTruthy()

  view.rerender(element(2))
  await waitFor(() => expect(pending).toHaveLength(2))
  await act(async () => pending[1]!.fail(await authorityError()))
  await screen.findByText(/Session expired/)
  expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull()

  view.rerender(element(3))
  await waitFor(() => expect(pending).toHaveLength(3))
  await act(async () => pending[2]!.finish(await previewBytes(markdown)))
  await screen.findByRole('img', { name: 'Mermaid diagram' })
  expect(visible('Recovered')).toBe(true)
  expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull()
  expect(shownDiagrams()).toEqual(['flowchart LR\n  Recovered --> Done\n'])
})

it('closes the viewer when identical bytes arrive for a different resource URI', async () => {
  stubResizeObserver()
  fakeMermaid.mode = 'immediate'
  const markdown = diagramMarkdown('Same bytes')
  const pending: Pending[] = []
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      gfs: {
        downloadPreview: (requestedUri: string) =>
          new Promise<Download>((finish, fail) =>
            pending.push({ uri: requestedUri, finish, fail })
          ),
      },
    },
  })
  const element = (resourceUri: string) => (
    <section className="da-gfs-preview-page">
      <div className="da-gfs-preview-content">
        <GfsMarkdownPreviewBody
          byteLength={64}
          contentVersion={1}
          fileName="report.md"
          gfsUri={resourceUri}
        />
      </div>
    </section>
  )
  const view = render(element(uri))
  await act(async () => pending[0]!.finish(await previewBytes(markdown, uri)))
  const opener = await screen.findByRole('button', { name: 'Open Mermaid diagram preview' })
  fireEvent.click(opener)
  expect(screen.getByRole('region', { name: 'Mermaid diagram' })).toBeTruthy()

  view.rerender(element(otherUri))
  await waitFor(() => expect(pending).toHaveLength(2))
  expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull()
  await act(async () => pending[1]!.finish(await previewBytes(markdown, otherUri)))
  await screen.findByRole('img', { name: 'Mermaid diagram' })
  expect(visible('Same bytes')).toBe(true)
  expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull()
  expect(shownDiagrams()).toEqual(['flowchart LR\n  Same bytes --> Done\n'])
})

it('keeps deferred A→B→A render results inside their accepted viewer owner', async () => {
  stubResizeObserver()
  fakeMermaid.mode = 'manual'
  const p = preview()
  const markdownA = diagramMarkdown('A')
  const markdownB = diagramMarkdown('B')
  await act(async () => p.pending[0]!.finish(await previewBytes(markdownA)))
  await waitFor(() =>
    expect(fakeMermaid.pending.map(entry => entry.source)).toEqual(['flowchart LR\n  A --> Done\n'])
  )
  await act(async () => fakeMermaid.releaseRender('flowchart LR\n  A --> Done\n'))
  const openerA = await screen.findByRole('button', { name: 'Open Mermaid diagram preview' })
  fireEvent.click(openerA)
  expect(
    readDiagramImage(screen.getByRole('region', { name: 'Mermaid diagram' }).querySelector('img')!)
      .source
  ).toBe('flowchart LR\n  A --> Done\n')

  p.view(1, 2)
  await waitFor(() => expect(p.pending).toHaveLength(2))
  await act(async () => p.pending[1]!.finish(await previewBytes(markdownB)))
  expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull()
  await waitFor(() =>
    expect(fakeMermaid.pending.map(entry => entry.source)).toEqual(['flowchart LR\n  B --> Done\n'])
  )

  p.view(1, 3)
  await waitFor(() => expect(p.pending).toHaveLength(3))
  await act(async () => p.pending[2]!.finish(await previewBytes(markdownA)))
  expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull()
  // B still holds the Mermaid configuration until its native render settles.
  expect(fakeMermaid.pending.map(entry => entry.source)).toEqual(['flowchart LR\n  B --> Done\n'])

  await act(async () => fakeMermaid.releaseRender('flowchart LR\n  B --> Done\n'))
  expect(shownDiagrams()).toEqual([])
  expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull()
  await waitFor(() =>
    expect(fakeMermaid.pending.map(entry => entry.source)).toEqual(['flowchart LR\n  A --> Done\n'])
  )
  await act(async () => fakeMermaid.releaseRender('flowchart LR\n  A --> Done\n'))
  await waitFor(() => expect(shownDiagrams()).toEqual(['flowchart LR\n  A --> Done\n']))
  expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull()
  const currentOpener = screen.getByRole('button', { name: 'Open Mermaid diagram preview' })
  fireEvent.click(currentOpener)
  expect(
    readDiagramImage(screen.getByRole('region', { name: 'Mermaid diagram' }).querySelector('img')!)
      .source
  ).toBe('flowchart LR\n  A --> Done\n')
})

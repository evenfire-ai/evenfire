// @vitest-environment jsdom
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { buildLoadedChatSemanticModels } from '../../../lib/chatMessageSemantics'
import { createHostAuthorityStore } from '../../../lib/hostAuthorityStore'
import { presentationLifetimeFor } from '../../../lib/presentationLifetime'
import type { AgentChatMessage } from '../../../uiTypes'
import { ChatThread } from '../ChatThread'

const navigationValue = { selectedAgent: 'agent-x', handleSelectChatAgent: vi.fn() }
const notificationsValue = { decideApproval: vi.fn(), pushToast: vi.fn() }
const composerStateValue = {
  composerImageAttachments: [] as never[],
  composerReferenceAttachments: [] as never[],
  requestComposerFocus: vi.fn(),
}
const chatListValue = {
  chatList: [] as Array<{ id: string; title: string; updatedAt: number }>,
  chatListLoading: false,
  sessionStateByChatId: {},
}
const actionsValue = {
  chatEndRef: { current: null },
  handleSelectChat: vi.fn(),
  handleRenameChat: vi.fn(),
  captureChatDeleteFence: vi.fn(async () => {
    throw new Error('no delete target')
  }),
  handleDeleteChat: vi.fn(),
}
let activeChatId: string | null = 'chat-1'
const runtimeValue = { cancelTask: vi.fn() }
let messages: AgentChatMessage[] = []
let semanticFailures = new Map<string, { messageId: string; source: string }>()
let lifetimeEpoch = 100
let artifactScope = 'scope-a'
let artifactRevision = 0
let hostAuthority = createHostAuthorityStore()
let hostRevision = 0
const getHostEpoch = (host: string) => hostAuthority.getEpoch(host)
const isScopeCurrent = (scope: string, revision: number, host: string, epoch: number) =>
  artifactScope === scope &&
  artifactRevision === revision &&
  !hostAuthority.isBlocked(host) &&
  hostAuthority.getEpoch(host) === epoch

vi.mock('@contexts/NavigationContext', () => ({
  useNavigationContext: () => navigationValue,
}))
vi.mock('@contexts/NotificationsContext', () => ({
  useNotificationsContext: () => notificationsValue,
}))
vi.mock('@contexts/ChatComposerStateContext', () => ({
  useChatComposerStateContext: () => composerStateValue,
}))
vi.mock('@contexts/ChatListContext', () => ({
  useChatListContext: () => chatListValue,
}))
vi.mock('@contexts/AgentChatActionsContext', () => ({
  useAgentChatActionsContext: () => actionsValue,
}))
vi.mock('@contexts/McpRuntimeContext', () => ({
  useMcpRuntimeContext: () => runtimeValue,
}))
vi.mock('@contexts/ChatThreadStateContext', () => ({
  useChatThreadStateContext: () => ({
    activeMessages: messages,
    groupedMessages: [{ role: 'assistant', items: messages }],
    chatMessagesLoading: false,
    hasOlderMessages: false,
    olderMessagesLoading: false,
    handleLoadOlderMessages: vi.fn(),
    activeChatId,
    activityByMessageId: {},
    progressByMessageId: {},
    localSearchQuery: '',
    localSearchCurrentMatch: null,
    semanticModelsByMessageId: new Map(
      buildLoadedChatSemanticModels(
        messages.filter(message => !semanticFailures.has(message.id))
      ).map(model => [model.messageId, model])
    ),
    semanticFailuresByMessageId: semanticFailures,
    canShowSemanticFailure: (id: string, source: string) =>
      semanticFailures.get(id)?.source === source && !hostAuthority.isBlocked('agent-x'),
    artifactPresentationScope: artifactScope,
    artifactPresentationRevision: artifactRevision,
    hostAuthorityRevision: hostRevision,
    getHostAuthorityEpoch: getHostEpoch,
    isArtifactPresentationScopeCurrent: isScopeCurrent,
  }),
}))
vi.mock('../InFlightAssistantPlaceholder', () => ({ InFlightAssistantPlaceholder: () => null }))
vi.mock('../NudgeArea', () => ({ NudgeArea: () => null }))
vi.mock('../ChatStateBadge', () => ({ ChatStateBadge: () => null }))
const attempts = vi.hoisted(() => vi.fn())
const bodyAttempts = vi.hoisted(() => vi.fn())
vi.mock('react-markdown', () => ({
  default: ({ children }: { children: string }) => {
    attempts(children)
    if (children === 'broken artifact') throw new Error('fixture diagnostic')
    return <p>{children}</p>
  },
}))
vi.mock('hast-util-to-jsx-runtime', async importOriginal => {
  const actual = await importOriginal<typeof import('hast-util-to-jsx-runtime')>()
  return {
    ...actual,
    toJsxRuntime: (...args: Parameters<typeof actual.toJsxRuntime>) => {
      if (JSON.stringify(args[0]).includes('fixture-annotation-failure')) {
        bodyAttempts()
        throw new Error('fixture body exception')
      }
      return actual.toJsxRuntime(...args)
    },
  }
})

beforeEach(() => {
  const lifetime = presentationLifetimeFor(document)
  lifetime.reset()
  lifetimeEpoch += 2
  lifetime.publish(
    { account: 'fixture-account', epoch: lifetimeEpoch, generation: lifetimeEpoch },
    lifetime.capture()
  )
  artifactScope = 'scope-a'
  artifactRevision = 0
  hostAuthority = createHostAuthorityStore()
  hostRevision = 0
})
afterEach(() => {
  cleanup()
  presentationLifetimeFor(document).reset()
  messages = []
  semanticFailures = new Map()
  activeChatId = 'chat-1'
  vi.restoreAllMocks()
})

it('retains the failed open artifact through a sibling message update', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: vi
          .fn()
          .mockResolvedValue({
            artifacts: [{ name: 'report.md', format: 'markdown', sizeBytes: 15 }],
          }),
        downloadArtifact: vi.fn().mockResolvedValue(new TextEncoder().encode('broken artifact')),
      },
    },
  })
  messages = [{ id: 'first-message', role: 'assistant', content: 'report.md', timestamp: 1 }]
  const view = render(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
  )
  const before = attempts.mock.calls.length
  messages = [
    ...messages,
    { id: 'second-message', role: 'assistant', content: 'other response', timestamp: 2 },
  ]
  view.rerender(<ChatThread />)
  expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
  expect(attempts.mock.calls.length).toBe(before)
  expect(screen.getByRole('button', { name: 'Hide report.md' })).toBeTruthy()
})

it('retains a failed open artifact and starts no extra read when same-role history is prepended', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const download = vi.fn().mockResolvedValue(new TextEncoder().encode('broken artifact'))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: vi
          .fn()
          .mockResolvedValue({
            artifacts: [{ name: 'report.md', format: 'markdown', sizeBytes: 15 }],
          }),
        downloadArtifact: download,
      },
    },
  })
  messages = [
    {
      id: 'later-message',
      role: 'assistant',
      content: 'report.md',
      timestamp: 2,
      serverTurnNumber: 5,
    },
  ]
  const view = render(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
  )
  const before = attempts.mock.calls.length
  messages = [
    {
      id: 'earlier-message',
      role: 'assistant',
      content: 'earlier',
      timestamp: 1,
      serverTurnNumber: 4,
    },
    ...messages,
  ]
  view.rerender(<ChatThread />)
  expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
  expect(attempts.mock.calls.length).toBe(before)
  expect(download).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('button', { name: 'Hide report.md' })).toBeTruthy()
})

it('reopens a hidden artifact from the existing cached bytes without another download', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const download = vi.fn().mockResolvedValue(new TextEncoder().encode('broken artifact'))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: vi
          .fn()
          .mockResolvedValue({
            artifacts: [{ name: 'report.md', format: 'markdown', sizeBytes: 15 }],
          }),
        downloadArtifact: download,
      },
    },
  })
  messages = [{ id: 'message', role: 'assistant', content: 'report.md', timestamp: 1 }]
  render(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
  )
  fireEvent.click(screen.getByRole('button', { name: 'Hide report.md' }))
  expect(screen.queryByRole('status')).toBeNull()
  const before = attempts.mock.calls.length
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
  )
  expect(attempts.mock.calls.length).toBeGreaterThan(before)
  expect(download).toHaveBeenCalledTimes(1)
})

it('does not carry an old failed artifact into another conversation with the same message and host', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const download = vi.fn().mockResolvedValue(new TextEncoder().encode('broken artifact'))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: vi
          .fn()
          .mockResolvedValue({
            artifacts: [{ name: 'report.md', format: 'markdown', sizeBytes: 15 }],
          }),
        downloadArtifact: download,
      },
    },
  })
  messages = [{ id: 'same-message', role: 'assistant', content: 'report.md', timestamp: 1 }]
  const view = render(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
  )
  const before = attempts.mock.calls.length
  activeChatId = 'chat-2'
  view.rerender(<ChatThread />)
  expect(screen.queryByRole('status')).toBeNull()
  expect(attempts).toHaveBeenCalledTimes(before)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() => expect(screen.getByRole('status')).toBeTruthy())
  expect(attempts.mock.calls.length).toBeGreaterThan(before)
  expect(download).toHaveBeenCalledTimes(2)
})

it('does not publish an old pending artifact result into a replacement conversation', async () => {
  let resolveOld!: (value: Uint8Array) => void
  const oldDownload = new Promise<Uint8Array>(resolve => {
    resolveOld = resolve
  })
  const download = vi
    .fn()
    .mockImplementationOnce(() => oldDownload)
    .mockResolvedValue(new TextEncoder().encode('new conversation artifact'))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: vi
          .fn()
          .mockResolvedValue({
            artifacts: [{ name: 'report.md', format: 'markdown', sizeBytes: 15 }],
          }),
        downloadArtifact: download,
      },
    },
  })
  messages = [{ id: 'same-message', role: 'assistant', content: 'report.md', timestamp: 1 }]
  const view = render(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  expect(download).toHaveBeenCalledTimes(1)
  activeChatId = 'chat-2'
  view.rerender(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  resolveOld(new TextEncoder().encode('old private artifact'))
  await waitFor(() => expect(screen.queryByText('old private artifact')).toBeNull())
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() => expect(screen.getByText('new conversation artifact')).toBeTruthy())
  expect(screen.queryByText('old private artifact')).toBeNull()
  expect(download).toHaveBeenCalledTimes(2)
})

it('retires protected artifact presentation on a new authenticated lifetime with the same chat and host', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const download = vi
    .fn()
    .mockResolvedValueOnce(new TextEncoder().encode('broken artifact'))
    .mockResolvedValue(new TextEncoder().encode('new lifetime artifact'))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: vi
          .fn()
          .mockResolvedValue({
            artifacts: [{ name: 'report.md', format: 'markdown', sizeBytes: 15 }],
          }),
        downloadArtifact: download,
      },
    },
  })
  messages = [{ id: 'same-message', role: 'assistant', content: 'report.md', timestamp: 1 }]
  render(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
  )
  const lifetime = presentationLifetimeFor(document)
  act(() => {
    lifetime.reset()
    lifetime.publish(
      { account: 'fixture-account', epoch: lifetimeEpoch + 1, generation: lifetimeEpoch + 1 },
      lifetime.capture()
    )
  })
  expect(screen.queryByRole('status')).toBeNull()
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() => expect(screen.getByText('new lifetime artifact')).toBeTruthy())
  expect(download).toHaveBeenCalledTimes(2)
})

it('does not revive a removed message artifact when the same message id is later reused', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const download = vi
    .fn()
    .mockResolvedValueOnce(new TextEncoder().encode('broken artifact'))
    .mockResolvedValue(new TextEncoder().encode('replacement message artifact'))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: vi
          .fn()
          .mockResolvedValue({
            artifacts: [{ name: 'report.md', format: 'markdown', sizeBytes: 15 }],
          }),
        downloadArtifact: download,
      },
    },
  })
  messages = [{ id: 'reused', role: 'assistant', content: 'report.md', timestamp: 1 }]
  const view = render(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() => expect(screen.getByRole('status')).toBeTruthy())
  messages = []
  view.rerender(<ChatThread />)
  messages = [{ id: 'reused', role: 'assistant', content: 'report.md', timestamp: 2 }]
  view.rerender(<ChatThread />)
  expect(screen.queryByRole('status')).toBeNull()
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() => expect(screen.getByText('replacement message artifact')).toBeTruthy())
  expect(download).toHaveBeenCalledTimes(2)
})

it('ignores an old rejected read after a remount and a newer preview request', async () => {
  let rejectOld!: (error: Error) => void
  let resolveNew!: (value: Uint8Array) => void
  const old = new Promise<Uint8Array>((_, reject) => {
    rejectOld = reject
  })
  const next = new Promise<Uint8Array>(resolve => {
    resolveNew = resolve
  })
  const download = vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(next)
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: vi
          .fn()
          .mockResolvedValue({
            artifacts: [{ name: 'report.md', format: 'markdown', sizeBytes: 15 }],
          }),
        downloadArtifact: download,
      },
    },
  })
  messages = [{ id: 'message', role: 'assistant', content: 'report.md', timestamp: 1 }]
  const view = render(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  messages = [...messages, { id: 'sibling', role: 'assistant', content: 'hello', timestamp: 2 }]
  view.rerender(<ChatThread />)
  fireEvent.click(screen.getByRole('button', { name: 'Hide report.md' }))
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  expect(download).toHaveBeenCalledTimes(2)
  await act(async () => {
    rejectOld(new Error('old request failed'))
    await Promise.resolve()
  })
  expect(screen.queryByText('old request failed')).toBeNull()
  await act(async () => {
    resolveNew(new TextEncoder().encode('current artifact'))
    await Promise.resolve()
  })
  await waitFor(() => expect(screen.getByText('current artifact')).toBeTruthy())
})

it('retries an unavailable catalog on a message remount', async () => {
  const list = vi
    .fn()
    .mockRejectedValueOnce(new Error('temporary catalog outage'))
    .mockResolvedValue({ artifacts: [{ name: 'report.md', format: 'markdown', sizeBytes: 15 }] })
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: list,
        downloadArtifact: vi.fn(),
      },
    },
  })
  messages = [{ id: 'message', role: 'assistant', content: 'report.md', timestamp: 1 }]
  const view = render(<ChatThread />)
  await waitFor(() => expect(screen.getByText(/Artifact catalog is unavailable/)).toBeTruthy())
  messages = [...messages, { id: 'sibling', role: 'assistant', content: 'hello', timestamp: 2 }]
  view.rerender(<ChatThread />)
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(screen.queryByText(/Artifact catalog is unavailable/)).toBeNull())
  expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
})

it('retires an artifact removed from a live message before its name returns', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const download = vi
    .fn()
    .mockResolvedValueOnce(new TextEncoder().encode('broken artifact'))
    .mockResolvedValue(new TextEncoder().encode('fresh artifact'))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: vi
          .fn()
          .mockResolvedValue({
            artifacts: [{ name: 'report.md', format: 'markdown', sizeBytes: 15 }],
          }),
        downloadArtifact: download,
      },
    },
  })
  messages = [{ id: 'message', role: 'assistant', content: 'report.md', timestamp: 1 }]
  const view = render(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() => expect(screen.getByRole('status')).toBeTruthy())
  messages = [{ ...messages[0]!, content: 'No artifact now.' }]
  view.rerender(<ChatThread />)
  expect(screen.queryByRole('status')).toBeNull()
  messages = [{ ...messages[0]!, content: 'report.md' }]
  view.rerender(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  expect(screen.queryByRole('status')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() => expect(screen.getByText('fresh artifact')).toBeTruthy())
  expect(download).toHaveBeenCalledTimes(2)
})

it('retains a failed artifact through StrictMode effect replay and a sibling remount', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const download = vi.fn().mockResolvedValue(new TextEncoder().encode('broken artifact'))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: vi
          .fn()
          .mockResolvedValue({
            artifacts: [{ name: 'report.md', format: 'markdown', sizeBytes: 15 }],
          }),
        downloadArtifact: download,
      },
    },
  })
  messages = [{ id: 'message', role: 'assistant', content: 'report.md', timestamp: 1 }]
  const view = render(
    <React.StrictMode>
      <ChatThread />
    </React.StrictMode>
  )
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() => expect(screen.getByRole('status')).toBeTruthy())
  const before = attempts.mock.calls.length
  messages = [...messages, { id: 'sibling', role: 'assistant', content: 'hello', timestamp: 2 }]
  view.rerender(
    <React.StrictMode>
      <ChatThread />
    </React.StrictMode>
  )
  expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
  expect(attempts).toHaveBeenCalledTimes(before)
  expect(download).toHaveBeenCalledTimes(1)
})

it('does not reuse a retained artifact after chat scope changes with the same chat and host', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const download = vi
    .fn()
    .mockResolvedValueOnce(new TextEncoder().encode('broken artifact'))
    .mockResolvedValue(new TextEncoder().encode('new scope artifact'))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: vi
          .fn()
          .mockResolvedValue({
            artifacts: [{ name: 'report.md', format: 'markdown', sizeBytes: 15 }],
          }),
        downloadArtifact: download,
      },
    },
  })
  messages = [{ id: 'message', role: 'assistant', content: 'report.md', timestamp: 1 }]
  const view = render(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() => expect(screen.getByRole('status')).toBeTruthy())
  artifactScope = 'scope-b'
  artifactRevision += 1
  view.rerender(<ChatThread />)
  expect(screen.queryByRole('status')).toBeNull()
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() => expect(screen.getByText('new scope artifact')).toBeTruthy())
  expect(download).toHaveBeenCalledTimes(2)
})

it('fences a retained artifact across an existing host hold and release', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const download = vi
    .fn()
    .mockResolvedValueOnce(new TextEncoder().encode('broken artifact'))
    .mockResolvedValue(new TextEncoder().encode('post-hold artifact'))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: vi
          .fn()
          .mockResolvedValue({
            artifacts: [{ name: 'report.md', format: 'markdown', sizeBytes: 15 }],
          }),
        downloadArtifact: download,
      },
    },
  })
  messages = [{ id: 'message', role: 'assistant', content: 'report.md', timestamp: 1 }]
  const view = render(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() => expect(screen.getByRole('status')).toBeTruthy())
  hostAuthority.hold('agent-x', 'uncertain')
  const heldEpoch = hostAuthority.heldAtEpoch('agent-x')!
  hostRevision += 1
  view.rerender(<ChatThread />)
  expect(screen.queryByRole('status')).toBeNull()
  expect(hostAuthority.release('agent-x', heldEpoch)).toBe(true)
  hostRevision += 1
  view.rerender(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() => expect(screen.getByText('post-hold artifact')).toBeTruthy())
  expect(download).toHaveBeenCalledTimes(2)
})

it('rejects an old artifact completion if the host is held before React renders the hold', async () => {
  let finish!: (value: Uint8Array) => void
  const pending = new Promise<Uint8Array>(resolve => {
    finish = resolve
  })
  const download = vi
    .fn()
    .mockReturnValueOnce(pending)
    .mockResolvedValue(new TextEncoder().encode('current host artifact'))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      rpc: {
        listArtifacts: vi
          .fn()
          .mockResolvedValue({
            artifacts: [{ name: 'report.md', format: 'markdown', sizeBytes: 15 }],
          }),
        downloadArtifact: download,
      },
    },
  })
  messages = [{ id: 'message', role: 'assistant', content: 'report.md', timestamp: 1 }]
  const view = render(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  hostAuthority.hold('agent-x', 'uncertain')
  const heldEpoch = hostAuthority.heldAtEpoch('agent-x')!
  await act(async () => {
    finish(new TextEncoder().encode('obsolete host artifact'))
    await Promise.resolve()
  })
  expect(screen.queryByText('obsolete host artifact')).toBeNull()
  expect(hostAuthority.release('agent-x', heldEpoch)).toBe(true)
  hostRevision += 1
  view.rerender(<ChatThread />)
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Preview report.md' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
  await waitFor(() => expect(screen.getByText('current host artifact')).toBeTruthy())
  expect(download).toHaveBeenCalledTimes(2)
})

it('contains a chat Markdown projection failure without removing its row or siblings', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  messages = [
    {
      id: 'broken-message',
      role: 'assistant',
      content: 'fixture-annotation-failure',
      timestamp: 1,
    },
    { id: 'neighbor', role: 'assistant', content: 'neighbor remains', timestamp: 2 },
  ]
  expect(() => render(<ChatThread />)).not.toThrow()
  expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
  expect(document.getElementById('chat-message-broken-message')).not.toBeNull()
  expect(screen.getByText('neighbor remains')).toBeTruthy()
  expect(screen.getAllByRole('button', { name: 'Copy text' })).toHaveLength(2)
})

it('keeps a semantic-build failure row and its actions while a neighbor remains available', () => {
  messages = [
    { id: 'broken-message', role: 'assistant', content: 'failed semantic source', timestamp: 1 },
    { id: 'neighbor', role: 'assistant', content: 'neighbor remains', timestamp: 2 },
  ]
  semanticFailures = new Map([
    ['broken-message', { messageId: 'broken-message', source: 'failed semantic source' }],
  ])
  render(<ChatThread />)
  expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
  expect(document.getElementById('chat-message-broken-message')).not.toBeNull()
  expect(screen.getByText('neighbor remains')).toBeTruthy()
  expect(screen.getAllByRole('button', { name: 'Copy text' })).toHaveLength(2)
})

it('does not retry a failed chat Markdown body after a sibling remount', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  messages = [
    {
      id: 'broken-message',
      role: 'assistant',
      content: 'fixture-annotation-failure',
      timestamp: 1,
    },
  ]
  const view = render(<ChatThread />)
  expect(screen.getByRole('status')).toBeTruthy()
  const before = bodyAttempts.mock.calls.length
  messages = [
    ...messages,
    { id: 'neighbor', role: 'assistant', content: 'neighbor remains', timestamp: 2 },
  ]
  view.rerender(<ChatThread />)
  expect(screen.getByRole('status')).toBeTruthy()
  expect(bodyAttempts.mock.calls.length).toBe(before)
  expect(screen.getByText('neighbor remains')).toBeTruthy()
})

it('retains a failed chat body through StrictMode replay and a sibling remount', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  messages = [
    {
      id: 'broken-message',
      role: 'assistant',
      content: 'fixture-annotation-failure',
      timestamp: 1,
    },
  ]
  const view = render(
    <React.StrictMode>
      <ChatThread />
    </React.StrictMode>
  )
  expect(screen.getByRole('status')).toBeTruthy()
  const before = bodyAttempts.mock.calls.length
  messages = [
    ...messages,
    { id: 'neighbor', role: 'assistant', content: 'neighbor remains', timestamp: 2 },
  ]
  view.rerender(
    <React.StrictMode>
      <ChatThread />
    </React.StrictMode>
  )
  expect(screen.getByRole('status')).toBeTruthy()
  expect(bodyAttempts.mock.calls.length).toBe(before)
  expect(screen.getByText('neighbor remains')).toBeTruthy()
})

it('renders a changed chat body and permits a new message incarnation after removal', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  messages = [
    { id: 'message', role: 'assistant', content: 'fixture-annotation-failure', timestamp: 1 },
  ]
  const view = render(<ChatThread />)
  expect(screen.getByRole('status')).toBeTruthy()
  messages = [{ ...messages[0]!, content: 'recovered message' }]
  view.rerender(<ChatThread />)
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.getByText('recovered message')).toBeTruthy()
  messages = []
  view.rerender(<ChatThread />)
  const before = bodyAttempts.mock.calls.length
  messages = [
    { id: 'message', role: 'assistant', content: 'fixture-annotation-failure', timestamp: 2 },
  ]
  view.rerender(<ChatThread />)
  expect(screen.getByRole('status')).toBeTruthy()
  expect(bodyAttempts.mock.calls.length).toBeGreaterThan(before)
})

it('retries a formerly failed Markdown source after a committed plain representation', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  messages = [
    { id: 'message', role: 'assistant', content: 'fixture-annotation-failure', timestamp: 1 },
  ]
  const view = render(<ChatThread />)
  expect(screen.getByRole('status')).toBeTruthy()
  messages = [{ ...messages[0]!, role: 'user', content: 'plain message' }]
  view.rerender(<ChatThread />)
  expect(screen.getByText('plain message')).toBeTruthy()
  const before = bodyAttempts.mock.calls.length
  messages = [{ ...messages[0]!, role: 'assistant', content: 'fixture-annotation-failure' }]
  view.rerender(<ChatThread />)
  expect(screen.getByRole('status')).toBeTruthy()
  expect(bodyAttempts.mock.calls.length).toBeGreaterThan(before)
})

it('withholds a failed chat status after its host authority is held', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  messages = [
    { id: 'message', role: 'assistant', content: 'fixture-annotation-failure', timestamp: 1 },
  ]
  const view = render(<ChatThread />)
  expect(screen.getByRole('status')).toBeTruthy()
  hostAuthority.hold('agent-x', 'uncertain')
  hostRevision += 1
  view.rerender(<ChatThread />)
  expect(screen.queryByRole('status')).toBeNull()
})

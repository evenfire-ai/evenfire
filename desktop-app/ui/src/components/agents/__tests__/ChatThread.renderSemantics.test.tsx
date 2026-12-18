// @vitest-environment jsdom
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { buildLoadedChatSemanticModels } from '../../../lib/chatMessageSemantics'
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
  sessionUnion: [],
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
      buildLoadedChatSemanticModels(messages).map(model => [model.messageId, model])
    ),
  }),
}))
vi.mock('../InFlightAssistantPlaceholder', () => ({ InFlightAssistantPlaceholder: () => null }))
vi.mock('../NudgeArea', () => ({ NudgeArea: () => null }))
vi.mock('../ChatStateBadge', () => ({ ChatStateBadge: () => null }))
let artifactMountSequence = 0
vi.mock('@components/MessageArtifactActions', () => ({
  MessageArtifactActions: () => {
    const [mount] = useState(() => ++artifactMountSequence)
    return <span data-testid="artifact-owner">{mount}</span>
  },
}))

afterEach(() => {
  cleanup()
  activeChatId = 'chat-1'
  chatListValue.chatList = []
  messages = []
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ChatThread semantic renderer compatibility', () => {
  it('keeps the compact error preview when local search is closed', () => {
    const content = 'x'.repeat(220)
    messages = [
      {
        id: 'error-1',
        role: 'assistant',
        content,
        timestamp: 1,
        isError: true,
      },
    ]

    const { container } = render(<ChatThread />)

    expect(container.querySelector('.error-bubble-message')?.textContent).toBe(
      `${content.slice(0, 177)}...`
    )
    expect(container.querySelector('.error-bubble-details-text')?.textContent).toBe(content)
  })
})

describe('ChatThread error code labels', () => {
  function renderErrorLabel(errorCode: string, errorProvider?: string) {
    messages = [
      {
        id: `error-${errorCode}`,
        role: 'assistant',
        content: 'The agent stopped.',
        timestamp: 1,
        isError: true,
        errorCode,
        ...(errorProvider ? { errorProvider } : {}),
      },
    ]
    const { container } = render(<ChatThread />)
    const response = screen.getByTestId('agent-response')
    // Liveness witness: the message rendered as an error bubble.
    expect(response.classList.contains('chat-bubble--error')).toBe(true)
    return {
      label: container.querySelector('.error-bubble-label')?.textContent,
      text: response.textContent,
    }
  }

  it('labels a tool-call limit as "Too Many Tool Calls", not "Model Overloaded"', () => {
    const { label, text } = renderErrorLabel('LLM_TOOL_CALL_LIMIT_EXCEEDED')
    expect(label).toBe('Too Many Tool Calls')
    expect(text).not.toContain('Model Overloaded')
  })

  it('appends the provider that raised the tool-call limit to the label', () => {
    const { label } = renderErrorLabel('LLM_TOOL_CALL_LIMIT_EXCEEDED', 'codex-subscription')
    expect(label).toBe('Too Many Tool Calls · CODEX-SUBSCRIPTION')
  })

  // The label is keyed by error code and the provider is appended generically,
  // so a second provider reaching the same code needs no renderer change. This
  // asserts that claim instead of assuming it.
  it('labels the Grok tool-call limit with the same copy and its own provider', () => {
    const { label, text } = renderErrorLabel('LLM_TOOL_CALL_LIMIT_EXCEEDED', 'grok-subscription')
    expect(label).toBe('Too Many Tool Calls · GROK-SUBSCRIPTION')
    expect(text).not.toContain('Model Overloaded')
  })

  // The subscription proxies refuse a tool call whose arguments are not a JSON
  // object with `invalid_tool_arguments`, which the Host maps to this code.
  it('labels an invalid model response as "Invalid Model Response", not a connection error', () => {
    const { label, text } = renderErrorLabel('LLM_INVALID_RESPONSE', 'codex-subscription')
    expect(label).toBe('Invalid Model Response · CODEX-SUBSCRIPTION')
    expect(text).not.toContain('Connection Error')
  })

  it('labels a stream duration cap as "Response Took Too Long", not "Model Overloaded"', () => {
    const { label, text } = renderErrorLabel('LLM_STREAM_DURATION_EXCEEDED', 'grok-subscription')
    expect(label).toBe('Response Took Too Long · GROK-SUBSCRIPTION')
    expect(text).not.toContain('Model Overloaded')
  })

  it('labels a context length error as "Conversation Too Long"', () => {
    expect(renderErrorLabel('LLM_CONTEXT_LENGTH_EXCEEDED').label).toBe('Conversation Too Long')
  })

  it('still labels an overload as "Model Overloaded"', () => {
    expect(renderErrorLabel('LLM_MODEL_OVERLOADED').label).toBe('Model Overloaded')
  })

  // G1-8 (#720): the Host reports a control plane that did not answer with its
  // own code, so the user does not read it as a model or network failure.
  it('labels a control-plane outage as "Control Plane Unavailable"', () => {
    const { label, text } = renderErrorLabel('LLM_CONTROL_PLANE_UNAVAILABLE', 'codex-subscription')
    expect(label).toBe('Control Plane Unavailable · CODEX-SUBSCRIPTION')
    expect(text).not.toContain('Model Overloaded')
    expect(text).not.toContain('Connection Error')
  })

  // Review round 2 L12 (#720): an upstream 4xx is a refusal, not a network
  // failure, so it no longer shares "Connection Error" with LLM_API_CALL_FAILED.
  it('labels an upstream rejection as "Provider Rejected Request"', () => {
    const { label, text } = renderErrorLabel('LLM_UPSTREAM_REJECTED', 'grok-subscription')
    expect(label).toBe('Provider Rejected Request · GROK-SUBSCRIPTION')
    expect(text).not.toContain('Connection Error')
  })

  // #1433: the Host refused the request's text before dispatch; nothing
  // reached the provider, so neither "Connection Error" nor a provider refusal.
  it('labels a request refused for its text as "Invalid Request Text"', () => {
    const { label, text } = renderErrorLabel('LLM_REQUEST_TEXT_REJECTED', 'openai')
    expect(label).toBe('Invalid Request Text · OPENAI')
    expect(text).not.toContain('Connection Error')
  })

  it('keeps the generic "Error" label for an unknown code', () => {
    expect(renderErrorLabel('LLM_SOMETHING_UNMAPPED').label).toBe('Error')
  })
})

it('keeps generated files visible and downloadable on an interrupted error message', () => {
  messages = [
    {
      id: 'interrupted',
      role: 'assistant',
      content: 'Task interrupted',
      timestamp: 1,
      isError: true,
      errorCode: 'TASK_ITERATION_LIMIT',
      attachments: [
        {
          id: 'report',
          type: 'response_file',
          label: 'report.md',
          filename: 'report.md',
          mimeType: 'text/markdown',
          encoding: 'base64',
          dataBase64: 'IyByZXBvcnQ=',
        },
      ],
    },
  ]
  // Only the browser download boundary is replaced in this component test.
  const createObjectURL = vi.fn(() => 'blob:unit-download')
  const revokeObjectURL = vi.fn()
  const NativeURL = URL
  vi.stubGlobal(
    'URL',
    class extends NativeURL {
      static createObjectURL = createObjectURL
      static revokeObjectURL = revokeObjectURL
    }
  )
  const clicked: string[] = []
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement
  ) {
    clicked.push(this.download)
  })
  render(<ChatThread />)
  expect(screen.getByText('Task interrupted', { selector: '.error-bubble-message' })).toBeTruthy()
  expect(screen.getByTestId('agent-response').classList.contains('chat-bubble--error')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Download' }))
  expect(clicked).toEqual(['report.md'])
  expect(createObjectURL).toHaveBeenCalledWith(
    expect.objectContaining({ size: 8, type: 'text/markdown' })
  )
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:unit-download')
  expect(screen.getByTestId('agent-response').classList.contains('chat-bubble--error')).toBe(true)
})

describe('session rename focus', () => {
  it.each(['Enter', 'Escape'])('returns focus to the edited session actions after %s', key => {
    activeChatId = null
    chatListValue.chatList = [
      { id: 'one', title: 'First', updatedAt: 1 },
      { id: 'two', title: 'Second', updatedAt: 2 },
    ]
    render(<ChatThread />)
    fireEvent.click(screen.getByRole('button', { name: 'Session actions for First' }))
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    const input = screen.getByRole('textbox', { name: 'Rename session' })
    expect(document.activeElement).toBe(input)
    fireEvent.keyDown(input, { key })
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Session actions for First' })
    )
  })
})

it('retires artifact presentation ownership when a conversation changes with the same message identity', () => {
  messages = [{ id: 'same-message', role: 'assistant', content: 'report.md', timestamp: 1 }]
  const view = render(<ChatThread />)
  const first = screen.getByTestId('artifact-owner').textContent
  activeChatId = 'chat-2'
  view.rerender(<ChatThread />)
  expect(screen.getByTestId('artifact-owner').textContent).not.toBe(first)
})

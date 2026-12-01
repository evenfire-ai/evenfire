import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, within } from '@testing-library/react'
import type { RenderResult } from '@testing-library/react'
import { SidebarNav } from '@components/SidebarNav'
import type { SidebarNavProps } from '@components/SidebarNav/types'
import type { useAgentChatController } from '../../useAgentChatController'
import { resolveBug341SourceLines } from './bug341SourceMode'

export {
  instrumentLatestAcknowledgmentReact,
  type LatestAcknowledgmentStateObserver,
} from './latestAcknowledgmentTestInstrumentation'

type Controller = ReturnType<typeof useAgentChatController>

export { resolveBug341SourceLines }

export type PublishSidebarContext = (read: () => Record<string, unknown>) => void

export interface LatestAcknowledgmentApp {
  controller: Controller
  nav: RenderResult
  paint(): void
  row(agentRef: string, chatId: string): HTMLElement
  hasUnreadBadge(agentRef: string, chatId: string): boolean
  open(agentRef: string, chatId: string): Promise<void>
}

export function renderLatestAcknowledgmentApp(
  readController: () => Controller,
  selectedAgent: string,
  sidebarContext: PublishSidebarContext,
  props: SidebarNavProps
): LatestAcknowledgmentApp {
  let selection: Promise<void> | undefined
  sidebarContext(() => ({
    ...readController(),
    selectedAgent,
    handleSelectChatAgent: (agentRef: string, item: { chatId: string }) => {
      selection = readController().switchToChat(agentRef, item.chatId)
    },
  }))
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const nav = render(<SidebarNav {...props} />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  })
  const row = (agentRef: string, chatId: string) => {
    const element = nav.container.querySelector<HTMLElement>(
      '[data-testid="latest-session-row"][data-agent-ref="' +
        agentRef +
        '"][data-chat-id="' +
        chatId +
        '"]'
    )
    if (!element) throw new Error(`Missing Latest row for ${agentRef}/${chatId}`)
    return element
  }
  return {
    controller: readController(),
    nav,
    paint: () => nav.rerender(<SidebarNav {...props} />),
    row,
    hasUnreadBadge: (agentRef, chatId) =>
      within(row(agentRef, chatId)).queryByRole('status', { name: 'Completed, unread' }) !== null,
    open: async (agentRef, chatId) => {
      nav.rerender(<SidebarNav {...props} />)
      selection = undefined
      fireEvent.click(within(row(agentRef, chatId)).getByRole('button', { name: /^Open / }))
      if (!selection) throw new Error('Opening the Latest row did not select a chat')
      await act(async () => selection)
    },
  }
}

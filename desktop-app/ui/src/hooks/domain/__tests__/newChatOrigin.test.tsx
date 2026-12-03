// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { renderController } from './__fixtures__/controllerHarness'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

let clerum: MockClerum
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

beforeEach(() => {
  clerum = installMockClerum()
})

afterEach(() => {
  uninstallMockClerum()
})

describe('New chat origin', () => {
  it('stores the chat created by New chat as started on this device', async () => {
    const controller = renderController({ navItem: 'chat', loadMenuData: false })
    await waitFor(() => expect(controller.result.current.chatListLoading).toBe(false))

    await act(async () => {
      await controller.result.current.handleCreateChat()
    })

    const chatId = controller.result.current.activeChatId
    expect(chatId).toBeTruthy()
    const entry = (await clerum.readIndex('agent-x')).chats.find(chat => chat.id === chatId)
    expect(entry?.origin).toBe('local')
  })
})

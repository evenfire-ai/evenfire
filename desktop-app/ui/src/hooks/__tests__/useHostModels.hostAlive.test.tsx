// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HostWakeProvider } from '@contexts/HostWakeContext'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { createHostWakeStore } from '@lib/hostWakeStore'
import { resetHostModelSelectionStore } from '../../lib/hostModelSelectionStore'
import { ipcHttpError } from '../domain/__tests__/__fixtures__/ipcErrors'
import type { HostModelsResult } from '../useChatStore'
import { useHostModels } from '../useHostModels'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AGENT = 'agent-x'

afterEach(() => {
  cleanup()
  delete (window as { clerum?: unknown }).clerum
  resetHostModelSelectionStore()
  vi.restoreAllMocks()
})

async function setup() {
  // rpc-proxy's answer to the chat-less read (no wake scope) of a host it
  // cannot reach, through the real RpcProxyClient.
  const unreachable = await ipcHttpError('rpc:getHostModels', 502, 'Bad Gateway', {
    error: 'Upstream host unavailable',
  })
  const getHostModels = vi.fn(
    async (_agentRef: string, _chatId: string): Promise<HostModelsResult | null> => {
      throw unreachable
    }
  )
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    writable: true,
    value: { rpc: { getHostModels, setHostModel: vi.fn() } },
  })
  const store = createHostWakeStore({
    wakeHost: vi.fn(),
    getHostStatus: vi.fn(),
    isHostAccessBlocked: () => false,
  })
  // The composer and its model chip both read the chat-less entry.
  const rendered = renderHook(
    () => ({ composer: useHostModels(AGENT, ''), chip: useHostModels(AGENT, '') }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <HostWakeProvider store={store}>{children}</HostWakeProvider>
      ),
    }
  )
  const proveAlive = (times: number) =>
    act(() => {
      for (let i = 0; i < times; i += 1) store.noteHostAlive(AGENT, store.scopeGeneration())
    })
  const settled = () =>
    waitFor(() => {
      expect(rendered.result.current.composer.loading).toBe(false)
      expect(rendered.result.current.composer.state).toBe('error')
    })
  return { getHostModels, store, rendered, proveAlive, settled }
}

describe('useHostModels · re-read of a failed list on a proof of life', () => {
  it('with /models failing on a live host, a failure buys one re-read however many proofs of life follow', async () => {
    const { getHostModels, store, rendered, proveAlive, settled } = await setup()
    await settled()
    expect(getHostModels).toHaveBeenCalledTimes(1)

    // Proofs of life keep arriving (activity events, reads, probes), each
    // after the previous read settled.
    for (let i = 0; i < 20; i += 1) {
      proveAlive(1)
      await settled()
    }
    expect(getHostModels).toHaveBeenCalledTimes(2)

    // A read that fails for another reason (the window focus refresh) arms
    // one more re-read.
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    await settled()
    expect(getHostModels).toHaveBeenCalledTimes(3)
    for (let i = 0; i < 20; i += 1) {
      proveAlive(1)
      await settled()
    }
    expect(getHostModels).toHaveBeenCalledTimes(4)
    expect(getHostModels.mock.calls.every(([, chatId]) => chatId === '')).toBe(true)
    rendered.unmount()
    store.dispose()
  })

  it('the first proof of life after the host comes back loads the list (M4 recovery)', async () => {
    const { getHostModels, store, rendered, proveAlive, settled } = await setup()
    await settled()
    getHostModels.mockResolvedValue({
      provider: 'claude',
      hostDefault: 'claude-opus-4-8',
      sessionModel: null,
      degraded: false,
      models: [{ name: 'claude-opus-4-8' }],
    })
    proveAlive(5)
    await waitFor(() => expect(rendered.result.current.composer.state).toBe('ready'))
    expect(getHostModels).toHaveBeenCalledTimes(2)
    proveAlive(5)
    expect(getHostModels).toHaveBeenCalledTimes(2)
    rendered.unmount()
    store.dispose()
  })
})

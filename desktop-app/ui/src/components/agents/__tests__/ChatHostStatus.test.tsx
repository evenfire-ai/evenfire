// @vitest-environment jsdom
/**
 * C4 UI: the wake banner and the offline indicator above the composer, read
 * from the REAL host wake store (driven to each phase through its own
 * `requestWake`). Asserts what the user sees and can press (T4).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type AgentChatActionsContextValue,
  AgentChatActionsProvider,
} from '@contexts/AgentChatActionsContext'
import { HostWakeProvider } from '@contexts/HostWakeContext'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ipcWakeAnswer } from '@hooks/domain/__tests__/__fixtures__/ipcErrors'
import { type HostWakeStore, createHostWakeStore } from '@lib/hostWakeStore'
import type { WakeHostResult } from '../../../../../src/types'
import { ChatHostStatus } from '../ChatHostStatus'

const AGENT = 'agent-x'

function storeAnswering(answer: WakeHostResult): HostWakeStore {
  return createHostWakeStore({
    wakeHost: async () => answer,
    getHostStatus: async () => {
      throw new Error('502 Bad Gateway')
    },
    isHostAccessBlocked: () => false,
  })
}

function renderStatus(store: HostWakeStore, props: { syncing?: boolean; offline?: boolean } = {}) {
  const retry = vi.fn(async () => undefined)
  const actions = { handleRetryActiveChatWake: retry } as unknown as AgentChatActionsContextValue
  const view = render(
    <AgentChatActionsProvider value={actions}>
      <HostWakeProvider store={store}>
        <ChatHostStatus
          agentRef={AGENT}
          syncing={props.syncing ?? false}
          offline={props.offline ?? false}
        />
      </HostWakeProvider>
    </AgentChatActionsProvider>
  )
  return { retry, view }
}

let store: HostWakeStore | null = null

afterEach(() => {
  cleanup()
  store?.dispose()
  store = null
})

describe('ChatHostStatus', () => {
  it('shows nothing for an idle host with a synced chat', async () => {
    store = storeAnswering(await ipcWakeAnswer('not-stateless'))
    renderStatus(store)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('waking: the banner hides only the Offline variant; Syncing stays', async () => {
    store = storeAnswering(await ipcWakeAnswer('wake-requested'))
    await act(async () => {
      await store!.requestWake(AGENT, { reason: 'intent' })
    })
    const { view } = renderStatus(store, { offline: true, syncing: true })
    expect(screen.getByText('Waking up the agent…')).toBeTruthy()
    expect(screen.queryByText('Offline — showing cached chat')).toBeNull()
    expect(screen.getByText('Syncing…')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    view.unmount()
  })

  it('failed: Retry on the banner, disabled while syncing', async () => {
    store = storeAnswering({ status: 'unavailable', ageMs: 0, reason: 'timeout' })
    await act(async () => {
      await store!.requestWake(AGENT, { reason: 'availability' })
    })
    const syncing = renderStatus(store, { offline: true, syncing: true })
    expect(screen.getByText('Could not wake the agent')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Retry' }) as HTMLButtonElement).disabled).toBe(true)
    syncing.view.unmount()

    const settled = renderStatus(store, { offline: true })
    const retry = screen.getByRole('button', { name: 'Retry' }) as HTMLButtonElement
    expect(retry.disabled).toBe(false)
    fireEvent.click(retry)
    expect(settled.retry).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['the failed banner', 'availability', 'Could not wake the agent'],
    ['the offline indicator', null, 'Offline — showing cached chat'],
  ] as const)(
    'Retry on %s waits for its own wake and reconcile, showing Retrying…',
    async (_surface, failWith, text) => {
      store = storeAnswering(
        failWith
          ? { status: 'unavailable', ageMs: 0, reason: 'timeout' }
          : await ipcWakeAnswer('not-stateless')
      )
      if (failWith) {
        await act(async () => {
          await store!.requestWake(AGENT, { reason: failWith })
        })
      }
      const { retry } = renderStatus(store, { offline: true })
      let finish!: () => void
      retry.mockImplementationOnce(
        () =>
          new Promise<undefined>(resolve => {
            finish = () => resolve(undefined)
          })
      )
      expect(screen.getByText(text)).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      const busy = screen.getByRole('button', { name: 'Retrying…' }) as HTMLButtonElement
      expect(busy.disabled).toBe(true)
      fireEvent.click(busy)
      expect(retry).toHaveBeenCalledTimes(1)

      await act(async () => {
        finish()
      })
      expect((screen.getByRole('button', { name: 'Retry' }) as HTMLButtonElement).disabled).toBe(
        false
      )
    }
  )

  it('a proof of life turns the failed banner into the offline indicator with Retry', async () => {
    store = storeAnswering({ status: 'unavailable', ageMs: 0, reason: 'timeout' })
    await act(async () => {
      await store!.requestWake(AGENT, { reason: 'availability' })
    })
    const { retry } = renderStatus(store, { offline: true })
    expect(screen.getByText('Could not wake the agent')).toBeTruthy()
    act(() => {
      store!.noteHostAlive(AGENT, store!.scopeGeneration())
    })
    expect(screen.queryByText('Could not wake the agent')).toBeNull()
    expect(screen.getByText('Offline — showing cached chat')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it('idle + offline: the indicator offers Retry, disabled while syncing', async () => {
    store = storeAnswering(await ipcWakeAnswer('not-stateless'))
    renderStatus(store, { offline: true, syncing: true })
    expect(screen.getByText('Offline — showing cached chat')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Retry' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

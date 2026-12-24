import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import EditCommunicationChannelPage from '../../app/communication-channels/[name]/edit/page'
import type { CommunicationChannelItem } from '../../lib/communicationChannels'
import { CommunicationChannelsContent } from '../CommunicationChannelsContent'
import { ToastProvider } from '../Toast'

// `lib/api` is real here and only `fetch` is stubbed: whether a read after a
// write shares the status poll's in-flight request is decided inside `apiGet`.

const navigation = vi.hoisted(() => ({ push: vi.fn() }))

vi.mock('next/navigation', () => ({
  useParams: () => ({ name: 'telegram-alerts' }),
  useRouter: () => navigation,
}))

vi.mock('@components/AuthGate', () => ({
  AuthGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('@components/DashboardLayout', () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

const LIST_PATH = '/control-api/api/v1/admin/communication-channels'
const CHANNEL_PATH = `${LIST_PATH}/telegram-alerts`
const POLL_INTERVAL_MS = 10_000

type Read = { answer: (body: unknown) => void; signal: AbortSignal }

/** Every channel or list GET, in order. Each one waits until the test answers it. */
let reads: Read[]
let writes: string[]

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function channel(name: string, botHandle = '@ops_bot'): CommunicationChannelItem {
  return {
    metadata: { name, namespace: 'channels' },
    spec: {
      access: { users: [], teams: [] },
      hostRef: 'agent-a',
      credentialsSecretRef: { name: `cc-${name}-credentials` },
      telegramSettings: { botHandle },
    },
  } as CommunicationChannelItem
}

/** Drains the promise chain of a request without real timers. */
async function flush() {
  for (let i = 0; i < 30; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => {
      await Promise.resolve()
    })
  }
}

async function tick() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
  })
  await flush()
}

async function answer(index: number, body: unknown) {
  reads[index].answer(body)
  await flush()
}

beforeEach(() => {
  vi.useFakeTimers()
  reads = []
  writes = []
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input).split('?')[0]
      const method = init.method ?? 'GET'
      if (method !== 'GET') {
        writes.push(`${method} ${path}`)
        return Promise.resolve(json({}))
      }
      if (path === LIST_PATH || path === CHANNEL_PATH) {
        return new Promise<Response>((resolve, reject) => {
          const signal = init.signal as AbortSignal
          signal.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError'))
          )
          reads.push({ answer: body => resolve(json(body)), signal })
        })
      }
      if (path === `${CHANNEL_PATH}/credentials`) {
        return Promise.resolve(json({ keys: ['telegram-bot-token'] }))
      }
      if (path.endsWith('/admin/hosts')) {
        return Promise.resolve(json({ items: [{ metadata: { name: 'agent-a' } }] }))
      }
      return Promise.resolve(json({ items: [] }))
    })
  )
})

afterEach(async () => {
  cleanup()
  // `apiGet` keeps its in-flight reads per module: leave none to the next test.
  reads.forEach(read => read.answer({}))
  await flush()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('communication channels list: status poll and other reads', () => {
  async function renderList() {
    const view = render(
      <ToastProvider>
        <CommunicationChannelsContent provider="telegram" />
      </ToastProvider>
    )
    await flush()
    await answer(0, { items: [channel('deleted-channel'), channel('kept-channel')] })
    expect(screen.getByText('deleted-channel')).toBeVisible()
    return view
  }

  it('the reload after a delete sends its own read while a poll is pending', async () => {
    await renderList()
    await tick()
    expect(reads).toHaveLength(2)

    fireEvent.click(screen.getAllByRole('button', { name: /actions/i })[0])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await flush()

    expect(writes).toEqual([`DELETE ${LIST_PATH}/deleted-channel`])
    expect(reads).toHaveLength(3)
    await answer(2, { items: [channel('kept-channel')] })
    expect(screen.queryByText('deleted-channel')).not.toBeInTheDocument()

    // The poll read the list before the delete.
    await answer(1, { items: [channel('deleted-channel'), channel('kept-channel')] })
    expect(screen.getByText('kept-channel')).toBeVisible()
    expect(screen.queryByText('deleted-channel')).not.toBeInTheDocument()
  })

  it('a tick during the reload after a delete does not discard its answer', async () => {
    await renderList()
    fireEvent.click(screen.getAllByRole('button', { name: /actions/i })[0])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await flush()
    expect(reads).toHaveLength(2)

    await tick()
    await answer(1, { items: [channel('kept-channel')] })
    expect(screen.getByText('kept-channel')).toBeVisible()
    expect(screen.queryByText('deleted-channel')).not.toBeInTheDocument()

    // The poll goes on after the reload.
    await tick()
    expect(reads).toHaveLength(3)
  })

  it('a tick during the first load does not discard its answer', async () => {
    render(
      <ToastProvider>
        <CommunicationChannelsContent provider="telegram" />
      </ToastProvider>
    )
    await flush()
    expect(reads).toHaveLength(1)
    await tick()
    await answer(0, { items: [channel('kept-channel')] })
    expect(screen.getByText('kept-channel')).toBeVisible()
  })

  it('a tick sends no read while the previous poll is pending, and the next one does', async () => {
    await renderList()
    await tick()
    expect(reads).toHaveLength(2)
    await tick()
    expect(reads).toHaveLength(2)

    await answer(1, { items: [channel('kept-channel')] })
    expect(screen.queryByText('deleted-channel')).not.toBeInTheDocument()
    await tick()
    expect(reads).toHaveLength(3)
  })

  it('leaving the page aborts a pending poll', async () => {
    const view = await renderList()
    await tick()
    expect(reads).toHaveLength(2)
    expect(reads[1].signal.aborted).toBe(false)

    view.unmount()
    expect(reads[1].signal.aborted).toBe(true)
    await tick()
    expect(reads).toHaveLength(2)
  })
})

describe('edit communication channel: status poll and other reads', () => {
  async function renderEditor() {
    const view = render(
      <ToastProvider>
        <EditCommunicationChannelPage />
      </ToastProvider>
    )
    await flush()
    await answer(0, { item: channel('telegram-alerts') })
    fireEvent.click(screen.getByRole('button', { name: /Provider/ }))
    expect(screen.getByLabelText(/Telegram bot handle/)).toHaveValue('@ops_bot')
    return view
  }

  it('the read after a save sends its own request while a poll is pending', async () => {
    await renderEditor()
    await tick()
    expect(reads).toHaveLength(2)

    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), {
      target: { value: '@new_bot' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await flush()

    expect(writes).toEqual([`PUT ${CHANNEL_PATH}`])
    expect(reads).toHaveLength(3)
    // Save reads the channel back twice: after the settings, and at the end.
    await answer(2, { item: channel('telegram-alerts', '@stored_bot') })
    expect(reads).toHaveLength(4)
    await answer(3, { item: channel('telegram-alerts', '@stored_bot') })
    expect(screen.getByLabelText(/Telegram bot handle/)).toHaveValue('@stored_bot')

    // The poll read the channel before the save.
    await answer(1, { item: channel('telegram-alerts') })
    expect(screen.getByLabelText(/Telegram bot handle/)).toHaveValue('@stored_bot')
  })

  it('a poll with newer settings does not move the base that a save sends', async () => {
    await renderEditor()
    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), {
      target: { value: '@new_bot' },
    })
    await tick()
    await answer(1, {
      item: {
        ...channel('telegram-alerts', '@other_bot'),
        status: {
          conditions: [{ type: 'SecretResolved', status: 'True', reason: 'SecretFound' }],
        },
      },
    })
    // Witness: the page took the status of that poll.
    expect(screen.getByText('Credentials ready')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await flush()

    expect(writes).toEqual([`PUT ${CHANNEL_PATH}`])
    const put = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'PUT')!
    const body = JSON.parse(String(put[1]!.body))
    expect(body.spec.telegramSettings.botHandle).toBe('@new_bot')
    expect(body.settingsBase).toEqual({ telegramSettings: { botHandle: '@ops_bot' } })
  })

  it('a tick during the page load does not discard its credentials status', async () => {
    render(
      <ToastProvider>
        <EditCommunicationChannelPage />
      </ToastProvider>
    )
    await flush()
    expect(reads).toHaveLength(1)
    await tick()
    await answer(0, {
      item: {
        ...channel('telegram-alerts'),
        status: {
          conditions: [{ type: 'SecretResolved', status: 'True', reason: 'SecretFound' }],
        },
      },
    })
    // The poll that the tick sent is still pending.
    expect(reads).toHaveLength(2)
    expect(screen.getByText('Credentials ready')).toBeVisible()
  })

  it('a tick sends no read while the previous poll is pending, and the next one does', async () => {
    await renderEditor()
    await tick()
    expect(reads).toHaveLength(2)
    await tick()
    expect(reads).toHaveLength(2)

    await answer(1, { item: channel('telegram-alerts') })
    await tick()
    expect(reads).toHaveLength(3)
  })

  it('leaving the page aborts a pending poll', async () => {
    const view = await renderEditor()
    await tick()
    expect(reads).toHaveLength(2)
    expect(reads[1].signal.aborted).toBe(false)

    view.unmount()
    expect(reads[1].signal.aborted).toBe(true)
    await tick()
    expect(reads).toHaveLength(2)
  })
})

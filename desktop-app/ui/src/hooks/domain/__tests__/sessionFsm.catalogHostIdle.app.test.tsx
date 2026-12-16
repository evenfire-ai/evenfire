// @vitest-environment jsdom
/**
 * Opening a chat whose badge only the session catalog raised, through the REAL
 * app controller: the catalog rows cross the contract the Host's outbox uses
 * (`suspendedHostRow`, `dbRow`), the feeds publish them, and the reconcile
 * reads the Host through the real `settle`/`settleIdle`. The observables are
 * the badge, the Host reads a `system:resume` causes, and the approve RPC an
 * OAuth completion fires.
 *
 * Time: only `Date` is faked, so the catalog's outbox grace moves with
 * `advance()` while promises and `waitFor` run for real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, waitFor } from '@testing-library/react'
import { dbRow, suspendedHostRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { SessionMessagesResult } from '../../../../../src/types'
import {
  type AppControllerClerumHandle,
  type RenderAppControllerResult,
  extendMockClerumForAppController,
  renderAppController,
} from './__fixtures__/appControllerHarness'
import { serverSessionMessages } from './__fixtures__/catalogFixtures'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AGENT = 'agent-a'
const X = 'monday'
const BOOT = Date.parse('2026-05-04T09:00:00Z')
const ROW_AT = Date.parse('2026-05-04T08:00:00Z')
const SLOW = { timeout: 5000 } as const
const key = (chatId: string) => `${AGENT}::${chatId}`

let clerum: MockClerum
let handle: AppControllerClerumHandle
let app: RenderAppControllerResult | null = null
let resumeListeners: Array<() => void> = []

beforeEach(() => {
  vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(BOOT)
  clerum = installMockClerum()
  resumeListeners = []
  const bridge = clerum as unknown as { system?: Record<string, unknown> }
  bridge.system = {
    ...(bridge.system ?? {}),
    onResume: vi.fn((callback: () => void) => {
      resumeListeners.push(callback)
      return () => undefined
    }),
  }
})

afterEach(() => {
  app?.unmount()
  app = null
  vi.restoreAllMocks()
  vi.useRealTimers()
  uninstallMockClerum()
})

async function settle(times = 3) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await Promise.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

async function boot() {
  handle = extendMockClerumForAppController(clerum, { agentNames: [AGENT] })
  app = renderAppController()
  const current = () => app!.result.current
  await waitFor(() => expect(current().booting).toBe(false), SLOW)
  await waitFor(() => expect(current().isAuthenticated).toBe(true), SLOW)
  await waitFor(() => expect(current().initialExperienceLoading).toBe(false), SLOW)
  await waitFor(() => expect(handle.onMcpOauthCompleted).toHaveBeenCalled(), SLOW)
}

const badge = (chatId: string) => app!.result.current.sessionStateByChatKey[key(chatId)]?.state
const readsOf = (chatId: string) =>
  clerum.rpc.loadSessionMessages.mock.calls.filter(call => call[2] === chatId).length
const approveMock = () =>
  (clerum.rpc as unknown as { approveToolCall: ReturnType<typeof vi.fn> }).approveToolCall
const approves = () => approveMock().mock.calls.map(call => `${call[1]}/${call[2]}`)

/** The Host answers every read of `c1` with `answer`, and `idle` for the rest. */
function hostAnswers(answer: Partial<SessionMessagesResult>) {
  clerum.rpc.loadSessionMessages.mockImplementation(
    async (_host: unknown, _agent: unknown, chatId: string) =>
      chatId === 'c1'
        ? serverSessionMessages(AGENT, 'c1', answer)
        : serverSessionMessages(AGENT, chatId, { state: 'idle' })
  )
}

async function open(chatId: string) {
  const before = readsOf(chatId)
  act(() => {
    app!.result.current.handleSelectChatAgent(AGENT, { chatId })
  })
  await waitFor(() => expect(readsOf(chatId)).toBeGreaterThan(before), SLOW)
  await waitFor(() => expect(app!.result.current.activeChatId).toBe(chatId), SLOW)
  await settle()
}

async function completeOauth(server: string) {
  act(() => {
    handle.emitMcpOauthCompleted({ mcpServerName: server })
  })
  await settle()
}

/** Leaves `c1` for `c2`, then fires `system:resume` a minute later; the Host reads of `c1` it caused. */
async function resumeReadsOfC1() {
  await open('c2')
  vi.setSystemTime(Date.now() + 60_000)
  const before = readsOf('c1')
  // c2 is followed here, so its own resume read marks when c1's would have landed.
  const c2Before = readsOf('c2')
  act(() => {
    for (const callback of resumeListeners) callback()
  })
  await settle(4)
  return { c1: readsOf('c1') - before, c2: readsOf('c2') - c2Before }
}

const connectRow = () =>
  suspendedHostRow(AGENT, 'c1', ROW_AT, {
    activeTaskId: 't1',
    pendingConnect: { mcpServerName: X, requestId: 'r1' },
  })
const sideRow = () => dbRow(AGENT, 'c2', ROW_AT - 1000, { state: 'idle' })

describe('1876-R3-H2 on the catalog source: the Host read decides a catalog badge', () => {
  it.each([
    ['awaiting_approval', () => suspendedHostRow(AGENT, 'c1', ROW_AT, { activeTaskId: 't1' })],
    ['processing', () => dbRow(AGENT, 'c1', ROW_AT, { state: 'processing', activeTaskId: 't1' })],
  ] as const)(
    'S-18-a7: a %s badge the catalog published goes idle once the Host says idle',
    async (state, row) => {
      clerum.catalogServer.setRows([row(), sideRow()])
      hostAnswers({ state: 'idle' })
      await boot()
      await waitFor(() => expect(badge('c1')).toBe(state), SLOW)
      await open('c1')
      await waitFor(() => expect(badge('c1') ?? 'idle').toBe('idle'), SLOW)
    }
  )

  it('S-18-a6: once lowered, a resume after leaving the chat does not read its Host', async () => {
    clerum.catalogServer.setRows([
      suspendedHostRow(AGENT, 'c1', ROW_AT, { activeTaskId: 't1' }),
      sideRow(),
    ])
    hostAnswers({ state: 'idle' })
    await boot()
    await waitFor(() => expect(badge('c1')).toBe('awaiting_approval'), SLOW)
    await open('c1')
    await waitFor(() => expect(badge('c1') ?? 'idle').toBe('idle'), SLOW)
    const reads = await resumeReadsOfC1()
    expect(reads.c1).toBe(0)
  })

  it('S-18-a3: the Host idle drops the connect the catalog named, so the OAuth resumes nothing', async () => {
    clerum.catalogServer.setRows([connectRow(), sideRow()])
    hostAnswers({ state: 'idle' })
    await boot()
    await waitFor(() => expect(badge('c1')).toBe('awaiting_approval'), SLOW)
    await open('c1')
    await waitFor(() => expect(badge('c1') ?? 'idle').toBe('idle'), SLOW)
    await completeOauth(X)
    expect(approves()).toEqual([])
  })

  it('S-18-a9: a live read of the same task without a descriptor keeps the connect: the OAuth resumes it', async () => {
    clerum.catalogServer.setRows([connectRow(), sideRow()])
    hostAnswers({ state: 'awaiting_approval', activeTaskId: 't1' })
    await boot()
    await waitFor(() => expect(badge('c1')).toBe('awaiting_approval'), SLOW)
    await open('c1')
    expect(badge('c1')).toBe('awaiting_approval')
    await completeOauth(X)
    await waitFor(() => expect(approves()).toEqual(['t1/r1']), SLOW)
  })

  it.each([
    ['awaiting_approval without a task', { state: 'awaiting_approval' }],
    ['no state', { state: undefined }],
  ] as const)(
    'S-18-a10b: Host %s leaves the badge and its connect to the catalog: the OAuth resumes it',
    async (_label, answer) => {
      clerum.catalogServer.setRows([connectRow(), sideRow()])
      hostAnswers(answer as Partial<SessionMessagesResult>)
      await boot()
      await waitFor(() => expect(badge('c1')).toBe('awaiting_approval'), SLOW)
      await open('c1')
      expect(badge('c1')).toBe('awaiting_approval')
      await completeOauth(X)
      await waitFor(() => expect(approves()).toEqual(['t1/r1']), SLOW)
    }
  )
})

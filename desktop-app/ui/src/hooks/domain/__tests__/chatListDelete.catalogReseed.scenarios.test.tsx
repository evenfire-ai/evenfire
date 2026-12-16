// @vitest-environment jsdom
/**
 * Deleting a chat while the session catalog still lists it, through the REAL
 * app controller: the `chat:delete` IPC is held, so the feeds' pages, an OAuth
 * completion or the chat's own reconcile land inside it. Catalog rows cross
 * the outbox contract (`suspendedHostRow`, `dbRow`). The observables are the
 * chat's badge, the approve RPC an OAuth completion fires, and whether the
 * chat's task stream is still followed.
 *
 * Time: only `Date` is faked, so the feeds' head cooldown moves with
 * `advance()` while promises run for real.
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
import { deferred, serverSessionMessages } from './__fixtures__/catalogFixtures'
import { type MockClerum, installMockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AGENT = 'agent-a'
const X = 'monday'
const BOOT = Date.parse('2026-05-04T09:00:00Z')
const ROW_AT = Date.parse('2026-05-04T08:00:00Z')
/** Past the feeds' 30 s head cooldown. */
const PAST_HEAD_COOLDOWN_MS = 31_000
const SLOW = { timeout: 5000 } as const
const KEY = `${AGENT}::c1`

let clerum: MockClerum
let handle: AppControllerClerumHandle
let app: RenderAppControllerResult | null = null

beforeEach(() => {
  vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(BOOT)
  clerum = installMockClerum()
})

afterEach(() => {
  app?.unmount()
  app = null
  vi.restoreAllMocks()
  vi.useRealTimers()
  uninstallMockClerum()
})

async function settle(times = 2) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await Promise.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

const current = () => app!.result.current

async function boot(agentNames = [AGENT]) {
  handle = extendMockClerumForAppController(clerum, { agentNames })
  app = renderAppController()
  await waitFor(() => expect(current().booting).toBe(false), SLOW)
  await waitFor(() => expect(current().isAuthenticated).toBe(true), SLOW)
  await waitFor(() => expect(current().initialExperienceLoading).toBe(false), SLOW)
  await waitFor(() => expect(handle.onMcpOauthCompleted).toHaveBeenCalled(), SLOW)
}

const badge = () => current().sessionStateByChatKey[KEY]?.state
const approveMock = () =>
  (clerum.rpc as unknown as { approveToolCall: ReturnType<typeof vi.fn> }).approveToolCall
const approves = () => approveMock().mock.calls.map(call => `${call[1]}/${call[2]}`)

async function nextHead() {
  const before = clerum.catalogServer.calls.length
  vi.setSystemTime(Date.now() + PAST_HEAD_COOLDOWN_MS)
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
  await waitFor(() => expect(clerum.catalogServer.calls.length).toBeGreaterThan(before), SLOW)
  await waitFor(() => expect(clerum.catalogServer.pending()).toHaveLength(0), SLOW)
  await settle()
}

async function completeOauth() {
  act(() => {
    handle.emitMcpOauthCompleted({ mcpServerName: X })
  })
  await settle()
}

/** Starts deleting c1 with its `chat:delete` held; `finish` lets storage answer. */
async function heldDelete(answer: 'ok' | 'fail' = 'ok') {
  const held = deferred<void>()
  const store = clerum.chat.delete.getMockImplementation()!
  clerum.chat.delete.mockImplementationOnce(async (...args: unknown[]) => {
    await held.promise
    if (answer === 'fail') throw new Error('chat store unavailable')
    return (store as (...a: unknown[]) => unknown)(...args)
  })
  const deletion = await current().captureChatDeleteFence(AGENT)
  let outcome: unknown
  let deleting: Promise<unknown> = Promise.resolve()
  act(() => {
    deleting = current()
      .handleDeleteChatForAgent(AGENT, 'c1', deletion)
      .then(result => {
        outcome = result
      })
  })
  await settle()
  return {
    async finish() {
      await act(async () => {
        held.resolve()
        await deleting
      })
      await settle()
      return outcome
    },
  }
}

const connectRow = () =>
  suspendedHostRow(AGENT, 'c1', ROW_AT, {
    activeTaskId: 't1',
    pendingConnect: { mcpServerName: X, requestId: 'r1' },
  })

describe('1899-R3-L3: the catalog does not re-seed a deleted chat (C18-3)', () => {
  it('S-18-g1: a page inside the delete re-seeds nothing: no badge, and the OAuth resumes nothing', async () => {
    clerum.catalogServer.setRows([connectRow()])
    await boot()
    await waitFor(() => expect(badge()).toBe('awaiting_approval'), SLOW)
    const deleting = await heldDelete()
    await nextHead()
    expect(await deleting.finish()).toBe('deleted')
    expect(badge()).toBeUndefined()
    await completeOauth()
    expect(approves()).toEqual([])
    // The catalog still lists it (the outbox lags): the next head adds nothing.
    await nextHead()
    expect(badge()).toBeUndefined()
  })

  it('S-18-g1 (γ10): an OAuth completion inside the delete leaves no target once it resolves', async () => {
    clerum.catalogServer.setRows([connectRow()])
    await boot()
    await waitFor(() => expect(badge()).toBe('awaiting_approval'), SLOW)
    approveMock().mockResolvedValue(undefined)
    const deleting = await heldDelete()
    await completeOauth()
    await nextHead()
    expect(await deleting.finish()).toBe('deleted')
    const sentInsideTheDelete = approves().length
    expect(badge()).toBeUndefined()
    await completeOauth()
    expect(approves()).toHaveLength(sentInsideTheDelete)
  })

  it('S-18-g2: the selected agent feed re-seeds nothing either (a processing row)', async () => {
    clerum.catalogServer.setRows([
      dbRow(AGENT, 'c1', ROW_AT, { state: 'processing', activeTaskId: 't1' }),
      dbRow(AGENT, 'c2', ROW_AT + 1000, { state: 'idle' }),
    ])
    await boot()
    await waitFor(() => expect(badge()).toBe('processing'), SLOW)
    act(() => {
      current().handleSelectChatAgent(AGENT, { chatId: 'c2' })
    })
    await waitFor(() => expect(current().activeChatId).toBe('c2'), SLOW)
    await settle()
    const deleting = await heldDelete()
    await nextHead()
    expect(await deleting.finish()).toBe('deleted')
    expect(badge()).toBeUndefined()
  })

  it('S-18-g3: a failed delete keeps the chat the catalog seeds again', async () => {
    clerum.catalogServer.setRows([connectRow()])
    await boot()
    await waitFor(() => expect(badge()).toBe('awaiting_approval'), SLOW)
    const deleting = await heldDelete('fail')
    await nextHead()
    expect(await deleting.finish()).not.toBe('deleted')
    expect(badge()).toBe('awaiting_approval')
    approveMock().mockResolvedValue(undefined)
    await completeOauth()
    await waitFor(() => expect(approves()).toEqual(['t1/r1']), SLOW)
  })

  it.each(['inside the delete', 'after the delete'] as const)(
    'S-18-g6: the chat’s own reconcile answering %s leaves no entry and no followed stream',
    async when => {
      clerum.catalogServer.setRows([
        connectRow(),
        dbRow(AGENT, 'c2', ROW_AT - 1000, { state: 'idle' }),
      ])
      const read = deferred<SessionMessagesResult>()
      clerum.rpc.loadSessionMessages.mockImplementation(
        async (_host: unknown, _agent: unknown, chatId: string) =>
          chatId === 'c1' ? read.promise : serverSessionMessages(AGENT, chatId, { state: 'idle' })
      )
      await boot()
      await waitFor(() => expect(badge()).toBe('awaiting_approval'), SLOW)
      act(() => {
        current().handleSelectChatAgent(AGENT, { chatId: 'c1' })
      })
      await waitFor(
        () =>
          expect(clerum.rpc.loadSessionMessages.mock.calls.some(call => call[2] === 'c1')).toBe(
            true
          ),
        SLOW
      )
      const hostAnswer = await serverSessionMessages(AGENT, 'c1', {
        state: 'awaiting_approval',
        activeTaskId: 't1',
        pendingApproval: {
          requestId: 'r1',
          displayName: 'monday tool',
          reason: 'connect_required',
          mcpServerName: X,
        },
      })
      const deleting = await heldDelete()
      if (when === 'inside the delete') {
        await act(async () => {
          read.resolve(hostAnswer)
        })
        await settle(3)
        expect(await deleting.finish()).toBe('deleted')
      } else {
        expect(await deleting.finish()).toBe('deleted')
        await act(async () => {
          read.resolve(hostAnswer)
        })
        await settle(3)
      }
      expect(badge()).toBeUndefined()
      expect(clerum.hasProgressHandler('t1')).toBe(false)
      approveMock().mockResolvedValue(undefined)
      await completeOauth()
      expect(approves()).toEqual([])
    }
  )
})

/**
 * The same delete with surfaces #1900 adds: the All sessions table's own feed
 * and a team switch, each landing inside the held `chat:delete`.
 */
describe('1900-R3-L2: neither the sessions table nor a new team re-seeds a deleted chat (C18-3)', () => {
  const OTHER = 'agent-b'

  it.each([
    { filter: AGENT, feed: `agent ${AGENT}` },
    { filter: null, feed: 'all' },
  ] as const)(
    'S-18-g4: the table feed ($feed) mounted inside the delete re-seeds nothing',
    async ({ filter }) => {
      clerum.catalogServer.setRows([
        connectRow(),
        dbRow(OTHER, 'c2', ROW_AT + 1000, { state: 'idle' }),
      ])
      await boot([AGENT, OTHER])
      await waitFor(() => expect(badge()).toBe('awaiting_approval'), SLOW)
      // The table filters by an agent other than the selected one.
      act(() => {
        current().handleSelectChatAgent(OTHER, { chatId: 'c2' })
      })
      await waitFor(() => expect(current().activeChatId).toBe('c2'), SLOW)
      await settle()
      const deleting = await heldDelete()
      clerum.catalogServer.holdCalls(true)
      // Past the head cooldown: the `all` feed the sidebar already mounted asks too.
      vi.setSystemTime(Date.now() + PAST_HEAD_COOLDOWN_MS)
      const before = clerum.catalogServer.calls.length
      let unmountTable = () => {}
      act(() => {
        unmountTable = current().mountSessionsTableFeed(filter)
      })
      await waitFor(() => expect(clerum.catalogServer.pending().length).toBeGreaterThan(0), SLOW)
      const sent = clerum.catalogServer.calls.slice(before)
      const tablePages = sent.filter(call => (call.query.agent ?? null) === filter)
      expect(tablePages.length).toBeGreaterThan(0)
      await act(async () => {
        tablePages.forEach(call => call.release())
      })
      await settle()
      // The hole is reached: the table's page re-seeded the chat inside the delete.
      expect(badge()).toBe('awaiting_approval')
      clerum.catalogServer.holdCalls(false)
      expect(await deleting.finish()).toBe('deleted')
      await act(async () => {
        sent.filter(call => !call.settled).forEach(call => call.release())
      })
      await settle()
      expect(badge()).toBeUndefined()
      approveMock().mockResolvedValue(undefined)
      await completeOauth()
      expect(approves()).toEqual([])
      act(() => unmountTable())
    }
  )

  it('S-18-g5: a team switch inside the delete leaves no entry in the new scope', async () => {
    clerum.catalogServer.setRows([connectRow()])
    await boot()
    await waitFor(() => expect(badge()).toBe('awaiting_approval'), SLOW)
    const deleting = await heldDelete()
    // The new team's catalog lists the session too (a shared session): its
    // head lands inside the delete on a store the switch has already reset.
    await act(async () => {
      await current().handleEnsureTeamContext({ teamId: 'team-2' })
    })
    await nextHead()
    // The hole is reached: the new scope's page re-seeded the chat inside the delete.
    expect(badge()).toBe('awaiting_approval')
    expect(await deleting.finish()).toBe('deleted')
    expect(badge()).toBeUndefined()
    approveMock().mockResolvedValue(undefined)
    await completeOauth()
    expect(approves()).toEqual([])
    // The next head of the new scope still lists it: the mask keeps it out.
    await nextHead()
    expect(badge()).toBeUndefined()
  })
})

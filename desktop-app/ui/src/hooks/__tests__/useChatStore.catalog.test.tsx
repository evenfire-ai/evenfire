// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { parseSessionCatalogPage } from '@clerum/session-catalog-contract'
import { dbRow, pageOf } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { CatalogSessionsPage } from '../../../../src/types'
import { nextCatalogSequence, useChatStore } from '../useChatStore'

/** A page as `catalog:listSessions` resolves it: the producer's page, parsed by main. */
function mainPage(rows: Parameters<typeof pageOf>[0]): CatalogSessionsPage {
  const parsed = parseSessionCatalogPage(pageOf(rows))
  if (!parsed.ok) throw new Error(`fixture page did not parse: ${parsed.reason}`)
  return parsed.nextCursor === undefined
    ? { items: parsed.items }
    : { items: parsed.items, nextCursor: parsed.nextCursor }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

function installClerum(value: Record<string, unknown>) {
  Object.defineProperty(window, 'clerum', { configurable: true, value })
}

afterEach(() => {
  vi.restoreAllMocks()
  delete (window as { clerum?: unknown }).clerum
})

describe('useChatStore catalog reads', () => {
  it('sends every call and orders pages by when they were requested, not answered', async () => {
    const first = deferred<CatalogSessionsPage>()
    const second = deferred<CatalogSessionsPage>()
    const listSessions = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    installClerum({ catalog: { listSessions } })
    const { result } = renderHook(() => useChatStore())

    const query = { agent: 'agent-a', limit: 50 }
    const pendingFirst = result.current.listCatalogSessions(query)
    const pendingSecond = result.current.listCatalogSessions(query)
    // A rename settling while both pages fly is newer than both.
    const settledAfterBoth = nextCatalogSequence()
    const page = mainPage([dbRow('agent-a', 'chat-1', Date.parse('2026-11-30T10:00:00Z'))])
    second.resolve(page)
    first.resolve(page)
    const [answeredLast, answeredFirst] = await Promise.all([pendingFirst, pendingSecond])

    expect(listSessions).toHaveBeenCalledTimes(2)
    expect(listSessions).toHaveBeenNthCalledWith(1, query)
    expect(answeredLast.items).toEqual(page.items)
    expect(answeredLast.issueSeq).toBeLessThan(answeredFirst.issueSeq)
    expect(answeredFirst.issueSeq).toBeLessThan(settledAfterBoth)
  })

  it('passes the hide batch and the tombstone listing through to main', async () => {
    const hideResult = { status: 'ok', hidden: 1, rejected: [] }
    const listing = { tombstones: [{ agent: 'agent-a', chatId: 'chat-1' }], failedAgents: [] }
    const hideSessions = vi.fn(async () => hideResult)
    const listTombstones = vi.fn(async () => listing)
    installClerum({ catalog: { hideSessions }, chat: { listTombstones } })
    const { result } = renderHook(() => useChatStore())
    const scope = { environmentKey: 'env', userId: 'user-a', teamId: null }
    const items = [{ agent: 'agent-a', chatId: 'chat-1' }]

    await expect(result.current.hideCatalogSessions(scope, items)).resolves.toBe(hideResult)
    await expect(result.current.listTombstones()).resolves.toBe(listing)
    expect(hideSessions).toHaveBeenCalledWith(scope, items)
  })

  it('forwards the creation options', async () => {
    const create = vi.fn(async () => ({}))
    installClerum({ chat: { create } })
    const { result } = renderHook(() => useChatStore())

    await result.current.createChat('agent-a', 'chat-1', { origin: 'local' })

    expect(create).toHaveBeenCalledWith('agent-a', 'chat-1', { origin: 'local' })
  })
})

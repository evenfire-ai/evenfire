import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AppService } from '../appService.js'
import {
  __setChatStoreBaseDirForTests,
  bindChatStoreForUser,
  requireChatStore,
  unbindChatStore,
} from '../chatStoreBinding.js'

/**
 * The session catalog and tombstone channels joined end to end: the renderer calls the real
 * preload member, its `ipcRenderer.invoke` is routed into the real main handler, and the test
 * reads what reached `AppService` (faked) or the real chat store over a temp dir. The handler
 * tests alone call main with a payload written by hand, so a preload that renames a channel or
 * stops sending one of its keys stays green there while every call fails in the app.
 */

type Handler = (event: unknown, payload?: unknown) => Promise<unknown>

const electron = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(),
}))

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: vi.fn(() => []) },
  Notification: vi.fn(),
  app: { on: vi.fn(), getPath: vi.fn(), getVersion: vi.fn() },
  clipboard: { writeText: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: Handler) => {
      electron.handlers.set(channel, handler)
    }),
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: { invoke: electron.invoke, on: vi.fn(), off: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
}))
vi.mock('../appService.js', () => ({ AppService: class {} }))

const trusted = { senderFrame: { url: 'file:///app/index.html' } }
const SCOPE = { environmentKey: 'test-env', userId: 'user-a', teamId: 'team-a' }

const service = {
  listCatalogSessions: vi.fn(),
  hideCatalogSessions: vi.fn(),
}

let base: string
let clerum: Pick<typeof window.clerum, 'chat' | 'catalog'>

beforeAll(async () => {
  vi.stubEnv('EVENFIRE_RENDERER_URL', '')
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'preload-session-catalog-'))
  __setChatStoreBaseDirForTests(base)
  const { registerIpcHandlers } = await import('../ipc.js')
  registerIpcHandlers(service as unknown as AppService, async () => 0)

  electron.invoke.mockImplementation((channel: string, payload?: unknown) => {
    const registered = electron.handlers.get(channel)
    if (!registered) throw new Error(`${channel} handler was not registered`)
    return registered(trusted, payload)
  })
  await import('../preload.js')
  const exposed = electron.exposeInMainWorld.mock.calls.find(([name]) => name === 'clerum')?.[1]
  if (!exposed?.chat || !exposed?.catalog) throw new Error('preload exposed no clerum.chat/catalog')
  clerum = exposed
})

afterEach(() => {
  for (const method of Object.values(service)) method.mockReset()
  unbindChatStore()
})

afterAll(async () => {
  __setChatStoreBaseDirForTests(null)
  await fs.rm(base, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

describe('session catalog preload members reach the main handlers', () => {
  // AppService's answer is opaque to both IPC sides, so an identity sentinel is enough to
  // show the preload hands main's result back.
  it('catalog.listSessions carries the query to AppService.listCatalogSessions', async () => {
    const page = { sentinel: 'catalog-page' }
    service.listCatalogSessions.mockResolvedValue(page)

    await expect(
      clerum.catalog.listSessions({ agent: 'agent-a', limit: 20, cursor: 'next' })
    ).resolves.toBe(page)
    await clerum.catalog.listSessions()

    expect(service.listCatalogSessions.mock.calls).toEqual([
      [{ agent: 'agent-a', limit: 20, cursor: 'next' }],
      [{}],
    ])
  })

  it('catalog.hideSessions carries scope and items to AppService.hideCatalogSessions', async () => {
    const outcome = { sentinel: 'hide-outcome' }
    service.hideCatalogSessions.mockResolvedValue(outcome)
    const items = [{ agent: 'agent-a', chatId: 'chat-1' }]

    await expect(clerum.catalog.hideSessions(SCOPE, items)).resolves.toBe(outcome)

    expect(service.hideCatalogSessions.mock.calls).toEqual([[SCOPE, items]])
  })

  it('chat tombstone members list, acknowledge and stop listing a deleted chat', async () => {
    await bindChatStoreForUser('user-a', 'test-env', { teamId: 'team-a' })
    const store = requireChatStore()
    await store.createChat('agent-a', 'chat-1')
    await store.deleteChat('agent-a', 'chat-1', SCOPE)

    await expect(clerum.chat.listTombstones()).resolves.toEqual({
      tombstones: [{ agent: 'agent-a', chatId: 'chat-1' }],
      failedAgents: [],
    })
    await expect(clerum.chat.listUnackedTombstones(SCOPE)).resolves.toEqual([
      { agent: 'agent-a', chatId: 'chat-1' },
    ])

    await clerum.chat.ackTombstones(SCOPE, [
      { agent: 'agent-a', chatId: 'chat-1', rejectedCode: 'invalid_item' },
    ])

    await expect(clerum.chat.listUnackedTombstones(SCOPE)).resolves.toEqual([])
  })

  it('chat.markServerAcknowledged records the mark in the bound store', async () => {
    await bindChatStoreForUser('user-a', 'test-env', { teamId: 'team-a' })
    const store = requireChatStore()
    await store.createChat('agent-a', 'chat-acked', { origin: 'local' })

    await clerum.chat.markServerAcknowledged(SCOPE, [{ agent: 'agent-a', chatId: 'chat-acked' }])

    const entry = (await store.getIndex('agent-a')).chats.find(chat => chat.id === 'chat-acked')
    expect(entry?.serverAcknowledged).toBe(true)
  })

  it('chat.markServerAcknowledged refuses a batch larger than the hide batch', async () => {
    await bindChatStoreForUser('user-a', 'test-env', { teamId: 'team-a' })
    const marks = Array.from({ length: 101 }, (_, i) => ({ agent: 'agent-a', chatId: `c-${i}` }))

    await expect(clerum.chat.markServerAcknowledged(SCOPE, marks)).rejects.toThrow(
      'Invalid server acknowledgements'
    )
  })
})

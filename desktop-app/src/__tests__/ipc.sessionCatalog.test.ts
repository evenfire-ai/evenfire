/**
 * The session catalog IPC surface: query sanitizer, hide batch and tombstone
 * handlers. AppService is faked; the chat store is the real one over a temp dir.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { httpErrorStatus, isInvalidSessionsCursorError } from '../../ui/src/lib/format.js'
import type { AppService } from '../appService.js'
import {
  __setChatStoreBaseDirForTests,
  bindChatStoreForUser,
  requireChatStore,
  unbindChatStore,
} from '../chatStoreBinding.js'

type Handler = (event: unknown, payload?: unknown) => Promise<unknown>

const electron = vi.hoisted(() => ({ handlers: new Map<string, Handler>() }))

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: vi.fn(() => []) },
  Notification: vi.fn(),
  app: { on: vi.fn(), getPath: vi.fn(), getVersion: vi.fn() },
  clipboard: { writeText: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: Handler) => {
      electron.handlers.set(channel, handler)
    }),
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
}))
vi.mock('../appService.js', () => ({ AppService: class {} }))

const service = {
  listCatalogSessions: vi.fn(async () => ({ items: [] })),
  hideCatalogSessions: vi.fn(async () => ({ status: 'ok', hidden: 0, rejected: [] })),
}
const trusted = { senderFrame: { url: 'file:///app/index.html' } }
const SCOPE = { environmentKey: 'test-env', userId: 'user-a', teamId: 'team-a' }

let base: string

function handler(channel: string): Handler {
  const registered = electron.handlers.get(channel)
  if (!registered) throw new Error(`no IPC handler registered for ${channel}`)
  return registered
}

/** What `ipcRenderer.invoke` rejects with when a main handler throws. */
async function invokeFromRenderer(channel: string, payload: unknown): Promise<Error> {
  try {
    await handler(channel)(trusted, payload)
  } catch (error) {
    return new Error(`Error invoking remote method '${channel}': ${String(error)}`)
  }
  throw new Error('expected the handler to reject')
}

beforeAll(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'ipc-session-catalog-'))
  __setChatStoreBaseDirForTests(base)
  const { registerIpcHandlers } = await import('../ipc.js')
  registerIpcHandlers(service as unknown as AppService, async () => 0)
})

afterEach(() => {
  service.listCatalogSessions.mockClear()
  service.hideCatalogSessions.mockClear()
  unbindChatStore()
})

afterAll(async () => {
  __setChatStoreBaseDirForTests(null)
  await fs.rm(base, { recursive: true, force: true })
})

describe('catalog:listSessions', () => {
  it('forwards a valid query, clamping the limit to the catalog maximum', async () => {
    const cursor = 'c'.repeat(2048)
    await handler('catalog:listSessions')(trusted, {
      query: { agent: 'agent-a', limit: 500, cursor },
    })
    expect(service.listCatalogSessions).toHaveBeenCalledWith({
      agent: 'agent-a',
      limit: 100,
      cursor,
    })
  })

  // Same rule control-api applies to the query; the rpc sessions rule stops at 200.
  it('accepts a Host reference longer than the rpc sessions rule allows', async () => {
    const agent = `a-${'b'.repeat(250)}c`
    expect(agent.length).toBe(253)
    await handler('catalog:listSessions')(trusted, { query: { agent } })
    expect(service.listCatalogSessions).toHaveBeenCalledWith({ agent })
  })

  it.each([['Agent_A'], ['agent:a'], ['agent.a'], [`a${'b'.repeat(253)}`], [7]])(
    'refuses the agent %j',
    async agent => {
      const error = await invokeFromRenderer('catalog:listSessions', { query: { agent } })
      expect(error.message).toMatch(/Invalid session agent$/)
      expect(service.listCatalogSessions).not.toHaveBeenCalled()
    }
  )

  // S-119b [main]: the sanitizer's refusal reaches the renderer as a terminal
  // cursor (no HTTP status, the fixed text), which is how the cursor-terminal
  // classifier of the list reads a cursor error without a status.
  it.each([['x'.repeat(2049)], [42]])(
    'refuses the cursor %# as a terminal cursor',
    async cursor => {
      const error = await invokeFromRenderer('catalog:listSessions', { query: { cursor } })

      expect(httpErrorStatus(error)).toBeUndefined()
      expect(isInvalidSessionsCursorError(error)).toBe(true)
      expect(service.listCatalogSessions).not.toHaveBeenCalled()
    }
  )

  it('refuses a limit below one', async () => {
    const error = await invokeFromRenderer('catalog:listSessions', { query: { limit: 0 } })
    expect(error.message).toMatch(/Invalid sessions limit$/)
  })
})

describe('catalog:hideSessions', () => {
  it('forwards the batch with the sanitized scope', async () => {
    const items = [{ agent: 'agent-a', chatId: 'chat-1' }]
    await handler('catalog:hideSessions')(trusted, { scope: SCOPE, items })
    expect(service.hideCatalogSessions).toHaveBeenCalledWith(SCOPE, items)
  })

  it.each([
    [{ scope: SCOPE, items: 'nope' }, 'Invalid session catalog hide batch'],
    [
      { scope: SCOPE, items: Array.from({ length: 101 }, () => ({})) },
      'Invalid session catalog hide batch',
    ],
    [{ scope: { userId: 'user-a' }, items: [] }, 'Invalid chat deletion authority scope'],
  ])('refuses %#', async (payload, message) => {
    const error = await invokeFromRenderer('catalog:hideSessions', payload)
    expect(error.message).toContain(message)
    expect(service.hideCatalogSessions).not.toHaveBeenCalled()
  })
})

describe('chat tombstone channels', () => {
  it('lists, acknowledges and stops listing the bound user’s deleted chats', async () => {
    await bindChatStoreForUser('user-a', 'test-env', { teamId: 'team-a' })
    const store = requireChatStore()
    await store.createChat('agent-a', 'chat-1')
    await store.deleteChat('agent-a', 'chat-1', SCOPE)

    // A scope sent by the renderer is ignored by the listing.
    await expect(
      handler('chat:listTombstones')(trusted, { scope: { ...SCOPE, userId: 'user-b' } })
    ).resolves.toEqual({ tombstones: [{ agent: 'agent-a', chatId: 'chat-1' }], failedAgents: [] })
    await expect(handler('chat:listUnackedTombstones')(trusted, { scope: SCOPE })).resolves.toEqual(
      [{ agent: 'agent-a', chatId: 'chat-1' }]
    )

    await handler('chat:ackTombstones')(trusted, {
      scope: SCOPE,
      acks: [{ agent: 'agent-a', chatId: 'chat-1', rejectedCode: 'invalid_item' }],
    })

    await expect(handler('chat:listUnackedTombstones')(trusted, { scope: SCOPE })).resolves.toEqual(
      []
    )
  })

  // A corrupt index can hold a tombstone with an empty chat id. The ack channel
  // refuses an empty id for the whole batch, so listing it would block every
  // other owed hide on every pass.
  it('acknowledges the rest of the listed batch when the index holds an empty chat id', async () => {
    await bindChatStoreForUser('user-a', 'test-env', { teamId: 'team-a' })
    const store = requireChatStore()
    for (const chatId of ['chat-1', 'chat-2']) {
      await store.createChat('agent-b', chatId)
      await store.deleteChat('agent-b', chatId, SCOPE)
    }
    const indexFile = path.join(base, 'test-env', 'user-a', 'agent-b', 'index.json')
    const index = JSON.parse(await fs.readFile(indexFile, 'utf-8'))
    index.deletedChatTombstones.find(
      (tombstone: { chatId: string }) => tombstone.chatId === 'chat-1'
    ).chatId = ''
    await fs.writeFile(indexFile, JSON.stringify(index))

    try {
      const listed = await handler('chat:listUnackedTombstones')(trusted, { scope: SCOPE })
      await handler('chat:ackTombstones')(trusted, { scope: SCOPE, acks: listed })

      await expect(
        handler('chat:listUnackedTombstones')(trusted, { scope: SCOPE })
      ).resolves.toEqual([])
    } finally {
      // The temp base is shared by the whole file: leave no agent behind for other tests.
      await fs.rm(path.dirname(indexFile), { recursive: true, force: true })
    }
  })

  it.each([
    [{ scope: SCOPE, acks: [{ agent: 'agent-a', chatId: 'c', rejectedCode: 'nope' }] }],
    [{ scope: SCOPE, acks: [{ agent: '', chatId: 'c' }] }],
    [{ scope: SCOPE, acks: [{ agent: 123, chatId: 'c' }] }],
    [{ scope: SCOPE, acks: [{ agent: 'agent-a', chatId: 456 }] }],
    [{ scope: SCOPE, acks: [{ agent: 'a'.repeat(254), chatId: 'c' }] }],
    [{ scope: SCOPE, acks: [{ agent: 'agent-a', chatId: 'c'.repeat(257) }] }],
    [{ scope: SCOPE, acks: [{ agent: 'agent-a', chatId: '😀'.repeat(257) }] }],
    [{ scope: SCOPE, acks: {} }],
  ])('refuses malformed acknowledgements %#', async payload => {
    await bindChatStoreForUser('user-a', 'test-env', { teamId: 'team-a' })
    const error = await invokeFromRenderer('chat:ackTombstones', payload)
    expect(error.message).toContain('Invalid tombstone acknowledgements')
  })

  // Acks name the keys main listed, untouched: an `invalid_item` agent is no Host
  // reference, and a value is neither trimmed nor coerced.
  it('passes bounded strings through unchanged, Host reference or not', async () => {
    await bindChatStoreForUser('user-a', 'test-env', { teamId: 'team-a' })
    const store = requireChatStore()
    const ack = vi.spyOn(store, 'ackTombstones').mockResolvedValue(undefined)
    const acks = [
      { agent: 'Legacy_Agent', chatId: ' padded ', rejectedCode: 'invalid_item' },
      { agent: 'a'.repeat(253), chatId: 'c'.repeat(256) },
      { agent: 'agent-a', chatId: '😀'.repeat(256) },
    ]

    await handler('chat:ackTombstones')(trusted, { scope: SCOPE, acks })

    expect(ack).toHaveBeenCalledWith(SCOPE, acks)
  })
})

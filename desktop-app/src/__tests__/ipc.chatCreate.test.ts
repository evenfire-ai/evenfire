/**
 * `chat:create` options from the renderer: what main accepts, normalizes and
 * refuses. AppService is faked; the chat store is the real one over a temp dir.
 */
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

const trusted = { senderFrame: { url: 'file:///app/index.html' } }

let base: string

function handler(channel: string): Handler {
  const registered = electron.handlers.get(channel)
  if (!registered) throw new Error(`no IPC handler registered for ${channel}`)
  return registered
}

beforeAll(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'ipc-chat-create-'))
  __setChatStoreBaseDirForTests(base)
  const { registerIpcHandlers } = await import('../ipc.js')
  registerIpcHandlers({} as unknown as AppService, async () => 0)
})

afterEach(() => {
  unbindChatStore()
})

afterAll(async () => {
  __setChatStoreBaseDirForTests(null)
  await fs.rm(base, { recursive: true, force: true })
})

describe('chat:create', () => {
  it('creates the entry with the sanitized options', async () => {
    await bindChatStoreForUser('user-a', 'test-env', { teamId: 'team-a' })

    await handler('chat:create')(trusted, {
      agentRef: 'agent-a',
      chatId: 'chat-1',
      options: { title: '  Plan  ', updatedAt: '2026-11-29T08:15:00Z', origin: 'local' },
    })

    const [entry] = (await requireChatStore().getIndex('agent-a')).chats
    expect(entry).toMatchObject({
      id: 'chat-1',
      title: 'Plan',
      updatedAt: '2026-11-29T08:15:00.000Z',
      origin: 'local',
    })
  })

  it('accepts an instant with an offset and normalizes it to UTC', async () => {
    await bindChatStoreForUser('user-a', 'test-env', { teamId: 'team-a' })

    await handler('chat:create')(trusted, {
      agentRef: 'agent-a',
      chatId: 'chat-offset',
      options: { updatedAt: '2026-11-29T10:15:00.123456+02:00' },
    })

    const entry = (await requireChatStore().getIndex('agent-a')).chats.find(
      chat => chat.id === 'chat-offset'
    )
    expect(entry?.updatedAt).toBe('2026-11-29T08:15:00.123Z')
  })

  it('creates a plain entry without options', async () => {
    await bindChatStoreForUser('user-a', 'test-env', { teamId: 'team-a' })

    await handler('chat:create')(trusted, { agentRef: 'agent-a', chatId: 'chat-2' })

    const entry = (await requireChatStore().getIndex('agent-a')).chats.find(
      chat => chat.id === 'chat-2'
    )
    expect(entry).toMatchObject({ id: 'chat-2', title: 'New Chat' })
    expect(entry).not.toHaveProperty('origin')
  })

  it.each([
    [{ origin: 'imported' }, 'Invalid chat origin'],
    [{ updatedAt: 'yesterday' }, 'Invalid chat updatedAt'],
    [{ updatedAt: 1_700_000_000_000 }, 'Invalid chat updatedAt'],
    [{ updatedAt: '1' }, 'Invalid chat updatedAt'],
    [{ updatedAt: 'Nov 29' }, 'Invalid chat updatedAt'],
    [{ updatedAt: '+275760-09-13T00:00:00.000Z' }, 'Invalid chat updatedAt'],
    [{ updatedAt: '2026-11-29T08:15:00' }, 'Invalid chat updatedAt'],
    [{ updatedAt: '2026-11-29' }, 'Invalid chat updatedAt'],
    [{ updatedAt: '2026-02-30T08:15:00Z' }, 'Invalid chat updatedAt'],
    [{ title: '   ' }, 'Invalid chat title'],
    [['local'], 'Invalid chat create options'],
  ])('refuses the options %j without creating the entry', async (options, message) => {
    await bindChatStoreForUser('user-a', 'test-env', { teamId: 'team-a' })

    await expect(
      handler('chat:create')(trusted, { agentRef: 'agent-a', chatId: 'refused', options })
    ).rejects.toThrow(message)

    const chats = (await requireChatStore().getIndex('agent-a')).chats
    expect(chats.some(chat => chat.id === 'refused')).toBe(false)
  })
})

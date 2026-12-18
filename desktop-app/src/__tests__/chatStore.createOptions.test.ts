/**
 * `createChat` options and the index validator's handling of `origin`, on the
 * real store over a temp dir.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatStore } from '../chatStore.js'

const SCOPE = { environmentKey: 'env-test', userId: 'user-test', teamId: 'team-test' }

let tempDir: string
let store: ChatStore

function openStore(): ChatStore {
  const next = new ChatStore(tempDir)
  next.setAuthorityScope(SCOPE)
  return next
}

beforeEach(async () => {
  tempDir = await fs.mkdtemp(join(tmpdir(), 'chatstore-create-options-'))
  store = openStore()
})

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true })
})

describe('createChat options', () => {
  it('persists origin local across a restart, and only when asked for', async () => {
    await store.createChat('agent-1', 'drafted-here', { origin: 'local' })
    await store.createChat('agent-1', 'opened-from-server')

    const chats = (await openStore().getIndex('agent-1')).chats
    expect(chats.find(chat => chat.id === 'drafted-here')?.origin).toBe('local')
    expect(chats.find(chat => chat.id === 'opened-from-server')).not.toHaveProperty('origin')
  })

  it('starts the entry with the given title and activity instant instead of now', async () => {
    const lastTurnAt = '2026-11-29T08:15:00.000Z'
    const meta = await store.createChat('agent-1', 'old-session', {
      title: 'Quarterly plan',
      updatedAt: lastTurnAt,
    })

    expect(meta.title).toBe('Quarterly plan')
    expect(meta.updatedAt).toBe(lastTurnAt)
    const persisted = (await openStore().getIndex('agent-1')).chats[0]
    expect(persisted).toMatchObject({ title: 'Quarterly plan', updatedAt: lastTurnAt })
  })

  it('returns an existing entry untouched whatever the options say', async () => {
    const first = await store.createChat('agent-1', 'chat-a')

    const again = await store.createChat('agent-1', 'chat-a', {
      title: 'Other',
      updatedAt: '2020-01-01T00:00:00.000Z',
      origin: 'local',
    })

    expect(again).toEqual(first)
    expect(again).not.toHaveProperty('origin')
  })
})

describe('index validator and origin', () => {
  // The store writes the index; the unknown `origin` stands in for what another
  // app version could have written into the same file.
  it('hands no unknown origin to readers and keeps every entry (S-115)', async () => {
    await store.createChat('agent-1', 'imported', { origin: 'local' })
    await store.createChat('agent-1', 'kept', { origin: 'local' })
    const indexPath = join(tempDir, 'agent-1', 'index.json')
    const written = JSON.parse(await fs.readFile(indexPath, 'utf-8'))
    written.chats.find((chat: { id: string }) => chat.id === 'imported').origin = 'imported'
    await fs.writeFile(indexPath, JSON.stringify(written))

    const chats = (await openStore().getIndex('agent-1')).chats

    expect(chats.map(chat => chat.id)).toEqual(['imported', 'kept'])
    expect(chats.find(chat => chat.id === 'imported')).not.toHaveProperty('origin')
    expect(chats.find(chat => chat.id === 'kept')?.origin).toBe('local')
  })
})

describe('updatedAt from the server', () => {
  const OPENED_AT = '2026-01-02T03:04:05.000Z'
  const message = (id: string, timestamp: number) => ({
    id,
    role: 'user' as const,
    content: id,
    timestamp,
  })
  const entryOf = async (chatId: string) =>
    (await openStore().getIndex('agent-1')).chats.find(c => c.id === chatId)

  it('marks only an entry created with the server activity, across a restart', async () => {
    await store.createChat('agent-1', 'opened', { updatedAt: OPENED_AT })
    await store.createChat('agent-1', 'drafted', { origin: 'local' })

    expect((await entryOf('opened'))?.updatedAtFromServer).toBe(true)
    expect(await entryOf('drafted')).not.toHaveProperty('updatedAtFromServer')
  })

  it('drops the mark when a send moves updatedAt', async () => {
    await store.createChat('agent-1', 'sent', { updatedAt: OPENED_AT })

    await store.upsertMessages('agent-1', 'sent', [message('local-user', Date.now())])

    const chat = await entryOf('sent')
    expect(chat).not.toHaveProperty('updatedAtFromServer')
    expect(Date.parse(chat!.updatedAt)).toBeGreaterThan(Date.parse(OPENED_AT))
  })

  it('drops the mark when a terminal appends the answer', async () => {
    await store.createChat('agent-1', 'answered', { updatedAt: OPENED_AT })

    await store.appendMessages('agent-1', 'answered', [message('answer', Date.now())])

    expect(await entryOf('answered')).not.toHaveProperty('updatedAtFromServer')
  })

  it('keeps the mark when a hydration replaces the transcript (not activity)', async () => {
    await store.createChat('agent-1', 'hydrated', { updatedAt: OPENED_AT })

    await store.replaceMessages('agent-1', 'hydrated', [message('turn-1-user', 1)])

    expect((await entryOf('hydrated'))?.updatedAtFromServer).toBe(true)
  })

  // The unexpected values stand in for what another app version could write
  // into the same file.
  it('hands readers the mark only when it is true, and keeps every entry', async () => {
    for (const id of ['false', 'string', 'kept']) {
      await store.createChat('agent-1', id, { updatedAt: OPENED_AT })
    }
    const indexPath = join(tempDir, 'agent-1', 'index.json')
    const written = JSON.parse(await fs.readFile(indexPath, 'utf-8'))
    const raw = (id: string) => written.chats.find((chat: { id: string }) => chat.id === id)
    raw('false').updatedAtFromServer = false
    raw('string').updatedAtFromServer = 'true'
    await fs.writeFile(indexPath, JSON.stringify(written))

    const chats = (await openStore().getIndex('agent-1')).chats

    expect(chats.map(chat => chat.id)).toEqual(['false', 'string', 'kept'])
    expect(chats.find(chat => chat.id === 'false')).not.toHaveProperty('updatedAtFromServer')
    expect(chats.find(chat => chat.id === 'string')).not.toHaveProperty('updatedAtFromServer')
    expect(chats.find(chat => chat.id === 'kept')?.updatedAtFromServer).toBe(true)
  })
})

describe('only real activity moves updatedAt', () => {
  const OPENED_AT = '2026-01-02T03:04:05.000Z'
  const message = (id: string, timestamp: number) => ({
    id,
    role: 'user' as const,
    content: id,
    timestamp,
  })

  it('keeps updatedAt when a hydration replaces the transcript with what the server had', async () => {
    await store.createChat('agent-1', 'opened', { updatedAt: OPENED_AT })

    await store.replaceMessages('agent-1', 'opened', [message('turn-1-user', 1)])

    const chat = (await openStore().getIndex('agent-1')).chats.find(c => c.id === 'opened')
    expect(chat?.updatedAt).toBe(OPENED_AT)
    // Witness: the write did land.
    expect(chat?.messageCount).toBe(1)
  })

  it('moves updatedAt when the user sends a message', async () => {
    await store.createChat('agent-1', 'sent', { updatedAt: OPENED_AT })

    await store.upsertMessages('agent-1', 'sent', [message('local-user', Date.now())])

    const chat = (await openStore().getIndex('agent-1')).chats.find(c => c.id === 'sent')
    expect(Date.parse(chat!.updatedAt)).toBeGreaterThan(Date.parse(OPENED_AT))
  })

  it('refuses to recreate a chat deleted locally, also with a catalog title', async () => {
    await store.createChat('agent-1', 'gone')
    await store.deleteChat('agent-1', 'gone', SCOPE)

    await expect(
      store.createChat('agent-1', 'gone', { title: 'Deleted', updatedAt: OPENED_AT })
    ).rejects.toThrow('Chat was deleted locally')
    // Witness: a live chat from the same page is created with its title.
    expect((await store.createChat('agent-1', 'live', { title: 'Live' })).title).toBe('Live')
  })
})

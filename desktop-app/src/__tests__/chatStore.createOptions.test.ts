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

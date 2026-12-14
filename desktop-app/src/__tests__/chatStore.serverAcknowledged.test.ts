/**
 * `serverAcknowledged` on the real store over a temp dir: the index says
 * whether the server ever took a turn of the chat, read back after a restart.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatStore } from '../chatStore.js'
import type { ChatMessage } from '../types.js'

const SCOPE = { environmentKey: 'env-test', userId: 'user-test', teamId: 'team-test' }
const AGENT = 'agent-1'

let tempDir: string
let store: ChatStore

function openStore(): ChatStore {
  const next = new ChatStore(tempDir)
  next.setAuthorityScope(SCOPE)
  return next
}

const entryOf = async (chatId: string) =>
  (await openStore().getIndex(AGENT)).chats.find(chat => chat.id === chatId)

const localTurn = (id: string): ChatMessage => ({
  id,
  role: 'user',
  content: id,
  timestamp: Date.now(),
})

beforeEach(async () => {
  tempDir = await fs.mkdtemp(join(tmpdir(), 'chatstore-server-ack-'))
  store = openStore()
})

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true })
})

describe('serverAcknowledged (S-16-2f)', () => {
  it('is set once the stored turn carries the task the server created', async () => {
    await store.createChat(AGENT, 'sent', { origin: 'local' })
    await store.upsertMessages(AGENT, 'sent', [localTurn('u1')])
    // Liveness witness: the optimistic turn alone is not a server answer.
    expect(await entryOf('sent')).not.toHaveProperty('serverAcknowledged')

    await store.upsertMessages(AGENT, 'sent', [{ ...localTurn('u1'), task_id: 'task-1' }])

    expect((await entryOf('sent'))?.serverAcknowledged).toBe(true)
  })

  it('is set by a hydration (server turn ids) and by an answer with a server turn number', async () => {
    await store.createChat(AGENT, 'hydrated')
    await store.replaceMessages(AGENT, 'hydrated', [{ ...localTurn('turn-1-user') }])
    await store.createChat(AGENT, 'answered', { origin: 'local' })
    await store.appendMessages(AGENT, 'answered', [
      { id: 'a1', role: 'assistant', content: 'hi', timestamp: Date.now(), serverTurnNumber: 1 },
    ])

    expect((await entryOf('hydrated'))?.serverAcknowledged).toBe(true)
    expect((await entryOf('answered'))?.serverAcknowledged).toBe(true)
  })

  it('stays unset for a first send that failed and for one the server refused and was withdrawn', async () => {
    await store.createChat(AGENT, 'failed', { origin: 'local' })
    await store.upsertMessages(AGENT, 'failed', [localTurn('f1')])
    await store.createChat(AGENT, 'withdrawn', { origin: 'local' })
    await store.upsertMessages(AGENT, 'withdrawn', [localTurn('w1')])

    const removed = await store.removeMessages(AGENT, 'withdrawn', ['w1'])

    expect(removed).toBe(1)
    const failed = await entryOf('failed')
    const withdrawn = await entryOf('withdrawn')
    // The message count stays raised, which is why it cannot tell a draft.
    expect(failed?.messageCount).toBe(1)
    expect(withdrawn?.messageCount).toBe(1)
    expect(failed).not.toHaveProperty('serverAcknowledged')
    expect(withdrawn).not.toHaveProperty('serverAcknowledged')
  })

  it('is never cleared by a later append, replace or withdrawal', async () => {
    await store.createChat(AGENT, 'k', { origin: 'local' })
    await store.upsertMessages(AGENT, 'k', [{ ...localTurn('u1'), task_id: 'task-1' }])
    await store.upsertMessages(AGENT, 'k', [localTurn('u2')])
    await store.removeMessages(AGENT, 'k', ['u2'])
    await store.appendMessages(AGENT, 'k', [localTurn('u3')])
    await store.replaceMessages(AGENT, 'k', [localTurn('u4')])

    expect((await entryOf('k'))?.serverAcknowledged).toBe(true)
  })

  // The unexpected values stand in for what another app version could write
  // into the same file.
  it('hands readers the mark only when it is true, and keeps every entry', async () => {
    for (const id of ['false', 'string', 'kept']) await store.createChat(AGENT, id)
    const indexPath = join(tempDir, AGENT, 'index.json')
    const written = JSON.parse(await fs.readFile(indexPath, 'utf-8'))
    const raw = (id: string) => written.chats.find((chat: { id: string }) => chat.id === id)
    raw('false').serverAcknowledged = false
    raw('string').serverAcknowledged = 'true'
    raw('kept').serverAcknowledged = true
    await fs.writeFile(indexPath, JSON.stringify(written))

    const chats = (await openStore().getIndex(AGENT)).chats

    expect(chats.map(chat => chat.id)).toEqual(['false', 'string', 'kept'])
    expect(chats.find(chat => chat.id === 'false')).not.toHaveProperty('serverAcknowledged')
    expect(chats.find(chat => chat.id === 'string')).not.toHaveProperty('serverAcknowledged')
    expect(chats.find(chat => chat.id === 'kept')?.serverAcknowledged).toBe(true)
  })
})

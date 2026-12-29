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

describe('markServerAcknowledged (S-16-2j)', () => {
  const answered = async (chatId: string) => {
    await store.createChat(AGENT, chatId, { origin: 'local' })
    await store.upsertMessages(AGENT, chatId, [localTurn(`${chatId}-u1`)])
  }

  it('marks a chat the catalog listed, across a restart', async () => {
    await answered('k')

    await store.markServerAcknowledged(SCOPE, [{ agent: AGENT, chatId: 'k' }])

    expect((await entryOf('k'))?.serverAcknowledged).toBe(true)
  })

  it('drops a mark of another env or user, and applies one of another team of the same user', async () => {
    await answered('env')
    await answered('user')
    await answered('team')

    await store.markServerAcknowledged({ ...SCOPE, environmentKey: 'env-other' }, [
      { agent: AGENT, chatId: 'env' },
    ])
    await store.markServerAcknowledged({ ...SCOPE, userId: 'user-other' }, [
      { agent: AGENT, chatId: 'user' },
    ])
    await store.markServerAcknowledged({ ...SCOPE, teamId: 'team-other' }, [
      { agent: AGENT, chatId: 'team' },
    ])

    expect(await entryOf('env')).not.toHaveProperty('serverAcknowledged')
    expect(await entryOf('user')).not.toHaveProperty('serverAcknowledged')
    expect((await entryOf('team'))?.serverAcknowledged).toBe(true)
  })

  it('creates no entry for an unknown chat, and no index in an agent folder without one', async () => {
    await answered('k')
    await fs.mkdir(join(tempDir, 'agent-empty'), { recursive: true })

    await store.markServerAcknowledged(SCOPE, [
      { agent: AGENT, chatId: 'unknown' },
      { agent: 'agent-empty', chatId: 'k' },
      { agent: 'agent-missing', chatId: 'k' },
    ])

    expect((await openStore().getIndex(AGENT)).chats.map(chat => chat.id)).toEqual(['k'])
    await expect(fs.readdir(join(tempDir, 'agent-empty'))).resolves.toEqual([])
    await expect(fs.stat(join(tempDir, 'agent-missing'))).rejects.toThrow()
  })

  it('leaves a chat deleted here untouched', async () => {
    await answered('gone')
    await store.deleteChat(AGENT, 'gone', SCOPE)
    const before = await fs.readFile(join(tempDir, AGENT, 'index.json'), 'utf-8')

    await store.markServerAcknowledged(SCOPE, [{ agent: AGENT, chatId: 'gone' }])

    expect(await fs.readFile(join(tempDir, AGENT, 'index.json'), 'utf-8')).toBe(before)
    expect(await entryOf('gone')).toBeUndefined()
  })

  it('is idempotent: a second mark writes nothing', async () => {
    await answered('k')
    await store.markServerAcknowledged(SCOPE, [{ agent: AGENT, chatId: 'k' }])
    const written = await fs.readFile(join(tempDir, AGENT, 'index.json'), 'utf-8')

    await store.markServerAcknowledged(SCOPE, [
      { agent: AGENT, chatId: 'k' },
      { agent: AGENT, chatId: 'k' },
    ])

    expect(await fs.readFile(join(tempDir, AGENT, 'index.json'), 'utf-8')).toBe(written)
    expect((await entryOf('k'))?.serverAcknowledged).toBe(true)
  })
})

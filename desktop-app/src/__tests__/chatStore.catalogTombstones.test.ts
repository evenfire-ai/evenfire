/**
 * The deleted-chat tombstones the session catalog sync reads and acknowledges.
 * Every on-disk state here is written by the real ChatStore (a delete, an ack, a
 * failed index save); a file is only edited by hand to break it on purpose.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChatStore } from '../chatStore.js'
import type { ChatAuthorityScope } from '../types.js'

const TEAM_A: ChatAuthorityScope = { environmentKey: 'env-1', userId: 'user-a', teamId: 'team-a' }
const TEAM_B: ChatAuthorityScope = { ...TEAM_A, teamId: 'team-b' }
const OTHER_USER: ChatAuthorityScope = { ...TEAM_A, userId: 'user-b' }

let dir: string
let store: ChatStore

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-catalog-tombstones-'))
  store = new ChatStore(dir)
  store.setAuthorityScope(TEAM_A)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(dir, { recursive: true, force: true })
})

const indexPath = (agent: string) => path.join(dir, agent, 'index.json')
const sidecarPath = (agent: string) => path.join(dir, agent, '.tombstones.json')

async function deleteChat(agent: string, chatId: string, scope = TEAM_A): Promise<void> {
  await store.createChat(agent, chatId)
  await store.deleteChat(agent, chatId, scope)
}

/** A fresh store over the same directory: no cached sidecar serialization. */
function restarted(scope = TEAM_A): ChatStore {
  const next = new ChatStore(dir)
  next.setAuthorityScope(scope)
  return next
}

describe('ChatStore.listTombstones', () => {
  it('lists the deleted chats of the bound env + user across agents and teams', async () => {
    await deleteChat('agent-a', 'chat-1')
    store.setAuthorityScope(TEAM_B)
    await deleteChat('agent-b', 'chat-2', TEAM_B)

    const listing = await store.listTombstones()

    expect(listing.failedAgents).toEqual([])
    expect(listing.tombstones).toEqual(
      expect.arrayContaining([
        { agent: 'agent-a', chatId: 'chat-1' },
        { agent: 'agent-b', chatId: 'chat-2' },
      ])
    )
    expect(listing.tombstones).toHaveLength(2)
  })

  it("ignores another user's tombstones in the same agent folder", async () => {
    const otherUser = restarted(OTHER_USER)
    await otherUser.createChat('agent-a', 'theirs')
    await otherUser.deleteChat('agent-a', 'theirs', OTHER_USER)
    await deleteChat('agent-a', 'mine')

    await expect(restarted().listTombstones()).resolves.toEqual({
      tombstones: [{ agent: 'agent-a', chatId: 'mine' }],
      failedAgents: [],
    })
  })

  // S-10d [main]: a tombstone older than the sidecar lives only in index.json.
  it('reads a tombstone that only the index holds', async () => {
    await deleteChat('agent-a', 'chat-1')
    await fs.rm(sidecarPath('agent-a'))

    await expect(restarted().listTombstones()).resolves.toEqual({
      tombstones: [{ agent: 'agent-a', chatId: 'chat-1' }],
      failedAgents: [],
    })
  })

  // S-158 [main]: the sidecar is written first, so a failed index save leaves it
  // ahead of a readable index, which stays authoritative.
  it('ignores a sidecar left ahead by a failed index save, and honours it once the index is gone', async () => {
    await store.createChat('agent-a', 'kept')
    await store.createChat('agent-a', 'chat-x')
    const original = (store as unknown as Record<string, unknown>).writeJsonAtomic as (
      ...args: unknown[]
    ) => Promise<void>
    vi.spyOn(store as never, 'writeJsonAtomic').mockImplementation(async (...args: unknown[]) => {
      if (args[0] === indexPath('agent-a')) throw new Error('disk full')
      return original.apply(store, args)
    })
    await expect(store.deleteChat('agent-a', 'chat-x', TEAM_A)).rejects.toThrow('disk full')
    vi.restoreAllMocks()

    const fresh = restarted()
    await expect(fresh.listTombstones()).resolves.toEqual({ tombstones: [], failedAgents: [] })
    await expect(fresh.listUnackedTombstones(TEAM_A)).resolves.toEqual([])

    await fs.rm(indexPath('agent-a'))
    await expect(fresh.listTombstones()).resolves.toEqual({
      tombstones: [{ agent: 'agent-a', chatId: 'chat-x' }],
      failedAgents: [],
    })
    await expect(fresh.listUnackedTombstones(TEAM_A)).resolves.toEqual([
      { agent: 'agent-a', chatId: 'chat-x' },
    ])
  })

  it('joins the sidecar when the index is unreadable, without quarantining it', async () => {
    await deleteChat('agent-a', 'chat-1')
    await fs.writeFile(indexPath('agent-a'), '{ torn')

    await expect(restarted().listTombstones()).resolves.toEqual({
      tombstones: [{ agent: 'agent-a', chatId: 'chat-1' }],
      failedAgents: [],
    })
    await expect(fs.readFile(indexPath('agent-a'), 'utf-8')).resolves.toBe('{ torn')
  })

  // A3-166: one unreadable agent does not fail the call.
  it('reports an agent with a future index version instead of failing the call', async () => {
    await deleteChat('agent-a', 'chat-a')
    await deleteChat('agent-r', 'chat-r')
    const future = JSON.parse(await fs.readFile(indexPath('agent-r'), 'utf-8'))
    await fs.writeFile(indexPath('agent-r'), JSON.stringify({ ...future, version: 99 }))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await expect(restarted().listTombstones()).resolves.toEqual({
      tombstones: [{ agent: 'agent-a', chatId: 'chat-a' }],
      failedAgents: ['agent-r'],
    })
  })

  it('needs a bound identity', async () => {
    await expect(new ChatStore(dir).listTombstones()).rejects.toThrow('Not authenticated')
  })
})

describe('ChatStore unacked tombstones and acknowledgement', () => {
  it('lists each owed hide once and stops listing it after the ack', async () => {
    await deleteChat('agent-a', 'chat-1')
    await deleteChat('agent-a', 'chat-2')

    await expect(store.listUnackedTombstones(TEAM_A)).resolves.toEqual([
      { agent: 'agent-a', chatId: 'chat-1' },
      { agent: 'agent-a', chatId: 'chat-2' },
    ])

    await store.ackTombstones(TEAM_A, [{ agent: 'agent-a', chatId: 'chat-1' }])

    await expect(restarted().listUnackedTombstones(TEAM_A)).resolves.toEqual([
      { agent: 'agent-a', chatId: 'chat-2' },
    ])
  })

  // S-162 (main side): a rejected hide is settled too, with its code kept.
  it('records a rejection code and does not list the rejected hide again', async () => {
    await deleteChat('agent-a', 'chat-y')

    await store.ackTombstones(TEAM_A, [
      { agent: 'agent-a', chatId: 'chat-y', rejectedCode: 'hidden_limit' },
    ])

    const fresh = restarted()
    await expect(fresh.listUnackedTombstones(TEAM_A)).resolves.toEqual([])
    const index = await fresh.getIndex('agent-a')
    expect(index.deletedChatTombstones).toEqual([
      expect.objectContaining({
        chatId: 'chat-y',
        serverHiddenAt: expect.any(String),
        serverHideRejected: 'hidden_limit',
      }),
    ])
    // The deleted chat stays masked locally whatever the catalog answered.
    await expect(fresh.listTombstones()).resolves.toEqual({
      tombstones: [{ agent: 'agent-a', chatId: 'chat-y' }],
      failedAgents: [],
    })
  })

  it('acknowledges a hide confirmed under another team of the same user', async () => {
    await deleteChat('agent-a', 'chat-1')
    store.setAuthorityScope(TEAM_B)

    await expect(store.listUnackedTombstones(TEAM_B)).resolves.toEqual([
      { agent: 'agent-a', chatId: 'chat-1' },
    ])
    await store.ackTombstones(TEAM_B, [{ agent: 'agent-a', chatId: 'chat-1' }])
    await expect(store.listUnackedTombstones(TEAM_B)).resolves.toEqual([])
  })

  it('discards an ack and lists nothing for another user', async () => {
    await deleteChat('agent-a', 'chat-1')

    await expect(store.listUnackedTombstones(OTHER_USER)).resolves.toEqual([])
    await store.ackTombstones(OTHER_USER, [{ agent: 'agent-a', chatId: 'chat-1' }])

    await expect(store.listUnackedTombstones(TEAM_A)).resolves.toEqual([
      { agent: 'agent-a', chatId: 'chat-1' },
    ])
  })

  it("leaves another user's tombstone of the same chat id unacknowledged", async () => {
    const otherUser = restarted(OTHER_USER)
    await otherUser.createChat('agent-a', 'chat-1')
    await otherUser.deleteChat('agent-a', 'chat-1', OTHER_USER)
    const mine = restarted()
    await mine.createChat('agent-a', 'chat-1')
    await mine.deleteChat('agent-a', 'chat-1', TEAM_A)

    await mine.ackTombstones(TEAM_A, [{ agent: 'agent-a', chatId: 'chat-1' }])

    await expect(restarted().listUnackedTombstones(TEAM_A)).resolves.toEqual([])
    await expect(restarted(OTHER_USER).listUnackedTombstones(OTHER_USER)).resolves.toEqual([
      { agent: 'agent-a', chatId: 'chat-1' },
    ])
  })

  it('treats a chat as acknowledged when any of its team copies is', async () => {
    await deleteChat('agent-a', 'chat-1')
    await store.ackTombstones(TEAM_A, [{ agent: 'agent-a', chatId: 'chat-1' }])
    store.setAuthorityScope(TEAM_B)
    await store.deleteChat('agent-a', 'chat-1', TEAM_B)
    const copies = (await store.getIndex('agent-a')).deletedChatTombstones ?? []
    expect(copies.filter(copy => copy.chatId === 'chat-1')).toEqual([
      expect.objectContaining({ serverHiddenAt: expect.any(String) }),
      expect.not.objectContaining({ serverHiddenAt: expect.anything() }),
    ])

    await expect(restarted(TEAM_B).listUnackedTombstones(TEAM_B)).resolves.toEqual([])
  })

  // S-25b [main]: the ack reached the sidecar but not the index.
  it('lets a readable index decide, and counts either copy when the index is lossy or unreadable', async () => {
    await deleteChat('agent-a', 'chat-1')
    const unackedIndex = await fs.readFile(indexPath('agent-a'), 'utf-8')
    await store.ackTombstones(TEAM_A, [{ agent: 'agent-a', chatId: 'chat-1' }])
    await fs.writeFile(indexPath('agent-a'), unackedIndex)

    const fresh = restarted()
    await expect(fresh.listUnackedTombstones(TEAM_A)).resolves.toEqual([
      { agent: 'agent-a', chatId: 'chat-1' },
    ])
    await fresh.ackTombstones(TEAM_A, [{ agent: 'agent-a', chatId: 'chat-1' }])
    await expect(fresh.listUnackedTombstones(TEAM_A)).resolves.toEqual([])
    const sidecar = JSON.parse(await fs.readFile(sidecarPath('agent-a'), 'utf-8'))
    expect(sidecar.deletedChatTombstones).toEqual([
      expect.objectContaining({ chatId: 'chat-1', serverHiddenAt: expect.any(String) }),
    ])

    // A lossy index (one malformed tombstone entry dropped) is joined with the
    // sidecar: its unacknowledged copy and the sidecar's acknowledged one meet.
    const lossy = JSON.parse(unackedIndex)
    lossy.deletedChatTombstones.push({ chatId: 42 })
    await fs.writeFile(indexPath('agent-a'), JSON.stringify(lossy))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(restarted().listUnackedTombstones(TEAM_A)).resolves.toEqual([])

    // Unreadable index: only the (acknowledged) sidecar copy is left to decide.
    await fs.writeFile(indexPath('agent-a'), '{ torn')
    await expect(restarted().listUnackedTombstones(TEAM_A)).resolves.toEqual([])
  })

  // The ack state of a lossy index's merged view is the one every later write
  // persists: a sidecar-only ack must survive that write, or the hide is resent.
  it('keeps a sidecar-only ack through a later write to a lossy index', async () => {
    await deleteChat('agent-a', 'chat-1')
    await store.createChat('agent-a', 'chat-2')
    const unackedIndex = await fs.readFile(indexPath('agent-a'), 'utf-8')
    await store.ackTombstones(TEAM_A, [{ agent: 'agent-a', chatId: 'chat-1' }])
    const lossy = JSON.parse(unackedIndex)
    lossy.deletedChatTombstones.push({ chatId: 42 })
    await fs.writeFile(indexPath('agent-a'), JSON.stringify(lossy))
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const fresh = restarted()
    await expect(fresh.listUnackedTombstones(TEAM_A)).resolves.toEqual([])
    await fresh.setLastActiveChatId('agent-a', 'chat-2')

    await expect(restarted().listUnackedTombstones(TEAM_A)).resolves.toEqual([])
    const saved = JSON.parse(await fs.readFile(indexPath('agent-a'), 'utf-8'))
    expect(saved.deletedChatTombstones).toEqual([
      expect.objectContaining({ chatId: 'chat-1', serverHiddenAt: expect.any(String) }),
    ])
  })

  it('acknowledges the other agents when one agent fails to save', async () => {
    await deleteChat('agent-a', 'chat-a')
    await deleteChat('agent-b', 'chat-b')
    const original = (store as unknown as Record<string, unknown>).writeJsonAtomic as (
      ...args: unknown[]
    ) => Promise<void>
    vi.spyOn(store as never, 'writeJsonAtomic').mockImplementation(async (...args: unknown[]) => {
      if (String(args[0]).startsWith(path.join(dir, 'agent-a'))) throw new Error('disk full')
      return original.apply(store, args)
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await store.ackTombstones(TEAM_A, [
      { agent: 'agent-a', chatId: 'chat-a' },
      { agent: 'agent-b', chatId: 'chat-b' },
    ])

    expect(warn).toHaveBeenCalledTimes(1)
    await expect(restarted().listUnackedTombstones(TEAM_A)).resolves.toEqual([
      { agent: 'agent-a', chatId: 'chat-a' },
    ])
  })

  it('skips an unreadable agent in the owed hides and lists it once it reads again', async () => {
    await deleteChat('agent-a', 'chat-a')
    await deleteChat('agent-r', 'chat-r')
    const readable = await fs.readFile(indexPath('agent-r'), 'utf-8')
    await fs.writeFile(
      indexPath('agent-r'),
      JSON.stringify({ ...JSON.parse(readable), version: 99 })
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const fresh = restarted()
    await expect(fresh.listUnackedTombstones(TEAM_A)).resolves.toEqual([
      { agent: 'agent-a', chatId: 'chat-a' },
    ])
    expect(warn).toHaveBeenCalledTimes(1)

    await fs.writeFile(indexPath('agent-r'), readable)
    await expect(fresh.listUnackedTombstones(TEAM_A)).resolves.toEqual([
      { agent: 'agent-a', chatId: 'chat-a' },
      { agent: 'agent-r', chatId: 'chat-r' },
    ])
  })

  // A different failure of the same agent is reported too, not silenced by the first.
  it('reports each distinct failure of an agent once', async () => {
    await deleteChat('agent-r', 'chat-r')
    const readable = await fs.readFile(indexPath('agent-r'), 'utf-8')
    await fs.writeFile(
      indexPath('agent-r'),
      JSON.stringify({ ...JSON.parse(readable), version: 99 })
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const fresh = restarted()

    await fresh.listUnackedTombstones(TEAM_A)
    await fresh.listUnackedTombstones(TEAM_A)
    expect(warn).toHaveBeenCalledTimes(1)

    await fs.rm(indexPath('agent-r'))
    await fs.mkdir(indexPath('agent-r'))
    await fresh.listUnackedTombstones(TEAM_A)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('does not track an agent that has no folder', async () => {
    const warned = (store as unknown as { warnedTombstoneAgents: Set<string> })
      .warnedTombstoneAgents
    await deleteChat('agent-a', 'chat-a')

    await store.ackTombstones(TEAM_A, [
      { agent: 'no-such-agent', chatId: 'chat-x' },
      { agent: 'con', chatId: 'chat-y' },
      { agent: 'agent-a', chatId: 'chat-a' },
    ])

    expect([...warned]).toEqual([])
    await expect(fs.readdir(dir)).resolves.toEqual(['agent-a'])
    await expect(store.listUnackedTombstones(TEAM_A)).resolves.toEqual([])
  })

  // The ack channel refuses a chat id longer than the catalog accepts; such a
  // chat stays masked locally but is never offered for a hide it cannot get.
  it('leaves a chat id the catalog cannot hold out of the owed hides', async () => {
    const tooLong = 'c'.repeat(257)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await store.deleteChat('agent-a', tooLong, TEAM_A)
    await deleteChat('agent-a', 'chat-1')

    await expect(store.listUnackedTombstones(TEAM_A)).resolves.toEqual([
      { agent: 'agent-a', chatId: 'chat-1' },
    ])
    expect((await store.listTombstones()).tombstones).toContainEqual({
      agent: 'agent-a',
      chatId: tooLong,
    })
  })

  // The catalog bounds chat ids in code points, not UTF-16 units.
  it('counts the chat id bound in code points', async () => {
    const atBound = '😀'.repeat(256)
    const overBound = '😀'.repeat(257)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await store.deleteChat('agent-a', atBound, TEAM_A)
    await store.deleteChat('agent-a', overBound, TEAM_A)

    await expect(store.listUnackedTombstones(TEAM_A)).resolves.toEqual([
      { agent: 'agent-a', chatId: atBound },
    ])
  })
})

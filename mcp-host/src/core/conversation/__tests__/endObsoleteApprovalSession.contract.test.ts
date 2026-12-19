/**
 * Issue #1640 R1-M10, X112 (S121; C3 rows R150-R154): one contract for
 * `endObsoleteApprovalSession` on the memory, SQLite and dual stores. When a
 * session id is given, the target is the conversation with that id; an end
 * addressed to an older id never removes the newer session under the same key.
 * Without an id, the target is whatever is under the key.
 */
import { describe, expect, it } from 'vitest'
import { ConversationManager } from '../conversation'
import { type ConversationStore, InMemoryConversationStore } from '../conversationStore'
import { makeSqliteStore } from '../persistence/__tests__/testHelpers'
import { DualConversationStore } from '../persistence/dualConversationStore'

type StoreKind = 'memory' | 'sqlite' | 'dual'

interface Harness {
  store: ConversationStore
  manager: ConversationManager
  /** Every side that holds sessions: one for memory and sqlite, two for dual. */
  sides: Array<{ name: string; store: ConversationStore }>
  shutdown: () => Promise<void>
}

function harness(kind: StoreKind): Harness {
  if (kind === 'memory') {
    const store = new InMemoryConversationStore()
    return {
      store,
      manager: new ConversationManager(store),
      sides: [{ name: 'memory', store }],
      shutdown: async () => undefined,
    }
  }
  const sqlite = makeSqliteStore({ cacheSize: 4 })
  if (kind === 'sqlite') {
    return {
      store: sqlite.store,
      manager: new ConversationManager(sqlite.store),
      sides: [{ name: 'sqlite', store: sqlite.store }],
      shutdown: () => sqlite.shutdown(),
    }
  }
  const memory = new InMemoryConversationStore()
  const dual = new DualConversationStore(memory, sqlite.store)
  return {
    store: dual,
    manager: new ConversationManager(dual),
    sides: [
      { name: 'memory', store: memory },
      { name: 'sqlite', store: sqlite.store },
    ],
    shutdown: () => sqlite.shutdown(),
  }
}

const KEY = 'tg-s121:telegram:chat-s121'
const OTHER_KEY = 'tg-s121-other:telegram:chat-s121'

async function idsUnder(h: Harness, key: string): Promise<Array<string | undefined>> {
  return Promise.all(h.sides.map(async side => (await side.store.getOrLoad(key))?.id))
}

describe.each<StoreKind>(['memory', 'sqlite', 'dual'])(
  'endObsoleteApprovalSession contract on the %s store (S121)',
  kind => {
    it('R150/R154: an end addressed to an older id keeps the newer session under the key', async () => {
      const h = harness(kind)
      try {
        const bNew = await h.manager.getOrCreate(KEY)
        const result = await h.store.endObsoleteApprovalSession!({
          sessionKey: KEY,
          sessionId: 'A-old',
          endReason: 'identity_changed',
        })
        expect(result).toEqual({ ended: false, sessionId: null })
        // Every side still holds B-new under the key (dual: the stores agree).
        expect(await idsUnder(h, KEY)).toEqual(h.sides.map(() => bNew.id))

        // Witness (R151): the matching id in the same test ends it everywhere.
        const matching = await h.store.endObsoleteApprovalSession!({
          sessionKey: KEY,
          sessionId: bNew.id,
          endReason: 'identity_changed',
        })
        expect(matching).toEqual({ ended: true, sessionId: bNew.id })
        expect(await idsUnder(h, KEY)).toEqual(h.sides.map(() => undefined))
      } finally {
        await h.shutdown()
      }
    })

    it('R152: key only ends the entry under the key', async () => {
      const h = harness(kind)
      try {
        const conv = await h.manager.getOrCreate(KEY)
        const other = await h.manager.getOrCreate(OTHER_KEY)
        const result = await h.store.endObsoleteApprovalSession!({
          sessionKey: KEY,
          endReason: 'identity_revoked',
        })
        expect(result).toEqual({ ended: true, sessionId: conv.id })
        expect(await idsUnder(h, KEY)).toEqual(h.sides.map(() => undefined))
        // Witness: the session under another key is untouched.
        expect(await idsUnder(h, OTHER_KEY)).toEqual(h.sides.map(() => other.id))
      } finally {
        await h.shutdown()
      }
    })

    it('R153: id only finds the session by scan and ends it', async () => {
      const h = harness(kind)
      try {
        const other = await h.manager.getOrCreate(OTHER_KEY)
        const conv = await h.manager.getOrCreate(KEY)
        const result = await h.store.endObsoleteApprovalSession!({
          sessionId: conv.id,
          endReason: 'identity_changed',
        })
        expect(result).toEqual({ ended: true, sessionId: conv.id })
        expect(await idsUnder(h, KEY)).toEqual(h.sides.map(() => undefined))
        // Witness: the scan did not end the session under the other key.
        expect(await idsUnder(h, OTHER_KEY)).toEqual(h.sides.map(() => other.id))
      } finally {
        await h.shutdown()
      }
    })

    it('a desktop (rpc) session is refused by id and by key, and every side keeps it', async () => {
      const h = harness(kind)
      try {
        const rpcKey = 'u-rpc:rpc:agent-1:chat-1'
        const conv = await h.manager.getOrCreate(rpcKey, {
          userId: 'u-rpc',
          channelType: 'rpc',
          channelId: 'agent-1',
          threadId: 'chat-1',
          source: 'rpc',
        })
        for (const target of [{ sessionId: conv.id }, { sessionKey: rpcKey }]) {
          const result = await h.store.endObsoleteApprovalSession!({
            ...target,
            endReason: 'identity_revoked',
          })
          expect(result).toEqual({ ended: false, sessionId: null, refused: 'rpc_session' })
        }
        expect(await idsUnder(h, rpcKey)).toEqual(h.sides.map(() => conv.id))
        // The cache still serves the live object, not a reload.
        expect(await h.store.getOrLoad(rpcKey)).toBe(conv)
        // Witness: a non-rpc session on the same store still ends.
        const other = await h.manager.getOrCreate(OTHER_KEY)
        await expect(
          h.store.endObsoleteApprovalSession!({
            sessionId: other.id,
            endReason: 'identity_revoked',
          })
        ).resolves.toEqual({ ended: true, sessionId: other.id })
      } finally {
        await h.shutdown()
      }
    })

    it('an id that exists under neither the key nor the store ends nothing', async () => {
      const h = harness(kind)
      try {
        const conv = await h.manager.getOrCreate(KEY)
        const result = await h.store.endObsoleteApprovalSession!({
          sessionId: 'A-old',
          endReason: 'identity_changed',
        })
        expect(result).toEqual({ ended: false, sessionId: null })
        // Witness: the session exists and was readable before and after.
        expect(await idsUnder(h, KEY)).toEqual(h.sides.map(() => conv.id))
      } finally {
        await h.shutdown()
      }
    })
  }
)

import { describe, expect, it } from 'vitest'
import {
  type CommunicationChannelOwnerReadOutcome,
  createCommunicationChannelOwnerCache,
} from '../src/services/communicationChannelReader.js'

// The owner cache of the Slack delivery claim, driven through `ownerIs` only.
// The fake `readOwner` holds every read open until the test settles it, so the
// order in which reads finish, and the clock between a read's start and its
// end, are chosen by each case.

const REF = 'channels/cc-a'

type PendingRead = {
  ref: string
  settle: (outcome: CommunicationChannelOwnerReadOutcome) => Promise<void>
  fail: (err: Error) => Promise<void>
}

// Let ownerIs apply a read's result before the next step.
const flush = () => new Promise(done => setImmediate(done))

function harness() {
  let clock = 0
  const reads: PendingRead[] = []
  const cache = createCommunicationChannelOwnerCache({
    ttlMs: 30_000,
    maxEntries: 16,
    now: () => clock,
    readOwner: ref =>
      new Promise<CommunicationChannelOwnerReadOutcome>((resolve, reject) => {
        reads.push({
          ref,
          settle: async outcome => {
            resolve(outcome)
            await flush()
          },
          fail: async err => {
            reject(err)
            await flush()
          },
        })
      }),
  })
  return {
    cache,
    reads,
    advance(ms: number) {
      clock += ms
    },
    /** A claim whose answer comes from the cache alone, with no read left open. */
    async hit(hostRef: string): Promise<boolean> {
      const before = reads.length
      const answer = await cache.ownerIs(REF, hostRef)
      expect(reads).toHaveLength(before)
      return answer
    },
    /** A claim that starts a read; settle it with `reads[i].settle`. */
    miss(hostRef: string): Promise<boolean> {
      const before = reads.length
      const answer = cache.ownerIs(REF, hostRef)
      expect(reads).toHaveLength(before + 1)
      expect(reads[before].ref).toBe(REF)
      return answer
    },
  }
}

describe('communication channel owner cache', () => {
  it('an older read never replaces or removes a newer owner entry', async () => {
    const h = harness()
    // Read 0 (host-b) starts first, read 1 (host-a) second; read 1 ends first.
    const olderOwnerClaim = h.miss('host-b')
    const newerClaim = h.miss('host-a')
    await h.reads[1].settle({ kind: 'owner', owner: 'host-a' })
    expect(await newerClaim).toBe(true)
    // The older read answers its own claim from what it read...
    await h.reads[0].settle({ kind: 'owner', owner: 'host-b' })
    expect(await olderOwnerClaim).toBe(true)
    // ...but the entry still names host-a: host-a is answered with no read,
    // host-b must read.
    expect(await h.hit('host-a')).toBe(true)
    const hostBAgain = h.miss('host-b')
    await h.reads[2].settle({ kind: 'owner', owner: 'host-a' })
    expect(await hostBAgain).toBe(false)

    // Read 3 (host-c) starts, then read 4 (host-c) ends with the owner; the
    // older read 3 then reports the channel missing and must not remove it.
    const olderMissingClaim = h.miss('host-c')
    const newerOwnerClaim = h.miss('host-c')
    await h.reads[4].settle({ kind: 'owner', owner: 'host-a' })
    expect(await newerOwnerClaim).toBe(false)
    await h.reads[3].settle({ kind: 'not_found' })
    expect(await olderMissingClaim).toBe(false)
    expect(await h.hit('host-a')).toBe(true)
    expect(h.reads).toHaveLength(5)
  })

  it('a newer 404 removes the entry', async () => {
    const h = harness()
    const first = h.miss('host-a')
    await h.reads[0].settle({ kind: 'owner', owner: 'host-a' })
    expect(await first).toBe(true)
    expect(await h.hit('host-a')).toBe(true)

    const other = h.miss('host-b')
    await h.reads[1].settle({ kind: 'not_found' })
    expect(await other).toBe(false)

    // The owner's next claim inside the 30 seconds reads again.
    const again = h.miss('host-a')
    await h.reads[2].settle({ kind: 'not_found' })
    expect(await again).toBe(false)
    expect(h.reads).toHaveLength(3)
  })

  it('a blank owner leaves the entry as it is', async () => {
    const h = harness()
    const first = h.miss('host-a')
    await h.reads[0].settle({ kind: 'owner', owner: 'host-a' })
    expect(await first).toBe(true)

    const other = h.miss('host-b')
    await h.reads[1].settle({ kind: 'no_owner' })
    expect(await other).toBe(false)

    // The entry still names host-a: answered with no read.
    expect(await h.hit('host-a')).toBe(true)
    expect(h.reads).toHaveLength(2)
  })

  it('the entry expires on the injected monotonic clock', async () => {
    const h = harness()
    // The read starts at 0 and ends at 20 000: the entry lives until 30 000,
    // counted from the read's start.
    const first = h.miss('host-a')
    h.advance(20_000)
    await h.reads[0].settle({ kind: 'owner', owner: 'host-a' })
    expect(await first).toBe(true)
    h.advance(9_999)
    expect(await h.hit('host-a')).toBe(true)

    h.advance(1)
    const expired = h.miss('host-a')
    await h.reads[1].settle({ kind: 'owner', owner: 'host-a' })
    expect(await expired).toBe(true)
    expect(h.reads).toHaveLength(2)
    // The replacement entry was stamped at 30 000.
    h.advance(29_999)
    expect(await h.hit('host-a')).toBe(true)
  })

  it('a failed read propagates and leaves the entry as it is', async () => {
    const h = harness()
    const first = h.miss('host-a')
    await h.reads[0].settle({ kind: 'owner', owner: 'host-a' })
    expect(await first).toBe(true)

    const other = h.miss('host-b')
    const otherSettled = expect(other).rejects.toThrow('apiserver unavailable')
    await h.reads[1].fail(new Error('apiserver unavailable'))
    await otherSettled

    // The entry still names host-a: answered with no read.
    expect(await h.hit('host-a')).toBe(true)
    expect(h.reads).toHaveLength(2)
  })
})

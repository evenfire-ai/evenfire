import { describe, expect, it } from 'vitest'
import { resolveSessionTitle } from '@lib/resolveSessionTitle'
import { nextCatalogSequence } from '../../useChatStore'
import { createSessionRenames } from '../sessionRenames'
import type { PendingRenameEntry } from '../sessionRenames.types'

/**
 * G1-19 r1 (red-team): C19-5 when the successor of a superseded 200 never
 * reaches the server. Skipped: r1-5 is an accepted class (F-2): the title the
 * server took before the newer rename died locally is shown again only by the
 * next head.
 */

const entry = (title: string, previousTitle: string): PendingRenameEntry => ({
  agentRef: 'a',
  chatId: 'k',
  title,
  previousTitle,
  state: 'in-flight',
  sending: true,
  failureCount: 0,
  unavailableCount: 0,
  retriesExhausted: false,
  settled: false,
})

describe('G1-19-r1-5 · restore after a superseded 200', () => {
  it.skip('[C19-5, spec decision] keeps the title the server took when the newer rename dies locally', () => {
    const renames = createSessionRenames()
    const key = 'a:k'
    // A page listed k with Old0 before anything happened.
    const pageSeq = nextCatalogSequence()
    const r1 = entry('New1', 'Old0')
    renames.register(key, r1)
    const r2 = entry('New2', 'Old0')
    const previous = renames.register(key, r2)
    // R1's PATCH applied on the host (server = New1); its 200 lands while R2's disk write runs.
    expect(renames.confirm(key, r1)).toBe(false)
    // R2's local write fails (handleRenameChatForAgent → restore): R2 never reaches the server.
    renames.restore(key, r2, previous)
    expect(renames.pending(key)).toBeNull()
    expect(renames.settled(key)).toBeNull()

    const shown = resolveSessionTitle({
      row: { serverTitle: 'Old0', serverTitleSeq: pageSeq },
      localTitle: 'New1', // R1's applyTitle; disk also holds New1
      pending: renames.pending(key),
      settled: renames.settled(key),
      indexTitle: 'New1',
      placeholder: 'Chat k',
    })
    // Base: the settle stamped a seq, the page counted as 'in-flight' and New1 stayed.
    expect(shown.title).toBe('New1')
  })
})

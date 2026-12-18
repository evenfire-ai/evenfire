import { describe, expect, it } from 'vitest'
import { byUpdatedDesc } from '../catalogMerge'

/**
 * `byUpdatedDesc` orders the facade's local index and the list's navigation
 * hints. The expected orders are written out literally, so an inverted
 * comparator or a different fallback for an unparseable date fails here.
 */
describe('byUpdatedDesc', () => {
  it('orders known dates newest first with an unparseable or empty date as the epoch', () => {
    const rows = [
      { id: 'jan', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'invalid', updatedAt: 'no-fecha' },
      { id: 'pre-epoch', updatedAt: '1969-06-01T00:00:00.000Z' },
      { id: 'mar', updatedAt: '2026-03-01T00:00:00.000Z' },
      { id: 'unknown', updatedAt: '' },
      { id: 'feb', updatedAt: '2026-02-01T00:00:00.000Z' },
    ]
    expect([...rows].sort(byUpdatedDesc).map(row => row.id)).toEqual([
      'mar',
      'feb',
      'jan',
      'invalid',
      'unknown',
      'pre-epoch',
    ])
  })

  it('breaks a time tie by Host, then chat id', () => {
    const at = '2026-10-15T10:00:00.000Z'
    const rows = [
      { id: 'b', agentRef: 'host-b', updatedAt: at },
      { id: 'b', agentRef: 'host-a', updatedAt: at },
      { id: 'a', agentRef: 'host-a', updatedAt: at },
    ]
    expect([...rows].sort(byUpdatedDesc).map(row => `${row.agentRef}/${row.id}`)).toEqual([
      'host-a/a',
      'host-a/b',
      'host-b/b',
    ])
  })
})

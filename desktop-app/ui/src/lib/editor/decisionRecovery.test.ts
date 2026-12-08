import { expect, it, vi } from 'vitest'
import type { EditorReadResult } from '../../../../src/gfs/editorOutcome'
import { EditorEntryReadOwner } from './entry'

const content = (text: string, version: number): EditorReadResult => ({
  kind: 'content',
  text,
  version,
  bytes: new TextEncoder().encode(text),
  codec: { bom: false, newline: 'lf' },
  resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
})
const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

it('Reload replaces the draft only for the exact current visible observation', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce(content('base', 1))
    .mockResolvedValueOnce(content('remote', 2))
  const reader = new EditorEntryReadOwner({
    read,
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    reader.start()
    await flush()
    const input = reader.attachInput(
      () => true,
      () => 0
    )
    if (!input) throw new Error('expected input owner')
    input.accept(0, 'local draft')
    reader.start()
    await flush()
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'local draft', revision: 1 })
    expect(reader.conflictObservation()).toEqual({ text: 'remote', version: 2 })
    expect(reader.reloadObservedVersion(3, 1, () => true)).toBe(false)
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'local draft', revision: 1 })
    expect(reader.reloadObservedVersion(2, 1, () => true)).toBe(true)
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'remote', revision: 2 })
    expect(reader.hasUnresolvedText()).toBe(false)
    input.dispose()
  } finally {
    reader.dispose()
  }
})

it('Discard restores the saved base and advances the accepted revision', async () => {
  const reader = new EditorEntryReadOwner({
    read: async () => content('base', 1),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    reader.start()
    await flush()
    const input = reader.attachInput(
      () => true,
      () => 0
    )
    if (!input) throw new Error('expected input owner')
    input.accept(0, 'local draft')
    expect(reader.discardVisibleDraft()).toBe(true)
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'base', revision: 2 })
    expect(reader.hasUnresolvedText()).toBe(false)
    input.dispose()
  } finally {
    reader.dispose()
  }
})

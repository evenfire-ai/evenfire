import { describe, expect, it, vi } from 'vitest'
import { EditorRegistry } from './registry'

const A = { drive: 'main', resourceId: 'a' }
const B = { drive: 'main', resourceId: 'b' }
const OTHER_DRIVE = { drive: 'other', resourceId: 'a' }

function admit(registry: EditorRegistry<string>, key = A, value = 'draft') {
  return registry.admit(
    registry.begin()!,
    key,
    () => true,
    () => value
  )
}

describe('document editor registry admission', () => {
  it('joins aliases resolved to the same canonical key and separates drive and resource', () => {
    const registry = new EditorRegistry<string>('workspace')
    const first = admit(registry)
    const otherAlias = admit(registry, { ...A }, 'ignored')
    const differentDrive = admit(registry, OTHER_DRIVE)
    expect(first.kind).toBe('admitted')
    if (
      first.kind !== 'admitted' ||
      otherAlias.kind !== 'admitted' ||
      differentDrive.kind !== 'admitted'
    )
      throw new Error('expected admission')
    expect(otherAlias.entry).toBe(first.entry)
    expect(otherAlias.created).toBe(false)
    expect(first.entry.value).toBe('draft')
    expect(differentDrive.entry).not.toBe(first.entry)
    expect(first.entry.workspaceId).toBe(registry.workspaceId)
  })

  it('fences an earlier pending edit only for the exact retired key', () => {
    const registry = new EditorRegistry<string>('workspace')
    const a = admit(registry)
    if (a.kind !== 'admitted') throw new Error('expected admission')
    const pendingSame = registry.begin()!
    const pendingOther = registry.begin()!
    expect(registry.retire(a.entry)).toBe(true)
    const fresh = admit(registry)
    expect(fresh.kind).toBe('admitted')
    expect(
      registry.admit(
        pendingSame,
        A,
        () => true,
        () => 'stale'
      )
    ).toEqual({ kind: 'obsolete' })
    expect(
      registry.admit(
        pendingOther,
        B,
        () => true,
        () => 'other'
      ).kind
    ).toBe('admitted')
    if (fresh.kind !== 'admitted') throw new Error('expected fresh admission')
    expect(fresh.entry).not.toBe(a.entry)
    expect(registry.retire(a.entry)).toBe(false)
    expect(registry.get(A)).toBe(fresh.entry)
  })

  it('consumes superseded or canceled gestures and never calls their initializer', () => {
    const registry = new EditorRegistry<string>('workspace')
    const stale = registry.begin()!
    const canceled = registry.begin()!
    const create = vi.fn(() => 'not permitted')
    registry.cancel(canceled)
    expect(registry.admit(stale, A, () => false, create)).toEqual({ kind: 'obsolete' })
    expect(registry.admit(stale, A, () => true, create)).toEqual({ kind: 'obsolete' })
    expect(registry.admit(canceled, A, () => true, create)).toEqual({ kind: 'obsolete' })
    expect(create).not.toHaveBeenCalled()
    expect(registry.get(A)).toBeUndefined()
  })

  it('disposal fences all pending work and old entry identities', () => {
    const registry = new EditorRegistry<string>('workspace')
    const first = admit(registry)
    if (first.kind !== 'admitted') throw new Error('expected admission')
    const pending = registry.begin()!
    registry.dispose()
    expect(registry.isLive(first.entry)).toBe(false)
    expect(registry.retire(first.entry)).toBe(false)
    expect(registry.get(A)).toBeUndefined()
    expect(
      registry.admit(
        pending,
        B,
        () => true,
        () => 'late'
      )
    ).toEqual({ kind: 'obsolete' })
    expect(registry.begin()).toBeNull()
    const replacement = new EditorRegistry<string>('replacement-workspace')
    expect(replacement.workspaceId).not.toBe(registry.workspaceId)
    expect(replacement.retire(first.entry)).toBe(false)
  })
})

describe('registry transaction and retirement evidence', () => {
  it('does not publish when entry initialization disposes the workspace', () => {
    const registry = new EditorRegistry<string>('workspace')
    const pending = registry.begin()!
    const result = registry.admit(
      pending,
      A,
      () => true,
      () => {
        registry.dispose()
        return 'stale'
      }
    )
    expect(result).toEqual({ kind: 'obsolete' })
    expect(registry.get(A)).toBeUndefined()
  })

  it('reuses an entry installed by reentrant initialization for the same key', () => {
    const registry = new EditorRegistry<string>('workspace')
    const outer = registry.begin()!
    const inner = registry.begin()!
    let innerEntry: unknown
    const result = registry.admit(
      outer,
      A,
      () => true,
      () => {
        const nested = registry.admit(
          inner,
          A,
          () => true,
          () => 'inner'
        )
        if (nested.kind !== 'admitted') throw new Error('expected nested admission')
        innerEntry = nested.entry
        return 'outer'
      }
    )
    expect(result.kind).toBe('admitted')
    if (result.kind !== 'admitted') throw new Error('expected admission')
    expect(result.entry).toBe(innerEntry)
    expect(registry.get(A)).toBe(innerEntry)
  })

  it('prunes unrelated retirement evidence once a pending candidate resolves elsewhere', () => {
    const registry = new EditorRegistry<string>('workspace')
    const existing = admit(registry)
    if (existing.kind !== 'admitted') throw new Error('expected admission')
    const pending = registry.begin()!
    expect(registry.retire(existing.entry)).toBe(true)
    const records = registry as unknown as { retirements: Map<string, number> }
    expect(records.retirements.size).toBe(1)
    registry.resolveCandidate(pending, B)
    expect(records.retirements.size).toBe(0)
    expect(
      registry.admit(
        pending,
        B,
        () => true,
        () => 'other'
      ).kind
    ).toBe('admitted')
  })
})

it('does not publish an older candidate when a reentrant close retires the same key', () => {
  const registry = new EditorRegistry<string>('workspace')
  const pending = registry.begin()!
  const result = registry.admit(
    pending,
    A,
    () => true,
    () => {
      const fresh = admit(registry)
      if (fresh.kind !== 'admitted') throw new Error('expected admission')
      expect(registry.retire(fresh.entry)).toBe(true)
      return 'old'
    }
  )
  expect(result).toEqual({ kind: 'obsolete' })
  expect(registry.get(A)).toBeUndefined()
})

it('rechecks caller currentness after initialization and cleans up on exceptions', () => {
  const registry = new EditorRegistry<string>('workspace')
  let current = true
  const pending = registry.begin()!
  expect(
    registry.admit(
      pending,
      A,
      () => current,
      () => {
        current = false
        return 'obsolete'
      }
    )
  ).toEqual({ kind: 'obsolete' })
  const throwing = registry.begin()!
  expect(() =>
    registry.admit(
      throwing,
      A,
      () => true,
      () => {
        throw new Error('fixture failure')
      }
    )
  ).toThrow('fixture failure')
  expect(
    registry.admit(
      throwing,
      A,
      () => true,
      () => 'late'
    )
  ).toEqual({ kind: 'obsolete' })
  expect(registry.get(A)).toBeUndefined()
})

it('does not let an already resolved candidate change its canonical key', () => {
  const registry = new EditorRegistry<string>('workspace')
  const pending = registry.begin()!
  expect(registry.resolveCandidate(pending, A)).toBe(true)
  expect(registry.resolveCandidate(pending, B)).toBe(false)
  expect(
    registry.admit(
      pending,
      B,
      () => true,
      () => 'wrong'
    )
  ).toEqual({ kind: 'obsolete' })
  expect(
    registry.admit(
      pending,
      A,
      () => true,
      () => 'right'
    ).kind
  ).toBe('admitted')
})

it('does not return an entry when the currentness check disposes the workspace', () => {
  const registry = new EditorRegistry<string>('workspace')
  expect(admit(registry).kind).toBe('admitted')
  const pending = registry.begin()!
  expect(
    registry.admit(
      pending,
      A,
      () => {
        registry.dispose()
        return true
      },
      () => 'stale'
    )
  ).toEqual({ kind: 'obsolete' })
  expect(registry.get(A)).toBeUndefined()
})

it('exports a serializable opaque entry identity bound to its workspace incarnation', () => {
  const registry = new EditorRegistry<string>('workspace-incarnation')
  const result = admit(registry)
  if (result.kind !== 'admitted') throw new Error('expected admission')
  const restored = JSON.parse(
    JSON.stringify({ workspaceId: result.entry.workspaceId, entryId: result.entry.id })
  )
  expect(restored.workspaceId).toBe('workspace-incarnation')
  expect(restored.entryId).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/)
  expect(registry.getById(restored.workspaceId, restored.entryId)).toBe(result.entry)
  expect(registry.getById('other-workspace', restored.entryId)).toBeUndefined()
  expect(registry.retire(result.entry)).toBe(true)
  expect(registry.getById(restored.workspaceId, restored.entryId)).toBeUndefined()
  const reopened = admit(registry)
  if (reopened.kind !== 'admitted') throw new Error('expected fresh admission')
  expect(reopened.entry.id).not.toBe(restored.entryId)
})

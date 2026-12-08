import { describe, expect, it } from 'vitest'
import { EditorPreviewActivation } from './previewActivation'

describe('editor Preview activation', () => {
  const setup = () => {
    let view: { kind: 'visible'; text: string; revision: number } | { kind: 'concealed' } = {
      kind: 'visible',
      text: '# private',
      revision: 0,
    }
    let eligible = true
    let interaction = 0
    const preview = new EditorPreviewActivation(
      () => view,
      () => eligible,
      () => interaction
    )
    return {
      preview,
      setView: (next: typeof view) => {
        view = next
      },
      setEligible: (next: boolean) => {
        eligible = next
      },
      bump: () => {
        interaction += 1
      },
    }
  }

  it('starts only on an eligible deliberate action and preserves one activation until Edit', () => {
    const f = setup()
    expect(f.preview.project()).toEqual({ kind: 'edit' })
    expect(f.preview.activate()).toBe('started')
    const first = f.preview.project()
    expect(first).toMatchObject({ kind: 'preview', text: '# private', revision: 0 })
    expect(f.preview.activate()).toBe('already_active')
    expect(f.preview.project()).toBe(first)
    f.preview.edit()
    expect(f.preview.project()).toEqual({ kind: 'edit' })
    expect(f.preview.activate()).toBe('started')
    expect(f.preview.project()).not.toBe(first)
  })

  it('removes old output synchronously on accepted revision and permits a new activation', () => {
    const f = setup()
    expect(f.preview.activate()).toBe('started')
    const old = f.preview.project()
    f.setView({ kind: 'visible', text: '# changed', revision: 1 })
    f.preview.acceptedRevision(1)
    expect(f.preview.project()).toEqual({ kind: 'edit' })
    expect(f.preview.activate()).toBe('started')
    expect(f.preview.project()).toMatchObject({ kind: 'preview', text: '# changed', revision: 1 })
    expect(f.preview.project()).not.toBe(old)
  })

  it('persists a failure for the exact accepted revision while fencing obsolete failures', () => {
    const f = setup()
    expect(f.preview.activate()).toBe('started')
    const first = f.preview.project()
    if (first.kind !== 'preview') throw new Error('missing activation')
    expect(f.preview.fail(first.token)).toBe(true)
    expect(f.preview.project()).toMatchObject({ kind: 'failed', revision: 0 })
    f.preview.edit()
    expect(f.preview.activate()).toBe('failed_revision')
    f.setView({ kind: 'visible', text: '# new', revision: 1 })
    f.preview.acceptedRevision(1)
    expect(f.preview.activate()).toBe('started')
    expect(f.preview.fail(first.token)).toBe(false)
    expect(f.preview.project()).toMatchObject({ kind: 'preview', text: '# new', revision: 1 })
  })

  it('clears presentation on loss while retaining failure suppression without leaking it', () => {
    const f = setup()
    expect(f.preview.activate()).toBe('started')
    const first = f.preview.project()
    if (first.kind !== 'preview') throw new Error('missing activation')
    expect(f.preview.fail(first.token)).toBe(true)
    f.setView({ kind: 'concealed' })
    f.preview.presentationLost()
    expect(f.preview.project()).toEqual({ kind: 'concealed' })
    expect(f.preview.fail(first.token)).toBe(false)
    f.setView({ kind: 'visible', text: '# private', revision: 0 })
    expect(f.preview.project()).toEqual({ kind: 'edit' })
    expect(f.preview.activate()).toBe('failed_revision')
  })

  it('refuses eligibility and a reentrant interaction change during the action', () => {
    const f = setup()
    f.setEligible(false)
    expect(f.preview.activate()).toBe('unavailable')
    expect(f.preview.project()).toEqual({ kind: 'edit' })
    let interaction = 0
    const owner = new EditorPreviewActivation(
      () => ({ kind: 'visible', text: 'private', revision: 0 }),
      () => {
        interaction += 1
        return true
      },
      () => interaction
    )
    expect(owner.activate()).toBe('unavailable')
    expect(owner.project()).toEqual({ kind: 'edit' })
  })

  it('rejects an action invalidated by presentation loss inside its own eligibility check', () => {
    let invalidate = true
    const owner = new EditorPreviewActivation(
      () => ({ kind: 'visible', text: 'private', revision: 0 }),
      () => {
        if (invalidate) {
          invalidate = false
          owner.presentationLost()
        }
        return true
      },
      () => 0
    )
    expect(owner.activate()).toBe('unavailable')
    expect(owner.project()).toEqual({ kind: 'edit' })
    expect(owner.activate()).toBe('started')
  })

  it('rejects an old failure if projection reentrantly loses and restores presentation', () => {
    let invalidate = false
    const owner = new EditorPreviewActivation(
      () => {
        if (invalidate) {
          invalidate = false
          owner.presentationLost()
        }
        return { kind: 'visible', text: 'private', revision: 0 }
      },
      () => true,
      () => 0
    )
    expect(owner.activate()).toBe('started')
    const first = owner.project()
    if (first.kind !== 'preview') throw new Error('missing activation')
    invalidate = true
    expect(owner.fail(first.token)).toBe(false)
    expect(owner.project()).toEqual({ kind: 'edit' })
    expect(owner.activate()).toBe('started')
    expect(owner.project()).toMatchObject({ kind: 'preview', text: 'private' })
  })

  it('does not return a successor activation through an obsolete projection call', () => {
    let replace = false
    const owner = new EditorPreviewActivation(
      () => {
        if (replace) {
          replace = false
          owner.presentationLost()
          expect(owner.activate()).toBe('started')
        }
        return { kind: 'visible', text: 'private', revision: 0 }
      },
      () => true,
      () => 0
    )
    expect(owner.activate()).toBe('started')
    const first = owner.project()
    replace = true
    expect(owner.project()).toEqual({ kind: 'concealed' })
    expect(owner.project()).toMatchObject({ kind: 'preview', text: 'private' })
    expect(owner.project()).not.toBe(first)
  })

  it('keeps a still-current preview for metadata-only updates', () => {
    const f = setup()
    expect(f.preview.activate()).toBe('started')
    const first = f.preview.project()
    f.setView({ kind: 'visible', text: '# private', revision: 0 })
    expect(f.preview.project()).toBe(first)
  })

  it('permanently fences the retired entry even if another entry has the same revision', () => {
    const f = setup()
    expect(f.preview.activate()).toBe('started')
    const first = f.preview.project()
    if (first.kind !== 'preview') throw new Error('missing activation')
    f.preview.retire()
    expect(f.preview.project()).toEqual({ kind: 'concealed' })
    expect(f.preview.fail(first.token)).toBe(false)
    f.setView({ kind: 'visible', text: '# another entry', revision: 0 })
    expect(f.preview.activate()).toBe('unavailable')
    f.preview.acceptedRevision(1)
    expect(f.preview.project()).toEqual({ kind: 'concealed' })
  })
})

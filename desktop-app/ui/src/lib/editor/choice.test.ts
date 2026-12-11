import { describe, expect, it } from 'vitest'
import { EditorChoiceOwner, chooseObservedVersion, currentChoice } from './choice'
import { createDraft, editDraft, observeDraft } from './draft'

const codec = { bom: false, newline: 'lf' as const }
const original = { text: 'base', codec, version: 1 }
const entryOwner = Object.freeze({})

describe('exact observed overwrite choice', () => {
  it('retains a deliberate current choice through later local input', () => {
    const observed = observeDraft(createDraft(original), { text: 'remote', codec, version: 2 })
    if (observed.kind !== 'observed') throw new Error('expected observation')
    const choice = chooseObservedVersion(entryOwner, observed.draft, observed.draft.observation!)
    expect(choice).not.toBeNull()
    const edited = editDraft(observed.draft, 'later accepted edit')
    expect(currentChoice(entryOwner, edited, choice!)).toBe(true)
    expect(choice?.version).toBe(2)
  })

  it('does not transfer consent to newer equal bytes or a different observation', () => {
    const observed = observeDraft(createDraft(original), { text: 'remote', codec, version: 2 })
    if (observed.kind !== 'observed') throw new Error('expected observation')
    const choice = chooseObservedVersion(entryOwner, observed.draft, observed.draft.observation!)!
    const newer = observeDraft(observed.draft, { text: 'remote', codec, version: 3 })
    if (newer.kind !== 'observed') throw new Error('expected newer observation')
    expect(currentChoice(entryOwner, newer.draft, choice)).toBe(false)
    expect(
      chooseObservedVersion(entryOwner, newer.draft, { text: 'different', codec, version: 3 })
    ).toBeNull()
    expect(
      chooseObservedVersion(entryOwner, newer.draft, { text: 'remote', codec, version: 2 })
    ).toBeNull()
  })

  it('does not invent a choice from an unobserved or below-floor value', () => {
    const draft = createDraft(original)
    expect(chooseObservedVersion(entryOwner, draft, original)).toBeNull()
    const observed = observeDraft(draft, { text: 'remote', codec, version: 3 })
    if (observed.kind !== 'observed') throw new Error('expected observation')
    expect(
      chooseObservedVersion(entryOwner, observed.draft, { text: 'remote', codec, version: 2 })
    ).toBeNull()
  })

  it('does not transfer a choice to a different live entry with identical bytes and version', () => {
    const first = observeDraft(createDraft(original), { text: 'remote', codec, version: 2 })
    const second = observeDraft(createDraft(original), { text: 'remote', codec, version: 2 })
    if (first.kind !== 'observed' || second.kind !== 'observed')
      throw new Error('expected observations')
    const choice = chooseObservedVersion(entryOwner, first.draft, first.draft.observation!)!
    expect(currentChoice(entryOwner, first.draft, choice)).toBe(true)
    expect(currentChoice(Object.freeze({}), second.draft, choice)).toBe(false)
    expect(currentChoice(undefined as never, second.draft, { ...second.draft.observation! })).toBe(
      false
    )
  })

  it('compares BOM and actual line-ending bytes, including newline-free equivalence', () => {
    const sentCodec = { bom: true, newline: 'crlf' as const }
    const draft = createDraft(original)
    const first = observeDraft(draft, { text: 'no newline', codec: sentCodec, version: 2 })
    if (first.kind !== 'observed') throw new Error('expected observation')
    expect(
      chooseObservedVersion(entryOwner, first.draft, {
        text: 'no newline',
        codec: { bom: true, newline: 'lf' },
        version: 2,
      })
    ).not.toBeNull()
    expect(
      chooseObservedVersion(entryOwner, first.draft, {
        text: 'no newline',
        codec: { bom: false, newline: 'lf' },
        version: 2,
      })
    ).toBeNull()
    const withNewline = observeDraft(first.draft, {
      text: 'one\ntwo',
      codec: sentCodec,
      version: 3,
    })
    if (withNewline.kind !== 'observed') throw new Error('expected observation')
    expect(
      chooseObservedVersion(entryOwner, withNewline.draft, {
        text: 'one\ntwo',
        codec: { bom: true, newline: 'lf' },
        version: 3,
      })
    ).toBeNull()
  })

  it('does not revive an old exact choice or let its callback clear a newer choice', () => {
    const owner = new EditorChoiceOwner(entryOwner)
    const first = observeDraft(createDraft(original), { text: 'remote', codec, version: 2 })
    if (first.kind !== 'observed') throw new Error('expected observation')
    const old = owner.choose(first.draft, first.draft.observation!)!
    const newer = observeDraft(first.draft, { text: 'remote', codec, version: 3 })
    if (newer.kind !== 'observed') throw new Error('expected newer observation')
    expect(owner.current(newer.draft)).toBeNull()
    const current = owner.choose(newer.draft, newer.draft.observation!)!
    expect(current).not.toBe(old)
    expect(owner.revoke(old)).toBe(false)
    expect(owner.current(first.draft)).toBeNull()
    expect(owner.current(newer.draft)).toBe(current)
    expect(owner.revoke(current)).toBe(true)
    expect(owner.current(newer.draft)).toBeNull()
    expect(currentChoice(entryOwner, newer.draft, current)).toBe(false)
  })

  it('does not accept a choice after the entry owner is disposed', () => {
    const owner = new EditorChoiceOwner(entryOwner)
    const observed = observeDraft(createDraft(original), { text: 'remote', codec, version: 2 })
    if (observed.kind !== 'observed') throw new Error('expected observation')
    const choice = owner.choose(observed.draft, observed.draft.observation!)!
    owner.dispose()
    expect(owner.current(observed.draft)).toBeNull()
    expect(currentChoice(entryOwner, observed.draft, choice)).toBe(false)
    expect(owner.revoke(choice)).toBe(false)
    expect(owner.choose(observed.draft, observed.draft.observation!)).toBeNull()
  })

  it('deduplicates a repeated choice for the same exact observed version and bytes', () => {
    const owner = new EditorChoiceOwner(entryOwner)
    const observed = observeDraft(createDraft(original), { text: 'remote', codec, version: 2 })
    if (observed.kind !== 'observed') throw new Error('expected observation')
    const first = owner.choose(observed.draft, observed.draft.observation!)
    expect(first).not.toBeNull()
    expect(owner.choose(observed.draft, observed.draft.observation!)).toBe(first)
    expect(owner.current(observed.draft)).toBe(first)
  })
})

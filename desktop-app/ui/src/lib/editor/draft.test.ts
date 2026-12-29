import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { decodeEditorText, encodeEditorText } from '../../../../src/gfs/editorTextCodec'
import {
  createDraft,
  editDraft,
  observeDraft,
  reconcileVerifiedSave,
  recordAttributedSave,
} from './draft'

const codec = { bom: false, newline: 'lf' as const }
const base = { text: 'original', codec, version: 4 }

describe('editor draft and coherent observations', () => {
  it('retains dirty text and its base when a newer different observation arrives', () => {
    const edited = editDraft(createDraft(base), 'my work')
    const result = observeDraft(edited, { text: 'remote', codec, version: 5 })
    expect(result.kind).toBe('observed')
    if (result.kind !== 'observed') throw new Error('expected observation')
    expect(result.draft.text).toBe('my work')
    expect(result.draft.revision).toBe(1)
    expect(result.draft.base).toEqual(base)
    expect(result.draft.observation).toEqual({ text: 'remote', codec, version: 5 })
    expect(result.draft.verifiedFloor).toBe(5)
  })

  it('does not install an equal-byte observation or infer overwrite consent', () => {
    const result = observeDraft(createDraft(base), { ...base, version: 5 })
    expect(result.kind).toBe('observed')
    if (result.kind !== 'observed') throw new Error('expected observation')
    expect(result.draft.base.version).toBe(4)
    expect(result.draft.text).toBe('original')
    expect(result.draft).not.toHaveProperty('overwriteChoice')
  })

  it('rejects old versions and contradictory content at a previously observed version', () => {
    const first = observeDraft(createDraft(base), { text: 'remote', codec, version: 6 })
    if (first.kind !== 'observed') throw new Error('expected observation')
    expect(observeDraft(first.draft, { ...base, version: 5 }).kind).toBe('stale')
    expect(observeDraft(first.draft, { text: 'different', codec, version: 6 }).kind).toBe(
      'contradictory'
    )
    expect(first.draft.observation?.text).toBe('remote')
  })

  it.each([
    { text: '', codec: { bom: false, newline: 'lf' as const } },
    { text: 'no newline', codec: { bom: true, newline: 'lf' as const } },
    { text: 'α\n猫', codec: { bom: false, newline: 'lf' as const } },
    { text: 'α\n猫', codec: { bom: true, newline: 'crlf' as const } },
  ])('accepts the real codec output for $text', input => {
    const bytes = encodeEditorText(input.text, input.codec)
    const decoded = decodeEditorText(bytes)
    const produced = { ...decoded, version: 4 }
    const result = observeDraft(createDraft(produced), produced)
    expect(result.kind).toBe('observed')
    expect(encodeEditorText(decoded.text, decoded.codec)).toEqual(bytes)
  })

  it('rejects invalid input at the real codec ingress', () => {
    expect(() => decodeEditorText(Uint8Array.from([0xff]))).toThrow()
    expect(() => encodeEditorText('\ud800', codec)).toThrow()
  })

  it('updates an attributable base to the sent snapshot without overwriting later input', () => {
    const sent = { text: 'first edit', codec, ifMatch: 4 }
    const edited = editDraft(editDraft(createDraft(base), sent.text), 'later edit')
    const result = recordAttributedSave(edited, sent, 5)
    expect(result.kind).toBe('recorded')
    if (result.kind !== 'recorded') throw new Error('expected attributed save')
    expect(result.draft.text).toBe('later edit')
    expect(result.draft.revision).toBe(2)
    expect(result.draft.base).toEqual({ text: 'first edit', codec, version: 5 })
    expect(result.draft.verifiedFloor).toBe(5)
  })

  it('does not allow an older save result to replace a newer established base', () => {
    const current = createDraft({ ...base, version: 9 })
    const result = recordAttributedSave(current, { text: 'old', codec, ifMatch: 4 }, 5)
    expect(result.kind).toBe('stale')
    expect(current.base.version).toBe(9)
  })

  it('reconciles a newer equal-byte verification without overwriting later input', () => {
    const sent = { text: 'sent\ntext', codec: { bom: true, newline: 'crlf' as const }, ifMatch: 4 }
    const dirty = editDraft(editDraft(createDraft(base), sent.text), 'later input')
    const observed = observeDraft(dirty, { text: sent.text, codec: sent.codec, version: 7 })
    if (observed.kind !== 'observed') throw new Error('expected observation')
    const result = reconcileVerifiedSave(observed.draft, sent, observed.draft.observation!)
    expect(result.kind).toBe('reconciled')
    if (result.kind !== 'reconciled') throw new Error('expected reconciliation')
    expect(result.draft.base).toEqual({ text: sent.text, codec: sent.codec, version: 7 })
    expect(result.draft.text).toBe('later input')
    expect(result.draft.revision).toBe(2)
  })

  it('requires current held proof, an advanced version and identical bytes', () => {
    const sent = { text: 'sent\ntext', codec: { bom: true, newline: 'crlf' as const }, ifMatch: 4 }
    const initial = editDraft(createDraft(base), sent.text)
    const held = { text: sent.text, codec: sent.codec, version: 5 }
    const observed = observeDraft(initial, held)
    if (observed.kind !== 'observed') throw new Error('expected observation')
    expect(reconcileVerifiedSave(initial, sent, held).kind).not.toBe('reconciled')
    expect(reconcileVerifiedSave(observed.draft, sent, { ...held, version: 4 }).kind).not.toBe(
      'reconciled'
    )
    expect(
      reconcileVerifiedSave(observed.draft, sent, { ...held, codec: { ...sent.codec, bom: false } })
        .kind
    ).not.toBe('reconciled')
    expect(
      reconcileVerifiedSave(observed.draft, sent, {
        ...held,
        codec: { ...sent.codec, newline: 'lf' },
      }).kind
    ).not.toBe('reconciled')
    expect(
      reconcileVerifiedSave(observed.draft, sent, { ...held, text: 'different' }).kind
    ).not.toBe('reconciled')
  })

  it('does not replace a newer established base with older verification', () => {
    const current = createDraft({ ...base, version: 9 })
    const sent = { text: base.text, codec, ifMatch: 4 }
    expect(reconcileVerifiedSave(current, sent, { ...base, version: 5 }).kind).not.toBe(
      'reconciled'
    )
    expect(current.base.version).toBe(9)
  })

  it('uses actual encoded bytes when no newline makes the codec setting immaterial', () => {
    const sent = { text: 'no newline', codec: { bom: true, newline: 'crlf' as const }, ifMatch: 4 }
    const bytes = encodeEditorText(sent.text, sent.codec)
    const decoded = decodeEditorText(bytes)
    expect(decoded.codec.newline).toBe('lf')
    const observed = observeDraft(editDraft(createDraft(base), sent.text), {
      ...decoded,
      version: 5,
    })
    if (observed.kind !== 'observed') throw new Error('expected observation')
    const result = reconcileVerifiedSave(observed.draft, sent, observed.draft.observation!)
    expect(result.kind).toBe('reconciled')
    if (result.kind === 'reconciled')
      expect(encodeEditorText(result.draft.base.text, result.draft.base.codec)).toEqual(bytes)
  })

  it('preserves the sent CRLF codec when later edits add a newline during verification', () => {
    const sent = { text: 'no newline', codec: { bom: true, newline: 'crlf' as const }, ifMatch: 4 }
    const later = editDraft(
      editDraft(createDraft({ ...base, codec: sent.codec }), sent.text),
      'later\nedit'
    )
    const decoded = decodeEditorText(encodeEditorText(sent.text, sent.codec))
    const observed = observeDraft(later, { ...decoded, version: 5 })
    if (observed.kind !== 'observed') throw new Error('expected observation')
    const result = reconcileVerifiedSave(observed.draft, sent, observed.draft.observation!)
    if (result.kind !== 'reconciled') throw new Error('expected reconciliation')
    expect(result.draft.text).toBe('later\nedit')
    expect(encodeEditorText(result.draft.text, result.draft.base.codec)).toEqual(
      encodeEditorText('later\nedit', sent.codec)
    )
  })

  it('rejects verification superseded by a later coherent observation', () => {
    const sent = { text: 'sent', codec, ifMatch: 4 }
    const first = observeDraft(editDraft(createDraft(base), sent.text), {
      text: sent.text,
      codec,
      version: 5,
    })
    if (first.kind !== 'observed') throw new Error('expected observation')
    const newer = observeDraft(first.draft, { text: 'remote', codec, version: 6 })
    if (newer.kind !== 'observed') throw new Error('expected newer observation')
    expect(reconcileVerifiedSave(newer.draft, sent, first.draft.observation!).kind).toBe('unusable')
    expect(newer.draft.base.version).toBe(4)
    expect(newer.draft.verifiedFloor).toBe(6)
  })

  it('keeps the verified floor monotone across ordered coherent observations', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 1000 })), versions => {
        let state = createDraft(base)
        for (const version of versions) {
          const prior = state.verifiedFloor
          const result = observeDraft(state, { ...base, version })
          if (result.kind === 'observed') state = result.draft
          expect(state.verifiedFloor).toBeGreaterThanOrEqual(prior)
        }
      })
    )
  })
})

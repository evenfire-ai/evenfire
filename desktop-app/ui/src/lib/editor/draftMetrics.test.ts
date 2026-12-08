import { expect, it } from 'vitest'
import fc from 'fast-check'
import { EditorTextError, encodeEditorText } from '../../../../src/gfs/editorTextCodec'
import { createDraftMetrics, updateDraftMetrics } from './draftMetrics'

const isWellFormed = (value: string) =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    new TextEncoder().encode(value)
  ) === value

it.each([
  { bom: false, newline: 'lf' as const },
  { bom: true, newline: 'crlf' as const },
])('tracks exact encoded size and invalid surrogate changes without serializing text', codec => {
  let text = ''
  let metrics = createDraftMetrics(text, codec)
  for (const next of [
    'hello\n',
    'hello😀\n',
    'hello\ud800\n',
    'hello😀\n',
    'é\n',
    '',
    '\udc00',
    '😀',
  ]) {
    metrics = updateDraftMetrics(metrics, next)
    text = next
    try {
      const bytes = encodeEditorText(text, codec)
      expect(metrics.invalidSurrogates).toBe(0)
      expect(metrics.encodedBytes).toBe(bytes.length)
    } catch (error) {
      expect(error).toBeInstanceOf(EditorTextError)
      expect((error as EditorTextError).code).toBe('invalid_text')
      expect(metrics.invalidSurrogates).toBeGreaterThan(0)
    }
  }
})

it('matches an independent encoder over changing UTF-16 strings, including split pairs', () => {
  const unit = fc.integer({ min: 0, max: 0xffff }).filter(value => value !== 13)
  const text = fc.array(unit, { maxLength: 64 }).map(units => String.fromCharCode(...units))
  fc.assert(
    fc.property(
      fc.array(text, { minLength: 1, maxLength: 30 }),
      fc.boolean(),
      fc.boolean(),
      (changes, bom, crlf) => {
        const codec = { bom, newline: crlf ? ('crlf' as const) : ('lf' as const) }
        let metrics = createDraftMetrics('', codec)
        for (const value of changes) {
          metrics = updateDraftMetrics(metrics, value)
          const expected =
            new TextEncoder().encode(crlf ? value.replace(/\n/g, '\r\n') : value).length +
            (bom ? 3 : 0)
          expect(metrics.encodedBytes).toBe(expected)
          expect(metrics.invalidSurrogates === 0).toBe(isWellFormed(value))
        }
      }
    ),
    { numRuns: 1000, seed: 12936 }
  )
})

it('matches an independent encoder after insertions and removals at arbitrary UTF-16 offsets', () => {
  const unit = fc.constantFrom(10, 65, 0xe9, 0xd800, 0xdbff, 0xdc00, 0xdfff)
  const operation = fc.tuple(fc.nat(), fc.nat(5), fc.array(unit, { maxLength: 5 }))
  fc.assert(
    fc.property(
      fc.array(operation, { maxLength: 80 }),
      fc.boolean(),
      fc.boolean(),
      (operations, bom, crlf) => {
        const codec = { bom, newline: crlf ? ('crlf' as const) : ('lf' as const) }
        let value = ''
        let metrics = createDraftMetrics(value, codec)
        for (const [offset, remove, inserted] of operations) {
          const start = offset % (value.length + 1)
          value =
            value.slice(0, start) + String.fromCharCode(...inserted) + value.slice(start + remove)
          metrics = updateDraftMetrics(metrics, value)
          const expected =
            new TextEncoder().encode(crlf ? value.replace(/\n/g, '\r\n') : value).length +
            (bom ? 3 : 0)
          expect(metrics.encodedBytes).toBe(expected)
          expect(metrics.invalidSurrogates === 0).toBe(isWellFormed(value))
        }
      }
    ),
    { numRuns: 1000, seed: 12937 }
  )
})

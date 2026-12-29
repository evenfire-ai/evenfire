import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { decodeEditorText, encodeEditorText } from './editorTextCodec.js'

const encoder = new TextEncoder()

describe('editor UTF-8 codec', () => {
  it.each([
    encoder.encode('alpha\nbeta\n'),
    encoder.encode('alpha\r\nbeta\r\n'),
    Uint8Array.from([0xef, 0xbb, 0xbf, ...encoder.encode('alpha\r\nbeta')]),
    encoder.encode('no line ending'),
  ])('round-trips supported bytes exactly', bytes => {
    const decoded = decodeEditorText(bytes)
    expect(encodeEditorText(decoded.text, decoded.codec)).toEqual(bytes)
    expect(decoded.text).not.toContain('\r')
  })

  it('round-trips generated supported text and both codecs', () => {
    const character = fc.integer({ min: 0, max: 0xd7ff }).filter(code => code !== 13)
    fc.assert(
      fc.property(
        fc.array(character, { maxLength: 256 }),
        fc.boolean(),
        fc.boolean(),
        (codes, bom, crlf) => {
          const text = String.fromCharCode(...codes)
          const codec = { bom, newline: crlf ? ('crlf' as const) : ('lf' as const) }
          const bytes = encodeEditorText(text, codec)
          const decoded = decodeEditorText(bytes)
          expect(decoded.text).toBe(text)
          expect(encodeEditorText(decoded.text, decoded.codec)).toEqual(bytes)
        }
      )
    )
  })

  it('counts BOM, CRLF expansion, and multi-byte characters at the byte limit', () => {
    const max = 2 * 1024 * 1024
    const codec = { bom: true, newline: 'crlf' as const }
    const exact = 'a'.repeat(max - 5) + '\n'
    expect(encodeEditorText(exact, codec)).toHaveLength(max)
    expect(() => encodeEditorText(exact + 'a', codec)).toThrow('content_too_large')
    const emoji = 'letter 😀\n'
    expect(decodeEditorText(encodeEditorText(emoji, codec)).text).toBe(emoji)
  })

  it('rejects invalid UTF-8 and mixed or bare CR line endings', () => {
    expect(() => decodeEditorText(Uint8Array.of(0xc3, 0x28))).toThrow('invalid_utf8')
    expect(() => decodeEditorText(encoder.encode('a\r\nb\nc'))).toThrow('unsupported_newlines')
    expect(() => decodeEditorText(encoder.encode('a\rb'))).toThrow('unsupported_newlines')
  })

  it('rejects unpaired surrogates, unnormalized input and oversized bytes', () => {
    const codec = { bom: false, newline: 'lf' as const }
    expect(() => encodeEditorText('\ud800', codec)).toThrow('invalid_text')
    expect(() => encodeEditorText('a\rb', codec)).toThrow('invalid_text')
    expect(() => encodeEditorText('a'.repeat(2 * 1024 * 1024 + 1), codec)).toThrow(
      'content_too_large'
    )
  })
})

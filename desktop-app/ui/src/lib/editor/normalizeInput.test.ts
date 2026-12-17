import { expect, it } from 'vitest'
import { normalizeEditorInput } from './normalizeInput'

it('normalizes mixed local newline input and maps every selection boundary', () => {
  const text = 'a\r\nb\rc'
  const mapped = [0, 1, 2, 2, 3, 4, 5]
  for (let start = 0; start <= text.length; start += 1) {
    for (let end = start; end <= text.length; end += 1) {
      expect(normalizeEditorInput(text, { start, end })).toEqual({
        text: 'a\nb\nc',
        selection: { start: mapped[start], end: mapped[end] },
      })
    }
  }
})

it('preserves existing LF text and rejects stale or invalid selection offsets', () => {
  expect(normalizeEditorInput('a\nb', { start: 1, end: 3 })).toEqual({
    text: 'a\nb',
    selection: { start: 1, end: 3 },
  })
  for (const selection of [
    { start: -1, end: 0 },
    { start: 2, end: 1 },
    { start: 0, end: 4 },
    { start: 0.5, end: 1 },
    { start: 0, end: Infinity },
  ])
    expect(() => normalizeEditorInput('abc', selection)).toThrow(RangeError)
})

it('counts selections in native UTF-16 offsets around surrogate pairs and CRLF', () => {
  expect(normalizeEditorInput('🙂\r\nx', { start: 2, end: 5 })).toEqual({
    text: '🙂\nx',
    selection: { start: 2, end: 4 },
  })
  expect(normalizeEditorInput('🙂\r', { start: 3, end: 3 })).toEqual({
    text: '🙂\n',
    selection: { start: 3, end: 3 },
  })
})

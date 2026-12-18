import { describe, expect, it } from 'vitest'
import * as fc from 'fast-check'
import { redactArtifactBuffer } from '../../artifacts/artifactRedaction'

describe('redactArtifactBuffer', () => {
  it('redacts longer overlapping secret values before shorter substrings', () => {
    const longSecret = 'XAABBYY'
    const shortSecret = 'AABB'
    const { buffer, redactedCount } = redactArtifactBuffer(Buffer.from(longSecret, 'utf-8'), [
      { name: 'SHORT', value: shortSecret },
      { name: 'LONG', value: longSecret },
    ])

    expect(redactedCount).toBe(1)
    expect(buffer.toString('utf-8')).toBe('[REDACTED:LONG]')
  })

  describe('a secret that JSON writes escaped', () => {
    const redact = (text: string, entries: Array<{ name: string; value: string }>) => {
      const { buffer, redactedCount } = redactArtifactBuffer(Buffer.from(text, 'utf-8'), entries)
      return { text: buffer.toString('utf-8'), redactedCount }
    }
    const jsonForm = (value: string) => JSON.stringify(value).slice(1, -1)

    it('is redacted inside a JSON file, which stays valid', () => {
      const value = 'fixture"pa\\ss\n7781'
      const file = JSON.stringify({ key: value })
      expect(file).not.toContain(value)

      const result = redact(file, [{ name: 'K', value }])

      expect(result.text).not.toContain(jsonForm(value))
      expect(JSON.parse(result.text)).toEqual({ key: '[REDACTED:K]' })
      expect(result.redactedCount).toBe(1)
    })

    it('is replaced whole when its plain value is part of its escaped form', () => {
      const value = '\\abcd-7781'
      const file = JSON.stringify({ key: value })
      expect(file).toContain(value)

      expect(redact(file, [{ name: 'K', value }]).text).toBe('{"key":"[REDACTED:K]"}')
    })

    it('is replaced whole when its escaped form holds a longer plain value of another secret', () => {
      const inner = { name: 'INNER', value: '\\"\\"\\"' }
      const outer = { name: 'OUTER', value: 'z""""' }
      const file = JSON.stringify({ key: outer.value })
      expect(file).toContain(inner.value)
      expect(inner.value.length).toBeGreaterThan(outer.value.length)

      expect(redact(file, [inner, outer]).text).toBe('{"key":"[REDACTED:OUTER]"}')
    })

    it('is ignored when the value is shorter than four characters, even if its escaped form is not', () => {
      const value = 'a"b'
      const file = JSON.stringify({ key: value })
      expect(jsonForm(value)).toHaveLength(4)

      expect(redact(file, [{ name: 'K', value }])).toEqual({ text: file, redactedCount: 0 })
    })

    it('counts once when the file holds it both plain and escaped', () => {
      const value = 'fixture"pa\\ss-7781'
      const file = `${JSON.stringify({ key: value })}\n${value}`

      expect(redact(file, [{ name: 'K', value }])).toEqual({
        text: '{"key":"[REDACTED:K]"}\n[REDACTED:K]',
        redactedCount: 1,
      })
    })

    it('never survives in either form', () => {
      // No character of the marker: with them the marker could spell the value
      // again next to the surrounding text.
      const value = fc
        .array(fc.constantFrom('"', '\\', '\n', 'a', 'n', 'u', '0', '7', '-', ' ', 'ñ'), {
          minLength: 4,
          maxLength: 12,
        })
        .map(chars => chars.join(''))
      fc.assert(
        fc.property(value, v => {
          const result = redact(`${JSON.stringify({ key: v })}\n${v}`, [{ name: 'K', value: v }])
          expect(result.redactedCount).toBe(1)
          expect(result.text).not.toContain(v)
          expect(result.text).not.toContain(jsonForm(v))
        }),
        { numRuns: 2000 }
      )
    })
  })
})

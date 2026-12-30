import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { shownName } from '../src/services/shownName.js'

describe('shownName', () => {
  it.each([
    ['a plain name', 'Ana Fixture', 'Ana Fixture'],
    ['a name with spaces around it', '  Ana Fixture \t', 'Ana Fixture'],
    ['line breaks', 'Ana\r\n Fix\u2028ture\u2029', 'Ana Fixture'],
    ['control characters', 'Ana\u0000 \u001b[1mFixture\u0085', 'Ana [1mFixture'],
    ['zero-width and direction characters', '\u200bAna\u202e Fix\u2066ture\ufeff', 'Ana Fixture'],
    ['spaces behind an invisible character', '\u200b  Ana  \u200b', 'Ana'],
    ['letters with accents and other scripts', 'Zoë Ñandú 山田', 'Zoë Ñandú 山田'],
  ])('cleans %s', (_label, name, expected) => {
    expect(shownName(name)).toBe(expected)
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an empty text', ''],
    ['spaces', '   '],
    ['invisible characters only', '\u200b\u3164\u2060\n'],
  ])('has no shown name for %s', (_label, name) => {
    expect(shownName(name)).toBeNull()
  })

  it.each([
    ['an address', 'ana@example.test'],
    ['an address inside a name', 'Ana (ana@example.test) Fixture'],
    ['an address split by an invisible character', 'ana@exam\u200bple.te\u00adst'],
    ['an address split by a line break', 'ana@\nexample.test'],
    ['an address that crosses the 80th code point', `${'a'.repeat(75)}@example.test`],
    ['an address after the 80th code point', `${'a'.repeat(90)} ana@example.test`],
  ])('has no shown name for %s', (_label, name) => {
    expect(shownName(name)).toBeNull()
  })

  it.each(['Ana @ Fixture', '@ana.fixture', 'ana@fixture', 'ana@fixture.', 'ana@.x', 'R.D. @home'])(
    'keeps %s, which holds no address',
    name => {
      expect(shownName(name)).toBe(name)
    }
  )

  it('cuts at 80 code points, never inside a character', () => {
    expect(shownName('a'.repeat(80))).toBe('a'.repeat(80))
    expect(shownName('a'.repeat(81))).toBe('a'.repeat(80))
    expect(shownName('😀'.repeat(81))).toBe('😀'.repeat(80))
  })

  it('finds the same addresses as the regular expression', () => {
    let withAddress = 0
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('a', '@', '.', ' ', '\u00a0'), { minLength: 1, maxLength: 12 }),
        characters => {
          const text = characters.join('').trim()
          fc.pre(text !== '')
          const holdsAddress = /\S+@\S+\.\S+/.test(text)
          if (holdsAddress) withAddress += 1
          expect(shownName(text)).toBe(holdsAddress ? null : text)
        }
      ),
      { numRuns: 5000, seed: 20261223 }
    )
    expect(withAddress).toBeGreaterThan(100)
  })
})

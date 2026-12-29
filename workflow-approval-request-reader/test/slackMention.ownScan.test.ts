import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  mentionsOwnBot,
  ownMentionLengthAt,
  withoutLeadingOwnMention,
  withoutOwnMentions,
} from '../src/slackMention.js'

/**
 * The own-mention functions build the `<@ID` opening once per call and read every label
 * close from one cursor. That changes where the work is done, not the result: on every
 * input they return what the functions they replaced returned. The reference below is
 * those earlier bodies, copied unchanged, with the id rebuilt at every index and a fresh
 * `indexOf` for every label.
 */
const reference = {
  ownMentionLengthAt(text: string, index: number, botUserId: string): number {
    const opening = `<@${botUserId}`
    if (!text.startsWith(opening, index)) return 0
    const after = index + opening.length
    const next = text.charAt(after)
    if (next === '>') return after + 1 - index
    if (next !== '|') return 0
    const close = text.indexOf('>', after + 1)
    return close === -1 ? 0 : close + 1 - index
  },
  withoutLeadingOwnMention(text: string, botUserId: string): string {
    const length = reference.ownMentionLengthAt(text, 0, botUserId)
    return length === 0 ? text : text.slice(length)
  },
  withoutOwnMentions(text: string, botUserId: string): string {
    let result = ''
    let index = 0
    while (index < text.length) {
      const length = reference.ownMentionLengthAt(text, index, botUserId)
      if (length > 0) {
        result += ' '
        index += length
      } else {
        result += text.charAt(index)
        index += 1
      }
    }
    return result
  },
  mentionsOwnBot(text: string, botUserId: string): boolean {
    const opening = `<@${botUserId}`
    for (
      let index = text.indexOf(opening);
      index !== -1;
      index = text.indexOf(opening, index + 1)
    ) {
      if (reference.ownMentionLengthAt(text, index, botUserId) > 0) return true
    }
    return false
  },
}

const TOKENS = ['<', '@', 'A', 'B', '|', '>', ' ', '<@A', '<@AB', '<@A|', '<@A>', 'x'] as const
// Ids made of A-Z0-9 and ids outside it: a lower-case id, the empty id, and ids that hold
// `<`, `|` or `>`.
const IDS = ['A', 'AB', 'B', 'AA', 'a', '', '<', 'A|', 'A>'] as const

const textArbitrary = fc
  .array(fc.constantFrom(...TOKENS), { maxLength: 13 })
  .map(tokens => tokens.join(''))

function assertSameAsReference(text: string, id: string): void {
  expect(withoutOwnMentions(text, id)).toBe(reference.withoutOwnMentions(text, id))
  expect(mentionsOwnBot(text, id)).toBe(reference.mentionsOwnBot(text, id))
  expect(withoutLeadingOwnMention(text, id)).toBe(reference.withoutLeadingOwnMention(text, id))
  for (let index = 0; index <= text.length; index += 1) {
    expect(ownMentionLengthAt(text, index, id)).toBe(reference.ownMentionLengthAt(text, index, id))
  }
}

describe('the own-mention functions return what the earlier bodies returned', () => {
  it('on generated texts and ids', () => {
    let withOwnMention = 0
    let withoutOwnMention = 0
    fc.assert(
      fc.property(textArbitrary, fc.constantFrom(...IDS), (text, id) => {
        if (reference.mentionsOwnBot(text, id)) withOwnMention += 1
        else withoutOwnMention += 1
        assertSameAsReference(text, id)
      }),
      { numRuns: 20_000 }
    )
    // Witness: the run covered texts in which the reference finds an own mention and
    // texts in which it finds none.
    expect(withOwnMention).toBeGreaterThan(0)
    expect(withoutOwnMention).toBeGreaterThan(0)
  })

  // Ids outside A-Z0-9 are asserted by value: the comparison is on the whole opening,
  // then the character after it, whatever the id is made of. Columns: id, text, an index,
  // `withoutOwnMentions`, `mentionsOwnBot`, `withoutLeadingOwnMention`,
  // `ownMentionLengthAt` at that index.
  const FIXED = [
    ['a', 'x <@a> y', 2, 'x   y', true, 'x <@a> y', 4],
    ['a', '<@a|label> y', 0, '  y', true, ' y', 10],
    ['A|', '<@A|> y', 0, '  y', true, ' y', 5],
    ['A|', '<@A| no close', 0, '<@A| no close', false, '<@A| no close', 0],
    ['A>', '<@A>> y', 0, '  y', true, ' y', 5],
    ['A>', '<@A> y', 0, '<@A> y', false, '<@A> y', 0],
    ['<', '<@<> y <@<|z>', 7, '  y  ', true, ' y <@<|z>', 6],
    ['', '<@> y <@|z>', 6, '  y  ', true, ' y <@|z>', 5],
    ['', 'no mention at all', 0, 'no mention at all', false, 'no mention at all', 0],
  ] as const

  it.each(FIXED)(
    'id %j in %j',
    (id, text, index, withoutAll, mentions, withoutLeading, lengthAtIndex) => {
      expect(withoutOwnMentions(text, id)).toBe(withoutAll)
      expect(mentionsOwnBot(text, id)).toBe(mentions)
      expect(withoutLeadingOwnMention(text, id)).toBe(withoutLeading)
      expect(ownMentionLengthAt(text, index, id)).toBe(lengthAtIndex)
      assertSameAsReference(text, id)
    }
  )

  it('the fixed examples include texts with and without an own mention', () => {
    expect(FIXED.filter(row => row[4]).length).toBeGreaterThan(0)
    expect(FIXED.filter(row => !row[4]).length).toBeGreaterThan(0)
  })
})

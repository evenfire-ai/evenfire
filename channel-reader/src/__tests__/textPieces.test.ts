import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { markdownTokens } from '../channels/markdownFences'
import {
  REST_NOT_SENT_NOTICE,
  sendPieces,
  splitMarkdownMessage,
  splitMessage,
} from '../channels/textPieces'
import { logged } from '../testSupport/providerHarness'

const SPACE = /\s/

/** What `splitMessage` promises for a text longer than the limit. */
function expectWholeText(text: string, pieces: string[], limit: number): void {
  let at = 0
  for (const piece of pieces) {
    // Between two pieces, and before the first, only white space was dropped.
    while (!text.startsWith(piece, at)) {
      expect(text.charAt(at)).toMatch(SPACE)
      at += 1
    }
    at += piece.length
    expect(piece.length).toBeLessThanOrEqual(limit)
    expect(piece.trim()).not.toBe('')
    // A text split inside a pair does not survive a round trip through UTF-8.
    expect(Buffer.from(piece, 'utf8').toString('utf8')).toBe(piece)
  }
  expect(text.slice(at).trim()).toBe('')
}

describe('splitMessage', () => {
  it('keeps every text whole, within the limit, for any text and limit', () => {
    const words = fc
      .array(fc.constantFrom('a', 'bcd', ' ', '  ', '\n', '\n\n', '😀', '👩‍👩‍👧', 'é', '.'), {
        maxLength: 120,
      })
      .map(parts => parts.join(''))
    let split = 0
    fc.assert(
      fc.property(words, fc.integer({ min: 2, max: 40 }), (text, limit) => {
        const pieces = splitMessage(text, limit)
        if (text.length <= limit || !text.trim()) {
          expect(pieces).toEqual([text])
          return
        }
        expectWholeText(text, pieces, limit)
        expect(pieces.length).toBeLessThanOrEqual((3 * text.length) / limit + 3)
        if (pieces.length > 1) split += 1
      }),
      { numRuns: 2_000 }
    )
    // Enough of the random texts were really split.
    expect(split).toBeGreaterThan(200)
  })

  it.each([
    ['at the last line break that fits', 'one\ntwo three four', 12, ['one', 'two three', 'four']],
    ['at the last space when there is no line break', 'one two three', 9, ['one two', 'three']],
    ['at the limit when there is neither', 'abcdefghij', 4, ['abcd', 'efgh', 'ij']],
    ['before an emoji that the limit would break', 'abc😀def', 4, ['abc', '😀de', 'f']],
    ['after dropping the white space it starts with', '\n\n\nabcdef', 4, ['abcd', 'ef']],
  ])('cuts %s', (_name, text, limit, pieces) => {
    expect(splitMessage(text, limit)).toEqual(pieces)
  })

  it('gives one piece, as it came, for a long text of white space only', () => {
    expect(splitMessage(' \n '.repeat(10), 5)).toEqual([' \n '.repeat(10)])
  })
})

describe('splitMarkdownMessage', () => {
  /** The lines inside the code blocks of `text`, without the marker lines. */
  const codeOf = (text: string): string[] =>
    markdownTokens(text)
      .filter(token => token.code)
      .flatMap(token => token.text.trimEnd().split('\n').slice(1, -1))

  it('keeps every code line whole and inside a block, for any text and limit', () => {
    // No line is longer than what one message holds of a block.
    const line = fc.constantFrom('a = 1', '    b', '', '  😀', '- c d')
    const block = fc
      .tuple(
        fc.constantFrom('```', '```py', '~~~~'),
        fc.array(line, { minLength: 1, maxLength: 12 })
      )
      .map(([opening, lines]) => [opening, ...lines, opening.replace('py', '')].join('\n') + '\n')
    const prose = fc
      .array(fc.constantFrom('one ', 'two', '\n', '\n\n', '😀'), { maxLength: 20 })
      .map(parts => `${parts.join('')}\n`)
    let cutBlocks = 0
    fc.assert(
      fc.property(
        fc.array(fc.oneof(block, prose), { minLength: 1, maxLength: 6 }).map(all => all.join('')),
        fc.integer({ min: 26, max: 70 }),
        (text, limit) => {
          const pieces = splitMarkdownMessage(text, limit)
          expect(pieces.flatMap(codeOf)).toEqual(codeOf(text))
          if (pieces.length === 1) return
          for (const piece of pieces) {
            expect(piece.length).toBeLessThanOrEqual(limit)
            expect(piece.trim()).not.toBe('')
          }
          const blocks = (one: string) => markdownTokens(one).filter(token => token.code)
          const fits = blocks(text).filter(token => token.text.length <= limit)
          for (const each of fits) {
            expect(pieces.some(piece => `${piece}\n`.includes(each.text))).toBe(true)
          }
          if (fits.length < blocks(text).length) cutBlocks += 1
        }
      ),
      { numRuns: 2_000 }
    )
    expect(cutBlocks).toBeGreaterThan(200)
  })

  it('cuts a text without code blocks where splitMessage does', () => {
    const text = 'one two\nthree four five\n    six seven eight'
    for (let limit = 2; limit <= text.length; limit += 1) {
      expect(splitMarkdownMessage(text, limit)).toEqual(splitMessage(text, limit))
    }
  })

  it.each([
    [
      'starts a message with a block that does not fit after the text before it',
      'See the code:\n```\none\ntwo\n```\nDone.',
      22,
      ['See the code:\n', '```\none\ntwo\n```\nDone.'],
    ],
    [
      'cuts a longer block between lines, with its indentation and its opening line',
      '```py\nif a:\n    b()\n    c()\n```\nDone.',
      27,
      ['```py\nif a:\n    b()\n```', '```py\n    c()\n```\nDone.'],
    ],
    [
      'cuts a line longer than a message',
      '```\nabcdefghijklmnop\n```',
      20,
      ['```\nabcdefghijkl\n```', '```\nmnop\n```'],
    ],
    [
      'closes a block that the text leaves open',
      '```\naaaa\nbbbb\ncccc\ndddd',
      20,
      ['```\naaaa\nbbbb\n```', '```\ncccc\ndddd\n```'],
    ],
    [
      'does not repeat a very long opening line',
      '```abcdefghij\nk l m n o p',
      22,
      ['```abcdefghij', 'k l m n o p'],
    ],
  ])('%s', (_name, text, limit, pieces) => {
    expect(splitMarkdownMessage(text, limit)).toEqual(pieces)
  })
})

describe('sendPieces', () => {
  let errors: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })
  afterEach(() => errors.mockRestore())

  /** Refuses the posts at `refused` positions. */
  function posts(...refused: number[]) {
    const texts: string[] = []
    const post = vi.fn(async (text: string) => {
      texts.push(text)
      if (refused.includes(texts.length - 1)) throw new Error('refused by the provider')
      return `id-${texts.length}`
    })
    return { texts, post }
  }

  it('returns the id of the first piece and passes each position', async () => {
    const { texts, post } = posts()
    await expect(sendPieces({ channelType: 'teams', pieces: ['a', 'b'], post })).resolves.toBe(
      'id-1'
    )
    expect(texts).toEqual(['a', 'b'])
    expect(post.mock.calls.map(call => (call as unknown[])[1])).toEqual([0, 1])
    expect(errors).not.toHaveBeenCalled()
  })

  it('rejects when the first piece is refused, and posts nothing else', async () => {
    const { texts, post } = posts(0)
    await expect(sendPieces({ channelType: 'teams', pieces: ['a', 'b'], post })).rejects.toThrow(
      'refused by the provider'
    )
    expect(texts).toEqual(['a'])
  })

  it('stops at a refused later piece and says so', async () => {
    const { texts, post } = posts(1)
    await expect(sendPieces({ channelType: 'teams', pieces: ['a', 'b', 'c'], post })).resolves.toBe(
      'id-1'
    )
    expect(texts).toEqual(['a', 'b', REST_NOT_SENT_NOTICE])
    expect(logged(errors, 'message_incomplete')).toMatchObject([
      { level: 'error', channelType: 'teams', piecesSent: 1, piecesTotal: 3 },
    ])
  })

  it('counts what was sent before the call: a refused first piece then gets the notice', async () => {
    const { texts, post } = posts(0)
    await expect(
      sendPieces({ channelType: 'telegram', pieces: ['b', 'c'], post, alreadySent: 1 })
    ).resolves.toBeUndefined()
    expect(texts).toEqual(['b', REST_NOT_SENT_NOTICE])
    expect(logged(errors, 'message_incomplete')).toMatchObject([
      { channelType: 'telegram', piecesSent: 1, piecesTotal: 3 },
    ])
  })

  it('logs a refused notice and still resolves', async () => {
    const { texts, post } = posts(1, 2)
    await expect(sendPieces({ channelType: 'teams', pieces: ['a', 'b'], post })).resolves.toBe(
      'id-1'
    )
    expect(texts).toEqual(['a', 'b', REST_NOT_SENT_NOTICE])
    expect(logged(errors, 'message_incomplete_notice_failed')).toHaveLength(1)
  })
})

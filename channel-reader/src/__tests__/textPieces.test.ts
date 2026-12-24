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

/** Exactly `length` characters of prose, with a blank line every sixth line. */
function prose(length: number): string {
  let text = ''
  for (let line = 1; text.length < length; line += 1) {
    text += `lorem ipsum dolor sit amet consectetur adipiscing elit\n${line % 6 === 0 ? '\n' : ''}`
  }
  return `${text.slice(0, length - 1)}\n`
}

/** A fenced block of exactly `length` characters, as it is written in an answer. */
function block(length: number, opening = '```', closing = '```'): string {
  let code = ''
  for (let line = 0; code.length < length; line += 1) code += `const v${line} = f(${line})\n`
  return `${opening}\n${code.slice(0, length - opening.length - closing.length - 3)}\n${closing}\n`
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

  it('reads on past a closing marker that has text after it, as Markdown does', () => {
    const opening = '```ts\n'
    const closing = '\n```'
    const code = `a = 1\n\`\`\` The value is one.\n${'one two '.repeat(20)}`
    const text = opening + code
    expect(markdownTokens(text)).toEqual([{ code: true, text }])

    const pieces = splitMarkdownMessage(text, 60)
    expect(pieces.length).toBeGreaterThan(2)
    for (const piece of pieces) {
      expect(piece.startsWith(opening)).toBe(true)
      expect(piece.endsWith(closing)).toBe(true)
    }
    const sent = pieces.map(piece => piece.slice(opening.length, -closing.length)).join('')
    expect(sent.replaceAll('\n', '')).toBe(code.replaceAll('\n', ''))
  })

  it('puts no text that follows a closed block inside a block', () => {
    const words = (text: string) => text.match(/word/g)?.length ?? 0
    let cutBlocks = 0
    for (let codeLines = 1; codeLines <= 12; codeLines += 1) {
      const block = `\`\`\`ts\n${'x = 1\n'.repeat(codeLines)}\`\`\`\n`
      const text = block + 'word '.repeat(60)
      for (let limit = 40; limit <= 90; limit += 1) {
        const pieces = splitMarkdownMessage(text, limit)
        const tokens = pieces.flatMap(markdownTokens)
        const inCode = tokens.filter(token => token.code).map(token => token.text)
        expect(inCode.join('').match(/x = 1/g)).toHaveLength(codeLines)
        expect(words(inCode.join(''))).toBe(0)
        expect(words(pieces.join(''))).toBe(60)
        if (block.length > limit) cutBlocks += 1
      }
    }
    expect(cutBlocks).toBeGreaterThan(100)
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

describe('splitMarkdownMessage with fences that the reader may not see', () => {
  const LIMIT = 26_000
  const split = (text: string) => splitMarkdownMessage(text, LIMIT)
  const asProse = (text: string) => splitMessage(text, LIMIT)
  const startsWithFence = (piece: string) => /^ {0,3}(`{3,}|~{3,})/.test(piece)
  const fenceLines = (text: string) => text.match(/^.*(`{3,}|~{3,}).*$/gm)?.length ?? 0

  /** The text is over the limit, holds the fences the test wrote, and is all prose. */
  function expectAllProse(text: string): void {
    expect(text.length).toBeGreaterThan(LIMIT)
    expect(fenceLines(text)).toBeGreaterThanOrEqual(2)
    expect(markdownTokens(text)).toEqual([{ code: false, text }])
    expect(split(text)).toEqual(asProse(text))
    // The first piece can start with the first fence of the text.
    expect(split(text).slice(1).filter(startsWithFence)).toEqual([])
  }

  it.each(['1. ', '10. ', '- ', '* ', '+ ', '1) ', '> ', '> - ', '\t', '    '])(
    'does not take the closing line for an opening after an opening behind %j',
    marker => {
      for (const indent of ['', '   ']) {
        expectAllProse(`${marker}\`\`\`bash\n   npm ci\n${indent}\`\`\`\n${prose(30_000)}`)
      }
    }
  )

  it('reads no block when each one is opened behind a marker', () => {
    const step = (n: number) => `${n}. \`\`\`bash\n   npm ci\n   \`\`\`\n`
    // After an odd number of steps the closing line of the last one stays open.
    expectAllProse(`${step(1)}${step(2)}${step(3)}${prose(30_000)}`)
  })

  it('reads as text the blocks after one that it does not see end', () => {
    expectAllProse(`- \`\`\`bash\n  npm ci\n${prose(24_000)}${block(6_000, '```yaml')}Done.`)
  })

  it('keeps the block before a step whose opening it cannot see', () => {
    const code = block(3_000)
    const pieces = split(
      `${prose(24_000)}${code}1. \`\`\`bash\n   npm ci\n   \`\`\`\n${prose(30_000)}`
    )
    expect(pieces[0]).toBe(prose(24_000))
    expect(pieces[1]!.startsWith(code)).toBe(true)
    expect(pieces.slice(2).filter(startsWithFence)).toEqual([])
  })

  it.each([
    ['two steps', '1. ```bash\n   npm ci\n   ```\n2. ```bash\n   npm test\n   ```\n'],
    ['a step and a small block', `1. \`\`\`bash\n   npm ci\n   \`\`\`\n${block(500, '```yaml')}`],
  ])('keeps the block after %s whose opening it cannot see', (_name, start) => {
    const code = block(6_000, '```yaml')
    const text = `${start}${prose(23_000)}${code}${prose(3_000)}`
    const pieces = split(text)
    expect(pieces).toEqual([`${start}${prose(23_000)}`, `${code}${prose(3_000)}`])
    expect(asProse(text)).not.toEqual(pieces)
  })

  it.each(
    ['  ', '   '].flatMap(opening =>
      ['    ', '\t', '> ', '- '].map(closing => [opening, closing] as const)
    )
  )('does not run a block opened after %j past a closing line after %j', (opening, closing) => {
    expectAllProse(`${opening}\`\`\`bash\n${opening}npm ci\n${closing}\`\`\`\n${prose(30_000)}`)
  })

  it.each(['    ```js', '    ~~~', '    ``', 'x ```'])(
    'goes on reading a block at a line that cannot close it: %j',
    line => {
      const code = `   \`\`\`\n   a\n${line}\n   b\n   \`\`\`\n`
      expect(markdownTokens(`one\n${code}two\n`)).toEqual([
        { code: false, text: 'one\n' },
        { code: true, text: code },
        { code: false, text: 'two\n' },
      ])
    }
  )

  const nested = (fence: string, opening: string, closing: string) =>
    `${opening}md\n1. step\n\n${fence}bash\n    npm ci\n${fence}\n${'a = 1\n'.repeat(900)}${closing}\n`

  it.each([
    ['at column 0, a fence after 4 spaces', nested('    ```', '```', '```')],
    ['at column 0, a fence after a list marker', nested('- ```', '```', '```')],
    ['at column 0, a fence after a quote marker', nested('> ```', '```', '```')],
    ['at column 0, a fence after a tab', nested('\t```', '```', '```')],
    ['at column 1, a fence after 4 spaces', nested('    ```', ' ```', ' ```')],
    ['with tildes, a fence after 4 spaces', nested('    ~~~', '~~~', '~~~')],
  ])('keeps a block whole that is opened %s inside', (_name, code) => {
    const text = `${prose(24_000)}${code}Done.`
    expect(markdownTokens(text).filter(token => token.code)).toEqual([{ code: true, text: code }])
    expect(split(text)).toEqual([prose(24_000), `${code}Done.`])
    expect(asProse(text)).not.toEqual(split(text))
  })

  it.each(['  ```', '   ```'])('reads as prose a block opened by %j around another one', fence => {
    expectAllProse(`${prose(24_000)}${nested('    ```', fence, fence)}Done.`)
  })

  it.each([
    ['a block written after 4 spaces', '    ```\n    npm ci\n    ```\n'],
    ['a quoted block', '> ```\n> npm ci\n> ```\n'],
    ['a fence named in a sentence', 'Close it with ``` on its own line.\n'],
    ['a run of code in a sentence', 'use ```x``` here\n'],
    ['a hyphen that is no list marker', '-```\n'],
  ])('keeps the block at the cut after %s', (_name, before) => {
    const code = block(6_000)
    const text = `${before}${prose(24_000)}${code}Done.`
    expect(split(text)).toEqual([`${before}${prose(24_000)}`, `${code}Done.`])
    expect(asProse(text)).not.toEqual(split(text))
  })

  it('keeps a longer fence that quotes a shorter one', () => {
    const code = `\`\`\`\`md\n\`\`\`\n${'a = 1\n'.repeat(900)}\`\`\`\n\`\`\`\`\n`
    expect(split(`${prose(24_000)}${code}Done.`)).toEqual([prose(24_000), `${code}Done.`])
  })

  // What the reader still gets wrong. Each case states what is sent today.
  describe('known gaps', () => {
    it('reads no block in a text with CR LF line breaks', () => {
      const text = `${prose(24_000)}${block(6_000)}Done.`.replaceAll('\n', '\r\n')
      expect(fenceLines(text)).toBe(2)
      expect(split(text)).toEqual(asProse(text))
    })

    it.each([
      ['an opening after words on its line', 'Run: ```bash\nnpm ci\n'],
      ['an opening line that ends in CR', '```bash\r\nnpm ci\n'],
      [
        'two fences it cannot see, the opening and one inside the block',
        '- ```md\n  text\n      ```\n  more\n',
      ],
    ])('takes a closing line for an opening after %s', (_name, start) => {
      const pieces = split(`${prose(10_000)}${start}\`\`\`\n${prose(20_000)}`)
      expect(pieces[0]).toBe(`${prose(10_000)}${start}`)
      expect(pieces[1]!.startsWith('```\nlorem')).toBe(true)
    })

    it('reads one block when its closing line is less indented than its list item', () => {
      const code = '  ```bash\n  npm ci\n```\n'
      expect(markdownTokens(`- step\n${code}two\n`)).toEqual([
        { code: false, text: '- step\n' },
        { code: true, text: code },
        { code: false, text: 'two\n' },
      ])
    })

    it('keeps a block whole whose closing line after 4 spaces ends the text', () => {
      const code = `  \`\`\`\n${'a = 1\n'.repeat(900)}    \`\`\``
      expect(split(`${prose(24_000)}${code}`)).toEqual([prose(24_000), code])
    })

    it('runs a block at the margin past a closing line after 4 spaces', () => {
      const pieces = split(`${prose(24_000)}\`\`\`\nnpm ci\n    \`\`\`\n${prose(4_000)}`)
      expect(pieces[0]).toBe(prose(24_000))
      expect(pieces[1]!.startsWith('```\nnpm ci\n    ```\n')).toBe(true)
    })
  })

  it('keeps every block that both readings find, for any text and limit', () => {
    type Part = { text: string; code?: string; unseen?: boolean; nested?: boolean }
    const lines = (from: string[], minLength: number, maxLength: number) =>
      fc.array(fc.constantFrom(...from), { minLength, maxLength })
    const words = lines(['one two', '', 'see ``` here', 'use ```x``` now', '- item'], 0, 20).map(
      (all): Part => ({ text: all.map(line => `${line}\n`).join('') })
    )
    const seen = fc.constantFrom('```', '```py', '~~~~', '````md').chain(opening => {
      const closing = opening.replace(/py|md/, '')
      const inner = ['    ', '- ', '> ', '\t'].map(before => `${before}${closing}`)
      const other = opening.startsWith('`') ? '~~~' : '```'
      return lines(['a = 1', '    b', '', '- c d', other, '```js', ...inner], 1, 12).map(
        (all): Part => {
          const code = [opening, ...all, closing, ''].join('\n')
          return { text: code, code, nested: all.some(line => inner.includes(line)) }
        }
      )
    })
    const unseenPair = fc
      .constantFrom('    ', '\t', '> ')
      .map((before): Part => ({ text: `${before}\`\`\`\n${before}a = 1\n${before}\`\`\`\n` }))
    const unseenOpening = fc
      .tuple(fc.constantFrom('1. ', '10. ', '- ', '> '), fc.integer({ min: 0, max: 3 }))
      .map(
        ([marker, indent]): Part => ({
          text: `${marker}\`\`\`bash\nnpm ci\n${' '.repeat(indent)}\`\`\`\n`,
          unseen: true,
        })
      )
    const unseenClosing = fc
      .constantFrom('  ', '   ')
      .map((indent): Part => ({ text: `${indent}\`\`\`\nnpm ci\n    \`\`\`\n`, unseen: true }))
    const part = fc.oneof(
      { weight: 3, arbitrary: words },
      { weight: 4, arbitrary: seen },
      { weight: 1, arbitrary: unseenPair },
      { weight: 1, arbitrary: unseenOpening },
      { weight: 1, arbitrary: unseenClosing }
    )
    const count = { allProse: 0, moved: 0, beforeUnseen: 0, nested: 0 }
    fc.assert(
      fc.property(
        fc.array(part, { minLength: 1, maxLength: 7 }),
        fc.integer({ min: 30, max: 90 }),
        (parts, limit) => {
          const text = parts.map(each => `${each.text}one two\n`).join('')
          const codeOf = (some: Part[]) => some.flatMap(each => each.code ?? [])
          const firstUnseen = parts.findIndex(each => each.unseen)
          const all = codeOf(parts)
          const required = firstUnseen === -1 ? all : codeOf(parts.slice(0, firstUnseen))

          const tokens = markdownTokens(text)
          expect(tokens.map(token => token.text).join('')).toBe(text)
          const found = tokens.filter(token => token.code).map(token => token.text)
          expect(found.slice(0, required.length)).toEqual(required)
          // The others are blocks of the text too, in order.
          let at = 0
          for (const code of found) {
            const next = all.indexOf(code, at)
            expect(next).toBeGreaterThanOrEqual(at)
            at = next + 1
          }

          const pieces = splitMarkdownMessage(text, limit)
          const plain = splitMessage(text, limit)
          if (found.length === 0) expect(pieces).toEqual(plain)
          if (text.length <= limit) {
            expect(pieces).toEqual([text])
            return
          }
          for (const piece of pieces) {
            expect(piece.length).toBeLessThanOrEqual(limit)
            expect(piece.trim()).not.toBe('')
          }
          for (const code of found.filter(each => each.length <= limit)) {
            expect(pieces.some(piece => `${piece}\n`.includes(code))).toBe(true)
          }
          if (firstUnseen !== -1 && all.length === 0) count.allProse += 1
          if (firstUnseen !== -1 && required.length > 0) count.beforeUnseen += 1
          if (JSON.stringify(pieces) !== JSON.stringify(plain)) count.moved += 1
          if (firstUnseen === -1 && parts.some(each => each.nested)) count.nested += 1
        }
      ),
      { numRuns: 2_000 }
    )
    // Enough of the random texts were of each kind.
    expect(count.allProse).toBeGreaterThan(50)
    expect(count.moved).toBeGreaterThan(200)
    expect(count.beforeUnseen).toBeGreaterThan(100)
    expect(count.nested).toBeGreaterThan(100)
  })
})

describe('markdownTokens', () => {
  it('gives nothing for an empty text and one token for white space', () => {
    expect(markdownTokens('')).toEqual([])
    expect(markdownTokens(' \n ')).toEqual([{ code: false, text: ' \n ' }])
  })

  it('sends a short text as written, whatever its fences', () => {
    const text = '1. ```bash\n   npm ci\n   ```\nDone.'
    expect(splitMarkdownMessage(text, 26_000)).toEqual([text])
  })

  it.each(['`', '~'].flatMap(char => ['', '> ', '    '].map(before => [char, before] as const)))(
    'reads a line of 400,000 %j after %j that ends in CR in linear time',
    (char, before) => {
      const text = `${before}${char.repeat(400_000)}\r\nend`
      expect(markdownTokens(text)).toEqual([{ code: false, text }])
    }
  )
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

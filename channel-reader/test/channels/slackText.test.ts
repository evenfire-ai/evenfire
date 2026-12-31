import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  SLACK_CHAT_POST_TEXT_LIMIT,
  SLACK_CHAT_UPDATE_TEXT_LIMIT,
  SLACK_MARKDOWN_TEXT_LIMIT,
  SLACK_SECTION_TEXT_LIMIT,
  type SlackReplyPiece,
  planSlackReply,
  runErrorText,
  splitSlackText,
} from '../../src/channels/slackText'

function essay(wordCount: number, word = 'review'): string {
  return Array.from({ length: wordCount }, () => word).join(' ')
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

function assertIntact(text: string, limit: number): string[] {
  const chunks = splitSlackText(text, limit)
  expect(chunks.join('')).toBe(text)
  for (const chunk of chunks) {
    const fenceOpens = chunk.match(/```/g)?.length ?? 0
    if (chunk.length > limit) {
      expect(/^( {0,3})?(```|~~~)/.test(chunk)).toBe(true)
      expect(fenceOpens % 2).toBe(0)
    } else {
      expect(chunk.length).toBeLessThanOrEqual(limit)
    }
  }
  return chunks
}

describe('splitSlackText', () => {
  it('keeps a 600-word answer whole when it fits and splits it when it does not', () => {
    const text = essay(600)
    expect(text.split(/\s+/)).toHaveLength(600)
    expect(text.length).toBeGreaterThan(SLACK_CHAT_UPDATE_TEXT_LIMIT)
    const chunks = assertIntact(text, SLACK_CHAT_UPDATE_TEXT_LIMIT)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.every(chunk => chunk.length <= SLACK_CHAT_UPDATE_TEXT_LIMIT)).toBe(true)
  })

  it('splits a 5,000-word answer without dropping words', () => {
    const text = essay(5_000)
    expect(text.split(/\s+/)).toHaveLength(5_000)
    const chunks = assertIntact(text, SLACK_CHAT_UPDATE_TEXT_LIMIT)
    expect(chunks.length).toBeGreaterThan(5)
    expect(chunks.join(' ').split(/\s+/).filter(Boolean)).toHaveLength(5_000)
  })

  it('does not cut inside a fenced code block', () => {
    const fence = '```ts\n' + 'const value = 1\n'.repeat(400) + '```'
    expect(fence.length).toBeGreaterThan(SLACK_CHAT_UPDATE_TEXT_LIMIT)
    const text = `Before the sample.\n\n${fence}\n\nAfter the sample.`
    const chunks = assertIntact(text, SLACK_CHAT_UPDATE_TEXT_LIMIT)
    const codeChunks = chunks.filter(chunk => chunk.includes('const value = 1'))
    expect(codeChunks).toHaveLength(1)
    expect(codeChunks[0]).toContain(fence)
    expect(codeChunks[0]?.startsWith('```')).toBe(true)
  })

  it('does not split a fence indented by 1 to 3 spaces', () => {
    for (const openIndent of [1, 2, 3]) {
      for (const closeIndent of [0, 1, 2, 3]) {
        const fence =
          `${' '.repeat(openIndent)}\`\`\`ts\n` +
          'const value = 1\n'.repeat(400) +
          `${' '.repeat(closeIndent)}\`\`\``
        expect(fence.length).toBeGreaterThan(SLACK_CHAT_UPDATE_TEXT_LIMIT)
        const text = `Before the sample.\n\n${fence}\n\nAfter the sample.`
        const chunks = assertIntact(text, SLACK_CHAT_UPDATE_TEXT_LIMIT)
        const codeChunks = chunks.filter(chunk => chunk.includes('const value = 1'))
        expect(codeChunks).toHaveLength(1)
        expect(codeChunks[0]).toContain(fence)
      }
    }
  })

  it('still splits a fence indented by 4 spaces', () => {
    const fence = `    \`\`\`\n${'const value = 1\n'.repeat(400)}    \`\`\``
    expect(fence.length).toBeGreaterThan(SLACK_CHAT_UPDATE_TEXT_LIMIT)
    const chunks = splitSlackText(fence, SLACK_CHAT_UPDATE_TEXT_LIMIT)
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.join('')).toBe(fence)
  })

  it.each([SLACK_SECTION_TEXT_LIMIT, SLACK_CHAT_UPDATE_TEXT_LIMIT, SLACK_CHAT_POST_TEXT_LIMIT])(
    'keeps text just under %i in one piece and splits text just over it',
    limit => {
      const under = `para ${'a'.repeat(limit - 6)}`
      expect(under.length).toBeLessThanOrEqual(limit)
      expect(splitSlackText(under, limit)).toEqual([under])

      const over = `${'a'.repeat(limit - 10)}\n\n${'b'.repeat(40)}`
      expect(over.length).toBeGreaterThan(limit)
      const chunks = assertIntact(over, limit)
      expect(chunks.length).toBeGreaterThan(1)
      expect(chunks[0]?.endsWith('a')).toBe(true)
      expect(chunks.at(-1)).toContain('b')
    }
  )
})

describe('planSlackReply', () => {
  it('plans a long answer as messages, each with the start of its piece as plain text', () => {
    const text = essay(5_000)
    const plan = planSlackReply(text)
    const messages = messagePieces(plan)
    expect(messages).toHaveLength(plan.length)
    expect(plan.length).toBeGreaterThan(1)
    expect(messages.map(piece => piece.markdown).join('')).toBe(text)
    for (const piece of messages) {
      expect(piece.markdown.length).toBeLessThanOrEqual(SLACK_MARKDOWN_TEXT_LIMIT)
      expect(piece.text).toBe(piece.markdown.slice(0, SLACK_CHAT_UPDATE_TEXT_LIMIT))
    }
  })

  it('plans nothing for an empty answer', () => {
    expect(planSlackReply('')).toEqual([])
  })

  it('does not emit a blank piece between two long fences', () => {
    const fence = (label: string) => '```\n' + label.repeat(12_400) + '\n```'
    const text = `${fence('x')}\n\n${fence('y')}`
    const parts = splitSlackText(text, SLACK_MARKDOWN_TEXT_LIMIT)
    expect(parts.every(part => part.trim().length > 0)).toBe(true)
    expect(parts.join('')).toBe(text)
    const plan = planSlackReply(text)
    expect(plan.map(piece => piece.kind)).toEqual(['snippet', 'snippet'])
    expect(plan.map(piece => piece.text).join('')).toBe(text)
  })

  it('puts a blank piece on the previous piece, or on the next one when only that one has room', () => {
    const blankThenWords = '\n\n\n\nbbbbb bbbbbbb'
    // Seven characters leave room for three line breaks within the limit of 10.
    expect(splitSlackText(`aaaaaaa${blankThenWords}`, 10)).toEqual([
      'aaaaaaa\n\n\n',
      '\nbbbbb',
      ' bbbbbbb',
    ])
    // Ten characters leave none.
    expect(splitSlackText(`aaaaaaaaaa${blankThenWords}`, 10)).toEqual([
      'aaaaaaaaaa',
      '\n\n\n\nbbbbb',
      ' bbbbbbb',
    ])
  })

  it('drops a blank piece that fits in no neighbour', () => {
    const text = `${'a'.repeat(3_999)}\n\n\n`
    expect(splitSlackText(text, SLACK_CHAT_UPDATE_TEXT_LIMIT)).toEqual(['a'.repeat(3_999)])
  })

  it('uploads a code block that cannot fit in a block', () => {
    const fence = '```\n' + 'x'.repeat(13_000) + '\n```'
    expect(planSlackReply(`Intro\n\n${fence}`)).toEqual([
      { kind: 'message', markdown: 'Intro\n\n', text: 'Intro\n\n' },
      { kind: 'snippet', filename: 'reply-part-2.txt', text: fence },
    ])
  })

  it('opens with the snippet when the answer opens with an oversize fence', () => {
    const fence = '```\n' + 'x'.repeat(12_992) + '\n```'
    expect(fence.length).toBe(13_000)
    // The fence span ends after the line break that follows its closing marker.
    expect(planSlackReply(`${fence}\n\nAfter the code.`)).toEqual([
      { kind: 'snippet', filename: 'reply-part-1.txt', text: `${fence}\n` },
      { kind: 'message', markdown: '\nAfter the code.', text: '\nAfter the code.' },
    ])
  })

  it('does not close a fence on an info-string line', () => {
    const text = '```\nexample\n```python\nprint(1)\n```\n'
    const parts = splitSlackText(text, 20)
    expect(parts.join('')).toBe(text)
    const body = parts.find(part => part.includes('print(1)'))
    expect(body?.startsWith('```')).toBe(true)
    expect(body).toContain('```python')
  })

  it('closes a three-backtick fence with a longer fence line', () => {
    const text = '```\ncode\n````\n'
    const parts = splitSlackText(text, 4)
    expect(parts.join('')).toBe(text)
    expect(parts.filter(part => part.includes('code')).length).toBe(1)
  })

  it('does not split a surrogate pair', () => {
    const emoji = '😀'
    expect(emoji.length).toBe(2)
    const text = `${'a'.repeat(3_999)}${emoji}${'b'.repeat(20)}`
    const parts = splitSlackText(text, SLACK_CHAT_UPDATE_TEXT_LIMIT)
    expect(parts.join('')).toBe(text)
    expect(parts.some(part => part.includes('\uFFFD'))).toBe(false)
    expect(parts.some(part => part.endsWith('\uD83D') && !part.endsWith(emoji))).toBe(false)
  })

  it('uploads the tail once follow-up messages pass the cap', () => {
    const paragraph = 'a'.repeat(11_990)
    const text = Array.from({ length: 12 }, () => paragraph).join('\n\n')
    const plan = planSlackReply(text)
    // The first message is not a follow-up: 1 + 8 messages, then the rest.
    expect(messagePieces(plan)).toHaveLength(9)
    expect(plan.at(-1)).toEqual(
      expect.objectContaining({ kind: 'snippet', filename: 'reply-rest.txt' })
    )
    expect(plan).toHaveLength(10)
    expect(restoredText(plan)).toBe(text)
  })
})

// Test-side references for what Slack receives. Production has no way back from either.
function escapeForSlack(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

const WORD_JOINER = '⁠'
/** A mention Slack would resolve, and so notify: a user, a channel, or a group such as `<!here>`. */
const LIVE_MENTION = /<@|<#[A-Z0-9]|<!(?!doctype\b)[a-z]/

function countMentions(text: string): number {
  return text.match(new RegExp(LIVE_MENTION, 'g'))?.length ?? 0
}

/** The length of raw `text` as Markdown: one word joiner for each mention. */
function markdownLengthOf(text: string): number {
  return text.length + countMentions(text)
}

/** Only for answers that hold no word joiner of their own. */
function withoutJoiners(markdown: string): string {
  return markdown.replaceAll(WORD_JOINER, '')
}

const RAW_CONTROL_CHARACTER = /[<>]|&(?!amp;|lt;|gt;)/
const CUT_ENTITY_ENDING = /&(a|am|amp|l|lt|g|gt)?$/
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

type MessagePiece = Extract<SlackReplyPiece, { kind: 'message' }>

function messagePieces(plan: SlackReplyPiece[]): MessagePiece[] {
  return plan.filter((piece): piece is MessagePiece => piece.kind === 'message')
}

/** Each planned piece in plan order, with its kind and its raw text (messages without joiners). */
function rawPieces(plan: SlackReplyPiece[]): Array<{ kind: 'message' | 'snippet'; raw: string }> {
  return plan.map(piece => ({
    kind: piece.kind,
    raw: piece.kind === 'message' ? withoutJoiners(piece.markdown) : piece.text,
  }))
}

function restoredText(plan: SlackReplyPiece[]): string {
  return rawPieces(plan)
    .map(piece => piece.raw)
    .join('')
}

describe('planSlackReply signs and mentions', () => {
  it('escapes &, < and > in the plain text and keeps them in the Markdown', () => {
    expect(planSlackReply('ping <!channel> & <@U123> a>b')).toEqual([
      {
        kind: 'message',
        markdown: 'ping <⁠!channel> & <⁠@U123> a>b',
        text: 'ping &lt;!channel&gt; &amp; &lt;@U123&gt; a&gt;b',
      },
    ])
  })

  it('adds no second word joiner to a mention the answer already made inert', () => {
    const text = 'ping <⁠@U123>'
    expect(messagePieces(planSlackReply(text)).map(piece => piece.markdown)).toEqual([text])
  })

  it('keeps a run of 11,999 ampersands within both limits as sent and restores it', () => {
    const text = `${'&'.repeat(11_999)} and some prose after it.`
    const plan = planSlackReply(text)
    const messages = messagePieces(plan)
    expect(messages).toHaveLength(plan.length)
    expect(messages.length).toBeGreaterThan(1)
    for (const message of messages) {
      expect(message.markdown.length).toBeLessThanOrEqual(SLACK_MARKDOWN_TEXT_LIMIT)
      expect(message.text.length).toBeLessThanOrEqual(SLACK_CHAT_UPDATE_TEXT_LIMIT)
      expect(message.text).not.toMatch(CUT_ENTITY_ENDING)
      expect(message.text).not.toMatch(RAW_CONTROL_CHARACTER)
    }
    expect(messages.map(message => message.markdown).join('')).toBe(text)
  })

  it('keeps the snippet of an oversize fence raw', () => {
    const fence = '```\n<div>\n' + 'x'.repeat(13_000) + '\n```'
    const plan = planSlackReply(`Intro\n\n${fence}`)
    const snippets = plan.filter(part => part.kind === 'snippet')
    expect(snippets).toHaveLength(1)
    expect(snippets[0]?.text).toBe(fence)
    expect(snippets[0]?.text).toContain('<div>')
    expect(snippets[0]?.text).not.toContain('&lt;div&gt;')
  })

  it('does not cut an entity of the plain text at a hard cut', () => {
    // The `&` starts two characters before the limit, so its entity crosses it.
    const text = `${'a'.repeat(3_998)}&${'a'.repeat(8_001)}${'b'.repeat(100)}`
    const messages = messagePieces(planSlackReply(text))
    expect(messages).toHaveLength(2)
    expect(messages[0]?.text).toBe('a'.repeat(3_998))
    for (const message of messages) {
      expect(message.text).not.toMatch(CUT_ENTITY_ENDING)
    }
    // The Markdown holds no entity: it is cut at its own limit, after the `&`.
    expect(messages.map(message => message.markdown)).toEqual([
      text.slice(0, 12_000),
      'b'.repeat(100),
    ])
  })

  it('keeps every message piece within both limits as sent, with no live mention', () => {
    const word = fc.constantFrom(
      'review',
      'plain',
      'x<y',
      'a&b',
      '&lt;',
      '&amp;',
      '<!here>',
      '<@U123>',
      '<#C123|general>',
      '<!doctype html>',
      '<!-- note -->',
      '>',
      '&'
    )
    const separator = fc.constantFrom(' ', ' ', ' ', '\n', '\n\n')
    const prose = fc
      .array(fc.tuple(word, separator), { minLength: 1, maxLength: 800, size: 'max' })
      .map(parts => parts.map(([w, s]) => w + s).join(''))
    const unbrokenRun = fc.string({
      unit: fc.constantFrom('a', '😀', '&', '<', '>', '@', '<@', '<#C', '<!h', '<!doctype'),
      minLength: 1,
      maxLength: 14_000,
      size: 'max',
    })
    const fence = fc
      .string({
        unit: fc.constantFrom('x', ' ', '\n', '&', '<', '>', '<@'),
        maxLength: 14_000,
        size: 'max',
      })
      .map(body => '```\n' + body + '\n```\n')
    const answer = fc
      .array(fc.oneof(prose, unbrokenRun, fence), { minLength: 1, maxLength: 12, size: 'max' })
      .map(blocks => blocks.join('').slice(0, 60_000))
      .filter(text => text.trim().length > 0)

    let measureMattered = 0
    let joinersAdded = 0
    fc.assert(
      fc.property(answer, text => {
        const plan = planSlackReply(text)
        for (const message of messagePieces(plan)) {
          const raw = withoutJoiners(message.markdown)
          joinersAdded += message.markdown.length - raw.length
          expect(message.markdown.length).toBeLessThanOrEqual(SLACK_MARKDOWN_TEXT_LIMIT)
          expect(message.text.length).toBeLessThanOrEqual(SLACK_CHAT_UPDATE_TEXT_LIMIT)
          expect(LIVE_MENTION.test(message.markdown)).toBe(false)
          // Nothing but the mentions is changed.
          expect(message.markdown.length - raw.length).toBe(countMentions(raw))
          expect(RAW_CONTROL_CHARACTER.test(message.text)).toBe(false)
          expect(escapeForSlack(raw).startsWith(message.text)).toBe(true)
          expect(message.markdown.trim().length).toBeGreaterThan(0)
        }
        const pieces = rawPieces(plan)
        // Only blank space can be missing: a blank piece that fits in no neighbour.
        expect(restoredText(plan).replace(/\s/g, '')).toBe(text.replace(/\s/g, ''))

        // Witness that the sent-length measure decided a cut: a message piece, followed by
        // more text, shorter than the limit raw, whose raw window of 12,000 characters is over
        // the limit as sent. A raw-length measure could have filled that whole window.
        let start = 0
        let witnessed = false
        pieces.forEach((piece, index) => {
          if (
            piece.kind === 'message' &&
            index < pieces.length - 1 &&
            piece.raw.length < SLACK_MARKDOWN_TEXT_LIMIT &&
            markdownLengthOf(text.slice(start, start + SLACK_MARKDOWN_TEXT_LIMIT)) >
              SLACK_MARKDOWN_TEXT_LIMIT
          ) {
            witnessed = true
          }
          start += piece.raw.length
        })
        if (witnessed) measureMattered += 1
      }),
      // Fixed seed for a reproducible run; endOnFailure reports the first counterexample
      // without shrinking, which takes minutes on answers of up to 60,000 characters.
      { seed: 1515, numRuns: 100, endOnFailure: true }
    )
    expect(measureMattered).toBeGreaterThan(0)
    expect(joinersAdded).toBeGreaterThan(0)
  })

  it('splits no surrogate pair in an answer of pairs and mentions with no boundary', () => {
    const unbroken = fc.string({
      unit: fc.constantFrom('a', '😀', '<@', '&'),
      minLength: 7_000,
      maxLength: 14_000,
      size: 'max',
    })
    let cuts = 0
    fc.assert(
      fc.property(unbroken, text => {
        const messages = messagePieces(planSlackReply(text))
        cuts += messages.length - 1
        for (const message of messages) {
          expect(LONE_SURROGATE.test(message.markdown)).toBe(false)
          expect(LONE_SURROGATE.test(message.text)).toBe(false)
        }
        expect(withoutJoiners(messages.map(message => message.markdown).join(''))).toBe(text)
      }),
      { seed: 1515, numRuns: 50, endOnFailure: true }
    )
    expect(cuts).toBeGreaterThan(0)
  })

  it('keeps a fence that fits as written but not escaped in a message', () => {
    const fence = '```\n' + `${'x'.repeat(397)}<`.repeat(30) + '\n```'
    // Liveness: the fence would pass the limit if its signs were escaped.
    expect(escapeForSlack(fence).length).toBeGreaterThan(SLACK_MARKDOWN_TEXT_LIMIT)
    expect(planSlackReply(fence)).toEqual([
      expect.objectContaining({ kind: 'message', markdown: fence }),
    ])
  })

  it('uploads a fence that fits raw and not with its mentions made inert', () => {
    const body = Array.from({ length: 30 }, () => `${'x'.repeat(396)}<@`).join('') + 'x'.repeat(32)
    const fence = '```\n' + body + '\n```'
    expect(fence.length).toBe(11_980)
    // Liveness: the fence fits the limit raw and exceeds it as sent.
    expect(markdownLengthOf(fence)).toBeGreaterThan(SLACK_MARKDOWN_TEXT_LIMIT)

    const plan = planSlackReply(`Intro\n\n${fence}`)
    expect(plan.filter(part => part.kind === 'snippet')).toEqual([
      { kind: 'snippet', filename: 'reply-part-2.txt', text: fence },
    ])
    expect(messagePieces(plan)).toEqual([
      { kind: 'message', markdown: 'Intro\n\n', text: 'Intro\n\n' },
    ])
  })

  it('keeps the tail snippet raw once follow-up messages pass the cap', () => {
    const paragraph = `${'a'.repeat(11_960)} <b> & <@U123>`
    const inert = `${'a'.repeat(11_960)} <b> & <⁠@U123>`
    expect(markdownLengthOf(`\n\n${paragraph}`)).toBeLessThanOrEqual(SLACK_MARKDOWN_TEXT_LIMIT)
    const text = Array.from({ length: 12 }, () => paragraph).join('\n\n')
    const plan = planSlackReply(text)

    const kinds = plan.map(part => part.kind)
    // Liveness: the first message and exactly 8 follow-ups come before the tail snippet.
    expect(kinds).toEqual([...Array.from({ length: 9 }, () => 'message'), 'snippet'])
    const markdown = messagePieces(plan).map(piece => piece.markdown)
    expect(markdown[0]).toBe(inert)
    for (const followUp of markdown.slice(1)) {
      expect(followUp).toBe(`\n\n${inert}`)
    }
    const tail = plan[9]!
    expect(tail).toEqual({
      kind: 'snippet',
      filename: 'reply-rest.txt',
      text: Array.from({ length: 3 }, () => `\n\n${paragraph}`).join(''),
    })
    expect(tail.text).toContain('<b>')
    expect(tail.text).not.toContain('&lt;b&gt;')
    expect(restoredText(plan)).toBe(text)
  })

  it('keeps snippet text raw and message pieces whole and within the limit in one answer', () => {
    const fence = '```\n' + 'if (a < b && c > d)\n' + 'x'.repeat(12_972) + '\n```'
    expect(fence.length).toBe(13_000)
    const text = `${'a'.repeat(11_998)}&${'b'.repeat(100)}\n\n${fence}\n\nx <y> & z`
    // Liveness: the input has an `&` at raw index 11,998.
    expect(text[11_998]).toBe('&')

    const plan = planSlackReply(text)
    const snippets = plan.filter(part => part.kind === 'snippet')
    const messages = messagePieces(plan)
    // Liveness: one snippet and three message pieces.
    expect(snippets).toHaveLength(1)
    expect(messages).toHaveLength(3)

    // Soft assertions: a failure reports every numbered property that broke, not only the first.
    // (1) The snippet is the raw fence plus the line break after its closing marker.
    expect.soft(snippets[0]?.text, '(1) raw snippet').toBe(`${fence}\n`)
    // (2) Every message piece fits as sent.
    for (const message of messages) {
      expect
        .soft(message.markdown.length, '(2) sent length')
        .toBeLessThanOrEqual(SLACK_MARKDOWN_TEXT_LIMIT)
    }
    // (3) No plain text ends inside an entity or carries a raw control character.
    for (const { text: plain } of messages) {
      expect.soft(plain, '(3) whole entities').not.toMatch(CUT_ENTITY_ENDING)
      expect.soft(plain, '(3) no raw control character').not.toMatch(RAW_CONTROL_CHARACTER)
    }
    // (4) The Markdown of the messages and the raw snippet, in plan order, restore the answer.
    expect.soft(restoredText(plan), '(4) restored answer').toBe(text)
    // The plan traced from slackText.ts: hard cut at the limit, fence snippet, closing prose.
    const second = `${'b'.repeat(99)}\n\n`
    expect(plan).toEqual([
      { kind: 'message', markdown: `${'a'.repeat(11_998)}&b`, text: 'a'.repeat(4_000) },
      { kind: 'message', markdown: second, text: second },
      { kind: 'snippet', filename: 'reply-part-3.txt', text: `${fence}\n` },
      { kind: 'message', markdown: '\nx <y> & z', text: '\nx &lt;y&gt; &amp; z' },
    ])
  })
})

describe('planSlackReply with fences that the reader may not see', () => {
  const step = (n: number) => `${n}. \`\`\`bash\n   npm ci\n   \`\`\`\n`
  const raws = (text: string) => rawPieces(planSlackReply(text)).map(piece => piece.raw)
  const kinds = (text: string) => planSlackReply(text).map(piece => piece.kind)
  const nested = (fence: string, length: number) =>
    `${fence}md\n1. step\n\n    \`\`\`bash\n    npm ci\n    \`\`\`\n${'a = 1\n'.repeat(length / 6)}${fence}\n`

  it.each([
    ['opened behind a list marker', `${step(1)}${prose(20_000)}`],
    ['opened behind a list marker, after prose', `${prose(5_000)}${step(1)}${prose(20_000)}`],
    ['closed after 4 spaces', `   \`\`\`bash\n   npm ci\n    \`\`\`\n${prose(20_000)}`],
    ['opened after 2 spaces around another block', `${prose(3_000)}${nested('  ```', 14_400)}End.`],
    [
      'closed after 4 spaces and longer than a message',
      `${prose(3_000)}${block(14_000, '  ```js', '    ```')}End.`,
    ],
  ])('sends the text around a block %s as messages, not as a file', (_name, text) => {
    expect(text.length).toBeGreaterThan(SLACK_MARKDOWN_TEXT_LIMIT)
    const plan = planSlackReply(text)
    expect(plan.length).toBeGreaterThan(1)
    expect(messagePieces(plan)).toHaveLength(plan.length)
    expect(restoredText(plan)).toBe(text)
  })

  it.each([
    ['before', '', step(1)],
    ['after', `${step(1)}${step(2)}`, ''],
  ])('uploads a long block %s blocks it cannot see', (_name, before, after) => {
    const code = block(14_000, '```yaml')
    const text = `${before}${prose(3_000)}${code}${after}${prose(9_000)}`
    expect(raws(text)).toEqual([`${before}${prose(3_000)}`, code, `${after}${prose(9_000)}`])
    expect(kinds(text)).toEqual(['message', 'snippet', 'message'])
  })

  it.each([
    ['before', '', step(1)],
    ['after', `${step(1)}${step(2)}`, ''],
  ])('keeps a block that fits whole %s blocks it cannot see', (_name, before, after) => {
    const code = block(6_000, '```yaml')
    const text = `${before}${prose(8_000)}${code}${after}${prose(500)}`
    expect(raws(text)).toEqual([`${before}${prose(8_000)}`, `${code}${after}${prose(500)}`])
    expect(kinds(text)).toEqual(['message', 'message'])
  })

  it.each([
    ['a fence named in a sentence', 'Close it with ``` on its own line.\n', block(6_000)],
    ['a block written after 4 spaces', '    ```\n    npm ci\n    ```\n', block(6_000)],
    ['another block', block(1_000), block(6_000)],
    ['nothing, with a fence inside it after 4 spaces', '', nested('```', 6_000)],
  ])('keeps the block at the cut after %s', (_name, before, code) => {
    const text = `${before}${prose(8_000)}${code}${prose(500)}`
    expect(raws(text)).toEqual([`${before}${prose(8_000)}`, `${code}${prose(500)}`])
    expect(kinds(text)).toEqual(['message', 'message'])
  })

  it('uploads a long block that has a fence inside it after 4 spaces', () => {
    const code = nested('```', 14_400)
    const text = `${prose(3_000)}${code}${prose(500)}`
    expect(raws(text)).toEqual([prose(3_000), code, prose(500)])
    expect(kinds(text)).toEqual(['message', 'snippet', 'message'])
  })

  it('caps the follow-up messages of a text with a block it cannot see', () => {
    const text = `${step(1)}${prose(120_000)}`
    const plan = planSlackReply(text)
    expect(plan).toHaveLength(10)
    expect(messagePieces(plan)).toHaveLength(9)
    expect(plan.at(-1)).toMatchObject({ kind: 'snippet', filename: 'reply-rest.txt' })
    expect(restoredText(plan)).toBe(text)
  })

  // Known gap: the opening and the fence inside the block are taken for a pair.
  it('takes a closing line for an opening after two fences it cannot see', () => {
    const start = '- ```md\n  text\n      ```\n  more\n'
    const text = `${prose(5_000)}${start}  \`\`\`\n${prose(9_000)}`
    expect(raws(text)).toEqual([`${prose(5_000)}${start}`, `  \`\`\`\n${prose(9_000)}`])
  })

  // Known gap: a closing line after 4 spaces does not end a block at the margin.
  it('uploads the text after a block at the margin that is closed after 4 spaces', () => {
    const rest = `\`\`\`\nnpm ci\n    \`\`\`\n${prose(20_000)}`
    expect(raws(`${prose(3_000)}${rest}`)).toEqual([prose(3_000), rest])
    expect(kinds(`${prose(3_000)}${rest}`)).toEqual(['message', 'snippet'])
  })
})

describe('runErrorText', () => {
  it('asks for another try only when the request can work later', () => {
    const tryAgain =
      "⚠️ Sorry, I couldn't finish this request because of a temporary problem. Please try again."
    const askAdmin =
      "⚠️ Sorry, I couldn't finish this request. If it keeps happening, contact your admin."
    expect(runErrorText(true)).toBe(tryAgain)
    expect(runErrorText(false)).toBe(askAdmin)
    expect(runErrorText(undefined)).toBe(askAdmin)
  })
})

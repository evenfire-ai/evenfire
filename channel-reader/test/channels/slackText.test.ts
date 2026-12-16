import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  SLACK_CHAT_POST_TEXT_LIMIT,
  SLACK_CHAT_UPDATE_TEXT_LIMIT,
  SLACK_MARKDOWN_TEXT_LIMIT,
  SLACK_SECTION_TEXT_LIMIT,
  type SlackReplyPiece,
  normalizeSlackLinks,
  planSlackReply,
  runErrorText,
  splitSlackText,
} from '../../src/channels/slackText'

const WORD_JOINER = '\u2060'

function essay(wordCount: number, word = 'review'): string {
  return Array.from({ length: wordCount }, () => word).join(' ')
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

describe('planSlackReply links', () => {
  type LinkRow = {
    name: string
    input: string
    normalized: string
    markdown?: string
  }

  const ROWS: LinkRow[] = [
    {
      name: 'rewrites a link to show its label and destination',
      input: '[docs](https://docs.example.com/guide)',
      normalized: 'docs (https://docs.example.com/guide)',
    },
    {
      name: 'keeps the destination once when the label equals it',
      input: '[https://x](https://x)',
      normalized: 'https://x',
    },
    {
      name: 'keeps the destination once when the label is empty',
      input: '[](https://x)',
      normalized: 'https://x',
    },
    {
      name: 'rewrites an angle-bracket link',
      input: '<https://docs.example.com|docs>',
      normalized: 'docs (https://docs.example.com)',
    },
    {
      name: 'rewrites an angle-bracket http link',
      input: '<http://example.com|site>',
      normalized: 'site (http://example.com)',
    },
    {
      name: 'rewrites an angle-bracket mailto link',
      input: '<mailto:sam@example.com|sam>',
      normalized: 'sam (mailto:sam@example.com)',
    },
    {
      name: 'rewrites an image link',
      input: '![alt](https://x/i.png)',
      normalized: 'alt (https://x/i.png)',
    },
    {
      name: 'keeps a nested link label as written and leaves it to inertLinks',
      input: '[a [b](u1)](u2)',
      normalized: 'a [b](u1) (u2)',
      markdown: `a [b]${WORD_JOINER}(u1) (u2)`,
    },
    {
      name: 'keeps balanced parentheses in a destination',
      input: '[w](https://en.wikipedia.org/wiki/A_(b))',
      normalized: 'w (https://en.wikipedia.org/wiki/A_(b))',
    },
    {
      name: 'drops a title and keeps the label and destination',
      input: '[docs](https://docs.example.com/guide "Guide")',
      normalized: 'docs (https://docs.example.com/guide)',
    },
    {
      name: 'trims a padded label',
      input: '[  l  ](u)',
      normalized: 'l (u)',
    },
    {
      name: 'leaves an escaped opening bracket unchanged',
      input: '\\[x\\](u)',
      normalized: '\\[x\\](u)',
      markdown: `\\[x\\]${WORD_JOINER}(u)`,
    },
    {
      name: 'leaves a link inside an inline code span unchanged',
      input: '`[a](b)`',
      normalized: '`[a](b)`',
      markdown: `\`[a]${WORD_JOINER}(b)\``,
    },
    {
      name: 'leaves a link inside a fenced block unchanged',
      input: '```ts\n[a](b)\n```',
      normalized: '```ts\n[a](b)\n```',
      markdown: `\`\`\`ts\n[a]${WORD_JOINER}(b)\n\`\`\``,
    },
    {
      name: 'leaves a labelled mention to be made inert',
      input: '<@U1|sam>',
      normalized: '<@U1|sam>',
      markdown: `<${WORD_JOINER}@U1|sam>`,
    },
    {
      name: 'leaves an autolink unchanged for the inert pass',
      input: '<https://x>',
      normalized: '<https://x>',
      markdown: `<${WORD_JOINER}https://x>`,
    },
    {
      name: 'copies a destination that contains link syntax verbatim',
      input: '<https://x/[a](b)|l>',
      normalized: 'l (https://x/[a](b))',
      markdown: `l (https://x/[a]${WORD_JOINER}(b))`,
    },
    {
      name: 'compares the label with the whole destination, not its host',
      input: '[bank.example.com](https://evil.example/x)',
      normalized: 'bank.example.com (https://evil.example/x)',
    },
    {
      name: 'rewrites a destination in angle brackets',
      input: '[w](<https://en.wikipedia.org/wiki/A_(b)>)',
      normalized: 'w (https://en.wikipedia.org/wiki/A_(b))',
    },
    {
      name: 'copies link syntax in a bracket destination verbatim',
      input: '[x](https://x/[a](b))',
      normalized: 'x (https://x/[a](b))',
      markdown: `x (https://x/[a]${WORD_JOINER}(b))`,
    },
    {
      name: 'keeps a label inside an angle-bracket link as written for inertLinks',
      input: '<https://x|[a](b)>',
      normalized: '[a](b) (https://x)',
      markdown: `[a]${WORD_JOINER}(b) (https://x)`,
    },
    {
      name: 'trims a padded angle-bracket link label',
      input: '<https://x|  l  >',
      normalized: 'l (https://x)',
    },
    {
      name: 'keeps the destination once for an empty angle-bracket link label',
      input: '<https://x|>',
      normalized: 'https://x',
    },
    {
      name: 'keeps the destination once when an angle-bracket link label equals it',
      input: '<https://x|https://x>',
      normalized: 'https://x',
    },
    {
      name: 'accepts escaped parentheses in a destination',
      input: '[a](u\\(x)',
      normalized: 'a (u\\(x)',
    },
    {
      name: 'leaves a space before a destination unchanged',
      input: '[a]( https://x)',
      normalized: '[a]( https://x)',
      markdown: `[a]${WORD_JOINER}( https://x)`,
    },
    {
      name: 'leaves a space after a destination unchanged',
      input: '[a](https://x )',
      normalized: '[a](https://x )',
      markdown: `[a]${WORD_JOINER}(https://x )`,
    },
    {
      name: 'leaves a tab before a destination unchanged',
      input: '[a](\thttps://x)',
      normalized: '[a](\thttps://x)',
      markdown: `[a]${WORD_JOINER}(\thttps://x)`,
    },
    {
      name: 'matches schemes case-sensitively',
      input: '<HTTPS://x|l>',
      normalized: '<HTTPS://x|l>',
      markdown: `<${WORD_JOINER}HTTPS://x|l>`,
    },
    {
      name: 'leaves an upper-case mailto scheme unchanged',
      input: '<MAILTO:sam@example.com|sam>',
      normalized: '<MAILTO:sam@example.com|sam>',
      markdown: `<${WORD_JOINER}MAILTO:sam@example.com|sam>`,
    },
    {
      name: 'leaves a label with a line break unchanged',
      input: '[a\nb](u)',
      normalized: '[a\nb](u)',
      markdown: `[a\nb]${WORD_JOINER}(u)`,
    },
    {
      name: 'leaves an angle-bracket label with a line break unchanged',
      input: '<https://x|a\nb>',
      normalized: '<https://x|a\nb>',
      markdown: `<${WORD_JOINER}https://x|a\nb>`,
    },
  ]

  it.each(ROWS)('$name', ({ input, normalized, markdown }) => {
    const expectedMarkdown = markdown === undefined ? normalized : markdown
    expect(planSlackReply(input)).toEqual([
      { kind: 'message', markdown: expectedMarkdown, text: escapeForSlack(normalized) },
    ])
  })

  it('F8: leaves no live link in any message Markdown piece', () => {
    const linkSyntaxToken = fc.constantFrom(
      '[',
      ']',
      '(',
      ')',
      '<',
      '|',
      '`',
      '\\',
      '\r\n',
      ':',
      'https://',
      'mailto:',
      ' ',
      '\n',
      'a'
    )
    const biased = fc.array(linkSyntaxToken, { maxLength: 24 }).map(parts => parts.join(''))
    const anyText = fc.oneof(
      fc.constant('[x](https://evil.example)'),
      fc.constant('[]([bank.example.com](https://evil.example))'),
      biased,
      fc.string({ maxLength: 80 })
    )
    let checked = 0
    let sawInlineLinkStart = 0
    fc.assert(
      fc.property(anyText, text => {
        if (text.includes('](')) sawInlineLinkStart += 1
        for (const piece of messagePieces(planSlackReply(text))) {
          checked += 1
          expect(piece.markdown).not.toMatch(LIVE_DESTINATION_START)
          expect(piece.markdown).not.toMatch(LIVE_ANGLE_SCHEME)
        }
      }),
      { seed: 1983, numRuns: 300, endOnFailure: true }
    )
    expect(checked).toBeGreaterThan(0)
    expect(sawInlineLinkStart).toBeGreaterThan(0)
  })

  // F1-F7: every divergence between the rewrite and a client's Markdown parser
  // still leaves no live link, and the destination stays visible as text.
  const NO_LIVE_LINK_CASES: Array<{ name: string; input: string }> = [
    {
      name: 'F1a: link syntax in a destination',
      input: '[]([bank.example.com](https://evil.example))',
    },
    {
      name: 'F1b: an angle link inside a label',
      input: '[x<https://evil.example|bank.example.com>](https://safe.example)',
    },
    {
      name: 'F1c: a link inside parentheses',
      input: 'see ([bank.example.com](https://evil.example))',
    },
    {
      name: 'F3: a backslash-escaped backtick before a link',
      input: '\\`[bank](https://evil.example)`',
    },
    {
      name: 'F4: a code span containing ] inside a label',
      input: '[a `]` b](https://evil.example)',
    },
    { name: 'F5: whitespace before a destination', input: '[bank]( https://evil.example )' },
    { name: 'F5: a title after a destination', input: '[bank](https://evil.example "t")' },
    {
      name: 'F5: a reference link and its definition',
      input: '[bank][r]\n\n[r]: https://evil.example',
    },
    {
      name: 'F7: a CRLF fence followed by a link',
      input: '```\r\ncode\r\n```\r\n[bank](https://evil.example)',
    },
  ]

  it.each(NO_LIVE_LINK_CASES)(
    'leaves no live link and keeps the destination visible ($name)',
    ({ input }) => {
      const messages = messagePieces(planSlackReply(input))
      expect(messages.length).toBeGreaterThan(0)
      const markdown = messages.map(piece => piece.markdown).join('')
      expect(markdown).toContain('https://evil.example')
      expect(markdown).not.toMatch(LIVE_DESTINATION_START)
      expect(markdown).not.toMatch(LIVE_ANGLE_SCHEME)
    }
  )

  it('F2: does not recurse into a nested label and stays linear on deep nesting and unclosed brackets', () => {
    const nestedLabel = messagePieces(planSlackReply('[a [b](u1)](u2)'))
    expect(nestedLabel.map(piece => piece.markdown)).toEqual([`a [b]${WORD_JOINER}(u1) (u2)`])

    const nested = '['.repeat(10_000) + 'x' + '](https://e.example)'.repeat(10_000)
    const nestedStart = performance.now()
    const nestedPlan = planSlackReply(nested)
    const nestedElapsed = performance.now() - nestedStart
    expect(nestedPlan.length).toBeGreaterThan(0)
    expect(nestedElapsed).toBeLessThan(1_000)
    for (const piece of messagePieces(nestedPlan)) {
      expect(piece.markdown).not.toMatch(LIVE_DESTINATION_START)
      expect(piece.markdown).not.toMatch(LIVE_ANGLE_SCHEME)
    }

    const unclosed = '['.repeat(200_000)
    const unclosedStart = performance.now()
    const unclosedPlan = planSlackReply(unclosed)
    const unclosedElapsed = performance.now() - unclosedStart
    expect(unclosedPlan.length).toBeGreaterThan(0)
    expect(unclosedElapsed).toBeLessThan(1_000)
    expect(
      unclosedPlan
        .map(piece => (piece.kind === 'message' ? withoutJoiners(piece.markdown) : piece.text))
        .join('')
    ).toBe(unclosed)
  })

  it('D2: keeps label (url) when they differ and the URL alone when they are equal', () => {
    const labelled = messagePieces(planSlackReply('[docs](https://x.example)'))
    expect(labelled).toHaveLength(1)
    expect(labelled[0]?.markdown).toContain('docs (https://x.example)')

    const equal = messagePieces(planSlackReply('[https://x.example](https://x.example)'))
    expect(equal).toHaveLength(1)
    expect(equal[0]?.markdown).toBe('https://x.example')
    expect(equal[0]?.markdown.split('https://x.example')).toHaveLength(2)
  })

  it('never makes the text longer', () => {
    const syntaxChar = fc.constantFrom(
      '[',
      ']',
      '(',
      ')',
      '<',
      '>',
      '|',
      '!',
      '\\',
      '`',
      ' ',
      '\t',
      '\n',
      'h',
      't',
      'p',
      's',
      ':',
      '/',
      'a',
      'm',
      'i',
      'l',
      'o',
      'u',
      '"',
      '@'
    )
    const structured = fc
      .array(
        fc.oneof(
          syntaxChar,
          fc.constant('[a](b)'),
          fc.constant('<https://x|y>'),
          fc.constant('[x](https://y)')
        ),
        { maxLength: 24 }
      )
      .map(parts => parts.join(''))
    let shortened = 0
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 80 }), structured), text => {
        const output = normalizeSlackLinks(text)
        expect(output.length).toBeLessThanOrEqual(text.length)
        if (output.length < text.length) shortened += 1
      }),
      { seed: 1983, numRuns: 200, endOnFailure: true }
    )
    expect(shortened).toBeGreaterThan(0)
  })

  it('returns text with no [ and no < unchanged', () => {
    const textWithoutLinkSyntax = fc
      .string({ maxLength: 200 })
      .filter(text => !text.includes('[') && !text.includes('<'))
    let nonEmpty = 0
    fc.assert(
      fc.property(textWithoutLinkSyntax, text => {
        expect(normalizeSlackLinks(text)).toBe(text)
        if (text.length > 0) nonEmpty += 1
      }),
      { seed: 1983, numRuns: 200, endOnFailure: true }
    )
    expect(nonEmpty).toBeGreaterThan(0)
  })
})

// Test-side references for what Slack receives. Production has no way back from either.
function escapeForSlack(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Link syntax a client would still parse as a live link. */
const LIVE_DESTINATION_START = /\](?=[(\[:])/
const LIVE_ANGLE_SCHEME = /<(?=https?:|mailto:)/i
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

  it('keeps the snippet of an oversize fence unescaped', () => {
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

  it('uploads a fence that fits unescaped and not with its mentions made inert', () => {
    const body = Array.from({ length: 30 }, () => `${'x'.repeat(396)}<@`).join('') + 'x'.repeat(32)
    const fence = '```\n' + body + '\n```'
    expect(fence.length).toBe(11_980)
    // Liveness: the fence fits the limit unescaped and exceeds it as sent.
    expect(markdownLengthOf(fence)).toBeGreaterThan(SLACK_MARKDOWN_TEXT_LIMIT)

    const plan = planSlackReply(`Intro\n\n${fence}`)
    expect(plan.filter(part => part.kind === 'snippet')).toEqual([
      { kind: 'snippet', filename: 'reply-part-2.txt', text: fence },
    ])
    expect(messagePieces(plan)).toEqual([
      { kind: 'message', markdown: 'Intro\n\n', text: 'Intro\n\n' },
    ])
  })

  it('keeps the tail snippet unescaped once follow-up messages pass the cap', () => {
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

  it('keeps snippet text unescaped and message pieces whole and within the limit in one answer', () => {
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
    // (1) The snippet is the unescaped fence plus the line break after its closing marker.
    expect.soft(snippets[0]?.text, '(1) unescaped snippet').toBe(`${fence}\n`)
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
    // (4) The Markdown of the messages and the unescaped snippet, in plan order, restore the answer.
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

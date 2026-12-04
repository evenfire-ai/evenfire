import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  SLACK_CHAT_POST_TEXT_LIMIT,
  SLACK_CHAT_UPDATE_TEXT_LIMIT,
  SLACK_SECTION_TEXT_LIMIT,
  type SlackReplyPlan,
  channelRunErrorText,
  planSlackReply,
  splitSlackText,
} from '../../src/channels/slackText'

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
  it('edits the first chunk and posts the rest for a long answer', () => {
    const text = essay(5_000)
    const plan = planSlackReply(text)
    expect(plan.acknowledgement.length).toBeLessThanOrEqual(SLACK_CHAT_UPDATE_TEXT_LIMIT)
    expect(plan.acknowledgementIsPlaceholder).toBe(false)
    const followUps = plan.followUps.map(part => (part.kind === 'message' ? part.text : part.text))
    expect([plan.acknowledgement, ...followUps].join('')).toBe(text)
    expect(plan.followUps.every(part => part.kind === 'message' && part.text.length <= 4000)).toBe(
      true
    )
  })

  it('does not emit a blank piece between two long fences', () => {
    const fence = (label: string) => '```\n' + label.repeat(5_400) + '\n```'
    const text = `${fence('x')}\n\n${fence('y')}`
    const parts = splitSlackText(text, SLACK_CHAT_UPDATE_TEXT_LIMIT)
    expect(parts.every(part => part.trim().length > 0)).toBe(true)
    expect(parts.join('')).toBe(text)
    const plan = planSlackReply(text)
    expect(plan.followUps.every(part => part.text.trim().length > 0)).toBe(true)
    expect(plan.followUps.filter(part => part.kind === 'message')).toEqual([])
  })

  it('keeps a trailing blank line on the previous piece', () => {
    const text = `${'a'.repeat(3_999)}\n\n\n`
    const parts = splitSlackText(text, SLACK_CHAT_UPDATE_TEXT_LIMIT)
    expect(parts.some(part => part.trim().length === 0)).toBe(false)
    expect(parts.join('')).toBe(text)
  })

  it('uploads a code block that cannot fit in an edit', () => {
    const fence = '```\n' + 'x'.repeat(5_000) + '\n```'
    const plan = planSlackReply(`Intro\n\n${fence}`)
    expect(plan.acknowledgement.startsWith('Intro')).toBe(true)
    expect(plan.acknowledgement.length).toBeLessThanOrEqual(SLACK_CHAT_UPDATE_TEXT_LIMIT)
    expect(plan.acknowledgement).not.toContain(fence)
    expect(plan.acknowledgement).not.toContain('x'.repeat(20))
    expect(plan.followUps).toEqual([{ kind: 'snippet', filename: 'reply-part-2.txt', text: fence }])
  })

  it('uses a placeholder acknowledgement when the answer opens with an oversize fence', () => {
    const fence = '```\n' + 'x'.repeat(4_992) + '\n```'
    expect(fence.length).toBe(5_000)
    const plan = planSlackReply(`${fence}\n\nAfter the code.`)
    expect(plan.acknowledgementIsPlaceholder).toBe(true)
    expect(plan.acknowledgement.length).toBeLessThanOrEqual(SLACK_CHAT_UPDATE_TEXT_LIMIT)
    expect(plan.acknowledgement).not.toContain('x'.repeat(20))
    // The fence span ends after the line break that follows its closing marker.
    expect(plan.followUps[0]).toEqual({
      kind: 'snippet',
      filename: 'reply-part-1.txt',
      text: `${fence}\n`,
    })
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
    const paragraph = 'a'.repeat(3_990)
    const text = Array.from({ length: 12 }, () => paragraph).join('\n\n')
    const plan = planSlackReply(text)
    const messages = plan.followUps.filter(part => part.kind === 'message')
    expect(messages.length).toBeLessThanOrEqual(8)
    expect(
      plan.followUps.some(part => part.kind === 'snippet' && part.filename === 'reply-rest.txt')
    ).toBe(true)
    const restored = [plan.acknowledgement, ...plan.followUps.map(part => part.text)].join('')
    expect(restored).toBe(text)
  })
})

// Test-side reference for what Slack receives. Production has no unescape.
function escapeForSlack(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function sentLengthOf(text: string): number {
  return escapeForSlack(text).length
}

// One pass, so a literal `&lt;` in the answer (sent as `&amp;lt;`) comes back as `&lt;`.
function unescapeSlack(text: string): string {
  return text.replace(/&(amp|lt|gt);/g, (_match, name: string) =>
    name === 'amp' ? '&' : name === 'lt' ? '<' : '>'
  )
}

const RAW_CONTROL_CHARACTER = /[<>]|&(?!amp;|lt;|gt;)/
const CUT_ENTITY_ENDING = /&(a|am|amp|l|lt|g|gt)?$/

function messageTexts(plan: SlackReplyPlan): string[] {
  return [
    ...(plan.acknowledgementIsPlaceholder ? [] : [plan.acknowledgement]),
    ...plan.followUps.flatMap(part => (part.kind === 'message' ? [part.text] : [])),
  ]
}

/** Each planned piece in plan order, with its kind and its raw text (messages unescaped). */
function rawPieces(plan: SlackReplyPlan): Array<{ kind: 'message' | 'snippet'; raw: string }> {
  return [
    ...(plan.acknowledgementIsPlaceholder
      ? []
      : [{ kind: 'message' as const, raw: unescapeSlack(plan.acknowledgement) }]),
    ...plan.followUps.map(part => ({
      kind: part.kind,
      raw: part.kind === 'message' ? unescapeSlack(part.text) : part.text,
    })),
  ]
}

function restoredText(plan: SlackReplyPlan): string {
  return rawPieces(plan)
    .map(piece => piece.raw)
    .join('')
}

describe('planSlackReply escaping', () => {
  it('escapes &, < and > in the acknowledgement', () => {
    const plan = planSlackReply('ping <!channel> & <@U123> a>b')
    expect(plan.acknowledgement).toBe('ping &lt;!channel&gt; &amp; &lt;@U123&gt; a&gt;b')
    expect(plan.acknowledgementIsPlaceholder).toBe(false)
    expect(plan.followUps).toEqual([])
  })

  it('keeps a run of 3,999 ampersands within the limit as sent and restores it', () => {
    const text = `${'&'.repeat(3_999)} and some prose after it.`
    const plan = planSlackReply(text)
    expect(plan.followUps.every(part => part.kind === 'message')).toBe(true)
    const messages = messageTexts(plan)
    expect(messages.length).toBeGreaterThan(1)
    for (const message of messages) {
      expect(message.length).toBeLessThanOrEqual(SLACK_CHAT_UPDATE_TEXT_LIMIT)
      expect(message).not.toMatch(CUT_ENTITY_ENDING)
      expect(message).not.toMatch(RAW_CONTROL_CHARACTER)
    }
    expect(unescapeSlack(messages.join(''))).toBe(text)
  })

  it('keeps the snippet of an oversize fence raw', () => {
    const fence = '```\n<div>\n' + 'x'.repeat(5_000) + '\n```'
    const plan = planSlackReply(`Intro\n\n${fence}`)
    const snippets = plan.followUps.filter(part => part.kind === 'snippet')
    expect(snippets).toHaveLength(1)
    expect(snippets[0]?.text).toBe(fence)
    expect(snippets[0]?.text).toContain('<div>')
    expect(snippets[0]?.text).not.toContain('&lt;div&gt;')
  })

  it('does not cut an entity at a hard cut', () => {
    const text = `${'a'.repeat(3_998)}&${'b'.repeat(100)}`
    const plan = planSlackReply(text)
    const messages = messageTexts(plan)
    // Liveness: the hard cut happened, so there is a piece boundary to check.
    expect(messages.length).toBeGreaterThanOrEqual(2)
    expect(messages[0]).toBe('a'.repeat(3_998))
    expect(messages[1]?.startsWith('&amp;')).toBe(true)
    for (const message of messages) {
      expect(message).not.toMatch(CUT_ENTITY_ENDING)
    }
    expect(messages.map(unescapeSlack).join('')).toBe(text)
  })

  it('keeps every message piece within 4,000 characters as sent', () => {
    const word = fc.constantFrom(
      'review',
      'plain',
      'x<y',
      'a&b',
      '&lt;',
      '&amp;',
      '<!here>',
      '<@U123>',
      '>',
      '&'
    )
    const separator = fc.constantFrom(' ', ' ', ' ', '\n', '\n\n')
    const prose = fc
      .array(fc.tuple(word, separator), { minLength: 1, maxLength: 800, size: 'max' })
      .map(parts => parts.map(([w, s]) => w + s).join(''))
    const unbrokenRun = fc.string({
      unit: fc.constantFrom('a', 'b', '&', '<', '>'),
      minLength: 1,
      maxLength: 5_000,
      size: 'max',
    })
    const fence = fc
      .string({
        unit: fc.constantFrom('x', ' ', '\n', '&', '<', '>'),
        maxLength: 6_000,
        size: 'max',
      })
      .map(body => '```\n' + body + '\n```\n')
    const answer = fc
      .array(fc.oneof(prose, unbrokenRun, fence), { minLength: 1, maxLength: 12, size: 'max' })
      .map(blocks => blocks.join('').slice(0, 30_000))
      .filter(text => text.length > 0)

    let measureMattered = 0
    fc.assert(
      fc.property(answer, text => {
        const plan = planSlackReply(text)
        expect(plan.acknowledgement.length).toBeLessThanOrEqual(SLACK_CHAT_UPDATE_TEXT_LIMIT)
        for (const message of messageTexts(plan)) {
          expect(message.length).toBeLessThanOrEqual(SLACK_CHAT_UPDATE_TEXT_LIMIT)
          expect(message).not.toMatch(RAW_CONTROL_CHARACTER)
        }
        const pieces = rawPieces(plan)
        expect(restoredText(plan)).toBe(text)

        // Witness that the sent-length measure decided a cut: a message piece, followed by
        // more text, shorter than the limit raw, whose raw window of 4,000 characters is over
        // the limit as sent. A raw-length measure could have filled that whole window.
        let start = 0
        let witnessed = false
        pieces.forEach((piece, index) => {
          if (
            piece.kind === 'message' &&
            index < pieces.length - 1 &&
            piece.raw.length < SLACK_CHAT_UPDATE_TEXT_LIMIT &&
            sentLengthOf(text.slice(start, start + SLACK_CHAT_UPDATE_TEXT_LIMIT)) >
              SLACK_CHAT_UPDATE_TEXT_LIMIT
          ) {
            witnessed = true
          }
          start += piece.raw.length
        })
        if (witnessed) measureMattered += 1
      }),
      // Fixed seed for a reproducible run; endOnFailure reports the first counterexample
      // without shrinking, which takes minutes on answers of up to 30,000 characters.
      { seed: 1515, numRuns: 100, endOnFailure: true }
    )
    expect(measureMattered).toBeGreaterThan(0)
  })

  it('uploads a fence that fits raw and not escaped', () => {
    const body = Array.from({ length: 10 }, () => `${'x'.repeat(397)}<`).join('') + 'xx'
    const fence = '```\n' + body + '\n```'
    expect(fence.length).toBe(3_990)
    // Liveness: the fence fits the limit raw and exceeds it as sent.
    expect(fence.length).toBeLessThanOrEqual(SLACK_CHAT_UPDATE_TEXT_LIMIT)
    expect(sentLengthOf(fence)).toBeGreaterThan(SLACK_CHAT_UPDATE_TEXT_LIMIT)

    const plan = planSlackReply(`Intro\n\n${fence}`)
    expect(plan.followUps.filter(part => part.kind === 'snippet')).toEqual([
      { kind: 'snippet', filename: 'reply-part-2.txt', text: fence },
    ])
    for (const message of messageTexts(plan)) {
      expect(unescapeSlack(message)).not.toContain(fence)
      expect(message).not.toContain('x'.repeat(397))
    }
  })

  it('keeps the tail snippet unescaped once follow-up messages pass the cap', () => {
    const paragraph = `${'a'.repeat(3_960)} <b> & c`
    expect(sentLengthOf(`\n\n${paragraph}`)).toBeLessThanOrEqual(SLACK_CHAT_UPDATE_TEXT_LIMIT)
    const text = Array.from({ length: 12 }, () => paragraph).join('\n\n')
    const plan = planSlackReply(text)

    const kinds = plan.followUps.map(part => part.kind)
    // Liveness: exactly 8 follow-up messages come before the tail snippet.
    expect(kinds).toEqual([...Array.from({ length: 8 }, () => 'message'), 'snippet'])
    expect(plan.acknowledgement).toBe(escapeForSlack(paragraph))
    for (const part of plan.followUps.slice(0, 8)) {
      expect(part.text).toBe(escapeForSlack(`\n\n${paragraph}`))
      expect(part.text).not.toMatch(RAW_CONTROL_CHARACTER)
    }
    const tail = plan.followUps[8]!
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
    const fence = '```\n' + 'if (a < b && c > d)\n' + 'x'.repeat(4_972) + '\n```'
    expect(fence.length).toBe(5_000)
    const text = `${'a'.repeat(3_998)}&${'b'.repeat(100)}\n\n${fence}\n\nx <y> & z`
    // Liveness: the input has an `&` at raw index 3,998.
    expect(text[3_998]).toBe('&')

    const plan = planSlackReply(text)
    const snippets = plan.followUps.filter(part => part.kind === 'snippet')
    const messages = messageTexts(plan)
    // Liveness: one snippet and at least three message pieces, the acknowledgement included.
    expect(snippets).toHaveLength(1)
    expect(messages.length).toBeGreaterThanOrEqual(3)

    // Soft assertions: a failure reports every numbered property that broke, not only the first.
    // (1) The snippet is the raw fence plus the line break after its closing marker.
    expect.soft(snippets[0]?.text, '(1) raw snippet').toBe(`${fence}\n`)
    // (2) Every message piece fits as sent.
    for (const message of messages) {
      expect
        .soft(message.length, '(2) sent length')
        .toBeLessThanOrEqual(SLACK_CHAT_UPDATE_TEXT_LIMIT)
    }
    // (3) No message piece ends inside an entity or carries a raw control character.
    for (const message of messages) {
      expect.soft(message, '(3) whole entities').not.toMatch(CUT_ENTITY_ENDING)
      expect.soft(message, '(3) no raw control character').not.toMatch(RAW_CONTROL_CHARACTER)
    }
    // (4) Unescaped messages and the raw snippet, in plan order, restore the answer.
    expect.soft(restoredText(plan), '(4) restored answer').toBe(text)
    // The plan traced from slackText.ts: hard cut before the `&`, fence snippet, closing prose.
    expect(plan.acknowledgement).toBe('a'.repeat(3_998))
    expect(plan.followUps).toEqual([
      { kind: 'message', text: `&amp;${'b'.repeat(100)}\n\n` },
      { kind: 'snippet', filename: 'reply-part-3.txt', text: `${fence}\n` },
      { kind: 'message', text: '\nx &lt;y&gt; &amp; z' },
    ])
  })
})

describe('channelRunErrorText', () => {
  it('escapes the reason for Slack', () => {
    expect(channelRunErrorText('<!channel> a & b <@U123>')).toBe(
      "⚠️ Sorry, I couldn't finish this request (&lt;!channel&gt; a &amp; b &lt;@U123&gt;). Try again or ask for a shorter answer."
    )
  })

  it('cuts the raw reason to 180 characters before it escapes it', () => {
    const text = channelRunErrorText('&'.repeat(400))
    expect(text).toMatch(/^[^&]*(&amp;){180}[^&]*$/)
    expect(text.length).toBeLessThanOrEqual(SLACK_CHAT_UPDATE_TEXT_LIMIT)
  })

  it('collapses whitespace runs in the reason', () => {
    expect(channelRunErrorText('the tool   failed  twice')).toBe(
      "⚠️ Sorry, I couldn't finish this request (the tool failed twice). Try again or ask for a shorter answer."
    )
  })

  it('names an unknown error when the reason is blank', () => {
    expect(channelRunErrorText('   ')).toContain('(unknown error)')
  })
})

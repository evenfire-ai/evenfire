import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { scanSlackMentions as readerScan } from '../../workflow-approval-request-reader/src/slackMention.js'
import { scanSlackMentions as controlApiScan } from '../src/services/slackMentionParser.js'

// PR07 fix round 1, C6 S2 (X1): the reader and control-api keep two copies of
// `scanSlackMentions` (the packages share no code). This test runs both copies
// and a reference written here on the same generated texts, own ids and limits.
// The reader's file has no imports, so control-api can import its source, as
// `auth.gfsToken.test.ts` imports the gfs-controller sources.

type Scan = { ownMentioned: boolean; otherIds: string[] }

function isIdCharacter(character: string): boolean {
  return (character >= 'A' && character <= 'Z') || (character >= '0' && character <= '9')
}

/**
 * The direct reading of the mention rule, with no close cursor and no early
 * stop: every `<@` is a candidate (CR-1); its id is the longest run of
 * `A-Z0-9` after `<@`, at least one character (CR-2); `>` after the id closes
 * the mention, `|` opens a label that the first later `>` closes, anything
 * else is no mention (CR-3); the ids are the distinct ids of all mentions in
 * order of first appearance (CR-4). `ownMentioned` is read on the whole text,
 * and the other ids are cut to the limit afterwards. O(n²) on purpose.
 */
function referenceScan(text: string, ownId: string | null, otherIdLimit: number): Scan {
  const ids: string[] = []
  for (let start = 0; start < text.length; start += 1) {
    if (!text.startsWith('<@', start)) continue
    let end = start + 2
    while (end < text.length && isIdCharacter(text.charAt(end))) end += 1
    if (end === start + 2) continue
    const next = text.charAt(end)
    const closed = next === '>' || (next === '|' && text.indexOf('>', end + 1) !== -1)
    if (!closed) continue
    const id = text.slice(start + 2, end)
    if (!ids.includes(id)) ids.push(id)
  }
  return {
    ownMentioned: ownId !== null && ids.includes(ownId),
    otherIds: ids.filter(id => id !== ownId).slice(0, otherIdLimit),
  }
}

const SHORT_OWN_ID = 'A'
const LONG_OWN_ID = 'U0BOTA00001'
const OWN_IDS = [null, SHORT_OWN_ID, LONG_OWN_ID] as const
const LIMITS = [2, 51, 1000] as const

// `AB` and `U0BOTA000012` extend an own id: a longer id that begins with the
// bot's id is another user (CR-2).
const IDS = ['A', 'AB', 'B', 'U0BOTA00001', 'U0BOTA000012', 'U0BOTB00002', 'U0PERSON001']
// The whole-mention tokens `<@A>` and `<@U0BOTA00001>` make generated texts
// reach an own mention in every run, so the own-mention witness is met.
const TOKENS = [
  '<@',
  '|',
  '>',
  '<',
  '<!here>',
  ' ',
  'hi',
  'x',
  'verify',
  ...IDS,
  '<@A>',
  '<@U0BOTA00001>',
]

/** The label of the first mention is closed by the second mention's `>`: two ids. */
const DIVERGENCE_TEXT = '<@U0BOTA00001|x <@U0BOTB00002>'
/** A label with no later `>`: no mention. */
const UNTERMINATED_LABEL_TEXT = 'done -> <@U0BOTA00001|fixture-bot'

describe('Slack mention scans, reader and control-api (C6 S2)', () => {
  it('the reference returns two ids for the divergence class and none for an unterminated label', () => {
    expect(referenceScan(DIVERGENCE_TEXT, null, 1000).otherIds).toEqual([
      'U0BOTA00001',
      'U0BOTB00002',
    ])
    expect(referenceScan(UNTERMINATED_LABEL_TEXT, null, 1000).otherIds).toEqual([])
  })

  it.each(
    [DIVERGENCE_TEXT, UNTERMINATED_LABEL_TEXT].flatMap(text =>
      OWN_IDS.flatMap(ownId => LIMITS.map(limit => [text, ownId, limit] as const))
    )
  )(
    'fixed example %j, ownId %j, limit %i: both scans equal the reference',
    (text, ownId, limit) => {
      const expected = referenceScan(text, ownId, limit)
      expect(readerScan(text, ownId, limit)).toEqual(expected)
      expect(controlApiScan(text, ownId, limit)).toEqual(expected)
    }
  )

  it('reader and control-api scans agree', () => {
    let runs = 0
    let textsWithMention = 0
    let textsWithOwnMention = 0
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...TOKENS), { maxLength: 60 }).map(tokens => tokens.join('')),
        fc.constantFrom(...OWN_IDS),
        fc.constantFrom(...LIMITS),
        (text, ownId, limit) => {
          runs += 1
          const expected = referenceScan(text, ownId, limit)
          if (referenceScan(text, null, 1000).otherIds.length > 0) textsWithMention += 1
          if (expected.ownMentioned) textsWithOwnMention += 1
          expect(readerScan(text, ownId, limit)).toEqual(expected)
          expect(controlApiScan(text, ownId, limit)).toEqual(expected)
        }
      ),
      {
        numRuns: 5_000,
        examples: [
          [DIVERGENCE_TEXT, null, 1000],
          [UNTERMINATED_LABEL_TEXT, LONG_OWN_ID, 2],
        ],
      }
    )
    // Witness: the property ran, and the generator reached texts with mentions
    // and with an own mention, so equality was not only checked on empty scans.
    expect(runs).toBeGreaterThanOrEqual(5_000)
    expect(textsWithMention).toBeGreaterThan(0)
    expect(textsWithOwnMention).toBeGreaterThan(0)
  })
})

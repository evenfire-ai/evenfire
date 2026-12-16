import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  mentionsOwnBot,
  scanSlackMentions,
  startsWithOwnMention,
  withoutLeadingOwnMention,
} from '../src/slackMention.js'

/**
 * The shared table of Slack mention cases, plain data read by both packages: control-api's
 * `test/slackMentionParser.test.ts` runs the same file against its copy of
 * `scanSlackMentions`, so both copies give the same mentioned ids and the same "mentions
 * the bot" verdict per case. The reader also asserts its own-mention functions on the
 * same columns, and on two columns only it reads:
 *
 * - `startsWithBotMention`: the text starts with a mention of the bot, then whitespace or
 *   the end.
 * - `withoutLeadingBotMention`: the text with a leading mention of the bot removed,
 *   untrimmed; the text itself when it has none.
 *
 * Every `botUserId` of the table is made of `A-Z0-9`. An own id outside that set is pinned
 * in `slackMention.ownScan.test.ts`, because `mentionsOwnBot` and `scanSlackMentions`
 * differ on it by definition.
 */
type SlackMentionCase = {
  name: string
  rows: string[]
  text: string
  botUserId: string
  mentionedUserIds: string[]
  mentionsBot: boolean
  startsWithBotMention: boolean
  withoutLeadingBotMention: string
}

const SLACK_MENTION_CASES = JSON.parse(
  readFileSync(new URL('../../tests/contracts/slack-mention-cases.json', import.meta.url), 'utf8')
) as SlackMentionCase[]

// A limit no case of the table reaches, so `otherIds` is every other id.
const NO_LIMIT = 1000

describe('the reader Slack mention parser against the shared mention table', () => {
  it('has cases to run, with and without a mention of the bot', () => {
    expect(SLACK_MENTION_CASES.length).toBeGreaterThan(33)
    expect(SLACK_MENTION_CASES.some(c => c.mentionsBot)).toBe(true)
    expect(SLACK_MENTION_CASES.some(c => !c.mentionsBot)).toBe(true)
    expect(SLACK_MENTION_CASES.every(c => /^[A-Z0-9]+$/.test(c.botUserId))).toBe(true)
  })

  it.each(SLACK_MENTION_CASES.map(c => [`${c.rows.join(',')} ${c.name}`, c] as const))(
    '%s',
    (_title, testCase) => {
      expect(scanSlackMentions(testCase.text, null, NO_LIMIT)).toEqual({
        ownMentioned: false,
        otherIds: testCase.mentionedUserIds,
      })
      expect(scanSlackMentions(testCase.text, testCase.botUserId, NO_LIMIT)).toEqual({
        ownMentioned: testCase.mentionsBot,
        otherIds: testCase.mentionedUserIds.filter(id => id !== testCase.botUserId),
      })
      expect(mentionsOwnBot(testCase.text, testCase.botUserId)).toBe(testCase.mentionsBot)
      expect(startsWithOwnMention(testCase.text, testCase.botUserId)).toBe(
        testCase.startsWithBotMention
      )
      expect(withoutLeadingOwnMention(testCase.text, testCase.botUserId)).toBe(
        testCase.withoutLeadingBotMention
      )
    }
  )
})

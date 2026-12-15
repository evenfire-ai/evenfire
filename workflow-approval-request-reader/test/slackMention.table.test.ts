import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  mentionedUserIds,
  mentionsOwnBot,
  startsWithOwnMention,
  withoutLeadingOwnMention,
} from '../src/slackMention.js'

/**
 * The one table of Slack mention cases (C6 S15), plain data shared with
 * control-api, whose `test/slackMentionParser.test.ts` runs the same file
 * against its parser: both give the same mentioned ids and the same "mentions
 * the bot" verdict per case. The other two columns are the reader's only:
 *
 * - `startsWithBotMention`: the text starts with the bot's mention, followed by
 *   whitespace or the end;
 * - `withoutLeadingBotMention`: the text with a leading mention of the bot
 *   removed, untrimmed; the text itself when it has none.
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

describe('the reader Slack mention parser against the shared mention table', () => {
  it('has cases to run', () => {
    expect(SLACK_MENTION_CASES.length).toBeGreaterThan(0)
  })

  it.each(SLACK_MENTION_CASES.map(c => [`${c.rows.join(',')} ${c.name}`, c] as const))(
    '%s',
    (_title, testCase) => {
      expect(mentionedUserIds(testCase.text)).toEqual(testCase.mentionedUserIds)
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

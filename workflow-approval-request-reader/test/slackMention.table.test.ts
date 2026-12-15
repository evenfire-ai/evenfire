import { describe, expect, it } from 'vitest'
import {
  mentionedUserIds,
  mentionsOwnBot,
  startsWithOwnMention,
  withoutLeadingOwnMention,
} from '../src/slackMention.js'
import { SLACK_MENTION_CASES } from './fixtures/slackMentionCases.js'

describe('the reader Slack mention parser against the shared mention table', () => {
  it('has cases to run', () => {
    expect(SLACK_MENTION_CASES.length).toBeGreaterThan(10)
  })

  it.each(SLACK_MENTION_CASES)('$name', testCase => {
    expect(mentionedUserIds(testCase.text)).toEqual(testCase.mentionedUserIds)
    expect(mentionsOwnBot(testCase.text, testCase.botUserId)).toBe(testCase.mentionsBot)
    expect(startsWithOwnMention(testCase.text, testCase.botUserId)).toBe(
      testCase.startsWithBotMention
    )
    expect(withoutLeadingOwnMention(testCase.text, testCase.botUserId)).toBe(
      testCase.withoutLeadingBotMention
    )
  })
})

import { describe, expect, it } from 'vitest'
import { parseSlackContextSendersAnswer } from '../slackContextRead'
import {
  type ContextSendersDirectory,
  contextSendersAnswer,
} from './fixtures/contextSendersAnswers'

/**
 * Producer round trip for the sender classification answer. The bodies below
 * are copied verbatim from control-api's own output: the route tests in
 * `control-api/test/slackContextSenders.route.test.ts` ("cost per call" and
 * "no sent id matches") recorded what `POST
 * /api/v1/workflow-approval-mediums/slack/context-senders` answered. The
 * directory mirrors that test's setup: one linked member, the receiving
 * channel's bot, the bot of another Slack channel of the same workspace, and
 * one allowlisted external bot.
 */
const ROUTE_TEST_DIRECTORY: ContextSendersDirectory = {
  members: ['U0MEMBER'],
  thisBot: 'U0THISBOT',
  evenfireBots: ['U0OTHERBOT'],
  readableExternalBots: ['U0EXTBOT'],
}

const RECORDED = [
  {
    test: 'cost per call',
    senderIds: ['U0MEMBER', 'U0THISBOT', 'U0OTHERBOT', 'U0EXTBOT', 'U0NOBODY'],
    body: {
      members: ['U0MEMBER'],
      thisBot: 'U0THISBOT',
      evenfireBots: ['U0OTHERBOT'],
      readableExternalBots: ['U0EXTBOT'],
    },
  },
  {
    test: 'no sent id matches',
    senderIds: ['U0NOBODY'],
    body: {
      members: [],
      thisBot: null,
      evenfireBots: [],
      readableExternalBots: [],
    },
  },
] as const

describe('sender classification answers recorded from control-api', () => {
  it.each(RECORDED)('channel-reader accepts the recorded "$test" answer as sent', recorded => {
    const parsed = parseSlackContextSendersAnswer(recorded.body, recorded.senderIds)

    expect(parsed).toEqual(recorded.body)
  })

  it.each(RECORDED)(
    'the test fixture builds the recorded "$test" answer exactly, order included',
    recorded => {
      expect(contextSendersAnswer(recorded.senderIds, ROUTE_TEST_DIRECTORY)).toStrictEqual(
        recorded.body
      )
    }
  )
})

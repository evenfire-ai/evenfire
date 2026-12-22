import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { slackOpensThread } from '../src/server.js'

/**
 * The shared table of Slack thread-open cases (E11). The reader decides
 * `opensThread` from a payload before it reads the target bot's id
 * (`slackOpensThread`); control-api, which knows the bot's id, reads a reader
 * `false` as `true` when the text mentions exactly one other user
 * (`slackThreadParticipation` in control-api's `workflowApprovalReader.ts`).
 * Each case carries the text, the target bot's own user id, the reader's
 * expected `opensThread`, and the effective value control-api must apply. The
 * control-api half runs the same file in
 * `control-api/test/slackThreadParticipation.model.realPostgres.test.ts`.
 */
type SlackThreadOpenCase = {
  name: string
  text: string
  botUserId: string
  readerOpensThread: boolean
  controlApiEffectiveOpensThread: boolean
}

const SLACK_THREAD_OPEN_CASES = JSON.parse(
  readFileSync(new URL('../../tests/contracts/slack-thread-open-cases.json', import.meta.url), 'utf8')
) as SlackThreadOpenCase[]

/** A Slack `event_callback` carrying a person's message with `text`. */
function payloadFor(text: string): Record<string, unknown> {
  return {
    type: 'event_callback',
    team_id: 'T0FIXTURE1',
    event: {
      type: 'message',
      channel: 'C0CHANNEL01',
      channel_type: 'channel',
      ts: '1765800000.000100',
      text,
      user: 'U0PERSON001',
    },
  }
}

describe('the reader Slack thread-open decision against the shared table (E11)', () => {
  it('has cases to run, with both values present and cases where control-api corrects the reader', () => {
    expect(SLACK_THREAD_OPEN_CASES.length).toBeGreaterThan(10)
    expect(SLACK_THREAD_OPEN_CASES.some(c => c.readerOpensThread)).toBe(true)
    expect(SLACK_THREAD_OPEN_CASES.some(c => !c.readerOpensThread)).toBe(true)
    expect(SLACK_THREAD_OPEN_CASES.some(c => c.controlApiEffectiveOpensThread)).toBe(true)
    expect(SLACK_THREAD_OPEN_CASES.some(c => !c.controlApiEffectiveOpensThread)).toBe(true)
    expect(
      SLACK_THREAD_OPEN_CASES.filter(c => !c.readerOpensThread && c.controlApiEffectiveOpensThread)
        .length
    ).toBeGreaterThan(0)
    expect(SLACK_THREAD_OPEN_CASES.every(c => c.botUserId !== '' && c.text !== '')).toBe(true)
  })

  it.each(SLACK_THREAD_OPEN_CASES.map(c => [`${c.name} (own ${c.botUserId})`, c] as const))(
    '%s',
    (_title, testCase) => {
      expect(slackOpensThread(payloadFor(testCase.text))).toBe(testCase.readerOpensThread)
    }
  )
})

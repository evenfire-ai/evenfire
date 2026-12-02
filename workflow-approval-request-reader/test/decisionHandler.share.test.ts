// PR01 S13 (R30, R65, R66, L-3): a forwarded Slack message (an attachment with
// `is_share: true`) is handed off with the forwarded author and text. Payloads are the
// BUG-344 share fixtures (fixtures/slackShareCapture.ts): captured structure, synthetic
// identities.
import { describe, expect, it } from 'vitest'
import { normalizeSlackEventMessage, slackEventReadsBotUserId } from '../src/decisionHandler.js'
import {
  CAPTURE_A_ORIGINAL,
  CAPTURE_A_SHARE_BOT_POST,
  CAPTURE_A_SHARE_COMMENT_APP_MENTION,
  CAPTURE_A_SHARE_COMMENT_MESSAGE,
  CAPTURE_A_SHARE_NO_COMMENT,
  CAPTURE_B_SHARE_COMMENT_MESSAGE,
  SHARE_CAPTURE_BOT_A_USER_ID,
  SHARE_CAPTURE_BOT_B_USER_ID,
  SHARE_CAPTURE_CHANNEL_ID,
  SHARE_CAPTURE_HUMAN_USER_ID,
  SHARE_CAPTURE_TEAM_ID,
} from './fixtures/slackShareCapture.js'

const FORWARDED_ORIGINAL = `Forwarded message from Fixture Person (${SHARE_CAPTURE_HUMAN_USER_ID}):\nBUG-344 original`

describe('Slack shared messages', () => {
  it('shares render the forwarded author and text', () => {
    // #3: a forward without a comment. Its top-level text is empty.
    const noComment = normalizeSlackEventMessage(CAPTURE_A_SHARE_NO_COMMENT, {
      botUserId: SHARE_CAPTURE_BOT_A_USER_ID,
    })
    expect(noComment).toMatchObject({
      content: FORWARDED_ORIGINAL,
      providerUserId: SHARE_CAPTURE_HUMAN_USER_ID,
      providerWorkspaceId: SHARE_CAPTURE_TEAM_ID,
      providerChannelId: SHARE_CAPTURE_CHANNEL_ID,
      providerEventId: `slack:${SHARE_CAPTURE_TEAM_ID}:${SHARE_CAPTURE_CHANNEL_ID}:fb32de51-b1bb-4c9b-a01a-a860ea576f2d`,
    })
    // A forward is a payload with message identity: control-api reads the bot id for it.
    expect(slackEventReadsBotUserId(CAPTURE_A_SHARE_NO_COMMENT)).toBe(true)

    // #4: the comment, a blank line, then the forwarded block. The app_mention strips
    // the leading own mention as for any app_mention.
    expect(
      normalizeSlackEventMessage(CAPTURE_A_SHARE_COMMENT_APP_MENTION, {
        botUserId: SHARE_CAPTURE_BOT_A_USER_ID,
      })?.content
    ).toBe(`revisa esto\n\n${FORWARDED_ORIGINAL}`)
    expect(
      normalizeSlackEventMessage(CAPTURE_A_SHARE_COMMENT_MESSAGE, {
        botUserId: SHARE_CAPTURE_BOT_A_USER_ID,
        stripLeadingMention: true,
      })?.content
    ).toBe(`revisa esto\n\n${FORWARDED_ORIGINAL}`)
    // App B is not mentioned; its message keeps the comment as typed.
    expect(
      normalizeSlackEventMessage(CAPTURE_B_SHARE_COMMENT_MESSAGE, {
        botUserId: SHARE_CAPTURE_BOT_B_USER_ID,
      })?.content
    ).toBe(`<@${SHARE_CAPTURE_BOT_A_USER_ID}> revisa esto\n\n${FORWARDED_ORIGINAL}`)

    // #5: a forwarded bot post arrives as the human's message; the block names the bot.
    expect(
      normalizeSlackEventMessage(CAPTURE_A_SHARE_BOT_POST, {
        botUserId: SHARE_CAPTURE_BOT_A_USER_ID,
      })?.content
    ).toBe(
      `Forwarded message from PR21 Capture A (${SHARE_CAPTURE_BOT_A_USER_ID}):\nStage 1 capture: message posted by bot A`
    )

    // Positive control: a message without attachments keeps its text alone.
    expect(
      normalizeSlackEventMessage(CAPTURE_A_ORIGINAL, { botUserId: SHARE_CAPTURE_BOT_A_USER_ID })
        ?.content
    ).toBe('BUG-344 original')
  })

  it('an attachment that is not a share does not make an empty message usable', () => {
    const event = (CAPTURE_A_SHARE_NO_COMMENT as { event: Record<string, unknown> }).event
    const attachments = event.attachments as Array<Record<string, unknown>>
    const unfurl = {
      ...CAPTURE_A_SHARE_NO_COMMENT,
      event: { ...event, attachments: attachments.map(({ is_share: _s, ...rest }) => rest) },
    }
    expect(normalizeSlackEventMessage(unfurl, { botUserId: SHARE_CAPTURE_BOT_A_USER_ID })).toBeNull()
    expect(slackEventReadsBotUserId(unfurl)).toBe(false)
    // Liveness witness: the same envelope with the share flag is usable.
    expect(
      normalizeSlackEventMessage(CAPTURE_A_SHARE_NO_COMMENT, {
        botUserId: SHARE_CAPTURE_BOT_A_USER_ID,
      })
    ).not.toBeNull()
  })
})

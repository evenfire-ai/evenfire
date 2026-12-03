// PR01 S13 (R30, R65, R66, L-3): a forwarded Slack message (an attachment with
// `is_share: true`) is handed off with the forwarded author and text. Payloads are the
// BUG-344 share fixtures (fixtures/slackShareCapture.ts): captured structure, synthetic
// identities.
import { describe, expect, it } from 'vitest'
import {
  normalizeSlackEventEnrollment,
  normalizeSlackEventMessage,
  slackEventReadsBotUserId,
} from '../src/decisionHandler.js'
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

// PR01 r1 S116 (R190-R194, X112): a share whose text is empty after trimming is dropped,
// and a block's header names only the author parts the share carries. No capture has an
// empty share or a share without an author, so every input below is the captured forward
// #3 (CAPTURE_A_SHARE_NO_COMMENT), #4 (the comment forwards) or #5 (the bot post) with
// share fields emptied or removed. The capture carries no Slack verification token, and
// none is added here.
describe('empty shares', () => {
  const OPTIONS = { botUserId: SHARE_CAPTURE_BOT_A_USER_ID }

  function eventOf(payload: Readonly<Record<string, unknown>>): Record<string, unknown> {
    return (payload as { event: Record<string, unknown> }).event
  }

  function firstShare(payload: Readonly<Record<string, unknown>>): Record<string, unknown> {
    return (eventOf(payload).attachments as Array<Record<string, unknown>>)[0]!
  }

  const SHARE = firstShare(CAPTURE_A_SHARE_NO_COMMENT)
  const BOT_SHARE = firstShare(CAPTURE_A_SHARE_BOT_POST)
  const EMPTY_SHARE = { ...SHARE, text: '' }
  const BLANK_SHARE = { ...SHARE, text: ' \n\t ' }

  /** `base` with its event's attachments replaced. */
  function withShares(
    base: Readonly<Record<string, unknown>>,
    attachments: Array<Record<string, unknown>>
  ): Record<string, unknown> {
    return { ...base, event: { ...eventOf(base), attachments } }
  }

  /** The captured share with the named fields removed. */
  function shareWithout(...fields: string[]): Record<string, unknown> {
    return Object.fromEntries(Object.entries(SHARE).filter(([key]) => !fields.includes(key)))
  }

  it('R190: a share with text, name and id renders all three', () => {
    expect(
      normalizeSlackEventMessage(withShares(CAPTURE_A_SHARE_NO_COMMENT, [SHARE]), OPTIONS)?.content
    ).toBe(FORWARDED_ORIGINAL)
  })

  it.each([
    ['empty text', EMPTY_SHARE],
    ['whitespace-only text', BLANK_SHARE],
  ])('R191: a comment-less event whose shares have %s is not a message', (_label, share) => {
    const payload = withShares(CAPTURE_A_SHARE_NO_COMMENT, [share, { ...EMPTY_SHARE, id: 2 }])
    expect(normalizeSlackEventMessage(payload, OPTIONS)).toBeNull()
    // Not a message: control-api is asked `not_required` and the event is ignored.
    expect(slackEventReadsBotUserId(payload)).toBe(false)
    // Enrollment normalizer column: no message identity, no command.
    expect(normalizeSlackEventEnrollment(payload, OPTIONS)).toBeNull()
    // Liveness witness: the same payload with a text in the share is a message.
    const withText = withShares(CAPTURE_A_SHARE_NO_COMMENT, [
      { ...share, text: 'BUG-344 original' },
    ])
    expect(normalizeSlackEventMessage(withText, OPTIONS)?.content).toBe(FORWARDED_ORIGINAL)
    expect(slackEventReadsBotUserId(withText)).toBe(true)
  })

  it('R192: a comment plus an empty share hands off the comment only', () => {
    // `message` column, with the target's own leading mention stripped.
    expect(
      normalizeSlackEventMessage(withShares(CAPTURE_A_SHARE_COMMENT_MESSAGE, [EMPTY_SHARE]), {
        ...OPTIONS,
        stripLeadingMention: true,
      })?.content
    ).toBe('revisa esto')
    // `app_mention` column.
    expect(
      normalizeSlackEventMessage(
        withShares(CAPTURE_A_SHARE_COMMENT_APP_MENTION, [BLANK_SHARE]),
        OPTIONS
      )?.content
    ).toBe('revisa esto')
    // Enrollment normalizer column: a verify comment with an empty share still enrols.
    const verify = withShares(
      {
        ...CAPTURE_A_SHARE_COMMENT_MESSAGE,
        event: {
          ...eventOf(CAPTURE_A_SHARE_COMMENT_MESSAGE),
          text: `<@${SHARE_CAPTURE_BOT_A_USER_ID}> verify 123456`,
        },
      },
      [EMPTY_SHARE]
    )
    expect(normalizeSlackEventEnrollment(verify, OPTIONS)).toMatchObject({
      medium: 'slack',
      nonce: '123456',
    })
  })

  it.each([
    [
      'without author_name',
      ['author_name'],
      `Forwarded message from ${SHARE_CAPTURE_HUMAN_USER_ID}:`,
    ],
    ['without author_id', ['author_id'], 'Forwarded message from Fixture Person:'],
    ['without either', ['author_name', 'author_id'], 'Forwarded message:'],
  ])('R193: a share %s labels only what it carries', (_label, removed, header) => {
    const payload = withShares(CAPTURE_A_SHARE_NO_COMMENT, [shareWithout(...removed)])
    expect(normalizeSlackEventMessage(payload, OPTIONS)?.content).toBe(
      `${header}\nBUG-344 original`
    )
  })

  it('R194: empty shares are dropped and the others keep their order', () => {
    const payload = withShares(CAPTURE_A_SHARE_NO_COMMENT, [
      EMPTY_SHARE,
      SHARE,
      BLANK_SHARE,
      BOT_SHARE,
    ])
    expect(normalizeSlackEventMessage(payload, OPTIONS)?.content).toBe(
      `${FORWARDED_ORIGINAL}\n\nForwarded message from PR21 Capture A (${SHARE_CAPTURE_BOT_A_USER_ID}):\nStage 1 capture: message posted by bot A`
    )
  })
})

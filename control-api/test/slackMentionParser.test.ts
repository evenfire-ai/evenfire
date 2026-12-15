import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { slackPersonMessage } from '../src/services/slackEventFields.js'
import { slackMentionedUserIds, slackTextMentionsUser } from '../src/services/slackMentionParser.js'

// C6 S15 (control-api half) for X7, and the control-api edit accessor (X12).

/**
 * The one table of Slack mention cases (C6 S15). The reader's
 * `test/slackMention.table.test.ts` runs the same file against its parser, so
 * both parsers give the same verdict per case: the mentioned ids and whether
 * the bot is mentioned. The leading-mention columns are the reader's only.
 */
type SlackMentionCase = {
  name: string
  rows: string[]
  botUserId: string
  text: string
  mentionedUserIds: string[]
  mentionsBot: boolean
}

const SLACK_MENTION_CASES = JSON.parse(
  readFileSync(new URL('../../tests/contracts/slack-mention-cases.json', import.meta.url), 'utf8')
) as SlackMentionCase[]

describe('control-api Slack mention parser (X7, S15 table)', () => {
  it('runs a non-empty table', () => {
    expect(SLACK_MENTION_CASES.length).toBeGreaterThan(0)
  })

  it.each(SLACK_MENTION_CASES.map(c => [`${c.rows.join(',')} ${c.name}`, c] as const))(
    '%s',
    (_title, testCase) => {
      expect(slackMentionedUserIds(testCase.text)).toEqual(testCase.mentionedUserIds)
      expect(slackTextMentionsUser(testCase.text, testCase.botUserId)).toBe(testCase.mentionsBot)
    }
  )
})

const BOT_A = 'U0BOTA00001'
const PERSON = 'U0PERSON001'
const TS = '1765800000.000100'
const EDITED_TS = '1765800100.000200'
const THREAD_TS = '1765790000.000050'

function body(event: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event_callback', team_id: 'T0FIXTURE01', event }
}

/** A `message_changed` event of the captured shape: the edited message in `message`. */
function edit(input: {
  text: string
  previousText?: string | null
  threadTs?: string
  edited?: boolean
  botId?: string
  parentUserId?: string
}): Record<string, unknown> {
  const message: Record<string, unknown> = {
    channel_type: 'channel',
    client_msg_id: '00000000-0000-4000-8000-0000000000a1',
    team: 'T0FIXTURE01',
    text: input.text,
    ts: TS,
    type: 'message',
    user: PERSON,
    ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
    ...(input.parentUserId ? { parent_user_id: input.parentUserId } : {}),
    ...(input.botId ? { bot_id: input.botId } : {}),
    ...(input.edited === false ? {} : { edited: { user: PERSON, ts: EDITED_TS } }),
  }
  return body({
    channel: 'C0CHANNEL01',
    channel_type: 'channel',
    event_ts: EDITED_TS,
    hidden: true,
    message,
    previous_message:
      input.previousText === null
        ? { ...message, text: undefined, edited: undefined }
        : { ...message, text: input.previousText ?? 'before', edited: undefined },
    subtype: 'message_changed',
    ts: EDITED_TS,
    type: 'message',
  })
}

describe('control-api Slack edit accessor (X12)', () => {
  it('reads an edit from event.message: text, thread, first-post author; ts is the original', () => {
    const parsed = slackPersonMessage(
      edit({ text: `<@${BOT_A}> again`, threadTs: THREAD_TS, parentUserId: BOT_A })
    )
    expect(parsed).toEqual({
      conversationId: 'C0CHANNEL01',
      text: `<@${BOT_A}> again`,
      threadRootId: THREAD_TS,
      inThread: true,
      firstPostAuthor: BOT_A,
      isEdit: true,
    })
  })

  it('an edit at top level has its original ts as the root', () => {
    expect(slackPersonMessage(edit({ text: 'changed' }))?.threadRootId).toBe(TS)
  })

  it('an update without edited, with the text unchanged, or without previous text is not an edit', () => {
    expect(slackPersonMessage(edit({ text: 'same', edited: false }))).toBeNull()
    expect(slackPersonMessage(edit({ text: 'same', previousText: 'same' }))).toBeNull()
    expect(slackPersonMessage(edit({ text: 'changed', previousText: null }))).toBeNull()
    // Liveness: the same shape with a changed text is read.
    expect(slackPersonMessage(edit({ text: 'changed' }))).not.toBeNull()
  })

  it("an edit of a bot's post is not a person's message", () => {
    expect(slackPersonMessage(edit({ text: 'progress 2/3', botId: 'B0FIXTURE01' }))).toBeNull()
  })

  it('a plain reply reads parent_user_id; a broadcast reads root.user', () => {
    const reply = slackPersonMessage(
      body({
        type: 'message',
        channel: 'C0CHANNEL01',
        user: PERSON,
        text: 'more please',
        ts: TS,
        thread_ts: THREAD_TS,
        parent_user_id: BOT_A,
      })
    )
    expect(reply).toMatchObject({ inThread: true, firstPostAuthor: BOT_A, threadRootId: THREAD_TS })
    const broadcast = slackPersonMessage(
      body({
        type: 'message',
        subtype: 'thread_broadcast',
        channel: 'C0CHANNEL01',
        user: PERSON,
        text: 'more please',
        ts: TS,
        thread_ts: THREAD_TS,
        root: { type: 'message', user: BOT_A, ts: THREAD_TS, text: 'answer' },
      })
    )
    expect(broadcast).toMatchObject({ inThread: true, firstPostAuthor: BOT_A })
  })

  it("a thread's first post (thread_ts equal to ts) is top level", () => {
    const first = slackPersonMessage(
      body({
        type: 'message',
        channel: 'C0CHANNEL01',
        user: PERSON,
        text: 'x',
        ts: TS,
        thread_ts: TS,
      })
    )
    expect(first).toMatchObject({ inThread: false, threadRootId: TS, firstPostAuthor: '' })
  })

  it('a post with bot_id or an unread subtype is not a person message', () => {
    const post = { type: 'message', channel: 'C0CHANNEL01', user: BOT_A, text: 'x', ts: TS }
    expect(slackPersonMessage(body({ ...post, bot_id: 'B0FIXTURE01' }))).toBeNull()
    expect(slackPersonMessage(body({ ...post, subtype: 'channel_join' }))).toBeNull()
    expect(slackPersonMessage(body(post))).not.toBeNull()
  })
})

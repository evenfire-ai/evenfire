// PR01 S13 (R30, R65, R66, L-3): a forwarded Slack message (an attachment with
// `is_share: true`) is handed off with the forwarded author and text. Payloads are the
// BUG-344 share fixtures (fixtures/slackShareCapture.ts): captured structure, synthetic
// identities.
import { describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  type SlackTargetHandoffContext,
  handoffSlackMessageToChannelReader,
} from '../src/channelReaderClient.js'
import type { ReaderConfig } from '../src/config.js'
import type { ReaderMessageCommand } from '../src/decisionHandler.js'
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

const FORWARDED_ORIGINAL = 'Forwarded message from Fixture Person:\nBUG-344 original'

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
    ).toBe(`Forwarded message from PR21 Capture A:\nStage 1 capture: message posted by bot A`)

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
    expect(
      normalizeSlackEventMessage(unfurl, { botUserId: SHARE_CAPTURE_BOT_A_USER_ID })
    ).toBeNull()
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
      `Forwarded message from <@${SHARE_CAPTURE_HUMAN_USER_ID}>:`,
    ],
    ['without author_id', ['author_id'], 'Forwarded message from Fixture Person:'],
    ['without either', ['author_name', 'author_id'], 'Forwarded message:'],
  ])('R193: a share %s labels only what it carries', (_label, removed, header) => {
    const payload = withShares(CAPTURE_A_SHARE_NO_COMMENT, [shareWithout(...removed)])
    expect(normalizeSlackEventMessage(payload, OPTIONS)?.content).toBe(
      `${header}\nBUG-344 original`
    )
  })

  it.each(['B0APP00001', 'fixture-author', 'U0PERSON001>', ''])(
    'a share without a name does not show the author id %j, which is no user id',
    authorId => {
      const payload = withShares(CAPTURE_A_SHARE_NO_COMMENT, [
        { ...shareWithout('author_name'), author_id: authorId },
      ])
      expect(normalizeSlackEventMessage(payload, OPTIONS)?.content).toBe(
        'Forwarded message:\nBUG-344 original'
      )
    }
  )

  it.each([
    ['<@U0PERSON001>', '@U0PERSON001'],
    ['Ana <!channel> <#C0OTHER0001|x>', 'Ana !channel #C0OTHER0001|x'],
    ['Ana &lt;ops&gt;', 'Ana &lt;ops&gt;'],
  ])('a name with brackets, %j, holds no mention', (authorName, shown) => {
    const payload = withShares(CAPTURE_A_SHARE_NO_COMMENT, [{ ...SHARE, author_name: authorName }])
    expect(normalizeSlackEventMessage(payload, OPTIONS)?.content).toBe(
      `Forwarded message from ${shown}:\nBUG-344 original`
    )
  })

  it.each([
    ['with an author id', {}, `Forwarded message from <@${SHARE_CAPTURE_HUMAN_USER_ID}>:`],
    ['without one', { author_id: '' }, 'Forwarded message:'],
  ])('a name made only of brackets and blanks is no name, %s', (_label, more, header) => {
    const payload = withShares(CAPTURE_A_SHARE_NO_COMMENT, [
      { ...SHARE, author_name: ' <> > ', ...more },
    ])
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
      `${FORWARDED_ORIGINAL}\n\nForwarded message from PR21 Capture A:\nStage 1 capture: message posted by bot A`
    )
  })

  // PR01 r8 S116, R212 file columns: a message is handed off unless its content is empty
  // and it carries no file descriptor; the hand-off kind follows the files
  // (channelReaderClient.ts `hasAttachments`). No capture carries `files`, so the file
  // below copies the Slack file shape dev's tests use (inboundAttachments.test.ts
  // `normalizes_slack_file_share_with_text`): id, name, mimetype, size and the private
  // download URL.
  const SLACK_FILE = {
    id: 'F0SHARE0001',
    name: 'notes.pdf',
    mimetype: 'application/pdf',
    size: 2048,
    url_private_download: 'https://files.slack.com/files-pri/T0/F0SHARE0001/download/notes.pdf',
  }
  const SLACK_FILE_DESCRIPTOR = {
    providerAttachmentId: 'F0SHARE0001',
    filename: 'notes.pdf',
    declaredMediaType: 'application/pdf',
    reportedSizeBytes: 2048,
    downloadRef: {
      provider: 'slack',
      fileId: 'F0SHARE0001',
      urlPrivateDownload: 'https://files.slack.com/files-pri/T0/F0SHARE0001/download/notes.pdf',
      urlPrivate: null,
      fileAccess: null,
      isExternal: false,
    },
  }

  /** `base` with its event's attachments and files replaced. */
  function withSharesAndFiles(
    base: Readonly<Record<string, unknown>>,
    attachments: Array<Record<string, unknown>>,
    files: Array<Record<string, unknown>>
  ): Record<string, unknown> {
    return { ...base, event: { ...eventOf(base), attachments, files } }
  }

  /** The hand-off body the real client posts for a normalized message. */
  async function handoffBodyOf(command: ReaderMessageCommand): Promise<Record<string, unknown>> {
    const bodies: Array<Record<string, unknown>> = []
    const receiver = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(chunk as Buffer))
      req.on('end', () => {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve))
    try {
      const url = new URL('http://127.0.0.1')
      url.port = String((receiver.address() as AddressInfo).port)
      const cfg = {
        channelReaderUrlTemplate: url.toString().replace(/\/+$/, ''),
        channelReaderHandoffToken: 'handoff-test-token',
      } as ReaderConfig
      const result = await handoffSlackMessageToChannelReader(
        cfg,
        {
          targetId: 'slack:share',
          hostRef: 'host-share',
          communicationChannelRef: 'channels/slack-share',
          providerWorkspaceId: SHARE_CAPTURE_TEAM_ID,
          replyInThreads: false,
        } satisfies SlackTargetHandoffContext,
        command,
        false,
        2500
      )
      expect(result).toEqual({ ok: true })
    } finally {
      await new Promise<void>(resolve => receiver.close(() => resolve()))
    }
    expect(bodies).toHaveLength(1)
    return bodies[0]!
  }

  it.each([
    {
      row: 'text only',
      payload: () => withSharesAndFiles(CAPTURE_A_ORIGINAL, [], []),
      content: 'BUG-344 original',
      files: false,
    },
    {
      row: 'share only',
      payload: () => withSharesAndFiles(CAPTURE_A_SHARE_NO_COMMENT, [SHARE], []),
      content: FORWARDED_ORIGINAL,
      files: false,
    },
    {
      row: 'file only',
      payload: () => withSharesAndFiles(CAPTURE_A_SHARE_NO_COMMENT, [], [SLACK_FILE]),
      content: '',
      files: true,
    },
    {
      row: 'share + file',
      payload: () => withSharesAndFiles(CAPTURE_A_SHARE_NO_COMMENT, [SHARE], [SLACK_FILE]),
      content: FORWARDED_ORIGINAL,
      files: true,
    },
    {
      row: 'empty share + file',
      payload: () => withSharesAndFiles(CAPTURE_A_SHARE_NO_COMMENT, [EMPTY_SHARE], [SLACK_FILE]),
      content: '',
      files: true,
    },
  ])(
    'R212: $row is handed off, with the kind its files give',
    async ({ payload, content, files }) => {
      const message = normalizeSlackEventMessage(payload(), OPTIONS)
      expect(message).not.toBeNull()
      expect(message!.content).toBe(content)
      if (files) {
        expect(message!.attachments).toEqual([SLACK_FILE_DESCRIPTOR])
      } else {
        expect(message).not.toHaveProperty('attachments')
      }
      const body = await handoffBodyOf(message!)
      expect(body.kind).toBe(files ? 'slack.attachment-message.v1' : 'slack.message')
      expect(body.content).toBe(content)
      if (files) expect(body.attachments).toEqual([SLACK_FILE_DESCRIPTOR])
      else expect(body).not.toHaveProperty('attachments')
    }
  )

  it('R212: an empty share only is not a message', () => {
    const payload = withSharesAndFiles(CAPTURE_A_SHARE_NO_COMMENT, [EMPTY_SHARE], [])
    expect(normalizeSlackEventMessage(payload, OPTIONS)).toBeNull()
    expect(slackEventReadsBotUserId(payload)).toBe(false)
    // Liveness witness: the same payload with a text in the share is a message.
    const withText = withSharesAndFiles(
      CAPTURE_A_SHARE_NO_COMMENT,
      [{ ...EMPTY_SHARE, text: 'BUG-344 original' }],
      []
    )
    expect(normalizeSlackEventMessage(withText, OPTIONS)?.content).toBe(FORWARDED_ORIGINAL)
  })
})

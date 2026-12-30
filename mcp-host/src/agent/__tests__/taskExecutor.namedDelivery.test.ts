/**
 * The whole path of one Slack mention with names: the body channel-reader
 * records on the wire goes through the real message route and a real turn, and
 * the request the model receives holds names, not Slack codes, and says what
 * each mention is and where the message was sent.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import {
  SLACK_CONTEXT_CHANNEL,
  SLACK_CONTEXT_HOST_REF,
} from '../../server/__tests__/fixtures/channelContextBody'
import {
  RECORDED_NAMED_DELIVERY,
  namedSlackMessageBody,
} from '../../server/__tests__/fixtures/readableNamesBody'
import { makeHandlers } from '../../server/__tests__/testHelpers'
import { handleMessageRoute } from '../../server/routes'
import type { IncomingMessage, MessageResponse } from '../../server/types'
import { MENTIONED_SENTENCE, MENTION_KINDS_SENTENCE } from '../channelContext'
import { channelTask, requestText, runTurn } from './channelTurnHarness'

const { channelContext, sender, senderName, content, readableContent } = RECORDED_NAMED_DELIVERY
const PERMALINK = `https://example.slack.com/archives/${SLACK_CONTEXT_CHANNEL}/p1765000005000200`

async function admitted(body: Record<string, unknown>): Promise<IncomingMessage> {
  const messageHandler = vi.fn(
    async (_message: IncomingMessage): Promise<MessageResponse> => ({
      success: true,
      status: 'completed',
    })
  )
  const req = {
    body,
    query: {},
    runtimeCaller: {
      caller: 'channel-reader',
      hostRef: SLACK_CONTEXT_HOST_REF,
      channelType: body.channelType,
      channelId: body.channelId,
      sender: body.sender,
    },
  } as unknown as Request
  const writeHead = vi.fn().mockReturnThis()
  const res = {
    writeHead,
    end: vi.fn().mockReturnThis(),
    setHeader: vi.fn(),
  } as unknown as Response
  await handleMessageRoute(req, res, makeHandlers({ messageHandler }))
  expect(writeHead.mock.calls[0]?.[0]).toBe(200)
  expect(messageHandler).toHaveBeenCalledTimes(1)
  return messageHandler.mock.calls[0][0]
}

describe('a named Slack delivery, from the wire to the model', () => {
  it('the model reads names and none of the Slack ids', async () => {
    const run = await runTurn(channelTask(await admitted(namedSlackMessageBody())))
    expect(run.requests).toHaveLength(1)
    const text = requestText(run.requests[0]!)

    expect(text).toContain(`sender: "${senderName}"`)
    expect(text).toContain(readableContent)
    for (const message of channelContext.messages) {
      expect(text).toContain(`[${message.ts}] ${message.author} "${message.authorName}": `)
    }

    expect(text.split('This message was sent in the Slack channel "#deploys".\n')).toHaveLength(2)
    const lines = text.split('\n')
    const list = lines.indexOf(MENTION_KINDS_SENTENCE)
    expect(lines[list - 1]).toBe(MENTIONED_SENTENCE)
    expect(lines.slice(list + 1, list + 9)).toEqual([
      '"@Evenfire": this agent',
      '"@Gus": person',
      '"#deploys": channel',
      '"@Bo": person',
      '"#general": channel',
      '"a private channel": channel',
      '"@ops": user group',
      '"@unnamed account": unknown',
    ])

    // The permalink a person pasted keeps its channel id: it shows that the
    // searches below read the text the model gets.
    expect(text).toContain(PERMALINK)
    const rest = text.replaceAll(PERMALINK, '')
    for (const token of ['<@', '<#', '<!subteam']) expect(rest).not.toContain(token)
    const ids = [
      sender,
      SLACK_CONTEXT_CHANNEL,
      ...channelContext.messages.map(message => message.authorId),
      ...[...content.matchAll(/<[@#]([A-Z0-9]+)/g)].map(match => match[1]!),
    ]
    expect(new Set(ids).size).toBeGreaterThanOrEqual(6)
    for (const id of ids) expect(rest, id).not.toContain(id)
  })

  it('without the names the same search finds the ids', async () => {
    const body = namedSlackMessageBody({ senderName: undefined, readableContent: undefined })
    const run = await runTurn(channelTask(await admitted(body)))
    const text = requestText(run.requests[0]!)
    expect(text).toContain(content)
    expect(text).toContain(`sender: ${sender}`)
  })
})

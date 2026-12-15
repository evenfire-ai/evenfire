/**
 * A client-supplied top-level `providerTarget` never reaches a turn. The field is
 * server-owned: only `MessageQueue.createTaskFromCron` sets it, on a cron turn.
 * `cron_manage` create stores it in the new job's origin when the turn has no
 * `providerIdentity`, so a forged value would choose the job's session and its
 * delivery channel. The admitted `providerIdentity.providerTarget` is kept.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import { CronScheduler } from '../../agent/cronScheduler'
import { CronManageTool } from '../../core/tools/cronManage'
import { MessageQueue } from '../../queue/messageQueue'
import { handleMessageRoute } from '../routes'
import type { IncomingMessage, MessageResponse, ProviderIdentity } from '../types'
import { makeHandlers } from './testHelpers'

const HOST_REF = 'ns/host-a'
const SENDER = 'tg-sender'
const CHAT = 'chat-1'
const EDGE_USER = 'edge-user'

type ProviderTarget = NonNullable<ProviderIdentity['providerTarget']>

const FORGED_TARGET: ProviderTarget = {
  hostRef: HOST_REF,
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'forged',
}

const IDENTITY_TARGET: ProviderTarget = {
  hostRef: HOST_REF,
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'telegram-bot',
}

/** A channel-reader Telegram body with an identity, plus the forged field. */
function telegramRequest(): Request {
  return {
    body: {
      content: 'hello',
      channelType: 'telegram',
      channelId: CHAT,
      sender: SENDER,
      timestamp: new Date().toISOString(),
      messageId: 'tg-1',
      hostRef: HOST_REF,
      providerIdentity: {
        medium: 'telegram',
        providerUserId: SENDER,
        providerChannelId: CHAT,
        providerTarget: { ...IDENTITY_TARGET },
      },
      providerTarget: { ...FORGED_TARGET },
    },
    query: {},
    runtimeCaller: {
      caller: 'channel-reader',
      hostRef: HOST_REF,
      channelType: 'telegram',
      channelId: CHAT,
      sender: SENDER,
    },
  } as unknown as Request
}

/** A Desktop body forwarded by rpc-proxy, without an identity, plus the forged field. */
function rpcRequest(): Request {
  return {
    body: {
      content: 'hello',
      channelType: 'rpc',
      channelId: 'desktop-chat',
      sender: 'body-sender',
      timestamp: new Date().toISOString(),
      messageId: 'rpc-1',
      hostRef: HOST_REF,
      providerTarget: { ...FORGED_TARGET },
    },
    query: {},
    runtimeCaller: { caller: 'rpc-proxy', hostRef: HOST_REF, userId: EDGE_USER },
  } as unknown as Request
}

/** Sends the request through the route and returns the message the handler received. */
async function forward(req: Request): Promise<IncomingMessage> {
  const messageHandler = vi.fn(
    async (_message: IncomingMessage): Promise<MessageResponse> => ({
      success: true,
      status: 'completed',
    })
  )
  const res = {
    writeHead: vi.fn().mockReturnThis(),
    end: vi.fn().mockReturnThis(),
  } as unknown as Response
  await handleMessageRoute(req, res, makeHandlers({ messageHandler }))
  expect(messageHandler).toHaveBeenCalledTimes(1)
  return messageHandler.mock.calls[0][0]
}

describe('handleMessageRoute: a client-sent top-level providerTarget', () => {
  const schedulers: CronScheduler[] = []

  afterEach(() => {
    for (const scheduler of schedulers.splice(0)) scheduler.stop()
  })

  function createScheduler(): CronScheduler {
    const queue = new MessageQueue()
    vi.spyOn(queue, 'enqueue').mockImplementation(() => true)
    const scheduler = new CronScheduler(queue)
    schedulers.push(scheduler)
    return scheduler
  }

  async function createCronJob(message: IncomingMessage) {
    const result = await new CronManageTool(createScheduler(), message).execute({
      action: 'create',
      name: 't',
      schedule: '*/5 * * * *',
      task: 'x',
    })
    expect(result.is_error).toBe(false)
    const job = JSON.parse(result.content) as {
      id: string
      origin: { sender: string; providerTarget?: ProviderTarget }
    }
    expect(job.id).toEqual(expect.any(String))
    expect(job.id).not.toBe('')
    return job
  }

  it('is deleted from a channel-reader body, and the identity target is kept', async () => {
    const message = await forward(telegramRequest())

    expect(message.providerIdentity?.providerTarget?.communicationChannelName).toBe('telegram-bot')
    expect(Object.hasOwn(message, 'providerTarget')).toBe(false)
  })

  it('is deleted from an rpc-proxy body', async () => {
    const message = await forward(rpcRequest())

    // The rpc branch ran: the sender is the edge user, not the body's.
    expect(message.sender).toBe(EDGE_USER)
    expect(Object.hasOwn(message, 'providerTarget')).toBe(false)
  })

  it('never reaches the origin of a cron job created from an rpc turn', async () => {
    const job = await createCronJob(await forward(rpcRequest()))

    expect(job.origin.sender).toBe(EDGE_USER)
    expect(job.origin.providerTarget).toBeUndefined()
  })

  it('leaves the identity target as the origin of a cron job created from a channel turn', async () => {
    const job = await createCronJob(await forward(telegramRequest()))

    expect(job.origin.providerTarget).toEqual(IDENTITY_TARGET)
  })
})

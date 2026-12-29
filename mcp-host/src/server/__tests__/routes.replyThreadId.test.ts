/**
 * Issue #1640 R1-M3, X110 (S117; C3 row R138): the message route accepts
 * `replyThreadId` only as a string or `null`. Any other type is a 400 and the
 * message never reaches the handler.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import { handleMessageRoute } from '../routes'
import type { IncomingMessage, MessageResponse } from '../types'
import { makeHandlers } from './testHelpers'

function body(replyThreadId: unknown): Record<string, unknown> {
  return {
    content: 'run the report',
    channelType: 'slack',
    channelId: 'C123',
    sender: 'U123',
    timestamp: '2026-11-30T10:00:00.000Z',
    messageId: '1700000000.000200',
    hostRef: 'test-host',
    threadId: '1700000000.000100',
    replyThreadId,
  }
}

function routeRequest(payload: Record<string, unknown>): Request {
  return {
    body: payload,
    query: {},
    runtimeCaller: {
      caller: 'channel-reader',
      hostRef: 'test-host',
      channelType: 'slack',
      channelId: 'C123',
      sender: 'U123',
    },
  } as unknown as Request
}

function makeRes(): { res: Response; status: () => number | undefined; body: () => unknown } {
  let statusCode: number | undefined
  let written: unknown
  const res = {
    writeHead: vi.fn().mockImplementation((status: number) => {
      statusCode = status
      return res
    }),
    end: vi.fn().mockImplementation((chunk?: string) => {
      written = chunk === undefined ? undefined : JSON.parse(chunk)
      return res
    }),
  } as unknown as Response
  return { res, status: () => statusCode, body: () => written }
}

async function send(replyThreadId: unknown) {
  const handed: IncomingMessage[] = []
  const handlers = makeHandlers({
    messageHandler: async (msg: IncomingMessage): Promise<MessageResponse> => {
      handed.push({ ...msg })
      return { success: true, status: 'completed', response: 'ok' }
    },
  })
  const captured = makeRes()
  await handleMessageRoute(routeRequest(body(replyThreadId)), captured.res, handlers)
  return { handed, status: captured.status(), response: captured.body() }
}

describe('message route replyThreadId validation (S117)', () => {
  it.each([
    ['a number', 42],
    ['an object', { ts: '1700000000.000100' }],
    ['an array', ['1700000000.000100']],
    ['a boolean', true],
  ])('rejects %s with 400 before the handler', async (_label, value) => {
    const result = await send(value)

    expect(result.status).toBe(400)
    expect(result.response).toEqual({ error: 'replyThreadId must be a string or null' })
    expect(result.handed).toHaveLength(0)
  })

  it('admits the same body with a string reply thread (witness)', async () => {
    const result = await send('1700000000.000100')

    expect(result.status).toBe(200)
    expect(result.handed).toHaveLength(1)
    expect(result.handed[0].replyThreadId).toBe('1700000000.000100')
  })

  it('admits the same body with a null reply thread (top-level reply)', async () => {
    const result = await send(null)

    expect(result.status).toBe(200)
    expect(result.handed).toHaveLength(1)
    expect(result.handed[0].replyThreadId).toBeNull()
  })
})

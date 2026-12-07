/**
 * The session grouping of serializeSessionKey against the pairs in
 * tests/contracts/mcp-host-session-key-vectors.json. channel-reader groups the
 * same pairs with mcpHostSessionOf (channel-reader/src/main.ts) to retire the
 * pending approvals of a session, and its test reads the same file.
 *
 * Each vector gives the four Message fields channel-reader sends. This test
 * mirrors MessageHandler's message-to-key mapping instead of driving
 * MessageHandler: the serializeSessionKey calls in mcp-host/src/messageHandler.ts
 * pass the sender as userId and the channel type, channel id and thread id of
 * the message (one of them writes 'default' for an empty channel id, which
 * serializeSessionKey does anyway). Only the grouping is compared, never the
 * key strings.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { serializeSessionKey } from '../types'

type SessionFields = {
  sender: string
  channelType: string
  channelId: string
  threadId?: string
}

type SessionKeyVectors = {
  pairs: Array<{
    label: string
    a: SessionFields
    b: SessionFields
    sameSession: boolean
    contractOnly?: string
  }>
}

const SESSION_KEY_VECTORS = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../../tests/contracts/mcp-host-session-key-vectors.json'),
    'utf8'
  )
) as SessionKeyVectors

/** The session key MessageHandler builds for a message with these fields. */
function sessionKeyOf(msg: SessionFields): string {
  return serializeSessionKey({
    userId: msg.sender,
    channelType: msg.channelType,
    channelId: msg.channelId,
    threadId: msg.threadId,
  })
}

describe('serializeSessionKey groups the shared vectors as they say', () => {
  it('has the pairs to check', () => {
    expect(SESSION_KEY_VECTORS.pairs.length).toBeGreaterThanOrEqual(6)
    expect(SESSION_KEY_VECTORS.pairs.some(pair => pair.sameSession)).toBe(true)
    expect(SESSION_KEY_VECTORS.pairs.some(pair => !pair.sameSession)).toBe(true)
  })

  it.each(SESSION_KEY_VECTORS.pairs.map(pair => [pair.label, pair] as const))(
    '%s',
    (_label, pair) => {
      expect(sessionKeyOf(pair.a) === sessionKeyOf(pair.b)).toBe(pair.sameSession)
    }
  )
})

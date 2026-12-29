/**
 * channel-reader can run beside an mcp-host that does not know the names yet:
 * that Host accepts the new body, and what it reads of it is the old body.
 */
import { describe, expect, it } from 'vitest'
import { RECORDED_CHANNEL_CONTEXT, RECORDED_NAMED_DELIVERY } from './fixtures/channelContextBody'
import { validateChannelContext } from './fixtures/channelContextValidationWithoutNames'

describe.each([
  ['the recorded body', RECORDED_CHANNEL_CONTEXT],
  ['the recorded delivery with mentions', RECORDED_NAMED_DELIVERY.channelContext],
])('an mcp-host without names: %s', (_name, recorded) => {
  // As the Host receives it: parsed from the wire.
  const body = JSON.parse(JSON.stringify(recorded)) as {
    messages: Array<Record<string, unknown>>
  }

  it('accepts the body with a name on every message', () => {
    expect(body.messages.length).toBeGreaterThan(0)
    for (const message of body.messages) expect(message.authorName).toEqual(expect.any(String))
    expect(validateChannelContext(body)).toEqual({ ok: true, value: body })
  })

  it('still reads every field it knows', () => {
    for (const [field, wrong] of [
      ['authorId', 'not an id'],
      ['author', 'stranger'],
      ['ts', 'yesterday'],
      ['text', 7],
    ] as const) {
      const [first, ...rest] = body.messages
      expect(
        validateChannelContext({ ...body, messages: [{ ...first, [field]: wrong }, ...rest] }).ok,
        field
      ).toBe(false)
    }
  })
})

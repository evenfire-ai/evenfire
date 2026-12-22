import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { validateCommunicationChannelCredentials } from '../src/routes/admin/communicationChannelCredentials.js'
import { slackBotTokenHeaders } from '../src/services/slackAuthTest.js'

/**
 * A `slack-bot-token` that the credentials validator admits must also be
 * accepted by the header layer, so a stored token can always be sent to Slack.
 * The validator itself decides here which generated values are admitted.
 */

const charBetween = (min: number, max: number) =>
  fc.integer({ min, max }).map(code => String.fromCharCode(code))

const printableAsciiToken = fc.string({
  unit: charBetween(0x21, 0x7e),
  minLength: 1,
  maxLength: 200,
})

/** One character of any kind between two printable parts, so `trim` never removes it. */
const tokenWithAnyCharacter = fc
  .tuple(
    printableAsciiToken,
    fc.oneof(
      charBetween(0x21, 0x7e),
      charBetween(0x00, 0x20),
      charBetween(0x7f, 0xff),
      charBetween(0x100, 0xffff)
    ),
    printableAsciiToken
  )
  .map(parts => parts.join(''))

function expectHeadersCarry(token: string): void {
  const result = slackBotTokenHeaders(token)
  expect(result.ok).toBe(true)
  if (result.ok) expect(result.headers.get('Authorization')).toBe(`Bearer ${token}`)
}

describe('slackBotTokenHeaders', () => {
  it('the validator admits every printable-ASCII token unchanged, and it builds headers', () => {
    let cases = 0
    fc.assert(
      fc.property(printableAsciiToken, value => {
        cases += 1
        expect(validateCommunicationChannelCredentials({ 'slack-bot-token': value })).toEqual({
          ok: true,
          values: { 'slack-bot-token': value },
        })
        expectHeadersCarry(value)
      }),
      { numRuns: 200 }
    )
    // Witness: the property ran over at least 100 generated tokens.
    expect(cases).toBeGreaterThanOrEqual(100)
  })

  it('every token the validator admits builds headers, whatever characters were sent', () => {
    let admitted = 0
    let refused = 0
    fc.assert(
      fc.property(tokenWithAnyCharacter, value => {
        const validation = validateCommunicationChannelCredentials({ 'slack-bot-token': value })
        if (!validation.ok) {
          refused += 1
          return
        }
        admitted += 1
        expectHeadersCarry(validation.values['slack-bot-token'])
      }),
      { numRuns: 400 }
    )
    // Witnesses: the validator both admitted and refused generated tokens.
    expect(admitted).toBeGreaterThan(0)
    expect(refused).toBeGreaterThan(0)

    // Counter-case: a value with a line break is refused by the header layer.
    const lineBreak = slackBotTokenHeaders(`${['xoxb', 'fixture', 'line-break'].join('-')}\nmore`)
    expect(lineBreak).toEqual({ ok: false, providerError: 'invalid_token_format' })
  })
})

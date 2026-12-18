import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { slackBotTokenHeaders } from '../src/services/slackAuthTest.js'

/**
 * The credentials validator admits a `slack-bot-token` made only of printable
 * ASCII characters other than space (0x21 to 0x7e). Every such value must also
 * be accepted by the header layer, so a token the validator stores can always
 * be sent to Slack.
 */

const printableAsciiToken = fc.string({
  unit: fc.integer({ min: 0x21, max: 0x7e }).map(code => String.fromCharCode(code)),
  minLength: 1,
  maxLength: 200,
})

describe('slackBotTokenHeaders', () => {
  it('every printable-ASCII token builds headers', () => {
    let cases = 0
    fc.assert(
      fc.property(printableAsciiToken, value => {
        cases += 1
        const result = slackBotTokenHeaders(value)
        expect(result.ok).toBe(true)
        if (result.ok) expect(result.headers.get('Authorization')).toBe(`Bearer ${value}`)
      }),
      { numRuns: 200 }
    )
    // Witness: the property ran over at least 100 generated tokens.
    expect(cases).toBeGreaterThanOrEqual(100)

    // Counter-case: a value with a line break is refused by the header layer.
    const refused = slackBotTokenHeaders(`${['xoxb', 'fixture', 'line-break'].join('-')}\nmore`)
    expect(refused).toEqual({ ok: false, providerError: 'invalid_token_format' })
  })
})

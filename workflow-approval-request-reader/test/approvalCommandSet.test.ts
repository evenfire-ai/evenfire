import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { slackEventIsInlineApprovalCommand } from '../src/server.js'

// The case list is channel-reader's own file, with the verdict its recogniser gives each
// text; the reader keeps no copy, so a command channel-reader adds is checked here too.
// Both recognisers must agree on every case.
const cases = JSON.parse(
  readFileSync(
    new URL(
      '../../channel-reader/src/__tests__/fixtures/approval-command-cases.json',
      import.meta.url
    ),
    'utf8'
  )
) as Array<{ text: string; isCommand: boolean }>

const BOT_USER_ID = 'UBOTA'

function slackMessage(text: string): Record<string, unknown> {
  return {
    type: 'event_callback',
    team_id: 'T123',
    event: { type: 'message', user: 'U123', channel: 'C123', text, ts: '1710000200.000001' },
  }
}

describe('the reader recognises the approval commands channel-reader acts on', () => {
  it('gives the shared case list the verdicts channel-reader gives', () => {
    let ran = 0
    for (const testCase of cases) {
      expect(
        slackEventIsInlineApprovalCommand(slackMessage(testCase.text), BOT_USER_ID),
        JSON.stringify(testCase.text)
      ).toBe(testCase.isCommand)
      ran += 1
    }
    expect(cases.length).toBeGreaterThan(0)
    expect(ran).toBe(cases.length)
  })

  it('gives the same verdict when the own mention leads the command, and none with another bot', () => {
    let ran = 0
    for (const testCase of cases) {
      expect(
        slackEventIsInlineApprovalCommand(
          slackMessage(`<@${BOT_USER_ID}> ${testCase.text}`),
          BOT_USER_ID
        ),
        JSON.stringify(testCase.text)
      ).toBe(testCase.isCommand)
      expect(
        slackEventIsInlineApprovalCommand(slackMessage(`<@UBOTB> ${testCase.text}`), BOT_USER_ID),
        JSON.stringify(testCase.text)
      ).toBe(false)
      ran += 1
    }
    expect(cases.length).toBeGreaterThan(0)
    expect(ran).toBe(cases.length)
  })
})

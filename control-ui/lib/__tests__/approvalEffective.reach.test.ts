import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  type ApprovalMode,
  type SessionChannelType,
  cardSettingDifferences,
  cardSettingsOf,
  reachableMode,
} from '../approvalEffective'

const REACH_FILE = resolve(
  __dirname,
  '../../../mcp-host/test/fixtures/wire/mcp-host-approval-reach.json'
)
type ReachRow = {
  ceiling: string
  channelSwitch: string
  policy: string
  enabled: string
  owner: 'listed' | 'not_listed'
  channelType: SessionChannelType
  block: Record<string, unknown>
  cap: ApprovalMode
  mode: ApprovalMode
}
const REACH = JSON.parse(readFileSync(REACH_FILE, 'utf8')) as {
  _source: { listedOwner: string }
  rows: ReachRow[]
}

describe('reachableMode', () => {
  it('outcome parity: reachableMode matches every row of mcp-host-approval-reach.json', () => {
    const { listedOwner } = REACH._source
    const mismatches: string[] = []
    for (const row of REACH.rows) {
      const owner = row.owner === 'listed' ? listedOwner : undefined
      const got = reachableMode(row.block, row.channelType, owner)
      if (got !== row.mode) {
        mismatches.push(`${JSON.stringify(row)} -> ${got}`)
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([])
    expect(mismatches).toHaveLength(0)
  })

  it('an empty owner is never listed: Manual, while a real listed owner reaches Allow all', () => {
    const block = (approvers: string[]) => ({
      modeCeiling: 'allow_all',
      defaultPolicy: 'designated_approvers',
      channels: { slack: { enabled: true, approvers } },
    })
    expect(reachableMode(block(['']), 'slack', '')).toBe('manual')
    expect(reachableMode(block(['person-a@example.test']), 'slack', 'person-a@example.test')).toBe(
      'allow_all'
    )
  })

  it('the fixture has 1800 rows and at least one row of each mode', () => {
    expect(REACH.rows).toHaveLength(1800)
    for (const mode of ['manual', 'auto', 'allow_all']) {
      expect(REACH.rows.some(row => row.mode === mode)).toBe(true)
    }
  })
})

describe('cardSettingsOf', () => {
  it("reads an absent ceiling as fixed_channels_only and 'bogus' as manual", () => {
    expect(cardSettingsOf(undefined).highestMode).toBe('fixed_channels_only')
    expect(cardSettingsOf({}).highestMode).toBe('fixed_channels_only')
    expect(cardSettingsOf({ modeCeiling: 'bogus' }).highestMode).toBe('manual')
    expect(cardSettingsOf({ modeCeiling: 'auto' }).highestMode).toBe('auto')
  })
})

describe('cardSettingDifferences', () => {
  it('treats A→B→A, approver order and duplicates as unchanged', () => {
    const a = cardSettingsOf({
      modeCeiling: 'auto',
      channels: { slack: { approvers: ['b@example.test', 'a@example.test'] } },
    })
    const reordered = cardSettingsOf({
      modeCeiling: 'auto',
      channels: { slack: { approvers: ['a@example.test', 'b@example.test', 'a@example.test'] } },
    })
    const other = cardSettingsOf({ modeCeiling: 'manual', defaultPolicy: 'cli_only' })
    expect(cardSettingDifferences(a, other).length).toBeGreaterThan(0)
    expect(cardSettingDifferences(other, a)).toEqual(cardSettingDifferences(a, other))
    expect(cardSettingDifferences(a, reordered)).toEqual([])
    expect(cardSettingDifferences(a, a)).toEqual([])
  })

  it('names channels.slack.allowModeChange when only that changed', () => {
    const base = cardSettingsOf({ modeCeiling: 'auto' })
    const changed = cardSettingsOf({
      modeCeiling: 'auto',
      channels: { slack: { allowModeChange: false } },
    })
    expect(cardSettingDifferences(base, changed)).toEqual(['channels.slack.allowModeChange'])
  })

  it('names modeCeiling and defaultPolicy when they change', () => {
    const base = cardSettingsOf({})
    const changed = cardSettingsOf({ modeCeiling: 'manual', defaultPolicy: 'cli_only' })
    expect(cardSettingDifferences(base, changed)).toEqual(['modeCeiling', 'defaultPolicy'])
  })
})

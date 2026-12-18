import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ApprovalMode, SessionChannelType } from '@lib/approvalEffective'
import {
  RESULT_CEILING_MANUAL,
  RESULT_CEILING_MANUAL_FIXED_CHANNELS,
  RESULT_LISTED_BLOCKED,
  RESULT_NONE_LISTED,
  RESULT_POLICY_NOBODY,
  RESULT_POLICY_UNKNOWN,
  RESULT_SWITCH_OFF,
} from '../HostApprovalsTab/constants'
import { RESULT_CHANNELS, type ResultReason, resultLineOf } from '../HostApprovalsTab/resultLines'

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
  mode: ApprovalMode
}
const REACH = JSON.parse(readFileSync(REACH_FILE, 'utf8')) as {
  rows: ReachRow[]
}

/**
 * The test's own reader of section 6.2's reason order, from the fixture's
 * input labels (not from the block): it shares no code with `resultLineOf`.
 */
function expectedReason(row: ReachRow): ResultReason | null {
  const messaging = row.channelType !== 'rpc'
  const ceilingManual =
    row.ceiling === 'manual' ||
    (row.ceiling === 'absent' && (row.channelType === 'rpc' || row.channelType === 'email'))
  if (ceilingManual) return 'ceiling_manual'
  if (!messaging) return null
  const switchOn =
    row.channelSwitch === 'on' || (row.channelSwitch === 'absent' && row.channelType !== 'email')
  if (!switchOn) return 'switch_off'
  if (row.policy === 'cli_only') return 'policy_nobody'
  if (row.policy === 'unknown') return 'policy_unknown'
  if (row.policy === 'designated_approvers') {
    if (row.enabled === 'off') return 'listed_blocked'
    const listed = (row.block.channels as Record<string, { approvers?: string[] }> | undefined)?.[
      row.channelType
    ]?.approvers
    if (!listed || listed.length === 0) return 'none_listed'
  }
  return null
}

describe('resultLineOf', () => {
  it('U35: every row of the reach fixture gives its mode and the first reason that applies', () => {
    const mismatches: string[] = []
    let rows = 0
    let reasoned = 0
    for (const row of REACH.rows) {
      const line = resultLineOf(row.block, row.channelType)
      const got = line[row.owner === 'listed' ? 'listed' : 'anyone']
      const reason = expectedReason(row)
      rows += 1
      if (reason !== null) reasoned += 1
      if (got !== row.mode || line.reason !== reason) {
        mismatches.push(`${JSON.stringify(row)} -> ${got} / ${line.reason} (want ${reason})`)
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([])
    expect(rows).toBe(1800)
    expect(reasoned).toBeGreaterThan(0)
  })

  it('U35: the switch is checked before an empty list (switch off, no one listed)', () => {
    const block = {
      modeCeiling: 'auto',
      defaultPolicy: 'designated_approvers',
      channels: { slack: { allowModeChange: false, approvers: [] } },
    }
    const line = resultLineOf(block, 'slack')
    expect(line.reason).toBe('switch_off')
    expect(line.text).toBe(RESULT_SWITCH_OFF)
  })

  it('lists the five channels in the card order', () => {
    expect(RESULT_CHANNELS).toEqual(['rpc', 'telegram', 'slack', 'teams', 'email'])
  })

  describe('exact texts', () => {
    const listed = (ids: string[], ceiling = 'auto') => ({
      modeCeiling: ceiling,
      defaultPolicy: 'designated_approvers',
      channels: {
        telegram: { approvers: ids },
        email: { allowModeChange: true, approvers: ids },
      },
    })

    it('Telegram, Slack and Teams: everyone, and n listed people', () => {
      expect(resultLineOf({ modeCeiling: 'auto' }, 'telegram').text).toBe('Auto for everyone')
      expect(resultLineOf(listed(['1', '2']), 'telegram').text).toBe(
        'Auto for 2 listed people, Manual for everyone else'
      )
      expect(resultLineOf(listed(['1']), 'telegram').text).toBe(
        'Auto for 1 listed person, Manual for everyone else'
      )
    })

    it('counts distinct, non-empty entries', () => {
      const line = resultLineOf(listed(['U1', 'U1', '']), 'telegram')
      expect(line.text).toBe('Auto for 1 listed person, Manual for everyone else')
      expect(line.anyone).toBe('manual')
      expect(line.listed).toBe('auto')
    })

    it('only empty entries read as no one listed', () => {
      const line = resultLineOf(listed(['', '']), 'telegram')
      expect(line.reason).toBe('none_listed')
      expect(line.text).toBe(RESULT_NONE_LISTED)
      expect(RESULT_NONE_LISTED).toBe('Manual: no one is listed')
    })

    it('Desktop: up to the mode, and Manual in both forms', () => {
      expect(resultLineOf({ modeCeiling: 'allow_all' }, 'rpc').text).toBe(
        'Each chat runs at the mode its user chose, up to Allow all'
      )
      expect(resultLineOf({ modeCeiling: 'auto' }, 'rpc').text).toBe(
        'Each chat runs at the mode its user chose, up to Auto'
      )
      expect(resultLineOf({ modeCeiling: 'manual' }, 'rpc').text).toBe(
        'Manual: the highest mode is Manual'
      )
      expect(resultLineOf({ defaultPolicy: 'cli_only' }, 'rpc').text).toBe(
        'Manual: the highest mode keeps Desktop and email at Manual'
      )
      expect(RESULT_CEILING_MANUAL).toBe('Manual: the highest mode is Manual')
      expect(RESULT_CEILING_MANUAL_FIXED_CHANNELS).toBe(
        'Manual: the highest mode keeps Desktop and email at Manual'
      )
    })

    it('email: reason 1 under both choices, and the raise-by-command forms', () => {
      expect(resultLineOf({ modeCeiling: 'manual' }, 'email').text).toBe(
        'Manual: the highest mode is Manual'
      )
      expect(resultLineOf({ defaultPolicy: 'channel_users' }, 'email').text).toBe(
        'Manual: the highest mode keeps Desktop and email at Manual'
      )
      const open = { modeCeiling: 'allow_all', channels: { email: { allowModeChange: true } } }
      expect(resultLineOf(open, 'email').text).toBe(
        'Manual, until a sender raises their own chat by command (up to Allow all). Earlier raises apply again.'
      )
      expect(resultLineOf(listed(['1', '2']), 'email').text).toBe(
        'Manual, until one of 2 listed people raises their own chat by command (up to Auto). Earlier raises apply again.'
      )
      expect(resultLineOf(listed(['1']), 'email').text).toBe(
        'Manual, until one of 1 listed person raises their own chat by command (up to Auto). Earlier raises apply again.'
      )
    })

    it('the other reasons', () => {
      const base = { modeCeiling: 'auto' }
      expect(
        resultLineOf({ ...base, channels: { teams: { allowModeChange: false } } }, 'teams').text
      ).toBe('Manual: "May run above Manual" is off')
      expect(resultLineOf({ ...base, defaultPolicy: 'cli_only' }, 'slack').text).toBe(
        RESULT_POLICY_NOBODY
      )
      expect(RESULT_POLICY_NOBODY).toBe('Manual: the policy is Nobody (Desktop only)')
      expect(resultLineOf({ ...base, defaultPolicy: 'mystery' }, 'slack').text).toBe(
        RESULT_POLICY_UNKNOWN
      )
      expect(RESULT_POLICY_UNKNOWN).toBe('Manual: the stored policy is unknown')
      const blocked = {
        ...base,
        defaultPolicy: 'designated_approvers',
        channels: { slack: { enabled: false, approvers: ['U1'] } },
      }
      expect(resultLineOf(blocked, 'slack').text).toBe(RESULT_LISTED_BLOCKED)
      expect(RESULT_LISTED_BLOCKED).toBe('Manual: listed people are blocked')
    })

    it('cluster default forms: reasons 1 and 2 first, then anyone the cluster default allows', () => {
      const opts = { policyFromClusterDefault: true }
      const auto = { modeCeiling: 'auto' }
      expect(resultLineOf(auto, 'telegram', opts).text).toBe(
        'Auto for anyone the cluster default allows (not shown here)'
      )
      const line = resultLineOf(auto, 'telegram', opts)
      expect(line.anyone).toBeNull()
      expect(line.listed).toBeNull()
      expect(
        resultLineOf({ ...auto, channels: { email: { allowModeChange: true } } }, 'email', opts)
          .text
      ).toBe(
        'Manual, until a sender the cluster default allows raises their own chat by command (up to Auto). Earlier raises apply again.'
      )
      expect(resultLineOf({}, 'email', opts).text).toBe(
        'Manual: the highest mode keeps Desktop and email at Manual'
      )
      expect(
        resultLineOf({ ...auto, channels: { slack: { allowModeChange: false } } }, 'slack', opts)
          .text
      ).toBe(RESULT_SWITCH_OFF)
      expect(resultLineOf(auto, 'rpc', opts).text).toBe(
        'Each chat runs at the mode its user chose, up to Auto'
      )
    })
  })
})

/**
 * T53 (X26, R146): the CommunicationChannel term of
 * `matchesChannelReconcileTarget`. A 403 `communication_channel_access_denied`
 * filter names the denied CC and ends only its records; a filter without a CC
 * (404 `medium_account_not_found`, a resolved relink) keeps matching every CC.
 */
import { describe, expect, it } from 'vitest'
import type { ProviderIdentity } from '../../server/types'
import {
  type ChannelIdentityScopedRecord,
  type ChannelReconcileFilter,
  communicationChannelRefForIdentity,
  matchesChannelReconcileTarget,
} from '../channelIdentity'

const BASE_RECORD = {
  medium: 'slack',
  workspaceOrTargetKey: 'W1',
  providerUserId: 'U1',
  providerChannelId: 'C1',
  linkedUserId: 'linked-a',
} as const

const RECORD_A: ChannelIdentityScopedRecord = {
  ...BASE_RECORD,
  communicationChannelRef: 'channels/cc-a',
}
const RECORD_B: ChannelIdentityScopedRecord = {
  ...BASE_RECORD,
  communicationChannelRef: 'channels/cc-b',
}
const RECORD_NO_CC: ChannelIdentityScopedRecord = {
  ...BASE_RECORD,
  communicationChannelRef: null,
}
const RECORDS = [RECORD_A, RECORD_B, RECORD_NO_CC]

function filter(overrides: Partial<ChannelReconcileFilter>): ChannelReconcileFilter {
  return {
    medium: 'slack',
    workspaceOrTargetKey: 'W1',
    providerUserId: 'U1',
    channelScope: 'C1',
    liveLinkedUserId: null,
    ...overrides,
  }
}

describe('T53: matchesChannelReconcileTarget and the CommunicationChannel ref', () => {
  it('a 403 filter for CC A matches A and the CC-less record, not B', () => {
    const matched = RECORDS.map(r =>
      matchesChannelReconcileTarget(r, filter({ communicationChannelRef: 'channels/cc-a' }))
    )
    expect(matched).toEqual([true, false, true])
    expect(matched.filter(Boolean)).toHaveLength(2)
  })

  it.each([
    ['account_unresolved (404): workspace-wide, revoked', filter({ channelScope: null })],
    [
      'relink: resolved to another live user',
      filter({ channelScope: null, liveLinkedUserId: 'linked-b' }),
    ],
    ['403 filter built without a CC ref', filter({ communicationChannelRef: null })],
  ])('a filter without a CC matches every CC: %s', (_label, f) => {
    const matched = RECORDS.map(r => matchesChannelReconcileTarget(r, f))
    expect(matched).toEqual([true, true, true])
  })

  it('the CC term leaves the other scope terms in force', () => {
    const f = filter({ communicationChannelRef: 'channels/cc-a' })
    // Witness: A matches this filter.
    expect(matchesChannelReconcileTarget(RECORD_A, f)).toBe(true)
    expect(matchesChannelReconcileTarget({ ...RECORD_A, providerChannelId: 'C2' }, f)).toBe(false)
    expect(matchesChannelReconcileTarget({ ...RECORD_A, providerUserId: 'U2' }, f)).toBe(false)
    expect(matchesChannelReconcileTarget({ ...RECORD_A, workspaceOrTargetKey: 'W2' }, f)).toBe(
      false
    )
  })

  it('communicationChannelRefForIdentity uses the session key completeness test', () => {
    const identity = (target: ProviderIdentity['providerTarget']): ProviderIdentity => ({
      medium: 'slack',
      providerUserId: 'U1',
      providerChannelId: 'C1',
      providerTarget: target,
    })
    expect(
      communicationChannelRefForIdentity(
        identity({
          hostRef: 'ns/host-a',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'cc-a',
        })
      )
    ).toBe('channels/cc-a')
    expect(
      communicationChannelRefForIdentity(
        identity({
          hostRef: '',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'cc-a',
        })
      )
    ).toBeNull()
    expect(communicationChannelRefForIdentity(identity(undefined))).toBeNull()
    expect(communicationChannelRefForIdentity(undefined)).toBeNull()
  })
})

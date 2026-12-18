/**
 * The CommunicationChannel and person terms of
 * `matchesChannelReconcileTarget`. A 403 `communication_channel_access_denied`
 * filter names the denied CC and ends only its records; a filter without a CC
 * (404 `medium_account_not_found`, a resolved relink) keeps matching every CC.
 * A Teams person is the tenant-wide directory id when both the filter and the
 * record carry it, else the provider user id.
 */
import { describe, expect, it } from 'vitest'
import type { ProviderIdentity } from '../../server/types'
import {
  type ChannelIdentityScopedRecord,
  type ChannelReconcileFilter,
  allowlistProviderIdentity,
  communicationChannelRefForIdentity,
  directoryUserKeyForIdentity,
  matchesChannelReconcileTarget,
  workspaceOrTargetKeyForIdentity,
} from '../channelIdentity'

const BASE_RECORD = {
  medium: 'slack',
  workspaceOrTargetKey: 'W1',
  providerUserId: 'U1',
  providerDirectoryUserId: null,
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
    providerDirectoryUserId: null,
    channelScope: 'C1',
    liveLinkedUserId: null,
    ...overrides,
  }
}

describe('matchesChannelReconcileTarget and the CommunicationChannel ref', () => {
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

describe('matchesChannelReconcileTarget and the Teams directory id', () => {
  // Shaped like the identity channel-reader emits for a Teams message
  // (channel-reader/src/main.ts providerIdentity). D is the default `aadObjectId`
  // of workflow-approval-request-reader/test/fixtures/teamsActivity.ts.
  const TENANT = 'teams-tenant-fixture-1'
  const D = 'A1B2C3D4-e5f6-4a7b-8C9D-0e1f2a3b4c5d'
  const E = '00000000-0000-4000-8000-0000000000e1'

  function teamsIdentity(params: {
    bot: 'a' | 'b'
    user: string
    directory: string | null
    conversation?: string
    tenant?: string
  }): ProviderIdentity {
    return {
      medium: 'teams',
      providerUserId: params.user,
      providerWorkspaceId: params.tenant ?? TENANT,
      ...(params.directory === null ? {} : { providerDirectoryUserId: params.directory }),
      providerChannelId: params.conversation ?? `a:conversation-${params.bot}`,
      providerChannelType: 'personal',
      providerEventId: `event-${params.bot}`,
      providerTarget: {
        hostRef: 'agents/teams-host',
        communicationChannelNamespace: 'channels',
        communicationChannelName: `teams-${params.bot}`,
      },
    }
  }

  /** A record built the way the state machine builds one from a stored identity. */
  function recordFrom(
    raw: ProviderIdentity,
    linkedUserId = 'linked-a'
  ): ChannelIdentityScopedRecord {
    const identity = allowlistProviderIdentity(raw)
    return {
      medium: identity?.medium ?? null,
      workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity) ?? null,
      providerUserId: identity?.providerUserId ?? null,
      providerDirectoryUserId: directoryUserKeyForIdentity(identity),
      providerChannelId: identity?.providerChannelId ?? null,
      communicationChannelRef: communicationChannelRefForIdentity(identity),
      linkedUserId,
    }
  }

  /** A filter built the way main.ts builds one from the live identity. */
  function filterFrom(
    identity: ProviderIdentity,
    overrides: Partial<ChannelReconcileFilter> = {}
  ): ChannelReconcileFilter {
    return {
      medium: identity.medium,
      workspaceOrTargetKey: workspaceOrTargetKeyForIdentity(identity),
      providerUserId: identity.providerUserId,
      providerDirectoryUserId: directoryUserKeyForIdentity(identity),
      channelScope: null,
      liveLinkedUserId: null,
      ...overrides,
    }
  }

  const botBIdentity = teamsIdentity({ bot: 'b', user: '29:bot-b-user', directory: D })
  const A = recordFrom(teamsIdentity({ bot: 'a', user: '29:bot-a-user', directory: D }))
  const B = recordFrom(botBIdentity)
  const X = recordFrom(teamsIdentity({ bot: 'a', user: '29:other', directory: E }))
  const L = recordFrom(teamsIdentity({ bot: 'a', user: '29:bot-a-user', directory: null }))
  const LB = recordFrom(teamsIdentity({ bot: 'b', user: '29:bot-b-user', directory: null }))

  it('a tenant-wide revoke from bot B matches the same person on bot A', () => {
    const filter = filterFrom(botBIdentity)
    expect([A, B, X, L, LB].map(r => matchesChannelReconcileTarget(r, filter))).toEqual([
      true,
      true,
      false,
      false,
      true,
    ])
  })

  it('a directory id in upper case is the same person', () => {
    const filter = filterFrom(
      teamsIdentity({ bot: 'b', user: '29:bot-b-user', directory: D.toUpperCase() })
    )
    expect(filter.providerDirectoryUserId).toBe(D.toLowerCase())
    expect(matchesChannelReconcileTarget(A, filter)).toBe(true)
  })

  it('a filter without a directory id keeps the bot-scoped match', () => {
    const filter = filterFrom(teamsIdentity({ bot: 'b', user: '29:bot-b-user', directory: null }))
    expect(filter.providerDirectoryUserId).toBeNull()
    expect([A, B, LB].map(r => matchesChannelReconcileTarget(r, filter))).toEqual([
      false,
      true,
      true,
    ])
  })

  it("a relink from bot B ends the same person's bot A record admitted for another user", () => {
    const filter = filterFrom(botBIdentity, { liveLinkedUserId: 'linked-b' })
    const botAIdentity = teamsIdentity({ bot: 'a', user: '29:bot-a-user', directory: D })
    expect(matchesChannelReconcileTarget(recordFrom(botAIdentity, 'linked-a'), filter)).toBe(true)
    expect(matchesChannelReconcileTarget(recordFrom(botAIdentity, 'linked-b'), filter)).toBe(false)
  })

  it("a 403 from bot B in a conversation both bots share leaves bot A's record", () => {
    const shared = 'a:conversation-shared'
    const sharedA = recordFrom(
      teamsIdentity({ bot: 'a', user: '29:bot-a-user', directory: D, conversation: shared })
    )
    const sharedBIdentity = teamsIdentity({
      bot: 'b',
      user: '29:bot-b-user',
      directory: D,
      conversation: shared,
    })
    const sharedB = recordFrom(sharedBIdentity)
    expect(sharedA.communicationChannelRef).toBe('channels/teams-a')
    expect(sharedB.communicationChannelRef).toBe('channels/teams-b')
    const filter = filterFrom(sharedBIdentity, {
      channelScope: shared,
      communicationChannelRef: communicationChannelRefForIdentity(sharedBIdentity),
    })
    expect(filter.communicationChannelRef).toBe('channels/teams-b')
    expect(matchesChannelReconcileTarget(sharedA, filter)).toBe(false)
    expect(matchesChannelReconcileTarget(sharedB, filter)).toBe(true)
  })

  it('the directory id does not cross tenants or a 403 channel scope', () => {
    const otherTenantA = recordFrom(
      teamsIdentity({
        bot: 'a',
        user: '29:bot-a-user',
        directory: D,
        tenant: 'teams-tenant-fixture-2',
      })
    )
    const tenantWide = filterFrom(botBIdentity)
    expect(matchesChannelReconcileTarget(otherTenantA, tenantWide)).toBe(false)
    expect(matchesChannelReconcileTarget(A, tenantWide)).toBe(true)

    const channelScoped = filterFrom(botBIdentity, {
      channelScope: botBIdentity.providerChannelId,
    })
    expect(matchesChannelReconcileTarget(A, channelScoped)).toBe(false)
    expect(matchesChannelReconcileTarget(B, channelScoped)).toBe(true)
  })

  it('Slack matching ignores a directory id', () => {
    const slackIdentity = (directory: string): ProviderIdentity => ({
      medium: 'slack',
      providerUserId: 'U1',
      providerWorkspaceId: 'W1',
      providerDirectoryUserId: directory,
      providerChannelId: 'C1',
      providerChannelType: 'channel',
    })
    expect(directoryUserKeyForIdentity(slackIdentity(D))).toBeNull()
    const record = recordFrom(slackIdentity(D))
    const filter = filterFrom(slackIdentity(E))
    expect(record.providerDirectoryUserId).toBeNull()
    expect(filter.providerDirectoryUserId).toBeNull()
    expect(matchesChannelReconcileTarget(record, filter)).toBe(true)
  })
})

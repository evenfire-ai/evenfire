import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type ExternalChannelIdentityKey,
  type ExternalChannelLookupContext,
  externalChannelMediumAdapterFor,
  slackChannelMediumAdapter,
  teamsChannelMediumAdapter,
} from '../src/services/externalChannelMediumAdapters.js'

const lookupSlackSenderEmail = vi.hoisted(() => vi.fn())
const userCanAccessSlackCommunicationChannel = vi.hoisted(() => vi.fn())
const removeSlackAssociations = vi.hoisted(() => vi.fn())
const lookupTeamsMemberEmail = vi.hoisted(() => vi.fn())
const userCanAccessTeamsCommunicationChannel = vi.hoisted(() => vi.fn())
const removeTeamsAssociations = vi.hoisted(() => vi.fn())

vi.mock('../src/services/externalChannelIdentityService.js', () => ({
  lookupSlackSenderEmail,
}))

vi.mock('../src/services/workflowApprovalMediumSlackVerificationService.js', () => ({
  removeSlackAssociations,
  userCanAccessSlackCommunicationChannel,
}))

vi.mock('../src/services/teamsMemberLookup.js', () => ({
  lookupTeamsMemberEmail,
}))

vi.mock('../src/services/workflowApprovalMediumTeamsVerificationService.js', () => ({
  removeTeamsAssociations,
  userCanAccessTeamsCommunicationChannel,
}))

function lookupContext(
  overrides: Partial<ExternalChannelLookupContext> = {}
): ExternalChannelLookupContext {
  return {
    gateway: {} as never,
    channelNamespace: 'channels',
    channelName: 'slack-fixture',
    communicationChannelRef: 'channels/slack-fixture',
    hostRef: 'agent-fixture',
    providerWorkspaceId: 'T0FIXTURE1',
    providerUserId: 'U0SENDER1',
    providerDirectoryUserId: null,
    providerChannelId: 'D0CONV1',
    serviceUrl: null,
    ...overrides,
  }
}

describe('externalChannelMediumAdapterFor', () => {
  it('returns the Slack and Teams adapters for their normalized medium and null for every other value', () => {
    expect(externalChannelMediumAdapterFor('slack')).toBe(slackChannelMediumAdapter)
    expect(externalChannelMediumAdapterFor('teams')).toBe(teamsChannelMediumAdapter)
    for (const medium of [
      'telegram',
      'discord',
      'email',
      'SLACK',
      'Teams',
      'unknown',
      '',
      null,
      undefined,
    ]) {
      expect(externalChannelMediumAdapterFor(medium)).toBeNull()
    }
  })
})

describe('ExternalChannelMediumAdapter members', () => {
  it('each adapter has the eight members', () => {
    const members = [
      'accountRowKey',
      'canAccessChannel',
      'claimsReflessBindingsByRow',
      'directRefDecisionByRow',
      'identityKey',
      'lookupSenderEmail',
      'medium',
      'removeChannelAssociations',
    ]
    expect(Object.keys(slackChannelMediumAdapter).sort()).toEqual(members)
    expect(Object.keys(teamsChannelMediumAdapter).sort()).toEqual(members)
    expect(slackChannelMediumAdapter.medium).toBe('slack')
    expect(teamsChannelMediumAdapter.medium).toBe('teams')
    expect(slackChannelMediumAdapter.claimsReflessBindingsByRow).toBe(true)
    expect(teamsChannelMediumAdapter.claimsReflessBindingsByRow).toBe(false)
    expect(slackChannelMediumAdapter.directRefDecisionByRow).toBe(true)
    expect(teamsChannelMediumAdapter.directRefDecisionByRow).toBe(false)
  })
})

describe('Slack adapter identityKey and accountRowKey', () => {
  it('builds the workspace and sender id key and returns null when the workspace is empty', () => {
    const key: ExternalChannelIdentityKey | null = slackChannelMediumAdapter.identityKey({
      providerWorkspaceId: ' T0FIXTURE1 ',
      providerUserId: 'U0SENDER1',
      providerDirectoryUserId: 'ignored-fixture-directory-id',
    })
    expect(key).toEqual({ providerScopeId: 'T0FIXTURE1', providerAccountId: 'U0SENDER1' })

    for (const providerWorkspaceId of [null, '', '   ']) {
      expect(
        slackChannelMediumAdapter.identityKey({
          providerWorkspaceId,
          providerUserId: 'U0SENDER1',
        })
      ).toBeNull()
    }
  })

  it('uses the provider_user_id column and the sender id as its value', () => {
    expect(slackChannelMediumAdapter.accountRowKey.column).toBe('provider_user_id')
    expect(
      slackChannelMediumAdapter.accountRowKey.value({
        providerWorkspaceId: 'T0FIXTURE1',
        providerUserId: 'U0SENDER1',
        providerDirectoryUserId: 'ignored-fixture-directory-id',
      })
    ).toBe('U0SENDER1')
  })
})

describe('Teams adapter identityKey and accountRowKey', () => {
  const OBJECT_ID_UPPER = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE'
  const OBJECT_ID_LOWER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

  it('lower-cases the object id in the identity key and returns null when the tenant or object id is empty', () => {
    expect(
      teamsChannelMediumAdapter.identityKey({
        providerWorkspaceId: 'tenant-fixture',
        providerUserId: 'sender-fixture',
        providerDirectoryUserId: OBJECT_ID_UPPER,
      })
    ).toEqual({
      providerScopeId: 'tenant-fixture',
      providerAccountId: OBJECT_ID_LOWER,
    })

    const nullInputs = [
      { providerWorkspaceId: null, providerDirectoryUserId: OBJECT_ID_UPPER },
      { providerWorkspaceId: '', providerDirectoryUserId: OBJECT_ID_UPPER },
      { providerWorkspaceId: '   ', providerDirectoryUserId: OBJECT_ID_UPPER },
      { providerWorkspaceId: 'tenant-fixture', providerDirectoryUserId: undefined },
      { providerWorkspaceId: 'tenant-fixture', providerDirectoryUserId: null },
      { providerWorkspaceId: 'tenant-fixture', providerDirectoryUserId: '' },
      { providerWorkspaceId: 'tenant-fixture', providerDirectoryUserId: '   ' },
    ]
    for (const { providerWorkspaceId, providerDirectoryUserId } of nullInputs) {
      expect(
        teamsChannelMediumAdapter.identityKey({
          providerWorkspaceId,
          providerUserId: 'sender-fixture',
          providerDirectoryUserId,
        })
      ).toBeNull()
    }
  })

  it('uses the provider_directory_user_id column and the lower-cased object id as its value', () => {
    expect(teamsChannelMediumAdapter.accountRowKey.column).toBe('provider_directory_user_id')
    expect(
      teamsChannelMediumAdapter.accountRowKey.value({
        providerWorkspaceId: 'tenant-fixture',
        providerUserId: 'sender-fixture',
        providerDirectoryUserId: OBJECT_ID_UPPER,
      })
    ).toBe(OBJECT_ID_LOWER)

    for (const providerDirectoryUserId of [undefined, null, '', '   ']) {
      expect(
        teamsChannelMediumAdapter.accountRowKey.value({
          providerWorkspaceId: 'tenant-fixture',
          providerUserId: 'sender-fixture',
          providerDirectoryUserId,
        })
      ).toBeNull()
    }
  })
})

describe('Slack adapter member 5 kind mapping', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    [
      { kind: 'failed', retryAfterSeconds: 30 },
      { kind: 'failed', retryAfterSeconds: 30 },
    ],
    [
      { kind: 'failed', retryAfterSeconds: null },
      { kind: 'failed', retryAfterSeconds: null },
    ],
    [{ kind: 'permission_missing' }, { kind: 'permission_missing' }],
    [{ kind: 'workspace_mismatch' }, { kind: 'refused_unremembered' }],
    [{ kind: 'sender_not_found' }, { kind: 'refused_remembered' }],
    [{ kind: 'external_team' }, { kind: 'refused_remembered' }],
    [{ kind: 'not_email_linkable' }, { kind: 'refused_remembered' }],
    [{ kind: 'no_email' }, { kind: 'refused_remembered' }],
    [
      { kind: 'email', email: 'sender@example.test' },
      { kind: 'email', email: 'sender@example.test' },
    ],
  ])('maps the Slack outcome %o to %o', async (slackOutcome, expected) => {
    lookupSlackSenderEmail.mockResolvedValueOnce(slackOutcome)
    const ctx = lookupContext()

    await expect(slackChannelMediumAdapter.lookupSenderEmail(ctx)).resolves.toEqual(expected)

    expect(lookupSlackSenderEmail).toHaveBeenCalledTimes(1)
    expect(lookupSlackSenderEmail).toHaveBeenCalledWith(
      ctx.gateway,
      {
        hostRef: 'agent-fixture',
        namespace: 'channels',
        name: 'slack-fixture',
        ref: 'channels/slack-fixture',
      },
      'U0SENDER1',
      'T0FIXTURE1',
      null
    )
  })

  it('passes the trimmed workspace and refuses a message without a workspace before any Slack call', async () => {
    lookupSlackSenderEmail.mockResolvedValueOnce({ kind: 'email', email: 'sender@example.test' })
    const withWorkspace = lookupContext({ providerWorkspaceId: ' T0FIXTURE1 ' })

    await expect(slackChannelMediumAdapter.lookupSenderEmail(withWorkspace)).resolves.toEqual({
      kind: 'email',
      email: 'sender@example.test',
    })
    expect(lookupSlackSenderEmail).toHaveBeenCalledTimes(1)
    expect(lookupSlackSenderEmail.mock.calls[0]?.[3]).toBe('T0FIXTURE1')

    for (const providerWorkspaceId of [null, '', '   ']) {
      await expect(
        slackChannelMediumAdapter.lookupSenderEmail(lookupContext({ providerWorkspaceId }))
      ).resolves.toEqual({ kind: 'refused_unremembered' })
    }
    expect(lookupSlackSenderEmail).toHaveBeenCalledTimes(1)
  })
})

describe('adapter members 4, 5 and 6 delegate to the provider functions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('Slack adapter delegates access, lookup and association removal', async () => {
    const gateway = {} as never
    const accessParams = {
      gateway,
      userId: 'user-fixture',
      hostRef: 'agent-fixture',
      channelName: 'slack-fixture',
      channelNamespace: 'channels',
    }
    userCanAccessSlackCommunicationChannel.mockResolvedValueOnce(true)
    await expect(slackChannelMediumAdapter.canAccessChannel(accessParams)).resolves.toBe(true)
    expect(userCanAccessSlackCommunicationChannel).toHaveBeenCalledWith(accessParams)

    const ctx = lookupContext()
    lookupSlackSenderEmail.mockResolvedValueOnce({ kind: 'no_email' })
    await expect(slackChannelMediumAdapter.lookupSenderEmail(ctx)).resolves.toEqual({
      kind: 'refused_remembered',
    })

    const removeParams = {
      gateway,
      userId: 'user-fixture',
      providerUserId: 'U0SENDER1',
      providerWorkspaceId: 'T0FIXTURE1',
      providerChannelId: 'D0CONV1',
    }
    removeSlackAssociations.mockResolvedValueOnce(undefined)
    await expect(
      slackChannelMediumAdapter.removeChannelAssociations(removeParams)
    ).resolves.toBeUndefined()
    expect(removeSlackAssociations).toHaveBeenCalledWith(removeParams)
  })

  it('Teams adapter delegates access, lookup and association removal', async () => {
    const gateway = {} as never
    const accessParams = {
      gateway,
      userId: 'user-fixture',
      hostRef: 'agent-fixture',
      channelName: 'teams-fixture',
      channelNamespace: 'channels',
    }
    userCanAccessTeamsCommunicationChannel.mockResolvedValueOnce(false)
    await expect(teamsChannelMediumAdapter.canAccessChannel(accessParams)).resolves.toBe(false)
    expect(userCanAccessTeamsCommunicationChannel).toHaveBeenCalledWith(accessParams)

    const ctx = lookupContext({
      channelName: 'teams-fixture',
      communicationChannelRef: 'channels/teams-fixture',
      providerDirectoryUserId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      providerChannelId: '19:conversation-fixture@thread.tacv2',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
    })
    lookupTeamsMemberEmail.mockResolvedValueOnce({ kind: 'refused_remembered' })
    await expect(teamsChannelMediumAdapter.lookupSenderEmail(ctx)).resolves.toEqual({
      kind: 'refused_remembered',
    })
    expect(lookupTeamsMemberEmail).toHaveBeenCalledWith(ctx)

    const removeParams = {
      gateway,
      userId: 'user-fixture',
      providerUserId: 'sender-fixture',
      providerWorkspaceId: 'tenant-fixture',
      providerChannelId: '19:conversation-fixture@thread.tacv2',
    }
    removeTeamsAssociations.mockResolvedValueOnce(undefined)
    await expect(
      teamsChannelMediumAdapter.removeChannelAssociations(removeParams)
    ).resolves.toBeUndefined()
    expect(removeTeamsAssociations).toHaveBeenCalledWith(removeParams)
  })
})

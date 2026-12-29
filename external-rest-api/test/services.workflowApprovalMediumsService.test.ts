import { beforeEach, describe, expect, it, vi } from 'vitest'
import { controlApiRequest, controlApiRequestWithStatus } from '../src/controlApiClient.js'
import {
  type ExternalChannelIdentityWithoutAccount,
  confirmWorkflowApprovalMediumChallenge,
  createWorkflowApprovalMediumChallenge,
  createWorkflowApprovalMediumLinkSession,
  disableWorkflowApprovalMedium,
  disableWorkflowApprovalMediumIdentity,
  listApprovalChannelTargets,
  listWorkflowApprovalMediums,
  preferWorkflowApprovalMedium,
  updateWorkflowApprovalMediumDisplayName,
} from '../src/services/workflowApprovalMediumsService.js'

vi.mock('../src/controlApiClient.js', () => ({
  controlApiRequest: vi.fn(),
  controlApiRequestWithStatus: vi.fn(),
}))

describe('workflowApprovalMediumsService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('creates non-Telegram medium verification challenges through the control-api external lane', async () => {
    vi.mocked(controlApiRequest).mockResolvedValueOnce({
      challengeId: 'challenge-1',
      expiresAt: '2026-05-03T12:00:00.000Z',
      delivery: { channel: 'first-party-email' },
    })

    await expect(
      createWorkflowApprovalMediumChallenge('session-token', {
        medium: 'slack',
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
      })
    ).resolves.toMatchObject({ challengeId: 'challenge-1' })

    expect(controlApiRequest).toHaveBeenCalledWith(
      'POST',
      '/external/workflow-approval-mediums/challenges',
      {
        userSessionToken: 'session-token',
        body: {
          medium: 'slack',
          providerUserId: 'U123',
          providerWorkspaceId: 'T123',
        },
      }
    )
  })

  it('creates target-scoped Telegram challenges without browser-supplied provider identity', async () => {
    vi.mocked(controlApiRequest).mockResolvedValueOnce({
      challengeId: 'challenge-1',
      expiresAt: '2026-06-02T12:00:00.000Z',
      code: '123456',
      delivery: { channel: 'telegram-provider-event' },
    })

    await expect(
      createWorkflowApprovalMediumChallenge('session-token', {
        medium: 'telegram',
        targetId: 'telegram:target',
      })
    ).resolves.toMatchObject({ challengeId: 'challenge-1', code: '123456' })

    expect(controlApiRequest).toHaveBeenCalledWith(
      'POST',
      '/external/workflow-approval-mediums/challenges',
      {
        userSessionToken: 'session-token',
        body: {
          medium: 'telegram',
          targetId: 'telegram:target',
        },
      }
    )
  })

  it('creates reader-driven link sessions through the control-api external lane', async () => {
    vi.mocked(controlApiRequest).mockResolvedValueOnce({
      linkSessionId: 'session-1',
      nonce: '123456',
      expiresAt: '2026-06-01T10:00:00.000Z',
      deepLinkUrl: null,
    })

    await expect(
      createWorkflowApprovalMediumLinkSession('session-token', {
        medium: 'slack',
        targetId: 'target-fixture-1',
      })
    ).resolves.toMatchObject({ linkSessionId: 'session-1' })

    expect(controlApiRequest).toHaveBeenCalledWith(
      'POST',
      '/external/workflow-approval-mediums/link-sessions',
      {
        userSessionToken: 'session-token',
        body: {
          medium: 'slack',
          targetId: 'target-fixture-1',
        },
      }
    )
  })

  it('lists approval channel targets through user session auth', async () => {
    vi.mocked(controlApiRequest).mockResolvedValueOnce({ items: [] })

    await expect(listApprovalChannelTargets('session-token')).resolves.toEqual({ items: [] })

    expect(controlApiRequest).toHaveBeenCalledWith(
      'GET',
      '/external/workflow-approval-mediums/targets',
      {
        userSessionToken: 'session-token',
      }
    )
  })

  it('confirms a six digit medium challenge', async () => {
    vi.mocked(controlApiRequest).mockResolvedValueOnce({ ok: true, accountId: 'account-1' })

    await expect(
      confirmWorkflowApprovalMediumChallenge('session-token', 'challenge/1', '123456')
    ).resolves.toEqual({ ok: true, accountId: 'account-1' })

    expect(controlApiRequest).toHaveBeenCalledWith(
      'POST',
      '/external/workflow-approval-mediums/challenges/challenge%2F1/confirm',
      {
        userSessionToken: 'session-token',
        body: { code: '123456' },
      }
    )
  })

  it('lists, prefers, renames, and disables verified mediums through user session auth', async () => {
    vi.mocked(controlApiRequest).mockResolvedValueOnce({ items: [] })
    vi.mocked(controlApiRequest).mockResolvedValueOnce({
      ok: true,
      account: { id: 'account/1', isPreferred: true },
    })
    vi.mocked(controlApiRequest).mockResolvedValueOnce({
      ok: true,
      account: { id: 'account/1', displayName: 'Leadership' },
    })
    vi.mocked(controlApiRequestWithStatus).mockResolvedValueOnce({ data: null, status: 204 })

    await expect(
      listWorkflowApprovalMediums('session-token', { includeDisabled: true })
    ).resolves.toEqual({ items: [] })
    await expect(preferWorkflowApprovalMedium('session-token', 'account/1')).resolves.toEqual({
      ok: true,
      account: { id: 'account/1', isPreferred: true },
    })
    await expect(
      updateWorkflowApprovalMediumDisplayName('session-token', 'account/1', 'Leadership')
    ).resolves.toEqual({
      ok: true,
      account: { id: 'account/1', displayName: 'Leadership' },
    })
    await expect(
      disableWorkflowApprovalMedium('session-token', 'account/1')
    ).resolves.toBeUndefined()

    expect(controlApiRequest).toHaveBeenCalledWith('GET', '/external/workflow-approval-mediums', {
      userSessionToken: 'session-token',
      query: { includeDisabled: 'true' },
    })
    expect(controlApiRequest).toHaveBeenCalledWith(
      'PUT',
      '/external/workflow-approval-mediums/account%2F1/preference',
      {
        userSessionToken: 'session-token',
      }
    )
    expect(controlApiRequest).toHaveBeenCalledWith(
      'PATCH',
      '/external/workflow-approval-mediums/account%2F1/display-name',
      {
        userSessionToken: 'session-token',
        body: { displayName: 'Leadership' },
      }
    )
    expect(controlApiRequestWithStatus).toHaveBeenCalledWith(
      'DELETE',
      '/external/workflow-approval-mediums/account%2F1',
      {
        userSessionToken: 'session-token',
      }
    )
  })

  it("returns the person's identities without an account row as control-api lists them", async () => {
    const listed = {
      items: [],
      identities: [
        {
          id: '11111111-2222-4333-8444-555555555555',
          medium: 'slack',
          providerWorkspaceId: 'T0FIXTURE1',
          createdAt: '2026-06-05T18:00:00.000Z',
        },
      ],
    }
    vi.mocked(controlApiRequest).mockResolvedValueOnce(listed)

    await expect(listWorkflowApprovalMediums('session-token')).resolves.toEqual(listed)
    expect(controlApiRequest).toHaveBeenCalledWith('GET', '/external/workflow-approval-mediums', {
      userSessionToken: 'session-token',
      query: { includeDisabled: undefined },
    })
  })

  it("returns the person's Teams identities without an account row as control-api lists them", async () => {
    // The field set of control-api's ExternalChannelIdentityWithoutAccount for a Teams identity:
    // providerWorkspaceId holds the Teams tenant id, createdAt is an ISO 8601 string.
    const teamsIdentity: ExternalChannelIdentityWithoutAccount = {
      id: '22222222-3333-4444-8555-666666666666',
      medium: 'teams',
      providerWorkspaceId: '3f2e1d0c-9b8a-4c7d-8e6f-5a4b3c2d1e0f',
      createdAt: '2026-06-06T18:00:00.000Z',
    }
    const listed = { items: [], identities: [teamsIdentity] }
    vi.mocked(controlApiRequest).mockResolvedValueOnce(listed)

    await expect(listWorkflowApprovalMediums('session-token')).resolves.toEqual(listed)
    expect(controlApiRequest).toHaveBeenCalledTimes(1)
    expect(controlApiRequest).toHaveBeenCalledWith('GET', '/external/workflow-approval-mediums', {
      userSessionToken: 'session-token',
      query: { includeDisabled: undefined },
    })
  })

  it("ends one of the person's identities through the control-api identity path", async () => {
    vi.mocked(controlApiRequestWithStatus).mockResolvedValueOnce({ data: null, status: 204 })

    await expect(
      disableWorkflowApprovalMediumIdentity('session-token', 'identity/1')
    ).resolves.toBeUndefined()

    expect(controlApiRequestWithStatus).toHaveBeenCalledTimes(1)
    expect(controlApiRequestWithStatus).toHaveBeenCalledWith(
      'DELETE',
      '/external/workflow-approval-mediums/identities/identity%2F1',
      {
        userSessionToken: 'session-token',
      }
    )
  })

  it("rejects with control-api's error when control-api refuses the identity delete", async () => {
    const refused = new Error('identity_not_found')
    vi.mocked(controlApiRequestWithStatus).mockRejectedValueOnce(refused)

    await expect(
      disableWorkflowApprovalMediumIdentity('session-token', '11111111-2222-4333-8444-555555555555')
    ).rejects.toBe(refused)
  })
})

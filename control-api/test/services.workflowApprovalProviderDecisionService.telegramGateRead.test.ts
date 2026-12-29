import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as db from '../src/db.js'
import * as userApprovalRequestService from '../src/services/userApprovalRequestService.js'
import * as mediumIdentityService from '../src/services/workflowApprovalMediumOperationalIdentityService.js'
import { recordProviderApprovalDecision } from '../src/services/workflowApprovalProviderDecisionService.js'
import type { McpHostControlClaims } from '../src/utils/auth/mcpHostJwtToken.js'
import { MockGateway } from './mockGateway.js'

// The Telegram channel gate is NOT mocked here: these cases run the real
// verifyTelegramOperationalChannelBinding against a MockGateway, so a failed
// CommunicationChannel read reaches the decision service the way it does in
// production. The DB layer is mocked as in the main service test.
const dbMock = vi.hoisted(() => ({
  query: vi.fn(),
}))

vi.mock('../src/db.js', () => ({
  pool: {
    query: dbMock.query,
  },
  withTransaction: vi.fn(
    async (work: (db: { query: ReturnType<typeof vi.fn> }) => Promise<unknown>) =>
      work({ query: dbMock.query })
  ),
}))

vi.mock('../src/services/userApprovalRequestService.js', () => ({
  ApprovalConsumeError: class ApprovalConsumeError extends Error {},
  ApprovalTriggerRunIdempotencyConflictError: class ApprovalTriggerRunIdempotencyConflictError extends Error {},
  WorkflowApprovalAuthorityRequiredError: class WorkflowApprovalAuthorityRequiredError extends Error {},
  parseWorkflowTriggerIntent: vi.fn(() => null),
  recordDecision: vi.fn(),
}))

vi.mock(
  '../src/services/workflowApprovalMediumOperationalIdentityService.js',
  async importOriginal => ({
    ...(await importOriginal<
      typeof import('../src/services/workflowApprovalMediumOperationalIdentityService.js')
    >()),
    findVerifiedOperationalMediumAccount: vi.fn(),
  })
)

const APPROVAL_ID = '00000000-0000-0000-0000-000000000111'
const CALLER = 'sandbox-recipes/source-recipe'
const PROVIDER_EVENT_ID = 'telegram:tg-chat-1:42'
const PROVIDER_TARGET = {
  hostRef: 'agent-a',
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'agent-a-telegram',
}

function caller(): McpHostControlClaims {
  return {
    sub: CALLER,
    recipeNamespace: 'sandbox-recipes',
    recipeName: 'source-recipe',
    hostRefs: [CALLER],
    typ: 'service',
    scopes: ['workflow:approval:decide'],
    iss: 'test',
    aud: 'mcp-host',
    jti: 'jti-1',
    exp: Math.floor(Date.now() / 1000) + 3600,
  }
}

async function gatewayWithTelegramChannel(): Promise<MockGateway> {
  const gateway = new MockGateway('channels')
  await gateway.createResource(
    'communicationchannels',
    {
      metadata: { name: 'agent-a-telegram' },
      spec: {
        hostRef: 'agent-a',
        telegram: [{ channelId: 'tg-chat-1', chatType: 'group', confirmedByUserId: 'user-1' }],
      },
    },
    'channels'
  )
  return gateway
}

function decide(gateway: MockGateway) {
  return recordProviderApprovalDecision({
    serviceUrl: null,
    approvalRequestId: APPROVAL_ID,
    mediumIdentity: {
      medium: 'telegram',
      providerUserId: '123456',
      providerChannelId: 'tg-chat-1',
      providerChannelType: 'group',
      providerTarget: PROVIDER_TARGET,
    },
    providerEventId: PROVIDER_EVENT_ID,
    decision: 'approve',
    caller: caller(),
    gateway: gateway as never,
  })
}

function sqlCalls(pattern: RegExp): unknown[][] {
  return dbMock.query.mock.calls.filter(call => pattern.test(String(call[0])))
}

// reserveProviderEvent and markProviderEvent are private; they are observed by
// the SQL they send.
const RESERVE_SQL = /INSERT INTO workflow_approval_provider_events/
const MARK_SQL = /UPDATE workflow_approval_provider_events/

function unavailable(): Error {
  return Object.assign(new Error('HTTP-Code: 503 Message: service unavailable'), { code: 503 })
}

describe('a failed channel read records nothing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    dbMock.query.mockReset()
  })

  it('read 1 (before the transaction) fails: rejects and reserves no provider event', async () => {
    const gateway = await gatewayWithTelegramChannel()
    const read = vi.spyOn(gateway, 'getResource')
    const failure = unavailable()
    gateway.failGetResource('communicationchannels', failure)

    await expect(decide(gateway)).rejects.toBe(failure)

    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith('communicationchannels', 'agent-a-telegram', 'channels')
    expect(db.withTransaction).not.toHaveBeenCalled()
    expect(sqlCalls(RESERVE_SQL)).toHaveLength(0)
    expect(sqlCalls(MARK_SQL)).toHaveLength(0)
  })

  it('read 2 (inside the transaction) fails: rejects and marks no provider event', async () => {
    const gateway = await gatewayWithTelegramChannel()
    const storedRead = gateway.getResource.bind(gateway)
    const failure = unavailable()
    const read = vi
      .spyOn(gateway, 'getResource')
      .mockImplementationOnce(storedRead)
      .mockRejectedValueOnce(failure)
    dbMock.query.mockImplementation(async (sql: unknown) =>
      RESERVE_SQL.test(String(sql))
        ? { rows: [{ id: 'event-1' }], rowCount: 1 }
        : { rows: [], rowCount: 0 }
    )
    vi.mocked(mediumIdentityService.findVerifiedOperationalMediumAccount).mockResolvedValueOnce({
      id: 'account-1',
      userId: 'user-1',
      medium: 'telegram',
      providerUserId: '123456',
      providerWorkspaceId: null,
      providerChannelId: 'tg-chat-1',
      communicationChannelRef: 'channels/agent-a-telegram',
    })

    await expect(decide(gateway)).rejects.toBe(failure)

    expect(read).toHaveBeenCalledTimes(2)
    expect(db.withTransaction).toHaveBeenCalledTimes(1)
    expect(sqlCalls(RESERVE_SQL)).toHaveLength(1)
    expect(mediumIdentityService.findVerifiedOperationalMediumAccount).toHaveBeenCalledTimes(1)
    expect(sqlCalls(MARK_SQL)).toHaveLength(0)
    expect(userApprovalRequestService.recordDecision).not.toHaveBeenCalled()
  })
})

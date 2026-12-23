import { beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import * as workflowApprovalMediumOperationalIdentityService from '../src/services/workflowApprovalMediumOperationalIdentityService.js'
import * as mcpHostJwt from '../src/utils/auth/mcpHostJwtToken.js'
import { MockGateway } from './mockGateway.js'

// The module mocks of routes.mcp-host.user-approval-requests.test.ts, except the
// Telegram channel gate (workflowApprovalTelegramChannelGateService) and the
// Telegram verification module (userCanAccessTelegramCommunicationChannel).
// Both run for real against MockGateway here, so a failed CommunicationChannel
// read reaches the resolve route the way it does in production.
vi.mock('../src/services/userApprovalRequestService.js')
vi.mock('../src/services/workflowApprovalProviderDecisionService.js', () => ({
  recordProviderApprovalDecision: vi.fn(),
}))
vi.mock('../src/services/workflowApprovalMediumLinkSessionService.js', () => ({
  confirmMediumLinkSessionFromReader: vi.fn(),
}))
vi.mock('../src/services/workflows/workflowTriggerApprovalService.js', () => ({
  createWorkflowTriggerApprovalRequest: vi.fn(),
}))
vi.mock('../src/services/notificationDeliveryQueueService.js', () => ({
  claimNotificationDeliveries: vi.fn(),
  acknowledgeNotificationDelivery: vi.fn(),
  failNotificationDelivery: vi.fn(),
  resolvePendingWorkflowApprovalDelivery: vi.fn(),
}))
// The account lookup stays mocked; the real gate also needs this module's
// normalizeTelegramProviderChannelType, so the rest of the module is real.
vi.mock(
  '../src/services/workflowApprovalMediumOperationalIdentityService.js',
  async importOriginal => ({
    ...(await importOriginal<
      typeof import('../src/services/workflowApprovalMediumOperationalIdentityService.js')
    >()),
    findVerifiedOperationalMediumAccount: vi.fn(),
  })
)
vi.mock('../src/services/workflowApprovalMediumTelegramProviderEventService.js', () => ({
  confirmTelegramProviderEventChallenge: vi.fn(),
}))
vi.mock('../src/services/workflowApprovalMediumTeamsVerificationService.js', () => ({
  addTeamsTargetAssociation: vi.fn(async () => null),
  resolveTeamsCommunicationChannelTarget: vi.fn(),
}))
vi.mock('../src/services/notificationEmitter.js', () => ({
  emitNotification: vi.fn().mockResolvedValue(undefined),
  enqueueApprovalRequestedNotification: vi.fn().mockResolvedValue(undefined),
  enqueueApprovalUpdatedNotification: vi.fn().mockResolvedValue(undefined),
}))
// The resolve route reads no refresh-token table, so the pool answers every
// query with no rows, as the main route test does for every other query.
vi.mock('../src/db.js', () => ({
  pool: {
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    connect: vi.fn(),
  },
  withTransaction: vi.fn(),
}))

const SANDBOX_NS = 'sandbox-recipes'
const SANDBOX_CALLER_RECIPE = 'caller-recipe'
const SANDBOX_CALLER = `${SANDBOX_NS}/${SANDBOX_CALLER_RECIPE}`
const CHANNEL_READ = ['communicationchannels', 'agent-a-telegram', 'channels'] as const

// The resolve route answers only for a target Host the caller owns, so the
// token also names 'agent-a', the Host the resolve bodies below target.
function resolveToken(): string {
  return mcpHostJwt.issueMcpHostControlJwt(
    SANDBOX_NS,
    SANDBOX_CALLER_RECIPE,
    [SANDBOX_CALLER, 'agent-a'],
    { scopes: ['workflow:approval:resolve'] }
  ).token
}

function unavailable(): Error {
  return Object.assign(new Error('HTTP-Code: 503 Message: service unavailable'), { code: 503 })
}

async function gatewayWithTelegramChannel(): Promise<MockGateway> {
  const gateway = new MockGateway('mcp-server')
  await gateway.createResource(
    'communicationchannels',
    {
      metadata: { name: 'agent-a-telegram' },
      spec: {
        hostRef: 'agent-a',
        telegram: [{ channelId: 'tg-chat-1', chatType: 'private' }],
      },
    },
    'channels'
  )
  return gateway
}

function resolve(app: ReturnType<typeof createApp>) {
  return request(app)
    .post('/api/v1/workflow-approval-mediums/resolve')
    .set('Authorization', `Bearer ${resolveToken()}`)
    .send({
      providerIdentity: {
        medium: 'telegram',
        providerUserId: '123456',
        providerChannelId: 'tg-chat-1',
        providerChannelType: 'private',
        providerTarget: {
          hostRef: 'agent-a',
          communicationChannelNamespace: 'channels',
          communicationChannelName: 'agent-a-telegram',
        },
      },
    })
}

describe('POST /api/v1/workflow-approval-mediums/resolve with a failed Telegram channel read', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(
      workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
    ).mockResolvedValue({
      id: 'medium-account-1',
      userId: '00000000-0000-4000-8000-000000000001',
      medium: 'telegram',
      providerUserId: '123456',
      providerWorkspaceId: null,
      providerChannelId: 'tg-chat-1',
      disabledAt: null,
    })
  })

  it('with both reads answered, the same request reaches the access decision', async () => {
    // Witness for the two 500 cases below: this setup passes the real gate and
    // runs the real access check, which refuses (the mocked pool grants no
    // agent), so a 500 below comes from the failed read and nothing else.
    const gateway = await gatewayWithTelegramChannel()
    const app = createApp(gateway as never)
    const read = vi.spyOn(gateway, 'getResource')

    const res = await resolve(app)

    expect(res.status).toBe(403)
    expect(res.body).toEqual({ error: 'communication_channel_access_denied' })
    expect(read).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenNthCalledWith(1, ...CHANNEL_READ)
    expect(read).toHaveBeenNthCalledWith(2, ...CHANNEL_READ)
  })

  it('answers 500 when the channel gate cannot read the channel', async () => {
    const gateway = await gatewayWithTelegramChannel()
    const app = createApp(gateway as never)
    const read = vi.spyOn(gateway, 'getResource')
    gateway.failGetResource('communicationchannels', unavailable())

    const res = await resolve(app)

    expect(res.status).toBe(500)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenNthCalledWith(1, ...CHANNEL_READ)
  })

  it('answers 500 when the Telegram channel access check cannot read the channel', async () => {
    const gateway = await gatewayWithTelegramChannel()
    const app = createApp(gateway as never)
    const storedRead = gateway.getResource.bind(gateway)
    const read = vi
      .spyOn(gateway, 'getResource')
      .mockImplementationOnce(storedRead)
      .mockRejectedValueOnce(unavailable())

    const res = await resolve(app)

    expect(res.status).toBe(500)
    expect(read).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenNthCalledWith(1, ...CHANNEL_READ)
    expect(read).toHaveBeenNthCalledWith(2, ...CHANNEL_READ)
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiException } from '@kubernetes/client-node'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { mcpHostJwtRefreshTotal } from '../src/observability/metrics.js'
import * as notificationDeliveryQueueService from '../src/services/notificationDeliveryQueueService.js'
import * as rateLimiterService from '../src/services/rateLimiterService.js'
import * as userApprovalRequestService from '../src/services/userApprovalRequestService.js'
import * as workflowApprovalMediumLinkSessionService from '../src/services/workflowApprovalMediumLinkSessionService.js'
import * as workflowApprovalMediumOperationalIdentityService from '../src/services/workflowApprovalMediumOperationalIdentityService.js'
import * as workflowApprovalMediumTeamsVerificationService from '../src/services/workflowApprovalMediumTeamsVerificationService.js'
import * as workflowApprovalMediumTelegramProviderEventService from '../src/services/workflowApprovalMediumTelegramProviderEventService.js'
import * as workflowApprovalMediumTelegramVerificationService from '../src/services/workflowApprovalMediumTelegramVerificationService.js'
import * as workflowApprovalProviderDecisionService from '../src/services/workflowApprovalProviderDecisionService.js'
import * as workflowApprovalTelegramChannelGateService from '../src/services/workflowApprovalTelegramChannelGateService.js'
import * as workflowTriggerApprovalService from '../src/services/workflows/workflowTriggerApprovalService.js'
import * as mcpHostJwt from '../src/utils/auth/mcpHostJwtToken.js'
import { withPersonHoldingAgent } from './helpers/personWithAgent.js'
import { MockGateway } from './mockGateway.js'

vi.mock('../src/services/userApprovalRequestService.js')
vi.mock('../src/services/workflowApprovalProviderDecisionService.js', () => ({
  recordProviderApprovalDecision: vi.fn(),
}))
vi.mock('../src/services/workflowApprovalMediumLinkSessionService.js', async importOriginal => {
  const actual =
    await importOriginal<
      typeof import('../src/services/workflowApprovalMediumLinkSessionService.js')
    >()
  return {
    parseLinkSessionConfirmRequest: actual.parseLinkSessionConfirmRequest,
    linkSessionConfirmSenderKey: actual.linkSessionConfirmSenderKey,
    confirmMediumLinkSessionFromReader: vi.fn(),
  }
})
// The real limiter by default; the link-session confirm tests answer their own
// keys, because the db mock has no limiter pool.
vi.mock('../src/services/rateLimiterService.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/rateLimiterService.js')>()
  return { ...actual, checkAndIncrement: vi.fn(actual.checkAndIncrement) }
})
vi.mock('../src/services/workflows/workflowTriggerApprovalService.js', () => ({
  createWorkflowTriggerApprovalRequest: vi.fn(),
}))
vi.mock('../src/services/notificationDeliveryQueueService.js', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../src/services/notificationDeliveryQueueService.js')>()
  return {
    normalizeNotificationDeliveryMedium: actual.normalizeNotificationDeliveryMedium,
    claimNotificationDeliveries: vi.fn(),
    acknowledgeNotificationDelivery: vi.fn(),
    failNotificationDelivery: vi.fn(),
    resolvePendingWorkflowApprovalDelivery: vi.fn(),
  }
})
vi.mock('../src/services/workflowApprovalMediumOperationalIdentityService.js', () => ({
  findVerifiedOperationalMediumAccount: vi.fn(),
}))
vi.mock(
  '../src/services/workflowApprovalMediumTelegramProviderEventService.js',
  async importOriginal => {
    const actual =
      await importOriginal<
        typeof import('../src/services/workflowApprovalMediumTelegramProviderEventService.js')
      >()
    return { ...actual, confirmTelegramProviderEventChallenge: vi.fn() }
  }
)
vi.mock('../src/services/workflowApprovalMediumTelegramVerificationService.js', () => ({
  readTelegramCommunicationChannelAccess: vi.fn(),
}))
vi.mock('../src/services/workflowApprovalMediumTeamsVerificationService.js', () => ({
  addTeamsTargetAssociation: vi.fn(async () => null),
  resolveTeamsCommunicationChannelTarget: vi.fn(),
}))
vi.mock('../src/services/workflowApprovalTelegramChannelGateService.js', () => ({
  verifyTelegramOperationalChannelBinding: vi.fn(),
}))
vi.mock('../src/services/notificationEmitter.js', () => ({
  emitNotification: vi.fn().mockResolvedValue(undefined),
  enqueueApprovalRequestedNotification: vi.fn().mockResolvedValue(undefined),
  enqueueApprovalUpdatedNotification: vi.fn().mockResolvedValue(undefined),
}))

// Mock DB pool — refresh token revocation now uses DB-backed storage. The
// refresh-jti table is modelled by SQL shape (SELECT = revoked?, INSERT ... ON
// CONFLICT DO NOTHING = consume) so the real verify-then-consume path runs.
const consumedRefreshJtis = new Set<string>()
let failNextRefreshJtiInsert: Error | null = null
// Another request consumed the jti between this request's verify and consume.
let conflictOnNextRefreshJtiInsert = false
vi.mock('../src/db.js', () => ({
  pool: {
    query: vi.fn(async (sql: unknown, params?: unknown[]) => {
      const text = typeof sql === 'string' ? sql : ''
      if (/workflow_revoked_refresh_jtis/i.test(text)) {
        const jti = Array.isArray(params) && typeof params[0] === 'string' ? params[0] : ''
        if (/^\s*SELECT/i.test(text)) {
          const hit = consumedRefreshJtis.has(jti)
          return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 }
        }
        if (failNextRefreshJtiInsert) {
          const err = failNextRefreshJtiInsert
          failNextRefreshJtiInsert = null
          throw err
        }
        if (conflictOnNextRefreshJtiInsert) {
          conflictOnNextRefreshJtiInsert = false
          consumedRefreshJtis.add(jti)
          return { rows: [], rowCount: 0 }
        }
        if (consumedRefreshJtis.has(jti)) return { rows: [], rowCount: 0 }
        consumedRefreshJtis.add(jti)
        return { rows: [{ jti }], rowCount: 1 }
      }
      // No Telegram account belongs to an excluded member.
      if (/JOIN external_channel_exclusions/.test(text)) {
        return { rows: [{ excluded: false }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }),
    connect: vi.fn(),
  },
  withTransaction: vi.fn(),
}))

const NS = 'default'
const RECIPE = 'test-recipe'
const SANDBOX_NS = 'sandbox-recipes'
const SHARED_HOST_NS = 'mcp-host'
const SHARED_HOST = 'chatllm'
const SANDBOX_CALLER_RECIPE = 'caller-recipe'
const SANDBOX_CALLER = `${SANDBOX_NS}/${SANDBOX_CALLER_RECIPE}`
const APPROVAL_ID = '00000000-0000-0000-0000-000000000111'

function issueTestTokens() {
  const access = mcpHostJwt.issueMcpHostAccessJwt(NS, RECIPE)
  const refresh = mcpHostJwt.issueMcpHostRefreshJwt(NS, RECIPE)
  return { accessToken: access.token, refreshToken: refresh.token }
}

function issueSharedHostToken() {
  return mcpHostJwt.issueMcpHostAccessJwt(SHARED_HOST_NS, 'standalone', [SHARED_HOST]).token
}

function issueSandboxCallerToken() {
  return mcpHostJwt.issueMcpHostAccessJwt(SANDBOX_NS, SANDBOX_CALLER_RECIPE, [SANDBOX_CALLER]).token
}

function issueProviderDecisionControlToken(
  scopes: mcpHostJwt.McpHostControlScope[] = ['workflow:approval:decide']
) {
  return mcpHostJwt.issueMcpHostControlJwt(SANDBOX_NS, SANDBOX_CALLER_RECIPE, [SANDBOX_CALLER], {
    scopes,
  }).token
}

// The resolve route answers only for a target Host the caller owns. The
// caller key stays SANDBOX_CALLER (the first hostRef); 'agent-a' is the Host
// the resolve bodies below target.
function issueResolveControlToken() {
  return mcpHostJwt.issueMcpHostControlJwt(
    SANDBOX_NS,
    SANDBOX_CALLER_RECIPE,
    [SANDBOX_CALLER, 'agent-a'],
    { scopes: ['workflow:approval:resolve'] }
  ).token
}

async function seedAutonomousWorkflowRecipe(gateway: MockGateway): Promise<void> {
  await gateway.createResource(
    'workflowrecipes',
    {
      metadata: { name: RECIPE },
      spec: { triggers: { onDemand: { allowedActors: ['autonomous'] } } },
    },
    SANDBOX_NS
  )
}

describe('User Approval Request Routes', () => {
  let app: ReturnType<typeof createApp>
  let gateway: MockGateway

  beforeEach(async () => {
    vi.clearAllMocks()
    consumedRefreshJtis.clear()
    failNextRefreshJtiInsert = null
    conflictOnNextRefreshJtiInsert = false
    vi.mocked(userApprovalRequestService.parseWorkflowTriggerIntent).mockImplementation(
      (payload: unknown) => {
        const record =
          payload && typeof payload === 'object' && !Array.isArray(payload)
            ? (payload as Record<string, unknown>)
            : null
        const metadata =
          record?.metadata && typeof record.metadata === 'object' && !Array.isArray(record.metadata)
            ? (record.metadata as Record<string, unknown>)
            : null
        const trigger =
          metadata?.workflowTrigger &&
          typeof metadata.workflowTrigger === 'object' &&
          !Array.isArray(metadata.workflowTrigger)
            ? (metadata.workflowTrigger as Record<string, unknown>)
            : null
        const namespace = typeof trigger?.namespace === 'string' ? trigger.namespace.trim() : ''
        const name = typeof trigger?.name === 'string' ? trigger.name.trim() : ''
        const caller = typeof trigger?.caller === 'string' ? trigger.caller.trim() : ''
        const requesterUserId =
          typeof trigger?.requesterUserId === 'string' ? trigger.requesterUserId.trim() : ''
        return namespace && name && caller
          ? { namespace, name, caller, ...(requesterUserId ? { requesterUserId } : {}) }
          : null
      }
    )
    // status/cancel handlers pre-fetch the recipe binding for the approval id
    // before loading the row, so the binding check can run without leaking row
    // data. Default to a matching sentinel so happy-path tests pass; negative
    // tests override per-case.
    vi.mocked(userApprovalRequestService.getApprovalRecipeBinding).mockResolvedValue({
      recipeNamespace: NS,
      recipeName: RECIPE,
    })
    vi.mocked(
      workflowApprovalTelegramChannelGateService.verifyTelegramOperationalChannelBinding
    ).mockResolvedValue({ ok: true })
    vi.mocked(
      workflowApprovalMediumTelegramVerificationService.readTelegramCommunicationChannelAccess
    ).mockResolvedValue({ allowed: true })
    gateway = new MockGateway('mcp-server')
    app = createApp(gateway as never)
    await seedAutonomousWorkflowRecipe(gateway)
  })

  // Per-handler binding-match: the request body MUST carry recipeNamespace and
  // recipeName, and both MUST equal the JWT claims — otherwise a token issued
  // for one recipe could act on another.
  describe('Binding-match enforcement', () => {
    it('POST /request returns 400 recipe_binding_mismatch when body ns/name differ from claims', async () => {
      const { accessToken } = issueTestTokens()
      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'test-idem-mismatch')
        .send({
          recipeNamespace: 'wrong-ns',
          recipeName: 'wrong-name',
          target: { userId: '00000000-0000-0000-0000-000000000123' },
          payload: { message: 'should not reach allowlist' },
        })
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('recipe_binding_mismatch')
    })

    it('POST /request returns 400 when body lacks recipeNamespace/recipeName', async () => {
      const { accessToken } = issueTestTokens()
      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'test-idem-missing')
        .send({
          target: { userId: '00000000-0000-0000-0000-000000000123' },
          payload: { message: 'missing binding' },
        })
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/recipeNamespace and recipeName are required/i)
    })
  })

  describe('POST /api/v1/workflow-auth/refresh', () => {
    it('issues new tokens with valid refresh token', async () => {
      const { refreshToken } = issueTestTokens()
      const res = await request(app)
        .post('/api/v1/workflow-auth/refresh')
        .set('Authorization', `Bearer ${refreshToken}`)
        .send()
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('accessToken')
      expect(res.body).toHaveProperty('refreshToken')
      expect(res.body).toHaveProperty('mcpHostControlToken')
      expect(res.body).toHaveProperty('controlExpiresInSeconds')
    })

    it('preserves HCC authority only from verified refresh lineage and ignores body upgrades', async () => {
      const host = (await gateway.createResource(
        'hosts',
        {
          metadata: { name: SHARED_HOST },
          spec: { host: SHARED_HOST, contextRef: 'ctx-a', secretRef: `${SHARED_HOST}-llm` },
        },
        SHARED_HOST_NS
      )) as { metadata: { uid: string } }
      const hostUid = host.metadata.uid
      const refreshToken = mcpHostJwt.issueMcpHostRefreshJwt(
        SHARED_HOST_NS,
        'standalone',
        [SHARED_HOST],
        { workflowControlScopes: ['workflow:list'], hccCredential: { hostUid } }
      ).token

      const res = await request(app)
        .post('/api/v1/workflow-auth/refresh')
        .set('Authorization', `Bearer ${refreshToken}`)
        .send({ hostUid: 'body-controlled-uid', mcpCapabilities: [] })

      expect(res.status).toBe(200)
      for (const encoded of [res.body.accessToken, res.body.refreshToken]) {
        const claims = jwt.decode(encoded) as Record<string, unknown>
        expect(claims.aud).toEqual([
          mcpHostJwt.MCP_HOST_WORKFLOW_AUDIENCE,
          mcpHostJwt.MCP_HOST_HCC_AUDIENCE,
        ])
        expect(claims.host_uid).toBe(hostUid)
        expect(claims.mcpCapabilities).toEqual([mcpHostJwt.MCP_HOST_CREDENTIAL_CAPABILITY])
      }
      // The control token is bound to the Host uid but never carries the
      // credential-reader capability.
      const control = jwt.decode(res.body.mcpHostControlToken) as Record<string, unknown>
      expect(control.host_uid).toBe(hostUid)
      expect(control.mcpCapabilities).toBeUndefined()
    })

    it('rejects invalid refresh token', async () => {
      const res = await request(app)
        .post('/api/v1/workflow-auth/refresh')
        .set('Authorization', 'Bearer invalid-token')
        .send()
      expect(res.status).toBe(401)
    })

    it('rejects refresh requests without bearer token', async () => {
      const res = await request(app).post('/api/v1/workflow-auth/refresh').send()
      expect(res.status).toBe(401)
      expect(res.body.error).toBe('Unauthorized')
    })

    it('propagates refresh-token consumption errors to the error handler', async () => {
      const { refreshToken } = issueTestTokens()
      failNextRefreshJtiInsert = new Error('db down')

      const res = await request(app)
        .post('/api/v1/workflow-auth/refresh')
        .set('Authorization', `Bearer ${refreshToken}`)
        .send()

      expect(res.status).toBe(500)
      expect(res.body.error).toBe('Internal Server Error')
    })

    describe('workflow_auth_refresh_total result label', () => {
      async function refreshCount(result: string): Promise<number> {
        const metric = await mcpHostJwtRefreshTotal.get()
        return metric.values.find(v => v.labels.result === result)?.value ?? 0
      }

      async function snapshot(): Promise<Record<string, number>> {
        const labels = [
          'success',
          'failed',
          'host_unavailable',
          'host_mismatch',
          'lineage_without_audience',
          'race_lost',
        ]
        const out: Record<string, number> = {}
        for (const label of labels) out[label] = await refreshCount(label)
        return out
      }

      async function expectOnlyIncremented(before: Record<string, number>, label: string) {
        const after = await snapshot()
        for (const [key, value] of Object.entries(before)) {
          expect([key, after[key]]).toEqual([key, key === label ? value + 1 : value])
        }
      }

      async function seedSharedHost(): Promise<string> {
        const host = (await gateway.createResource(
          'hosts',
          {
            metadata: { name: SHARED_HOST },
            spec: { host: SHARED_HOST, contextRef: 'ctx-a', secretRef: `${SHARED_HOST}-llm` },
          },
          SHARED_HOST_NS
        )) as { metadata: { uid: string } }
        return host.metadata.uid
      }

      function issueHccRefresh(hostUid: string): string {
        return mcpHostJwt.issueMcpHostRefreshJwt(SHARED_HOST_NS, 'standalone', [SHARED_HOST], {
          workflowControlScopes: ['workflow:list'],
          hccCredential: { hostUid },
        }).token
      }

      function postRefresh(token: string) {
        return request(app)
          .post('/api/v1/workflow-auth/refresh')
          .set('Authorization', `Bearer ${token}`)
          .send()
      }

      it('counts a transient Host lookup failure as host_unavailable', async () => {
        const token = issueHccRefresh(await seedSharedHost())
        gateway.failGetResource('hosts', { statusCode: 503 })
        const before = await snapshot()

        const res = await postRefresh(token)

        expect(res.status).toBe(503)
        expect(res.body).toEqual({ error: 'host_state_unavailable' })
        await expectOnlyIncremented(before, 'host_unavailable')
      })

      it('counts a chain whose Host was recreated with a new uid as host_mismatch', async () => {
        const oldUid = await seedSharedHost()
        const token = issueHccRefresh(oldUid)
        await gateway.deleteResource('hosts', SHARED_HOST, SHARED_HOST_NS)
        expect(await seedSharedHost()).not.toBe(oldUid)
        const before = await snapshot()

        const res = await postRefresh(token)

        expect(res.status).toBe(401)
        await expectOnlyIncremented(before, 'host_mismatch')
      })

      it('counts a chain whose Host no longer exists as host_mismatch', async () => {
        const hostUid = await seedSharedHost()
        const token = issueHccRefresh(hostUid)
        await gateway.deleteResource('hosts', SHARED_HOST, SHARED_HOST_NS)
        const before = await snapshot()

        const res = await postRefresh(token)

        expect(res.status).toBe(401)
        await expectOnlyIncremented(before, 'host_mismatch')
      })

      it('counts a hosts-namespace standalone chain without HCC audience as lineage_without_audience', async () => {
        await seedSharedHost()
        const token = mcpHostJwt.issueMcpHostRefreshJwt(
          SHARED_HOST_NS,
          'standalone',
          [SHARED_HOST],
          { workflowControlScopes: ['workflow:list'] }
        ).token
        const before = await snapshot()

        const res = await postRefresh(token)

        expect(res.status).toBe(401)
        await expectOnlyIncremented(before, 'lineage_without_audience')
      })

      it('counts a jti consumed between verify and consume as race_lost', async () => {
        const { refreshToken } = issueTestTokens()
        conflictOnNextRefreshJtiInsert = true
        const before = await snapshot()

        const res = await postRefresh(refreshToken)

        expect(res.status).toBe(401)
        await expectOnlyIncremented(before, 'race_lost')
      })

      it('counts a replay of an already-rotated refresh token as failed, not race_lost', async () => {
        const { refreshToken } = issueTestTokens()
        expect((await postRefresh(refreshToken)).status).toBe(200)
        const before = await snapshot()

        const res = await postRefresh(refreshToken)

        expect(res.status).toBe(401)
        await expectOnlyIncremented(before, 'failed')
      })

      it('counts a successful rotation as success', async () => {
        const { refreshToken } = issueTestTokens()
        const before = await snapshot()

        const res = await postRefresh(refreshToken)

        expect(res.status).toBe(200)
        await expectOnlyIncremented(before, 'success')
      })

      it('counts a refresh-jti consumption error as failed', async () => {
        const { refreshToken } = issueTestTokens()
        failNextRefreshJtiInsert = new Error('db down')
        const before = await snapshot()

        const res = await postRefresh(refreshToken)

        expect(res.status).toBe(500)
        await expectOnlyIncremented(before, 'failed')
      })

      it('counts a request without bearer token as failed', async () => {
        const before = await snapshot()

        const res = await request(app).post('/api/v1/workflow-auth/refresh').send()

        expect(res.status).toBe(401)
        await expectOnlyIncremented(before, 'failed')
      })

      it('keeps an invalid refresh token on the failed label', async () => {
        const before = await snapshot()

        const res = await postRefresh('invalid-token')

        expect(res.status).toBe(401)
        await expectOnlyIncremented(before, 'failed')
      })
    })

    it('rejects access token used as refresh', async () => {
      const { accessToken } = issueTestTokens()
      const res = await request(app)
        .post('/api/v1/workflow-auth/refresh')
        .set('Authorization', `Bearer ${accessToken}`)
        .send()
      expect(res.status).toBe(401)
    })
  })

  describe('POST /api/v1/workflow-approvals/request', () => {
    it('rejects without auth', async () => {
      const res = await request(app).post('/api/v1/workflow-approvals/request').send({})
      expect(res.status).toBe(401)
    })

    it('rejects missing Idempotency-Key header', async () => {
      const { accessToken } = issueTestTokens()
      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: { message: 'test' },
        })
      expect(res.status).toBe(400)
      expect(res.body.error).toContain('Idempotency-Key')
    })

    it('rejects Idempotency-Key values over 256 characters', async () => {
      const { accessToken } = issueTestTokens()
      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'x'.repeat(257))
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: { message: 'test' },
        })

      expect(res.status).toBe(400)
      expect(res.body.error).toContain('maximum length')
      expect(userApprovalRequestService.allowlistCheck).not.toHaveBeenCalled()
    })

    it('rejects requests without exactly one target', async () => {
      const { accessToken } = issueTestTokens()
      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'missing-target')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          payload: { message: 'test' },
        })

      expect(res.status).toBe(400)
      expect(res.body.error).toContain('exactly one')
    })

    it('rejects missing payload.message', async () => {
      const { accessToken } = issueTestTokens()
      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'missing-message')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: {},
        })

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('payload.message is required')
    })

    it('rejects oversized message, metadata, and correlation payloads', async () => {
      const { accessToken } = issueTestTokens()

      const message = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'oversized-message')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: { message: 'x'.repeat(10_001) },
        })
      expect(message.status).toBe(400)
      expect(message.body.error).toContain('10000')

      const metadata = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'oversized-metadata')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: { message: 'test', metadata: { blob: 'x'.repeat(1024) } },
        })
      expect(metadata.status).toBe(400)
      expect(metadata.body.error).toContain('metadata')

      const correlation = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'oversized-correlation')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: { message: 'test' },
          correlation: { blob: 'x'.repeat(1024) },
        })
      expect(correlation.status).toBe(400)
      expect(correlation.body.error).toContain('correlation')
    })

    it('rejects payload with extra fields', async () => {
      const { accessToken } = issueTestTokens()

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'key-1')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: { message: 'test', password: 'secret' },
        })
      expect(res.status).toBe(400)
      expect(res.body.error).toContain('unrecognized')
    })

    it('rejects a target userId that is not a UUID before hitting the allowlist query', async () => {
      const { accessToken } = issueTestTokens()

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'bad-user-id')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: 'not-a-uuid' },
          payload: { message: 'test' },
        })

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('Invalid userId format, expected UUID')
      expect(userApprovalRequestService.allowlistCheck).not.toHaveBeenCalled()
    })

    it('rejects a target teamId that is not a UUID before hitting the allowlist query', async () => {
      const { accessToken } = issueTestTokens()

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'bad-team-id')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { teamId: 'not-a-uuid' },
          payload: { message: 'test' },
        })

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('Invalid teamId format, expected UUID')
      expect(userApprovalRequestService.allowlistCheck).not.toHaveBeenCalled()
    })

    it('returns 403 when target not in allowlist', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(false)

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'key-2')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: { message: 'test' },
        })
      expect(res.status).toBe(403)
    })

    it('returns 409 on idempotency collision', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.createApprovalRequest).mockResolvedValueOnce({
        id: 'existing-id',
        status: 'pending' as const,
        existing: true,
      })

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'dup-key')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: { message: 'test' },
        })
      expect(res.status).toBe(409)
      expect(res.body.approvalRequestId).toBe('existing-id')
    })

    it('returns 422 idempotency_key_payload_mismatch when service reports mismatch', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.createApprovalRequest).mockResolvedValueOnce({
        mismatch: true,
        existingId: 'existing-id',
        existingStatus: 'pending' as const,
      })

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'dup-key')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: { message: 'something different' },
        })
      expect(res.status).toBe(422)
      expect(res.body).toMatchObject({
        error: 'idempotency_key_payload_mismatch',
        approvalRequestId: 'existing-id',
        status: 'pending',
      })
    })

    it('returns 422 approval_target_retired for a removed allowlisted target before any request is written', async () => {
      const { accessToken } = issueTestTokens()
      const targetUserId = '00000000-0000-0000-0000-000000000001'
      vi.mocked(userApprovalRequestService.isRetiredUser).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(true)

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'retired-key')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: targetUserId },
          payload: { message: 'Please approve this' },
        })
      expect(res.status).toBe(422)
      expect(res.body).toEqual({ error: 'approval_target_retired' })
      expect(userApprovalRequestService.allowlistCheck).toHaveBeenCalledTimes(1)
      expect(userApprovalRequestService.isRetiredUser).toHaveBeenCalledWith(targetUserId)
      expect(userApprovalRequestService.createApprovalRequest).not.toHaveBeenCalled()
      expect(
        workflowTriggerApprovalService.createWorkflowTriggerApprovalRequest
      ).not.toHaveBeenCalled()
    })

    it('answers 403 allowlist miss, not 422, for a removed target that is not allowlisted', async () => {
      const { accessToken } = issueTestTokens()
      const targetUserId = '00000000-0000-0000-0000-000000000001'
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(false)

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'retired-unlisted-key')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: targetUserId },
          payload: { message: 'Please approve this' },
        })
      expect(res.status).toBe(403)
      expect(res.body).toEqual({ error: 'Target not in allowlist for this recipe' })
      expect(userApprovalRequestService.allowlistCheck).toHaveBeenCalledTimes(1)
      expect(userApprovalRequestService.isRetiredUser).not.toHaveBeenCalled()
      expect(userApprovalRequestService.createApprovalRequest).not.toHaveBeenCalled()
    })

    it('creates approval on happy path', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.createApprovalRequest).mockResolvedValueOnce({
        id: 'new-id',
        status: 'pending' as const,
        expiresAt: '2026-01-01T00:00:00Z',
      })
      vi.mocked(userApprovalRequestService.isRetiredUser).mockResolvedValueOnce(false)

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'new-key')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: { message: 'Please approve this' },
        })
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({
        approvalRequestId: 'new-id',
        status: 'pending',
      })
      expect(userApprovalRequestService.isRetiredUser).toHaveBeenCalledWith(
        '00000000-0000-0000-0000-000000000001'
      )
    })

    it('allows a shared mcp-host to create a sandbox recipe approval bound to its caller key', async () => {
      const accessToken = issueSharedHostToken()
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.triggerGrantCheck).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.createApprovalRequest).mockResolvedValueOnce({
        id: 'shared-host-id',
        status: 'pending' as const,
        expiresAt: '2026-01-01T00:00:00Z',
      })

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'shared-host-key')
        .send({
          recipeNamespace: SANDBOX_NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: {
            message: 'Please approve this',
            metadata: {
              workflowTrigger: {
                namespace: SANDBOX_NS,
                name: RECIPE,
                caller: SHARED_HOST,
              },
            },
          },
        })

      expect(res.status).toBe(200)
      expect(userApprovalRequestService.allowlistCheck).toHaveBeenCalledWith(
        SANDBOX_NS,
        RECIPE,
        '00000000-0000-0000-0000-000000000001',
        undefined
      )
      expect(userApprovalRequestService.triggerGrantCheck).toHaveBeenCalledWith(
        SANDBOX_NS,
        RECIPE,
        '00000000-0000-0000-0000-000000000001',
        undefined
      )
      expect(userApprovalRequestService.createApprovalRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          recipeNamespace: SANDBOX_NS,
          recipeName: RECIPE,
        })
      )
    })

    it('routes sandbox mcp-host workflow trigger run intent through typed approval creation', async () => {
      const accessToken = issueSandboxCallerToken()
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.triggerGrantCheck).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.createApprovalRequest).mockResolvedValueOnce({
        id: 'sandbox-caller-id',
        status: 'pending' as const,
        expiresAt: '2026-01-01T00:00:00Z',
      })
      vi.mocked(
        workflowTriggerApprovalService.createWorkflowTriggerApprovalRequest
      ).mockResolvedValueOnce({
        kind: 'approval',
        approvalRequestId: 'sandbox-caller-id',
        status: 'pending',
        expiresAt: '2026-01-01T00:00:00Z',
      })

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'sandbox-caller-key')
        .send({
          recipeNamespace: SANDBOX_NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: {
            message: 'Please approve this',
            metadata: {
              workflowTrigger: {
                namespace: SANDBOX_NS,
                name: RECIPE,
                caller: SANDBOX_CALLER,
              },
            },
          },
          workflowTriggerRunIntent: {
            inputs: { depth: 'standard' },
            intermediateParameters: null,
            outputOverrides: null,
          },
        })

      expect(res.status).toBe(200)
      expect(userApprovalRequestService.triggerGrantCheck).toHaveBeenCalledWith(
        SANDBOX_NS,
        RECIPE,
        '00000000-0000-0000-0000-000000000001',
        undefined
      )
      expect(userApprovalRequestService.createApprovalRequest).not.toHaveBeenCalled()
      expect(
        workflowTriggerApprovalService.createWorkflowTriggerApprovalRequest
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          recipeNamespace: SANDBOX_NS,
          recipeName: RECIPE,
          callerKey: SANDBOX_CALLER,
          runIntent: expect.objectContaining({
            actorType: 'autonomous',
            triggerSource: 'autonomous',
            inputs: { depth: 'standard' },
          }),
        })
      )
    })

    it('refuses a removed target on the workflow trigger branch and reaches it for an active one', async () => {
      const accessToken = issueSandboxCallerToken()
      const targetUserId = '00000000-0000-0000-0000-000000000001'
      const body = {
        recipeNamespace: SANDBOX_NS,
        recipeName: RECIPE,
        target: { userId: targetUserId },
        payload: {
          message: 'Please approve this',
          metadata: {
            workflowTrigger: { namespace: SANDBOX_NS, name: RECIPE, caller: SANDBOX_CALLER },
          },
        },
        workflowTriggerRunIntent: {
          inputs: { depth: 'standard' },
          intermediateParameters: null,
          outputOverrides: null,
        },
      }
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.isRetiredUser).mockResolvedValueOnce(true)

      const removed = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'trigger-retired-key')
        .send(body)
      expect(removed.status).toBe(422)
      expect(removed.body).toEqual({ error: 'approval_target_retired' })
      expect(userApprovalRequestService.isRetiredUser).toHaveBeenCalledWith(targetUserId)
      expect(userApprovalRequestService.triggerGrantCheck).not.toHaveBeenCalled()
      expect(
        workflowTriggerApprovalService.createWorkflowTriggerApprovalRequest
      ).not.toHaveBeenCalled()

      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.isRetiredUser).mockResolvedValueOnce(false)
      vi.mocked(userApprovalRequestService.triggerGrantCheck).mockResolvedValueOnce(true)
      vi.mocked(
        workflowTriggerApprovalService.createWorkflowTriggerApprovalRequest
      ).mockResolvedValueOnce({
        kind: 'approval',
        approvalRequestId: 'trigger-active-id',
        status: 'pending',
        expiresAt: '2026-01-01T00:00:00Z',
      })

      const active = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'trigger-active-key')
        .send(body)
      expect(active.status).toBe(200)
      expect(
        workflowTriggerApprovalService.createWorkflowTriggerApprovalRequest
      ).toHaveBeenCalledTimes(1)
    })

    it('creates user run intent for provider chat workflow triggers', async () => {
      const accessToken = issueSharedHostToken()
      const requesterUserId = '00000000-0000-4000-8000-000000000001'
      await gateway.updateResource(
        'workflowrecipes',
        RECIPE,
        {
          metadata: {},
          spec: { triggers: { onDemand: { allowedActors: ['user'] } } },
        },
        SANDBOX_NS
      )
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.triggerGrantCheck).mockResolvedValueOnce(true)
      vi.mocked(
        workflowTriggerApprovalService.createWorkflowTriggerApprovalRequest
      ).mockResolvedValueOnce({
        kind: 'approval',
        approvalRequestId: 'provider-chat-id',
        status: 'pending',
        expiresAt: '2026-01-01T00:00:00Z',
      })

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'provider-chat-key')
        .send({
          recipeNamespace: SANDBOX_NS,
          recipeName: RECIPE,
          target: { userId: requesterUserId },
          payload: {
            message: 'Please approve this',
            metadata: {
              workflowTrigger: {
                namespace: SANDBOX_NS,
                name: RECIPE,
                caller: SHARED_HOST,
                requesterUserId,
              },
            },
          },
          workflowTriggerRunIntent: {
            inputs: { depth: 'standard' },
            intermediateParameters: null,
            outputOverrides: null,
          },
        })

      expect(res.status).toBe(200)
      expect(
        workflowTriggerApprovalService.createWorkflowTriggerApprovalRequest
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          runIntent: expect.objectContaining({
            actorType: 'user',
            actorId: requesterUserId,
            triggerSource: 'onDemand',
            inputs: { depth: 'standard' },
          }),
        })
      )
    })

    it('rejects shared mcp-host approval creation when workflowTrigger.caller is not the host', async () => {
      const accessToken = issueSharedHostToken()

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'shared-host-bad-caller')
        .send({
          recipeNamespace: SANDBOX_NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: {
            message: 'Please approve this',
            metadata: {
              workflowTrigger: {
                namespace: SANDBOX_NS,
                name: RECIPE,
                caller: 'mcp-host/other',
              },
            },
          },
        })

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('recipe_binding_mismatch')
      expect(userApprovalRequestService.createApprovalRequest).not.toHaveBeenCalled()
    })

    it('rejects sandbox approval creation when workflowTrigger target does not match the approval recipe', async () => {
      const accessToken = issueSandboxCallerToken()

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'sandbox-caller-target-mismatch')
        .send({
          recipeNamespace: SANDBOX_NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: {
            message: 'Please approve this',
            metadata: {
              workflowTrigger: {
                namespace: SANDBOX_NS,
                name: 'different-target-recipe',
                caller: SANDBOX_CALLER,
              },
            },
          },
        })

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('recipe_binding_mismatch')
      expect(userApprovalRequestService.allowlistCheck).not.toHaveBeenCalled()
      expect(userApprovalRequestService.triggerGrantCheck).not.toHaveBeenCalled()
      expect(userApprovalRequestService.createApprovalRequest).not.toHaveBeenCalled()
    })

    it('rejects shared mcp-host approval creation when target lacks workflow trigger grant', async () => {
      const accessToken = issueSharedHostToken()
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.triggerGrantCheck).mockResolvedValueOnce(false)

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'shared-host-no-trigger-grant')
        .send({
          recipeNamespace: SANDBOX_NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: {
            message: 'Please approve this',
            metadata: {
              workflowTrigger: {
                namespace: SANDBOX_NS,
                name: RECIPE,
                caller: SHARED_HOST,
              },
            },
          },
        })

      expect(res.status).toBe(403)
      expect(res.body.error).toBe('Target not authorized to trigger this recipe')
      expect(userApprovalRequestService.triggerGrantCheck).toHaveBeenCalledWith(
        SANDBOX_NS,
        RECIPE,
        '00000000-0000-0000-0000-000000000001',
        undefined
      )
      expect(userApprovalRequestService.createApprovalRequest).not.toHaveBeenCalled()
    })

    it('creates approval requests for team targets', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.createApprovalRequest).mockResolvedValueOnce({
        id: 'team-id',
        status: 'pending' as const,
        expiresAt: '2026-01-01T00:00:00Z',
      })

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'team-key')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { teamId: '11111111-2222-3333-4444-555555555555' },
          payload: { message: 'Please approve this' },
        })

      expect(res.status).toBe(200)
      expect(userApprovalRequestService.createApprovalRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          targetUserId: undefined,
          targetTeamId: '11111111-2222-3333-4444-555555555555',
        })
      )
    })

    it('rejects requests that include both userId and teamId', async () => {
      const { accessToken } = issueTestTokens()
      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'xor-key')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: {
            userId: '00000000-0000-0000-0000-000000000001',
            teamId: '11111111-2222-3333-4444-555555555555',
          },
          payload: { message: 'test' },
        })

      expect(res.status).toBe(400)
      expect(res.body.error).toContain('exactly one')
    })

    it('passes ttlSeconds through to createApprovalRequest', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.createApprovalRequest).mockResolvedValueOnce({
        id: 'ttl-id',
        status: 'pending' as const,
        expiresAt: '2026-01-01T00:00:00Z',
      })

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'ttl-key')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: { message: 'Please approve this' },
          ttlSeconds: 120,
        })

      expect(res.status).toBe(200)
      expect(userApprovalRequestService.createApprovalRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          ttlSeconds: 120,
        })
      )
    })

    it('accepts ttlSeconds at the upper boundary (2 days exactly)', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(true)
      vi.mocked(userApprovalRequestService.createApprovalRequest).mockResolvedValueOnce({
        id: 'ttl-max',
        status: 'pending' as const,
        expiresAt: '2026-01-01T00:00:00Z',
      })

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', 'ttl-max-key')
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: { message: 'approve at the edge' },
          ttlSeconds: 2 * 24 * 60 * 60,
        })

      expect(res.status).toBe(200)
    })

    it.each([
      { label: 'above 2-day cap', ttl: 2 * 24 * 60 * 60 + 1, errMatch: '172800' },
      { label: 'zero', ttl: 0, errMatch: 'positive integer' },
      { label: 'negative', ttl: -1, errMatch: 'positive integer' },
      { label: 'non-integer', ttl: 1.5, errMatch: 'positive integer' },
      { label: 'NaN', ttl: Number.NaN, errMatch: 'positive integer' },
    ])('rejects ttlSeconds $label', async ({ label, ttl, errMatch }) => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.allowlistCheck).mockResolvedValueOnce(true)

      const res = await request(app)
        .post('/api/v1/workflow-approvals/request')
        .set('Authorization', `Bearer ${accessToken}`)
        .set('Idempotency-Key', `ttl-bad-${label}`)
        .send({
          recipeNamespace: NS,
          recipeName: RECIPE,
          target: { userId: '00000000-0000-0000-0000-000000000001' },
          payload: { message: 'bad ttl' },
          ttlSeconds: ttl,
        })

      expect(res.status).toBe(400)
      expect(res.body.error).toContain(errMatch)
      expect(userApprovalRequestService.createApprovalRequest).not.toHaveBeenCalled()
    })
  })

  describe('POST /api/v1/workflow-approvals/:id/provider-decision', () => {
    it('requires the narrow workflow:approval:decide mcp-host control scope', async () => {
      const token = issueProviderDecisionControlToken(['workflow:trigger'])

      const res = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/provider-decision`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          decision: 'approve',
          providerIdentity: {
            medium: 'telegram',
            providerUserId: '123456',
            providerEventId: 'telegram:tg-chat-1:42',
          },
        })

      expect(res.status).toBe(403)
      expect(
        workflowApprovalProviderDecisionService.recordProviderApprovalDecision
      ).not.toHaveBeenCalled()
    })

    it('delegates provider decisions to the control-api authority with caller claims', async () => {
      const token = issueProviderDecisionControlToken()
      vi.mocked(
        workflowApprovalProviderDecisionService.recordProviderApprovalDecision
      ).mockResolvedValueOnce({
        ok: true,
        duplicate: false,
        run: { id: 'run-1', source: 'live', phase: 'Pending' } as never,
      })

      const res = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/provider-decision`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          decision: 'approve',
          providerIdentity: {
            medium: 'slack',
            providerUserId: 'U123',
            providerWorkspaceId: 'T123',
            providerChannelId: 'C123',
            providerEventId: 'slack:T123:C123:1700000001.000001',
          },
        })

      expect(res.status).toBe(200)
      expect(res.body).toEqual({
        success: true,
        duplicate: false,
        run: { id: 'run-1', source: 'live', phase: 'Pending' },
      })
      expect(
        workflowApprovalProviderDecisionService.recordProviderApprovalDecision
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          approvalRequestId: APPROVAL_ID,
          decision: 'approve',
          mediumIdentity: expect.objectContaining({
            medium: 'slack',
            providerUserId: 'U123',
            providerWorkspaceId: 'T123',
            providerChannelId: 'C123',
          }),
          providerEventId: 'slack:T123:C123:1700000001.000001',
          note: null,
        })
      )
      const call = vi.mocked(workflowApprovalProviderDecisionService.recordProviderApprovalDecision)
        .mock.calls[0]![0]
      expect(call.caller.hostRefs).toEqual([SANDBOX_CALLER])
      expect(call.caller.scopes).toContain('workflow:approval:decide')
    })

    it('passes a non-canonical medium spelling to the provider decision in lower case', async () => {
      const token = issueProviderDecisionControlToken()
      vi.mocked(
        workflowApprovalProviderDecisionService.recordProviderApprovalDecision
      ).mockResolvedValueOnce({ ok: true, duplicate: false } as never)

      const res = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/provider-decision`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          decision: 'approve',
          providerIdentity: {
            medium: 'Slack',
            providerUserId: 'U123',
            providerWorkspaceId: 'T123',
            providerChannelId: 'C123',
            providerEventId: 'slack:T123:C123:1700000001.000001',
          },
        })

      expect(res.status).toBe(200)
      expect(
        workflowApprovalProviderDecisionService.recordProviderApprovalDecision
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          mediumIdentity: expect.objectContaining({
            medium: 'slack',
            providerWorkspaceId: 'T123',
            providerChannelId: 'C123',
          }),
        })
      )
    })

    it('preserves the Figure D providerTarget.communicationChannelAlias (D1 STRICT bind)', async () => {
      // Regression: parseProviderTarget dropped communicationChannelAlias (it
      // only parsed hostRef/ns/name/botId/botUsername). A Figure D telegram
      // decision carries ONLY the alias, so providerTarget collapsed to null and
      // the authoritative resolveChannelRefByAlias never resolved → every correct
      // approval failed medium_identity_not_verified and the war never approved.
      const token = issueProviderDecisionControlToken()
      vi.mocked(
        workflowApprovalProviderDecisionService.recordProviderApprovalDecision
      ).mockResolvedValueOnce({ ok: true, duplicate: false } as never)

      const res = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/provider-decision`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          decision: 'approve',
          providerIdentity: {
            medium: 'telegram',
            providerUserId: '123456',
            providerChannelId: 'tg-chat-1',
            providerChannelType: 'private',
            providerEventId: 'telegram:tg-chat-1:42',
            providerTarget: { communicationChannelAlias: 'ce06da3c' },
          },
        })

      expect(res.status).toBe(200)
      const call = vi.mocked(workflowApprovalProviderDecisionService.recordProviderApprovalDecision)
        .mock.calls[0]![0]
      expect(call.mediumIdentity.providerTarget).toEqual({
        communicationChannelAlias: 'ce06da3c',
      })
    })

    it('accepts an optional providerDirectoryUserId, rejects a non-GUID and passes mixed case unchanged to the service', async () => {
      const token = issueProviderDecisionControlToken()
      const mixed = 'A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C6D'
      const providerIdentity = {
        medium: 'slack',
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C123',
        providerEventId: 'slack:T123:C123:1700000001.000001',
      }

      const invalid = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/provider-decision`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          decision: 'approve',
          providerIdentity: { ...providerIdentity, providerDirectoryUserId: 'bad' },
        })
      expect(invalid.status).toBe(400)
      expect(invalid.body.error).toBe('invalid_provider_directory_user_id')
      expect(
        workflowApprovalProviderDecisionService.recordProviderApprovalDecision
      ).not.toHaveBeenCalled()

      vi.mocked(workflowApprovalProviderDecisionService.recordProviderApprovalDecision)
        .mockResolvedValueOnce({ ok: true, duplicate: false } as never)
        .mockResolvedValueOnce({ ok: true, duplicate: false } as never)
      const absent = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/provider-decision`)
        .set('Authorization', `Bearer ${token}`)
        .send({ decision: 'approve', providerIdentity })
      expect(absent.status).toBe(200)

      const mixedCase = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/provider-decision`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          decision: 'approve',
          providerIdentity: {
            ...providerIdentity,
            medium: 'Teams',
            providerDirectoryUserId: mixed,
          },
        })
      expect(mixedCase.status).toBe(200)
      expect(
        workflowApprovalProviderDecisionService.recordProviderApprovalDecision
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          mediumIdentity: expect.objectContaining({
            medium: 'teams',
            providerDirectoryUserId: mixed,
          }),
        })
      )
    })

    it.each([
      [
        'a service address, trimmed',
        { serviceUrl: ' https://smba.example.test/emea/ ' },
        'https://smba.example.test/emea/',
      ],
      ['no service address', {}, null],
      ['a blank service address', { serviceUrl: '   ' }, null],
      ['a service address that is not a string', { serviceUrl: 42 }, null],
    ])('delegates a Teams decision with %s', async (_label, address, expected) => {
      vi.mocked(
        workflowApprovalProviderDecisionService.recordProviderApprovalDecision
      ).mockResolvedValueOnce({ ok: true, duplicate: false } as never)

      const res = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/provider-decision`)
        .set('Authorization', `Bearer ${issueProviderDecisionControlToken()}`)
        .send({
          decision: 'approve',
          providerIdentity: {
            medium: 'teams',
            providerUserId: '29:sender',
            providerWorkspaceId: 'tenant-1',
            providerChannelId: 'conversation-1',
            providerEventId: 'teams:tenant-1:conversation-1:42',
            ...address,
          },
        })

      expect(res.status).toBe(200)
      const calls = vi.mocked(
        workflowApprovalProviderDecisionService.recordProviderApprovalDecision
      ).mock.calls
      expect(calls).toHaveLength(1)
      expect(calls[0]![0].serviceUrl).toBe(expected)
    })

    it('requires stable provider channel identity before delegating provider decisions', async () => {
      const token = issueProviderDecisionControlToken()

      const res = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/provider-decision`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          decision: 'approve',
          providerIdentity: {
            medium: 'telegram',
            providerUserId: '123456',
            providerEventId: 'telegram:tg-chat-1:42',
          },
        })

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('provider channel identity is required')
      expect(
        workflowApprovalProviderDecisionService.recordProviderApprovalDecision
      ).not.toHaveBeenCalled()
    })

    it('rejects oversized provider identity parts before delegating provider decisions', async () => {
      const token = issueProviderDecisionControlToken()
      const oversized = 'x'.repeat(257)

      const res = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/provider-decision`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          decision: 'approve',
          providerIdentity: {
            medium: 'telegram',
            providerUserId: '123456',
            providerChannelId: oversized,
            providerEventId: `telegram:${oversized}:42`,
          },
        })

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('provider identity exceeds maximum length')
      expect(
        workflowApprovalProviderDecisionService.recordProviderApprovalDecision
      ).not.toHaveBeenCalled()
    })
  })

  describe('POST /api/v1/workflow-approval-mediums/resolve', () => {
    it('requires the narrow workflow:approval:resolve mcp-host control scope', async () => {
      const token = issueProviderDecisionControlToken(['workflow:approval:decide'])

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${token}`)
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

      expect(res.status).toBe(403)
      expect(res.body.error).toBe('insufficient_scope')
      expect(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).not.toHaveBeenCalled()
    })

    it('returns the bound Clerum user id for verified Telegram provider identity', async () => {
      const token = issueResolveControlToken()
      vi.mocked(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).mockResolvedValueOnce({
        id: 'medium-account-1',
        userId: '00000000-0000-4000-8000-000000000001',
        medium: 'telegram',
        providerUserId: '123456',
        providerWorkspaceId: null,
        providerChannelId: 'tg-chat-1',
        disabledAt: null,
      })

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${token}`)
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

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ userId: '00000000-0000-4000-8000-000000000001' })
      expect(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          medium: 'telegram',
          providerUserId: '123456',
          providerWorkspaceId: null,
          providerChannelId: 'tg-chat-1',
          providerTarget: expect.objectContaining({
            hostRef: 'agent-a',
            communicationChannelName: 'agent-a-telegram',
          }),
        }),
        undefined,
        null,
        // Account lookup remains identity-only; current channel binding and access
        // are enforced immediately afterward against providerTarget.
        { channelBinding: 'identity-only' }
      )
    })

    it('rejects a verified Telegram identity after current channel access is removed', async () => {
      const token = issueResolveControlToken()
      vi.mocked(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).mockResolvedValueOnce({
        id: 'medium-account-1',
        userId: '00000000-0000-4000-8000-000000000001',
        medium: 'telegram',
        providerUserId: '123456',
        providerWorkspaceId: null,
        providerChannelId: 'tg-chat-1',
        disabledAt: null,
      })
      vi.mocked(
        workflowApprovalMediumTelegramVerificationService.readTelegramCommunicationChannelAccess
      ).mockResolvedValueOnce({ allowed: false, accessRefusal: 'agent_missing' })

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${token}`)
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

      expect(res.status).toBe(403)
      expect(res.body.error).toBe('communication_channel_access_denied')
    })

    it('answers 500 when the Slack channel access check cannot read the channel', async () => {
      const token = issueResolveControlToken()
      vi.mocked(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).mockResolvedValueOnce({
        id: 'medium-account-1',
        userId: '00000000-0000-4000-8000-000000000001',
        medium: 'slack',
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'D123',
        communicationChannelRef: 'channels/agent-a-slack',
        disabledAt: null,
      } as never)
      // The real Slack access check runs here; only its channel read fails.
      gateway.failGetResource(
        'communicationchannels',
        Object.assign(new Error('HTTP-Code: 503 Message: service unavailable'), { code: 503 })
      )
      const channelRead = vi.spyOn(gateway, 'getResource')

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${token}`)
        .send({
          providerIdentity: {
            medium: 'slack',
            providerUserId: 'U123',
            providerWorkspaceId: 'T123',
            providerChannelId: 'D123',
            providerTarget: {
              hostRef: 'agent-a',
              communicationChannelNamespace: 'channels',
              communicationChannelName: 'agent-a-slack',
            },
          },
        })

      expect(
        channelRead.mock.calls.filter(([plural]) => plural === 'communicationchannels')
      ).toHaveLength(1)
      expect(res.status).toBe(500)
    })

    it('requires stable Slack workspace identity', async () => {
      const token = issueResolveControlToken()

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${token}`)
        .send({
          providerIdentity: {
            medium: 'slack',
            providerUserId: 'U123',
            providerChannelId: 'C123',
          },
        })

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('slack workspace identity is required')
      expect(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).not.toHaveBeenCalled()
    })

    it.each(['Telegram', ' telegram '])(
      'runs the Telegram channel checks for a non-canonical medium spelling (%s)',
      async medium => {
        const token = issueResolveControlToken()
        vi.mocked(
          workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
        ).mockResolvedValueOnce({
          id: 'medium-account-1',
          userId: '00000000-0000-4000-8000-000000000001',
          medium: 'telegram',
          providerUserId: '123456',
          providerWorkspaceId: null,
          providerChannelId: 'tg-chat-1',
          disabledAt: null,
        })
        vi.mocked(
          workflowApprovalMediumTelegramVerificationService.readTelegramCommunicationChannelAccess
        ).mockResolvedValue({ allowed: false, accessRefusal: 'agent_missing' })

        const res = await request(app)
          .post('/api/v1/workflow-approval-mediums/resolve')
          .set('Authorization', `Bearer ${token}`)
          .send({
            providerIdentity: {
              medium,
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

        expect(res.status).toBe(403)
        expect(res.body.error).toBe('communication_channel_access_denied')
        expect(
          workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
        ).toHaveBeenCalledWith(expect.objectContaining({ medium: 'telegram' }), undefined, null, {
          channelBinding: 'identity-only',
        })
        expect(
          workflowApprovalTelegramChannelGateService.verifyTelegramOperationalChannelBinding
        ).toHaveBeenCalledTimes(1)
        expect(
          workflowApprovalMediumTelegramVerificationService.readTelegramCommunicationChannelAccess
        ).toHaveBeenCalledTimes(1)
      }
    )

    it('runs the Slack sender checks for an upper-case slack medium', async () => {
      const token = issueResolveControlToken()
      vi.mocked(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).mockResolvedValueOnce({
        id: 'medium-account-2',
        userId: '00000000-0000-4000-8000-000000000002',
        medium: 'slack',
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C123',
        communicationChannelRef: 'channels/agent-a-slack',
        displayName: null,
        disabledAt: null,
      })

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${token}`)
        .send({
          providerIdentity: {
            medium: 'SLACK',
            providerUserId: 'U123',
            providerWorkspaceId: 'T123',
            providerChannelId: 'C123',
            providerTarget: {
              hostRef: 'agent-a',
              communicationChannelNamespace: 'channels',
              communicationChannelName: 'agent-a-slack',
            },
          },
        })

      expect(res.status).toBe(403)
      expect(res.body).toEqual({ error: 'communication_channel_access_denied' })
      expect(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).toHaveBeenCalledTimes(1)
      expect(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          medium: 'slack',
          providerUserId: 'U123',
          providerWorkspaceId: 'T123',
          providerChannelId: 'C123',
        }),
        undefined,
        expect.objectContaining({ column: 'provider_user_id' }),
        { channelBinding: 'identity-only' }
      )
    })

    it.each([
      [' SLACK ', 'slack workspace identity is required'],
      ['Teams', 'teams tenant identity is required'],
    ])(
      'rejects a non-canonical %s medium without a workspace or tenant before any lookup',
      async (medium, error) => {
        const token = issueResolveControlToken()

        const res = await request(app)
          .post('/api/v1/workflow-approval-mediums/resolve')
          .set('Authorization', `Bearer ${token}`)
          .send({
            providerIdentity: {
              medium,
              providerUserId: 'U123',
              providerChannelId: 'C123',
            },
          })

        expect(res.status).toBe(400)
        expect(res.body).toEqual({ error })
        expect(
          workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
        ).not.toHaveBeenCalled()
      }
    )

    it('keeps counting in process memory when the Postgres limiter cannot count, and answers 429 over the limit', async () => {
      // The db mock has no rateLimitPool, so every checkAndIncrement reports
      // backendAvailable:false, as it does when the limiter pool is saturated.
      const previousLimit = config.approvalRlRequestPerMin
      config.approvalRlRequestPerMin = 3
      try {
        const limitedApp = createApp(gateway as never)
        const token = issueResolveControlToken()
        const send = () =>
          request(limitedApp)
            .post('/api/v1/workflow-approval-mediums/resolve')
            .set('Authorization', `Bearer ${token}`)
            .send({ providerIdentity: { medium: 'telegram', providerUserId: '123456' } })

        const admitted = [await send(), await send(), await send()]
        const refused = await send()

        // Witness: the first three reached the handler's validation, each one
        // counted by the in-memory limiter.
        expect(admitted.map(r => r.status)).toEqual([400, 400, 400])
        expect(admitted.map(r => r.body.error)).toEqual(
          Array(3).fill('provider channel identity is required')
        )
        expect(admitted.map(r => r.headers['x-ratelimit-remaining'])).toEqual(['2', '1', '0'])
        expect(refused.status).toBe(429)
        expect(refused.body).toMatchObject({ error: 'Too Many Requests' })
        expect(refused.headers['retry-after']).toMatch(/^[1-9][0-9]*$/)
      } finally {
        config.approvalRlRequestPerMin = previousLimit
      }
    })

    it('requires stable provider channel identity', async () => {
      const token = issueResolveControlToken()

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${token}`)
        .send({
          providerIdentity: {
            medium: 'telegram',
            providerUserId: '123456',
          },
        })

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('provider channel identity is required')
      expect(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).not.toHaveBeenCalled()
    })

    it('rejects oversized provider identity parts before resolving medium accounts', async () => {
      const token = issueResolveControlToken()

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${token}`)
        .send({
          providerIdentity: {
            medium: 'telegram',
            providerUserId: '123456',
            providerChannelId: 'x'.repeat(257),
          },
        })

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('provider identity exceeds maximum length')
      expect(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).not.toHaveBeenCalled()
    })

    it('accepts an absent providerDirectoryUserId and rejects a non-GUID before resolving', async () => {
      const token = issueResolveControlToken()
      const mixed = 'A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C6D'

      const invalid = await request(app)
        .post('/api/v1/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${token}`)
        .send({
          providerIdentity: {
            medium: 'teams',
            providerUserId: 'teams-user-1',
            providerWorkspaceId: 'tenant-1',
            providerDirectoryUserId: 'not-a-guid',
            providerChannelId: 'conversation-1',
            providerTarget: {
              hostRef: 'agent-a',
              communicationChannelNamespace: 'channels',
              communicationChannelName: 'agent-a-teams',
            },
          },
        })
      expect(invalid.status).toBe(400)
      expect(invalid.body.error).toBe('invalid_provider_directory_user_id')
      expect(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).not.toHaveBeenCalled()

      vi.mocked(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).mockResolvedValueOnce({
        id: 'medium-account-1',
        userId: '00000000-0000-4000-8000-000000000001',
        medium: 'telegram',
        providerUserId: '123456',
        providerWorkspaceId: null,
        providerChannelId: 'tg-chat-1',
        disabledAt: null,
      } as never)
      const mixedCase = await request(app)
        .post('/api/v1/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${token}`)
        .send({
          providerIdentity: {
            medium: 'telegram',
            providerUserId: '123456',
            providerDirectoryUserId: mixed,
            providerChannelId: 'tg-chat-1',
            providerChannelType: 'private',
            providerTarget: {
              hostRef: 'agent-a',
              communicationChannelNamespace: 'channels',
              communicationChannelName: 'agent-a-telegram',
            },
          },
        })
      expect(mixedCase.status).toBe(200)
      expect(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).toHaveBeenCalledWith(
        expect.objectContaining({ providerDirectoryUserId: mixed }),
        undefined,
        null,
        { channelBinding: 'identity-only' }
      )
    })

    it('does not leak unknown provider identities', async () => {
      const token = issueResolveControlToken()
      vi.mocked(
        workflowApprovalMediumOperationalIdentityService.findVerifiedOperationalMediumAccount
      ).mockResolvedValueOnce(null)

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/resolve')
        .set('Authorization', `Bearer ${token}`)
        .send({
          providerIdentity: {
            medium: 'telegram',
            providerUserId: 'unknown-user',
            providerChannelId: 'tg-chat-1',
            providerTarget: {
              hostRef: 'agent-a',
              communicationChannelNamespace: 'channels',
              communicationChannelName: 'agent-a-telegram',
            },
          },
        })

      expect(res.status).toBe(404)
      expect(res.body.error).toBe('medium_account_not_found')
    })
  })

  describe('GET /api/v1/workflow-approvals/:id/status', () => {
    it('rejects malformed approval ids before hitting the service', async () => {
      const { accessToken } = issueTestTokens()
      const res = await request(app)
        .get('/api/v1/workflow-approvals/not-a-uuid/status')
        .set('Authorization', `Bearer ${accessToken}`)

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('Invalid approval id format')
      expect(userApprovalRequestService.getStatus).not.toHaveBeenCalled()
    })

    it('returns 404 for unknown approval', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.getStatus).mockResolvedValueOnce(null)
      const res = await request(app)
        .get(`/api/v1/workflow-approvals/${APPROVAL_ID}/status`)
        .set('Authorization', `Bearer ${accessToken}`)
      expect(res.status).toBe(404)
    })

    it('returns 404 when approval binding is missing before status lookup', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.getApprovalRecipeBinding).mockResolvedValueOnce(null)

      const res = await request(app)
        .get(`/api/v1/workflow-approvals/${APPROVAL_ID}/status`)
        .set('Authorization', `Bearer ${accessToken}`)

      expect(res.status).toBe(404)
      expect(userApprovalRequestService.getStatus).not.toHaveBeenCalled()
    })

    it('returns 403 when approval binding does not match token claims', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.getApprovalRecipeBinding).mockResolvedValueOnce({
        recipeNamespace: 'other-ns',
        recipeName: 'other-recipe',
      })

      const res = await request(app)
        .get(`/api/v1/workflow-approvals/${APPROVAL_ID}/status`)
        .set('Authorization', `Bearer ${accessToken}`)

      expect(res.status).toBe(403)
      expect(res.body.error).toBe('binding_mismatch')
      expect(userApprovalRequestService.getStatus).not.toHaveBeenCalled()
    })

    it('returns approval status', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.getStatus).mockResolvedValueOnce({
        id: 'test-id',
        status: 'pending',
        expiresAt: '2026-01-01T00:00:00Z',
        decisionMaker: null,
      } as never)
      const res = await request(app)
        .get(`/api/v1/workflow-approvals/${APPROVAL_ID}/status`)
        .set('Authorization', `Bearer ${accessToken}`)
      expect(res.status).toBe(200)
      expect(res.body.status).toBe('pending')
      expect(res.body.expiresAt).toBe('2026-01-01T00:00:00Z')
      expect(res.body.decisionMaker).toBeNull()
    })

    it('lets a shared mcp-host poll status when the approval trigger caller matches the host', async () => {
      const accessToken = issueSharedHostToken()
      vi.mocked(userApprovalRequestService.getApprovalRecipeBinding).mockResolvedValueOnce({
        recipeNamespace: SANDBOX_NS,
        recipeName: RECIPE,
        triggerNamespace: SANDBOX_NS,
        triggerName: RECIPE,
        triggerCaller: SHARED_HOST,
      })
      vi.mocked(userApprovalRequestService.getStatus).mockResolvedValueOnce({
        id: 'test-id',
        status: 'approved',
        expiresAt: '2026-01-01T00:00:00Z',
        decisionMaker: null,
      } as never)

      const res = await request(app)
        .get(`/api/v1/workflow-approvals/${APPROVAL_ID}/status`)
        .set('Authorization', `Bearer ${accessToken}`)

      expect(res.status).toBe(200)
      expect(userApprovalRequestService.getStatus).toHaveBeenCalledWith(
        APPROVAL_ID,
        SANDBOX_NS,
        RECIPE
      )
    })
  })

  describe('POST /api/v1/workflow-approvals/:id/cancel', () => {
    it('rejects malformed approval ids before hitting the service', async () => {
      const { accessToken } = issueTestTokens()
      const res = await request(app)
        .post('/api/v1/workflow-approvals/not-a-uuid/cancel')
        .set('Authorization', `Bearer ${accessToken}`)

      expect(res.status).toBe(400)
      expect(res.body.error).toBe('Invalid approval id format')
      expect(userApprovalRequestService.cancelRequest).not.toHaveBeenCalled()
    })

    it('returns 404 for unknown approval', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.cancelRequest).mockResolvedValueOnce({
        ok: false,
        error: 'not_found',
      })
      const res = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/cancel`)
        .set('Authorization', `Bearer ${accessToken}`)
      expect(res.status).toBe(404)
    })

    it('returns 404 when approval binding is missing before cancel', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.getApprovalRecipeBinding).mockResolvedValueOnce(null)

      const res = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/cancel`)
        .set('Authorization', `Bearer ${accessToken}`)

      expect(res.status).toBe(404)
      expect(userApprovalRequestService.cancelRequest).not.toHaveBeenCalled()
    })

    it('returns 403 when cancel binding does not match token claims', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.getApprovalRecipeBinding).mockResolvedValueOnce({
        recipeNamespace: 'other-ns',
        recipeName: 'other-recipe',
      })

      const res = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/cancel`)
        .set('Authorization', `Bearer ${accessToken}`)

      expect(res.status).toBe(403)
      expect(res.body.error).toBe('binding_mismatch')
      expect(userApprovalRequestService.cancelRequest).not.toHaveBeenCalled()
    })

    it('returns 409 when cancel fails because the request is no longer pending', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.cancelRequest).mockResolvedValueOnce({
        ok: false,
        error: 'not_pending',
      })

      const res = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/cancel`)
        .set('Authorization', `Bearer ${accessToken}`)

      expect(res.status).toBe(409)
      expect(res.body.error).toBe('not_pending')
    })

    it('cancels successfully', async () => {
      const { accessToken } = issueTestTokens()
      vi.mocked(userApprovalRequestService.cancelRequest).mockResolvedValueOnce({ ok: true })
      const res = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/cancel`)
        .set('Authorization', `Bearer ${accessToken}`)
      expect(res.status).toBe(200)
      expect(res.body.status).toBe('cancelled')
    })

    it('lets a shared mcp-host cancel when the approval trigger caller matches the host', async () => {
      const accessToken = issueSharedHostToken()
      vi.mocked(userApprovalRequestService.getApprovalRecipeBinding).mockResolvedValueOnce({
        recipeNamespace: SANDBOX_NS,
        recipeName: RECIPE,
        triggerNamespace: SANDBOX_NS,
        triggerName: RECIPE,
        triggerCaller: SHARED_HOST,
      })
      vi.mocked(userApprovalRequestService.cancelRequest).mockResolvedValueOnce({ ok: true })

      const res = await request(app)
        .post(`/api/v1/workflow-approvals/${APPROVAL_ID}/cancel`)
        .set('Authorization', `Bearer ${accessToken}`)

      expect(res.status).toBe(200)
      expect(userApprovalRequestService.cancelRequest).toHaveBeenCalledWith(
        APPROVAL_ID,
        SANDBOX_NS,
        RECIPE,
        expect.objectContaining({ cancelledBy: SHARED_HOST })
      )
    })
  })

  describe('POST /api/v1/workflow-approvals/pending/resolve', () => {
    const providerIdentity = {
      medium: 'telegram',
      providerUserId: '123456',
      providerChannelId: 'telegram-chat-1',
    }

    it('resolves one pending provider approval for the mcp-host caller', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      vi.mocked(
        notificationDeliveryQueueService.resolvePendingWorkflowApprovalDelivery
      ).mockResolvedValueOnce({
        status: 'found',
        approvalRequestId: APPROVAL_ID,
      })

      const res = await request(app)
        .post('/api/v1/workflow-approvals/pending/resolve')
        .set('Authorization', `Bearer ${auth}`)
        .send({ recipeName: RECIPE, providerIdentity })

      expect(res.status).toBe(200)
      expect(res.body.approvalRequestId).toBe(APPROVAL_ID)
      expect(
        notificationDeliveryQueueService.resolvePendingWorkflowApprovalDelivery
      ).toHaveBeenCalledWith({
        medium: 'telegram',
        providerUserId: '123456',
        providerWorkspaceId: null,
        providerChannelId: 'telegram-chat-1',
        hostRef: SANDBOX_CALLER,
        recipeName: RECIPE,
      })
    })

    it('passes a non-canonical medium spelling to pending resolution in lower case', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      vi.mocked(
        notificationDeliveryQueueService.resolvePendingWorkflowApprovalDelivery
      ).mockResolvedValueOnce({
        status: 'found',
        approvalRequestId: APPROVAL_ID,
      })

      const res = await request(app)
        .post('/api/v1/workflow-approvals/pending/resolve')
        .set('Authorization', `Bearer ${auth}`)
        .send({ recipeName: RECIPE, providerIdentity: { ...providerIdentity, medium: 'Telegram' } })

      expect(res.status).toBe(200)
      expect(res.body.approvalRequestId).toBe(APPROVAL_ID)
      expect(
        notificationDeliveryQueueService.resolvePendingWorkflowApprovalDelivery
      ).toHaveBeenCalledWith({
        medium: 'telegram',
        providerUserId: '123456',
        providerWorkspaceId: null,
        providerChannelId: 'telegram-chat-1',
        hostRef: SANDBOX_CALLER,
        recipeName: RECIPE,
      })
    })

    it('accepts an absent providerDirectoryUserId on pending search and rejects a non-GUID with 400', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      const invalid = await request(app)
        .post('/api/v1/workflow-approvals/pending/resolve')
        .set('Authorization', `Bearer ${auth}`)
        .send({
          recipeName: RECIPE,
          providerIdentity: { ...providerIdentity, providerDirectoryUserId: 'not-a-guid' },
        })
      expect(invalid.status).toBe(400)
      expect(invalid.body.error).toBe('invalid_provider_directory_user_id')
      expect(
        notificationDeliveryQueueService.resolvePendingWorkflowApprovalDelivery
      ).not.toHaveBeenCalled()

      vi.mocked(
        notificationDeliveryQueueService.resolvePendingWorkflowApprovalDelivery
      ).mockResolvedValueOnce({ status: 'not_found' })
      const absent = await request(app)
        .post('/api/v1/workflow-approvals/pending/resolve')
        .set('Authorization', `Bearer ${auth}`)
        .send({ recipeName: RECIPE, providerIdentity })
      expect(absent.status).toBe(404)
      expect(
        notificationDeliveryQueueService.resolvePendingWorkflowApprovalDelivery
      ).toHaveBeenCalledWith(
        expect.not.objectContaining({ providerDirectoryUserId: expect.anything() })
      )
    })

    it('preserves ambiguity instead of selecting the latest pending approval', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      vi.mocked(
        notificationDeliveryQueueService.resolvePendingWorkflowApprovalDelivery
      ).mockResolvedValueOnce({
        status: 'ambiguous',
      })

      const res = await request(app)
        .post('/api/v1/workflow-approvals/pending/resolve')
        .set('Authorization', `Bearer ${auth}`)
        .send({ recipeName: RECIPE, providerIdentity })

      expect(res.status).toBe(409)
      expect(res.body.error).toBe('pending_workflow_approval_ambiguous')
    })
  })

  describe('mcp-host workflow approval notification delivery routes', () => {
    it('refuses a Slack claim for a CommunicationChannel the caller Host does not own, before the service', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      const getResourceSpy = vi.spyOn(gateway, 'getResource')

      const res = await request(app)
        .get('/api/v1/workflow-approval-notifications/deliveries')
        .set('Authorization', `Bearer ${auth}`)
        .query({
          medium: 'slack',
          providerWorkspaceId: 'T0FIXTURE',
          communicationChannelRef: 'channels/cc-a',
          limit: '10',
        })

      expect(res.status).toBe(403)
      expect(res.body).toEqual({ error: 'communication_channel_access_denied' })
      expect(getResourceSpy).toHaveBeenCalledWith('communicationchannels', 'cc-a', 'channels')
      expect(notificationDeliveryQueueService.claimNotificationDeliveries).not.toHaveBeenCalled()
    })

    describe('owner of the polled CommunicationChannel', () => {
      const CHANNEL_NS = 'channels'
      const OTHER_CALLER_RECIPE = 'other-caller-recipe'

      function ownerToken() {
        return issueProviderDecisionControlToken(['workflow:approval:resolve'])
      }

      function otherHostToken() {
        return mcpHostJwt.issueMcpHostControlJwt(
          SANDBOX_NS,
          OTHER_CALLER_RECIPE,
          [`${SANDBOX_NS}/${OTHER_CALLER_RECIPE}`],
          { scopes: ['workflow:approval:resolve'] }
        ).token
      }

      async function createChannel(name: string, hostRef: string) {
        await gateway.createResource(
          'communicationchannels',
          { metadata: { name }, spec: { hostRef } },
          CHANNEL_NS
        )
      }

      function slackClaim(token: string, communicationChannelRef: string) {
        return request(app)
          .get('/api/v1/workflow-approval-notifications/deliveries')
          .set('Authorization', `Bearer ${token}`)
          .query({
            medium: 'slack',
            providerWorkspaceId: 'T0FIXTURE',
            communicationChannelRef,
            limit: '10',
          })
      }

      function channelReads(spy: { mock: { calls: unknown[][] } }): number {
        return spy.mock.calls.filter(call => call[0] === 'communicationchannels').length
      }

      /** Moves the monotonic clock the route reads; `Date` and timers are untouched. */
      function shiftMonotonicClock() {
        const realNow = performance.now.bind(performance)
        let offset = 0
        const spy = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + offset)
        return {
          advance(ms: number) {
            offset += ms
          },
          restore() {
            spy.mockRestore()
          },
        }
      }

      beforeEach(() => {
        vi.mocked(notificationDeliveryQueueService.claimNotificationDeliveries).mockResolvedValue(
          []
        )
      })

      it('the Slack claim reads the channel owner once inside 30 seconds', async () => {
        await createChannel('cc-a', SANDBOX_CALLER)
        const read = vi.spyOn(gateway, 'getResource')

        const first = await slackClaim(ownerToken(), `${CHANNEL_NS}/cc-a`)
        const second = await slackClaim(ownerToken(), `${CHANNEL_NS}/cc-a`)
        const telegram = await request(app)
          .get('/api/v1/workflow-approval-notifications/deliveries')
          .set('Authorization', `Bearer ${ownerToken()}`)
          .query({ medium: 'telegram', providerChannelId: ['telegram-chat-1'], limit: '10' })

        expect(first.status).toBe(200)
        expect(second.status).toBe(200)
        expect(telegram.status).toBe(200)
        expect(channelReads(read)).toBe(1)
        expect(read).toHaveBeenCalledWith('communicationchannels', 'cc-a', CHANNEL_NS)
        expect(notificationDeliveryQueueService.claimNotificationDeliveries).toHaveBeenCalledTimes(
          3
        )
      })

      it('the owner is read again after 30 seconds', async () => {
        await createChannel('cc-a', SANDBOX_CALLER)
        const read = vi.spyOn(gateway, 'getResource')
        const clock = shiftMonotonicClock()
        try {
          const first = await slackClaim(ownerToken(), `${CHANNEL_NS}/cc-a`)
          expect(first.status).toBe(200)
          expect(channelReads(read)).toBe(1)

          clock.advance(29_000)
          const inside = await slackClaim(ownerToken(), `${CHANNEL_NS}/cc-a`)
          expect(inside.status).toBe(200)
          expect(channelReads(read)).toBe(1)

          clock.advance(1_000)
          const after = await slackClaim(ownerToken(), `${CHANNEL_NS}/cc-a`)
          expect(after.status).toBe(200)
          expect(channelReads(read)).toBe(2)
        } finally {
          clock.restore()
        }
      })

      it('a claim by another Host, for a missing channel or a malformed ref is refused, and the next such claim reads again', async () => {
        await createChannel('cc-a', SANDBOX_CALLER)
        const read = vi.spyOn(gateway, 'getResource')

        // Witness: the owner's claim passes and stores the owner.
        const owner = await slackClaim(ownerToken(), `${CHANNEL_NS}/cc-a`)
        expect(owner.status).toBe(200)
        expect(channelReads(read)).toBe(1)

        // Another Host is refused from a live read every time.
        for (const expectedReads of [2, 3]) {
          const other = await slackClaim(otherHostToken(), `${CHANNEL_NS}/cc-a`)
          expect(other.status).toBe(403)
          expect(other.body).toEqual({ error: 'communication_channel_access_denied' })
          expect(channelReads(read)).toBe(expectedReads)
        }

        // A missing channel is refused and remembered as nothing: once it is
        // created for the caller, the next claim reads it and passes.
        for (const expectedReads of [4, 5]) {
          const missing = await slackClaim(ownerToken(), `${CHANNEL_NS}/cc-missing`)
          expect(missing.status).toBe(403)
          expect(missing.body).toEqual({ error: 'communication_channel_access_denied' })
          expect(channelReads(read)).toBe(expectedReads)
        }
        await createChannel('cc-missing', SANDBOX_CALLER)
        const created = await slackClaim(ownerToken(), `${CHANNEL_NS}/cc-missing`)
        expect(created.status).toBe(200)
        expect(channelReads(read)).toBe(6)

        // A malformed ref is refused with no read, each time.
        for (let i = 0; i < 2; i += 1) {
          const malformed = await slackClaim(ownerToken(), `${CHANNEL_NS} /cc-a`)
          expect(malformed.status).toBe(403)
          expect(malformed.body).toEqual({ error: 'communication_channel_access_denied' })
          expect(channelReads(read)).toBe(6)
        }

        expect(notificationDeliveryQueueService.claimNotificationDeliveries).toHaveBeenCalledTimes(
          2
        )
      })

      it('a failed owner read answers 500 and stores nothing', async () => {
        await createChannel('cc-a', SANDBOX_CALLER)
        const read = vi.spyOn(gateway, 'getResource')
        gateway.failGetResource('communicationchannels', { statusCode: 503 })

        const failed = await slackClaim(ownerToken(), `${CHANNEL_NS}/cc-a`)
        expect(failed.status).toBe(500)
        expect(channelReads(read)).toBe(1)
        expect(notificationDeliveryQueueService.claimNotificationDeliveries).not.toHaveBeenCalled()

        const next = await slackClaim(ownerToken(), `${CHANNEL_NS}/cc-a`)
        expect(next.status).toBe(200)
        expect(channelReads(read)).toBe(2)
        expect(notificationDeliveryQueueService.claimNotificationDeliveries).toHaveBeenCalledTimes(
          1
        )
      })
    })

    it('claims notification deliveries for the mcp-host caller using workflow-control JWT', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      const getResourceSpy = vi.spyOn(gateway, 'getResource')
      vi.mocked(notificationDeliveryQueueService.claimNotificationDeliveries).mockResolvedValueOnce(
        [
          {
            id: '00000000-0000-0000-0000-000000000222',
            medium: 'telegram',
            providerUserId: '123456',
            providerChannelId: 'telegram-chat-1',
            providerWorkspaceId: null,
            attempts: 1,
            eventType: 'approval.updated',
            payload: {
              approvalRequestId: APPROVAL_ID,
              recipeNamespace: SANDBOX_NS,
              recipeName: RECIPE,
              status: 'cancelled',
            },
          },
        ]
      )

      const res = await request(app)
        .get('/api/v1/workflow-approval-notifications/deliveries')
        .set('Authorization', `Bearer ${auth}`)
        .query({
          medium: 'telegram',
          providerChannelId: ['telegram-chat-1'],
          limit: '10',
        })

      expect(res.status).toBe(200)
      expect(res.body.deliveries).toHaveLength(1)
      expect(notificationDeliveryQueueService.claimNotificationDeliveries).toHaveBeenCalledWith({
        medium: 'telegram',
        providerChannelIds: ['telegram-chat-1'],
        providerWorkspaceId: null,
        communicationChannelRef: null,
        hostRef: SANDBOX_CALLER,
        limit: '10',
        adapter: null,
      })
      expect(getResourceSpy).not.toHaveBeenCalled()
    })

    it('acknowledges and fails notification deliveries for the mcp-host caller', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      vi.mocked(
        notificationDeliveryQueueService.acknowledgeNotificationDelivery
      ).mockResolvedValueOnce(true)
      vi.mocked(notificationDeliveryQueueService.failNotificationDelivery).mockResolvedValueOnce(
        true
      )

      const body = {
        medium: 'telegram',
        providerUserId: '123456',
        providerChannelId: 'telegram-chat-1',
      }
      const ack = await request(app)
        .post(
          '/api/v1/workflow-approval-notifications/deliveries/00000000-0000-0000-0000-000000000222/ack'
        )
        .set('Authorization', `Bearer ${auth}`)
        .send(body)
      const fail = await request(app)
        .post(
          '/api/v1/workflow-approval-notifications/deliveries/00000000-0000-0000-0000-000000000333/fail'
        )
        .set('Authorization', `Bearer ${auth}`)
        .send(body)

      expect(ack.status).toBe(204)
      expect(fail.status).toBe(204)
      expect(notificationDeliveryQueueService.acknowledgeNotificationDelivery).toHaveBeenCalledWith(
        {
          id: '00000000-0000-0000-0000-000000000222',
          medium: 'telegram',
          providerUserId: '123456',
          providerChannelId: 'telegram-chat-1',
          providerWorkspaceId: null,
          hostRef: SANDBOX_CALLER,
          ownsCommunicationChannel: expect.any(Function),
          adapter: null,
        }
      )
      expect(notificationDeliveryQueueService.failNotificationDelivery).toHaveBeenCalledWith({
        id: '00000000-0000-0000-0000-000000000333',
        medium: 'telegram',
        providerUserId: '123456',
        providerChannelId: 'telegram-chat-1',
        providerWorkspaceId: null,
        hostRef: SANDBOX_CALLER,
        ownsCommunicationChannel: expect.any(Function),
        adapter: null,
      })
    })
  })

  describe('POST /api/v1/workflow-approval-mediums/telegram/challenges/confirm-provider-event', () => {
    const telegramSenderKeys: string[] = []
    // Set by a test that counts its sender key with the real limiter.
    let realTelegramSenderLimiter = false

    beforeEach(() => {
      telegramSenderKeys.length = 0
      realTelegramSenderLimiter = false
      const actualCount = vi.mocked(rateLimiterService.checkAndIncrement).getMockImplementation()
      vi.mocked(rateLimiterService.checkAndIncrement).mockImplementation(
        async (key, max, ...rest) => {
          if (realTelegramSenderLimiter || !key.startsWith('telegram-code-confirm:')) {
            return actualCount!(key, max, ...rest)
          }
          telegramSenderKeys.push(key)
          return {
            allowed: true,
            count: 1,
            remaining: max - 1,
            resetMs: Date.now() + 60_000,
            windowStartMs: Date.now(),
            backendAvailable: true,
          }
        }
      )
    })

    it('confirms Telegram provider-event challenges with the mcp-host workflow-control JWT', async () => {
      // The confirm service is mocked: this test pins the arguments the route passes it.
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      vi.mocked(
        workflowApprovalMediumTelegramProviderEventService.confirmTelegramProviderEventChallenge
      ).mockResolvedValueOnce({
        ok: true,
        accountId: 'account-1',
        userEmail: 'user@example.com',
      })

      const providerTarget = {
        hostRef: SHARED_HOST,
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'groupevenfire',
      }
      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/telegram/challenges/confirm-provider-event')
        .set('Authorization', `Bearer ${auth}`)
        .send({
          code: '123456',
          providerUserId: '123456',
          providerChannelId: '123456',
          providerChannelType: 'private',
          providerTarget,
        })

      expect(res.status).toBe(200)
      expect(res.body).toEqual({
        ok: true,
        accountId: 'account-1',
        userEmail: 'user@example.com',
      })
      expect(
        workflowApprovalMediumTelegramProviderEventService.confirmTelegramProviderEventChallenge
      ).toHaveBeenCalledWith({
        gateway,
        callerHostRefs: [SANDBOX_CALLER],
        code: '123456',
        providerUserId: '123456',
        providerChannelId: '123456',
        providerChannelType: 'private',
        providerChannelTitle: null,
        providerChannelHandle: null,
        providerTarget,
      })
      expect(telegramSenderKeys).toEqual([`telegram-code-confirm:${SANDBOX_CALLER}:123456`])
    })

    it('answers 503 rate_limit_unavailable when the sender limiter cannot count', async () => {
      realTelegramSenderLimiter = true
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/telegram/challenges/confirm-provider-event')
        .set('Authorization', `Bearer ${auth}`)
        .send({
          code: '123456',
          providerUserId: '123456',
          providerChannelId: '123456',
          providerChannelType: 'private',
          providerTarget: {
            hostRef: SHARED_HOST,
            communicationChannelNamespace: 'channels',
            communicationChannelName: 'groupevenfire',
          },
        })

      expect(res.status).toBe(503)
      expect(res.body).toMatchObject({ error: 'rate_limit_unavailable' })
      // Witness: the sender limiter ran before the Host limiter.
      const keys = vi.mocked(rateLimiterService.checkAndIncrement).mock.calls.map(call => call[0])
      expect(keys).toContain(`telegram-code-confirm:${SANDBOX_CALLER}:123456`)
      expect(keys).not.toContain(`code-confirm-host:${SANDBOX_CALLER}`)
      expect(
        workflowApprovalMediumTelegramProviderEventService.confirmTelegramProviderEventChallenge
      ).not.toHaveBeenCalled()
    })
  })

  describe('POST /api/v1/workflow-approval-mediums/link-sessions/confirm', () => {
    const confirmSenderKeys: string[] = []

    beforeEach(async () => {
      confirmSenderKeys.length = 0
      const actualCount = vi.mocked(rateLimiterService.checkAndIncrement).getMockImplementation()
      vi.mocked(rateLimiterService.checkAndIncrement).mockImplementation(
        async (key, max, ...rest) => {
          if (!key.startsWith('link-session-confirm:')) return actualCount!(key, max, ...rest)
          confirmSenderKeys.push(key)
          return {
            allowed: true,
            count: 1,
            remaining: max - 1,
            resetMs: Date.now() + 60_000,
            windowStartMs: Date.now(),
            backendAvailable: true,
          }
        }
      )
      for (const name of ['cc-a', 'teams-a']) {
        await gateway.createResource(
          'communicationchannels',
          { metadata: { name }, spec: { hostRef: SANDBOX_CALLER } },
          'channels'
        )
      }
    })

    const slackBody = {
      nonce: '123456',
      medium: 'slack',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'D123',
      communicationChannelRef: 'channels/cc-a',
    }

    it('returns 409 when the provider identity is already bound to another user', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      vi.mocked(
        workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
      ).mockResolvedValueOnce({ ok: false, error: 'medium_identity_already_bound' })

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/link-sessions/confirm')
        .set('Authorization', `Bearer ${auth}`)
        .send(slackBody)

      expect(res.status).toBe(409)
      expect(res.body).toEqual({ ok: false, error: 'medium_identity_already_bound' })
    })

    it('answers 400 telegram_target_required to a Telegram body before any session read', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/link-sessions/confirm')
        .set('Authorization', `Bearer ${auth}`)
        .send({
          nonce: '123456',
          medium: 'telegram',
          providerUserId: '123456',
          providerChannelId: '123456',
        })

      expect(res.status).toBe(400)
      expect(res.body).toEqual({ ok: false, error: 'telegram_target_required' })
      expect(
        workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
      ).not.toHaveBeenCalled()

      // Witness: a Slack body on the same route reaches the confirm.
      vi.mocked(
        workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
      ).mockResolvedValueOnce({ ok: false, error: 'link_session_not_found' })
      await request(app)
        .post('/api/v1/workflow-approval-mediums/link-sessions/confirm')
        .set('Authorization', `Bearer ${auth}`)
        .send(slackBody)
      expect(
        workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
      ).toHaveBeenCalledTimes(1)
    })

    it('answers 400 invalid_communication_channel_ref to a ref that is not exactly namespace/name and reads no channel', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      const channelReads = vi.spyOn(gateway, 'getResource')
      const communicationChannelReads = () =>
        channelReads.mock.calls.filter(([plural]) => plural === 'communicationchannels')

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/link-sessions/confirm')
        .set('Authorization', `Bearer ${auth}`)
        .send({ ...slackBody, communicationChannelRef: 'channels/cc-a/extra' })

      expect(res.status).toBe(400)
      expect(res.body).toEqual({ ok: false, error: 'invalid_communication_channel_ref' })
      expect(communicationChannelReads()).toEqual([])
      expect(
        workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
      ).not.toHaveBeenCalled()
      expect(confirmSenderKeys).toEqual([])

      // Witness: the same body with `channels/cc-a` reads the channel and reaches the confirm.
      vi.mocked(
        workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
      ).mockResolvedValueOnce({ ok: false, error: 'link_session_not_found' })
      await request(app)
        .post('/api/v1/workflow-approval-mediums/link-sessions/confirm')
        .set('Authorization', `Bearer ${auth}`)
        .send(slackBody)
      expect(communicationChannelReads()).toEqual([['communicationchannels', 'cc-a', 'channels']])
      expect(confirmSenderKeys).toEqual([
        `link-session-confirm:${SANDBOX_CALLER}:slack:channels/cc-a:U123`,
      ])
      expect(
        workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
      ).toHaveBeenCalledTimes(1)
    })

    it.each([
      {
        expectedStatus: 403,
        expectedBody: {
          error: 'communicationchannels "cc-a" is forbidden',
          correlationId: expect.any(String),
        },
        makeError: () =>
          new ApiException(
            403,
            'Forbidden',
            {
              kind: 'Status',
              apiVersion: 'v1',
              status: 'Failure',
              message: 'communicationchannels "cc-a" is forbidden',
              reason: 'Forbidden',
              code: 403,
            },
            { 'content-type': 'application/json' }
          ),
      },
      {
        expectedStatus: 500,
        expectedBody: expect.objectContaining({ error: 'Internal Server Error' }),
        makeError: () =>
          new ApiException(
            500,
            'Internal Server Error',
            {
              kind: 'Status',
              apiVersion: 'v1',
              status: 'Failure',
              message: 'etcdserver: request timed out',
              reason: 'InternalError',
              code: 500,
            },
            { 'content-type': 'application/json' }
          ),
      },
      {
        expectedStatus: 500,
        expectedBody: expect.objectContaining({ error: 'Internal Server Error' }),
        makeError: () => new Error('Namespace not allowed: channels'),
      },
    ])(
      'answers the error of a failed owner read by its class after counting the sender',
      async ({ expectedStatus, expectedBody, makeError }) => {
        const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
        const senderKey = `link-session-confirm:${SANDBOX_CALLER}:slack:channels/cc-a:U123`
        const hostKey = `code-confirm-host:${SANDBOX_CALLER}`
        const getResource = vi.spyOn(gateway, 'getResource')
        gateway.failGetResource('communicationchannels', makeError())

        const res = await request(app)
          .post('/api/v1/workflow-approval-mediums/link-sessions/confirm')
          .set('Authorization', `Bearer ${auth}`)
          .send(slackBody)

        expect(res.status).toBe(expectedStatus)
        expect(res.body).toEqual(expectedBody)
        expect(confirmSenderKeys).toEqual([senderKey])
        const checkedKeys = vi
          .mocked(rateLimiterService.checkAndIncrement)
          .mock.calls.map(call => call[0])
        expect(checkedKeys.filter(key => key === hostKey)).toHaveLength(1)
        const senderPosition = checkedKeys.indexOf(senderKey)
        const hostPosition = checkedKeys.indexOf(hostKey)
        expect(senderPosition).toBeGreaterThanOrEqual(0)
        expect(hostPosition).toBeGreaterThan(senderPosition)
        expect(
          getResource.mock.calls.filter(([plural]) => plural === 'communicationchannels')
        ).toEqual([['communicationchannels', 'cc-a', 'channels']])
        expect(
          workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
        ).not.toHaveBeenCalled()
      }
    )

    it('passes the reader channel ref to channel-scoped link-session confirmation', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      vi.mocked(
        workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
      ).mockResolvedValueOnce({ ok: true, account: { id: 'a1' } as never })

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/link-sessions/confirm')
        .set('Authorization', `Bearer ${auth}`)
        .send(slackBody)

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ ok: true, account: { id: 'a1' } })
      expect(
        workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          identity: expect.objectContaining({
            medium: 'slack',
            providerUserId: 'U123',
            providerWorkspaceId: 'T123',
            providerChannelId: 'D123',
            communicationChannelRef: 'channels/cc-a',
          }),
        })
      )
      // The sender's attempts are counted per channel.
      expect(confirmSenderKeys).toEqual([
        `link-session-confirm:${SANDBOX_CALLER}:slack:channels/cc-a:U123`,
      ])
    })

    it('links a Teams conversation without a thread reply choice', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      const target = {
        channelNamespace: 'channels',
        channelName: 'teams-a',
        providerWorkspaceId: 'tenant-1',
      }
      vi.mocked(
        workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
      ).mockResolvedValueOnce({
        ok: true,
        account: {
          id: 'account-1',
          userId: 'user-1',
          providerUserId: 'teams-user-1',
          providerWorkspaceId: 'tenant-1',
          providerChannelId: 'conversation-1',
        } as never,
        replyInThreads: false,
      } as never)
      vi.mocked(
        workflowApprovalMediumTeamsVerificationService.resolveTeamsCommunicationChannelTarget
      ).mockResolvedValueOnce(target as never)

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/link-sessions/confirm')
        .set('Authorization', `Bearer ${auth}`)
        .send({
          nonce: '123456',
          medium: 'teams',
          providerUserId: 'teams-user-1',
          providerWorkspaceId: 'tenant-1',
          providerDirectoryUserId: '00000000-0000-4000-8000-0000000000a1',
          providerChannelId: 'conversation-1',
          providerChannelType: 'channel',
          providerChannelTitle: 'General',
          providerTeamId: 'team-1',
          providerTeamsChannelId: 'channel-1',
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
          communicationChannelRef: 'channels/teams-a',
          replyInThreads: false,
        })

      expect(res.status).toBe(200)
      expect(res.body).toEqual({ ok: true, account: expect.objectContaining({ id: 'account-1' }) })
      expect(res.body).not.toHaveProperty('replyInThreads')
      const associationCalls = vi.mocked(
        workflowApprovalMediumTeamsVerificationService.addTeamsTargetAssociation
      ).mock.calls
      expect(associationCalls).toHaveLength(1)
      expect(associationCalls[0]?.[1]).toEqual(target)
      expect(associationCalls[0]?.[2]).toMatchObject({
        userId: 'user-1',
        providerChannelId: 'conversation-1',
      })
      // The stored thread reply choice of an existing entry is kept.
      expect(associationCalls[0]?.[2]).not.toHaveProperty('replyInThreads')
    })

    it('answers a repeated Teams confirmation the same when nothing is left to store', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      const { addTeamsTargetAssociation } = await vi.importActual<
        typeof workflowApprovalMediumTeamsVerificationService
      >('../src/services/workflowApprovalMediumTeamsVerificationService.js')
      // The channel `teams-a` comes from this describe's beforeEach.
      const stored = () => gateway.getResource('communicationchannels', 'teams-a', 'channels')
      const tenantId = '21e08d37-8d53-4144-87cb-557b8298aed3'
      await gateway.mutateResource(
        'communicationchannels',
        'teams-a',
        current => ({
          spec: {
            ...current.spec,
            access: { mode: 'members', users: ['user-1'], teams: [] },
            credentialsSecretRef: { name: 'cc-teams-a-credentials' },
            teamsSettings: {
              appName: 'Release bot',
              appId: '41e08d37-8d53-4144-87cb-557b8298aed3',
              tenantId,
            },
          },
        }),
        'channels'
      )
      const mutateResource = vi.spyOn(gateway, 'mutateResource')

      const confirm = async () => {
        vi.mocked(
          workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
        ).mockResolvedValueOnce({
          ok: true,
          account: {
            id: 'account-1',
            userId: 'user-1',
            providerUserId: 'teams-user-1',
            providerWorkspaceId: tenantId,
            providerChannelId: 'conversation-1',
          } as never,
        })
        vi.mocked(
          workflowApprovalMediumTeamsVerificationService.resolveTeamsCommunicationChannelTarget
        ).mockResolvedValueOnce({
          agentName: SANDBOX_CALLER,
          channelNamespace: 'channels',
          channelName: 'teams-a',
          providerWorkspaceId: tenantId,
        } as never)
        vi.mocked(
          workflowApprovalMediumTeamsVerificationService.addTeamsTargetAssociation
        ).mockImplementationOnce((...args) =>
          withPersonHoldingAgent(SANDBOX_CALLER, () => addTeamsTargetAssociation(...args))
        )
        return request(app)
          .post('/api/v1/workflow-approval-mediums/link-sessions/confirm')
          .set('Authorization', `Bearer ${auth}`)
          .send({
            nonce: '123456',
            medium: 'teams',
            providerUserId: 'teams-user-1',
            providerWorkspaceId: tenantId,
            providerDirectoryUserId: '00000000-0000-4000-8000-0000000000a1',
            providerChannelId: 'conversation-1',
            providerChannelType: 'channel',
            providerChannelTitle: 'General',
            communicationChannelRef: 'channels/teams-a',
          })
      }

      const first = await confirm()
      const afterFirst = await stored()
      const second = await confirm()

      expect(first.status).toBe(200)
      expect(first.body).toMatchObject({ ok: true, account: { id: 'account-1' } })
      expect(first.body).not.toHaveProperty('replyInThreads')
      expect(afterFirst).toMatchObject({
        spec: { teams: [{ channelId: 'conversation-1', userIds: ['teams-user-1'] }] },
      })
      expect(second.status).toBe(200)
      expect(second.body).toEqual(first.body)
      // Witness: the second confirmation reached the channel. The gateway stores a
      // new object on every write, so the same object means it wrote nothing.
      expect(mutateResource).toHaveBeenCalledTimes(2)
      expect(await stored()).toBe(afterFirst)
    })

    it('rejects a non-GUID providerDirectoryUserId with 400, requires the Teams object id with 409, and passes mixed case unchanged', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      const mixed = 'A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C6D'
      const teamsBody = {
        nonce: '123456',
        medium: 'teams',
        providerUserId: 'teams-user-1',
        providerWorkspaceId: 'tenant-1',
        providerChannelId: 'conversation-1',
        providerChannelType: 'channel',
        communicationChannelRef: 'channels/teams-a',
      }

      const invalid = await request(app)
        .post('/api/v1/workflow-approval-mediums/link-sessions/confirm')
        .set('Authorization', `Bearer ${auth}`)
        .send({ ...slackBody, providerDirectoryUserId: 'not-a-guid' })
      expect(invalid.status).toBe(400)
      expect(invalid.body).toEqual({ ok: false, error: 'invalid_provider_directory_user_id' })

      const missing = await request(app)
        .post('/api/v1/workflow-approval-mediums/link-sessions/confirm')
        .set('Authorization', `Bearer ${auth}`)
        .send(teamsBody)
      expect(missing.status).toBe(409)
      expect(missing.body).toEqual({ ok: false, error: 'teams_directory_id_missing' })
      expect(
        workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
      ).not.toHaveBeenCalled()

      const target = {
        channelNamespace: 'channels',
        channelName: 'teams-a',
        providerWorkspaceId: 'tenant-1',
      }
      vi.mocked(
        workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
      ).mockResolvedValueOnce({
        ok: true,
        account: {
          id: 'account-1',
          userId: 'user-1',
          providerUserId: 'teams-user-1',
          providerWorkspaceId: 'tenant-1',
          providerChannelId: 'conversation-1',
        } as never,
      })
      vi.mocked(
        workflowApprovalMediumTeamsVerificationService.resolveTeamsCommunicationChannelTarget
      ).mockResolvedValue(target as never)
      const mixedCase = await request(app)
        .post('/api/v1/workflow-approval-mediums/link-sessions/confirm')
        .set('Authorization', `Bearer ${auth}`)
        .send({ ...teamsBody, providerDirectoryUserId: mixed })
      expect(mixedCase.status).toBe(200)
      expect(
        workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          identity: expect.objectContaining({ providerDirectoryUserId: mixed }),
        })
      )
    })

    it('returns 409 when the link-session workspace does not match the reader identity', async () => {
      const auth = issueProviderDecisionControlToken(['workflow:approval:resolve'])
      vi.mocked(
        workflowApprovalMediumLinkSessionService.confirmMediumLinkSessionFromReader
      ).mockResolvedValueOnce({ ok: false, error: 'link_session_workspace_mismatch' })

      const res = await request(app)
        .post('/api/v1/workflow-approval-mediums/link-sessions/confirm')
        .set('Authorization', `Bearer ${auth}`)
        .send({ ...slackBody, providerWorkspaceId: 'T999' })

      expect(res.status).toBe(409)
      expect(res.body).toEqual({ ok: false, error: 'link_session_workspace_mismatch' })
    })
  })
})

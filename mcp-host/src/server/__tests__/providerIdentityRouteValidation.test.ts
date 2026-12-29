import { describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import { submitProviderWorkflowApprovalDecision } from '../../workflow/providerWorkflowApprovalDecisionClient'
import {
  handleProviderMessageAuthorizationRoute,
  handleProviderWorkflowApprovalDecisionRoute,
  handleProviderWorkflowApprovalResolveRoute,
  handleProviderWorkflowResultRequestRoute,
  handleWorkflowApprovalMediumEnrollmentRoute,
} from '../routes'
import { makeHandlers } from './testHelpers'

const OBJECT_ID = '3f6a7c1e-2b4d-4f8a-9c0e-1a2b3c4d5e6f'
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const APPROVAL_ID = '00000000-0000-4000-8000-000000000123'

function makeRes() {
  const captured: { statusCode?: number; jsonBody?: unknown } = {}
  const res = {
    writeHead: vi.fn().mockImplementation((status: number) => {
      captured.statusCode = status
      return res
    }),
    end: vi.fn().mockImplementation((body?: string) => {
      if (typeof body === 'string') captured.jsonBody = JSON.parse(body)
      return res
    }),
  } as unknown as Response
  return { captured, res }
}

function req(body: Record<string, unknown>): Request {
  return { body, params: {}, query: {}, headers: {} } as unknown as Request
}

function teamsIdentity(fields: Record<string, unknown> = {}) {
  return {
    medium: 'teams',
    providerUserId: 'fixture-sender',
    providerWorkspaceId: 'fixture-tenant',
    providerChannelId: '19:fixture-channel@thread.tacv2',
    providerEventId: 'teams:fixture-event',
    ...fields,
  }
}

describe('Host provider-identity routes carry and validate providerDirectoryUserId', () => {
  it('authorization route refuses a non-GUID object id and passes a GUID and the address through', async () => {
    const handler = vi.fn(async () => ({ authorized: true }))
    const refused = makeRes()
    await handleProviderMessageAuthorizationRoute(
      req({ providerIdentity: teamsIdentity({ providerDirectoryUserId: 'not-a-guid' }) }),
      refused.res,
      makeHandlers({ providerMessageAuthorizationHandler: handler }) as never
    )
    expect(refused.captured.statusCode).toBe(400)
    expect(handler).not.toHaveBeenCalled()

    const accepted = makeRes()
    await handleProviderMessageAuthorizationRoute(
      req({
        providerIdentity: teamsIdentity({
          providerDirectoryUserId: OBJECT_ID,
          serviceUrl: SERVICE_URL,
        }),
      }),
      accepted.res,
      makeHandlers({ providerMessageAuthorizationHandler: handler }) as never
    )
    expect(accepted.captured.statusCode).toBe(200)
    expect(handler).toHaveBeenCalledWith({
      providerIdentity: expect.objectContaining({
        providerDirectoryUserId: OBJECT_ID,
        serviceUrl: SERVICE_URL,
      }),
    })
  })

  it('decision route refuses a non-GUID object id and passes a GUID through', async () => {
    const handler = vi.fn(async () => ({ success: true }))
    const refused = makeRes()
    await handleProviderWorkflowApprovalDecisionRoute(
      req({
        approvalRequestId: APPROVAL_ID,
        decision: 'approve',
        providerIdentity: teamsIdentity({ providerDirectoryUserId: 'fixture-not-a-guid' }),
      }),
      refused.res,
      makeHandlers({ providerWorkflowApprovalDecisionHandler: handler }) as never
    )
    expect(refused.captured.statusCode).toBe(400)
    expect(handler).not.toHaveBeenCalled()

    const accepted = makeRes()
    await handleProviderWorkflowApprovalDecisionRoute(
      req({
        approvalRequestId: APPROVAL_ID,
        decision: 'approve',
        providerIdentity: teamsIdentity({ providerDirectoryUserId: OBJECT_ID }),
      }),
      accepted.res,
      makeHandlers({ providerWorkflowApprovalDecisionHandler: handler }) as never
    )
    expect(accepted.captured.statusCode).toBe(200)
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        providerIdentity: expect.objectContaining({ providerDirectoryUserId: OBJECT_ID }),
      })
    )
  })

  it('a Teams decision reaches control-api with the service address the reader sent', async () => {
    const providerIdentity = teamsIdentity({
      providerDirectoryUserId: OBJECT_ID,
      serviceUrl: SERVICE_URL,
    })
    const fetchFake = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response(JSON.stringify({ success: true }), { status: 200 })
    )
    type Decision = Parameters<typeof submitProviderWorkflowApprovalDecision>[0]
    const { captured, res } = makeRes()

    await handleProviderWorkflowApprovalDecisionRoute(
      req({ approvalRequestId: APPROVAL_ID, decision: 'approve', providerIdentity }),
      res,
      makeHandlers({
        providerWorkflowApprovalDecisionHandler: (decision: Decision) =>
          submitProviderWorkflowApprovalDecision(
            decision,
            {
              accessToken: 'fixture-access',
              refreshToken: 'fixture-refresh',
              baseUrl: 'http://control-api.example.test',
              hostRef: 'mcp-host/fixture',
              recipeNamespace: 'mcp-host',
              recipeName: 'fixture',
              mcpHostControlToken: 'fixture-control',
            },
            fetchFake as unknown as typeof fetch
          ),
      }) as never
    )

    expect(captured.statusCode).toBe(200)
    expect(fetchFake).toHaveBeenCalledTimes(1)
    const [url, init] = fetchFake.mock.calls[0]!
    expect(url).toBe(
      `http://control-api.example.test/api/v1/workflow-approvals/${APPROVAL_ID}/provider-decision`
    )
    expect(JSON.parse(String(init.body))).toEqual({ decision: 'approve', providerIdentity })
  })

  it('resolve route refuses a non-GUID object id and passes a GUID through', async () => {
    const handler = vi.fn(async () => ({
      status: 'found' as const,
      approvalRequestId: APPROVAL_ID,
    }))
    const refused = makeRes()
    await handleProviderWorkflowApprovalResolveRoute(
      req({
        recipeName: 'fixture-recipe',
        providerIdentity: teamsIdentity({ providerDirectoryUserId: '' }),
      }),
      refused.res,
      makeHandlers({ providerWorkflowApprovalResolveHandler: handler }) as never
    )
    expect(refused.captured.statusCode).toBe(400)
    expect(handler).not.toHaveBeenCalled()

    const accepted = makeRes()
    await handleProviderWorkflowApprovalResolveRoute(
      req({
        recipeName: 'fixture-recipe',
        providerIdentity: teamsIdentity({ providerDirectoryUserId: OBJECT_ID }),
      }),
      accepted.res,
      makeHandlers({ providerWorkflowApprovalResolveHandler: handler }) as never
    )
    expect(accepted.captured.statusCode).toBe(200)
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        providerIdentity: expect.objectContaining({ providerDirectoryUserId: OBJECT_ID }),
      })
    )
  })

  it('workflow result route refuses a non-GUID object id and passes a GUID through', async () => {
    const handler = vi.fn(async () => ({ success: true, status: 'completed' as const }))
    const body = (providerDirectoryUserId: string) => ({
      workflowName: 'fixture-workflow',
      providerIdentity: teamsIdentity({
        providerDirectoryUserId,
        serviceUrl: SERVICE_URL,
      }),
      source: {
        channelType: 'teams',
        channelId: '19:fixture-channel@thread.tacv2',
        sender: 'fixture-sender',
        messageId: 'activity-fixture-1',
        timestamp: '2026-12-16T10:00:00.000Z',
      },
    })
    const refused = makeRes()
    await handleProviderWorkflowResultRequestRoute(
      req(body('fixture-not-a-guid')),
      refused.res,
      makeHandlers({ providerWorkflowResultRequestHandler: handler }) as never
    )
    expect(refused.captured.statusCode).toBe(400)
    expect(handler).not.toHaveBeenCalled()

    const accepted = makeRes()
    await handleProviderWorkflowResultRequestRoute(
      req(body(OBJECT_ID)),
      accepted.res,
      makeHandlers({ providerWorkflowResultRequestHandler: handler }) as never
    )
    expect(accepted.captured.statusCode).toBe(200)
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        providerIdentity: expect.objectContaining({
          providerDirectoryUserId: OBJECT_ID,
          serviceUrl: SERVICE_URL,
        }),
      }),
      undefined
    )
  })

  it('enrollment confirm route refuses a non-GUID object id and forwards a GUID', async () => {
    const handler = vi.fn(async () => ({ ok: true }))
    const body = (providerDirectoryUserId: string) => ({
      nonce: 'fixture-nonce',
      medium: 'teams',
      providerUserId: 'fixture-sender',
      providerDirectoryUserId,
      providerWorkspaceId: 'fixture-tenant',
      providerChannelId: '19:fixture-channel@thread.tacv2',
      providerChannelType: 'channel',
      serviceUrl: SERVICE_URL,
      communicationChannelRef: 'channels/teams-fixture',
    })
    const refused = makeRes()
    await handleWorkflowApprovalMediumEnrollmentRoute(
      req(body('fixture-not-a-guid')),
      refused.res,
      makeHandlers({ workflowApprovalMediumEnrollmentHandler: handler }) as never
    )
    expect(refused.captured.statusCode).toBe(400)
    expect(handler).not.toHaveBeenCalled()

    const accepted = makeRes()
    await handleWorkflowApprovalMediumEnrollmentRoute(
      req(body(OBJECT_ID)),
      accepted.res,
      makeHandlers({ workflowApprovalMediumEnrollmentHandler: handler }) as never
    )
    expect(accepted.captured.statusCode).toBe(200)
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        providerDirectoryUserId: OBJECT_ID,
        serviceUrl: SERVICE_URL,
      })
    )
  })

  it('enrollment confirm route forwards a body without an object id without the field', async () => {
    const handler = vi.fn(async () => ({ ok: true }))
    const absent = makeRes()
    await handleWorkflowApprovalMediumEnrollmentRoute(
      req({
        nonce: 'fixture-nonce',
        medium: 'teams',
        providerUserId: 'fixture-sender',
        providerWorkspaceId: 'fixture-tenant',
        providerChannelId: '19:fixture-channel@thread.tacv2',
        providerChannelType: 'channel',
        serviceUrl: SERVICE_URL,
        communicationChannelRef: 'channels/teams-fixture',
      }),
      absent.res,
      makeHandlers({ workflowApprovalMediumEnrollmentHandler: handler }) as never
    )
    // The route reached the confirm handler with the rest of the identity.
    expect(absent.captured.statusCode).toBe(200)
    expect(handler).toHaveBeenCalledTimes(1)
    const forwarded = (handler.mock.calls[0] as unknown[])[0] as Record<string, unknown>
    expect(forwarded).toMatchObject({
      medium: 'teams',
      providerUserId: 'fixture-sender',
      serviceUrl: SERVICE_URL,
    })
    expect(forwarded).not.toHaveProperty('providerDirectoryUserId')
  })
})

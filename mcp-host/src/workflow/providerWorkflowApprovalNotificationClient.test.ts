/**
 * X23 claim contract, mcp-host half: the body channel-reader's coordinator
 * posts for a claim group goes through the real claim route
 * (`handleWorkflowApprovalNotificationClaimRoute`) and the real client
 * (`claimProviderWorkflowApprovalNotifications`) to the control-api URL.
 * A Slack group claims by its CommunicationChannel ref in one workspace and
 * sends no conversation; Telegram and Teams groups send their conversations.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Response as ExpressResponse, Request } from 'express'
import { makeHandlers } from '../server/__tests__/testHelpers'
import { handleWorkflowApprovalNotificationClaimRoute } from '../server/routes'
import type { WorkflowApprovalNotificationClaim } from '../server/types'
import { claimProviderWorkflowApprovalNotifications } from './providerWorkflowApprovalNotificationClient'
import type { McpHostRuntimeAuth } from './userApprovalRequester'

const CONTROL_API_BASE = 'http://control-api.test'

function runtimeAuth(): McpHostRuntimeAuth {
  return {
    accessToken: 'runtime-access-fixture',
    refreshToken: 'runtime-refresh-fixture',
    baseUrl: CONTROL_API_BASE,
    hostRef: 'agent-a',
    recipeNamespace: 'sandbox-recipes',
    recipeName: 'source-recipe',
    mcpHostControlToken: 'workflow-control-fixture',
  }
}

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
  } as unknown as ExpressResponse
  return { captured, res }
}

/** Runs one claim body through the route and the client; returns the URL fetched. */
async function claimThroughRoute(body: Record<string, unknown>) {
  const fetchImpl = vi.fn(
    async () => new Response(JSON.stringify({ deliveries: [] }), { status: 200 })
  ) as unknown as typeof fetch & ReturnType<typeof vi.fn>
  const claimHandler = vi.fn((input: WorkflowApprovalNotificationClaim) =>
    claimProviderWorkflowApprovalNotifications(input, runtimeAuth(), fetchImpl)
  )
  const out = makeRes()
  await handleWorkflowApprovalNotificationClaimRoute(
    { body, params: {}, query: {}, headers: {} } as unknown as Request,
    out.res,
    makeHandlers({ workflowApprovalNotificationClaimHandler: claimHandler }) as never
  )
  const urls = (fetchImpl as ReturnType<typeof vi.fn>).mock.calls.map(call => String(call[0]))
  return { status: out.captured.statusCode, body: out.captured.jsonBody, claimHandler, urls }
}

describe('workflow approval notification claim (X23)', () => {
  it('claims a Slack group by communicationChannelRef and workspace, with no providerChannelId', async () => {
    // The body WorkflowApprovalCoordinator.pollNotifications posts for a Slack CC.
    const result = await claimThroughRoute({
      medium: 'slack',
      providerChannelIds: [],
      providerWorkspaceId: 'T123',
      communicationChannelRef: 'channels/slack-a',
      hostRef: 'agent-a',
      limit: 10,
    })

    expect(result.status).toBe(200)
    expect(result.claimHandler).toHaveBeenCalledTimes(1)
    expect(result.urls).toHaveLength(1)
    const url = new URL(result.urls[0])
    expect(`${url.origin}${url.pathname}`).toBe(
      `${CONTROL_API_BASE}/api/v1/workflow-approval-notifications/deliveries`
    )
    expect(url.searchParams.get('medium')).toBe('slack')
    expect(url.searchParams.get('limit')).toBe('10')
    expect(url.searchParams.get('communicationChannelRef')).toBe('channels/slack-a')
    expect(url.searchParams.get('providerWorkspaceId')).toBe('T123')
    expect(url.searchParams.getAll('providerChannelId')).toEqual([])
  })

  it('ignores providerChannelIds on a Slack claim that names a communicationChannelRef', async () => {
    const result = await claimThroughRoute({
      medium: 'slack',
      providerChannelIds: ['C123'],
      providerWorkspaceId: 'T123',
      communicationChannelRef: 'channels/slack-a',
      hostRef: 'agent-a',
      limit: 10,
    })

    expect(result.status).toBe(200)
    expect(result.urls).toHaveLength(1)
    const url = new URL(result.urls[0])
    expect(url.searchParams.get('communicationChannelRef')).toBe('channels/slack-a')
    expect(url.searchParams.getAll('providerChannelId')).toEqual([])
  })

  it.each([
    [
      'no communicationChannelRef',
      { providerWorkspaceId: 'T123' },
      'communicationChannelRef is required',
    ],
    [
      'a ref without a name',
      { providerWorkspaceId: 'T123', communicationChannelRef: 'channels/' },
      'communicationChannelRef is required',
    ],
    [
      'a ref with three parts',
      { providerWorkspaceId: 'T123', communicationChannelRef: 'a/b/c' },
      'communicationChannelRef is required',
    ],
    [
      'no workspace',
      { communicationChannelRef: 'channels/slack-a' },
      'providerWorkspaceId is required',
    ],
  ])('refuses a Slack claim with %s', async (_label, fields, error) => {
    const result = await claimThroughRoute({
      medium: 'slack',
      providerChannelIds: ['C123'],
      hostRef: 'agent-a',
      limit: 10,
      ...fields,
    })

    // Witness: the route answered, with the refusal naming the missing field.
    expect(result.status).toBe(400)
    expect(JSON.stringify(result.body)).toContain(error)
    expect(result.claimHandler).not.toHaveBeenCalled()
    expect(result.urls).toEqual([])
  })

  it.each([
    ['teams', 'tenant-1', ['19:room-1@thread.tacv2', 'personal-1']],
    ['telegram', null, ['-100987']],
  ] as const)(
    'keeps the %s claim on providerChannelIds, with no ref',
    async (medium, workspace, channelIds) => {
      const result = await claimThroughRoute({
        medium,
        providerChannelIds: channelIds,
        ...(workspace ? { providerWorkspaceId: workspace } : {}),
        communicationChannelRef: 'channels/ignored',
        hostRef: 'agent-a',
        limit: 10,
      })

      expect(result.status).toBe(200)
      expect(result.urls).toHaveLength(1)
      const url = new URL(result.urls[0])
      expect(url.searchParams.get('medium')).toBe(medium)
      expect(url.searchParams.getAll('providerChannelId')).toEqual(channelIds)
      expect(url.searchParams.get('providerWorkspaceId')).toBe(workspace)
      expect(url.searchParams.has('communicationChannelRef')).toBe(false)
    }
  )

  it('fails loud when a Slack claim reaches the client without a ref', async () => {
    const fetchImpl = vi.fn()
    await expect(
      claimProviderWorkflowApprovalNotifications(
        {
          medium: 'slack',
          providerChannelIds: [],
          providerWorkspaceId: 'T123',
          hostRef: 'agent-a',
          limit: 10,
        },
        runtimeAuth(),
        fetchImpl as unknown as typeof fetch
      )
    ).rejects.toThrow('communicationChannelRef is required for a Slack claim')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

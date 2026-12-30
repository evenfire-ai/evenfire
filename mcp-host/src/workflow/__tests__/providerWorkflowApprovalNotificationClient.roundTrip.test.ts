/**
 * Slack delivery claim round trip, mcp-host hop. The body channel-reader
 * captured in tests/contracts/workflow-approval-claim-requests.json goes through
 * the real claim route (`handleWorkflowApprovalNotificationClaimRoute`) and the
 * real client (`claimProviderWorkflowApprovalNotifications`), wired as main.ts
 * wires them; the request sent to control-api must equal the captured
 * control-api request, which control-api replays against its claim route.
 *
 * The same file pins the provider binding the workflow trigger tool writes for
 * the Slack message the claim delivers for, so the control-api replay matches
 * the claim against the producer's own binding instead of a hand-built one.
 */
import { type Mock, afterEach, describe, expect, it, vi } from 'vitest'
import type { Response as ExpressResponse, Request } from 'express'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { WorkflowTriggerTool } from '../../core/tools/workflow'
import type { WorkflowCallerContext } from '../../core/tools/workflowShared'
import type { IncomingMessage } from '../../server'
import { makeHandlers } from '../../server/__tests__/testHelpers'
import { handleWorkflowApprovalNotificationClaimRoute } from '../../server/routes'
import type { WorkflowApprovalNotificationClaim } from '../../server/types'
import { claimProviderWorkflowApprovalNotifications } from '../providerWorkflowApprovalNotificationClient'
import { resolveProviderWorkflowCallerContext } from '../providerWorkflowCallerContextClient'
import { type McpHostRuntimeAuth, gateStep } from '../userApprovalRequester'
import { SLACK_CHANNEL_TOP_LEVEL_MESSAGE } from './fixtures/channelReaderReplyThreadPayloads'

vi.mock('../userApprovalRequester', async importOriginal => ({
  ...(await importOriginal<typeof import('../userApprovalRequester')>()),
  gateStep: vi.fn(),
}))

type ClaimContract = {
  slackChannelPoll: {
    providerBinding: Record<string, unknown>
    channelReaderClaim: { method: string; path: string; body: Record<string, unknown> }
    controlApiClaim: { method: string; path: string; search: string }
  }
}

const contract = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../../tests/contracts/workflow-approval-claim-requests.json'),
    'utf8'
  )
) as ClaimContract

const CONTROL_API_BASE = 'http://control-api.test'
const CONTROL_CREDENTIAL = 'workflow-control-fixture'

function runtimeAuth(): McpHostRuntimeAuth {
  return {
    accessToken: 'runtime-access-fixture',
    refreshToken: 'runtime-refresh-fixture',
    baseUrl: CONTROL_API_BASE,
    hostRef: 'test-host',
    recipeNamespace: 'sandbox-recipes',
    recipeName: 'source-recipe',
    mcpHostControlToken: CONTROL_CREDENTIAL,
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

describe('Slack delivery claim round trip: mcp-host request', () => {
  it('sends the captured control-api claim request for the captured channel-reader body', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ deliveries: [] }), { status: 200 })
    )
    // As main.ts wires it: the route's claim handler is the control-api client.
    const claimHandler = vi.fn((input: WorkflowApprovalNotificationClaim) =>
      claimProviderWorkflowApprovalNotifications(
        input,
        runtimeAuth(),
        fetchImpl as unknown as typeof fetch
      )
    )
    const out = makeRes()
    const { channelReaderClaim, controlApiClaim } = contract.slackChannelPoll
    expect(channelReaderClaim.method).toBe('POST')

    await handleWorkflowApprovalNotificationClaimRoute(
      {
        body: JSON.parse(JSON.stringify(channelReaderClaim.body)),
        params: {},
        query: {},
        headers: {},
      } as unknown as Request,
      out.res,
      makeHandlers({ workflowApprovalNotificationClaimHandler: claimHandler }) as never
    )

    // Witness: the route accepted the body and called the client once.
    expect(out.captured.statusCode).toBe(200)
    expect(out.captured.jsonBody).toEqual({ deliveries: [] })
    expect(claimHandler).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    const parsed = new URL(url)
    expect(parsed.origin).toBe(CONTROL_API_BASE)
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${CONTROL_CREDENTIAL}`
    )
    expect(init.body).toBeUndefined()

    const captured = {
      method: String(init.method),
      path: parsed.pathname,
      search: parsed.search,
    }
    expect(captured).toEqual(controlApiClaim)
  })
})

const mockedGateStep = vi.mocked(gateStep)
const fetchMock = vi.fn() as Mock
const USER_ID = '00000000-0000-4000-8000-000000000001'

function jwtWithSub(sub: string): string {
  const [recipeNamespace, recipeName] = sub.split('/')
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')
  const payload = Buffer.from(
    JSON.stringify({ sub, recipeNamespace, recipeName, hostRefs: [sub] })
  ).toString('base64url')
  return `${header}.${payload}.sig`
}

function getEnv(key: string): string | undefined {
  const token = jwtWithSub('sandbox-recipes/source-recipe')
  const values: Record<string, string> = {
    MCP_HOST_GATEWAY_URL: 'http://gateway.test',
    MCP_HOST_WORKFLOW_CONTROL_TOKEN: token,
    MCP_HOST_RUNTIME_ACCESS_TOKEN: token,
    MCP_HOST_RUNTIME_REFRESH_TOKEN: 'runtime-refresh-fixture',
    CLERUM_WORKFLOW_APPROVAL_RECIPE_NAMESPACE: 'sandbox-recipes',
    CLERUM_WORKFLOW_APPROVAL_RECIPE: 'source-recipe',
  }
  return values[key]
}

describe('Slack delivery claim round trip: provider binding', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    fetchMock.mockReset()
    mockedGateStep.mockReset()
  })

  it('writes the captured binding for the Slack message the claim delivers for', async () => {
    vi.stubGlobal('fetch', fetchMock)
    // Caller context lookup for the channel-reader message body.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ userId: USER_ID }),
    })
    const message = JSON.parse(JSON.stringify(SLACK_CHANNEL_TOP_LEVEL_MESSAGE)) as IncomingMessage
    const { callerContext: context } = await resolveProviderWorkflowCallerContext(
      message,
      { channelProfile: false },
      getEnv
    )
    if (!context) throw new Error('caller context was not resolved')

    mockedGateStep.mockResolvedValueOnce({
      approvalRequestId: '00000000-0000-4000-8000-000000000123',
      status: 'approved',
    })
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: 'unique',
          target: { kind: 'user', label: 'Personal', userId: USER_ID },
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          id: '9409e908-0000-4000-8000-000000000123',
          phase: 'Pending',
          triggeredAt: '2026-11-30T10:00:00.000Z',
        }),
      } as Response)
    const tool = new WorkflowTriggerTool({ getEnv, workflowCallerContext: context })
    const result = await tool.execute({ name: 'due-diligence', inputs: {} })

    expect(result.is_error).toBe(false)
    // Witness: the tool reached the approval gate once with its payload metadata.
    expect(mockedGateStep).toHaveBeenCalledTimes(1)
    const gateArgs = mockedGateStep.mock.calls[0][0] as {
      payloadMetadata: { workflowTrigger: { providerBinding?: unknown } }
    }
    expect(gateArgs.payloadMetadata.workflowTrigger.providerBinding).toEqual(
      contract.slackChannelPoll.providerBinding
    )
  })
})

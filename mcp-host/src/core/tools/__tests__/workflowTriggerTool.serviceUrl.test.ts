import { beforeEach, describe, expect, it, vi } from 'vitest'
import { gateStep } from '../../../workflow/userApprovalRequester'
import type { WorkflowCallerContext } from '../workflowShared'
import { WorkflowTriggerTool } from '../workflowTriggerTool'

vi.mock('../../../workflow/userApprovalRequester', () => ({
  gateStep: vi.fn(),
}))

const mockedGateStep = vi.mocked(gateStep)
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const USER_ID = '00000000-0000-4000-8000-000000000001'
const RUN_ID = '00000000-0000-4000-8000-000000000123'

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
    MCP_HOST_GATEWAY_URL: 'http://gateway:8092',
    MCP_HOST_WORKFLOW_CONTROL_TOKEN: token,
    MCP_HOST_RUNTIME_ACCESS_TOKEN: token,
    MCP_HOST_RUNTIME_REFRESH_TOKEN: 'fixture-runtime-refresh',
  }
  return values[key]
}

function context(serviceUrl?: string): WorkflowCallerContext {
  return {
    targetUserId: USER_ID,
    conversationId: '19:fixture-channel@thread.tacv2',
    originChannelType: 'teams',
    providerUserId: 'fixture-sender',
    providerWorkspaceId: 'fixture-tenant',
    providerChannelId: '19:fixture-channel@thread.tacv2',
    ...(serviceUrl ? { serviceUrl } : {}),
  }
}

describe('workflow_trigger providerBinding address (X14)', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    vi.clearAllMocks()
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    mockedGateStep.mockResolvedValueOnce({ approvalRequestId: RUN_ID, status: 'approved' })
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
        json: async () => ({ id: RUN_ID, phase: 'Pending' }),
      } as Response)
  })

  it('writes the Teams address into the trigger providerBinding when the turn has one', async () => {
    const tool = new WorkflowTriggerTool({
      getEnv,
      workflowCallerContext: context(SERVICE_URL),
    })

    const result = await tool.execute({ name: 'due-diligence', inputs: {} })

    expect(result.is_error).toBe(false)
    expect(mockedGateStep).toHaveBeenCalledTimes(1)
    const gateArgs = mockedGateStep.mock.calls[0]![0] as {
      payloadMetadata: { workflowTrigger: { providerBinding?: Record<string, unknown> } }
    }
    expect(gateArgs.payloadMetadata.workflowTrigger.providerBinding).toEqual({
      medium: 'teams',
      providerChannelId: '19:fixture-channel@thread.tacv2',
      providerWorkspaceId: 'fixture-tenant',
      serviceUrl: SERVICE_URL,
    })
  })

  it('leaves serviceUrl out of the providerBinding when the turn has no address', async () => {
    vi.clearAllMocks()
    mockedGateStep.mockResolvedValueOnce({ approvalRequestId: RUN_ID, status: 'approved' })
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
        json: async () => ({ id: RUN_ID, phase: 'Pending' }),
      } as Response)
    const tool = new WorkflowTriggerTool({ getEnv, workflowCallerContext: context() })

    const result = await tool.execute({ name: 'due-diligence', inputs: {} })

    expect(result.is_error).toBe(false)
    const gateArgs = mockedGateStep.mock.calls[0]![0] as {
      payloadMetadata: { workflowTrigger: { providerBinding?: Record<string, unknown> } }
    }
    expect(gateArgs.payloadMetadata.workflowTrigger.providerBinding).toEqual({
      medium: 'teams',
      providerChannelId: '19:fixture-channel@thread.tacv2',
      providerWorkspaceId: 'fixture-tenant',
    })
  })
})

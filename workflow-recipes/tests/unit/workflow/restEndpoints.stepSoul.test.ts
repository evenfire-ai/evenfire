/**
 * A step's `agent.soul` reaches mcp-host as `soulContent` on both model routes: WRC reads it
 * from the recipe, bounds its size, and refuses to configure when the recipe is missing.
 */
import { describe, expect, it, vi } from 'vitest'
import type * as k8s from '@kubernetes/client-node'
import {
  type AuthenticatedRequest,
  createWorkflowEndpointHandlers,
} from '../../../src/workflow/restEndpoints'

function claims(scopes: string[]): AuthenticatedRequest['tokenClaims'] {
  return {
    sub: 'coordinator',
    aud: 'clerum-wrc',
    recipeName: 'my-recipe',
    recipeNamespace: 'sandbox-recipes',
    scopes,
  }
}

const SDK_CLAIMS = claims(['model_injection_request', 'status_write', 'status_read'])
const CONFIGURE_CLAIMS = claims(['configure_model', 'status_write', 'status_read'])
const AGENT = { provider: 'openai', model: 'gpt-5.5' }
const REQUEST = { stepId: 'review', ...AGENT }

function recipeApi(steps: Array<Record<string, unknown>> | null): k8s.CustomObjectsApi {
  const getNamespacedCustomObject =
    steps === null
      ? vi.fn().mockRejectedValue({ code: 404 })
      : vi.fn().mockResolvedValue({
          metadata: { name: 'my-recipe', resourceVersion: '1' },
          spec: { steps },
          status: { workflowExecution: { phase: 'running', attempt: 1 }, steps: [] },
        })
  return { getNamespacedCustomObject } as unknown as k8s.CustomObjectsApi
}

function setup(steps: Array<Record<string, unknown>> | null) {
  const tokenFactory = {
    signWrcConfigureToken: vi.fn().mockResolvedValue('fake-wrc-configure-token'),
  }
  const modelConfigHandler = {
    handle: vi.fn().mockResolvedValue({ status: 202, body: { configured: true } }),
  }
  const handlers = createWorkflowEndpointHandlers(
    recipeApi(steps),
    'sandbox-recipes',
    tokenFactory as never
  )
  const sdk = () =>
    handlers.requestModelInjection('my-recipe', SDK_CLAIMS, REQUEST, modelConfigHandler as never)
  const configure = () =>
    handlers.configureModel('my-recipe', CONFIGURE_CLAIMS, REQUEST, modelConfigHandler as never)
  return { sdk, configure, tokenFactory, modelConfigHandler }
}

describe('step soul forwarding', () => {
  it('forwards the declared step soul as soulContent on the SDK injection route', async () => {
    const { sdk, modelConfigHandler } = setup([
      { id: 'triage', agent: { ...AGENT, soul: 'Triage soul' } },
      { id: 'review', agent: { ...AGENT, soul: 'Review soul' } },
    ])

    const result = await sdk()

    expect(result.status).toBe(202)
    expect(modelConfigHandler.handle).toHaveBeenCalledTimes(1)
    expect(modelConfigHandler.handle.mock.calls[0][0]).toStrictEqual({
      ...REQUEST,
      soulContent: 'Review soul',
    })
  })

  it('forwards the declared step soul on the configure-model route', async () => {
    const { configure, modelConfigHandler } = setup([
      { id: 'review', agent: { ...AGENT, soul: 'Review soul' } },
    ])

    const result = await configure()

    expect(result.status).toBe(202)
    expect(modelConfigHandler.handle).toHaveBeenCalledTimes(1)
    expect(modelConfigHandler.handle.mock.calls[0][0]).toStrictEqual({
      ...REQUEST,
      soulContent: 'Review soul',
    })
  })

  it('refuses a soul over 65,536 bytes of UTF-8 with 422 before signing, on both routes', async () => {
    // 32,769 characters and 65,537 bytes: the byte count decides.
    const oversized = 'é'.repeat(32_768) + 'a'
    expect(Buffer.byteLength(oversized, 'utf8')).toBe(65_537)

    for (const route of ['sdk', 'configure'] as const) {
      const flow = setup([{ id: 'review', agent: { ...AGENT, soul: oversized } }])

      const result = route === 'sdk' ? await flow.sdk() : await flow.configure()

      expect(result, route).toEqual({
        status: 422,
        body: { error: 'step soul exceeds 65536 bytes' },
      })
      expect(flow.tokenFactory.signWrcConfigureToken).not.toHaveBeenCalled()
      expect(flow.modelConfigHandler.handle).not.toHaveBeenCalled()
    }
  })

  it('returns 404 instead of configuring without the soul when the recipe is not found', async () => {
    const { configure, tokenFactory, modelConfigHandler } = setup(null)

    const result = await configure()

    expect(result).toEqual({ status: 404, body: { error: "Recipe 'my-recipe' not found" } })
    expect(tokenFactory.signWrcConfigureToken).not.toHaveBeenCalled()
    expect(modelConfigHandler.handle).not.toHaveBeenCalled()
  })
})

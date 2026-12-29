import { describe, expect, it } from 'vitest'
import { config } from '../src/config.js'
import { getWorkflowRuntimeReadiness } from '../src/services/workflows/workflowRecipeAccessService.js'
import { MockGateway } from './mockGateway.js'

/**
 * A workflow transport's readiness checks that the recipe's own Context
 * (`spec.contextRef` of the recipe, else its private `wf-<recipe>` Context)
 * allowlists the runtime MCP server. The McpServer CR is not consulted for the
 * Context: a server written before it stopped carrying one may still name a
 * different Context, and that stale value must not decide readiness.
 */

const NS = config.mcpServersNamespace
const RECIPE = 'digest'
const SERVER = 'wf-digest-transport'

async function arrange(serverExtraSpec: Record<string, unknown>) {
  const gateway = new MockGateway(NS)
  await gateway.createResource(
    'mcpservers',
    {
      metadata: { name: SERVER },
      spec: { managed: false, transport: { type: 'streamableHttp' }, ...serverExtraSpec },
      status: { conditions: [{ type: 'Ready', status: 'True' }] },
    },
    NS
  )
  await gateway.createResource(
    'contexts',
    {
      metadata: { name: `wf-${RECIPE}` },
      spec: { contextId: `wf-${RECIPE}`, mcpServers: [SERVER] },
    },
    NS
  )
  gateway.seedServiceEndpoints(SERVER, NS, 1)
  const recipe = {
    metadata: { name: RECIPE, namespace: 'sandbox-recipes' },
    spec: { workloads: [{ id: 'transport', transport: { type: 'streamableHttp' } }] },
    status: { phase: 'Active', workloadInstances: { transport: SERVER } },
  }
  return { gateway, recipe }
}

describe('workflow runtime readiness reads the recipe Context, not the McpServer one', () => {
  it('ready when the recipe Context allowlists the server', async () => {
    const { gateway, recipe } = await arrange({})
    expect(await getWorkflowRuntimeReadiness(gateway as never, recipe)).toEqual({ ready: true })
  })

  it('ready even when the McpServer CR still names another Context', async () => {
    const { gateway, recipe } = await arrange({ contextRef: 'some-other-context' })
    expect(await getWorkflowRuntimeReadiness(gateway as never, recipe)).toEqual({ ready: true })
  })

  it('names the plugin and the connector, never the Context, when access is not ready', async () => {
    const { gateway, recipe } = await arrange({})
    const spec = { ...recipe.spec, contextRef: 'internal-scope' }

    expect(await getWorkflowRuntimeReadiness(gateway as never, { ...recipe, spec })).toMatchObject({
      reason: 'context_missing',
      message: 'Connector access for plugin "digest" is not ready yet. Retry in a few moments.',
    })

    await gateway.createResource(
      'contexts',
      { metadata: { name: 'internal-scope' }, spec: { mcpServers: [] } },
      NS
    )
    expect(await getWorkflowRuntimeReadiness(gateway as never, { ...recipe, spec })).toMatchObject({
      reason: 'context_allowlist_missing',
      message:
        'Plugin "digest" does not have access to connector "wf-digest-transport" yet. Retry in a few moments.',
    })
  })

  it('does not ask to wait for the plugin when an active plugin has a connector that is not ready', async () => {
    const { gateway, recipe } = await arrange({})

    gateway.seedServiceEndpoints(SERVER, NS, 0)
    expect(await getWorkflowRuntimeReadiness(gateway as never, recipe)).toMatchObject({
      reason: 'service_endpoints_not_ready',
      message:
        'Connector "wf-digest-transport" of plugin "digest" has no ready endpoint yet. Retry in a few moments.',
    })

    const missingServer = { ...recipe.status, workloadInstances: { transport: 'wf-digest-gone' } }
    expect(
      await getWorkflowRuntimeReadiness(gateway as never, { ...recipe, status: missingServer })
    ).toMatchObject({
      reason: 'mcpserver_missing',
      message:
        'Plugin "digest" is still preparing connector "wf-digest-gone" for workload "transport". Retry in a few moments.',
    })

    const noInstance = { ...recipe.status, workloadInstances: {} }
    expect(
      await getWorkflowRuntimeReadiness(gateway as never, { ...recipe, status: noInstance })
    ).toMatchObject({
      reason: 'workload_instance_missing',
      message:
        'Plugin "digest" has not registered a connector for workload "transport" yet. Retry in a few moments.',
    })
  })
})

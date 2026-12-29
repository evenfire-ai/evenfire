/**
 * E2E: Tool Discovery — verify mcp-host discovers the tools of an McpServer that
 * its Context lists, through the context-mapper inventory.
 *
 * The suite owns its fixture: beforeAll creates a uniquely named mock McpServer,
 * appends it to Context context1, waits until the McpServer reports Ready=True
 * and the authenticated Host status lists it as connected, and afterAll removes
 * only that Context entry, proves context1 lists exactly what it listed before,
 * and deletes and confirms removal of the McpServer and its Secret.
 *
 * The LLM-backed message case is opt-in with E2E_RUN_TOOL_DISCOVERY_MESSAGE=1
 * and is not part of the default deterministic cluster suite run.
 */
import { afterAll, describe as baseDescribe, beforeAll, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import {
  DEFAULT_HOST_REF,
  getPodLogs,
  getStatus,
  getTaskResult,
  sendMessage,
  waitForIdle,
  waitForTasksProcessed,
} from '../helpers.js'
import {
  MCP_SERVERS_NAMESPACE,
  type McpServerResource,
  ROLLOUT_TIMEOUT_MS,
  ROTATION_CREDENTIAL_ENV_VAR,
  clusterDiagnostics,
  deleteMcpServerFixture,
  kubectl,
  kubectlApply,
  kubectlJson,
  localMcpServerYaml,
  randomSuffix,
  secretYaml,
  waitFor,
} from '../integration/mcpCredentialRotation.helpers.js'
import { issueRealRpcToken } from './runtimeAuth.js'

const RUN_TOOL_DISCOVERY_MESSAGE = /^(1|true|yes)$/i.test(
  process.env.E2E_RUN_TOOL_DISCOVERY_MESSAGE ?? ''
)
const describeOptIn = baseDescribe.skipIf(!RUN_TOOL_DISCOVERY_MESSAGE)

const CONTEXT_NAME = 'context1'
const SERVER_NAME = `e2e-tool-discovery-${randomSuffix()}`
const SECRET_NAME = `${SERVER_NAME}-credentials`
// Setup stays well below the 360 s hookTimeout (tests/e2e/vitest.config.ts).
// mcp-host re-reads its inventory every 30 s
// (deploy/overlays/minikube/configmaps/mcp-host-config.yaml).
const SETUP_BUDGET_MS = 180_000

let statusToken = ''
let originalServers: string[] = []
let created = false
let patched = false

function readContextServers(): string[] {
  const context = kubectlJson<{ spec?: { mcpServers?: unknown } }>(
    `get context ${CONTEXT_NAME} -n ${MCP_SERVERS_NAMESPACE}`
  )
  const servers = context.spec?.mcpServers
  if (!Array.isArray(servers) || !servers.every(name => typeof name === 'string')) {
    throw new Error(
      `Context ${CONTEXT_NAME} has no string list at spec.mcpServers: ${JSON.stringify(servers)}`
    )
  }
  return servers
}

function patchContext(ops: Array<Record<string, unknown>>): void {
  kubectl(
    `-n ${MCP_SERVERS_NAMESPACE} patch context ${CONTEXT_NAME} --type=json -p '${JSON.stringify(ops)}'`
  )
}

function remainingMs(deadline: number): number {
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    throw new Error(`tool-discovery setup for ${SERVER_NAME} exceeded ${SETUP_BUDGET_MS}ms`)
  }
  return remaining
}

async function waitForServerReady(deadline: number): Promise<void> {
  let lastStatus = 'no McpServer status read yet'
  await waitFor(
    `McpServer ${SERVER_NAME} Ready=True`,
    () => {
      const resource = kubectlJson<McpServerResource>(
        `get mcpserver ${SERVER_NAME} -n ${MCP_SERVERS_NAMESPACE}`
      )
      const conditions = resource.status?.conditions ?? []
      lastStatus = JSON.stringify(resource.status ?? {})
      return conditions.find(c => c.type === 'Ready' && c.status === 'True')
    },
    Math.min(ROLLOUT_TIMEOUT_MS, remainingMs(deadline)),
    {
      intervalMs: 2_000,
      diagnostics: () =>
        `last McpServer ${SERVER_NAME} status seen: ${lastStatus}\n\n` +
        clusterDiagnostics(MCP_SERVERS_NAMESPACE, [
          `get mcpserver ${SERVER_NAME} -n ${MCP_SERVERS_NAMESPACE} -o yaml`,
          `describe deployment ${SERVER_NAME} -n ${MCP_SERVERS_NAMESPACE}`,
        ]),
    }
  )
}

async function waitForServerConnected(deadline: number): Promise<void> {
  let lastSeen = 'no Host status read yet'
  await waitFor(
    `Host ${DEFAULT_HOST_REF} status to list McpServer ${SERVER_NAME} as connected`,
    async () => {
      const status = await getStatus(statusToken)
      const servers: any[] | undefined = status?.mcpServers
      const entry = servers?.find(server => server.name === SERVER_NAME)
      lastSeen = entry
        ? JSON.stringify(entry)
        : `${SERVER_NAME} not listed; listed: ${JSON.stringify(servers?.map(server => server.name))}`
      return entry?.state === 'connected' ? entry : null
    },
    remainingMs(deadline),
    {
      intervalMs: 3_000,
      diagnostics: () => `last Host status entry seen for ${SERVER_NAME}: ${lastSeen}`,
    }
  )
}

beforeAll(async () => {
  const deadline = Date.now() + SETUP_BUDGET_MS
  statusToken = await issueRealRpcToken(['host:status:read'], [DEFAULT_HOST_REF])

  // Record the selection before any write, so afterAll can prove it restored it.
  originalServers = readContextServers()

  // The mock server reads no credential; the envSecret exists only because the
  // McpServer shape requires one.
  kubectlApply(
    secretYaml(SECRET_NAME, MCP_SERVERS_NAMESPACE, { 'api-key': 'tool-discovery-fixture-value' })
  )
  // Set before the McpServer apply: if that apply throws, afterAll still
  // deletes the Secret (the deletes use --ignore-not-found).
  created = true
  kubectlApply(
    localMcpServerYaml({
      name: SERVER_NAME,
      envSecretName: SECRET_NAME,
      keys: [{ secretKey: 'api-key', envVar: ROTATION_CREDENTIAL_ENV_VAR }],
      description: 'tool-discovery E2E fixture (tests/e2e/mcp-host/tool-discovery.test.ts)',
    })
  )

  // Append only this suite's entry (same pattern as
  // scripts/e2e/e2e-np08-hcc-authorization.sh).
  patchContext([{ op: 'add', path: '/spec/mcpServers/-', value: SERVER_NAME }])
  patched = true

  await waitForServerReady(deadline)
  await waitForServerConnected(deadline)
})

afterAll(() => {
  const failures: string[] = []
  const step = (label: string, fn: () => void) => {
    try {
      fn()
    } catch (err) {
      failures.push(`${label}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (patched) {
    step(`remove ${SERVER_NAME} from Context ${CONTEXT_NAME}`, () => {
      // Indexes are computed now, by value; the test op makes the patch fail
      // instead of removing a different entry if the list moved meanwhile.
      const ops = readContextServers()
        .flatMap((name, index) => (name === SERVER_NAME ? [index] : []))
        .reverse()
        .flatMap(index => [
          { op: 'test', path: `/spec/mcpServers/${index}`, value: SERVER_NAME },
          { op: 'remove', path: `/spec/mcpServers/${index}` },
        ])
      if (ops.length > 0) patchContext(ops)
    })
    step(`Context ${CONTEXT_NAME} lists its original servers`, () => {
      expect(readContextServers()).toEqual(originalServers)
    })
  }

  if (created) {
    deleteMcpServerFixture(SERVER_NAME, SECRET_NAME)
    for (const kind of ['mcpserver', 'secret'] as const) {
      const name = kind === 'mcpserver' ? SERVER_NAME : SECRET_NAME
      step(`${kind} ${name} is deleted`, () => {
        // `--ignore-not-found` prints nothing for NotFound; any other kubectl
        // error throws.
        const found = kubectl(
          `get ${kind} ${name} -n ${MCP_SERVERS_NAMESPACE} --ignore-not-found -o name`
        )
        if (found !== '') throw new Error(`still present: ${found}`)
      })
    }
  }

  if (failures.length > 0) {
    throw new Error(`tool-discovery cleanup failed:\n${failures.join('\n')}`)
  }
})

baseDescribe('Tool Discovery', () => {
  it('mcp-host publishes the fixture McpServer as connected with all mock tools', async () => {
    const status = await getStatus(statusToken)
    const server = status.mcpServers?.find((entry: any) => entry.name === SERVER_NAME)

    expect(server).toBeDefined()
    expect(server.state).toBe('connected')
    // tests/e2e/fixtures/mock-mcp-server/src/index.ts registers six tools:
    // echo, add, record, recall, fetch_http and hang.
    expect(server.toolCount).toBe(6)
  })

  it('mcp-host connected to the fixture McpServer and listed its tools', () => {
    // mcp-host/src/mcp/client.ts logs these lines on connect and tools/list.
    // The Host Deployment runs one replica (host-context-controller/src/hostReconciler.ts:4518),
    // so the pod read here is the one that connected.
    const logs = getPodLogs('mcp-host', 'mcp-host', 500)
    expect(logs).toContain(`[MCP:${SERVER_NAME}] Connected successfully`)
    expect(logs).toContain(`[MCP:${SERVER_NAME}] Found 6 tool(s):`)
    expect(logs).toContain('echo: Echoes back the provided text')
    expect(logs).toContain('add: Adds two numbers together')
  })
})

describeOptIn('Tool Discovery message pipeline (opt-in)', () => {
  it('mcp-host processes messages via single pipeline', async () => {
    const correlationId = `tool-discovery-${randomUUID()}`
    const before = await getStatus(statusToken)
    const tasksProcessedBefore = before.agent?.tasksProcessed
    expect(tasksProcessedBefore).toEqual(expect.any(Number))

    const accepted = await sendMessage(`tool discovery test ${correlationId}`, {
      async: true,
      messageId: correlationId,
      requestId: correlationId,
    })
    expect(accepted.status).toBe(200)
    expect(accepted.data).toMatchObject({ success: true, status: 'pending' })
    expect(accepted.data.taskId).toEqual(expect.any(String))

    const completedCount = await waitForTasksProcessed(
      statusToken,
      tasksProcessedBefore + 1,
      60_000
    )
    expect(completedCount.agent.tasksProcessed).toBeGreaterThanOrEqual(tasksProcessedBefore + 1)

    const idle = await waitForIdle(statusToken, 30_000)
    expect(idle.agent.state).toBe('idle')

    const taskId = accepted.data.taskId as string
    const result = await getTaskResult(taskId, 10_000)
    expect(result.status).toBe(200)
    expect(result.data.success).toBe(true)
    expect(result.data.status).toBe('completed')
  })
})

import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))
const MCP_HOST_SRC = join(REPO_ROOT, 'mcp-host/src')

/** mcp-host production sources: every `.ts` under `mcp-host/src` except tests. */
function mcpHostProductionSources(dir: string = MCP_HOST_SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      return entry.name === '__tests__' || entry.name === 'test'
        ? []
        : mcpHostProductionSources(path)
    }
    return entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.d.ts') &&
      !/\.(test|spec)\.ts$/.test(entry.name)
      ? [path]
      : []
  })
}

type HostRequestCall = { file: string; line: number; argument: string }

/**
 * Every `.request(` / `.download(` call in mcp-host production code, with the
 * start of its first argument (whitespace collapsed). These are the two public
 * senders of `WorkflowBrokerClient` (mcp-host/src/core/tools/workflowBrokerClient.ts),
 * which sends to `MCP_HOST_GATEWAY_URL`.
 *
 * Not covered: Host code that reaches the same gateway without
 * `WorkflowBrokerClient` (the stateless heartbeat `fetch`, the runtime-auth
 * client built in workflowShared.ts `approvalAuth`, the plugin workload SDK
 * server, LLM usage events, the session catalog rebuilder's own `request`).
 */
function hostRequestCalls(): HostRequestCall[] {
  return mcpHostProductionSources().flatMap(path => {
    const source = readFileSync(path, 'utf-8')
    return [...source.matchAll(/\.(?:request|download)\(\s*/g)].map(match => {
      const start = match.index + match[0].length
      return {
        file: relative(REPO_ROOT, path),
        line: source.slice(0, match.index).split('\n').length,
        argument: source
          .slice(start, start + 160)
          .replace(/\s+/g, ' ')
          .trim(),
      }
    })
  })
}

/** The literal path a call sends, or null when its first argument is not a literal. */
function literalPath(call: HostRequestCall, source: string): string | null {
  const quoted = /^'([^']*)'/.exec(call.argument)
  if (quoted) return quoted[1]
  const withTargetQuery = /^appendApprovalTargetQuery\( ?'([^']*)'/.exec(call.argument)
  if (withTargetQuery) return withTargetQuery[1]
  const constant = /^([A-Z][A-Z0-9_]*)[,)]/.exec(call.argument)
  if (constant) {
    const declared = new RegExp(`const ${constant[1]}\\s*=\\s*'([^']*)'`).exec(source)
    if (!declared)
      throw new Error(`${call.file}:${call.line} sends ${constant[1]}, not a string literal`)
    return declared[1]
  }
  return null
}

/**
 * Calls whose first argument is not a literal path. Each one is listed by file
 * and argument start, so a new call of this kind fails the census until it is
 * added here with its reason.
 */
const NON_LITERAL_HOST_REQUESTS: ReadonlyArray<{ file: string; argument: string; why: string }> = [
  {
    file: 'mcp-host/src/core/tools/workflowReadTools.ts',
    argument: 'params.downloadPath,',
    why: 'broker artifact download; path built by the caller (regex artifact locations)',
  },
  {
    file: 'mcp-host/src/core/tools/workflowReadTools.ts',
    argument: 'params.listPath)',
    why: 'broker artifact list; path built by the caller (regex artifact locations)',
  },
  {
    file: 'mcp-host/src/core/tools/workflowReadTools.ts',
    argument:
      'appendApprovalTargetQuery( `/api/v1/workflows/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`,',
    why: 'broker workflow status; templated path (regex location)',
  },
  {
    file: 'mcp-host/src/core/tools/workflowReadTools.ts',
    argument:
      'appendApprovalTargetQuery( `/api/v1/workflows/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/health`,',
    why: 'broker workflow health; templated path (regex location)',
  },
  {
    file: 'mcp-host/src/core/tools/workflowTriggerTool.ts',
    argument:
      '`/api/v1/workflows/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/trigger`,',
    why: 'broker workflow trigger; templated path (regex location)',
  },
  {
    file: 'mcp-host/src/core/net/ssrf.ts',
    argument: 'requestOptions,',
    why: 'node http(s).request, not the gateway client',
  },
  {
    file: 'mcp-host/src/internalTools/gfs.ts',
    argument: 'target,',
    why: 'GFS client download, not the gateway client',
  },
  {
    file: 'mcp-host/src/mcp/client.ts',
    argument: "{ method: 'tools/list',",
    why: 'MCP SDK client request, not the gateway client',
  },
  {
    file: 'mcp-host/src/sessionCatalog/rebuilder.ts',
    argument: "'GET',",
    why: "the rebuilder's own request(method, body, signal) to SESSION_CATALOG_REBUILD_PATH, not WorkflowBrokerClient",
  },
  {
    file: 'mcp-host/src/sessionCatalog/rebuilder.ts',
    argument: "'POST',",
    why: "the rebuilder's own request(method, body, signal) to SESSION_CATALOG_REBUILD_PATH, not WorkflowBrokerClient",
  },
  {
    file: 'mcp-host/src/agent/taskExecutor.ts',
    argument: '{ ...req, label: safety.sanitizeOutput(SPAWN_AGENT_TOOL_NAME,',
    why: "the helper approval broker's in-process request(card), not WorkflowBrokerClient",
  },
  {
    file: 'mcp-host/src/subAgents/runHelper.ts',
    argument: '{ helperKey: helperKeyOf(input),',
    why: "the helper card port's in-process request(card), not WorkflowBrokerClient",
  },
]

function readBaseControlPlaneConfigmaps(): string {
  return readFileSync(
    new URL('../../deploy/base/control-plane/configmaps.yaml', import.meta.url),
    'utf-8'
  )
}

function yamlDocs(content: string): string[] {
  return content
    .split(/\n---\n/)
    .map(d => d.trim())
    .filter(Boolean)
}

function docContaining(docs: string[], substring: string): string {
  const hit = docs.find(d => d.includes(substring))
  if (!hit) throw new Error(`No YAML document containing: ${substring}`)
  return hit
}

function locationBlock(config: string, marker: string): string {
  const start = config.indexOf(marker)
  if (start < 0) throw new Error(`No gateway location containing: ${marker}`)
  const next = config.indexOf('\n        location ', start + marker.length)
  return next < 0 ? config.slice(start) : config.slice(start, next)
}

describe('workflow approval medium gateway routes', () => {
  it('exposes Telegram provider-event confirmations only through the mcp-host JWT gateway route', () => {
    const gatewayConf = docContaining(
      yamlDocs(readBaseControlPlaneConfigmaps()),
      'name: nginx-workflow-approval-gateway'
    )

    expect(gatewayConf).not.toContain(
      '/api/v1/internal/workflow-approval-mediums/telegram/challenges/confirm-provider-event'
    )
    const route = locationBlock(
      gatewayConf,
      'location = /api/v1/workflow-approval-mediums/telegram/challenges/confirm-provider-event'
    )

    expect(route).toContain('limit_except POST')
    expect(route).toContain('proxy_set_header Authorization $http_authorization;')
    expect(route).not.toContain('proxy_set_header x-service-token $http_x_service_token;')
    expect(gatewayConf).not.toContain('/api/v1/admin/workflow-approval-mediums')
  })

  it('lets the Host reach the Slack context sender check through the gateway', () => {
    const gatewayConf = docContaining(
      yamlDocs(readBaseControlPlaneConfigmaps()),
      'name: nginx-workflow-approval-gateway'
    )
    // The path the Host's control client sends, read from its source.
    const client = readFileSync(
      new URL('../../mcp-host/src/workflow/providerSlackContextSendersClient.ts', import.meta.url),
      'utf-8'
    )
    const sent = client.match(/SLACK_CONTEXT_SENDERS_CONTROL_PATH\s*=\s*'([^']+)'/)
    expect(sent?.[1]).toBe('/api/v1/workflow-approval-mediums/slack/context-senders')

    const route = locationBlock(gatewayConf, `location = ${sent![1]} {`)
    expect(route).toContain('limit_except POST')
    expect(route).toContain('proxy_pass http://control_api_upstream;')
    expect(route).toContain('proxy_set_header Authorization $http_authorization;')
    expect(route).not.toContain('proxy_set_header x-service-token $http_x_service_token;')
  })

  it('passes the Teams context sender check on its exact path, for POST only', () => {
    const gatewayConf = docContaining(
      yamlDocs(readBaseControlPlaneConfigmaps()),
      'name: nginx-workflow-approval-gateway'
    )
    const path = '/api/v1/workflow-approval-mediums/teams/context-senders'
    const slackPath = '/api/v1/workflow-approval-mediums/slack/context-senders'

    const route = locationBlock(gatewayConf, `location = ${path} {`)
    expect(route).toMatch(/limit_except POST \{\s+deny all;\s+\}/)
    expect(route).toContain('proxy_pass http://control_api_upstream;')
    expect(route).toContain('proxy_set_header Authorization $http_authorization;')
    // The same block as Slack's, and no other location that names the path.
    expect(route.replace(path, slackPath)).toBe(
      locationBlock(gatewayConf, `location = ${slackPath} {`)
    )
    expect(gatewayConf.split(path)).toHaveLength(2)
  })

  it('has an exact gateway location for every literal path the Host sends through WorkflowBrokerClient', () => {
    const gatewayConf = docContaining(
      yamlDocs(readBaseControlPlaneConfigmaps()),
      'name: nginx-workflow-approval-gateway'
    )
    const sources = new Map<string, string>()
    const sourceOf = (file: string): string => {
      const cached = sources.get(file)
      if (cached !== undefined) return cached
      const source = readFileSync(join(REPO_ROOT, file), 'utf-8')
      sources.set(file, source)
      return source
    }

    const literalPaths = new Set<string>()
    const unclassified: string[] = []
    const usedExclusions = new Set<number>()
    for (const call of hostRequestCalls()) {
      // Listed calls are classified first: a `.request(` of another client can
      // start with a quoted argument that is not a path (a method name).
      const exclusion = NON_LITERAL_HOST_REQUESTS.findIndex(
        entry => entry.file === call.file && call.argument.startsWith(entry.argument)
      )
      if (exclusion >= 0) {
        usedExclusions.add(exclusion)
        continue
      }
      const path = literalPath(call, sourceOf(call.file))
      if (path !== null) literalPaths.add(path)
      else unclassified.push(`${call.file}:${call.line} ${call.argument}`)
    }

    // Witness: the census found the literal paths the Host sends today.
    expect([...literalPaths]).toEqual(
      expect.arrayContaining([
        '/api/v1/workflow-approval-mediums/resolve',
        '/api/v1/workflows/effective-targets/resolve',
        '/api/v1/workflow-approval-mediums/slack/context-senders',
        '/api/v1/workflow-approval-mediums/teams/context-senders',
        '/api/v1/workflows',
      ])
    )
    expect(unclassified).toEqual([])
    expect(
      NON_LITERAL_HOST_REQUESTS.filter((_, index) => !usedExclusions.has(index)).map(
        entry => `${entry.file} ${entry.argument}`
      )
    ).toEqual([])

    const missing = [...literalPaths].filter(
      path => !path.startsWith('/api/v1/') || !gatewayConf.includes(`location = ${path} {`)
    )
    expect(missing).toEqual([])
  })
})

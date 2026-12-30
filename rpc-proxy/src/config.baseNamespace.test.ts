import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

describe('rpc-proxy base namespace configuration', () => {
  const repoRoot = path.join(__dirname, '../..')
  const deployment = readFileSync(
    path.join(repoRoot, 'deploy/base/rpc-proxy/rpc-proxy.yaml'),
    'utf8'
  )

  // The code default is pinned by __tests__/config.productionBoot.test.ts.
  it('keeps the base deployment on the mcp-server MCP server namespace', () => {
    expect(deployment).toMatch(/- name: RPC_PROXY_MCP_SERVER_NAMESPACE\s+value: mcp-server/)
  })
})

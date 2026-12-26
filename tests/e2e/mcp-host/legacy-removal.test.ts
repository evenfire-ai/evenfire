/**
 * E2E: Legacy Removal — verify Phase 7 legacy code is fully removed.
 *
 * After Phase 7, the codebase has a single agent pipeline with no feature flags,
 * no dual-path routing, and no legacy provider methods. These tests confirm
 * the cleanup via pod logs and HTTP responses.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_HOST_REF, getPodLogs, sendMessage, waitForIdle } from '../helpers.js'
import { issueRealRpcToken } from './runtimeAuth.js'

let statusToken: string

beforeAll(async () => {
  statusToken = await issueRealRpcToken(['host:status:read'], [DEFAULT_HOST_REF])
})

describe('Legacy Removal (Phase 7)', () => {
  it('mcp-host processes task via single pipeline', async () => {
    await sendMessage('legacy removal validation')
    await waitForIdle(statusToken, 30_000)

    const logs = getPodLogs('mcp-host', 'mcp-host', 200)
    // Single pipeline logs "Processing task" without branching markers
    expect(logs).toContain('[Agent] Processing task')
  })

  it('mcp-host runs without CLERUM_USE_NEW_AGENT_LOOP env var set', () => {
    // Verify the pod is running (we got this far) and has no reference to the flag
    const logs = getPodLogs('mcp-host', 'mcp-host', 300)
    // Agent should be initialized and running
    expect(logs).toContain('[Agent]')
    // No feature flag env var should appear
    expect(logs).not.toContain('CLERUM_USE_NEW_AGENT_LOOP')
  })
})

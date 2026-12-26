/**
 * E2E: a message sent to mcp-host reaches the agent pipeline (read from pod logs).
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_HOST_REF, getPodLogs, sendMessage, waitForIdle } from '../helpers.js'
import { issueRealRpcToken } from './runtimeAuth.js'

let statusToken: string

beforeAll(async () => {
  statusToken = await issueRealRpcToken(['host:status:read'], [DEFAULT_HOST_REF])
})

describe('Agent pipeline', () => {
  it('mcp-host processes task via single pipeline', async () => {
    await sendMessage('legacy removal validation')
    await waitForIdle(statusToken, 30_000)

    const logs = getPodLogs('mcp-host', 'mcp-host', 200)
    // Single pipeline logs "Processing task" without branching markers
    expect(logs).toContain('[Agent] Processing task')
  })
})

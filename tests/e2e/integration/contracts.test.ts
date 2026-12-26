/**
 * Contract tests: response shapes other services depend on.
 *
 * They run against live services. A service that does not answer fails its
 * case, so a green run means every shape below was checked.
 */
import { describe, expect, it } from 'vitest'
import {
  CONTROL_API_URL,
  EXTERNAL_REST_API_URL,
  MCP_HOST_URL,
  fetchJson,
  isServiceUp,
} from './helpers.integration.js'

async function requireService(name: string, baseUrl: string, path = '/health'): Promise<void> {
  expect(await isServiceUp(baseUrl, path), `${name} does not answer at ${baseUrl}${path}`).toBe(
    true
  )
}

describe('Contracts: GET /health', () => {
  it.each([
    ['external-rest-api', EXTERNAL_REST_API_URL],
    ['control-api', CONTROL_API_URL],
  ])('%s answers 200 with status ok', async (name, baseUrl) => {
    await requireService(name, baseUrl)

    const { status, data } = await fetchJson(`${baseUrl}/health`)
    expect(status).toBe(200)
    expect(data).toMatchObject({ status: 'ok' })
  })
})

describe('Contracts: refusals without credentials', () => {
  it('mcp-host refuses a message without a runtime caller with { error: string }', async () => {
    await requireService('mcp-host', MCP_HOST_URL, '/v1/runtime/live')

    const { status, data } = await fetchJson(`${MCP_HOST_URL}/v1/runtime/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'contract test', hostRef: 'chatllm' }),
    })
    expect(status).toBe(401)
    expect(data).toEqual({ error: expect.any(String) })
  })

  it('external-rest-api answers GET /api/v1/me with the invalid_session envelope', async () => {
    await requireService('external-rest-api', EXTERNAL_REST_API_URL)

    const { status, data } = await fetchJson(`${EXTERNAL_REST_API_URL}/api/v1/me`)
    expect(status).toBe(401)
    expect(data).toMatchObject({
      error: { code: 'invalid_session', message: expect.any(String), retryable: false },
    })
  })
})

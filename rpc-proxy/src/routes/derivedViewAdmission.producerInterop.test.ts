import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import { delimiter, resolve } from 'node:path'
import request from 'supertest'
import {
  type SetupOutcome,
  producerBudgetMs,
  recordSetup,
  runProducerChild,
  setupValue,
} from '../../test/support/producerChild.js'
import { verifyUserDelegationV2 } from '../userDelegationV2.js'
import { createSandboxUiSessionRouter } from './sandboxUi.js'

const repositoryRoot = resolve(process.cwd(), '..')
const tsx = resolve(repositoryRoot, 'rpc-proxy', 'node_modules', '.bin', 'tsx')
const producer = resolve(
  repositoryRoot,
  'control-api',
  'test',
  'fixtures',
  'emitDerivedViewDelegationV2Fixture.ts'
)

afterEach(() => vi.restoreAllMocks())

// Setup, not behaviour under test: the control-api delegation producer runs in a
// `tsx` child process. `beforeAll` runs it, so no test body starts a process, and
// records its output or the error it failed with, which `setupValue` rethrows in
// the test that reads it. The child is bounded by PRODUCER_CHILD_TIMEOUT_MS.
let issuedToken: SetupOutcome<string> | undefined

beforeAll(async () => {
  issuedToken = await recordSetup(async () => {
    const output = await runProducerChild(tsx, producer, ['sandbox.reconnect'], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        NODE_PATH: [resolve(repositoryRoot, 'rpc-proxy', 'node_modules'), process.env.NODE_PATH]
          .filter(Boolean)
          .join(delimiter),
      },
    })
    return (JSON.parse(output) as { token: string }).token
  })
}, producerBudgetMs(1))

describe('Control API-issued derived-view delegation admission', () => {
  it('rejects repeated Sandbox views before checkpoint or consumer work', async () => {
    const sandboxToken = setupValue(issuedToken, 'delegation token for sandbox.reconnect')
    expect(verifyUserDelegationV2(sandboxToken)?.operationIds).toEqual(['sandbox.reconnect'])

    const checkpointOrConsumerFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'test_upstream_unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      })
    )
    const app = express()
    app.use('/api/v1', createSandboxUiSessionRouter())

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const sandbox = await request(app)
        .get('/api/v1/sandbox-ui/sandbox-recipes/r1/view/index.html')
        .set('Authorization', `Bearer ${sandboxToken}`)

      expect(sandbox.status).toBe(503)
      expect(sandbox.body).toEqual({ error: 'authority_unavailable' })
    }

    expect(checkpointOrConsumerFetch).not.toHaveBeenCalled()
  })
})

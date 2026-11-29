import { beforeAll, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import {
  type GateAnswer,
  emitGateAnswers,
  gateAnswer,
  responseFromGateAnswer,
} from '../../test/support/internalServiceGateAnswers.js'
import { producerBudgetMs } from '../../test/support/producerChild.js'
import { respondUpstreamUnavailable } from '../routes/rpc.js'
import { fetchHostConnectionFromControlApi } from '../services/controlApiRestService.js'

const USER_ID = 'user-uuid-123'
const HOST_REF = 'chatllm'
const RPC_TOKEN = 'rpc-token-fixture'
const REFUSAL_HEADER = 'x-internal-service-auth-refusal'

let answers: GateAnswer[]

beforeAll(async () => {
  answers = await emitGateAnswers(
    'control-api/test/fixtures/emitInternalServiceGateRefusalsFixture.ts',
    { userId: USER_ID, hostRef: HOST_REF }
  )
}, producerBudgetMs(1))

function appFor(answer: GateAnswer) {
  const fetchImpl = vi.fn(async () => responseFromGateAnswer(answer))
  const app = express()
  app.get('/resolve', async (_req, res) => {
    try {
      await fetchHostConnectionFromControlApi(USER_ID, HOST_REF, RPC_TOKEN, {
        fetchImpl: fetchImpl as typeof fetch,
      })
      res.status(200).json({ ok: true })
    } catch (error) {
      respondUpstreamUnavailable(res, error)
    }
  })
  return { app, fetchImpl }
}

describe('Control API service-gate refusal through the rpc-proxy consumer', () => {
  it('maps the real service-gate 401 to authority-unavailable 503', async () => {
    const answer = gateAnswer(answers, 'gate_token_wrong', 'GET')
    expect(answer.status).toBe(401)
    expect(answer.body).toBe('{"error":"Unauthorized"}')
    expect(answer.headers[REFUSAL_HEADER]).toBe('service_credential_rejected')

    const { app, fetchImpl } = appFor(answer)
    const response = await request(app).get('/resolve')

    expect(response.status).toBe(503)
    expect(response.body).toEqual({ error: 'authority_unavailable' })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('keeps a real caller-token 401 as user authentication failure', async () => {
    const answer = gateAnswer(answers, 'caller_token_unverifiable', 'GET')
    expect(answer.status).toBe(401)
    expect(answer.body).toBe('{"error":"Unauthorized"}')
    expect(answer.headers[REFUSAL_HEADER]).toBeUndefined()

    const { app, fetchImpl } = appFor(answer)
    const response = await request(app).get('/resolve')

    expect(response.status).toBe(401)
    expect(response.body).toEqual({ error: 'Unauthorized' })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })
})

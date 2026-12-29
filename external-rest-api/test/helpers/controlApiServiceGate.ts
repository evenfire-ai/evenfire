import express from 'express'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
// control-api's config needs its signing keys before its modules are loaded below.
import '../../../control-api/test/jwtKeys.setup.ts'

export const SERVICE_AUTH_REFUSAL_HEADER = 'x-internal-service-auth-refusal'

/**
 * A control-api reduced to its own service-credential gate, which does not know the credential
 * this edge presents. `reached` lists the requests that arrived.
 */
export async function startControlApiServiceGate() {
  const { requireInternalToken } =
    await import('../../../control-api/src/middleware/internalServiceAuth.js')
  const { config } = await import('../../../control-api/src/config.js')
  config.internalServiceTokens['external-rest-api'] = 'a-credential-this-edge-does-not-hold'
  const reached: string[] = []
  const app = express()
  app.use((req, _res, next) => {
    reached.push(`${req.method} ${req.path}`)
    next()
  })
  app.use(requireInternalToken)
  app.use((_req, res) => {
    res.status(599).json({ error: 'the gate admitted this edge' })
  })
  const server = createServer(app).listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    reached,
    async close(): Promise<void> {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

export type ControlApiServiceGate = Awaited<ReturnType<typeof startControlApiServiceGate>>

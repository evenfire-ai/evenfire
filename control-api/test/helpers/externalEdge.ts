import { createPublicKey } from 'node:crypto'
import { once } from 'node:events'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

// The real external-rest-api app, from its source and in this process, in front of a control-api a
// test already serves. Every request goes through the browser-facing route, the edge's control-api
// client and control-api's own service-credential gate.

export type EdgeReply = { status: number; body: any; headers: Headers; sessionCookie: string }

export async function startExternalEdge(controlApiBaseUrl: string, serviceToken: string) {
  const control = await import('../../src/config.js')
  // The edge reads its verifier key while its config module loads.
  process.env.EXTERNAL_REST_API_JWT_PUBLIC_KEY = createPublicKey(
    control.config.sessionJwtPrivateKey
  )
    .export({ type: 'spki', format: 'pem' })
    .toString()
  const { config } = await import('../../../external-rest-api/src/config.js')
  Object.assign(config, {
    controlApiBaseUrl,
    controlApiServiceToken: serviceToken,
    jwtIssuer: control.config.jwtIssuer,
    jwtAudience: control.config.jwtAudience,
  })
  const { createApp } = await import('../../../external-rest-api/src/app.js')
  const server: Server = createServer(createApp()).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`

  async function send(
    method: string,
    path: string,
    o: { token?: string; body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<EdgeReply> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
        ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...o.headers,
      },
      ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
    })
    const cookie = res.headers.getSetCookie().find(value => value.startsWith('profile_session='))
    return {
      status: res.status,
      body: await res.json().catch(() => null),
      headers: res.headers,
      sessionCookie: decodeURIComponent(cookie?.split(';')[0]!.split('=')[1] ?? ''),
    }
  }

  return {
    /** Where it listens, for a client that writes the whole path. */
    origin: new URL(base).origin,
    send,
    /** An origin the edge takes from a browser. */
    browserOrigin: config.corsOrigin === '*' ? base : config.corsOrigin[0]!,
    /** The control-api the edge calls from now on. */
    callControlApiAt(url: string): void {
      config.controlApiBaseUrl = url
    },
    /** The service credential the edge presents from now on. */
    presentServiceToken(token: string): void {
      config.controlApiServiceToken = token
    },
    async close(): Promise<void> {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

export type ExternalEdge = Awaited<ReturnType<typeof startExternalEdge>>

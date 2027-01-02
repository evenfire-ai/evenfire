import { afterEach, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { AuthClient } from '../src/authClient.js'
import { testSessionToken } from '../testSupport/sessionTokens.js'

const servers: http.Server[] = []

async function serve(listener: http.RequestListener): Promise<string> {
  const server = http.createServer(listener)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

const token = testSessionToken('current')
const logoutAt = (restBaseUrl: string) =>
  new AuthClient().logoutAt(token, restBaseUrl, new AbortController().signal)

it.each([200, 401, 503])('presents the token once and answers with a %i', async status => {
  const seen: unknown[] = []
  const rest = await serve(({ method, url, headers }, response) => {
    seen.push([method, url, headers.authorization])
    response.writeHead(status).end('{}')
  })
  expect(await logoutAt(rest)).toBe(status)
  expect(seen).toEqual([['POST', '/api/v1/auth/logout', `Bearer ${token}`]])
})

it.each([302, 307])('goes nowhere else when a %i sends it there', async status => {
  let visits = 0
  const elsewhere = await serve((_request, response) => {
    visits += 1
    response.end('{}')
  })
  const rest = await serve((_request, response) => {
    response.writeHead(status, { location: `${elsewhere}/api/v1/auth/logout` }).end()
  })
  await expect(logoutAt(rest)).rejects.toThrow('fetch failed')
  expect(visits).toBe(0)
})

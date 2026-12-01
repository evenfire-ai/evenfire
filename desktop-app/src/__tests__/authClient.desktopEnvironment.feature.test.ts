import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { AuthClient } from '../authClient.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Desktop environment discovery request URL', () => {
  it('appends the route to the REST path while preserving its query', async () => {
    const restEndpoint = 'https://rest.customer.example.test/api?tenant=one'
    const expectedUrl =
      'https://rest.customer.example.test/api/api/v1/desktop/environment?tenant=one'
    const responseMock = new Response(
      JSON.stringify({
        externalRestApiBaseUrl: restEndpoint,
        rpcProxyBaseUrl: 'https://rpc.customer.example.test',
        profileUiBaseUrl: 'https://profile.customer.example.test',
        appName: 'Customer',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
    Object.defineProperty(responseMock, 'url', { value: expectedUrl })
    const fetchMock = vi.fn().mockResolvedValue(responseMock)
    vi.spyOn(globalThis, 'fetch').mockImplementation(fetchMock)

    const response = await new AuthClient().getDesktopEnvironmentForEndpoint(restEndpoint)

    expect(fetchMock.mock.calls[0]?.[0]).toBe(expectedUrl)
    expect(response.profileUiBaseUrl).toBe('https://profile.customer.example.test')
  })

  it('returns the ordinary parsed discovery response regardless of its final URL', async () => {
    const restEndpoint = 'https://rest.customer.example.test'
    const responseMock = new Response('{}', { status: 200 })
    Object.defineProperty(responseMock, 'url', {
      value: 'https://other.customer.example.test/api/v1/desktop/environment',
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(responseMock)

    await expect(new AuthClient().getDesktopEnvironmentForEndpoint(restEndpoint)).resolves.toEqual(
      {}
    )
  })

  it('uses the ordinary JSON response path without a discovery-specific size bound', async () => {
    const appName = 'x'.repeat(70 * 1024)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ appName }), { status: 200 })
    )

    await expect(
      new AuthClient().getDesktopEnvironmentForEndpoint('https://rest.customer.example.test')
    ).resolves.toEqual({ appName })
  })

  it('follows redirects through the ordinary fetch path', async () => {
    let discoveryRequests = 0
    let redirectedRequests = 0
    const server = createServer((request, response) => {
      if (request.url === '/api/v1/desktop/environment') {
        discoveryRequests++
        response.writeHead(302, { location: '/redirected-environment' })
        response.end()
        return
      }
      redirectedRequests++
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{}')
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('loopback server did not bind')

    try {
      await expect(
        new AuthClient().getDesktopEnvironmentForEndpoint(`http://127.0.0.1:${address.port}`)
      ).resolves.toEqual({})
      expect(discoveryRequests).toBe(1)
      expect(redirectedRequests).toBe(1)
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve()))
      )
    }
  })
})

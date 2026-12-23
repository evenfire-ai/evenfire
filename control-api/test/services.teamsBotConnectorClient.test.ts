import { afterEach, describe, expect, it, vi } from 'vitest'
import type { K8sGateway } from '../src/k8s.js'
import {
  fetchTeamsBotAccessToken,
  teamsBotAccessTokenForTarget,
} from '../src/services/teamsBotConnectorClient.js'

const APP_PASSWORD = 'fixture-teams-app-password'
const TOKEN = 'fixture-teams-access-token'

function stubTokenEndpoint(body: unknown) {
  const requests: Array<{ url: string; init: RequestInit }> = []
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    requests.push({ url: String(input), init })
    return new Response(JSON.stringify(body), { status: 200 })
  })
  return requests
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('fetchTeamsBotAccessToken', () => {
  it('asks for the given scope under the given signal and returns the lifetime', async () => {
    const signal = new AbortController().signal
    const requests = stubTokenEndpoint({ access_token: TOKEN, expires_in: 3599 })

    expect(
      await fetchTeamsBotAccessToken({
        appId: 'app-fixture',
        tenantId: 'tenant/fixture',
        appPassword: APP_PASSWORD,
        scope: 'https://scope.example/.default',
        signal,
      })
    ).toEqual({ ok: true, accessToken: TOKEN, expiresInSeconds: 3599 })

    expect(requests.map(r => r.url)).toEqual([
      'https://login.microsoftonline.com/tenant%2Ffixture/oauth2/v2.0/token',
    ])
    expect((requests[0]!.init.body as URLSearchParams).get('scope')).toBe(
      'https://scope.example/.default'
    )
    expect(requests[0]!.init.signal).toBe(signal)
  })

  it.each([undefined, null, '3599', 0, -1])(
    'returns no lifetime when expires_in is %s',
    async expiresIn => {
      stubTokenEndpoint({ access_token: TOKEN, expires_in: expiresIn })
      expect(
        await fetchTeamsBotAccessToken({
          appId: 'app-fixture',
          tenantId: 'tenant-fixture',
          appPassword: APP_PASSWORD,
          scope: 'https://scope.example/.default',
          signal: new AbortController().signal,
        })
      ).toEqual({ ok: true, accessToken: TOKEN, expiresInSeconds: null })
    }
  )
})

describe('teamsBotAccessTokenForTarget', () => {
  it('asks for a Bot Connector token with a 3 second timeout', async () => {
    const timeouts = vi.spyOn(AbortSignal, 'timeout')
    const requests = stubTokenEndpoint({ access_token: TOKEN, expires_in: 3599 })
    const gateway = {
      getSecret: async () => ({
        data: { 'teams-app-password': Buffer.from(APP_PASSWORD).toString('base64') },
      }),
    } as unknown as K8sGateway

    expect(
      await teamsBotAccessTokenForTarget(gateway, {
        secretName: 'teams-fixture-credentials',
        channelNamespace: 'channels',
        appId: 'app-fixture',
        tenantId: 'tenant-fixture',
      })
    ).toEqual({ ok: true, accessToken: TOKEN })

    expect(Object.fromEntries(requests[0]!.init.body as URLSearchParams)).toEqual({
      client_id: 'app-fixture',
      client_secret: APP_PASSWORD,
      grant_type: 'client_credentials',
      scope: 'https://api.botframework.com/.default',
    })
    expect(timeouts.mock.calls).toEqual([[3000]])
  })
})

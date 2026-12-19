import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  TeamsAdapter,
  isAllowedTeamsInlineContentUrl,
  isAllowedTeamsServiceUrl,
} from '../src/channels/teams'
import type { ProviderAttachmentDescriptorV1 } from '../src/types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const ACCEPTED_SERVICE_URL = 'https://smba.trafficmanager.net/amer/'

function urlWithPart(base: string, mutate: (url: URL) => void): string {
  const url = new URL(base)
  mutate(url)
  return url.toString()
}

const REJECTED_SERVICE_URLS: Array<{ label: string; value: string }> = [
  {
    label: 'another trafficmanager.net host',
    value: 'https://files.trafficmanager.net/amer/',
  },
  {
    label: 'trafficmanager.net itself',
    value: 'https://trafficmanager.net/amer/',
  },
  {
    label: 'botframework.com',
    value: 'https://botframework.com/amer/',
  },
  {
    label: 'another botframework.com host',
    value: 'https://files.botframework.com/amer/',
  },
  {
    label: 'the exact host with a port',
    value: urlWithPart(ACCEPTED_SERVICE_URL, url => {
      url.port = '8443'
    }),
  },
  {
    label: 'the exact host with credentials',
    value: urlWithPart(ACCEPTED_SERVICE_URL, url => {
      url.username = 'fixture-user'
      url.password = 'fixture-password'
    }),
  },
]

function stubTeamsFetch() {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    if (url.startsWith('https://login.microsoftonline.com/')) {
      return new Response(
        JSON.stringify({ access_token: 'fixture-access-token', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url.includes('/v3/conversations/')) {
      return new Response(JSON.stringify({ id: 'activity-fixture-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.endsWith('/fixture.png')) {
      return new Response(Buffer.from('fixture-bytes'), {
        status: 200,
        headers: { 'content-length': '13' },
      })
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, calls }
}

async function adapterConnected(serviceUrls?: Map<string, string>): Promise<TeamsAdapter> {
  const adapter = new TeamsAdapter()
  await adapter.connect({
    teamsAppId: 'fixture-app-id',
    teamsAppPassword: 'fixture-app-password',
    teamsTenantId: 'fixture-tenant-id',
    ...(serviceUrls ? { teamsServiceUrlsByConversationId: serviceUrls } : {}),
  })
  return adapter
}

function inlineDescriptor(contentUrl: string, serviceUrl: string): ProviderAttachmentDescriptorV1 {
  return {
    providerAttachmentId: 'attachment-fixture',
    filename: 'fixture.png',
    declaredMediaType: 'image/png',
    reportedSizeBytes: 13,
    downloadRef: {
      provider: 'teams',
      mode: 'inline_content',
      contentUrl,
      serviceUrl,
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('X26 isAllowedTeamsServiceUrl accepts only the exact Teams service host', () => {
  it('accepts https on smba.trafficmanager.net with any path', () => {
    expect(isAllowedTeamsServiceUrl(ACCEPTED_SERVICE_URL)).toBe(true)
    expect(isAllowedTeamsServiceUrl('https://smba.trafficmanager.net/')).toBe(true)
    expect(
      isAllowedTeamsServiceUrl(
        'https://smba.trafficmanager.net/amer/11111111-2222-4333-8444-555555555555/fixture'
      )
    ).toBe(true)
  })

  it.each(REJECTED_SERVICE_URLS)('rejects $label', ({ value }) => {
    expect(isAllowedTeamsServiceUrl(value)).toBe(false)
  })

  it('rejects http and values that are not URLs', () => {
    expect(isAllowedTeamsServiceUrl('http://smba.trafficmanager.net/amer/')).toBe(false)
    expect(isAllowedTeamsServiceUrl('not a url')).toBe(false)
  })
})

describe('X26 Teams service URL callers', () => {
  it('remembers and posts to the exact host with any path, carrying the bot token', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { fetchMock, calls } = stubTeamsFetch()
    const adapter = await adapterConnected()
    adapter.rememberConversation('conv-accepted', 'https://smba.trafficmanager.net/emea/fixture')
    await adapter.sendMessage('conv-accepted', 'fixture message')

    const posts = calls.filter(call => call.url.includes('/v3/conversations/'))
    expect(posts).toHaveLength(1)
    expect(posts[0]!.url).toBe(
      'https://smba.trafficmanager.net/emea/fixture/v3/conversations/conv-accepted/activities'
    )
    const headers = posts[0]!.init?.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer fixture-access-token')
    expect(fetchMock).toHaveBeenCalled()
    expect(String(posts[0]!.init?.body)).toContain('fixture message')
  })

  it.each(REJECTED_SERVICE_URLS)(
    'does not remember $label, logs the existing unsupported-host line, and the post fails teams_service_url_missing with no request leaving',
    async ({ value }) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const { fetchMock, calls } = stubTeamsFetch()
      const adapter = await adapterConnected()
      await adapter.verifyCredentials()
      fetchMock.mockClear()
      calls.length = 0

      adapter.rememberConversation('conv-rejected', value)
      expect(warnSpy).toHaveBeenCalledWith(
        '[Teams] Ignoring unsupported serviceUrl host for conv-rejected'
      )
      await expect(adapter.sendMessage('conv-rejected', 'fixture message')).rejects.toThrow(
        'teams_service_url_missing:conv-rejected'
      )
      expect(fetchMock).not.toHaveBeenCalled()
      expect(calls).toEqual([])
    }
  )

  it.each(REJECTED_SERVICE_URLS)(
    'a stored start-up address for $label still in the map is refused before any request with teams_service_url_unsupported',
    async ({ value }) => {
      const { fetchMock, calls } = stubTeamsFetch()
      const adapter = await adapterConnected(new Map([['conv-stored', value]]))
      await adapter.verifyCredentials()
      fetchMock.mockClear()
      calls.length = 0

      await expect(adapter.sendMessage('conv-stored', 'fixture message')).rejects.toThrow(
        'teams_service_url_unsupported:conv-stored'
      )
      expect(fetchMock).not.toHaveBeenCalled()
      expect(calls).toEqual([])
    }
  )

  it('rejects an inline attachment on the origin of a rejected other-trafficmanager host without a request', async () => {
    const { fetchMock, calls } = stubTeamsFetch()
    const adapter = await adapterConnected()
    const result = await adapter.downloadAttachment(
      inlineDescriptor(
        'https://files.trafficmanager.net/amer/fixture.png',
        'https://files.trafficmanager.net/amer/'
      )
    )
    expect(result).toMatchObject({ ok: false, code: 'provider_download_host_rejected' })
    expect(
      isAllowedTeamsInlineContentUrl(
        'https://files.trafficmanager.net/amer/fixture.png',
        'https://files.trafficmanager.net/amer/'
      )
    ).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('rejects an inline attachment on the origin of the bare trafficmanager.net rejected address without a request', async () => {
    const { fetchMock, calls } = stubTeamsFetch()
    const adapter = await adapterConnected()
    const result = await adapter.downloadAttachment(
      inlineDescriptor(
        'https://trafficmanager.net/amer/fixture.png',
        'https://trafficmanager.net/amer/'
      )
    )
    expect(result).toMatchObject({ ok: false, code: 'provider_download_host_rejected' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('still downloads an inline attachment from a pinned Microsoft host, with the bot token', async () => {
    const { calls } = stubTeamsFetch()
    const adapter = await adapterConnected()
    const result = await adapter.downloadAttachment(
      inlineDescriptor(
        'https://smba.trafficmanager.net/amer/fixture.png',
        'https://files.trafficmanager.net/amer/'
      )
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.bytes.toString('utf8')).toBe('fixture-bytes')
    const contentRequest = calls.find(call => call.url.endsWith('/fixture.png'))
    expect(contentRequest).toBeDefined()
    const headers = contentRequest!.init?.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer fixture-access-token')
  })
})

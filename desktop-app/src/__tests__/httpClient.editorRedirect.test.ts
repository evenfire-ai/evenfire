import { afterEach, expect, it, vi } from 'vitest'
import { requestJson } from '../httpClient.js'

afterEach(() => vi.unstubAllGlobals())

it('sets redirect refusal only when explicitly requested', async () => {
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}'))
  vi.stubGlobal('fetch', fetcher)
  await requestJson('GET', 'https://api.example.test/ordinary')
  await requestJson('GET', 'https://api.example.test/editor', { redirect: 'error' })
  expect(fetcher.mock.calls[0]?.[1]).not.toHaveProperty('redirect')
  expect(fetcher.mock.calls[1]?.[1]).toHaveProperty('redirect', 'error')
})

it('reports response provenance to an opt-in observer without changing ordinary redirect behavior', async () => {
  const direct = new Response('{"error":"desktop_user_retired"}', { status: 403 })
  Object.defineProperty(direct, 'url', { value: 'https://api.example.test/resolve' })
  const redirected = new Response('{"error":"desktop_user_retired"}', { status: 403 })
  Object.defineProperties(redirected, {
    url: { value: 'https://api.example.test/resolve' },
    redirected: { value: true },
  })
  const wrongRoute = new Response('{"error":"desktop_user_retired"}', { status: 403 })
  Object.defineProperty(wrongRoute, 'url', { value: 'https://api.example.test/other' })
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(direct)
    .mockResolvedValueOnce(redirected)
    .mockResolvedValueOnce(wrongRoute)
  vi.stubGlobal('fetch', fetcher)
  const observed = vi.fn()
  for (let i = 0; i < 3; i++) {
    await expect(
      requestJson('GET', 'https://api.example.test/resolve', { observeResponse: observed })
    ).rejects.toMatchObject({ status: 403 })
  }
  expect(observed.mock.calls).toEqual([
    [true, 403],
    [false, 403],
    [false, 403],
  ])
  expect(fetcher.mock.calls[0]?.[1]).not.toHaveProperty('redirect')
})

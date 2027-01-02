import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import type { ServerDrift } from '../testSupport/session/fakeSessionServer.js'
import {
  INGRESS_BUFFER_BYTES,
  fakeSessionServerDriver,
  tokenCheckDelayMs,
} from '../testSupport/session/fakeSessionServerDriver.js'
import { runConformance } from '../testSupport/session/sessionServerConformance.js'

const observed = (
  JSON.parse(
    readFileSync(
      new URL('../testSupport/fixtures/session-server/observed.json', import.meta.url),
      'utf8'
    )
  ) as { observations: Record<string, unknown> }
).observations

describe('FakeSessionServer', () => {
  it('answers every scenario as the real edge and control-api did', async () => {
    expect(await runConformance(async () => fakeSessionServerDriver())).toEqual(observed)
  })

  const drifts: Record<ServerDrift, string[]> = {
    overlapNotTruncated: ['endOfOverlap'],
    overlapOfElevenSeconds: ['oldTokenAfterRenewal'],
    expiredTokenEndsSession: ['expiredReplacedToken'],
    renewalInOverlapRotates: ['renewalInsideOverlap'],
    expiredTokenIsNotRenewed: ['renewalOfExpiredToken'],
    logoutAnswers401: ['logoutWithoutEffect'],
    refusedCredentialWithoutRetryAfter: ['credentialRefused'],
    minimumVersionShownByMe: ['minimumVersion'],
  }
  it.each(Object.entries(drifts))('tells a server with %s from the real one', async (drift, by) => {
    const drifted = await runConformance(async () => fakeSessionServerDriver(drift as ServerDrift))
    const differing = Object.keys(observed).filter(
      name => JSON.stringify(drifted[name]) !== JSON.stringify(observed[name])
    )
    expect(differing).toEqual(expect.arrayContaining(by))
  })

  // Measured once on the production ingress: when it answered 401 to a body of `bytes` sent at
  // `bytesPerSecond`.
  it.each([
    { bytes: 16 * 1024 * 1024, bytesPerSecond: (16 * 1024 * 1024) / 30, from: 2_270, to: 2_320 },
    { bytes: 4 * 1024 * 1024, bytesPerSecond: (4 * 1024 * 1024) / 40, from: 10_900, to: 11_000 },
    { bytes: 1024, bytesPerSecond: 1024 * 1000, from: 470, to: 620 },
  ])(
    'checks the token of $bytes bytes when the ingress did, within 10 %',
    ({ bytes, bytesPerSecond, from, to }) => {
      const at = tokenCheckDelayMs(bytes, bytesPerSecond, INGRESS_BUFFER_BYTES, 470)
      expect(at).toBeGreaterThanOrEqual(from * 0.9)
      expect(at).toBeLessThanOrEqual(to * 1.1)
    }
  )
})

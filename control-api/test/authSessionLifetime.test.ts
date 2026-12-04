import { afterEach, expect, it, vi } from 'vitest'
import jwt from 'jsonwebtoken'
import { signAdminToken, verifyAdminToken } from '../src/utils/auth/adminAuthToken.js'
import {
  signExternalSessionToken,
  verifyExternalSessionToken,
} from '../src/utils/auth/externalSessionAuthToken.js'

const fixture = await vi.hoisted(async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
})
vi.mock('../src/config.js', async () => {
  const actual = await vi.importActual<typeof import('../src/config.js')>('../src/config.js')
  return {
    config: {
      ...actual.config,
      sessionJwtPrivateKey: fixture.privateKey,
      adminJwtPrivateKey: fixture.privateKey,
    },
  }
})

const issuedAt = 2_000_000_000
const week = 7 * 24 * 60 * 60
const month = 30 * 24 * 60 * 60
const claims = {
  userId: 'lifetime-user',
  email: 'lifetime@example.invalid',
  teamId: null,
  role: 'member' as const,
  authGeneration: 1,
}
afterEach(() => vi.restoreAllMocks())

it('V1 default survives the former boundary and expires at 30 days', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(issuedAt * 1000)
  const token = signExternalSessionToken(claims)
  const decoded = jwt.decode(token) as jwt.JwtPayload
  expect.soft(decoded.exp! - decoded.iat!).toBe(month)
  now.mockReturnValue((issuedAt + week + 1) * 1000)
  expect.soft(verifyExternalSessionToken(token)).not.toBeNull()
  now.mockReturnValue((issuedAt + month - 1) * 1000)
  expect.soft(verifyExternalSessionToken(token)).not.toBeNull()
  now.mockReturnValue((issuedAt + month) * 1000)
  expect.soft(verifyExternalSessionToken(token)).toBeNull()
})

it('an explicitly seven-day V1 token keeps its signed expiry', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(issuedAt * 1000)
  const token = signExternalSessionToken(claims, week)
  now.mockReturnValue((issuedAt + week - 1) * 1000)
  expect(verifyExternalSessionToken(token)).not.toBeNull()
  now.mockReturnValue((issuedAt + week) * 1000)
  expect(verifyExternalSessionToken(token)).toBeNull()
})

it('admin default survives the former boundary and expires at seven days', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(issuedAt * 1000)
  const token = signAdminToken('admin-test', 'admin', 1)
  const decoded = jwt.decode(token) as jwt.JwtPayload
  expect.soft(decoded.exp! - decoded.iat!).toBe(week)
  now.mockReturnValue((issuedAt + 3601) * 1000)
  expect.soft(verifyAdminToken(token)).not.toBeNull()
  now.mockReturnValue((issuedAt + week - 1) * 1000)
  expect.soft(verifyAdminToken(token)).not.toBeNull()
  now.mockReturnValue((issuedAt + week) * 1000)
  expect.soft(verifyAdminToken(token)).toBeNull()
})

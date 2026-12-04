import { afterEach, expect, it, vi } from 'vitest'
import jwt from 'jsonwebtoken'
import { signAdminToken, verifyAdminToken } from '../src/utils/auth/adminAuthToken.js'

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
afterEach(() => vi.restoreAllMocks())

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

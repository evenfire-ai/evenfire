import { beforeEach, describe, expect, it, vi } from 'vitest'
import jwt from 'jsonwebtoken'
import { randomUUID } from 'node:crypto'
import { config } from '../src/config.js'
import type { EffectiveUserAccessPolicy } from '../src/services/access/userAccessPolicy.js'
import {
  authenticateExternalUserSession,
  externalSessionUserIdForRateLimit,
  renewExternalUserSession,
} from '../src/services/auth/externalSessionAuthentication.js'
import { signExternalSessionToken } from '../src/utils/auth/externalSessionAuthToken.js'
import { signUserSessionV2Token } from '../src/utils/auth/userSessionV2Token.js'

const sessionMocks = vi.hoisted(() => ({
  validateLegacyUserSession: vi.fn(),
  validateUserSessionClaims: vi.fn(),
  renewUserSession: vi.fn(),
}))

vi.mock('../src/services/auth/userSessionService.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/auth/userSessionService.js')>()
  return { ...actual, ...sessionMocks }
})

const userId = '11111111-1111-4111-8111-111111111111'
const nowSeconds = Math.floor(Date.now() / 1000)

function policy(overrides: Partial<EffectiveUserAccessPolicy> = {}): EffectiveUserAccessPolicy {
  return {
    policyVersion: '1',
    policyRevision: 'test-policy',
    acceptV1: true,
    issueV1: true,
    acceptV2: true,
    issueV2: false,
    renewV2: false,
    switchCompatibility: true,
    minimumClientVersion: null,
    enforceMinimumClient: false,
    ...overrides,
  }
}

function validIdentity(overrides: Record<string, unknown> = {}) {
  return {
    userId,
    email: 'user@example.com',
    sid: randomUUID(),
    jti: randomUUID(),
    sessionVersion: 1,
    expiresAt: new Date((nowSeconds + 3600) * 1000),
    absoluteExpiresAt: new Date((nowSeconds + 30 * 24 * 3600) * 1000),
    authenticationMethods: ['pwd'],
    ...overrides,
  }
}

function v1Token(): string {
  return signExternalSessionToken({
    userId,
    email: 'user@example.com',
    teamId: '22222222-2222-4222-8222-222222222222',
    role: 'member',
    authGeneration: 1,
  })
}

function preGenerationV1Token(): string {
  return jwt.sign(
    {
      userId,
      email: 'user@example.com',
      teamId: '22222222-2222-4222-8222-222222222222',
      role: 'member',
    },
    config.sessionJwtPrivateKey,
    {
      algorithm: 'RS256',
      expiresIn: 3600,
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
    }
  )
}

function v2Token(identity = validIdentity()): string {
  return signUserSessionV2Token({
    sub: identity.userId,
    sid: identity.sid,
    jti: identity.jti,
    sv: identity.sessionVersion,
    email: identity.email,
    auth_time: nowSeconds,
    amr: ['pwd'],
  })
}

describe('external user-session authentication boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('live-validates accepted v1 and rejects it when policy acceptance is off', async () => {
    const identity = validIdentity({ sid: '', sessionVersion: 0 })
    sessionMocks.validateLegacyUserSession.mockResolvedValue({ status: 'valid', identity })
    const token = v1Token()

    await expect(
      authenticateExternalUserSession(token, { purpose: 'protected', policy: policy() })
    ).resolves.toMatchObject({
      status: 'authenticated',
      contract: 'v1',
      claims: { authGeneration: 1 },
      authorityContext: { contract: 'v1', authGeneration: 1 },
    })
    await expect(
      authenticateExternalUserSession(token, {
        purpose: 'verify',
        policy: policy({ acceptV1: false, issueV1: false }),
      })
    ).resolves.toEqual({ status: 'invalid', reason: 'session_contract_not_accepted' })
  })

  it('rejects a signature-valid v1 token without a lifecycle generation', async () => {
    const identity = validIdentity({ sid: '', sessionVersion: 0 })
    sessionMocks.validateLegacyUserSession.mockResolvedValue({ status: 'valid', identity })

    await expect(
      authenticateExternalUserSession(preGenerationV1Token(), {
        purpose: 'protected',
        policy: policy(),
      })
    ).resolves.toEqual({ status: 'invalid', reason: 'invalid_representation' })
    expect(sessionMocks.validateLegacyUserSession).not.toHaveBeenCalled()

    // Liveness witness: a token with generation one, under the same policy
    // and mocks, reaches legacy validation and authenticates.
    await expect(
      authenticateExternalUserSession(v1Token(), { purpose: 'protected', policy: policy() })
    ).resolves.toMatchObject({ status: 'authenticated', contract: 'v1' })
    expect(sessionMocks.validateLegacyUserSession).toHaveBeenCalledTimes(1)
  })

  it('normalizes v2 without team authority and applies purpose-specific acceptance', async () => {
    const identity = validIdentity()
    sessionMocks.validateUserSessionClaims.mockResolvedValue({ status: 'valid', identity })
    const token = v2Token(identity)

    await expect(
      authenticateExternalUserSession(token, { purpose: 'protected', policy: policy() })
    ).resolves.toMatchObject({
      status: 'authenticated',
      contract: 'v2',
      claims: {
        userId,
        teamId: null,
        role: 'member',
        sessionContract: 'v2',
        sid: identity.sid,
      },
    })
    await expect(
      authenticateExternalUserSession(token, {
        purpose: 'switch',
        policy: policy({ switchCompatibility: false }),
      })
    ).resolves.toEqual({ status: 'invalid', reason: 'session_contract_not_accepted' })
  })

  it('names the token presented, not the current one, while a rotation overlaps', async () => {
    const identity = validIdentity()
    const presented = validIdentity({ sid: identity.sid })
    // The session row holds the successor; the request still carries the prior token.
    sessionMocks.validateUserSessionClaims.mockResolvedValue({ status: 'valid', identity })

    const authentication = await authenticateExternalUserSession(v2Token(presented), {
      purpose: 'verify',
      policy: policy(),
    })

    expect(presented.jti).not.toBe(identity.jti)
    expect(authentication).toMatchObject({
      status: 'authenticated',
      claims: { sid: identity.sid, jti: presented.jti },
      authorityContext: { jti: presented.jti },
      tokenClaims: { jti: presented.jti },
    })
  })

  it('allows v2 self-cleanup during acceptance rollback but no protected work', async () => {
    const identity = validIdentity()
    sessionMocks.validateUserSessionClaims.mockResolvedValue({ status: 'valid', identity })
    const token = v2Token(identity)
    const rolledBack = policy({ acceptV2: false })

    await expect(
      authenticateExternalUserSession(token, { purpose: 'revoke_cleanup', policy: rolledBack })
    ).resolves.toMatchObject({ status: 'authenticated', contract: 'v2' })
    await expect(
      authenticateExternalUserSession(token, { purpose: 'protected', policy: rolledBack })
    ).resolves.toEqual({ status: 'invalid', reason: 'session_contract_not_accepted' })
  })

  it('takes an expired token for a logout only, and only a v2 one', async () => {
    const identity = validIdentity()
    sessionMocks.validateUserSessionClaims.mockResolvedValue({ status: 'valid', identity })
    const refused = { status: 'invalid', reason: 'invalid_representation' }
    const expiredAt = nowSeconds - 7200
    const expiredV2 = signUserSessionV2Token(
      {
        sub: identity.userId,
        sid: identity.sid,
        jti: identity.jti,
        sv: identity.sessionVersion,
        auth_time: expiredAt,
        amr: ['pwd'],
      },
      expiredAt
    )
    const { exp: _exp, iat: _iat, ...v1Claims } = jwt.decode(v1Token()) as jwt.JwtPayload
    const v1 = (iat: number) =>
      jwt.sign({ ...v1Claims, iat, exp: iat + 3600 }, config.sessionJwtPrivateKey, {
        algorithm: 'RS256',
      })

    const as = (token: string, purpose: 'revoke_cleanup' | 'protected') =>
      authenticateExternalUserSession(token, { purpose, policy: policy() })
    await expect(as(expiredV2, 'protected')).resolves.toEqual(refused)
    expect(sessionMocks.validateUserSessionClaims).not.toHaveBeenCalled()
    await expect(as(expiredV2, 'revoke_cleanup')).resolves.toMatchObject({
      status: 'authenticated',
      contract: 'v2',
    })

    sessionMocks.validateLegacyUserSession.mockResolvedValue({
      status: 'valid',
      identity: validIdentity({ sid: '', sessionVersion: 0 }),
    })
    await expect(as(v1(expiredAt), 'revoke_cleanup')).resolves.toEqual(refused)
    expect(sessionMocks.validateLegacyUserSession).not.toHaveBeenCalled()
    // The same token, unexpired, gets in: the expiry is what refused it.
    await expect(as(v1(nowSeconds), 'revoke_cleanup')).resolves.toMatchObject({ contract: 'v1' })
  })

  it('enforces minimum client before live authority work', async () => {
    const token = v1Token()
    const minimum = policy({
      minimumClientVersion: '2.3.0',
      enforceMinimumClient: true,
    })

    await expect(
      authenticateExternalUserSession(token, {
        purpose: 'protected',
        policy: minimum,
        client: { version: '2.2.9' },
      })
    ).resolves.toEqual({ status: 'upgrade_required', reason: 'minimum_client_version' })
    expect(sessionMocks.validateLegacyUserSession).not.toHaveBeenCalled()
  })

  it('renews only when acceptance and issuance are both effective', async () => {
    const identity = validIdentity()
    const token = v2Token(identity)
    sessionMocks.renewUserSession.mockResolvedValue({
      token: 'synthetic-successor',
      expiresInSeconds: 3600,
      identity,
    })

    await expect(renewExternalUserSession(token, { policy: policy() })).resolves.toEqual({
      status: 'invalid',
      reason: 'session_renewal_unavailable',
    })
    await expect(
      renewExternalUserSession(token, {
        policy: policy({ issueV2: true, renewV2: true }),
      })
    ).resolves.toMatchObject({ status: 'renewed', session: { token: 'synthetic-successor' } })
  })

  it('refuses to renew for a client below the minimum version, before any session work', async () => {
    const token = v2Token()
    const minimum = policy({
      issueV2: true,
      renewV2: true,
      minimumClientVersion: '2.3.0',
      enforceMinimumClient: true,
    })
    sessionMocks.renewUserSession.mockResolvedValue({
      token: 'synthetic-successor',
      expiresInSeconds: 3600,
      identity: validIdentity(),
    })

    for (const client of [{ version: '2.2.9' }, {}, undefined]) {
      await expect(renewExternalUserSession(token, { policy: minimum, client })).resolves.toEqual({
        status: 'upgrade_required',
        reason: 'minimum_client_version',
      })
    }
    expect(sessionMocks.renewUserSession).not.toHaveBeenCalled()

    await expect(
      renewExternalUserSession(token, { policy: minimum, client: { version: '2.3.0' } })
    ).resolves.toMatchObject({ status: 'renewed' })
  })
})

describe('externalSessionUserIdForRateLimit', () => {
  it('keys V1 and V2 sessions on the signed user, never on a shared fallback', () => {
    const identity = validIdentity()
    expect(externalSessionUserIdForRateLimit(v2Token(identity))).toBe(identity.userId)
    expect(externalSessionUserIdForRateLimit(v1Token())).toBe(userId)
    expect(externalSessionUserIdForRateLimit('not-a-session-token')).toBeNull()
  })
})

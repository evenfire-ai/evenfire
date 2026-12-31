import { describe, expect, it } from 'vitest'
import jwt from 'jsonwebtoken'
import { generateKeyPairSync } from 'node:crypto'
import { KeyConfigError, loadVerificationKey } from './keys'
import { GfsAuthError, verifyGfsToken } from './verify'

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})
const otherPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})

const key = loadVerificationKey(publicKey)
const AUD = 'gfs-controller'

function sign(
  payload: Record<string, unknown>,
  opts: {
    keyid?: string
    audience?: string
    issuer?: string
    expiresIn?: number
    signer?: string
  } = {}
): string {
  return jwt.sign(payload, opts.signer ?? privateKey, {
    algorithm: 'RS256',
    keyid: opts.keyid ?? key.keyId,
    audience: opts.audience ?? AUD,
    issuer: opts.issuer ?? 'control-api',
    expiresIn: opts.expiresIn ?? 300,
  })
}

function signWithLifetimeClaims(payload: Record<string, unknown>): string {
  return jwt.sign(payload, privateKey, {
    algorithm: 'RS256',
    keyid: key.keyId,
    audience: AUD,
    issuer: 'control-api',
    noTimestamp: true,
  })
}

const goodPayload = {
  sub: 'user-1',
  drive: 'main',
  scopes: ['gfs.read'],
  pathBindings: [{ path: '/org', permissions: ['read'] }],
}

const DESKTOP_USER_ID = '11111111-1111-4111-8111-111111111111'
const CONTROL_ADMIN_ID = '22222222-2222-4222-8222-222222222222'
const linkedAdminAuthority = {
  desktopUserId: DESKTOP_USER_ID,
  controlAdminId: CONTROL_ADMIN_ID,
  authoritySource: 'linked-admin',
  linkLineageId: '33333333-3333-4333-8333-333333333333',
  linkGeneration: 1,
  desktopUserGeneration: 1,
}

function v2Authority(iat: number, exp: number) {
  return {
    binding: {
      version: 2,
      userId: DESKTOP_USER_ID,
      sid: '44444444-4444-4444-8444-444444444444',
      sessionVersion: 1,
      delegationJti: '55555555-5555-4555-8555-555555555555',
      operationId: 'gfs.read',
      resource: {
        environmentId: 'development:local-cluster',
        type: 'gfs_resource',
        canonicalId: 'gfs_resource:66666666-6666-4666-8666-666666666666',
        logicalId: '66666666-6666-4666-8666-666666666666',
        displayName: 'document',
      },
      target: { drive: 'main', resourceId: '66666666-6666-4666-8666-666666666666' },
      targetHash: 'ath2_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      accessPathId: 'ap1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      authorizationRevision: 'ar1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      pathKind: 'direct',
      effectiveTeamId: null,
      behaviorBindingHash: 'bh2_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    sourceIssuedAt: iat - 1,
    sourceExpiresAt: exp - 1,
  }
}

describe('loadVerificationKey', () => {
  it('FAILS CLOSED when the public key is absent', () => {
    expect(() => loadVerificationKey('')).toThrow(KeyConfigError)
    expect(() => loadVerificationKey('   ')).toThrow(KeyConfigError)
  })
})

describe('verifyGfsToken', () => {
  it('accepts a well-formed token and returns the claims', () => {
    const claims = verifyGfsToken(sign(goodPayload), { key, audience: AUD })
    expect(claims.sub).toBe('user-1')
    expect(claims.drive).toBe('main')
    expect(claims.scopes).toEqual(['gfs.read'])
    expect(claims.pathBindings).toEqual([{ path: '/org', permissions: ['read'] }])
    expect(claims.exp - claims.iat).toBe(300)
  })

  it('preserves the authoritative auth generation for downstream lifecycle checks', () => {
    const claims = verifyGfsToken(sign({ ...goodPayload, authGeneration: 7 }), {
      key,
      audience: AUD,
    })
    expect(claims.authGeneration).toBe(7)
  })

  it('accepts complete v2 provenance issued before its filesystem wrapper', () => {
    const now = Math.floor(Date.now() / 1000)
    const token = sign({
      ...goodPayload,
      sub: DESKTOP_USER_ID,
      principalType: 'user',
      authGeneration: 1,
      actionAuthority: v2Authority(now, now + 600),
    })
    const claims = verifyGfsToken(token, { key, audience: AUD })
    expect(claims.actionAuthority?.binding.operationId).toBe('gfs.read')
    expect(claims.actionAuthority?.sourceIssuedAt).toBe(now - 1)
    expect(claims.actionAuthority?.sourceExpiresAt).toBeGreaterThan(claims.exp)
  })

  it('rejects a signed child that expires after its source authority', () => {
    const now = Math.floor(Date.now() / 1000)
    const token = sign(
      {
        ...goodPayload,
        sub: DESKTOP_USER_ID,
        principalType: 'user',
        authGeneration: 1,
        actionAuthority: v2Authority(now, now + 60),
      },
      { expiresIn: 300 }
    )
    expect(() => verifyGfsToken(token, { key, audience: AUD })).toThrow(/actionAuthority/)
  })

  it('rejects incomplete v2 provenance instead of treating it as legacy', () => {
    const token = sign({
      ...goodPayload,
      sub: DESKTOP_USER_ID,
      actionAuthority: { binding: { version: 2 } },
    })
    expect(() => verifyGfsToken(token, { key, audience: AUD })).toThrow(/actionAuthority/)
  })

  it.each([0, -1, Number.MAX_SAFE_INTEGER + 1, 1.5])(
    'rejects an invalid auth generation: %s',
    authGeneration => {
      expect(() =>
        verifyGfsToken(sign({ ...goodPayload, principalType: 'user', authGeneration }), {
          key,
          audience: AUD,
        })
      ).toThrow(/authGeneration/)
    }
  )

  it('REJECTS a token signed by a different key (bad signature)', () => {
    const token = sign(goodPayload, { signer: otherPair.privateKey })
    expect(() => verifyGfsToken(token, { key, audience: AUD })).toThrow(GfsAuthError)
  })

  it('REJECTS the wrong audience', () => {
    const token = sign(goodPayload, { audience: 'rpc-proxy' })
    expect(() => verifyGfsToken(token, { key, audience: AUD })).toThrow(GfsAuthError)
  })

  it('REJECTS the wrong issuer', () => {
    const token = sign(goodPayload, { issuer: 'someone-else' })
    expect(() => verifyGfsToken(token, { key, audience: AUD })).toThrow(GfsAuthError)
  })

  it('REJECTS an expired token', () => {
    const token = sign(goodPayload, { expiresIn: -10 })
    expect(() => verifyGfsToken(token, { key, audience: AUD })).toThrow(GfsAuthError)
  })

  it('REJECTS a token whose kid does not match the configured key', () => {
    const token = sign(goodPayload, { keyid: 'not-the-thumbprint' })
    expect(() => verifyGfsToken(token, { key, audience: AUD })).toThrow(/kid does not match/)
  })

  it('REJECTS a token missing kid entirely', () => {
    const token = jwt.sign(goodPayload, privateKey, {
      algorithm: 'RS256',
      audience: AUD,
      issuer: 'control-api',
      expiresIn: 300,
    })
    expect(() => verifyGfsToken(token, { key, audience: AUD })).toThrow(GfsAuthError)
  })

  it('REJECTS an unknown scope (no privilege smuggling)', () => {
    const token = sign({ ...goodPayload, scopes: ['gfs.read', 'gfs.superuser'] })
    expect(() => verifyGfsToken(token, { key, audience: AUD })).toThrow(/invalid scope/)
  })

  it('REJECTS missing sub / drive / scopes', () => {
    expect(() =>
      verifyGfsToken(sign({ drive: 'main', scopes: [] }), { key, audience: AUD })
    ).toThrow(GfsAuthError)
    expect(() => verifyGfsToken(sign({ sub: 'u', scopes: [] }), { key, audience: AUD })).toThrow(
      GfsAuthError
    )
    expect(() => verifyGfsToken(sign({ sub: 'u', drive: 'main' }), { key, audience: AUD })).toThrow(
      GfsAuthError
    )
  })

  it('REJECTS malformed pathBindings', () => {
    const token = sign({ ...goodPayload, pathBindings: [{ path: 42, permissions: ['read'] }] })
    expect(() => verifyGfsToken(token, { key, audience: AUD })).toThrow(GfsAuthError)
  })

  it('REJECTS a garbage token string', () => {
    expect(() => verifyGfsToken('not-a-jwt', { key, audience: AUD })).toThrow(GfsAuthError)
  })

  it('accepts a complete signed linked-admin broker claim without conflating token subject and actor', () => {
    const claims = verifyGfsToken(
      sign({
        ...goodPayload,
        sub: CONTROL_ADMIN_ID,
        principalType: 'control-admin',
        brokeredAuthority: linkedAdminAuthority,
      }),
      { key, audience: AUD }
    )

    expect(claims.sub).toBe(CONTROL_ADMIN_ID)
    expect(claims.brokeredAuthority).toEqual(linkedAdminAuthority)
  })

  it.each([
    { desktopUserId: DESKTOP_USER_ID, controlAdminId: CONTROL_ADMIN_ID },
    { ...linkedAdminAuthority, authoritySource: 'user-session' },
    { ...linkedAdminAuthority, desktopUserId: 'not-a-uuid' },
    { ...linkedAdminAuthority, controlAdminId: 'not-a-uuid' },
  ])('rejects malformed brokered authority metadata: %j', brokeredAuthority => {
    const token = sign({ ...goodPayload, sub: CONTROL_ADMIN_ID, brokeredAuthority })
    expect(() => verifyGfsToken(token, { key, audience: AUD })).toThrow(GfsAuthError)
  })

  it('rejects broker metadata whose effective admin differs from the signed token subject', () => {
    const token = sign({
      ...goodPayload,
      sub: DESKTOP_USER_ID,
      principalType: 'control-admin',
      brokeredAuthority: linkedAdminAuthority,
    })
    expect(() => verifyGfsToken(token, { key, audience: AUD })).toThrow(GfsAuthError)
  })

  it('rejects broker metadata without explicit control-admin provenance', () => {
    const token = sign({
      ...goodPayload,
      sub: CONTROL_ADMIN_ID,
      brokeredAuthority: linkedAdminAuthority,
    })
    expect(() => verifyGfsToken(token, { key, audience: AUD })).toThrow(
      /requires control-admin principalType/
    )
  })

  it('accepts the signed user principal marker and rejects unknown markers', () => {
    expect(
      verifyGfsToken(sign({ ...goodPayload, principalType: 'user' }), { key, audience: AUD })
        .principalType
    ).toBe('user')
    expect(() =>
      verifyGfsToken(sign({ ...goodPayload, principalType: 'operator' }), { key, audience: AUD })
    ).toThrow(/invalid principalType/)
  })
})

describe('verifyGfsToken for an administrator who is a member account', () => {
  const memberAdmin = {
    ...goodPayload,
    sub: CONTROL_ADMIN_ID,
    principalType: 'control-admin',
    regime: 'canonical_admin',
    adminGeneration: '7',
  }
  const verify = (payload: Record<string, unknown>) =>
    verifyGfsToken(sign(payload), { key, audience: AUD })
  const without = (claim: keyof typeof memberAdmin) => {
    const { [claim]: _, ...rest } = memberAdmin
    return rest
  }

  it.each([
    ['direct', memberAdmin],
    ['brokered', { ...memberAdmin, brokeredAuthority: linkedAdminAuthority }],
  ])('passes on the regime and the generation of a %s token', (_form, payload) => {
    const claims = verify(payload)
    expect(claims).toMatchObject({
      sub: CONTROL_ADMIN_ID,
      principalType: 'control-admin',
      regime: 'canonical_admin',
      adminGeneration: '7',
    })
    expect(claims).not.toHaveProperty('authGeneration')
  })

  it('keeps a generation that a number could not hold', () => {
    const adminGeneration = '9007199254740993'
    expect(verify({ ...memberAdmin, adminGeneration }).adminGeneration).toBe(adminGeneration)
  })

  it('adds nothing to a token without a regime', () => {
    const claims = verify({
      ...goodPayload,
      sub: CONTROL_ADMIN_ID,
      principalType: 'control-admin',
      authGeneration: 3,
    })
    expect(claims).not.toHaveProperty('regime')
    expect(claims).not.toHaveProperty('adminGeneration')
  })

  it.each([
    ['an unknown regime', { ...memberAdmin, regime: 'control_admin' }],
    ['an empty regime', { ...memberAdmin, regime: '' }],
    ['a regime that is null', { ...memberAdmin, regime: null }],
    ['a generation without a regime', without('regime')],
    ['a regime without a generation', without('adminGeneration')],
    ['a generation that is a number', { ...memberAdmin, adminGeneration: 7 }],
    ['a generation that is null', { ...memberAdmin, adminGeneration: null }],
    ['the generation zero', { ...memberAdmin, adminGeneration: '0' }],
    ['a generation with a leading zero', { ...memberAdmin, adminGeneration: '07' }],
    ['a generation with a sign', { ...memberAdmin, adminGeneration: '+7' }],
    ['a generation with a space', { ...memberAdmin, adminGeneration: '7 ' }],
    ['the generation of an old account as well', { ...memberAdmin, authGeneration: 3 }],
    [
      'the generation of an old account as well, in a brokered token',
      { ...memberAdmin, authGeneration: 3, brokeredAuthority: linkedAdminAuthority },
    ],
    ['the principal type of a user', { ...memberAdmin, principalType: 'user' }],
    ['no principal type', without('principalType')],
    ['a subject that is not a UUID', { ...memberAdmin, sub: 'host:1st:mcp-host/standalone' }],
  ])('refuses %s', (_name, payload) => {
    expect(() => verify(payload)).toThrow(GfsAuthError)
    expect(verify(memberAdmin).regime).toBe('canonical_admin')
  })
})

describe('verifyGfsToken lifetime claim requirements', () => {
  it('REJECTS a signed sample with no expiration', () => {
    const sample = signWithLifetimeClaims(goodPayload)
    expect(() => verifyGfsToken(sample, { key, audience: AUD })).toThrow(GfsAuthError)
  })

  it('REJECTS a signed sample with no issuance time', () => {
    const sample = signWithLifetimeClaims({
      ...goodPayload,
      exp: Math.floor(Date.now() / 1000) + 300,
    })
    expect(() => verifyGfsToken(sample, { key, audience: AUD })).toThrow(GfsAuthError)
  })

  it('REJECTS a signed sample whose lifetime is not positive', () => {
    const now = Math.floor(Date.now() / 1000)
    const sample = signWithLifetimeClaims({ ...goodPayload, iat: now, exp: now })
    expect(() => verifyGfsToken(sample, { key, audience: AUD })).toThrow(GfsAuthError)
  })
})

describe('verifyGfsToken path binding requirements', () => {
  it('normalizes one trailing slash', () => {
    const claims = verifyGfsToken(
      sign({ ...goodPayload, pathBindings: [{ path: '/org/eng/', permissions: ['read'] }] }),
      { key, audience: AUD }
    )
    expect(claims.pathBindings).toEqual([{ path: '/org/eng', permissions: ['read'] }])
  })

  it.each(['', 'org/eng', '////', '/org//eng', '/org/../secret'])(
    'REJECTS path binding %s',
    path => {
      const sample = sign({ ...goodPayload, pathBindings: [{ path, permissions: ['read'] }] })
      expect(() => verifyGfsToken(sample, { key, audience: AUD })).toThrow(GfsAuthError)
    }
  )
})

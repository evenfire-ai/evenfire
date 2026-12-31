import { describe, expect, it } from 'vitest'
import type { CanonicalAdminProof } from '../src/services/identity/adminProof.js'
import { parseStoredAdminProof } from '../src/services/identity/storedAdminProof.js'
import { signCanonicalAdminToken, verifyAdminToken } from '../src/utils/auth/adminAuthToken.js'

const PROOF: CanonicalAdminProof = {
  kind: 'canonical_admin',
  userId: '0b0f6c3e-5f0a-4c39-9d56-0a8a2f1c7e11',
  generation: '3',
  jti: '6a2f7a0e-90a5-4f0b-8f43-1f5c8a3d2b10',
  exp: 1_900_000_000,
  iat: 1_899_990_000,
}

const without = (field: keyof CanonicalAdminProof) => {
  const { [field]: _left, ...rest } = PROOF
  return rest
}

describe('parseStoredAdminProof', () => {
  it('gives back the proof of a session after it was stored as JSON', () => {
    const proof = verifyAdminToken(signCanonicalAdminToken(PROOF.userId, '9007199254740993'))?.proof
    expect(proof?.generation).toBe('9007199254740993')
    expect(parseStoredAdminProof(JSON.parse(JSON.stringify(proof)))).toEqual(proof)
  })

  it('accepts a token without an issue time, but not a proof that lost the field', () => {
    expect(parseStoredAdminProof({ ...PROOF, iat: null })).toEqual({ ...PROOF, iat: null })
    expect(parseStoredAdminProof(without('iat'))).toBe('unreadable')
  })

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['null', null],
    ['an empty object', {}],
    ['a list', [PROOF]],
    ['the JSON text of a proof', JSON.stringify(PROOF)],
    ['the word for an old account', 'old_account'],
    ['the word for a member', 'member'],
    ['an additional field', { ...PROOF, role: 'admin' }],
    ['no kind', without('kind')],
    ['another kind', { ...PROOF, kind: 'control_admin' }],
    ['no user', without('userId')],
    ['a user id that is not a UUID', { ...PROOF, userId: 'someone' }],
    ['a user id with something after it', { ...PROOF, userId: `${PROOF.userId}\n` }],
    ['no generation', without('generation')],
    ['a generation that is a number', { ...PROOF, generation: 3 }],
    ['generation zero', { ...PROOF, generation: '0' }],
    ['a generation with a leading zero', { ...PROOF, generation: '03' }],
    ['a generation with something after it', { ...PROOF, generation: '3\n' }],
    ['no session id', without('jti')],
    ['an empty session id', { ...PROOF, jti: '' }],
    ['no expiry', without('exp')],
    ['an expiry that is text', { ...PROOF, exp: '1900000000' }],
    ['an expiry that is null', { ...PROOF, exp: null }],
    ['an expiry with a fraction', { ...PROOF, exp: 1.5 }],
    ['an expiry that is no number', { ...PROOF, exp: Number.NaN }],
    ['an issue time that is text', { ...PROOF, iat: '1899990000' }],
    ['an issue time that is no number', { ...PROOF, iat: Number.POSITIVE_INFINITY }],
  ])('refuses %s', (_name, value) => {
    expect(parseStoredAdminProof(value)).toBe('unreadable')
  })
})

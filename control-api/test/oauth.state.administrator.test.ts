import { describe, expect, it } from 'vitest'
import { createHmac } from 'node:crypto'
import {
  type SignStateInput,
  signOAuthState,
  starterOfOAuthState,
  verifyOAuthStateSignature,
} from '../src/oauth/state.js'
import type { CanonicalAdminProof } from '../src/services/identity/adminProof.js'

/**
 * The state of a consent that an administrator starts for a recipe keeps the proof
 * of that administrator, because the provider sends the browser back without the
 * session. The callback has to know who started before it stores anything.
 */

const SECRET = 'fixture-state-hmac-secret-of-32-bytes'

const PROOF: CanonicalAdminProof = {
  kind: 'canonical_admin',
  userId: '0b6a1f7e-3c55-4d0e-9a53-6b1f0c9d2e11',
  generation: '7',
  jti: 'fixture-session',
  exp: 1_900_000_000,
  iat: 1_800_000_000,
}

const RECIPE = {
  recipeNamespace: 'sandbox-recipes',
  recipeName: 'crm',
  userId: PROOF.userId,
  oauthClientId: 'salesforce',
  background: false,
}
const SERVICE: SignStateInput = { ...RECIPE, grantKind: 'service' }

const payloadOf = (state: string) =>
  JSON.parse(Buffer.from(state.split('.')[1]!, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >

/** A validly signed state whose payload another release, or a defect, has written. */
function signed(changes: Record<string, unknown>, input: SignStateInput = SERVICE): string {
  const payload = Buffer.from(
    JSON.stringify({ ...payloadOf(signOAuthState(SECRET, input)), ...changes })
  ).toString('base64url')
  const signature = createHmac('sha256', SECRET).update(`v1.${payload}`).digest('base64url')
  return `v1.${payload}.${signature}`
}

function claimsOf(state: string) {
  const verified = verifyOAuthStateSignature(SECRET, state)
  if (verified.kind !== 'ok') throw new Error(`the state is refused: ${verified.kind}`)
  return verified.claims
}

describe('who started a consent, as its signed state says', () => {
  it('is the administrator with the whole proof of the session', () => {
    const claims = claimsOf(signOAuthState(SECRET, { ...SERVICE, adminProof: PROOF }))
    expect(starterOfOAuthState(claims)).toEqual(PROOF)
  })

  it('is an old account when the state for a recipe has no proof', () => {
    const state = signOAuthState(SECRET, SERVICE)
    // The state of a deployment with old accounts stays what it was.
    expect(Object.keys(payloadOf(state))).toEqual([
      'recipeNamespace',
      'recipeName',
      'userId',
      'oauthClientId',
      'grantKind',
      'background',
      'expiresAt',
      'nonce',
    ])
    expect(starterOfOAuthState(claimsOf(state))).toBe('old_account')
  })

  it.each<[string, SignStateInput]>([
    ['a recipe', { ...RECIPE, grantKind: 'user' }],
    [
      'a connector',
      {
        subjectKind: 'mcp',
        mcpServerName: 'drive',
        userId: PROOF.userId,
        oauthClientId: 'drive-client',
        crUid: 'fixture-uid',
        grantKind: 'user',
        background: false,
      },
    ],
  ])('is a member who consents for themselves to %s', (_what, input) => {
    expect(starterOfOAuthState(claimsOf(signOAuthState(SECRET, input)))).toBe('member')
  })

  const { iat: _iat, ...withoutIssueTime } = PROOF
  it.each<[string, unknown]>([
    ['nothing', null],
    ['a text', 'canonical_admin'],
    ['no issue time', withoutIssueTime],
    ['one field more', { ...PROOF, role: 'admin' }],
    ['a generation as a number', { ...PROOF, generation: 7 }],
  ])('is not guessed from an unreadable proof: %s', (_what, adminProof) => {
    expect(verifyOAuthStateSignature(SECRET, signed({ adminProof }))).toEqual({
      kind: 'invalid_format',
    })
  })

  it.each<[string, SignStateInput]>([
    ['a member', { ...RECIPE, grantKind: 'user' }],
    [
      'a connector',
      {
        subjectKind: 'mcp',
        mcpServerName: 'drive',
        userId: PROOF.userId,
        oauthClientId: 'drive-client',
        crUid: 'fixture-uid',
        grantKind: 'service',
        background: false,
      },
    ],
  ])('contradicts itself with a proof in the state of %s', (_what, input) => {
    expect(verifyOAuthStateSignature(SECRET, signed({ adminProof: PROOF }, input))).toEqual({
      kind: 'invalid_format',
    })
  })
})

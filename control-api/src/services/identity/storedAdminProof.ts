// Apart from adminProof.ts, which queries the database: db.ts loads this module
// with the sign-in states of a Codex subscription, and so it must not import db.ts.
import type { CanonicalAdminProof } from './adminProof.js'

const PROOF_FIELDS = ['exp', 'generation', 'iat', 'jti', 'kind', 'userId']
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/**
 * Reads a proof that was kept as JSON until a provider sends the browser back.
 * It is still a claim then, and has to be checked like one from a session.
 *
 * Every other shape is `unreadable`, an additional or a missing field included.
 * The caller refuses it. It is a word, because null would be easy to mistake for a
 * state without a proof, which is one of an old account.
 */
export function parseStoredAdminProof(value: unknown): CanonicalAdminProof | 'unreadable' {
  if (typeof value !== 'object' || value === null) return 'unreadable'
  if (Object.keys(value).sort().join() !== PROOF_FIELDS.join()) return 'unreadable'
  const { kind, userId, generation, jti, exp, iat } = value as Record<string, unknown>
  if (
    kind !== 'canonical_admin' ||
    typeof userId !== 'string' ||
    !UUID.test(userId) ||
    typeof generation !== 'string' ||
    !/^[1-9]\d*$/.test(generation) ||
    typeof jti !== 'string' ||
    jti === '' ||
    !Number.isSafeInteger(exp) ||
    (iat !== null && !Number.isSafeInteger(iat))
  ) {
    return 'unreadable'
  }
  return { kind, userId, generation, jti, exp: exp as number, iat: iat as number | null }
}

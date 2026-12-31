/**
 * What a failed creation says about a key that exists all the same, or null. Nobody has seen
 * the key, and it could not be revoked: control-api names it in a sentence.
 */
export function registryKeyMayExist(error: unknown): string | null {
  const { code, detail } = (error ?? {}) as { code?: string; detail?: string }
  return code === 'registry_key_may_exist' && detail ? detail : null
}

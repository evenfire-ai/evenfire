import { decryptAes256Gcm, deriveAes256GcmKey, encryptAes256Gcm } from '../../oauth/encryption.js'

const KEY_VERSION_PATTERN = /^[A-Za-z0-9._-]{1,32}$/

export type SessionCatalogTitleCryptoConfig =
  | { available: false }
  | { available: true; key: Buffer; keyVersion: string }

export type EncryptedTitle = { ciphertext: Buffer; nonce: Buffer; keyVersion: string }

export type TitleIdentity = { hostRef: string; userId: string; chatId: string }

/**
 * A missing or malformed key makes titles unavailable instead of failing the
 * process: the catalog still serves sessions, just without titles.
 */
export function sessionCatalogTitleCryptoConfig(
  env: NodeJS.ProcessEnv = process.env
): SessionCatalogTitleCryptoConfig {
  const keyVersion = env.SESSION_CATALOG_TITLE_KEY_VERSION?.trim() || 'v1'
  const keyHex = env.SESSION_CATALOG_TITLE_ENCRYPTION_KEY?.trim()
  if (!keyHex || !KEY_VERSION_PATTERN.test(keyVersion)) return { available: false }
  let key: Buffer
  try {
    key = deriveAes256GcmKey(keyHex)
  } catch {
    // The derive error only says the hex is malformed; it is reported as
    // unavailability (the title_unavailable metric) rather than a crash.
    return { available: false }
  }
  return { available: true, key, keyVersion }
}

// The identity and key version are bound as AAD so a ciphertext copied to
// another session row, or read under another key version, fails to decrypt.
function titleAad(identity: TitleIdentity, keyVersion: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      hostRef: identity.hostRef,
      userId: identity.userId,
      chatId: identity.chatId,
      keyVersion,
    }),
    'utf8'
  )
}

export function encryptTitle(
  config: Extract<SessionCatalogTitleCryptoConfig, { available: true }>,
  identity: TitleIdentity,
  title: string
): EncryptedTitle {
  const envelope = encryptAes256Gcm(
    config.key,
    Buffer.from(title, 'utf8'),
    titleAad(identity, config.keyVersion)
  )
  return { ciphertext: envelope.ciphertext, nonce: envelope.nonce, keyVersion: config.keyVersion }
}

/**
 * Never throws: a row written under another key version, or one that fails
 * authentication, reads as "no title" until the Host writes the session again.
 */
export function decryptTitle(
  config: SessionCatalogTitleCryptoConfig,
  identity: TitleIdentity,
  stored: { ciphertext: Buffer | null; nonce: Buffer | null; keyVersion: string | null }
): string | null {
  if (!config.available) return null
  if (!stored.ciphertext || !stored.nonce || stored.keyVersion !== config.keyVersion) return null
  try {
    return decryptAes256Gcm(
      config.key,
      { nonce: stored.nonce, ciphertext: stored.ciphertext },
      titleAad(identity, config.keyVersion)
    ).toString('utf8')
  } catch {
    // An authentication failure means the row is unreadable under the current
    // key; the absent title is the documented outcome, not an error to raise.
    return null
  }
}

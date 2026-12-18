import type { Logger } from 'pino'
import { decryptAes256Gcm, deriveAes256GcmKey, encryptAes256Gcm } from '../../oauth/encryption.js'

const KEY_VERSION_PATTERN = /^[A-Za-z0-9._-]{1,32}$/

export type SessionCatalogTitleCryptoConfig =
  | { available: false }
  | { available: true; key: Buffer; keyVersion: string }

export type EncryptedTitle = { ciphertext: Buffer; nonce: Buffer; keyVersion: string }

export type TitleIdentity = { hostRef: string; userId: string; chatId: string }

/** Why titles are unavailable: the key is unset, or set but unusable. */
export type SessionCatalogTitleKeyProblem = 'key_absent' | 'key_malformed' | 'key_version_malformed'

/**
 * Reads the title key from the environment. A missing or malformed key makes
 * titles unavailable instead of failing the process: the catalog still serves
 * sessions, just without titles. `problem` says which, never the key itself.
 */
export function inspectSessionCatalogTitleKey(env: NodeJS.ProcessEnv = process.env): {
  config: SessionCatalogTitleCryptoConfig
  problem: SessionCatalogTitleKeyProblem | null
} {
  const keyVersion = env.SESSION_CATALOG_TITLE_KEY_VERSION?.trim() || 'v1'
  const keyHex = env.SESSION_CATALOG_TITLE_ENCRYPTION_KEY?.trim()
  if (!keyHex) return { config: { available: false }, problem: 'key_absent' }
  if (!KEY_VERSION_PATTERN.test(keyVersion)) {
    return { config: { available: false }, problem: 'key_version_malformed' }
  }
  let key: Buffer
  try {
    key = deriveAes256GcmKey(keyHex)
  } catch {
    // The derive error only says the hex is malformed; it is reported as
    // unavailability (the startup warning and the title_unavailable metric)
    // rather than a crash.
    return { config: { available: false }, problem: 'key_malformed' }
  }
  return { config: { available: true, key, keyVersion }, problem: null }
}

export function sessionCatalogTitleCryptoConfig(
  env: NodeJS.ProcessEnv = process.env
): SessionCatalogTitleCryptoConfig {
  return inspectSessionCatalogTitleKey(env).config
}

/**
 * Warns once at startup when titles will be unavailable, so a missing or
 * malformed key in a deployment shows before the first batch with titles.
 */
export function warnIfSessionCatalogTitlesUnavailable(
  log: Pick<Logger, 'warn'>,
  env: NodeJS.ProcessEnv = process.env
): void {
  const { problem } = inspectSessionCatalogTitleKey(env)
  if (problem === null) return
  log.warn(
    { event: 'session_catalog_titles_unavailable', reason: problem },
    'session catalog titles are disabled: the title encryption key is not usable'
  )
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

/** Why a stored title could not be read under the current key. */
export type TitleUnreadableReason = 'key_unavailable' | 'key_version' | 'auth_failed'

export type TitleRead = { title: string | null; unreadable: TitleUnreadableReason | null }

/**
 * Never throws: a row written under another key version, or one that fails
 * authentication, reads as "no title" until the Host writes the session again.
 * `unreadable` says why a stored title was not returned; a row stored without
 * a title is simply absent.
 */
export function readTitle(
  config: SessionCatalogTitleCryptoConfig,
  identity: TitleIdentity,
  stored: { ciphertext: Buffer | null; nonce: Buffer | null; keyVersion: string | null }
): TitleRead {
  if (!stored.ciphertext || !stored.nonce) return { title: null, unreadable: null }
  if (!config.available) return { title: null, unreadable: 'key_unavailable' }
  if (stored.keyVersion !== config.keyVersion) return { title: null, unreadable: 'key_version' }
  try {
    const title = decryptAes256Gcm(
      config.key,
      { nonce: stored.nonce, ciphertext: stored.ciphertext },
      titleAad(identity, config.keyVersion)
    ).toString('utf8')
    return { title, unreadable: null }
  } catch {
    // An authentication failure means the row is unreadable under the current
    // key; the absent title is the documented outcome, not an error to raise.
    return { title: null, unreadable: 'auth_failed' }
  }
}

export function decryptTitle(
  config: SessionCatalogTitleCryptoConfig,
  identity: TitleIdentity,
  stored: { ciphertext: Buffer | null; nonce: Buffer | null; keyVersion: string | null }
): string | null {
  return readTitle(config, identity, stored).title
}

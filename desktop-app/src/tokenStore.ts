import { app, safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const SERVICE = 'Evenfire'
/**
 * Legacy single global slot (pre per-environment scoping). Read once for a
 * best-effort migration into the active environment's slot, then deleted.
 */
const LEGACY_ACCOUNT = 'session-token'

/**
 * Written over a keychain entry that could not be deleted. It cannot be empty,
 * because keytar refuses an empty password. An app version that does not know it
 * sends it as a bearer token, which names no session and so can revoke none: that
 * version clears the slot on a 401 and keeps it on any other failure.
 */
const CLEARED_ENTRY = '__evenfire_session_cleared__'

type OperationRelease = () => void
type OperationAdmission = OperationRelease | Promise<OperationRelease> | null

let tokenStoreAdmissionClosed = false
const activeTokenStoreOperations = new Set<symbol>()
const queuedTokenStoreOperations: Array<() => void> = []
const tokenStoreDrainWaiters = new Set<() => void>()

function trackTokenStoreOperation(): OperationRelease {
  const operation = Symbol('token-store-operation')
  activeTokenStoreOperations.add(operation)
  let released = false
  return () => {
    if (released) return
    released = true
    activeTokenStoreOperations.delete(operation)
    if (activeTokenStoreOperations.size === 0) {
      const waiters = [...tokenStoreDrainWaiters]
      tokenStoreDrainWaiters.clear()
      waiters.forEach(resolve => resolve())
    }
  }
}

function admitTokenStoreOperation(isolated: boolean): OperationAdmission {
  if (process.platform !== 'darwin' || isolated) return null
  if (!tokenStoreAdmissionClosed) return trackTokenStoreOperation()
  return new Promise(resolve => {
    queuedTokenStoreOperations.push(() => resolve(trackTokenStoreOperation()))
  })
}

/** Close admission before Electron's terminal will-quit boundary. */
export function closeTokenStoreAdmission(): boolean {
  if (process.platform !== 'darwin') return false
  tokenStoreAdmissionClosed = true
  return activeTokenStoreOperations.size > 0
}

/** Resolve after every operation admitted before shutdown has fully settled. */
export function waitForTokenStoreOperations(): Promise<void> {
  if (activeTokenStoreOperations.size === 0) return Promise.resolve()
  return new Promise(resolve => tokenStoreDrainWaiters.add(resolve))
}

/** Reopen admission and start queued calls after a deferred Quit is canceled. */
export function openTokenStoreAdmission(): void {
  if (!tokenStoreAdmissionClosed) return
  tokenStoreAdmissionClosed = false
  const queued = queuedTokenStoreOperations.splice(0)
  queued.forEach(admit => admit())
}

/**
 * Exact shape emitted by `resolveEnvKey` (config.ts): a `[a-z0-9_]` slug, a
 * `-` separator, and a 12-hex sha256 suffix. Every call site feeds `envKey`
 * straight into keychain account names and on-disk file names, so validate the
 * shape before interpolating — defense in depth mirroring the
 * `assertSafeFilesystemSegment` guard in chatStore/chatStoreBinding. Today all callers
 * pass sanitized `getActiveEnvKey()` output, so a mismatch signals a bug (or a
 * tampered value), never a normal input.
 */
const ENV_KEY_SHAPE = /^[a-z0-9_]+-[0-9a-f]{12}$/

function assertEnvKey(envKey: string): void {
  if (!ENV_KEY_SHAPE.test(envKey)) {
    throw new Error('Invalid envKey: unexpected shape')
  }
}

/**
 * Per-environment keychain account (spec §5.2). Each environment stores/reads
 * its OWN session token, so switching clusters never leaks env A's token into
 * env B. `envKey` is the stable, filesystem/keychain-safe key from
 * `resolveEnvKey`.
 */
function accountFor(envKey: string): string {
  const key = String(envKey || '').trim()
  return key ? `${LEGACY_ACCOUNT}::${key}` : LEGACY_ACCOUNT
}

type KeytarModule = {
  getPassword: (service: string, account: string) => Promise<string | null>
  setPassword: (service: string, account: string, password: string) => Promise<void>
  deletePassword: (service: string, account: string) => Promise<boolean>
}

function isKeytarModule(value: unknown): value is KeytarModule {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<KeytarModule>
  return (
    typeof candidate.getPassword === 'function' &&
    typeof candidate.setPassword === 'function' &&
    typeof candidate.deletePassword === 'function'
  )
}

/** Every keychain read goes through here, so that a cleared entry is absent for all of them. */
async function readKeychainToken(keytar: KeytarModule, account: string): Promise<string | null> {
  const stored = await keytar.getPassword(SERVICE, account)
  return stored && stored !== CLEARED_ENTRY ? stored : null
}

/**
 * Best effort, never rejects: a keychain that refuses the delete, its retry and
 * the overwrite leaves nothing else to try, and the caller still has files to clean.
 * Answers false in that case.
 */
async function discardKeychainToken(keytar: KeytarModule, account: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await keytar.deletePassword(SERVICE, account)
      return true
    } catch {
      // Retried once, then overwritten below.
    }
  }
  try {
    await keytar.setPassword(SERVICE, account, CLEARED_ENTRY)
    return true
  } catch {
    return false // The entry stays as it was.
  }
}

export type TokenStoreOptions = {
  /**
   * Development-isolation contract. The constructor only validates the declared
   * path; every operation verifies it against Electron's actual ready userData
   * directory before touching files. Isolated storage never uses keytar or the
   * shared home-directory fallback.
   */
  isolatedUserDataPath?: string
}

async function loadKeytar(): Promise<KeytarModule | null> {
  try {
    const mod = await import('keytar')
    if (isKeytarModule(mod)) {
      return mod
    }
    const defaultExport = (mod as { default?: unknown }).default
    if (isKeytarModule(defaultExport)) {
      return defaultExport
    }
    return null
  } catch {
    return null
  }
}

async function realPath(value: string): Promise<string> {
  return fs.realpath(value)
}

async function resolvedStorageBase(): Promise<string> {
  const base = app?.isReady() ? app.getPath('userData') : path.join(os.homedir(), '.evenfire')
  await fs.mkdir(base, { recursive: true })
  return base
}

function isUnsupportedDirectorySyncError(error: unknown): boolean {
  if (process.platform !== 'win32') return false
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EISDIR' || code === 'EPERM' || code === 'EINVAL' || code === 'ENOTSUP'
}

async function syncDirectory(directoryPath: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null
  try {
    handle = await fs.open(directoryPath, 'r')
    await handle.sync()
  } catch (error) {
    if (!isUnsupportedDirectorySyncError(error)) throw error
  } finally {
    await handle?.close()
  }
}

async function writeTokenFileAtomic(filePath: string, value: string | Uint8Array): Promise<void> {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null
  try {
    handle = await fs.open(temporaryPath, 'w', 0o600)
    await handle.writeFile(value)
    await handle.sync()
    await handle.close()
    handle = null
    await fs.rename(temporaryPath, filePath)
    await syncDirectory(path.dirname(filePath))
  } catch (error) {
    await handle?.close().catch(() => undefined)
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
}

async function removeTokenFileDurably(filePath: string): Promise<void> {
  await fs.unlink(filePath)
  await syncDirectory(path.dirname(filePath))
}

/**
 * Best effort, never rejects. A file that cannot be removed is emptied in place,
 * not replaced: a rename needs the same directory permission as the removal.
 */
async function discardTokenFile(filePath: string): Promise<void> {
  try {
    await removeTokenFileDurably(filePath)
  } catch {
    // Also reached when there is no file, which leaves nothing to empty. If this
    // fails too, nothing else can invalidate the file.
    await emptyTokenFile(filePath).catch(() => undefined)
  }
}

async function emptyTokenFile(filePath: string): Promise<void> {
  // Without O_NOFOLLOW, which Windows lacks, a link planted here would empty its target.
  const flags = fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0)
  const handle = await fs.open(filePath, flags)
  try {
    await handle.truncate(0)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Whether there is something in the file, or no way to know. */
async function mayHoldToken(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).size > 0
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

function canUseEncryption(): boolean {
  return Boolean(app?.isReady()) && safeStorage.isEncryptionAvailable()
}

/** The env key of a per-environment slot, or null for the legacy global one. */
type SlotKey = string | null

/**
 * `unknown` means that a store of the slot could not be read, so it may hold a
 * token. It is never `empty`: whatever replaces an empty slot would destroy it.
 */
type SlotRead =
  | { state: 'found'; token: string; discardSource: () => Promise<unknown> }
  | { state: 'empty' }
  | { state: 'unknown' }

export class TokenStore {
  private readonly isolatedUserDataPath: string | undefined

  constructor(options: TokenStoreOptions = {}) {
    const isolatedUserDataPath = options.isolatedUserDataPath
    if (
      isolatedUserDataPath !== undefined &&
      (!isolatedUserDataPath || !path.isAbsolute(isolatedUserDataPath))
    ) {
      throw new Error('Isolated token storage requires an absolute userData path')
    }
    this.isolatedUserDataPath = isolatedUserDataPath
  }

  private async verifiedStorageBase(): Promise<string> {
    if (this.isolatedUserDataPath === undefined) return resolvedStorageBase()
    if (!app?.isReady()) throw new Error('Isolated token storage requires Electron readiness')
    const actual = await realPath(app.getPath('userData'))
    const declared = await realPath(this.isolatedUserDataPath)
    if (actual !== declared) throw new Error('Isolated token storage directory mismatch')
    await fs.mkdir(actual, { recursive: true })
    return actual
  }

  private async tokenFiles(slot: SlotKey): Promise<{ encrypted: string; plain: string }> {
    const name = slot === null ? 'session-token' : `session-token-${slot}`
    const base = await this.verifiedStorageBase()
    return { encrypted: path.join(base, `${name}.enc`), plain: path.join(base, `${name}.json`) }
  }

  private async discardTokenFiles(slot: SlotKey): Promise<void> {
    let files: { encrypted: string; plain: string }
    try {
      files = await this.tokenFiles(slot)
    } catch {
      return // Nothing can be removed now.
    }
    await Promise.all([discardTokenFile(files.encrypted), discardTokenFile(files.plain)])
  }

  /** Also when nobody can look: the storage directory may be back at a later start. */
  private async filesMayHoldToken(slot: SlotKey): Promise<boolean> {
    try {
      const { encrypted, plain } = await this.tokenFiles(slot)
      return (await mayHoldToken(encrypted)) || (await mayHoldToken(plain))
    } catch {
      return true
    }
  }

  /**
   * Read the session token for `envKey`. Falls back keytar → safeStorage file,
   * optional older env-key aliases, then does a one-time best-effort migration
   * of the pre-per-env GLOBAL slot into this environment's slot.
   *
   * The legacy env-key aliases are explicit caller-provided upgrade paths, such
   * as REST-only `resolveEnvKey(rest)` → REST+RPC `resolveEnvKey(rest, rpc)`.
   * When one is found, it is copied to the new slot and deleted from the old
   * slot so it cannot be read into another runtime boundary later.
   *
   * A null does not mean that nothing is stored: the slot may be unreadable on
   * this start only, so a caller must not clear it because of a null.
   */
  async getSessionToken(
    envKey: string,
    options: { legacyEnvKeys?: readonly string[] } = {}
  ): Promise<string | null> {
    const admission = admitTokenStoreOperation(this.isolatedUserDataPath !== undefined)
    if (admission === null) return this.getSessionTokenInternal(envKey, options)
    const release = typeof admission === 'function' ? admission : await admission
    try {
      return await this.getSessionTokenInternal(envKey, options)
    } finally {
      release()
    }
  }

  private async getSessionTokenInternal(
    envKey: string,
    options: { legacyEnvKeys?: readonly string[] }
  ): Promise<string | null> {
    assertEnvKey(envKey)
    if (this.isolatedUserDataPath !== undefined) await this.verifiedStorageBase()
    const keytar = this.isolatedUserDataPath === undefined ? await loadKeytar() : null
    const current = await this.readSlot(envKey, keytar)
    if (current.state === 'found') return current.token
    // Migrating over an unreadable slot would replace a newer token with an older one.
    if (current.state === 'unknown') return null

    const legacyEnvKeys = (options.legacyEnvKeys ?? [])
      .map(key => String(key || '').trim())
      .filter(key => key && key !== envKey)
    const olderSlots: SlotKey[] = [...new Set(legacyEnvKeys)]
    if (this.isolatedUserDataPath === undefined) olderSlots.push(null)
    for (const slot of olderSlots) {
      if (slot !== null) assertEnvKey(slot)
      const older = await this.readSlot(slot, keytar)
      // The slots go from newest to oldest, so an unreadable one hides those after it.
      if (older.state === 'unknown') return null
      if (older.state === 'empty') continue
      try {
        await this.setSessionTokenInternal(older.token, envKey)
      } catch {
        return null // The source is intact, so a later read migrates it.
      }
      // Deleted once copied, so it can never be read into a second environment.
      await older.discardSource()
      return older.token
    }
    return null
  }

  /** Reads keytar, then the safeStorage file, then the plain-text file of one slot. */
  private async readSlot(slot: SlotKey, keytar: KeytarModule | null): Promise<SlotRead> {
    let unreadable = false
    if (keytar) {
      const account = accountFor(slot ?? '')
      try {
        const token = await readKeychainToken(keytar, account)
        if (token) {
          const discardSource = () => discardKeychainToken(keytar, account)
          return { state: 'found', token, discardSource }
        }
      } catch {
        // Packaged builds can fail keychain access depending on host policies.
        // The files of the same slot can still hold its token.
        unreadable = true
      }
    }

    // An emptied file holds no token, so only a file with content is decoded.
    const readers = [
      {
        kind: 'encrypted' as const,
        decode: (content: Buffer): unknown => {
          if (!canUseEncryption()) throw new Error('Token encryption is unavailable')
          return safeStorage.decryptString(content)
        },
      },
      {
        kind: 'plain' as const,
        decode: (content: Buffer): unknown =>
          (JSON.parse(content.toString('utf8')) as { token?: unknown }).token,
      },
    ]
    for (const { kind, decode } of readers) {
      try {
        const file = (await this.tokenFiles(slot))[kind]
        const content = await fs.readFile(file)
        const token = content.length > 0 ? decode(content) : null
        if (typeof token === 'string' && token) {
          return { state: 'found', token, discardSource: () => discardTokenFile(file) }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadable = true
      }
    }
    return { state: unreadable ? 'unknown' : 'empty' }
  }

  async setSessionToken(token: string, envKey: string): Promise<void> {
    const admission = admitTokenStoreOperation(this.isolatedUserDataPath !== undefined)
    if (admission === null) return this.setSessionTokenInternal(token, envKey)
    const release = typeof admission === 'function' ? admission : await admission
    try {
      await this.setSessionTokenInternal(token, envKey)
    } finally {
      release()
    }
  }

  private async setSessionTokenInternal(token: string, envKey: string): Promise<void> {
    assertEnvKey(envKey)
    if (this.isolatedUserDataPath !== undefined) await this.verifiedStorageBase()
    const account = accountFor(envKey)
    const keytar = this.isolatedUserDataPath === undefined ? await loadKeytar() : null
    if (keytar) {
      let saved = false
      try {
        await keytar.setPassword(SERVICE, account, token)
        saved = true
      } catch {
        // Fall through to file storage when keychain writes fail.
      }
      if (saved) {
        // A later start that cannot read the keychain would fall back to these
        // files, and presenting a superseded token can revoke the session.
        await this.discardTokenFiles(envKey)
        return
      }
      // Reads prefer the keychain, so an older entry would hide the file written below.
      await discardKeychainToken(keytar, account)
    }

    // Encryption can be available on one start and not on the next, so each file
    // write also discards the other kind.
    const files = await this.tokenFiles(envKey)
    if (canUseEncryption()) {
      await writeTokenFileAtomic(files.encrypted, safeStorage.encryptString(token))
      await discardTokenFile(files.plain)
      return
    }

    await writeTokenFileAtomic(files.plain, JSON.stringify({ token }))
    await discardTokenFile(files.encrypted)
  }

  /**
   * `tokenLeft`: a token may still be stored, and then a later start would use it. A keychain or a
   * file that refuses does not reject, and does not count when nothing is left in it.
   */
  async clearSessionToken(
    envKey: string,
    options: { legacyEnvKeys?: readonly string[]; clearLegacyGlobalSlot?: boolean } = {}
  ): Promise<{ tokenLeft: boolean }> {
    const admission = admitTokenStoreOperation(this.isolatedUserDataPath !== undefined)
    if (admission === null) return this.clearSessionTokenInternal(envKey, options)
    const release = typeof admission === 'function' ? admission : await admission
    try {
      return await this.clearSessionTokenInternal(envKey, options)
    } finally {
      release()
    }
  }

  private async clearSessionTokenInternal(
    envKey: string,
    options: { legacyEnvKeys?: readonly string[]; clearLegacyGlobalSlot?: boolean }
  ): Promise<{ tokenLeft: boolean }> {
    assertEnvKey(envKey)
    if (this.isolatedUserDataPath !== undefined) await this.verifiedStorageBase()
    const legacyEnvKeys = Array.from(
      new Set(
        (options.legacyEnvKeys ?? [])
          .map(key => String(key || '').trim())
          .filter(key => key && key !== envKey)
      )
    )
    for (const legacyEnvKey of legacyEnvKeys) assertEnvKey(legacyEnvKey)
    const scopedEnvKeys = [envKey, ...legacyEnvKeys]
    const keytar = this.isolatedUserDataPath === undefined ? await loadKeytar() : null
    // The legacy global slot goes too, so it can't be migrated into another environment later.
    const clearsGlobalSlot = options.clearLegacyGlobalSlot !== false
    const refused: { keytar: KeytarModule; account: string }[] = []
    if (keytar) {
      const accounts = scopedEnvKeys.map(accountFor)
      if (clearsGlobalSlot) accounts.push(LEGACY_ACCOUNT)
      for (const account of accounts) {
        if (!(await discardKeychainToken(keytar, account))) refused.push({ keytar, account })
      }
    }
    // Always clean up file-based storage regardless of keychain result,
    // since prior versions may have written both stores.
    const slots: SlotKey[] = [...scopedEnvKeys]
    if (this.isolatedUserDataPath === undefined && clearsGlobalSlot) slots.push(null)
    // Only of this slot, where the session in use is saved: a file of an older one says nothing
    // about where its token is.
    const wasInFile = refused.length > 0 && (await this.filesMayHoldToken(envKey))
    await Promise.all(slots.map(slot => this.discardTokenFiles(slot)))
    for (const slot of slots) {
      if (await this.filesMayHoldToken(slot)) return { tokenLeft: true }
    }
    for (const entry of refused) {
      // A machine without a keychain service refuses everything and keeps its token in a file: a
      // keychain that cannot be read either is not taken to hold another one.
      const left = await readKeychainToken(entry.keytar, entry.account).then(
        Boolean,
        () => !wasInFile
      )
      if (left) return { tokenLeft: true }
    }
    return { tokenLeft: false }
  }
}

import fs from 'node:fs'
import path from 'node:path'
import {
  isLocalOnlyProfileUiOrigin,
  isLoopbackProfileUiOrigin,
  normalizeProfileUiOrigin,
} from '@clerum/desktop-app-links'
import {
  isLoopbackDesktopRestEndpoint,
  runtimeConfigDirectoryPath,
  runtimeConfigSideFilesAreMemoryOnly,
} from './config.js'
import { canonicalizeDesktopRestEndpoint } from './desktopEnvironmentUrl.js'

/**
 * Profile UI origins that each server published, keyed by its canonical REST endpoint (path
 * included). The data belongs to the server, not to a runtime profile, so it lives in its own file:
 * the profile files and their index are never rewritten for it.
 */

export const PROFILE_ORIGINS_FILE_NAME = 'profile-origins.json'
const STORE_VERSION = 1

type StoredEntry = { origin: string; fetchedAt: string }

/**
 * `failed`: the file exists but could not be trusted. Nothing is written for the rest of the
 * session, so an empty snapshot never replaces entries from another version or from a read that
 * failed only this time. `memory`: a mode in which the file is neither read nor written.
 */
type LoadState = 'unloaded' | 'ok' | 'failed' | 'memory'

let entries = new Map<string, StoredEntry>()
let loadState: LoadState = 'unloaded'

/** Canonical REST key, or `null` when the REST does not canonicalize (credentials, bad host). */
export function profileOriginRestKey(rest: string): string | null {
  try {
    return canonicalizeDesktopRestEndpoint(rest)
  } catch {
    return null
  }
}

/**
 * The origin to store for a value a server published, or `null` to refuse it. A loopback REST only
 * keeps a loopback origin, so a local stack never adopts a remote one. A remote REST only keeps an
 * https origin that is not local-only, so a shared link never points at the receiver's own machine.
 * The remote branch denies with the wide local-only set (`127.0.0.2`, `*.localhost`, hosts-file
 * aliases): the short loopback set is meant to allow, and would let those through.
 */
export function trustedProfileUiOrigin(restKey: string, raw: unknown): string | null {
  const origin = normalizeProfileUiOrigin(raw)
  if (!origin) return null
  if (isLoopbackDesktopRestEndpoint(restKey)) {
    return isLoopbackProfileUiOrigin(origin) ? origin : null
  }
  return origin.startsWith('https:') && !isLocalOnlyProfileUiOrigin(origin) ? origin : null
}

export function profileOriginsFilePath(): string {
  return path.join(runtimeConfigDirectoryPath(), PROFILE_ORIGINS_FILE_NAME)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function errorCode(error: unknown): string {
  return isRecord(error) && typeof error.code === 'string' ? error.code : ''
}

function readEntries(raw: string): Map<string, StoredEntry> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.version !== STORE_VERSION || !isRecord(parsed.entries)) {
    return null
  }
  const loaded = new Map<string, StoredEntry>()
  for (const [restKey, value] of Object.entries(parsed.entries)) {
    // An entry the trust policy would refuse today (an older build, or a hand edit) is dropped.
    if (profileOriginRestKey(restKey) !== restKey || !isRecord(value)) continue
    const origin = trustedProfileUiOrigin(restKey, value.origin)
    if (!origin) continue
    loaded.set(restKey, {
      origin,
      fetchedAt: typeof value.fetchedAt === 'string' ? value.fetchedAt : '',
    })
  }
  return loaded
}

function ensureLoaded(): void {
  if (loadState !== 'unloaded') return
  if (runtimeConfigSideFilesAreMemoryOnly()) {
    loadState = 'memory'
    return
  }
  let raw: string
  try {
    raw = fs.readFileSync(profileOriginsFilePath(), 'utf8')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      loadState = 'ok'
      return
    }
    console.warn('[profile-origin] could not read the origin store; keeping it in memory', {
      code: errorCode(error) || 'unknown',
    })
    loadState = 'failed'
    return
  }
  const loaded = readEntries(raw)
  if (!loaded) {
    console.warn(
      '[profile-origin] origin store is invalid or from another version; keeping it in memory'
    )
    loadState = 'failed'
    return
  }
  entries = loaded
  loadState = 'ok'
}

/**
 * Writes the whole snapshot synchronously: no other code can run in between, and the rename keeps
 * either the previous file or the new one if the process dies halfway. A failure keeps memory as it
 * is; the next mutation writes the full snapshot again, even if it changes nothing.
 */
function persist(): void {
  if (loadState !== 'ok') return
  const filePath = profileOriginsFilePath()
  const tmpPath = `${filePath}.tmp`
  const snapshot = {
    version: STORE_VERSION,
    entries: Object.fromEntries(entries),
  }
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmpPath, filePath)
  } catch (error) {
    console.warn('[profile-origin] could not write the origin store; keeping the value in memory', {
      code: errorCode(error) || 'unknown',
    })
  }
}

export function getProfileOrigin(restKey: string): string | null {
  ensureLoaded()
  return entries.get(restKey)?.origin ?? null
}

export function setProfileOrigin(restKey: string, origin: string): void {
  ensureLoaded()
  entries.set(restKey, { origin, fetchedAt: new Date().toISOString() })
  persist()
}

export function deleteProfileOrigin(restKey: string): void {
  ensureLoaded()
  entries.delete(restKey)
  persist()
}

export function retainProfileOrigins(restKeys: Iterable<string>): void {
  ensureLoaded()
  const kept = new Set(restKeys)
  for (const restKey of [...entries.keys()]) {
    if (!kept.has(restKey)) entries.delete(restKey)
  }
  persist()
}

export function __profileOriginEntriesForTests(): Map<string, string> {
  ensureLoaded()
  return new Map([...entries].map(([restKey, entry]) => [restKey, entry.origin]))
}

/** Forgets memory and the load state, as a restart would; the next operation reads the file. */
export function __resetProfileOriginStoreForTests(): void {
  entries = new Map()
  loadState = 'unloaded'
}

import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { isIP } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  canonicalizeDesktopRestEndpoint,
  sameDesktopRestEndpoint,
} from './desktopEnvironmentUrl.js'
import type {
  DesktopRuntimeConfig,
  DesktopRuntimeConfigOption,
  DesktopRuntimeConfigState,
} from './types.js'

type DesktopConfig = Omit<DesktopRuntimeConfig, 'appName' | 'rpcProxyBaseUrl'> & {
  rpcProxyBaseUrl: string
  memberRegistrationServiceBaseUrl: string
  desktopProfileUiBaseUrl: string
  desktopProfileUiBaseUrlExplicit: boolean
  deploymentDocsUrl: string
  hostedSignupUrl: string
  requestTimeoutMs: number
  gfsUploadTimeoutMs: number
  appName: string
}

type RuntimeConfigIndexEntry = {
  id: string
  appName: string
  fileName: string
  createdAt: string
  updatedAt: string
}

type RuntimeConfigIndex = {
  version: 1
  activeProfileId: string | null
  profiles: RuntimeConfigIndexEntry[]
}

type StoredRuntimeProfile = {
  id: string
  appName: string
  filePath: string
  createdAt: string
  updatedAt: string
  config: DesktopRuntimeConfig
}

const originRecordWitnesses = new WeakMap<StoredRuntimeProfile, object>()

function originRecordWitness(profile: StoredRuntimeProfile): object {
  let witness = originRecordWitnesses.get(profile)
  if (!witness) {
    witness = {}
    originRecordWitnesses.set(profile, witness)
  }
  return witness
}

export type ProfileOriginBinding = {
  profileId: string | null
  filePath: string | null
  restBaseUrl: string
  rpcBaseUrl: string
  witness: object | null
  profileUiBaseUrl?: string | null
}

export type ProfileOriginPersistenceOutcome =
  | { kind: 'existing'; profileUiBaseUrl: string | null }
  | { kind: 'persisted'; profileUiBaseUrl: string }
  | { kind: 'unavailable'; reason: 'read' | 'parse' | 'binding' | 'write' }

const DEFAULT_APP_NAME = 'Evenfire'
const LOCALHOST_OPTION_ID = '__localhost__'
const LOCALHOST_EXTERNAL_REST_API_BASE_URL = 'http://127.0.0.1:8091'
const LOCALHOST_RPC_PROXY_BASE_URL = 'http://127.0.0.1:8094'
// Where onboarding's self-hosted path sends the user. Self-hosting
// means any cluster the user controls — remote or local — so this must land on
// documentation that covers both shapes, never on the minikube quickstart
// alone. A build-time constant, overridable only where the dev env config gate
// already allows overrides, so a packaged build cannot be pointed elsewhere.
const DEFAULT_DEPLOYMENT_DOCS_URL =
  'https://github.com/evenfire-ai/evenfire#deploying-to-a-remote-cluster'
// Where onboarding's hosted path sends the user. Today this is the
// marketing site, not a signup endpoint: there is no tenant provisioning and no
// evenfire://desktop-environment handoff yet, so the hosted step links out and
// offers the manual-address fallback for when the user returns with a server.
// Same build-time-constant rule as the docs URL.
const DEFAULT_HOSTED_SIGNUP_URL = 'https://evenfire.ai'
const RUNTIME_CONFIG_DIR_NAME = 'runtime-configs'
/**
 * Dev switch for previewing the first-run onboarding flow on a
 * machine that already has environments configured. Defaults to false; only
 * the exact string "true" enables it.
 *
 * Onboarding is by definition the zero-environment state, so a developer whose
 * app is already configured — including anyone launched by `make local-app`,
 * which exports EXTERNAL_REST_API_BASE_URL and RPC_PROXY_BASE_URL — can never
 * reach it. Rather than fake the view, this makes the app genuinely start cold:
 * it reads and writes runtime config in a SEPARATE directory and ignores the
 * env-var runtime config. The wizard is real, saving an environment works, and
 * the developer's actual environments are neither read nor modified — unset the
 * variable and they are all still there.
 */
const ONBOARDING_PREVIEW = process.env.EVENFIRE_ONBOARDING_PREVIEW?.trim().toLowerCase() === 'true'
const ONBOARDING_PREVIEW_DIR_NAME = 'runtime-configs-onboarding-preview'
const activeRuntimeConfigDirName = ONBOARDING_PREVIEW
  ? ONBOARDING_PREVIEW_DIR_NAME
  : RUNTIME_CONFIG_DIR_NAME
const RUNTIME_CONFIG_INDEX_FILE = 'index.json'
const PACKAGED_ENV_FILE = '.env.prod'
const MAX_PROFILE_FILE_ATTEMPTS = 1000

function defaultAppDataDirectoryPath(): string {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support')
  }
  if (process.platform === 'win32') {
    return process.env.APPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Roaming')
  }
  return path.join(os.homedir(), '.config')
}

function defaultUserDataDirectoryPath(): string {
  try {
    return path.join(app.getPath('appData'), DEFAULT_APP_NAME)
  } catch {
    return path.join(defaultAppDataDirectoryPath(), DEFAULT_APP_NAME)
  }
}

function hasExplicitUserDataDirectory(): boolean {
  return process.argv.some(
    argument => argument === '--user-data-dir' || argument.startsWith('--user-data-dir=')
  )
}

try {
  app?.setName?.(DEFAULT_APP_NAME)
  // Respect Electron's explicit user-data-dir switch. QA/E2E launches use an
  // isolated profile so local settings and sessions cannot leak from the
  // developer's normal Evenfire profile into a functional journey.
  if (!hasExplicitUserDataDirectory()) {
    app?.setPath?.('userData', defaultUserDataDirectoryPath())
  }
} catch {
  // Electron can be mocked in unit tests before the real app object is ready.
}

function parseEnvValue(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function readEnvFile(filePath: string): void {
  let raw: string
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return
  }

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const assignment = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
    const separatorIndex = assignment.indexOf('=')
    if (separatorIndex <= 0) continue
    const key = assignment.slice(0, separatorIndex).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    if (process.env[key]?.trim()) continue
    process.env[key] = parseEnvValue(assignment.slice(separatorIndex + 1))
  }
}

function loadPackagedEnv(): void {
  if (!app?.isPackaged) return
  const candidates = [
    ...(process.resourcesPath ? [path.join(process.resourcesPath, PACKAGED_ENV_FILE)] : []),
    path.join(__dirname, '..', PACKAGED_ENV_FILE),
  ]
  for (const candidate of candidates) {
    readEnvFile(candidate)
  }
}

loadPackagedEnv()

function explicitRuntimeConfigPath(): string {
  if (app?.isPackaged) return ''
  // The onboarding preview owns its own directory; an explicit config file
  // would hand it a configured environment and defeat the point.
  if (ONBOARDING_PREVIEW) return ''
  return process.env.CLERUM_DESKTOP_CONFIG_PATH?.trim() || ''
}

function requiredOrDefault(name: string, fallback: string): string {
  const value = process.env[name]?.trim()
  return value || fallback
}

function profileUiBaseUrlFromExternalRestApi(externalRestApiBaseUrl: string): string | null {
  try {
    const url = new URL(externalRestApiBaseUrl)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    url.username = ''
    url.password = ''
    url.pathname = ''
    url.search = ''
    url.hash = ''

    if (url.hostname === 'example.com') {
      return url.toString().replace(/\/$/, '')
    }

    if (url.hostname.startsWith('api.')) {
      url.hostname = `profile.${url.hostname.slice(4)}`
      return url.toString().replace(/\/$/, '')
    }

    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]') {
      url.port = '3001'
      return url.toString().replace(/\/$/, '')
    }
  } catch {
    // An unrecognized deployment must not be used as a shareable-link origin.
  }
  return null
}

function deriveProfileUiBaseUrl(externalRestApiBaseUrl: string): string {
  const explicit = process.env.PROFILE_UI_BASE_URL?.trim()
  if (explicit) return explicit
  return profileUiBaseUrlFromExternalRestApi(externalRestApiBaseUrl) || 'http://127.0.0.1:3001'
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    (isIP(normalized) === 4 && normalized.startsWith('127.'))
  )
}

function sameProfileUiPairingRestEndpoint(left: string, right: string): boolean {
  try {
    const leftUrl = new URL(canonicalizeDesktopRestEndpoint(left))
    const rightUrl = new URL(canonicalizeDesktopRestEndpoint(right))
    const hostsMatch =
      leftUrl.hostname === rightUrl.hostname ||
      (isLoopbackHostname(leftUrl.hostname) && isLoopbackHostname(rightUrl.hostname))

    return (
      hostsMatch &&
      leftUrl.protocol === rightUrl.protocol &&
      leftUrl.port === rightUrl.port &&
      leftUrl.pathname === rightUrl.pathname &&
      leftUrl.search === rightUrl.search
    )
  } catch {
    return false
  }
}

export function getPairedProfileUiOverride(forBrowser = false): string | undefined {
  if (
    !config.desktopProfileUiBaseUrlExplicit ||
    !configuredProfileUiRestBaseUrl ||
    !sameProfileUiPairingRestEndpoint(config.externalRestApiBaseUrl, configuredProfileUiRestBaseUrl)
  ) {
    return undefined
  }
  return forBrowser ? config.desktopProfileUiBaseUrl : getActiveDeploymentProfileUiBaseUrl()
}

/** Resolve the Profile origin paired with the currently active Desktop deployment. */
export function getActiveDeploymentProfileUiBaseUrl(): string {
  const externalRestApiBaseUrl = config.externalRestApiBaseUrl
  const profileUiBaseUrl = profileUiBaseUrlFromExternalRestApi(externalRestApiBaseUrl)
  const explicitPairMatches =
    config.desktopProfileUiBaseUrlExplicit &&
    configuredProfileUiRestBaseUrl &&
    sameProfileUiPairingRestEndpoint(externalRestApiBaseUrl, configuredProfileUiRestBaseUrl)

  if (explicitPairMatches) {
    let explicitProfileUiBaseUrl: string
    try {
      explicitProfileUiBaseUrl = validateProfileUiOrigin(
        config.desktopProfileUiBaseUrl,
        externalRestApiBaseUrl
      )
    } catch {
      throw new Error(
        'Cannot resolve a shareable Profile UI link for the active desktop deployment'
      )
    }

    const restUrl = new URL(canonicalizeDesktopRestEndpoint(externalRestApiBaseUrl))
    const explicitProfileUrl = new URL(explicitProfileUiBaseUrl)
    if (isLoopbackHostname(restUrl.hostname) && !isLoopbackHostname(explicitProfileUrl.hostname)) {
      throw new Error(
        'Cannot resolve a shareable Profile UI link for the active desktop deployment'
      )
    }
    return explicitProfileUiBaseUrl
  }

  if (profileUiBaseUrl) return profileUiBaseUrl

  throw new Error('Cannot resolve a shareable Profile UI link for the active desktop deployment')
}

function hasExplicitProfileUiBaseUrl(): boolean {
  return Boolean(process.env.PROFILE_UI_BASE_URL?.trim())
}

const configuredProfileUiRestBaseUrl = process.env.EXTERNAL_REST_API_BASE_URL?.trim() || null

function normalizeConfiguredProfileUiOrigin(value: string): string | null {
  try {
    const url = new URL(value)
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    ) {
      return null
    }
    return url.origin
  } catch {
    return null
  }
}

/** Validate only the optional origin returned by the selected deployment. */
export function validateProfileUiOrigin(value: unknown, externalRestApiBaseUrl: string): string {
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#\\\s]+\/?$/i.test(value)) {
    throw new Error('Invalid Profile UI origin')
  }
  const origin = new URL(value)
  if (
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash
  ) {
    throw new Error('Invalid Profile UI origin')
  }
  const profileIsLoopback = isLoopbackHostname(origin.hostname)
  let restIsLoopback = false
  try {
    const rest = new URL(externalRestApiBaseUrl)
    restIsLoopback =
      (rest.protocol === 'http:' || rest.protocol === 'https:') && isLoopbackHostname(rest.hostname)
  } catch {
    throw new Error('Invalid External REST endpoint')
  }
  if (
    (profileIsLoopback && !restIsLoopback) ||
    (origin.protocol !== 'https:' && !profileIsLoopback)
  ) {
    throw new Error('Invalid Profile UI origin')
  }
  return origin.origin
}

function runtimeConfigDirectoryPath(): string {
  const explicit = explicitRuntimeConfigPath()
  if (explicit) return path.dirname(explicit)

  if (app?.isReady()) {
    return path.join(app.getPath('userData'), activeRuntimeConfigDirName)
  }

  // Keep a deterministic fallback before Electron is ready.
  return path.join(defaultUserDataDirectoryPath(), activeRuntimeConfigDirName)
}

function runtimeConfigIndexPath(): string {
  return path.join(runtimeConfigDirectoryPath(), RUNTIME_CONFIG_INDEX_FILE)
}

function toOptionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized || undefined
}

function normalizeRuntimeConfig(
  value: Partial<DesktopRuntimeConfig> | null | undefined
): DesktopRuntimeConfig | null {
  if (!value) return null
  const externalRestApiBaseUrl = toOptionalTrimmed(value.externalRestApiBaseUrl)
  const rpcProxyBaseUrl = toOptionalTrimmed(value.rpcProxyBaseUrl) || ''
  if (!externalRestApiBaseUrl) {
    return null
  }
  let profileUiBaseUrl: string | null | undefined
  if (Object.prototype.hasOwnProperty.call(value, 'profileUiBaseUrl')) {
    try {
      profileUiBaseUrl = validateProfileUiOrigin(value.profileUiBaseUrl, externalRestApiBaseUrl)
    } catch {
      // Preserve the distinction between absent legacy metadata and invalid metadata.
      profileUiBaseUrl = null
    }
  }
  return {
    externalRestApiBaseUrl,
    rpcProxyBaseUrl,
    appName: toOptionalTrimmed(value.appName) || DEFAULT_APP_NAME,
    ...(profileUiBaseUrl !== undefined ? { profileUiBaseUrl } : {}),
  }
}

function readRuntimeConfigFileSync(filePath: string): DesktopRuntimeConfig | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<DesktopRuntimeConfig>
    return normalizeRuntimeConfig(parsed)
  } catch {
    return null
  }
}

async function writeRuntimeConfig(filePath: string, next: DesktopRuntimeConfig): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true })
  await fsp.writeFile(filePath, JSON.stringify(next, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  })
}

function readRuntimeConfigIndexSync(): RuntimeConfigIndex {
  try {
    const filePath = runtimeConfigIndexPath()
    const raw = fs.readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<RuntimeConfigIndex>
    const profiles = Array.isArray(parsed.profiles) ? parsed.profiles : []
    const normalizedProfiles: RuntimeConfigIndexEntry[] = profiles
      .map(profile => {
        const id = toOptionalTrimmed(profile?.id)
        const appName = toOptionalTrimmed(profile?.appName)
        const fileName = toOptionalTrimmed(profile?.fileName)
        const createdAt = toOptionalTrimmed(profile?.createdAt)
        const updatedAt = toOptionalTrimmed(profile?.updatedAt)
        if (!id || !appName || !fileName || !createdAt || !updatedAt) return null
        return { id, appName, fileName, createdAt, updatedAt }
      })
      .filter((profile): profile is RuntimeConfigIndexEntry => profile !== null)
    return {
      version: 1,
      activeProfileId: toOptionalTrimmed(parsed.activeProfileId) || null,
      profiles: normalizedProfiles,
    }
  } catch {
    return { version: 1, activeProfileId: null, profiles: [] }
  }
}

async function writeRuntimeConfigIndex(index: RuntimeConfigIndex): Promise<void> {
  const filePath = runtimeConfigIndexPath()
  await fsp.mkdir(path.dirname(filePath), { recursive: true })
  await fsp.writeFile(filePath, JSON.stringify(index, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  })
}

function toAppSlug(appName: string): string {
  const normalized = appName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return normalized || 'app'
}

function displayHost(value: string): string {
  try {
    const parsed = new URL(value)
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname
  } catch {
    return value
  }
}

function loadStoredProfilesSync(): {
  profiles: StoredRuntimeProfile[]
  activeProfileId: string | null
} {
  // The onboarding preview starts cold on EVERY launch. Selecting Localhost or
  // saving an environment writes to the preview directory, which would leave
  // the next launch configured — the switch would show onboarding once and
  // then silently stop, which is exactly the confusion it exists to prevent.
  // Reads are dropped rather than the directory deleted: writes still work, so
  // the wizard can be completed and used for the rest of the session.
  if (ONBOARDING_PREVIEW) return { profiles: [], activeProfileId: null }

  const explicitPath = explicitRuntimeConfigPath()
  if (explicitPath) {
    const configFromFile = readRuntimeConfigFileSync(explicitPath)
    if (!configFromFile) return { profiles: [], activeProfileId: null }
    return {
      profiles: [
        {
          id: 'custom-file',
          appName: configFromFile.appName?.trim() || DEFAULT_APP_NAME,
          filePath: explicitPath,
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
          config: configFromFile,
        },
      ],
      activeProfileId: 'custom-file',
    }
  }

  const index = readRuntimeConfigIndexSync()
  const directoryPath = runtimeConfigDirectoryPath()
  const loadedProfiles: StoredRuntimeProfile[] = []
  for (const profileEntry of index.profiles) {
    const filePath = path.join(directoryPath, profileEntry.fileName)
    const configFromFile = readRuntimeConfigFileSync(filePath)
    if (!configFromFile) continue
    loadedProfiles.push({
      id: profileEntry.id,
      appName: profileEntry.appName,
      filePath,
      createdAt: profileEntry.createdAt,
      updatedAt: profileEntry.updatedAt,
      config: configFromFile,
    })
  }

  if (loadedProfiles.length > 0) {
    const hasActive = loadedProfiles.some(profile => profile.id === index.activeProfileId)
    if (index.activeProfileId === LOCALHOST_OPTION_ID) {
      return {
        profiles: loadedProfiles,
        activeProfileId: LOCALHOST_OPTION_ID,
      }
    }
    return {
      profiles: loadedProfiles,
      activeProfileId: hasActive
        ? index.activeProfileId
        : loadedProfiles[loadedProfiles.length - 1]?.id || null,
    }
  }

  return {
    profiles: [],
    activeProfileId: index.activeProfileId === LOCALHOST_OPTION_ID ? LOCALHOST_OPTION_ID : null,
  }
}

function configsMatch(a: DesktopRuntimeConfig, b: DesktopRuntimeConfig): boolean {
  return (
    runtimeEndpointsMatch(a, b) &&
    (a.appName?.trim() || DEFAULT_APP_NAME) === (b.appName?.trim() || DEFAULT_APP_NAME)
  )
}

function runtimeEndpointsMatch(a: DesktopRuntimeConfig, b: DesktopRuntimeConfig): boolean {
  return (
    sameDesktopRestEndpoint(a.externalRestApiBaseUrl, b.externalRestApiBaseUrl) &&
    a.rpcProxyBaseUrl === b.rpcProxyBaseUrl
  )
}

function isLocalhostUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    const host = parsed.hostname.trim().toLowerCase()
    return host === 'localhost' || host === '127.0.0.1'
  } catch {
    return false
  }
}

function isLocalhostRuntimeConfig(value: DesktopRuntimeConfig): boolean {
  return isLocalhostUrl(value.externalRestApiBaseUrl) && isLocalhostUrl(value.rpcProxyBaseUrl || '')
}

function isRuntimeConfigSelectorVisible(): boolean {
  return true
}

function buildRuntimeConfigOptions(
  profiles: StoredRuntimeProfile[],
  localhostConfig: DesktopRuntimeConfig,
  includeLocalhostOption: boolean
): DesktopRuntimeConfigOption[] {
  const options: DesktopRuntimeConfigOption[] = profiles.map(profile => ({
    id: profile.id,
    label: `${profile.appName} (${displayHost(profile.config.externalRestApiBaseUrl)})`,
    source: 'file',
    configPath: profile.filePath,
    externalRestApiBaseUrl: profile.config.externalRestApiBaseUrl,
    rpcProxyBaseUrl: profile.config.rpcProxyBaseUrl || '',
    appName: profile.config.appName?.trim() || DEFAULT_APP_NAME,
  }))

  if (includeLocalhostOption) {
    options.push({
      id: LOCALHOST_OPTION_ID,
      label: 'Localhost',
      source: 'localhost',
      configPath: null,
      externalRestApiBaseUrl: localhostConfig.externalRestApiBaseUrl,
      rpcProxyBaseUrl: localhostConfig.rpcProxyBaseUrl || '',
      appName: localhostConfig.appName?.trim() || DEFAULT_APP_NAME,
    })
  }

  return options
}

function nextProfileFilePath(directoryPath: string, appName: string): string {
  const slug = toAppSlug(appName)
  for (let index = 0; index < MAX_PROFILE_FILE_ATTEMPTS; index += 1) {
    const suffix = index === 0 ? '' : `-${index + 1}`
    const candidate = path.join(directoryPath, `runtime-config-${slug}${suffix}.json`)
    if (!fs.existsSync(candidate)) {
      return candidate
    }
  }
  throw new Error(`could not allocate runtime config file after ${MAX_PROFILE_FILE_ATTEMPTS} tries`)
}

function resolveActiveProfile(
  profiles: StoredRuntimeProfile[],
  activeProfileId: string | null
): StoredRuntimeProfile | null {
  if (activeProfileId === LOCALHOST_OPTION_ID) return null
  if (activeProfileId) {
    const direct = profiles.find(profile => profile.id === activeProfileId)
    if (direct) return direct
  }
  if (!profiles.length) return null
  return profiles[profiles.length - 1] || null
}

async function persistProfilesIndex(
  profiles: StoredRuntimeProfile[],
  activeProfileId: string | null
): Promise<void> {
  if (explicitRuntimeConfigPath()) return
  const directoryPath = runtimeConfigDirectoryPath()
  const nextIndex: RuntimeConfigIndex = {
    version: 1,
    activeProfileId,
    profiles: profiles
      .filter(profile => path.dirname(profile.filePath) === directoryPath)
      .map(profile => ({
        id: profile.id,
        appName: profile.appName,
        fileName: path.basename(profile.filePath),
        createdAt: profile.createdAt,
        updatedAt: profile.updatedAt,
      })),
  }
  await writeRuntimeConfigIndex(nextIndex)
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

export function validateRpcProxyBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || !isHttpUrl(value.trim())) {
    throw new Error('rpcProxyBaseUrl must be a valid http(s) URL')
  }
  return value.trim()
}

function validateRuntimeConfig(next: DesktopRuntimeConfig): DesktopRuntimeConfig {
  const normalized = {
    externalRestApiBaseUrl: next.externalRestApiBaseUrl.trim(),
    rpcProxyBaseUrl: (next.rpcProxyBaseUrl || '').trim(),
    appName: next.appName?.trim() || DEFAULT_APP_NAME,
  }

  if (!isHttpUrl(normalized.externalRestApiBaseUrl)) {
    throw new Error('externalRestApiBaseUrl must be a valid http(s) URL')
  }
  if (normalized.rpcProxyBaseUrl) {
    normalized.rpcProxyBaseUrl = validateRpcProxyBaseUrl(normalized.rpcProxyBaseUrl)
  }
  return normalized
}

const localhostRuntimeConfig = validateRuntimeConfig({
  externalRestApiBaseUrl: LOCALHOST_EXTERNAL_REST_API_BASE_URL,
  rpcProxyBaseUrl: LOCALHOST_RPC_PROXY_BASE_URL,
  appName: DEFAULT_APP_NAME,
})
const envRuntimeConfig = validateRuntimeConfig({
  externalRestApiBaseUrl: requiredOrDefault(
    'EXTERNAL_REST_API_BASE_URL',
    LOCALHOST_EXTERNAL_REST_API_BASE_URL
  ),
  rpcProxyBaseUrl: requiredOrDefault('RPC_PROXY_BASE_URL', LOCALHOST_RPC_PROXY_BASE_URL),
  appName: requiredOrDefault('DESKTOP_APP_NAME', DEFAULT_APP_NAME),
})
const desktopDevPackageRuntimeConfigEnabled =
  process.argv.includes('--evenfire-desktop-dev-package') &&
  runtimeEndpointsMatch(envRuntimeConfig, localhostRuntimeConfig)
const canUseEnvRuntimeConfig = !app?.isPackaged || desktopDevPackageRuntimeConfigEnabled
const envRuntimeConfigured = Boolean(
  // `make local-app` exports both of these, which would mark the app
  // configured and skip the wizard the preview exists to show.
  !ONBOARDING_PREVIEW &&
  canUseEnvRuntimeConfig &&
  process.env.EXTERNAL_REST_API_BASE_URL?.trim() &&
  process.env.RPC_PROXY_BASE_URL?.trim()
)
const envMatchesLocalhostOption = runtimeEndpointsMatch(envRuntimeConfig, localhostRuntimeConfig)

function shouldPreferLocalhostByDefault(): boolean {
  const explicitDevelopmentLaunch = app?.isPackaged
    ? desktopDevPackageRuntimeConfigEnabled
    : Boolean(process.env.EVENFIRE_RENDERER_URL?.trim())
  return explicitDevelopmentLaunch && envRuntimeConfigured && envMatchesLocalhostOption
}
const loadedProfilesState = loadStoredProfilesSync()
let storedProfiles = loadedProfilesState.profiles
const preferLocalhostRuntimeByDefault = shouldPreferLocalhostByDefault()
let activeRuntimeOptionId = preferLocalhostRuntimeByDefault
  ? LOCALHOST_OPTION_ID
  : loadedProfilesState.activeProfileId
const activeStoredProfile = preferLocalhostRuntimeByDefault
  ? null
  : resolveActiveProfile(storedProfiles, activeRuntimeOptionId)
if (
  !preferLocalhostRuntimeByDefault &&
  !activeStoredProfile &&
  activeRuntimeOptionId !== LOCALHOST_OPTION_ID &&
  envRuntimeConfigured &&
  envMatchesLocalhostOption
) {
  activeRuntimeOptionId = LOCALHOST_OPTION_ID
}
let desktopRuntimeConfigured = Boolean(
  activeStoredProfile || envRuntimeConfigured || activeRuntimeOptionId === LOCALHOST_OPTION_ID
)

/**
 * Diagnostic for "why did the app open on this screen?".
 *
 * `configured` decides sign-in vs. the first-run onboarding wizard, and it is
 * resolved twice: once at module load, then again by
 * `hydrateDesktopRuntimeConfig` once Electron is ready. Only the second value
 * reaches the renderer, so this is logged from there — logging the module-load
 * value instead reports a screen the user never sees. No URLs, tokens or paths
 * beyond the config directory name; nothing secret.
 */
function logRuntimeConfigResolution(): void {
  if (process.env.VITEST) return
  console.log(
    '[evenfire] runtime config:',
    JSON.stringify({
      configured: desktopRuntimeConfigured,
      screen: desktopRuntimeConfigured ? 'sign-in' : 'onboarding',
      onboardingPreview: ONBOARDING_PREVIEW,
      onboardingPreviewRaw: process.env.EVENFIRE_ONBOARDING_PREVIEW ?? '(unset)',
      activeOptionId: activeRuntimeOptionId,
      configDir: activeRuntimeConfigDirName,
      isPackaged: Boolean(app?.isPackaged),
      devPackageLaunch: desktopDevPackageRuntimeConfigEnabled,
    })
  )
}

const initialRuntimeConfig =
  activeRuntimeOptionId === LOCALHOST_OPTION_ID
    ? localhostRuntimeConfig
    : activeStoredProfile?.config || envRuntimeConfig

export const config: DesktopConfig = {
  externalRestApiBaseUrl: initialRuntimeConfig.externalRestApiBaseUrl,
  rpcProxyBaseUrl: initialRuntimeConfig.rpcProxyBaseUrl || '',
  memberRegistrationServiceBaseUrl: requiredOrDefault(
    'MEMBER_REGISTRATION_SERVICE_BASE_URL',
    'https://registration.evenfire.ai'
  ),
  desktopProfileUiBaseUrl: deriveProfileUiBaseUrl(initialRuntimeConfig.externalRestApiBaseUrl),
  desktopProfileUiBaseUrlExplicit: hasExplicitProfileUiBaseUrl(),
  deploymentDocsUrl: canUseEnvRuntimeConfig
    ? requiredOrDefault('DEPLOYMENT_DOCS_URL', DEFAULT_DEPLOYMENT_DOCS_URL)
    : DEFAULT_DEPLOYMENT_DOCS_URL,
  hostedSignupUrl: canUseEnvRuntimeConfig
    ? requiredOrDefault('HOSTED_SIGNUP_URL', DEFAULT_HOSTED_SIGNUP_URL)
    : DEFAULT_HOSTED_SIGNUP_URL,
  requestTimeoutMs: Number(requiredOrDefault('REQUEST_TIMEOUT_MS', '60000')),
  // Generous deadline for legacy JSON GFS uploads: a 16 MiB file is a ~22.4 MiB
  // base64 body, ~60s alone on a slow uplink. v2 streams binary indexed parts and
  // has its own per-part/finalization deadlines.
  // Keep legacy parity with control-ui GFS_UPLOAD_TIMEOUT_MS while each v2 part
  // remains bounded by the upload protocol timeout.
  gfsUploadTimeoutMs: Number(requiredOrDefault('GFS_UPLOAD_TIMEOUT_MS', '300000')),
  appName: initialRuntimeConfig.appName?.trim() || DEFAULT_APP_NAME,
}

function applyRuntimeConfig(next: DesktopRuntimeConfig, markConfigured: boolean): void {
  config.externalRestApiBaseUrl = next.externalRestApiBaseUrl
  config.rpcProxyBaseUrl = next.rpcProxyBaseUrl || ''
  config.appName = next.appName?.trim() || DEFAULT_APP_NAME
  config.desktopProfileUiBaseUrl = deriveProfileUiBaseUrl(next.externalRestApiBaseUrl)
  config.desktopProfileUiBaseUrlExplicit = hasExplicitProfileUiBaseUrl()
  if (markConfigured) desktopRuntimeConfigured = true
}

function currentRuntimeConfig(): DesktopRuntimeConfig {
  return {
    externalRestApiBaseUrl: config.externalRestApiBaseUrl,
    rpcProxyBaseUrl: config.rpcProxyBaseUrl,
    appName: config.appName,
  }
}

let runtimeConfigHydrated = false

export function hydrateDesktopRuntimeConfig(): void {
  // Config is imported before Electron is ready. Re-load profiles once the app is ready so
  // dev builds can see packaged configs under userData, and dev env vars can override.
  if (runtimeConfigHydrated) return
  if (!app?.isReady()) return
  runtimeConfigHydrated = true
  resolveHydratedRuntimeConfig()
  logRuntimeConfigResolution()
}

function resolveHydratedRuntimeConfig(): void {
  const loaded = loadStoredProfilesSync()
  storedProfiles = loaded.profiles
  const preserveLocalhostRuntime =
    // The onboarding preview must not be pulled back onto the Localhost
    // option here. `make local-app` satisfies every condition below — it
    // passes --evenfire-desktop-dev-package and points the env endpoints at
    // 127.0.0.1 — which would re-mark the app configured after boot and land
    // the developer on sign-in, the exact screen the preview exists to bypass.
    !ONBOARDING_PREVIEW &&
    (preferLocalhostRuntimeByDefault ||
      (desktopDevPackageRuntimeConfigEnabled &&
        envMatchesLocalhostOption &&
        isLocalhostRuntimeConfig(currentRuntimeConfig())))
  activeRuntimeOptionId = preserveLocalhostRuntime ? LOCALHOST_OPTION_ID : loaded.activeProfileId

  const selectedProfile = resolveActiveProfile(storedProfiles, activeRuntimeOptionId)
  if (selectedProfile) {
    activeRuntimeOptionId = selectedProfile.id
    applyRuntimeConfig(selectedProfile.config, true)
    return
  }

  if (
    activeRuntimeOptionId === LOCALHOST_OPTION_ID &&
    isLocalhostRuntimeConfig(localhostRuntimeConfig)
  ) {
    applyRuntimeConfig(localhostRuntimeConfig, true)
    return
  }

  if (envRuntimeConfigured) {
    activeRuntimeOptionId = envMatchesLocalhostOption ? LOCALHOST_OPTION_ID : null
    applyRuntimeConfig(envRuntimeConfig, true)
    return
  }

  if (shouldPreferLocalhostByDefault()) {
    activeRuntimeOptionId = LOCALHOST_OPTION_ID
    desktopRuntimeConfigured = true
    applyRuntimeConfig(localhostRuntimeConfig, true)
    return
  }

  activeRuntimeOptionId = null
  desktopRuntimeConfigured = false
  applyRuntimeConfig(envRuntimeConfig, false)
}

export function isDesktopRuntimeConfigured(): boolean {
  hydrateDesktopRuntimeConfig()
  return desktopRuntimeConfigured
}

function carrySameProfileOrigin(
  existing: StoredRuntimeProfile | undefined,
  next: DesktopRuntimeConfig
): void {
  if (!existing || !Object.prototype.hasOwnProperty.call(existing.config, 'profileUiBaseUrl')) {
    return
  }
  if (
    !sameDesktopRestEndpoint(existing.config.externalRestApiBaseUrl, next.externalRestApiBaseUrl)
  ) {
    return
  }
  if (existing.config.profileUiBaseUrl === null) {
    next.profileUiBaseUrl = null
    return
  }
  if (typeof existing.config.profileUiBaseUrl !== 'string') return
  try {
    next.profileUiBaseUrl = validateProfileUiOrigin(
      existing.config.profileUiBaseUrl,
      next.externalRestApiBaseUrl
    )
  } catch {
    // Invalid saved metadata is never carried into a newly written profile.
  }
}

function shouldKeepProfileOriginWitness(
  existing: StoredRuntimeProfile,
  next: DesktopRuntimeConfig,
  trustedRpcEnrichment: boolean
): boolean {
  if (
    !sameDesktopRestEndpoint(existing.config.externalRestApiBaseUrl, next.externalRestApiBaseUrl)
  ) {
    return false
  }
  const previousRpc = existing.config.rpcProxyBaseUrl?.trim() || ''
  const nextRpc = next.rpcProxyBaseUrl?.trim() || ''
  const verifiedEnrichment =
    trustedRpcEnrichment &&
    existing.id === activeRuntimeOptionId &&
    !previousRpc &&
    Boolean(nextRpc)
  return (
    resolveEnvKey(existing.config.externalRestApiBaseUrl, previousRpc) ===
      resolveEnvKey(next.externalRestApiBaseUrl, nextRpc) || verifiedEnrichment
  )
}

export async function saveDesktopRuntimeConfig(
  next: DesktopRuntimeConfig,
  options: { trustedRpcEnrichment?: boolean } = {}
): Promise<void> {
  hydrateDesktopRuntimeConfig()
  const validated = validateRuntimeConfig(next)
  validated.externalRestApiBaseUrl = canonicalizeDesktopRestEndpoint(
    validated.externalRestApiBaseUrl
  )
  const explicitPath = explicitRuntimeConfigPath()
  if (explicitPath) {
    const timestamp = new Date().toISOString()
    const existing = storedProfiles.find(profile => profile.id === 'custom-file')
    carrySameProfileOrigin(existing, validated)
    await writeRuntimeConfig(explicitPath, validated)
    const replacement: StoredRuntimeProfile = {
      id: 'custom-file',
      appName: validated.appName?.trim() || DEFAULT_APP_NAME,
      filePath: explicitPath,
      createdAt: existing?.createdAt || timestamp,
      updatedAt: timestamp,
      config: validated,
    }
    if (existing) {
      originRecordWitnesses.set(
        replacement,
        shouldKeepProfileOriginWitness(existing, validated, options.trustedRpcEnrichment === true)
          ? originRecordWitness(existing)
          : {}
      )
    }
    storedProfiles = [replacement]
    activeRuntimeOptionId = 'custom-file'
    applyRuntimeConfig(validated, true)
    return
  }

  const existing = storedProfiles.find(profile =>
    sameDesktopRestEndpoint(profile.config.externalRestApiBaseUrl, validated.externalRestApiBaseUrl)
  )
  if (existing) {
    carrySameProfileOrigin(existing, validated)
    const keepWitness = shouldKeepProfileOriginWitness(
      existing,
      validated,
      options.trustedRpcEnrichment === true
    )
    existing.updatedAt = new Date().toISOString()
    existing.appName = validated.appName?.trim() || DEFAULT_APP_NAME
    existing.config = {
      externalRestApiBaseUrl: validated.externalRestApiBaseUrl,
      rpcProxyBaseUrl: validated.rpcProxyBaseUrl || '',
      appName: validated.appName?.trim() || DEFAULT_APP_NAME,
      ...(validated.profileUiBaseUrl !== undefined
        ? { profileUiBaseUrl: validated.profileUiBaseUrl }
        : {}),
    }
    await writeRuntimeConfig(existing.filePath, existing.config)
    if (!keepWitness) originRecordWitnesses.set(existing, {})
    activeRuntimeOptionId = existing.id
    applyRuntimeConfig(existing.config, true)
    await persistProfilesIndex(storedProfiles, activeRuntimeOptionId)
    return
  }

  const directoryPath = runtimeConfigDirectoryPath()
  const filePath = nextProfileFilePath(directoryPath, validated.appName || DEFAULT_APP_NAME)
  const timestamp = new Date().toISOString()
  const profile: StoredRuntimeProfile = {
    id: `${toAppSlug(validated.appName || DEFAULT_APP_NAME)}-${randomUUID()}`,
    appName: validated.appName?.trim() || DEFAULT_APP_NAME,
    filePath,
    createdAt: timestamp,
    updatedAt: timestamp,
    config: validated,
  }
  await writeRuntimeConfig(filePath, validated)
  storedProfiles = [...storedProfiles, profile]
  activeRuntimeOptionId = profile.id
  applyRuntimeConfig(validated, true)
  await persistProfilesIndex(storedProfiles, activeRuntimeOptionId)
}

/**
 * Derive the environment namespacing key from a runtime config's external-rest-api
 * and rpc-proxy base origins. Same REST origin + different RPC
 * origin is a different runtime boundary because desktop session tokens are
 * accepted by the RPC proxy, not by external-rest-api alone.
 *
 * The raw identity is not filesystem/keychain-safe (it carries `://`, `:`), so we
 * emit a stable, collision-resistant slug: a lowercase `scheme_host_port`
 * fragment for human debuggability, suffixed with a 12-hex sha256 of the full
 * identity so distinct origins can never collide even when the slug is truncated.
 */
function resolveOriginKeyPart(value: string): string {
  const raw = String(value || '').trim()
  try {
    return new URL(raw).origin
  } catch {
    return raw || 'unknown'
  }
}

export function resolveEnvKey(externalRestApiBaseUrl: string, rpcProxyBaseUrl = ''): string {
  const restOrigin = resolveOriginKeyPart(externalRestApiBaseUrl)
  const rpcOrigin = rpcProxyBaseUrl.trim() ? resolveOriginKeyPart(rpcProxyBaseUrl) : ''
  const identity = rpcOrigin ? `${restOrigin}|rpc=${rpcOrigin}` : restOrigin
  const slugSource = rpcOrigin ? `${restOrigin}_${rpcOrigin}` : restOrigin
  const slug = slugSource
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48)
  const hash = createHash('sha256').update(identity).digest('hex').slice(0, 12)
  return `${slug || 'env'}-${hash}`
}

/** Hydrated active profile identity without constructing the diagnostics projection. */
export function getActiveRuntimeConfigOptionId(): string | null {
  hydrateDesktopRuntimeConfig()
  return activeRuntimeOptionId
}

/** Capture the selected deployment and, when present, its live saved record. */
export function captureProfileOriginBinding(): ProfileOriginBinding {
  hydrateDesktopRuntimeConfig()
  const profile = storedProfiles.find(item => item.id === activeRuntimeOptionId)
  return {
    profileId: profile?.id ?? null,
    filePath: profile?.filePath ?? null,
    restBaseUrl: config.externalRestApiBaseUrl,
    rpcBaseUrl: config.rpcProxyBaseUrl,
    witness: profile ? originRecordWitness(profile) : null,
    ...(profile && Object.prototype.hasOwnProperty.call(profile.config, 'profileUiBaseUrl')
      ? { profileUiBaseUrl: profile.config.profileUiBaseUrl }
      : {}),
  }
}

function sameOptionalEndpoint(left: string, right: string): boolean {
  return left === right || (Boolean(left && right) && sameDesktopRestEndpoint(left, right))
}

/** Caller must hold the existing native auth/environment owner. */
export async function persistProfileOriginForBinding(
  binding: ProfileOriginBinding,
  origin: string
): Promise<ProfileOriginPersistenceOutcome> {
  const profile = storedProfiles.find(item => item.id === binding.profileId)
  if (
    !profile ||
    profile.filePath !== binding.filePath ||
    originRecordWitness(profile) !== binding.witness ||
    activeRuntimeOptionId !== binding.profileId ||
    !sameDesktopRestEndpoint(config.externalRestApiBaseUrl, binding.restBaseUrl) ||
    !sameOptionalEndpoint(config.rpcProxyBaseUrl, binding.rpcBaseUrl)
  ) {
    throw new Error('Profile UI deployment changed')
  }
  let diskText: string
  try {
    diskText = await fsp.readFile(profile.filePath, 'utf8')
  } catch {
    // Optional origin persistence must not turn a valid discovery into failure.
    return { kind: 'unavailable', reason: 'read' }
  }
  let disk: unknown
  try {
    disk = JSON.parse(diskText) as unknown
  } catch {
    // Keep the parse failure explicit while leaving cache and disk untouched.
    return { kind: 'unavailable', reason: 'parse' }
  }
  if (!disk || typeof disk !== 'object' || Array.isArray(disk)) {
    return { kind: 'unavailable', reason: 'parse' }
  }
  const fields = disk as Record<string, unknown>
  if (
    typeof fields.externalRestApiBaseUrl !== 'string' ||
    !sameDesktopRestEndpoint(fields.externalRestApiBaseUrl, binding.restBaseUrl) ||
    !sameOptionalEndpoint(String(fields.rpcProxyBaseUrl || ''), binding.rpcBaseUrl)
  ) {
    return { kind: 'unavailable', reason: 'binding' }
  }
  if (Object.prototype.hasOwnProperty.call(fields, 'profileUiBaseUrl')) {
    let profileUiBaseUrl: string | null
    try {
      profileUiBaseUrl = validateProfileUiOrigin(fields.profileUiBaseUrl, binding.restBaseUrl)
    } catch {
      // A present but invalid disk value remains an explicit fail-closed marker.
      profileUiBaseUrl = null
    }
    profile.config = { ...profile.config, profileUiBaseUrl }
    return { kind: 'existing', profileUiBaseUrl }
  }
  try {
    await fsp.writeFile(
      profile.filePath,
      JSON.stringify({ ...fields, profileUiBaseUrl: origin }, null, 2),
      { encoding: 'utf8', mode: 0o600 }
    )
  } catch {
    // Report optional persistence failure without claiming or caching a save.
    return { kind: 'unavailable', reason: 'write' }
  }
  profile.config = { ...profile.config, profileUiBaseUrl: origin }
  return { kind: 'persisted', profileUiBaseUrl: origin }
}

/** Env key for the CURRENTLY active runtime config (main-process surfaces). */
export function getActiveEnvKey(): string {
  hydrateDesktopRuntimeConfig()
  return resolveEnvKey(config.externalRestApiBaseUrl, config.rpcProxyBaseUrl)
}

/**
 * Legacy env key from the pre-RPC-origin namespace. Used only for one-shot
 * upgrade migration into the current REST+RPC namespace.
 */
export function getActiveLegacyRestOnlyEnvKey(): string {
  hydrateDesktopRuntimeConfig()
  return resolveEnvKey(config.externalRestApiBaseUrl)
}

/**
 * Return the pre-RPC-origin namespace only when it maps to one configured
 * environment. Two profiles sharing REST but using different RPC origins
 * cannot safely claim the same legacy token or chat tree.
 */
export function getActiveLegacyEnvKeys(): string[] {
  hydrateDesktopRuntimeConfig()
  const envKey = getActiveEnvKey()
  const legacyEnvKey = getActiveLegacyRestOnlyEnvKey()
  if (legacyEnvKey === envKey) return []

  const matchingEnvironmentKeys = new Set(
    buildRuntimeConfigOptions(storedProfiles, localhostRuntimeConfig, true)
      .filter(option => resolveEnvKey(option.externalRestApiBaseUrl) === legacyEnvKey)
      .map(option => resolveEnvKey(option.externalRestApiBaseUrl, option.rpcProxyBaseUrl))
  )
  return matchingEnvironmentKeys.size > 1 ? [] : [legacyEnvKey]
}

export function getDesktopRuntimeConfigState(): DesktopRuntimeConfigState {
  hydrateDesktopRuntimeConfig()
  const current = currentRuntimeConfig()
  const isLocalhost = isLocalhostRuntimeConfig(current)
  const selectorVisible = isRuntimeConfigSelectorVisible()
  const options = buildRuntimeConfigOptions(storedProfiles, localhostRuntimeConfig, true)
  const selectedUnconfiguredOptionId = options.some(option => option.id === activeRuntimeOptionId)
    ? activeRuntimeOptionId
    : null
  const activeOptionId = desktopRuntimeConfigured
    ? options.some(option => option.id === activeRuntimeOptionId)
      ? activeRuntimeOptionId
      : null
    : selectedUnconfiguredOptionId
  return {
    configured: desktopRuntimeConfigured,
    isLocalhost,
    selectorVisible,
    activeOptionId,
    currentConfig: current,
    envKey: resolveEnvKey(current.externalRestApiBaseUrl, current.rpcProxyBaseUrl),
    storagePath: explicitRuntimeConfigPath() || runtimeConfigDirectoryPath(),
    options,
  }
}

export async function selectDesktopRuntimeConfigOption(optionId: string): Promise<void> {
  hydrateDesktopRuntimeConfig()
  const id = String(optionId || '').trim()
  if (!id) throw new Error('runtime configuration id is required')

  if (id === LOCALHOST_OPTION_ID) {
    activeRuntimeOptionId = LOCALHOST_OPTION_ID
    applyRuntimeConfig(localhostRuntimeConfig, true)
    await persistProfilesIndex(storedProfiles, LOCALHOST_OPTION_ID)
    return
  }

  const selected = storedProfiles.find(profile => profile.id === id)
  if (!selected) throw new Error('runtime configuration not found')

  activeRuntimeOptionId = selected.id
  applyRuntimeConfig(selected.config, true)
  await persistProfilesIndex(storedProfiles, activeRuntimeOptionId)
}

export async function clearDesktopRuntimeConfigSelection(): Promise<void> {
  hydrateDesktopRuntimeConfig()
  activeRuntimeOptionId = null
  desktopRuntimeConfigured = false
  applyRuntimeConfig(envRuntimeConfig, false)
  await persistProfilesIndex(storedProfiles, null)
}

export async function deleteDesktopRuntimeConfigOption(optionId: string): Promise<void> {
  hydrateDesktopRuntimeConfig()
  const id = String(optionId || '').trim()
  if (!id) throw new Error('runtime configuration id is required')

  const selected = storedProfiles.find(profile => profile.id === id)
  if (!selected) throw new Error('runtime configuration not found')

  storedProfiles = storedProfiles.filter(profile => profile.id !== id)
  await fsp.rm(selected.filePath, { force: true })

  if (activeRuntimeOptionId === id) {
    const fallbackProfile = resolveActiveProfile(storedProfiles, null)
    if (fallbackProfile) {
      activeRuntimeOptionId = fallbackProfile.id
      applyRuntimeConfig(fallbackProfile.config, true)
    } else if (envRuntimeConfigured) {
      activeRuntimeOptionId = envMatchesLocalhostOption ? LOCALHOST_OPTION_ID : null
      applyRuntimeConfig(envRuntimeConfig, true)
    } else if (shouldPreferLocalhostByDefault()) {
      activeRuntimeOptionId = LOCALHOST_OPTION_ID
      applyRuntimeConfig(localhostRuntimeConfig, true)
    } else {
      activeRuntimeOptionId = null
      desktopRuntimeConfigured = false
      applyRuntimeConfig(envRuntimeConfig, false)
    }
  }

  const persistedActiveProfileId = storedProfiles.some(
    profile => profile.id === activeRuntimeOptionId
  )
    ? activeRuntimeOptionId
    : null
  await persistProfilesIndex(storedProfiles, persistedActiveProfileId)
}

/**
 * Web BFF runtime configuration — drop-in replacement for `desktop-app/src/config.ts`
 * so canonical `AuthClient`, `RpcProxyClient`, `httpClient`, and `GfsClient` run in
 * plain Node.js with zero Electron dependencies.
 */
import { createHash, randomUUID } from 'node:crypto'
import type {
  DesktopRuntimeConfig,
  DesktopRuntimeConfigOption,
  DesktopRuntimeConfigState,
} from '../../src/types.js'

export interface WebBffConfig {
  externalRestApiBaseUrl: string
  rpcProxyBaseUrl: string
  profileUiBaseUrl: string
  appName: string
  requestTimeoutMs: number
  gfsUploadTimeoutMs: number
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

function hostLabel(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export const config: WebBffConfig = {
  externalRestApiBaseUrl: normalizeBaseUrl(
    process.env.EVENFIRE_REST_API_URL || process.env.EXTERNAL_REST_API_BASE_URL || ''
  ),
  rpcProxyBaseUrl: normalizeBaseUrl(
    process.env.EVENFIRE_RPC_PROXY_URL || process.env.RPC_PROXY_BASE_URL || ''
  ),
  profileUiBaseUrl: normalizeBaseUrl(process.env.EVENFIRE_PROFILE_UI_URL || ''),
  appName: (process.env.EVENFIRE_APP_NAME || 'Evenfire').trim() || 'Evenfire',
  requestTimeoutMs: Number(process.env.EVENFIRE_REQUEST_TIMEOUT_MS || 20_000),
  gfsUploadTimeoutMs: Number(process.env.EVENFIRE_GFS_UPLOAD_TIMEOUT_MS || 60_000),
}

const savedOptions: DesktopRuntimeConfigOption[] = []
let activeOptionId: string | null = null

export function getAdminConsoleUrl(): string {
  const explicit = (process.env.EVENFIRE_ADMIN_CONSOLE_URL || '').trim()
  if (explicit) return explicit
  if (!config.externalRestApiBaseUrl) return 'https://app.dev.evenfire.ai/'
  try {
    const parsed = new URL(config.externalRestApiBaseUrl)
    if (parsed.hostname === 'api.dev.evenfire.ai') return 'https://app.dev.evenfire.ai/'
    if (parsed.hostname === 'api.prod.evenfire.ai') return 'https://app.prod.evenfire.ai/'
    if (parsed.hostname.startsWith('api.')) {
      return `${parsed.protocol}//app.${parsed.hostname.slice(4)}/`
    }
    return `${parsed.origin}/`
  } catch {
    return 'https://app.dev.evenfire.ai/'
  }
}

export function isWebEnvironmentConfigured(): boolean {
  return Boolean(config.externalRestApiBaseUrl)
}

export function getWebEnvKey(): string {
  const base = config.externalRestApiBaseUrl || 'unconfigured'
  const slug =
    base
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 24) || 'env'
  const hash = createHash('sha256').update(base).digest('hex').slice(0, 12)
  return `${slug}-${hash}`
}

export function getRuntimeConfigState(): DesktopRuntimeConfigState {
  const configured = isWebEnvironmentConfigured()
  const isLocalhost = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(
    config.externalRestApiBaseUrl
  )
  const currentConfig: DesktopRuntimeConfig | undefined = configured
    ? {
        appName: config.appName,
        externalRestApiBaseUrl: config.externalRestApiBaseUrl,
        rpcProxyBaseUrl: config.rpcProxyBaseUrl || undefined,
      }
    : undefined

  return {
    configured,
    isLocalhost,
    selectorVisible: true,
    activeOptionId: configured ? activeOptionId : null,
    currentConfig,
    envKey: getWebEnvKey(),
    storagePath: 'web-bff',
    options: [...savedOptions],
  }
}

export function selectEnvironmentOption(optionId: string): DesktopRuntimeConfigState {
  const found = savedOptions.find(o => o.id === optionId)
  if (!found) {
    throw new Error(`Unknown environment option: ${optionId}`)
  }
  activeOptionId = found.id
  config.externalRestApiBaseUrl = found.externalRestApiBaseUrl
  config.rpcProxyBaseUrl = found.rpcProxyBaseUrl
  config.appName = found.appName
  return getRuntimeConfigState()
}

export function deleteEnvironmentOption(optionId: string): DesktopRuntimeConfigState {
  const idx = savedOptions.findIndex(o => o.id === optionId)
  if (idx >= 0) savedOptions.splice(idx, 1)
  if (activeOptionId === optionId) {
    const next = savedOptions[0] || null
    activeOptionId = next ? next.id : null
    config.externalRestApiBaseUrl = next ? next.externalRestApiBaseUrl : ''
    config.rpcProxyBaseUrl = next ? next.rpcProxyBaseUrl : ''
    config.appName = next ? next.appName : 'Evenfire'
  }
  return getRuntimeConfigState()
}

export async function configureEnvironment(
  restApiBaseUrl: string,
  opts?: { appName?: string; rpcProxyBaseUrl?: string }
): Promise<DesktopRuntimeConfigState> {
  const normalizedRest = normalizeBaseUrl(restApiBaseUrl)
  if (!normalizedRest) {
    throw new Error('External REST API URL is required.')
  }

  let discoveredRpc = normalizeBaseUrl(opts?.rpcProxyBaseUrl || '')
  let discoveredAppName = opts?.appName?.trim() || ''
  let discoveredProfileUi = ''

  // Auto-discover rpcProxyBaseUrl from the live cluster (same endpoint Electron uses)
  if (!discoveredRpc) {
    try {
      const res = await fetch(`${normalizedRest}/api/v1/desktop/environment`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      })
      if (res.ok) {
        const body = (await res.json()) as {
          appName?: string
          rpcProxyBaseUrl?: string
          profileUiBaseUrl?: string | null
          externalRestApiBaseUrl?: string
        }
        if (body.rpcProxyBaseUrl) {
          discoveredRpc = normalizeBaseUrl(body.rpcProxyBaseUrl)
        }
        if (body.appName && !discoveredAppName) {
          discoveredAppName = body.appName.trim()
        }
        if (body.profileUiBaseUrl) {
          discoveredProfileUi = normalizeBaseUrl(body.profileUiBaseUrl)
        }
      }
    } catch (err) {
      console.warn(
        `[web-bff] /api/v1/desktop/environment discovery failed for ${normalizedRest}:`,
        err instanceof Error ? err.message : String(err)
      )
    }
  }

  const finalAppName = discoveredAppName || 'Evenfire'
  config.externalRestApiBaseUrl = normalizedRest
  config.rpcProxyBaseUrl = discoveredRpc
  config.appName = finalAppName
  if (discoveredProfileUi) {
    config.profileUiBaseUrl = discoveredProfileUi
  }

  const existing = savedOptions.find(o => o.externalRestApiBaseUrl === normalizedRest)
  const label = `${finalAppName} (${hostLabel(normalizedRest)})`
  if (existing) {
    existing.label = label
    existing.appName = finalAppName
    existing.rpcProxyBaseUrl = discoveredRpc
    activeOptionId = existing.id
  } else {
    const id = `web-env-${randomUUID().slice(0, 8)}`
    savedOptions.push({
      id,
      label,
      source: 'file',
      configPath: null,
      externalRestApiBaseUrl: normalizedRest,
      rpcProxyBaseUrl: discoveredRpc,
      appName: finalAppName,
    })
    activeOptionId = id
  }

  console.log(
    `[web-bff] Configured environment: REST=${config.externalRestApiBaseUrl} RPC=${config.rpcProxyBaseUrl || '(not discovered)'}`
  )
  return getRuntimeConfigState()
}

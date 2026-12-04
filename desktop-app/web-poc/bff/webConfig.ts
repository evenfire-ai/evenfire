/**
 * Web BFF runtime configuration — drop-in replacement for `desktop-app/src/config.ts`
 * so canonical `AuthClient`, `RpcProxyClient`, `httpClient`, and `GfsClient` run in
 * plain Node.js with zero Electron dependencies.
 */
import { createHash } from 'node:crypto'
import type { DesktopRuntimeConfig, DesktopRuntimeConfigState } from '../../src/types.js'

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
  const activeOptionId = configured ? 'web-env-primary' : null
  const activeConfig: DesktopRuntimeConfig = {
    appName: config.appName,
    externalRestApiBaseUrl: config.externalRestApiBaseUrl,
    rpcProxyBaseUrl: config.rpcProxyBaseUrl || undefined,
  }
  const options = configured
    ? [
        {
          id: 'web-env-primary',
          label: config.appName,
          source: 'saved' as const,
          deletable: false,
          config: activeConfig,
        },
      ]
    : []

  return {
    configured,
    activeOptionId,
    activeConfig,
    options,
  }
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

  config.externalRestApiBaseUrl = normalizedRest
  if (discoveredRpc) {
    config.rpcProxyBaseUrl = discoveredRpc
  }
  if (discoveredAppName) {
    config.appName = discoveredAppName
  }
  if (discoveredProfileUi) {
    config.profileUiBaseUrl = discoveredProfileUi
  }

  console.log(
    `[web-bff] Configured environment: REST=${config.externalRestApiBaseUrl} RPC=${config.rpcProxyBaseUrl || '(not discovered)'}`
  )
  return getRuntimeConfigState()
}

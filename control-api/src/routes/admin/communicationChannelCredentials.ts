import { type Response, Router } from 'express'
import { config } from '../../config.js'
import { asyncHandler } from '../../http/asyncHandler.js'
import { enforceNamespace } from '../../http/namespaceAudit.js'
import type { K8sGateway } from '../../k8s.js'
import { slackEmailPermissionState } from '../../services/externalChannelIdentityService.js'
import { secretKeyNames } from '../../services/secretKeyNames.js'
import {
  ccCredentialsSecretName,
  communicationChannelCredentialsSecretRefError,
} from './communicationChannelSpecHelpers.js'

const ALLOWED_CREDENTIAL_KEYS = new Set([
  'telegram-bot-token',
  'slack-signing-secret',
  'slack-bot-token',
  'teams-app-password',
  'email-username',
  'email-password',
])

export function validateCommunicationChannelCredentials(
  data: unknown
): { ok: true; values: Record<string, string> } | { ok: false; error: string } {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'request body must be a non-empty key-value map of credentials' }
  }
  const values = data as Record<string, unknown>
  if (Object.keys(values).length === 0) {
    return { ok: false, error: 'request body must be a non-empty key-value map of credentials' }
  }
  const cleaned: Record<string, string> = {}
  for (const [key, value] of Object.entries(values)) {
    if (!ALLOWED_CREDENTIAL_KEYS.has(key)) {
      return { ok: false, error: `unsupported credential key "${key}"` }
    }
    if (typeof value !== 'string') {
      return { ok: false, error: `credentials["${key}"] must be a string` }
    }
    const trimmed = value.trim()
    if (trimmed) cleaned[key] = trimmed
  }
  if (Object.keys(cleaned).length === 0) {
    return { ok: false, error: 'request body must be a non-empty key-value map of credentials' }
  }
  return { ok: true, values: cleaned }
}

/** The request is valid; the ref stored on the channel blocks it. */
function sendForeignSecretRefError(res: Response, error: string): void {
  res.status(409).json({ code: 'communication_channel_credentials_secret_ref_foreign', error })
}

export function registerCommunicationChannelCredentialsRoutes(
  router: Router,
  gateway: K8sGateway
): void {
  /**
   * Which credential keys this channel actually holds — names only, never values.
   *
   * The credentials panel used to infer presence from `credentialsSecretRef`
   * alone, so a Telegram-only channel rendered a populated Slack Signing Secret
   * field. Per-key names are the smallest answer that stops that lie.
   *
   * An absent Secret is 200 with `keys: []`, not 404: "no credentials yet" is a
   * normal state the panel renders, and a 404 would make every caller handle
   * two shapes for one meaning. An unreadable Secret (RBAC, apiserver failure)
   * propagates instead, so a denial is never laundered into "not configured".
   */
  router.get(
    '/admin/communication-channels/:name/credentials',
    enforceNamespace(config.communicationChannelsNamespace),
    asyncHandler(async (req, res) => {
      const ns = config.communicationChannelsNamespace
      const name = req.params.name

      const cc = (await gateway.getResource('communicationchannels', name, ns)) as {
        spec?: { credentialsSecretRef?: { name?: string } }
      }
      // The stored ref wins, whatever Secret it names, otherwise the conventional
      // name the PUT would create. Reading the ref matters — a channel pointing at
      // another Secret would otherwise report the keys of a `cc-<name>-credentials`
      // that may not exist, reintroducing the lie. The PUT and the key DELETE act
      // only on the channel's own Secret and refuse a ref that names another one.
      const secretName = cc.spec?.credentialsSecretRef?.name || ccCredentialsSecretName(name)

      const keys = await secretKeyNames(gateway, secretName, ns)

      res.status(200).json({ name, secretName, namespace: ns, keys })
    })
  )

  /**
   * Whether the channel's Slack bot token holds `users:read.email`, which the
   * email link of senders needs. One `auth.test` call per request;
   * `unknown` when the token is absent or the call fails.
   */
  router.get(
    '/admin/communication-channels/:name/slack-email-permission',
    enforceNamespace(config.communicationChannelsNamespace),
    asyncHandler(async (req, res) => {
      const state = await slackEmailPermissionState(
        gateway,
        config.communicationChannelsNamespace,
        req.params.name
      )
      res.status(200).json({ state })
    })
  )

  router.put(
    '/admin/communication-channels/:name/credentials',
    enforceNamespace(config.communicationChannelsNamespace),
    asyncHandler(async (req, res) => {
      const ns = config.communicationChannelsNamespace
      const name = req.params.name
      const validation = validateCommunicationChannelCredentials(req.body)
      if (!validation.ok) {
        res.status(400).json({ error: validation.error })
        return
      }
      const data = validation.values

      const cc = (await gateway.getResource('communicationchannels', name, ns)) as {
        metadata?: { name?: string }
        spec?: Record<string, unknown> & {
          credentialsSecretRef?: { name?: string }
        }
      }
      const storedSpec = cc.spec
      const existingSecretName = storedSpec?.credentialsSecretRef?.name
      if (existingSecretName) {
        const secretRefError = communicationChannelCredentialsSecretRefError(name, storedSpec)
        if (secretRefError) {
          sendForeignSecretRefError(res, secretRefError)
          return
        }
        await gateway.mergeSecret({
          name: existingSecretName,
          namespace: ns,
          type: 'Opaque',
          stringData: data,
        })
        // Names-only response (mirrors routes/admin/secrets.ts, PR #223 policy):
        // respond with only the rotated key NAMES, never secret values. The write
        // result is not echoed — a merge-patch touches the whole Secret (including
        // keys the caller did not send), so echoing raw k8s data would leak values
        // into the HTTP response body (logs/proxies/error-trackers). `rotatedKeys`
        // reflects exactly the keys this request wrote.
        res.status(200).json({
          name,
          secretName: existingSecretName,
          namespace: ns,
          rotated: true,
          rotatedKeys: Object.keys(data).sort((a, b) => a.localeCompare(b)),
        })
        return
      }

      const secretName = ccCredentialsSecretName(name)
      await gateway.createSecret({
        name: secretName,
        namespace: ns,
        type: 'Opaque',
        stringData: data,
      })
      // Only the ref changes, on the channel as it is stored now. The spec read
      // above can be older than another save, and writing it back would undo that
      // save: a channel restricted meanwhile would be open again.
      await gateway.mutateResource(
        'communicationchannels',
        name,
        current => ({ spec: { ...current.spec, credentialsSecretRef: { name: secretName } } }),
        ns
      )
      // Names-only for consistency with the rotated:true branch and the #223
      // policy. The write result (the CommunicationChannel CRD) is not
      // echoed — respond with only the written key NAMES.
      res.status(200).json({
        name,
        secretName,
        namespace: ns,
        rotated: false,
        rotatedKeys: Object.keys(data).sort((a, b) => a.localeCompare(b)),
      })
    })
  )

  router.delete(
    '/admin/communication-channels/:name/credentials/:key',
    enforceNamespace(config.communicationChannelsNamespace),
    asyncHandler(async (req, res) => {
      const ns = config.communicationChannelsNamespace
      const name = req.params.name
      const key = String(req.params.key || '').trim()
      if (!ALLOWED_CREDENTIAL_KEYS.has(key)) {
        res.status(400).json({ error: 'unsupported_credential_key' })
        return
      }
      const { spec: storedSpec } = (await gateway.getResource(
        'communicationchannels',
        name,
        ns
      )) as {
        spec?: { credentialsSecretRef?: { name?: string } }
      }
      const secretName = storedSpec?.credentialsSecretRef?.name
      if (!secretName) {
        res.status(404).json({ error: 'credentials_secret_not_found' })
        return
      }
      const secretRefError = communicationChannelCredentialsSecretRefError(name, storedSpec)
      if (secretRefError) {
        sendForeignSecretRefError(res, secretRefError)
        return
      }
      await gateway.removeSecretKey({
        name: secretName,
        namespace: ns,
        key,
      })
      res.status(200).json({ name, secretName, namespace: ns, deletedKey: key })
    })
  )
}

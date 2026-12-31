import { type Request, type Response, Router } from 'express'
import { config } from '../../config.js'
import { asyncHandler } from '../../http/asyncHandler.js'
import { k8sSafeFailureMessage } from '../../http/k8sError.js'
import { enforceNamespace } from '../../http/namespaceAudit.js'
import type { K8sGateway } from '../../k8s.js'
import type { UiAuthedRequest } from '../../middleware/controlUIAuth.js'
import { rootLogger } from '../../observability/logger.js'
import { slackEmailPermissionState } from '../../services/externalChannelIdentityService.js'
import {
  type EffectCheck,
  adminRoute,
  withEffectCheck,
} from '../../services/identity/adminEffect.js'
import { KubernetesWriteUnknownError } from '../../services/identity/adminWriteLimit.js'
import { secretKeyNames } from '../../services/secretKeyNames.js'
import type { SecretSnapshot } from '../../services/secretRepository.js'
import {
  type SlackAppPerChannelVerdict,
  checkSlackAppPerChannel,
  isSlackChannel,
} from '../../services/slackSharedWorkspaceCheck.js'
import type { SecretUpsertRequest } from '../../types.js'
import { sendChannelNotFound } from './communicationChannelRefusals.js'
import {
  ccCredentialsSecretName,
  communicationChannelCredentialsSecretRefError,
} from './communicationChannelSpecHelpers.js'

const log = rootLogger.child({ module: 'admin-channel-credentials' })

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
    if (key === 'slack-bot-token' && trimmed && !/^[\x21-\x7e]+$/.test(trimmed)) {
      return {
        ok: false,
        error:
          'credentials["slack-bot-token"] must contain only printable ASCII characters and no spaces',
      }
    }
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

/** `"a", "b"`: channel refs for an error text, without the request's own namespace. */
function quotedChannelNames(namespace: string, refs: string[]): string {
  return refs
    .map(ref => (ref.startsWith(`${namespace}/`) ? ref.slice(namespace.length + 1) : ref))
    .map(name => `"${name}"`)
    .join(', ')
}

/**
 * Answers a save that the one-Slack-app-per-channel check refuses, before
 * anything is written. Returns false when the check lets the save go on.
 * Used by the create and the credentials PUT that send `slack-bot-token` to a
 * channel with Slack on, and by a create or a spec PUT that turns Slack on over
 * a stored credentials Secret.
 */
export function sendSlackAppCheckRefusal(
  res: Response,
  namespace: string,
  verdict: SlackAppPerChannelVerdict
): boolean {
  if (verdict.kind === 'unique') return false
  if (verdict.kind === 'shared') {
    const names = quotedChannelNames(namespace, verdict.conflictingChannels)
    res.status(409).json({
      code: 'slack_app_shared',
      error:
        `This channel's bot token belongs to the same Slack app as the External channel ${names}. ` +
        'Each External channel needs its own Slack app. Enter the bot token of another Slack app in ' +
        "this channel's credentials and save again, or replace the bot token of the channel named here.",
      conflictingChannels: verdict.conflictingChannels,
    })
    return true
  }
  if (verdict.kind === 'ownTokenRejected') {
    res.status(400).json({
      code: 'slack_bot_token_rejected',
      error: `Slack rejected this channel's bot token: ${verdict.providerError}.`,
      providerError: verdict.providerError,
    })
    return true
  }
  const { unansweredChannels } = verdict
  res.status(503).json({
    code: 'slack_app_check_unavailable',
    error:
      'control-api could not check that no other External channel uses the same Slack app: Slack ' +
      'gave no usable answer, or control-api could not list the other External channels or read ' +
      'the credentials Secret of one of them. This request saved nothing. Try again.' +
      (unansweredChannels.length > 0
        ? ` External channels without an answer: ${quotedChannelNames(namespace, unansweredChannels)}. ` +
          'If this error continues, replace or clear the Slack bot token of those channels, or remove ' +
          "Slack from them; if control-api cannot read a channel's credentials Secret (log event " +
          'slack_app_check_secret_unreadable), restore its access to that Secret instead.'
        : ''),
    ...(unansweredChannels.length > 0 ? { unansweredChannels } : {}),
  })
  return true
}

/**
 * Removes the Secret that a request has created, when the administrator was refused
 * before the channel could refer to it. Left behind it would block every later
 * attempt. Nobody is checked for this, and the request answers with its refusal,
 * whether the Secret could be removed or not.
 */
async function undoFirstCredentials(
  gateway: K8sGateway,
  { name, namespace, uid, resourceVersion }: SecretSnapshot,
  admin: string | undefined
): Promise<void> {
  try {
    await gateway.deleteSecret(name, namespace, { uid, resourceVersion })
  } catch (err) {
    if (err instanceof KubernetesWriteUnknownError) {
      log.warn(
        {
          event: 'communication_channel_credentials_undo_unknown',
          secretName: name,
          namespace,
          admin,
        },
        'nobody knows whether the Secret of refused channel credentials was removed'
      )
      return
    }
    log.error(
      {
        event: 'communication_channel_credentials_undo_failed',
        secretName: name,
        namespace,
        admin,
        reason: k8sSafeFailureMessage(err, 'no reason given'),
      },
      'the Secret of refused channel credentials could not be removed'
    )
  }
}

type CredentialsChannel = {
  spec?: Record<string, unknown> & { credentialsSecretRef?: { name?: string } }
}

/** The stored channel of a credentials write, or null after answering that it does not exist. */
async function readChannelOrRefuse(
  gateway: K8sGateway,
  req: Request,
  res: Response,
  name: string,
  namespace: string
): Promise<CredentialsChannel | null> {
  try {
    return (await gateway.getResource(
      'communicationchannels',
      name,
      namespace
    )) as CredentialsChannel
  } catch (err) {
    if (sendChannelNotFound(req, res, err)) return null
    throw err
  }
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

  // The point of no return is the one change of the stored Secret, or, for the first
  // credentials of a channel, the ref to the Secret that this request has created.
  router.put(
    '/admin/communication-channels/:name/credentials',
    enforceNamespace(config.communicationChannelsNamespace),
    adminRoute('outside', async (req: UiAuthedRequest, res) => {
      const ns = config.communicationChannelsNamespace
      const name = req.params.name
      const validation = validateCommunicationChannelCredentials(req.body)
      if (!validation.ok) {
        res.status(400).json({ error: validation.error })
        return
      }
      const data = validation.values

      const cc = await readChannelOrRefuse(gateway, req, res, name, ns)
      if (!cc) return
      const storedSpec = cc.spec
      const existingSecretName = storedSpec?.credentialsSecretRef?.name
      if (existingSecretName) {
        const secretRefError = communicationChannelCredentialsSecretRefError(name, storedSpec)
        if (secretRefError) {
          sendForeignSecretRefError(res, secretRefError)
          return
        }
      }
      const botToken = data['slack-bot-token']
      if (botToken !== undefined && isSlackChannel(storedSpec)) {
        const slackAppVerdict = await checkSlackAppPerChannel(
          gateway,
          { namespace: ns, name },
          botToken
        )
        if (sendSlackAppCheckRefusal(res, ns, slackAppVerdict)) return
      }
      if (existingSecretName) {
        const rotated: SecretUpsertRequest = {
          name: existingSecretName,
          namespace: ns,
          type: 'Opaque',
          stringData: data,
        }
        await withEffectCheck(req, check =>
          check
            ? gateway.mergeSecret(rotated, undefined, undefined, check)
            : gateway.mergeSecret(rotated)
        )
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
      const first: SecretUpsertRequest = {
        name: secretName,
        namespace: ns,
        type: 'Opaque',
        stringData: data,
      }
      const created = await withEffectCheck(req, check =>
        check ? gateway.createSecret(first, undefined, check) : gateway.createSecret(first)
      )
      // Only the ref changes, on the channel as it is stored now. The spec read
      // above can be older than another save, and writing it back would undo that
      // save: a channel restricted meanwhile would be open again.
      //
      // False as long as the last check has not passed: then no attempt has stored
      // the ref. The check of an old account comes before the call, the one of a
      // member account before each attempt inside of it.
      let refMayBeStored = false
      try {
        await withEffectCheck(req, ask => {
          refMayBeStored = true
          const noted = async () => {
            refMayBeStored = false
            await ask?.()
            refMayBeStored = true
          }
          const check: [EffectCheck?] = ask ? [noted] : []
          return gateway.mutateResource(
            'communicationchannels',
            name,
            current => ({ spec: { ...current.spec, credentialsSecretRef: { name: secretName } } }),
            ns,
            ...check
          )
        })
      } catch (err) {
        if (!refMayBeStored) await undoFirstCredentials(gateway, created, req.adminAuth?.sub)
        if (sendChannelNotFound(req, res, err)) return
        throw err
      }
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
    adminRoute('outside', async (req, res) => {
      const ns = config.communicationChannelsNamespace
      const name = req.params.name
      const key = String(req.params.key || '').trim()
      if (!ALLOWED_CREDENTIAL_KEYS.has(key)) {
        res.status(400).json({ error: 'unsupported_credential_key' })
        return
      }
      const cc = await readChannelOrRefuse(gateway, req, res, name, ns)
      if (!cc) return
      const storedSpec = cc.spec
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
      const removed = { name: secretName, namespace: ns, key }
      await withEffectCheck(req, check =>
        check
          ? gateway.removeSecretKey(removed, undefined, check)
          : gateway.removeSecretKey(removed)
      )
      res.status(200).json({ name, secretName, namespace: ns, deletedKey: key })
    })
  )
}

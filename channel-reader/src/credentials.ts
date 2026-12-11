/**
 * Resolves per-CC bot credentials from K8s Secrets in the `channels` namespace.
 *
 * Each CommunicationChannel may declare `spec.credentialsSecretRef.name`
 * pointing at an Opaque Secret. The reader resolves it in every start and
 * restart pass, before any adapter is swapped, and decodes the well-known
 * keys by channel type. HCC owns the "react to Secret content change" path
 * via Deployment annotation rolls; channel-reader itself only needs
 * `secrets: get` on each channel's own Secret, `cc-<channel-name>-credentials`.
 * A channel that names another Secret is refused here, before the API is called.
 */
import type { CoreV1Api, V1Secret } from '@kubernetes/client-node'
import type { CommunicationChannelCRD } from './types'

export interface ResolvedCredentials {
  telegramBotToken?: string
  slackBotToken?: string
  teamsAppPassword?: string
  emailUsername?: string
  emailPassword?: string
}

function getErrorCode(err: unknown): number | undefined {
  const e = err as { code?: number; response?: { statusCode?: number } }
  return e.code ?? e.response?.statusCode
}

/**
 * Name of a CommunicationChannel's own credentials Secret. Pinned, with the
 * copies in control-api and HCC, to
 * `tests/contracts/communication-channel-credentials-secret-names.json`.
 */
export function communicationChannelCredentialsSecretName(ccName: string): string {
  return `cc-${ccName}-credentials`
}

/**
 * The reader did not get the Secret a CommunicationChannel names: the Secret
 * is not the channel's own (`not-own-secret`), or the API answered 403
 * (`forbidden`). The reader leaves that channel out of its channel set instead
 * of failing every channel of the Host. Only `forbidden` can change without a
 * change of the channel.
 */
export class SecretAccessDeniedError extends Error {
  readonly communicationChannelNamespace: string
  readonly communicationChannelName: string
  readonly secretName: string
  readonly denial: 'not-own-secret' | 'forbidden'

  constructor(
    communicationChannel: { namespace: string; name: string },
    secretName: string,
    denial: 'not-own-secret' | 'forbidden',
    options?: { cause?: unknown }
  ) {
    const reason =
      denial === 'forbidden'
        ? 'the API answered 403'
        : `the channel's own Secret is ${communicationChannelCredentialsSecretName(communicationChannel.name)}`
    super(
      `Reading Secret ${secretName} of CommunicationChannel ` +
        `${communicationChannel.namespace}/${communicationChannel.name} is denied: ${reason}`,
      options
    )
    this.denial = denial
    this.name = 'SecretAccessDeniedError'
    this.communicationChannelNamespace = communicationChannel.namespace
    this.communicationChannelName = communicationChannel.name
    this.secretName = secretName
  }
}

function decode(b64: string | undefined): string | undefined {
  if (!b64) return undefined
  return Buffer.from(b64, 'base64').toString('utf8')
}

// Mirror: control-api has an equivalent per-channel Secret reader at
// `control-api/src/services/communicationChannelCredentialsResolver.ts` (Figure
// D delivery worker). Intentionally NOT shared as a package — divergent
// lifecycles. Keep in sync by hand only the Secret keys both read (Telegram,
// Slack, Teams) and the Secret 404 that resolves to no credentials. See Figure D
// PR1 plan (Option C).
// The typed denial error exists only in the reader; control-api's resolver keeps rethrowing every non-404 error.
// Only the reader refuses a ref that is not the channel's own Secret; control-api's resolver reads the stored ref.
export class CredentialsResolver {
  constructor(
    private readonly coreApi: Pick<CoreV1Api, 'readNamespacedSecret'>,
    private readonly namespace: string
  ) {}

  async resolve(cc: CommunicationChannelCRD): Promise<ResolvedCredentials> {
    const ref = cc.spec.credentialsSecretRef
    if (!ref?.name) return {}

    // The reader's Role grants Secret names, not (channel, name) pairs: it lists
    // this name when another channel of the Host owns it.
    const ownSecretName = communicationChannelCredentialsSecretName(cc.name)
    if (ref.name !== ownSecretName) {
      throw new SecretAccessDeniedError(cc, ref.name, 'not-own-secret')
    }

    let secret: V1Secret
    try {
      secret = (await this.coreApi.readNamespacedSecret({
        name: ref.name,
        namespace: this.namespace,
      })) as V1Secret
    } catch (err) {
      if (getErrorCode(err) === 404) {
        console.warn(
          `[Credentials] CC ${cc.name} references missing Secret ${ref.name} in ns=${this.namespace}`
        )
        return {}
      }
      if (getErrorCode(err) === 403) {
        throw new SecretAccessDeniedError(cc, ref.name, 'forbidden', { cause: err })
      }
      throw err
    }

    const data = (secret.data ?? {}) as Record<string, string>
    return {
      telegramBotToken: decode(data['telegram-bot-token']),
      slackBotToken: decode(data['slack-bot-token']),
      teamsAppPassword: decode(data['teams-app-password']),
      emailUsername: decode(data['email-username']),
      emailPassword: decode(data['email-password']),
    }
  }
}

/**
 * Dev-mode resolver. Reads bot credentials from process.env directly
 * (CLERUM_TELEGRAM_BOT_TOKEN etc.) and returns the same values for every
 * CC. Used when CLERUM_DEV_MODE=true so local iteration can drive a
 * Telegram/Slack/Email bot without needing K8s Secrets.
 *
 * Production paths use the K8s-backed CredentialsResolver above.
 */
export class DevCredentialsResolver {
  async resolve(_cc: CommunicationChannelCRD): Promise<ResolvedCredentials> {
    return {
      telegramBotToken: process.env.CLERUM_TELEGRAM_BOT_TOKEN,
      slackBotToken: process.env.CLERUM_SLACK_BOT_TOKEN,
      teamsAppPassword: process.env.CLERUM_TEAMS_APP_PASSWORD,
      emailUsername: process.env.CLERUM_EMAIL_USERNAME,
      emailPassword: process.env.CLERUM_EMAIL_PASSWORD,
    }
  }
}

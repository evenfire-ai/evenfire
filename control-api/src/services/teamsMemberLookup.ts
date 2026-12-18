import { rootLogger } from '../observability/logger.js'
import { readCommunicationChannelOrNull } from './communicationChannelReader.js'
import type {
  ExternalChannelLookupContext,
  ExternalChannelLookupOutcome,
} from './externalChannelMediumAdapters.js'
import { extractK8sStatus } from './resourceServiceHelpers.js'
import {
  TEAMS_BOT_CONNECTOR_TIMEOUT_MS,
  fetchTeamsBotAccessToken,
  readTeamsAppPassword,
  teamsBotConnectorHeaders,
  teamsServiceBase,
} from './teamsBotConnectorClient.js'
import {
  type CommunicationChannelResource,
  projectTeamsChannel,
} from './workflowApprovalMediumTeamsVerificationService.js'

const log = rootLogger.child({ module: 'teams-member-lookup' })

type SecretResource = { data?: Record<string, string> }

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function finish(
  communicationChannelRef: string,
  outcome: ExternalChannelLookupOutcome,
  providerError?: string
): ExternalChannelLookupOutcome {
  const fields: Record<string, string> = {
    communicationChannelRef,
    outcome: outcome.kind,
  }
  if (providerError) fields.providerError = providerError
  if (outcome.kind === 'email') log.info(fields, 'teams member lookup outcome')
  else log.warn(fields, 'teams member lookup outcome')
  return outcome
}

/**
 * X4 Teams member lookup. With the channel's app credentials, asks Bot
 * Connector for the conversation member named by the sender's Entra object id
 * and returns one neutral lookup outcome. No retry, no second provider call and
 * no sign-in name used as email.
 *
 * Only the channel ref, the outcome name and a provider error code are logged;
 * the answer body, the email, the sign-in name and the object id are not.
 */
export async function lookupTeamsMemberEmail(
  ctx: ExternalChannelLookupContext
): Promise<ExternalChannelLookupOutcome> {
  const ref = ctx.communicationChannelRef

  // The address is refused before any channel or Secret read and before any
  // provider call: a missing or unaccepted serviceUrl can never reach Bot
  // Connector.
  const rawServiceUrl = (ctx.serviceUrl ?? '').trim()
  const serviceBase = rawServiceUrl ? teamsServiceBase(rawServiceUrl) : null
  if (!serviceBase) {
    return finish(
      ref,
      { kind: 'refused_unremembered' },
      rawServiceUrl ? 'service_url_unsupported' : 'service_url_missing'
    )
  }

  const askedObjectId = (ctx.providerDirectoryUserId ?? '').trim()
  const askedKey = askedObjectId.toLowerCase()
  if (!askedKey) return finish(ref, { kind: 'failed' }, 'directory_user_id_missing')
  const conversationId = (ctx.providerChannelId ?? '').trim()
  if (!conversationId) return finish(ref, { kind: 'failed' }, 'conversation_id_missing')

  let channelResource: CommunicationChannelResource | null
  try {
    channelResource = await readCommunicationChannelOrNull<CommunicationChannelResource>({
      gateway: ctx.gateway,
      channelName: ctx.channelName,
      channelNamespace: ctx.channelNamespace,
    })
  } catch {
    // A channel read other than 404 is a failed lookup, like a missing
    // channel; the outcome line records the failure without the error body.
    return finish(ref, { kind: 'failed' }, 'channel_unreadable')
  }
  if (!channelResource) return finish(ref, { kind: 'failed' }, 'channel_not_found')
  const projection = projectTeamsChannel(channelResource)
  if (!projection) return finish(ref, { kind: 'failed' }, 'teams_projection_missing')

  // The message's tenant must be the channel's tenant before the credentials
  // are read. A message without a tenant, or of another tenant, never triggers
  // a Secret read or a token request. Tenant ids are UUIDs compared without
  // case: the channel's tenant is operator-typed and may be upper case, while
  // Microsoft sends its own.
  const messageTenant = (ctx.providerWorkspaceId ?? '').trim()
  if (!messageTenant || messageTenant.toLowerCase() !== projection.tenantId.toLowerCase()) {
    return finish(ref, { kind: 'refused_unremembered' }, 'tenant_mismatch')
  }

  let secret: SecretResource
  try {
    secret = (await ctx.gateway.getSecret(
      projection.secretName,
      ctx.channelNamespace
    )) as SecretResource
  } catch (err) {
    return finish(
      ref,
      { kind: 'failed' },
      extractK8sStatus(err) === 404 ? 'secret_not_found' : 'secret_unreadable'
    )
  }
  const appPassword = readTeamsAppPassword(secret)
  if (!appPassword) return finish(ref, { kind: 'failed' }, 'teams_app_password_missing')

  let token: Awaited<ReturnType<typeof fetchTeamsBotAccessToken>>
  try {
    token = await fetchTeamsBotAccessToken({
      appId: projection.appId,
      tenantId: projection.tenantId,
      appPassword,
    })
  } catch {
    // X4 classifies a network error of the token exchange as `failed`; the
    // outcome line carries the provider error code.
    return finish(ref, { kind: 'failed' }, 'network_error')
  }
  if (!token.ok) return finish(ref, { kind: 'failed' }, token.error)

  const memberUrl = `${serviceBase}/v3/conversations/${encodeURIComponent(
    conversationId
  )}/members/${encodeURIComponent(askedObjectId)}`
  let response: Response
  try {
    response = await fetch(memberUrl, {
      method: 'GET',
      headers: teamsBotConnectorHeaders(token.accessToken),
      signal: AbortSignal.timeout(TEAMS_BOT_CONNECTOR_TIMEOUT_MS),
    })
  } catch (err) {
    return finish(ref, { kind: 'failed' }, isTimeoutError(err) ? 'timeout' : 'network_error')
  }

  let parsed: unknown
  let parseFailed = false
  try {
    parsed = await response.json()
  } catch (err) {
    if (isTimeoutError(err)) return finish(ref, { kind: 'failed' }, 'timeout')
    parseFailed = true
  }
  const record = parseFailed ? null : recordValue(parsed)

  if (!response.ok) {
    // Bot Connector answers every 4xx and 5xx with an ErrorResponse object,
    // `{ error: { code, message, innerHttpError } }`. Only `error.code` is read;
    // the message and the inner HTTP error are never read or logged. A body
    // without that code (not JSON, an `error` that is not an object, a missing
    // or empty code) is reported by its HTTP status.
    const providerError =
      nonEmptyString(recordValue(record?.error)?.code) ?? `http_${response.status}`
    if (response.status === 404 && providerError === 'MemberNotFoundInConversation') {
      return finish(ref, { kind: 'refused_unremembered' }, providerError)
    }
    return finish(ref, { kind: 'failed' }, providerError)
  }
  if (!record) return finish(ref, { kind: 'failed' }, 'invalid_response_body')

  // The five conditions of X4. Every answer that fails one is remembered as
  // provider_only: the sign-in name is never used as the email.
  const memberObjectId = nonEmptyString(record.aadObjectId)
  if (!memberObjectId || memberObjectId.toLowerCase() !== askedKey) {
    return finish(ref, { kind: 'refused_remembered' })
  }
  const memberTenantId = nonEmptyString(record.tenantId)
  if (!memberTenantId || memberTenantId.toLowerCase() !== projection.tenantId.toLowerCase()) {
    return finish(ref, { kind: 'refused_remembered' })
  }
  if (nonEmptyString(record.userRole) !== 'user') {
    return finish(ref, { kind: 'refused_remembered' })
  }
  if (typeof record.userPrincipalName === 'string' && record.userPrincipalName.includes('#EXT#')) {
    return finish(ref, { kind: 'refused_remembered' })
  }
  const email = nonEmptyString(record.email)
  if (!email) return finish(ref, { kind: 'refused_remembered' })
  return finish(ref, { kind: 'email', email })
}

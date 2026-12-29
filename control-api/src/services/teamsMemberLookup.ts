import { rootLogger } from '../observability/logger.js'
import { readCommunicationChannelOrNull } from './communicationChannelReader.js'
import type {
  ExternalChannelLookupContext,
  ExternalChannelLookupOutcome,
} from './externalChannelMediumAdapters.js'
import { extractK8sStatus } from './resourceServiceHelpers.js'
import {
  TEAMS_BOT_CONNECTOR_SCOPE,
  fetchTeamsBotAccessToken,
  readTeamsAppPassword,
  teamsBotConnectorHeaders,
  teamsBotConnectorSignal,
  teamsServiceBase,
} from './teamsBotConnectorClient.js'
import {
  type CommunicationChannelResource,
  projectTeamsChannel,
} from './workflowApprovalMediumTeamsVerificationService.js'

const log = rootLogger.child({ module: 'teams-member-lookup' })

type SecretResource = { data?: Record<string, string> }

/**
 * What one Teams member lookup found, or the reason it found no usable email:
 * - `not_email_linkable`: a role other than `user`, or an external sign-in name;
 * - `external_tenant`: the answer names a tenant other than the channel's;
 * - `no_email`: the member has no email;
 * - `tenant_mismatch`: the message's tenant is not the channel's, so the
 *   provider was not asked;
 * - `address_unusable`: the service address is missing or not accepted, so
 *   nothing was read and the provider was not asked;
 * - `member_not_found`: Bot Connector finds no such member in the conversation;
 * - `member_mismatch`: the answer names another object id;
 * - `incomplete_answer`: the answer lacks an object id, a tenant or a role;
 * - `failed`: the request lacks an object id or a conversation, or the channel,
 *   its credentials or the provider failed.
 */
export type TeamsMemberCause =
  | { kind: 'email'; email: string }
  | {
      kind:
        | 'not_email_linkable'
        | 'external_tenant'
        | 'no_email'
        | 'tenant_mismatch'
        | 'address_unusable'
        | 'member_not_found'
        | 'member_mismatch'
        | 'incomplete_answer'
        | 'failed'
    }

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

/** The neutral outcome the medium adapter returns for a cause. */
function neutralOutcome(cause: TeamsMemberCause): ExternalChannelLookupOutcome {
  switch (cause.kind) {
    case 'email':
      return { kind: 'email', email: cause.email }
    case 'failed':
      return { kind: 'failed' }
    case 'address_unusable':
    case 'tenant_mismatch':
    case 'member_not_found':
      return { kind: 'refused_unremembered' }
    case 'member_mismatch':
    case 'incomplete_answer':
    case 'external_tenant':
    case 'not_email_linkable':
    case 'no_email':
      return { kind: 'refused_remembered' }
  }
}

/** Logs the neutral outcome of a lookup and returns its cause. */
function finish(
  communicationChannelRef: string,
  cause: TeamsMemberCause,
  providerError?: string
): TeamsMemberCause {
  const outcome = neutralOutcome(cause)
  const fields: Record<string, string> = {
    communicationChannelRef,
    outcome: outcome.kind,
  }
  if (providerError) fields.providerError = providerError
  if (outcome.kind === 'email') log.info(fields, 'teams member lookup outcome')
  else log.warn(fields, 'teams member lookup outcome')
  return cause
}

/**
 * Teams member lookup. With the channel's app credentials, asks Bot
 * Connector for the conversation member named by the sender's Entra object id
 * and returns the email or the cause of its absence. No retry, no second
 * provider call and no sign-in name used as email.
 *
 * `signal` ends the token request and the member request early, as a timeout of
 * the call would; each keeps its own timeout. The channel and Secret reads do
 * not observe it.
 *
 * Only the channel ref, the neutral outcome name and a provider error code are
 * logged; the answer body, the email, the sign-in name and the object id are
 * not.
 */
export async function lookupTeamsMemberCause(
  ctx: ExternalChannelLookupContext,
  signal: AbortSignal | null
): Promise<TeamsMemberCause> {
  const ref = ctx.communicationChannelRef

  // The address is refused before any channel or Secret read and before any
  // provider call: a missing or unaccepted serviceUrl can never reach Bot
  // Connector.
  const rawServiceUrl = (ctx.serviceUrl ?? '').trim()
  const serviceBase = rawServiceUrl ? teamsServiceBase(rawServiceUrl) : null
  if (!serviceBase) {
    return finish(
      ref,
      { kind: 'address_unusable' },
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
  // a Secret read or a token request.
  const messageTenant = (ctx.providerWorkspaceId ?? '').trim()
  if (!messageTenant || messageTenant !== projection.tenantId) {
    return finish(ref, { kind: 'tenant_mismatch' }, 'tenant_mismatch')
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
      scope: TEAMS_BOT_CONNECTOR_SCOPE,
      signal: teamsBotConnectorSignal(signal),
    })
  } catch {
    // The lookup classifies a network error of the token exchange as `failed`; the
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
      signal: teamsBotConnectorSignal(signal),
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
      return finish(ref, { kind: 'member_not_found' }, providerError)
    }
    return finish(ref, { kind: 'failed' }, providerError)
  }
  if (!record) return finish(ref, { kind: 'failed' }, 'invalid_response_body')

  // The five acceptance conditions. The neutral outcome of every answer that
  // fails one is remembered as provider_only: the sign-in name is never used as
  // the email. A field the answer does not name says nothing about the member, so
  // it is told apart from a field with another value.
  const memberObjectId = nonEmptyString(record.aadObjectId)
  if (!memberObjectId) return finish(ref, { kind: 'incomplete_answer' })
  if (memberObjectId.toLowerCase() !== askedKey) return finish(ref, { kind: 'member_mismatch' })
  const memberTenantId = nonEmptyString(record.tenantId)
  if (!memberTenantId) return finish(ref, { kind: 'incomplete_answer' })
  if (memberTenantId !== projection.tenantId) return finish(ref, { kind: 'external_tenant' })
  const memberRole = nonEmptyString(record.userRole)
  if (!memberRole) return finish(ref, { kind: 'incomplete_answer' })
  if (memberRole !== 'user') return finish(ref, { kind: 'not_email_linkable' })
  if (typeof record.userPrincipalName === 'string' && record.userPrincipalName.includes('#EXT#')) {
    return finish(ref, { kind: 'not_email_linkable' })
  }
  const email = nonEmptyString(record.email)
  if (!email) return finish(ref, { kind: 'no_email' })
  return finish(ref, { kind: 'email', email })
}

/**
 * The Teams member lookup as the medium adapter sees it: `lookupTeamsMemberCause`
 * with only the timeouts of its own calls, its cause folded into the neutral
 * outcome.
 */
export async function lookupTeamsMemberEmail(
  ctx: ExternalChannelLookupContext
): Promise<ExternalChannelLookupOutcome> {
  return neutralOutcome(await lookupTeamsMemberCause(ctx, null))
}

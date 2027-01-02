import {
  normalizeTeamsDecision,
  normalizeTeamsEnrollment,
  normalizeTeamsMessage,
} from '../../../workflow-approval-request-reader/src/decisionHandler.js'
import type { CommunicationChannelResource } from '../../src/services/workflowApprovalMediumTeamsVerificationService.js'

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The Host's stored-identity copy (the same field allowlist and GUID check as
 * `mcp-host/src/workflow/channelIdentity.ts`): it keeps a GUID
 * `providerDirectoryUserId` and drops the per-delivery `serviceUrl`.
 */
function hostAllowlistCopy(identity: ReaderTeamsIdentity): ReaderTeamsIdentity {
  const directory = identity.providerDirectoryUserId
  return {
    medium: 'teams',
    providerUserId: identity.providerUserId,
    ...(directory && GUID_RE.test(directory) ? { providerDirectoryUserId: directory } : {}),
    providerWorkspaceId: identity.providerWorkspaceId,
    providerChannelId: identity.providerChannelId,
    providerChannelType: identity.providerChannelType,
    serviceUrl: null,
  }
}

// Synthetic fixtures for the Teams identity suites (F-T, F-S and the reader's
// builder output). Every value is synthetic; no real person, tenant, team or
// conversation is named.
export const TEAMS_FIXTURE = {
  namespace: 'channels',
  teamsChannelName: 'teams-fixture',
  teamsRef: 'channels/teams-fixture',
  slackChannelName: 'slack-fixture',
  slackRef: 'channels/slack-fixture',
  otherTeamsChannelName: 'teams-other-fixture',
  otherTeamsRef: 'channels/teams-other-fixture',
  hostRef: 'host-fixture',
  otherHostRef: 'host-other-fixture',
  tenantId: '11111111-1111-4111-8111-111111111111',
  otherTenantId: '33333333-3333-4333-8333-333333333333',
  appId: '22222222-2222-4222-8222-222222222222',
  appName: 'Teams fixture app',
  teamsSecretName: 'teams-credentials-fixture',
  teamsAppPassword: 'fixture-teams-app-password',
  slackWorkspaceId: 'T0FIXTURE1',
  slackSecretName: 'slack-credentials-fixture',
  slackBotToken: 'xoxb-fixture-token',
  serviceUrl: 'https://smba.trafficmanager.net/amer/',
  senderId: 'teams-sender-fixture-1',
  otherSenderId: 'teams-sender-fixture-2',
  objectUserId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  otherObjectUserId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  conversationId: '19:conversation-fixture@thread.tacv2',
  activityId: 'teams-activity-fixture-1',
  approvalRequestId: '00000000-0000-4000-8000-0000000000a1',
  workflowRunId: '00000000-0000-4000-8000-0000000000b1',
} as const

export function teamsFixtureChannel(
  options: {
    name?: string
    hostRef?: string
    tenantId?: string
    appId?: string
    appName?: string
    annotationAppName?: string
    secretName?: string
    accessUsers?: string[]
    accessTeams?: string[]
    omitAppName?: boolean
    omitAppId?: boolean
    omitTenantId?: boolean
  } = {}
): CommunicationChannelResource {
  const name = options.name ?? TEAMS_FIXTURE.teamsChannelName
  const secretName = options.secretName ?? TEAMS_FIXTURE.teamsSecretName
  const settings: Record<string, unknown> = {
    ...(options.omitAppName ? {} : { appName: options.appName ?? TEAMS_FIXTURE.appName }),
    ...(options.omitAppId ? {} : { appId: options.appId ?? TEAMS_FIXTURE.appId }),
    ...(options.omitTenantId ? {} : { tenantId: options.tenantId ?? TEAMS_FIXTURE.tenantId }),
  }
  return {
    metadata: {
      name,
      namespace: TEAMS_FIXTURE.namespace,
      ...(options.annotationAppName
        ? { annotations: { 'clerum.io/teams-app-name': options.annotationAppName } }
        : {}),
    },
    spec: {
      hostRef: options.hostRef ?? TEAMS_FIXTURE.hostRef,
      credentialsSecretRef: { name: secretName },
      teamsSettings: settings,
      access: {
        users: options.accessUsers ?? [],
        teams: options.accessTeams ?? [],
      },
    },
  } as CommunicationChannelResource
}

export function slackFixtureChannel(
  options: {
    name?: string
    hostRef?: string
    workspaceId?: string
    botHandle?: string
    secretName?: string
    accessUsers?: string[]
    accessTeams?: string[]
  } = {}
): CommunicationChannelResource {
  const name = options.name ?? TEAMS_FIXTURE.slackChannelName
  const secretName = options.secretName ?? TEAMS_FIXTURE.slackSecretName
  return {
    metadata: { name, namespace: TEAMS_FIXTURE.namespace },
    spec: {
      hostRef: options.hostRef ?? TEAMS_FIXTURE.hostRef,
      credentialsSecretRef: { name: secretName },
      slackSettings: {
        ...(options.botHandle ? { botHandle: options.botHandle } : {}),
        workspaceId: options.workspaceId ?? TEAMS_FIXTURE.slackWorkspaceId,
      },
      access: {
        users: options.accessUsers ?? [],
        teams: options.accessTeams ?? [],
      },
    },
  } as CommunicationChannelResource
}

function b64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

/** The Secret data of F-T: only `teams-app-password`. */
export function teamsFixtureSecretData(
  value = TEAMS_FIXTURE.teamsAppPassword
): Record<string, string> {
  return { 'teams-app-password': b64(value) }
}

/** The Secret data of F-S: only `slack-bot-token`. */
export function slackFixtureSecretData(
  value: string = TEAMS_FIXTURE.slackBotToken
): Record<string, string> {
  return { 'slack-bot-token': b64(value) }
}

export type TeamsSyntheticActivityOptions = {
  senderId?: string
  directoryUserId?: string | null
  tenantId?: string
  channelId?: string
  serviceUrl?: string | null
  text?: string
  activityId?: string
  approvalRequestId?: string
  action?: string
  channelAlias?: string
}

/**
 * A synthetic Teams activity shaped like the verified activities the reader
 * receives. `from.aadObjectId` is the directory id when present; the card
 * content also carries a different GUID to prove it is never read.
 */
export function teamsSyntheticActivity(
  options: TeamsSyntheticActivityOptions = {}
): Record<string, unknown> {
  const senderId = options.senderId ?? TEAMS_FIXTURE.senderId
  const directoryUserId =
    options.directoryUserId === undefined ? TEAMS_FIXTURE.objectUserId : options.directoryUserId
  const tenantId = options.tenantId ?? TEAMS_FIXTURE.tenantId
  const channelId = options.channelId ?? TEAMS_FIXTURE.conversationId
  const approvalRequestId = options.approvalRequestId ?? TEAMS_FIXTURE.approvalRequestId
  const activity: Record<string, unknown> = {
    type: 'message',
    id: options.activityId ?? TEAMS_FIXTURE.activityId,
    ...(options.serviceUrl === null
      ? {}
      : { serviceUrl: options.serviceUrl ?? TEAMS_FIXTURE.serviceUrl }),
    from: {
      id: senderId,
      ...(directoryUserId ? { aadObjectId: directoryUserId } : {}),
    },
    conversation: {
      id: `${channelId};messageid=root-fixture-1`,
      conversationType: 'channel',
      tenantId,
    },
    channelData: {
      tenant: { id: tenantId },
      channel: { id: channelId },
    },
    text: options.text ?? 'hello from the Teams fixture',
    value: {
      aadObjectId: '00000000-0000-4000-8000-0000000000c1',
      ...(options.action ? { action: options.action } : {}),
    },
  }
  return activity
}

export type ReaderTeamsIdentity = {
  medium: 'teams'
  providerUserId: string
  providerDirectoryUserId?: string
  providerWorkspaceId: string
  providerChannelId: string
  providerChannelType: string | null
  serviceUrl: string | null
}

function readerIdentity(
  command: {
    providerUserId: string
    providerDirectoryUserId?: string
    providerWorkspaceId?: string | null
    providerChannelId?: string | null
    providerChannelType?: string | null
    serviceUrl?: string | null
  } | null,
  serviceUrl: string | null
): ReaderTeamsIdentity {
  if (!command) throw new Error('the reader builder returned no Teams command')
  return {
    medium: 'teams',
    providerUserId: command.providerUserId,
    ...(command.providerDirectoryUserId
      ? { providerDirectoryUserId: command.providerDirectoryUserId }
      : {}),
    providerWorkspaceId: command.providerWorkspaceId ?? '',
    providerChannelId: command.providerChannelId ?? '',
    providerChannelType: command.providerChannelType ?? null,
    serviceUrl,
  }
}

/**
 * The Teams identity of a synthetic message, from the reader's real builder
 * (`normalizeTeamsMessage`), copied through the channel-reader handoff shape
 * and the Host's stored allowlist (`allowlistProviderIdentity`) before the
 * per-delivery address is restored for the resolve call.
 */
export function teamsReaderMessageIdentity(
  options: TeamsSyntheticActivityOptions = {}
): ReaderTeamsIdentity {
  const serviceUrl =
    options.serviceUrl === undefined ? TEAMS_FIXTURE.serviceUrl : options.serviceUrl
  // The reader's builder runs on a complete synthetic activity; a missing or
  // unsupported address is an invalid case laid over its output below.
  const activity = teamsSyntheticActivity({
    ...options,
    serviceUrl: TEAMS_FIXTURE.serviceUrl,
  })
  const command = normalizeTeamsMessage(activity)
  const normalizedServiceUrl =
    typeof serviceUrl === 'string' && serviceUrl.trim() ? serviceUrl : null
  return {
    ...hostAllowlistCopy(readerIdentity(command, normalizedServiceUrl)),
    serviceUrl: normalizedServiceUrl,
  }
}

export function teamsReaderDecisionIdentity(
  options: TeamsSyntheticActivityOptions = {}
): ReaderTeamsIdentity & {
  providerEventId: string
  approvalRequestId: string
  channelAlias?: string
} {
  const approvalRequestId = options.approvalRequestId ?? TEAMS_FIXTURE.approvalRequestId
  const action = options.channelAlias
    ? `approve:${approvalRequestId}:sandbox-recipes/teams-fixture:${options.channelAlias}`
    : `approve:${approvalRequestId}`
  const activity = teamsSyntheticActivity({
    ...options,
    text: 'Approve',
    action,
  })
  const command = normalizeTeamsDecision(activity)
  const identity = readerIdentity(command, TEAMS_FIXTURE.serviceUrl)
  return {
    ...identity,
    providerEventId: command?.providerEventId ?? '',
    approvalRequestId,
    ...(command?.channelAlias ? { channelAlias: command.channelAlias } : {}),
  }
}

export function teamsReaderEnrollmentIdentity(
  options: TeamsSyntheticActivityOptions = {}
): ReaderTeamsIdentity & { nonce: string } {
  const activity = teamsSyntheticActivity({ ...options, text: 'verify 123456', action: undefined })
  const command = normalizeTeamsEnrollment(activity)
  const identity = readerIdentity(command, TEAMS_FIXTURE.serviceUrl)
  return { ...identity, nonce: command?.nonce ?? '' }
}

export function teamsResolveBody(options: {
  identity: ReaderTeamsIdentity
  channelName?: string
  hostRef?: string
  approvalRequestId?: string
}): Record<string, unknown> {
  const channelName = options.channelName ?? TEAMS_FIXTURE.teamsChannelName
  return {
    providerIdentity: {
      medium: 'teams',
      providerUserId: options.identity.providerUserId,
      ...(options.identity.providerDirectoryUserId !== undefined
        ? { providerDirectoryUserId: options.identity.providerDirectoryUserId }
        : {}),
      providerWorkspaceId: options.identity.providerWorkspaceId,
      providerChannelId: options.identity.providerChannelId,
      ...(options.identity.providerChannelType
        ? { providerChannelType: options.identity.providerChannelType }
        : {}),
      ...(options.identity.serviceUrl !== null ? { serviceUrl: options.identity.serviceUrl } : {}),
      providerTarget: {
        hostRef: options.hostRef ?? TEAMS_FIXTURE.hostRef,
        communicationChannelNamespace: TEAMS_FIXTURE.namespace,
        communicationChannelName: channelName,
      },
    },
  }
}

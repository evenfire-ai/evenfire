import { isDeepStrictEqual } from 'node:util'
import { safeErrorLogMessage } from '../http/errorHandler.js'
import type { K8sGateway } from '../k8s.js'
import { rootLogger } from '../observability/logger.js'
import { decodeSlackTargetId, encodeSlackTargetId } from '../utils/slackTargetId.js'
import { readCommunicationChannelOrNull } from './communicationChannelReader.js'
import { getTeamAgents, getUserAgents, listTeams } from './directory/index.js'
import { extractK8sStatus } from './resourceServiceHelpers.js'
import { secretKeyNames } from './secretKeyNames.js'
import { slackAuthTest } from './slackAuthTest.js'
import type { VerifiedMediumAccount } from './workflowApprovalMediumIdentityService.js'

const log = rootLogger.child({ service: 'workflow_approval_medium_slack' })

type CommunicationChannelResource = {
  metadata?: {
    annotations?: Record<string, string>
    name?: string
    namespace?: string
  }
  spec?: {
    access?: unknown
    credentialsSecretRef?: { name?: string }
    hostRef?: unknown
    slack?: unknown
    slackSettings?: unknown
  }
}

type SlackGroup = {
  channelId?: string
  workspaceId?: string
  conversationType?: string
  title?: string
  userIds?: string[]
  userNames?: string[]
  replyOnlyWhenMentioned?: boolean
  confirmedByUserId?: string
  confirmedAt?: string
}

type CommunicationChannelAccess = {
  users: string[]
  teams: string[]
}

export type SlackApprovalTarget = {
  id: string
  medium: 'slack'
  agentName: string
  channelName: string
  channelNamespace: string
  botLabel: string
  botUsername: string | null
  botDeepLink: string | null
  providerWorkspaceId: string | null
  replyOnlyWhenMentioned: boolean
  status: 'ready'
}

type UserSlackTargetAccess = {
  agentNames: Set<string>
  teamIds: Set<string>
}

export type SlackIdentity = {
  providerUserId: string
  providerWorkspaceId: string
  providerChannelId: string
  providerChannelType?: string | null
  providerChannelTitle?: string | null
}

const SLACK_WORKSPACE_ID_RE = /^T[A-Z0-9]+$/

/**
 * Keys a channel's credentials Secret must hold before it can serve Slack.
 * Kept identical to `PROVIDER_REQUIRED_KEYS.slack` in
 * `routes/admin/resources.ts`, which is the write-side gate: the picker must not
 * offer a target the write path would have refused to create. Not imported from
 * there — a service importing an admin route would invert the layering and
 * close an import cycle.
 */
const SLACK_REQUIRED_SECRET_KEYS = ['slack-signing-secret', 'slack-bot-token']

function optionalString(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const normalized = String(value).trim()
  return normalized ? normalized : null
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const items: string[] = []
  for (const raw of value) {
    const normalized = String(raw ?? '').trim()
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    items.push(normalized)
  }
  return items
}

function normalizeSlackGroups(value: unknown): SlackGroup[] {
  if (!Array.isArray(value)) return []
  return value
    .map(group => (group && typeof group === 'object' ? (group as SlackGroup) : null))
    .filter((group): group is SlackGroup => !!group)
}

function normalizeChannelAccess(value: unknown): CommunicationChannelAccess {
  const access = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    users: normalizeStringArray(access.users),
    teams: normalizeStringArray(access.teams),
  }
}

function slackSettings(channel: CommunicationChannelResource): Record<string, unknown> {
  return channel.spec?.slackSettings &&
    typeof channel.spec.slackSettings === 'object' &&
    !Array.isArray(channel.spec.slackSettings)
    ? (channel.spec.slackSettings as Record<string, unknown>)
    : {}
}

function workspaceIdForChannel(channel: CommunicationChannelResource): string | null {
  const settingsWorkspaceId = optionalString(slackSettings(channel).workspaceId)
  if (settingsWorkspaceId) return settingsWorkspaceId
  for (const group of normalizeSlackGroups(channel.spec?.slack)) {
    const workspaceId = optionalString(group.workspaceId)
    if (workspaceId) return workspaceId
  }
  return null
}

/**
 * Whether a channel serves Slack: a non-empty `spec.slack`, or any Slack
 * setting present. Wider than the admin route's provider test, which ignores a
 * channel holding only Slack settings, the deprecated `replyOnlyWhenMentioned`
 * included. The one-app-per-channel startup report
 * (`runSlackSharedWorkspaceStartupCheck`) uses this test, so a channel that
 * verification accepts is always counted.
 */
export function hasSlackProviderEnabled(channel: CommunicationChannelResource): boolean {
  if (normalizeSlackGroups(channel.spec?.slack).length > 0) return true
  const settings = slackSettings(channel)
  return ['workspaceId', 'botHandle', 'replyOnlyWhenMentioned', 'replyInThreads'].some(
    key => settings[key] !== undefined
  )
}

async function loadSlackTargetAccess(userId: string): Promise<UserSlackTargetAccess> {
  const [directAgents, teams] = await Promise.all([getUserAgents(userId), listTeams(userId, '')])
  const teamItems = Array.isArray(teams.items) ? teams.items : []
  const teamIds = new Set(teamItems.map(team => String(team.id)).filter(Boolean))
  const agentNames = new Set(directAgents.agentNames)
  await Promise.all(
    [...teamIds].map(async teamId => {
      const teamAgents = await getTeamAgents(teamId)
      for (const agentName of teamAgents.agentNames) {
        agentNames.add(agentName)
      }
    })
  )
  return { agentNames, teamIds }
}

function userCanAccessChannel(
  channel: CommunicationChannelResource,
  userId: string,
  access: UserSlackTargetAccess
): boolean {
  const hostRef = optionalString(channel.spec?.hostRef)
  if (!hostRef || !access.agentNames.has(hostRef)) return false
  const channelAccess = normalizeChannelAccess(channel.spec?.access)
  if (channelAccess.users.includes(userId)) return true
  return channelAccess.teams.some(teamId => access.teamIds.has(teamId))
}

function botHandleForChannel(channel: CommunicationChannelResource): string | null {
  const raw = optionalString(
    slackSettings(channel).botHandle ?? channel.metadata?.annotations?.['clerum.io/slack-bot-label']
  )
  if (!raw) return null
  const withoutAt = raw.replace(/^@/, '').trim()
  return withoutAt || null
}

function projectTarget(channel: CommunicationChannelResource): SlackApprovalTarget | null {
  const name = optionalString(channel.metadata?.name)
  const namespace = optionalString(channel.metadata?.namespace)
  const hostRef = optionalString(channel.spec?.hostRef)
  const credentialName = optionalString(channel.spec?.credentialsSecretRef?.name)
  const workspaceId = workspaceIdForChannel(channel)
  if (!name || !namespace || !hostRef || !credentialName || !hasSlackProviderEnabled(channel)) {
    return null
  }
  if (workspaceId && !SLACK_WORKSPACE_ID_RE.test(workspaceId)) return null
  const botHandle = botHandleForChannel(channel)
  const botLabel =
    optionalString(channel.metadata?.annotations?.['clerum.io/slack-bot-label']) ??
    (botHandle ? botHandle : `${name} Slack app`)
  return {
    id: encodeSlackTargetId(namespace, name),
    medium: 'slack',
    agentName: hostRef,
    channelName: name,
    channelNamespace: namespace,
    botLabel,
    botUsername: botHandle,
    botDeepLink: null,
    providerWorkspaceId: workspaceId,
    replyOnlyWhenMentioned: slackSettings(channel).replyOnlyWhenMentioned === true,
    status: 'ready',
  }
}

export async function listSlackApprovalTargets(params: {
  gateway: K8sGateway
  userId: string
}): Promise<{ items: SlackApprovalTarget[] }> {
  const access = await loadSlackTargetAccess(params.userId)
  if (access.agentNames.size === 0) return { items: [] }
  const channels = (await params.gateway.listResource(
    'communicationchannels',
    '*'
  )) as CommunicationChannelResource[]
  // Two phases, and the order is a security property rather than a style
  // choice. This lists communicationchannels across ALL namespaces and the
  // route is gated only by a valid external session, so reading Secrets before
  // the access check would let any authenticated profile user drive one request
  // into reading the credentials Secret of every channel in the cluster. Project
  // and access-check first; read keys only for what survived, which bounds the
  // reads to the caller's own channels.
  const candidates = channels.flatMap(channel => {
    const target = projectTarget(channel)
    if (!target || !userCanAccessChannel(channel, params.userId, access)) return []
    return [{ channel, target }]
  })

  const keysBySecret = new Map<string, Promise<string[]>>()
  const readable = await Promise.all(
    candidates.map(async ({ channel, target }) => {
      const secretName = optionalString(channel.spec?.credentialsSecretRef?.name)
      if (!secretName) return null
      const cacheKey = `${target.channelNamespace}/${secretName}`
      if (!keysBySecret.has(cacheKey)) {
        // Fails OPEN, unlike the write-path validator, and deliberately so: this
        // is a read-only listing, and one channel with a broken or unreadable
        // Secret must not blank the user's entire verification picker. Log the
        // cause anyway: RBAC drift is a real condition on these clusters, and a
        // target that silently vanishes from the picker is unreportable.
        keysBySecret.set(
          cacheKey,
          secretKeyNames(params.gateway, secretName, target.channelNamespace).catch(error => {
            log.warn(
              {
                event: 'slack_target_secret_unreadable',
                secret: cacheKey,
                // A K8s ApiException's raw message carries the response headers.
                err: safeErrorLogMessage(error),
              },
              'Slack target hidden: cannot read its Secret'
            )
            return []
          })
        )
      }
      const keys = await keysBySecret.get(cacheKey)!
      // A channel can carry a Slack App Name while its Secret only ever held
      // another provider's credentials. It projects as ready and then 409s on
      // use, so it must not be offered as a target at all.
      //
      // Both keys, matching PROVIDER_REQUIRED_KEYS.slack on the write path
      // (routes/admin/resources.ts). Signing-secret-only would list a target
      // that accepts events and then fails when the approval message is posted.
      return SLACK_REQUIRED_SECRET_KEYS.every(key => keys.includes(key)) ? target : null
    })
  )

  const items = readable
    .filter((target): target is SlackApprovalTarget => target !== null)
    .sort(
      (a, b) =>
        a.agentName.localeCompare(b.agentName) ||
        a.channelNamespace.localeCompare(b.channelNamespace) ||
        a.channelName.localeCompare(b.channelName)
    )
  return { items }
}

/**
 * The workspace of a channel that has none configured: the team Slack's
 * `auth.test` reports for the channel's bot token. Throws
 * `slack_workspace_unavailable` when the Secret or its token is missing or
 * Slack does not answer with a workspace id; any other Secret read error is
 * thrown as is.
 */
async function readSlackChannelWorkspace(
  gateway: K8sGateway,
  channel: CommunicationChannelResource,
  target: SlackApprovalTarget
): Promise<string> {
  const ref = `${target.channelNamespace}/${target.channelName}`
  const unavailable = (reason: string, err?: unknown): Error => {
    log.warn(
      {
        event: 'slack_link_session_workspace_unavailable',
        communicationChannelRef: ref,
        reason,
        ...(err === undefined ? {} : { err: safeErrorLogMessage(err) }),
      },
      'Slack link session not created: the channel workspace could not be read'
    )
    return new Error('slack_workspace_unavailable')
  }
  const secretName = optionalString(channel.spec?.credentialsSecretRef?.name)
  if (!secretName) throw unavailable('bot_token_missing')
  let secret: { data?: Record<string, string> }
  try {
    secret = (await gateway.getSecret(secretName, target.channelNamespace)) as typeof secret
  } catch (err) {
    if (extractK8sStatus(err) === 404) throw unavailable('bot_token_missing')
    throw err
  }
  const encoded = secret.data?.['slack-bot-token']
  const botToken = encoded ? Buffer.from(encoded, 'base64').toString('utf8').trim() : ''
  if (!botToken) throw unavailable('bot_token_missing')
  let auth: Awaited<ReturnType<typeof slackAuthTest>>
  try {
    auth = await slackAuthTest(botToken)
  } catch (err) {
    throw unavailable('auth_test_network_error', err)
  }
  if (!auth.ok) throw unavailable(auth.providerError)
  if (!auth.teamId || !SLACK_WORKSPACE_ID_RE.test(auth.teamId)) {
    throw unavailable('invalid_team_id')
  }
  return auth.teamId
}

/**
 * The Slack target a link session is issued for. A channel without a
 * configured workspace gets the workspace of its bot token, read with
 * `auth.test`; when it cannot be read, no session is issued
 * (`slack_workspace_unavailable`).
 */
export async function resolveSlackProviderEventTarget(params: {
  gateway: K8sGateway
  userId: string
  targetId: string
}): Promise<SlackApprovalTarget & { providerWorkspaceId: string }> {
  const decoded = decodeSlackTargetId(params.targetId)
  const channel = (await params.gateway.getResource(
    'communicationchannels',
    decoded.name,
    decoded.namespace
  )) as CommunicationChannelResource
  const target = projectTarget(channel)
  if (!target) throw new Error('slack_target_not_ready')
  const access = await loadSlackTargetAccess(params.userId)
  if (!userCanAccessChannel(channel, params.userId, access)) {
    throw new Error('slack_target_not_found')
  }
  if (target.id !== params.targetId) throw new Error('slack_target_not_found')
  if (target.providerWorkspaceId) {
    return { ...target, providerWorkspaceId: target.providerWorkspaceId }
  }
  const providerWorkspaceId = await readSlackChannelWorkspace(params.gateway, channel, target)
  return { ...target, providerWorkspaceId }
}

export async function userCanAccessSlackCommunicationChannel(params: {
  gateway: K8sGateway
  userId: string
  hostRef: string
  channelName: string
  channelNamespace: string
}): Promise<boolean> {
  const channel = await readCommunicationChannelOrNull<CommunicationChannelResource>({
    gateway: params.gateway,
    channelName: params.channelName,
    channelNamespace: params.channelNamespace,
  })
  if (!channel) return false
  const target = projectTarget(channel)
  if (!target || target.agentName !== params.hostRef) return false
  const access = await loadSlackTargetAccess(params.userId)
  return userCanAccessChannel(channel, params.userId, access)
}

export async function resolveSlackCommunicationChannelTarget(params: {
  gateway: K8sGateway
  userId: string
  channelName: string
  channelNamespace: string
}): Promise<SlackApprovalTarget> {
  const channel = (await params.gateway.getResource(
    'communicationchannels',
    params.channelName,
    params.channelNamespace
  )) as CommunicationChannelResource
  const target = projectTarget(channel)
  if (!target) throw new Error('slack_target_not_ready')
  const access = await loadSlackTargetAccess(params.userId)
  if (!userCanAccessChannel(channel, params.userId, access)) {
    throw new Error('slack_target_not_found')
  }
  return target
}

/**
 * Stores the confirmed conversation on the channel. The item built here keeps the
 * `confirmedAt` of the stored item when it has one. The function returns no
 * mutation when the built item equals the stored one apart from `confirmedAt` and
 * the settings are equal. That skip never applies to an item read from a cluster:
 * the `spec.slack[]` item schema (charts/clerum-crds/crds/communicationchannel.yaml)
 * does not declare `confirmedByUserId` or `confirmedAt`, so the API server prunes
 * both. The stored item never carries `confirmedByUserId`, never equals the item
 * built here, and a replace is sent on every confirmation. When those two fields
 * are the only difference from the stored spec, that replace leaves the stored
 * spec unchanged once pruned.
 */
export async function addSlackTargetAssociation(
  gateway: K8sGateway,
  target: SlackApprovalTarget,
  identity: SlackIdentity & { userId: string }
): Promise<void> {
  if (target.providerWorkspaceId && identity.providerWorkspaceId !== target.providerWorkspaceId) {
    throw new Error('slack_workspace_mismatch')
  }
  const confirmedAt = new Date().toISOString()
  await gateway.mutateResource(
    'communicationchannels',
    target.channelName,
    current => {
      const spec = {
        ...(current.spec ?? {}),
      } as Record<string, unknown>
      const settings =
        spec.slackSettings &&
        typeof spec.slackSettings === 'object' &&
        !Array.isArray(spec.slackSettings)
          ? (spec.slackSettings as Record<string, unknown>)
          : {}
      const groups = normalizeSlackGroups(spec.slack)
      const nextGroups = [...groups]
      const existingIndex = nextGroups.findIndex(
        group =>
          group.channelId === identity.providerChannelId &&
          group.workspaceId === identity.providerWorkspaceId
      )
      const existing = existingIndex >= 0 ? nextGroups[existingIndex]! : null
      const userIds = new Set(normalizeStringArray(existing?.userIds))
      userIds.add(identity.providerUserId)
      const nextGroup: SlackGroup = {
        ...(existing ?? {}),
        channelId: identity.providerChannelId,
        workspaceId: identity.providerWorkspaceId,
        ...(identity.providerChannelType ? { conversationType: identity.providerChannelType } : {}),
        ...(identity.providerChannelTitle ? { title: identity.providerChannelTitle } : {}),
        userIds: [...userIds],
        confirmedByUserId: identity.userId,
        confirmedAt: existing?.confirmedAt ?? confirmedAt,
      }
      const nextSettings = {
        ...settings,
        workspaceId: optionalString(settings.workspaceId) ?? identity.providerWorkspaceId,
      }
      if (
        existing &&
        isDeepStrictEqual(
          { ...nextGroup, confirmedAt: undefined },
          { ...existing, confirmedAt: undefined }
        ) &&
        isDeepStrictEqual(nextSettings, settings)
      ) {
        return null
      }
      if (existingIndex >= 0) {
        nextGroups[existingIndex] = nextGroup
      } else {
        nextGroups.push(nextGroup)
      }
      return {
        spec: {
          ...spec,
          slackSettings: nextSettings,
          slack: nextGroups,
        },
      }
    },
    target.channelNamespace
  )
}

export async function removeSlackAssociations(params: {
  gateway: K8sGateway
  userId: string
  providerUserId: string
  providerWorkspaceId: string | null
  providerChannelId: string
}): Promise<void> {
  const allowed = new Set((await getUserAgents(params.userId)).agentNames)
  const channels = (await params.gateway.listResource(
    'communicationchannels',
    '*'
  )) as CommunicationChannelResource[]
  for (const channel of channels) {
    const name = optionalString(channel.metadata?.name)
    const namespace = optionalString(channel.metadata?.namespace)
    const hostRef = optionalString(channel.spec?.hostRef)
    if (!name || !namespace || !hostRef || !allowed.has(hostRef)) continue
    await params.gateway.mutateResource(
      'communicationchannels',
      name,
      current => {
        const spec = current.spec ?? {}
        const currentHostRef = optionalString(spec.hostRef)
        if (!currentHostRef || !allowed.has(currentHostRef)) return null
        const groups = normalizeSlackGroups(spec.slack)
        let changed = false
        const next = groups
          .map(group => {
            if (optionalString(group.channelId) !== params.providerChannelId) return group
            if (
              params.providerWorkspaceId &&
              optionalString(group.workspaceId) !== params.providerWorkspaceId
            ) {
              return group
            }
            const userIds = (group.userIds ?? []).filter(id => id !== params.providerUserId)
            if (userIds.length !== (group.userIds ?? []).length) changed = true
            if (userIds.length > 0) return { ...group, userIds }
            if ((group.userNames ?? []).length > 0) return { ...group, userIds: undefined }
            return null
          })
          .filter((group): group is SlackGroup => !!group)
        return changed ? { spec: { ...spec, slack: next } } : null
      },
      namespace
    )
  }
}

/**
 * The Profile targets of each Slack account: the target of the account's
 * External channel (`communication_channel_ref`), when the user can still see
 * it. A row the email link projected carries no provider user in the
 * channel's `spec.slack[].userIds`, so the ref, not that list, decides; a
 * deleted channel leaves no target.
 */
export async function attachSlackTargetsToAccounts(
  gateway: K8sGateway,
  userId: string,
  accounts: VerifiedMediumAccount[]
): Promise<Array<VerifiedMediumAccount & { targets?: SlackApprovalTarget[] }>> {
  const targets = await listSlackApprovalTargets({ gateway, userId })
  const targetByName = new Map(
    targets.items.map(target => [`${target.channelNamespace}/${target.channelName}`, target])
  )
  return accounts.map(account => {
    if (
      account.medium !== 'slack' ||
      !account.providerChannelId ||
      !account.providerWorkspaceId ||
      account.disabledAt
    ) {
      return account.medium === 'slack' ? { ...account, targets: [] } : account
    }
    const target = account.communicationChannelRef
      ? targetByName.get(account.communicationChannelRef)
      : undefined
    return {
      ...account,
      targets: target ? [target] : [],
    }
  })
}

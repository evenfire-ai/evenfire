import { createHash, randomInt } from 'node:crypto'
import { config } from '../config.js'
import { pool } from '../db.js'
import type { K8sGateway } from '../k8s.js'
import { readCommunicationChannelOrNull } from './communicationChannelReader.js'
import { getTeamAgents, getUserAgents, listTeams } from './directory/index.js'
import { type VerifiedMediumAccount } from './workflowApprovalMediumIdentityService.js'

export { upsertVerifiedTelegramAccount } from './workflowApprovalMediumTelegramAccountService.js'

export const TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID = '__telegram_provider_event_pending__'
export const CHALLENGE_CODE_UNAVAILABLE = 'challenge_code_unavailable'
const TELEGRAM_PROVIDER_EVENT_CODE_ATTEMPTS = 5

export type CommunicationChannelResource = {
  metadata?: {
    annotations?: Record<string, string>
    name?: string
    namespace?: string
  }
  spec?: {
    access?: unknown
    credentialsSecretRef?: { name?: string }
    hostRef?: unknown
    telegram?: unknown
    telegramSettings?: unknown
  }
}

type TelegramGroup = {
  channelId?: string
  userIds?: string[]
  replyOnlyWhenMentioned?: boolean
}

type CommunicationChannelAccess = {
  users: string[]
  teams: string[]
}

export type TelegramApprovalTarget = {
  id: string
  medium: 'telegram'
  agentName: string
  channelName: string
  channelNamespace: string
  botLabel: string
  botUsername: string | null
  botDeepLink: string | null
  replyOnlyWhenMentioned: boolean
  status: 'ready'
}

type UserTelegramTargetAccess = {
  agentNames: Set<string>
  teamIds: Set<string>
}

export type TelegramProviderEventChallengeRow = {
  id: string
  userId: string
  userEmail: string
  targetId: string | null
  isExpired: boolean
  consumedAt: string | null
}

const TARGET_PREFIX = 'telegram:'
const K8S_NAME_RE = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/
const K8S_NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/

function generateSixDigitCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

export function telegramProviderEventCodeHash(code: string): string {
  return `provider-event-sha256:${createHash('sha256').update(code).digest('hex')}`
}

function optionalString(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const normalized = String(value).trim()
  return normalized ? normalized : null
}

function normalizeTelegramGroups(value: unknown): TelegramGroup[] {
  if (!Array.isArray(value)) return []
  return value
    .map(group => (group && typeof group === 'object' ? (group as TelegramGroup) : null))
    .filter((group): group is TelegramGroup => !!group)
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

function normalizeChannelAccess(value: unknown): CommunicationChannelAccess {
  const access = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    users: normalizeStringArray(access.users),
    teams: normalizeStringArray(access.teams),
  }
}

function hasTelegramProviderEnabled(channel: CommunicationChannelResource): boolean {
  const telegram = normalizeTelegramGroups(channel.spec?.telegram)
  if (telegram.length > 0) return true
  const settings =
    channel.spec?.telegramSettings &&
    typeof channel.spec.telegramSettings === 'object' &&
    !Array.isArray(channel.spec.telegramSettings)
      ? (channel.spec.telegramSettings as Record<string, unknown>)
      : null
  if (!settings) return false
  return ['botHandle', 'replyOnlyWhenMentioned'].some(key => settings[key] !== undefined)
}

function telegramSettings(channel: CommunicationChannelResource): Record<string, unknown> {
  return channel.spec?.telegramSettings &&
    typeof channel.spec.telegramSettings === 'object' &&
    !Array.isArray(channel.spec.telegramSettings)
    ? (channel.spec.telegramSettings as Record<string, unknown>)
    : {}
}

async function loadTelegramTargetAccess(userId: string): Promise<UserTelegramTargetAccess> {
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
  access: UserTelegramTargetAccess
): boolean {
  const hostRef = optionalString(channel.spec?.hostRef)
  if (!hostRef || !access.agentNames.has(hostRef)) return false
  const channelAccess = normalizeChannelAccess(channel.spec?.access)
  if (channelAccess.users.includes(userId)) return true
  return channelAccess.teams.some(teamId => access.teamIds.has(teamId))
}

function targetId(namespace: string, name: string): string {
  return `${TARGET_PREFIX}${Buffer.from(JSON.stringify({ namespace, name })).toString('base64url')}`
}

/** The target id of the CommunicationChannel `namespace/name`, or null when either is not a Kubernetes name. */
export function telegramApprovalTargetIdOrNull(namespace: string, name: string): string | null {
  if (!K8S_NAMESPACE_RE.test(namespace) || !K8S_NAME_RE.test(name)) return null
  return targetId(namespace, name)
}

function decodeTargetId(id: string): { namespace: string; name: string } {
  if (!id.startsWith(TARGET_PREFIX)) throw new Error('invalid_target_id')
  try {
    const raw = Buffer.from(id.slice(TARGET_PREFIX.length), 'base64url').toString('utf8')
    const parsed = JSON.parse(raw) as { namespace?: unknown; name?: unknown }
    const namespace = String(parsed.namespace || '').trim()
    const name = String(parsed.name || '').trim()
    if (!K8S_NAMESPACE_RE.test(namespace) || !K8S_NAME_RE.test(name)) {
      throw new Error('invalid_target_id')
    }
    return { namespace, name }
  } catch {
    throw new Error('invalid_target_id')
  }
}

function botUsernameForChannel(channel: CommunicationChannelResource): string | null {
  const settings = telegramSettings(channel)
  const raw = optionalString(
    settings.botHandle ??
      channel.metadata?.annotations?.['clerum.io/telegram-bot-username'] ??
      channel.metadata?.annotations?.['clerum.io/bot-username']
  )
  if (!raw) return null
  const withoutAt = raw.replace(/^@/, '').trim()
  return /^[A-Za-z0-9_]{5,32}$/.test(withoutAt) ? withoutAt : null
}

function projectTarget(channel: CommunicationChannelResource): TelegramApprovalTarget | null {
  const name = optionalString(channel.metadata?.name)
  const namespace = optionalString(channel.metadata?.namespace)
  const hostRef = optionalString(channel.spec?.hostRef)
  const credentialName = optionalString(channel.spec?.credentialsSecretRef?.name)
  if (!name || !namespace || !hostRef || !credentialName || !hasTelegramProviderEnabled(channel)) {
    return null
  }
  const botUsername = botUsernameForChannel(channel)
  const botLabel =
    optionalString(channel.metadata?.annotations?.['clerum.io/telegram-bot-label']) ??
    (botUsername ? `@${botUsername}` : `${name} Telegram bot`)
  return {
    id: targetId(namespace, name),
    medium: 'telegram',
    agentName: hostRef,
    channelName: name,
    channelNamespace: namespace,
    botLabel,
    botUsername,
    botDeepLink: botUsername ? `https://t.me/${botUsername}` : null,
    replyOnlyWhenMentioned: telegramSettings(channel).replyOnlyWhenMentioned === true,
    status: 'ready',
  }
}

export async function listTelegramApprovalTargets(params: {
  gateway: K8sGateway
  userId: string
}): Promise<{ items: TelegramApprovalTarget[] }> {
  const access = await loadTelegramTargetAccess(params.userId)
  if (access.agentNames.size === 0) return { items: [] }
  const channels = (await params.gateway.listResource(
    'communicationchannels',
    '*'
  )) as CommunicationChannelResource[]
  const items = channels
    .flatMap(channel => {
      const target = projectTarget(channel)
      if (!target || !userCanAccessChannel(channel, params.userId, access)) return []
      return [target]
    })
    .sort(
      (a, b) =>
        a.agentName.localeCompare(b.agentName) ||
        a.channelNamespace.localeCompare(b.channelNamespace) ||
        a.channelName.localeCompare(b.channelName)
    )
  return { items }
}

export async function telegramProviderEventTargetFromChannel(params: {
  channel: CommunicationChannelResource
  userId: string
  targetId: string
}): Promise<TelegramApprovalTarget> {
  const target = projectTarget(params.channel)
  if (!target) throw new Error('telegram_target_not_ready')
  const access = await loadTelegramTargetAccess(params.userId)
  if (!userCanAccessChannel(params.channel, params.userId, access)) {
    throw new Error('telegram_target_not_found')
  }
  if (target.id !== params.targetId) throw new Error('telegram_target_not_found')
  return target
}

export async function resolveTelegramProviderEventTarget(params: {
  gateway: K8sGateway
  userId: string
  targetId: string
}): Promise<TelegramApprovalTarget> {
  const decoded = decodeTargetId(params.targetId)
  const channel = (await params.gateway.getResource(
    'communicationchannels',
    decoded.name,
    decoded.namespace
  )) as CommunicationChannelResource
  return telegramProviderEventTargetFromChannel({
    channel,
    userId: params.userId,
    targetId: params.targetId,
  })
}

export async function userCanAccessTelegramCommunicationChannel(params: {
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
  const access = await loadTelegramTargetAccess(params.userId)
  return userCanAccessChannel(channel, params.userId, access)
}

export async function createTelegramProviderEventChallenge(params: {
  gateway: K8sGateway
  userId: string
  targetId: string
}): Promise<{
  challengeId: string
  expiresAt: string
  code: string
  target: TelegramApprovalTarget
}> {
  const target = await resolveTelegramProviderEventTarget(params)
  for (let attempt = 0; attempt < TELEGRAM_PROVIDER_EVENT_CODE_ATTEMPTS; attempt += 1) {
    const code = generateSixDigitCode()
    const codeHash = telegramProviderEventCodeHash(code)
    // An expired verification that was never confirmed holds its code until it is retired here.
    await pool.query(
      `UPDATE workflow_approval_medium_challenges
          SET consumed_at = NOW()
        WHERE medium = 'telegram'
          AND provider_user_id = '__telegram_provider_event_pending__'
          AND code_hash = $1
          AND consumed_at IS NULL
          AND expires_at <= NOW()`,
      [codeHash]
    )
    const result = await pool.query(
      `INSERT INTO workflow_approval_medium_challenges
         (user_id, medium, provider_user_id, provider_workspace_id, provider_channel_id, code_hash, issuing_host_ref, expires_at)
       VALUES ($1, 'telegram', $2, NULL, $3, $4, $6, NOW() + interval '1 second' * $5)
       ON CONFLICT (medium, code_hash)
         WHERE provider_user_id = '__telegram_provider_event_pending__' AND consumed_at IS NULL
       DO NOTHING
       RETURNING id, expires_at AS "expiresAt"`,
      [
        params.userId,
        TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
        params.targetId,
        codeHash,
        config.telegramProviderEventChallengeTtlSec,
        target.agentName,
      ]
    )
    const row = result.rows[0] as { id: string; expiresAt: string } | undefined
    if (row) return { challengeId: row.id, expiresAt: row.expiresAt, code, target }
  }
  throw new Error(CHALLENGE_CODE_UNAVAILABLE)
}

export async function findMatchingTelegramProviderEventChallenge(
  code: string,
  targetIds: readonly string[],
  callerHostRefs: readonly string[]
): Promise<TelegramProviderEventChallengeRow | { error: string }> {
  const result = await pool.query(
    `SELECT c.id, c.user_id AS "userId", u.email AS "userEmail",
            c.provider_channel_id AS "targetId",
            c.expires_at <= NOW() AS "isExpired", c.consumed_at AS "consumedAt"
       FROM workflow_approval_medium_challenges c
       JOIN users u ON u.id = c.user_id
      WHERE c.medium = 'telegram'
        AND c.provider_user_id = $1
        AND c.code_hash = $2
        AND c.provider_channel_id = ANY($3::text[])
        AND c.issuing_host_ref = ANY($4::text[])
        AND c.created_at > NOW() - interval '1 day'
      ORDER BY (c.consumed_at IS NULL) DESC, c.created_at DESC, c.id DESC
      LIMIT 1`,
    [
      TELEGRAM_PROVIDER_EVENT_PENDING_USER_ID,
      telegramProviderEventCodeHash(code),
      [...targetIds],
      [...callerHostRefs],
    ]
  )
  const row = result.rows[0] as TelegramProviderEventChallengeRow | undefined
  if (!row) return { error: 'challenge_not_found' }
  return row
}

import { ProfileApiError } from '@lib/api'
import type { NotificationPreferenceMedium, NotificationPreferences } from '@/app/types/profile'

/*
 * Fake of control-api's notification preferences for Profile UI tests.
 *
 * It follows the server's rules, not the page's: the PUT of
 * `upsertUserNotificationPreferences`, where `preferredMedium`,
 * `preferredAccountId` and `channelFallbackEnabled` are each optional and an
 * absent field keeps the stored value, and the GET of
 * `getUserNotificationPreferences`, which reports the stored medium and account
 * as they are. A disconnect clears the stored account only when it is the
 * disconnected one and never touches the medium.
 *
 * It takes no case table and does no file I/O. The contract test
 * `notificationPreferencesFakeServer.contract.test.ts` compares its answers with
 * `tests/contracts/notification-preferences-put-cases.json`.
 */

/**
 * The shape control-api requires of a preferredAccountId (UUID_RE in
 * control-api/src/services/userNotificationPreferencesService.ts). The fake does not test it: membership
 * in the active accounts gives the server's answer for a malformed id. Fixtures that feed this fake use
 * ids of this shape, and the tests that build them assert it.
 */
export const SERVER_ACCOUNT_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface FakeAccount {
  id: string
  medium: NotificationPreferenceMedium
  disabled: boolean
}

export interface FakeRow {
  medium: NotificationPreferenceMedium | null
  accountId: string | null
  fallback: boolean
}

export interface FakeServer {
  /** null: the user has no preferences row. */
  row: FakeRow | null
  accounts: FakeAccount[]
}

function normalizeMedium(value: unknown): NotificationPreferenceMedium | null {
  const medium = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (medium === 'telegram' || medium === 'slack' || medium === 'teams') return medium
  return null
}

function apiError(status: number, statusText: string, code: string) {
  return new ProfileApiError(status, code, `${status} ${statusText} - ${code}`)
}

export function activeAccounts(server: FakeServer): FakeAccount[] {
  return server.accounts.filter(account => !account.disabled)
}

/** The GET answer: the stored row as it is; no row reports the fallback off. */
export function serverView(server: FakeServer): NotificationPreferences {
  const verifiedMedia = [...new Set(activeAccounts(server).map(account => account.medium))].sort()
  return {
    preferredMedium: server.row?.medium ?? null,
    preferredAccountId: server.row?.accountId ?? null,
    channelFallbackEnabled: server.row?.fallback ?? false,
    verifiedMedia,
  }
}

/**
 * The PUT, in the server's order. A 400 or a 409 throws a ProfileApiError and
 * leaves the row (or its absence) unchanged; otherwise the row is written and
 * the GET answer returned.
 */
export function applyPut(
  server: FakeServer,
  body: Record<string, unknown>
): NotificationPreferences {
  const mediumNamed = body.preferredMedium !== undefined
  const accountNamed = body.preferredAccountId !== undefined
  const fallbackNamed = body.channelFallbackEnabled !== undefined
  if (!mediumNamed && !accountNamed && !fallbackNamed) {
    throw apiError(400, 'Bad Request', 'invalid_preferred_medium')
  }
  const medium = body.preferredMedium === null ? null : normalizeMedium(body.preferredMedium)
  if (mediumNamed && body.preferredMedium !== null && !medium) {
    throw apiError(400, 'Bad Request', 'invalid_preferred_medium')
  }
  if (fallbackNamed && typeof body.channelFallbackEnabled !== 'boolean') {
    throw apiError(400, 'Bad Request', 'invalid_channel_fallback_enabled')
  }
  if (body.channelFallbackOptIn !== undefined && typeof body.channelFallbackOptIn !== 'boolean') {
    throw apiError(400, 'Bad Request', 'invalid_channel_fallback_opt_in')
  }
  const active = activeAccounts(server)
  // The server also refuses a malformed id with this error; membership in the
  // user's active accounts gives the same answer for it.
  const accountId = body.preferredAccountId
  if (accountNamed && accountId !== null) {
    if (typeof accountId !== 'string' || !active.some(account => account.id === accountId)) {
      throw apiError(400, 'Bad Request', 'preferred_account_not_found')
    }
  }
  if (medium && !active.some(account => account.medium === medium)) {
    throw apiError(400, 'Bad Request', 'preferred_medium_not_verified')
  }
  // Opt-in rule: `true` needs the marker unless the stored value is already
  // `true`; a missing row counts as `false`.
  if (
    body.channelFallbackEnabled === true &&
    body.channelFallbackOptIn !== true &&
    server.row?.fallback !== true
  ) {
    throw apiError(409, 'Conflict', 'channel_fallback_opt_in_required')
  }
  const current: FakeRow = server.row ?? { medium: null, accountId: null, fallback: false }
  server.row = {
    medium: mediumNamed ? medium : current.medium,
    accountId: accountNamed ? (accountId as string | null) : current.accountId,
    fallback: fallbackNamed ? (body.channelFallbackEnabled as boolean) : current.fallback,
  }
  return serverView(server)
}

/** Disconnect of an account by another surface, as dev's writers do it. */
export function disconnectAccount(server: FakeServer, accountId: string): void {
  const account = server.accounts.find(candidate => candidate.id === accountId)
  if (!account) throw new Error(`unknown account ${accountId}`)
  account.disabled = true
  if (server.row?.accountId === accountId) {
    server.row = { ...server.row, accountId: null }
  }
}

export function reconnectAccount(server: FakeServer, accountId: string): void {
  const account = server.accounts.find(candidate => candidate.id === accountId)
  if (!account) throw new Error(`unknown account ${accountId}`)
  account.disabled = false
}

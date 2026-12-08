/**
 * In-memory stand-in for `PUT` and `GET /external/me/notification-preferences`
 * for one user, used by the Desktop channel preference model test.
 *
 * It follows control-api's rules for an optional-field PUT: a preference field
 * that the body does not name keeps its stored value; a body that names no
 * preference field is refused; turning the fallback on over a stored `false`
 * (or no row) needs the opt-in marker; the GET reports the stored medium and
 * account as they are. It takes no case table: the contract test
 * (`notificationPreferencesFakeServer.contract.test.ts`) compares its answers
 * with `tests/contracts/notification-preferences-put-cases.json`.
 */
import { ApiError } from '../../../../../src/httpClient'
import { wrapLikeElectronIpc } from '../../../hooks/domain/__tests__/__fixtures__/ipcErrors'

export type FakeMedium = 'telegram' | 'slack' | 'teams'

export type FakeAccount = { id: string; medium: FakeMedium }

export type FakeStoredRow = {
  medium: FakeMedium | null
  account: string | null
  fallback: boolean
}

export type FakeView = {
  preferredMedium: FakeMedium | null
  preferredAccountId: string | null
  channelFallbackEnabled: boolean
  verifiedMedia: FakeMedium[]
}

export type FakePutResult = { status: 200; view: FakeView } | { status: 400 | 409; error: string }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const STATUS_TEXT: Record<400 | 409, string> = { 400: 'Bad Request', 409: 'Conflict' }

function normalizeMedium(value: unknown): FakeMedium | null {
  const medium = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (medium === 'telegram' || medium === 'slack' || medium === 'teams') return medium
  return null
}

/** The IPC channel behind `window.clerum.notificationPreferences.update`. */
export const NOTIFICATION_PREFERENCES_UPDATE_CHANNEL = 'notificationPreferences:update'

/**
 * The error the renderer receives when `window.clerum.notificationPreferences.update`
 * is refused. The main process throws an `ApiError` (`desktop-app/src/httpClient.ts`)
 * whose message is `<status> <statusText>: <error>`; `ipcRenderer.invoke` does not
 * pass that error through but rejects with a new Error whose message is
 * `Error invoking remote method '<channel>': <String(error)>`. The contract test
 * pins this to the real `AuthClient` over a stubbed answer.
 */
export function rejection(result: { status: 400 | 409; error: string }): Error {
  const mainProcessError = new ApiError(
    `${result.status} ${STATUS_TEXT[result.status]}: ${result.error}`,
    result.status,
    JSON.stringify({ error: result.error })
  )
  return wrapLikeElectronIpc(NOTIFICATION_PREFERENCES_UPDATE_CHANNEL, mainProcessError)
}

export function createNotificationPreferencesFakeServer(initial: {
  stored: FakeStoredRow | null
  active: FakeAccount[]
}) {
  let stored: FakeStoredRow | null = initial.stored ? { ...initial.stored } : null
  const active: FakeAccount[] = initial.active.map(account => ({ ...account }))

  const view = (): FakeView => ({
    preferredMedium: stored?.medium ?? null,
    preferredAccountId: stored?.account ?? null,
    channelFallbackEnabled: stored?.fallback ?? false,
    verifiedMedia: [...new Set(active.map(account => account.medium))].sort(),
  })

  const reject = (status: 400 | 409, error: string): FakePutResult => ({ status, error })

  const put = (body: Record<string, unknown>): FakePutResult => {
    const mediumNamed = body.preferredMedium !== undefined
    const accountNamed = body.preferredAccountId !== undefined
    const fallbackNamed = body.channelFallbackEnabled !== undefined

    if (!mediumNamed && !accountNamed && !fallbackNamed) {
      return reject(400, 'invalid_preferred_medium')
    }

    const medium = body.preferredMedium === null ? null : normalizeMedium(body.preferredMedium)
    if (mediumNamed && body.preferredMedium !== null && medium === null) {
      return reject(400, 'invalid_preferred_medium')
    }

    if (fallbackNamed && typeof body.channelFallbackEnabled !== 'boolean') {
      return reject(400, 'invalid_channel_fallback_enabled')
    }
    if (body.channelFallbackOptIn !== undefined && typeof body.channelFallbackOptIn !== 'boolean') {
      return reject(400, 'invalid_channel_fallback_opt_in')
    }
    const optIn = body.channelFallbackOptIn === true

    let account: string | null = null
    if (accountNamed && body.preferredAccountId !== null) {
      const id = body.preferredAccountId
      if (typeof id !== 'string' || !UUID_RE.test(id)) {
        return reject(400, 'preferred_account_not_found')
      }
      const found = active.find(candidate => candidate.id === id)
      if (!found) return reject(400, 'preferred_account_not_found')
      account = found.id
    }

    if (medium !== null && !active.some(candidate => candidate.medium === medium)) {
      return reject(400, 'preferred_medium_not_verified')
    }

    const fallback = fallbackNamed ? (body.channelFallbackEnabled as boolean) : undefined
    if (fallback === true && !optIn && !(stored?.fallback ?? false)) {
      return reject(409, 'channel_fallback_opt_in_required')
    }

    const current: FakeStoredRow = stored ?? { medium: null, account: null, fallback: false }
    stored = {
      medium: mediumNamed ? medium : current.medium,
      account: accountNamed ? account : current.account,
      fallback: fallback ?? current.fallback,
    }
    return { status: 200, view: view() }
  }

  return {
    put,
    view,
    storedRow: (): FakeStoredRow | null => (stored ? { ...stored } : null),
  }
}

export type NotificationPreferencesFakeServer = ReturnType<
  typeof createNotificationPreferencesFakeServer
>

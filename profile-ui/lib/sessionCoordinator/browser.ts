import { EXTERNAL_REST_API_BASE_URL, SESSION_CONTRACT_HEADERS } from '../../app/constants/api'
import { reloadPage } from '../reloadPage'
import type { SessionDeps, SessionStorage, SessionUser } from './types'

/** Reads the storage on every use: where it is blocked, even naming it throws. */
function storageOf(name: 'localStorage' | 'sessionStorage'): SessionStorage {
  return {
    getItem: key => window[name].getItem(key),
    setItem: (key, value) => window[name].setItem(key, value),
    removeItem: key => window[name].removeItem(key),
  }
}

/** What the coordinator needs, from the page it runs in. */
export function browserSessionDeps(page: {
  onSessionEnded: () => void
  /** The page was reloaded because this account signed in from another tab. */
  onAccountSwitched: (me: SessionUser) => void
}): SessionDeps {
  return {
    fetch: (path, init) => fetch(`${EXTERNAL_REST_API_BASE_URL}${path}`, init),
    // Absent on plain HTTP, whatever the types say.
    locks: (globalThis.navigator?.locks as LockManager | undefined) ?? null,
    storage: storageOf('localStorage'),
    tabStorage: storageOf('sessionStorage'),
    clock: {
      wall: () => Date.now(),
      mono: () => performance.now(),
      after: (ms, fn) => {
        const timer = setTimeout(fn, ms)
        return () => clearTimeout(timer)
      },
    },
    issuanceHeaders: SESSION_CONTRACT_HEADERS,
    accountSwitch: { reload: reloadPage, announce: page.onAccountSwitched },
    onSessionEnded: page.onSessionEnded,
  }
}

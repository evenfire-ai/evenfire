import { LOGOUT_FENCE } from './constants'
import type { SessionStorage } from './types'

/**
 * The mark of a sign-out that the server has not confirmed. While it is up, no page of the browser
 * uses the cookie, which may still be there and still be valid.
 */
export function createLogoutFence(storage: SessionStorage) {
  // Where storage cannot be written, at least the page that signed out stays out.
  let upInMemory = false

  return {
    isUp(): boolean {
      if (upInMemory) return true
      try {
        return storage.getItem(LOGOUT_FENCE) === 'true'
      } catch {
        // Storage is blocked: nobody could have left the mark there.
        return false
      }
    },
    /** Returns whether the other pages, and this one after a reload, will see it. */
    raise(): boolean {
      upInMemory = true
      try {
        storage.setItem(LOGOUT_FENCE, 'true')
        return true
      } catch {
        return false
      }
    },
    lower(): void {
      upInMemory = false
      try {
        storage.removeItem(LOGOUT_FENCE)
      } catch {
        // Storage is blocked, so the mark was never there.
      }
    },
  }
}

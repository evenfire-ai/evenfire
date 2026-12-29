export type SessionUser = { id: string; email: string }

/** The part of the Web Locks API the coordinator uses; `navigator.locks` satisfies it. */
export type SessionLocks = {
  request<T>(
    name: string,
    options: { signal?: AbortSignal; ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<T>
  ): Promise<T>
}

export type SessionStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export type SessionClock = {
  /** Wall clock, for ages: it keeps running while the computer sleeps. */
  wall: () => number
  /** Monotonic clock, for the time a turn has spent. */
  mono: () => number
  /** Runs `fn` after `ms`; returns its cancellation. */
  after: (ms: number, fn: () => void) => () => void
}

export type SessionFetch = (
  path: string,
  init: RequestInit
) => Promise<Pick<Response, 'status' | 'statusText' | 'text'>>

export type SessionDeps = {
  fetch: SessionFetch
  /** `null` where the browser has no Web Locks: the pages then work without excluding each other. */
  locks: SessionLocks | null
  /** `localStorage`: shared by every page of the browser. */
  storage: SessionStorage
  /** `sessionStorage`: survives the reload of this page, and no other page sees it. */
  tabStorage: SessionStorage
  clock: SessionClock
  /** Sent with the requests that issue a session. */
  issuanceHeaders: Record<string, string>
  /**
   * What the page does when `/me` names another account than its own. `null` for a page that cannot
   * reload: it then goes to the sign-in form if one of its requests was refused, and a `/me` it
   * reads is delivered as it is.
   */
  accountSwitch: {
    reload: () => void
    /** This page was reloaded for that reason: say so, once. */
    announce: (me: SessionUser) => void
  } | null
  /** The session is over: the page shows the sign-in form. */
  onSessionEnded: () => void
}

export type Reply = { status: number; statusText: string; text: string; body: unknown }

/** `status` 0 is a request without a usable answer; it may or may not have reached the server. */
export type Answer = Reply | { status: 0; body: null; error: unknown }

/** Why a renewal stopped before finding out. */
export type StopCause =
  /** Another page signed out. */
  | 'signed-out'
  /** This page signed in, signed out or ended its session. */
  | 'replaced'
  /** This page is about to load again. */
  | 'reloading'

/** What a turn learned about the session. */
export type Verdict =
  /** `refused`: the first `/me` was refused, so what brought the page here may have been the token. */
  | { kind: 'live'; me: SessionUser; refused: boolean }
  /** Refused by both renew and `/me`. */
  | { kind: 'ended' }
  /** Renewed, and `/me` still refuses the new token. The session is not over. */
  | { kind: 'rejected' }
  /** Network, timeout or any other status: nothing can be concluded. */
  | { kind: 'unknown' }
  /** The cause travels with the verdict: the fence may be down again when somebody reads it. */
  | { kind: 'stopped'; cause: StopCause }

export type RequestOutcome =
  | ({ kind: 'response' } & Reply)
  | { kind: 'ended' }
  /** Discarded: the page now belongs to another session, or is reloading. */
  | { kind: 'dropped' }
  /** The session could not be confirmed. The request had no effect. */
  | { kind: 'unavailable' }
  /** Refused again after renewing. The request had no effect. */
  | { kind: 'rejected' }
  /** It waited too long to be sent, or sent again, without asking the user. It had no effect. */
  | { kind: 'stale' }
  /** The request left and nobody answered: it may have had its effect. */
  | { kind: 'no-answer'; error: unknown }

export type PasswordOutcome =
  | RequestOutcome
  | { kind: 'wrong-password' }
  | { kind: 'password-not-changed' }

export type InvitationOutcome =
  | RequestOutcome
  /** The invitation is for one person and the cookie belongs to another. Nothing was changed. */
  | { kind: 'other-account'; email: string }

export type LogoutResult = {
  confirmed: boolean
  /** The server answered that the request carried no session. */
  sessionAbsent: boolean
  fencePersisted: boolean
}

export type RequestOptions = {
  /** It may renew, but it does not end the session of the page. */
  silent?: boolean
  headers?: Record<string, string>
}

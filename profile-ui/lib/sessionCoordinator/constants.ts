export const SESSION_LOCK = 'profile_session'
/** `localStorage`: somebody signed out here and the server has not confirmed it. */
export const LOGOUT_FENCE = 'profile_logout_unconfirmed'
/** `sessionStorage`: this page reloaded because another account signed in. */
export const ACCOUNT_SWITCHED = 'profile_account_switched'

/** One `/me` or one renew. */
export const STEP_MS = 4_000
/** One request that carries credentials, or a sign-out: the server hashes a password. */
export const CREDENTIAL_MS = 10_000
/** Everything a turn may spend on the network while other pages wait. */
export const TURN_MS = 14_000
/** How long a turn is waited for. Longer than one turn: it expires on a stuck owner or a slow queue. */
export const WAIT_MS = 15_000
/** A 401 from `/me` older than this no longer proves that the cookie is expired. */
export const ME_FRESH_MS = 5_000
/** What changes something is not sent, for the first time or again, this long after its click. */
export const CLICK_AGE_MS = 60_000
/** The second one recovers an answer that was lost, inside the overlap that the server allows. */
export const MAX_RENEWALS = 2

/** Sent with every change: the user the page showed when it was asked for. */
export const EXPECTED_USER_HEADER = 'X-Evenfire-Expected-User'
/** What the edge answers, before doing anything, when the session is of somebody else. */
export const SESSION_ACCOUNT_CHANGED = 'session_account_changed'

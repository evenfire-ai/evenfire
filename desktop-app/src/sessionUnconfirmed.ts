/**
 * The failure of a request whose session token was refused, or not sent because it expired, while
 * nothing says that the session is over. Main raises it and the renderer recognizes it by its text,
 * the only part of an error that crosses IPC. That text must not read as a refusal: the renderer
 * drops the user's files and conversations when an error says that access was lost.
 */
const CODE = 'session_unconfirmed'
const PREFIX = `${CODE}: `

export const SESSION_UNCONFIRMED_TEXT =
  'Evenfire could not confirm your session. Try again in a moment.'

/** The same, as the reason of an editor save that was refused or not sent. */
export const SESSION_UNCONFIRMED_REASON = CODE

/** It has no `status`: every reader of a 401 would take it for the end of the session. */
export class SessionUnconfirmedError extends Error {
  constructor() {
    super(`${PREFIX}${SESSION_UNCONFIRMED_TEXT}`)
    this.name = 'SessionUnconfirmedError'
  }
}

/**
 * For the renderer: whether `message`, without the IPC wrapper, is the one of that error, or the
 * sentence that the window already made of it.
 */
export function isSessionUnconfirmedMessage(message: string): boolean {
  return message.startsWith(PREFIX) || message === SESSION_UNCONFIRMED_TEXT
}

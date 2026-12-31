import { SESSION_UNCONFIRMED_TEXT } from '../../../src/sessionUnconfirmed'
import { isSessionUnconfirmed } from './gfsGrantErrors'

/**
 * The message to show for `error`, or for the text of one. It is the error's own, except for the
 * one whose text starts with a code of main's. The result can be passed again: every reader of
 * that error also knows it by the sentence alone.
 */
export function userErrorMessage(error: unknown): string {
  if (isSessionUnconfirmed(error)) return SESSION_UNCONFIRMED_TEXT
  return error instanceof Error ? error.message : String(error)
}

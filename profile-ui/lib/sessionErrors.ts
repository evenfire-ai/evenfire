/**
 * The page changed session while the request was on its way: its answer is for nobody. It has no
 * message because the pages show whatever an error says, and there is nobody to tell.
 */
export class RequestDroppedError extends Error {
  silent = true

  /** `reloading`: the page is about to load again, so what it shows now must not change. */
  constructor(readonly reloading = false) {
    super('')
    this.name = 'RequestDroppedError'
  }
}

/** The request had no effect, and the session is not over. The message is written for the user. */
export class RequestNotCompletedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RequestNotCompletedError'
  }
}

/** Nobody answered in time, or nobody can read the answer: the request may have had its effect. */
export class NoAnswerError extends Error {
  constructor() {
    super('The server took too long to respond. Try again.')
    this.name = 'NoAnswerError'
  }
}

/** The invitation is for one person and another one is signed in. */
export class OtherAccountError extends Error {
  constructor(signedIn: string, invited: string) {
    super(
      `You're signed in as ${signedIn}, but this invitation is for ${invited}. Log out to continue.`
    )
    this.name = 'OtherAccountError'
  }
}

/** The page is about to load again: nothing on it should change, not even to show a failure. */
export function isReloading(error: unknown): boolean {
  return error instanceof RequestDroppedError && error.reloading
}

/** For the pages that explain a failure with their own text: these say more than any of them. */
export function errorMessageOr(error: unknown, fallback: string): string {
  const speaksForItself =
    error instanceof RequestNotCompletedError || error instanceof RequestDroppedError
  return speaksForItself ? error.message : fallback
}

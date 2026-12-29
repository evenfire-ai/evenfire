/** The page changed session while the request was on its way: its answer is for nobody. */
export class RequestDroppedError extends Error {
  silent = true

  constructor() {
    super('Request dropped')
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

/** For the pages that explain a failure with their own text: this one says more than any of them. */
export function errorMessageOr(error: unknown, fallback: string): string {
  return error instanceof RequestNotCompletedError ? error.message : fallback
}

/**
 * The errors that would have failed this test run. Vitest fails a run when an
 * error reaches the process, so its listeners are put aside for the duration.
 */
export async function errorsOfTheRun(during: () => Promise<unknown>): Promise<string[]> {
  const usual = process.rawListeners('uncaughtException') as NodeJS.UncaughtExceptionListener[]
  const caught: string[] = []
  process.removeAllListeners('uncaughtException')
  process.on('uncaughtException', error => caught.push(error.message))
  try {
    await during()
    await new Promise(resolve => setImmediate(resolve))
  } finally {
    process.removeAllListeners('uncaughtException')
    for (const listener of usual) process.on('uncaughtException', listener)
  }
  return caught
}

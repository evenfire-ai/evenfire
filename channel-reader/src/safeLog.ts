const SECRET_TEXT = /authorization:\s*bearer\s+\S+|xox[baprs]-[A-Za-z0-9-]+/gi

export interface CaughtErrorSummary {
  name: string
  code: string
  message: string
  cause?: string
}

/** The string `code` of a nested object, or '' when there is none. */
function nestedCode(parent: unknown): string {
  if (!parent || typeof parent !== 'object') return ''
  const code = (parent as { code?: unknown }).code
  return typeof code === 'string' ? code : ''
}

export function caughtErrorSummary(err: unknown): CaughtErrorSummary {
  const record = err && typeof err === 'object' ? (err as Record<string, unknown>) : null
  const data =
    record && record.data && typeof record.data === 'object'
      ? (record.data as { error?: unknown })
      : null
  const slackCode = typeof data?.error === 'string' ? data.error : ''
  const code = typeof record?.code === 'string' ? record.code : ''
  const name = err instanceof Error ? err.name : 'Error'
  const rawMessage = err instanceof Error ? err.message : typeof err === 'string' ? err : 'unknown'
  // The code of a wrapped lower-level failure: undici's `fetch failed` keeps
  // it in `cause.code`, a grammY HttpError in `error.code`. Only the code is
  // read: the wrapped message of a grammY error holds the request URL with the
  // bot token.
  // An error that wraps the `fetch failed` one keeps the code one level deeper.
  const cause = record?.cause
  const deeperCause =
    cause && typeof cause === 'object' ? (cause as { cause?: unknown }).cause : undefined
  const wrappedCode = nestedCode(cause) || nestedCode(deeperCause) || nestedCode(record?.error)
  return {
    name,
    code: slackCode || code || name,
    message: rawMessage.replace(SECRET_TEXT, '[redacted]').slice(0, 300),
    ...(wrappedCode ? { cause: wrappedCode.replace(SECRET_TEXT, '[redacted]').slice(0, 120) } : {}),
  }
}

export function logCaughtError(
  level: 'error' | 'warn',
  msg: string,
  err: unknown,
  fields?: Record<string, string | number | boolean | null>
): void {
  const line = JSON.stringify({
    level,
    msg,
    ...fields,
    ...caughtErrorSummary(err),
  })
  if (level === 'warn') console.warn(line)
  else console.error(line)
}

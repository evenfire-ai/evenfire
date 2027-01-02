import { createHash } from 'node:crypto'
import type { z } from 'zod'
import type { DbClient } from '../../db.js'

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * The time of the database. It also writes when an attestation was recorded, so
 * whether something is too old does not depend on the clock of this process.
 */
export async function databaseTime(db: DbClient): Promise<Date> {
  const found = await db.query('SELECT clock_timestamp() AS now')
  return (found.rows[0] as { now: Date }).now
}

/**
 * Where a value is not what is asked for. For an unknown field, its name. If a
 * value may have one of several forms, the one without unknown fields is meant.
 */
export function fieldOf(issue: z.core.$ZodIssue): string {
  const path = issue.path.map(String)
  if (issue.code === 'unrecognized_keys') path.push(...issue.keys.slice(0, 1))
  if (issue.code === 'invalid_union') {
    const isMeant = (issues: z.core.$ZodIssue[]) =>
      !issues.some(({ code, path: at }) => code === 'unrecognized_keys' && at.length === 0)
    const inner = issue.errors.find(isMeant)?.[0]
    if (inner && inner.path.length > 0) path.push(fieldOf(inner))
  }
  return path.join('.')
}

// The pool gives up long before the limit of a request, with these messages and no code.
const NO_CONNECTION = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
])

/** What a statement gets after the connection was ended, with a code or with a message only. */
const CONNECTION_LOST = new Set([
  '57P01',
  '57P02',
  '57P05',
  'ECONNRESET',
  'EPIPE',
  'Connection terminated',
  'Connection terminated unexpectedly',
  'Client has encountered a connection error and is not queryable',
])

/** Whether an error is about the connection to the database, and which kind it is. */
export function lostConnection(error: unknown): 'no_connection' | 'connection_lost' | null {
  const { code, message } = (error ?? {}) as { code?: string; message?: string }
  if (NO_CONNECTION.has(message ?? '')) return 'no_connection'
  const isLost = CONNECTION_LOST.has(code ?? '') || CONNECTION_LOST.has(message ?? '')
  return isLost ? 'connection_lost' : null
}

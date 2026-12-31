/**
 * Reports whether the columns of control-api migration
 * 0174_identity_migration_foundation are ready for this controller to read:
 * `users.is_administrator` and `users.admin_authority_generation`. The subject
 * resolver reads them for administrators who are member accounts. `/readyz`
 * never depends on this report: it has its own check, in canonical mode only.
 *
 * The answer is for the controller's own login (`gfs_controller` or
 * `gfs_controller_reader`), which owns no table. So the query reads the
 * pg_catalog tables: information_schema leaves out a column or a CHECK that the
 * role has no right on, which would report a missing grant as a missing column.
 */
import { Pool } from 'pg'
import { type PoolErrorLog, createGfsPool } from '../db/pool'
import { LogThrottle } from '../logThrottle'
import type { GfsMetrics } from '../metrics'
import type { SubjectsDb } from './subjectResolver'

export type Queryable = SubjectsDb

export interface IdentityMigrationShape {
  /** ABSENT: neither column exists. COMPLETE: nothing is missing. */
  shape: 'ABSENT' | 'PARTIAL' | 'COMPLETE'
  /**
   * `users.<column>` for a missing column, `users.<column>:type|not_null|default|select`
   * for one that is not as needed, or the name of the missing CHECK.
   */
  missing: string[]
}

const COLUMNS = ['is_administrator', 'admin_authority_generation'] as const
const GENERATION_CHECK = 'users_admin_authority_generation_positive'

// has_column_privilege takes the attribute number: with a column name it raises
// an error for a column that does not exist. A CHECK counts only when its
// printed definition is exactly the one the migration wrote, which also rules
// out an unvalidated one: that prints with NOT VALID at the end.
const SHAPE_SQL = `
  SELECT a.attname AS name,
         a.atttypid = expected.type::regtype AS type_ok,
         a.attnotnull AS not_null_ok,
         COALESCE(pg_get_expr(d.adbin, d.adrelid) = ANY (expected.defaults), false) AS default_ok,
         has_column_privilege(current_user, a.attrelid, a.attnum, 'SELECT') AS select_ok,
         EXISTS (
           SELECT 1 FROM pg_constraint c
            WHERE c.conrelid = a.attrelid
              AND c.conname = '${GENERATION_CHECK}'
              AND regexp_replace(pg_get_constraintdef(c.oid), '\\s+', '', 'g')
                  = 'CHECK((admin_authority_generation>0))'
         ) AS check_ok
    FROM (VALUES
           ('is_administrator', 'boolean', ARRAY['false']),
           ('admin_authority_generation', 'bigint', ARRAY['1', '''1''::bigint'])
         ) AS expected (name, type, defaults)
    JOIN pg_attribute a
      ON a.attrelid = to_regclass('public.users') AND a.attname = expected.name
    LEFT JOIN pg_attrdef d
      ON d.adrelid = a.attrelid AND d.adnum = a.attnum`

export async function readIdentityMigrationShape(db: Queryable): Promise<IdentityMigrationShape> {
  const { rows } = await db.query(SHAPE_SQL)
  const missing: string[] = []
  for (const column of COLUMNS) {
    const name = `users.${column}`
    const row = rows.find(candidate => candidate.name === column)
    if (!row) {
      missing.push(name)
      continue
    }
    for (const property of ['type', 'not_null', 'default', 'select']) {
      if (row[`${property}_ok`] !== true) missing.push(`${name}:${property}`)
    }
    if (column === 'admin_authority_generation' && row.check_ok !== true) {
      missing.push(GENERATION_CHECK)
    }
  }
  const shape = rows.length === 0 ? 'ABSENT' : missing.length === 0 ? 'COMPLETE' : 'PARTIAL'
  return { shape, missing }
}

const REFRESH_INTERVAL_MS = 30_000
const READ_TIMEOUT_MS = 5_000
const FAILURE_LOG_INTERVAL_MS = 5 * 60_000

/**
 * The diagnostic's own pool, of one connection. It does not use the service
 * pool, whose connects and queries have no limit. Here every step ends:
 * - a connect that gets no answer, after `timeoutMs`;
 * - a wait for a lock and a statement, on the server, by `lock_timeout` and
 *   `statement_timeout`, so that no backend stays behind;
 * - a query whose answer never arrives, on the client, a second later, so that
 *   the server limits report first when the server can still be heard.
 * The pool closes the connection when it has been idle, so between two reads
 * a replica normally holds none.
 */
export function createIdentityMigrationPool(
  connectionString: string,
  log: PoolErrorLog,
  timeoutMs: number = READ_TIMEOUT_MS
): Pool {
  return createGfsPool(connectionString, log, Pool, {
    max: 1,
    connectionTimeoutMillis: timeoutMs,
    // Below statement_timeout, so that a held lock is reported as one.
    lock_timeout: Math.floor(timeoutMs * 0.8),
    statement_timeout: timeoutMs,
    query_timeout: timeoutMs + 1_000,
  })
}

/** The error code only: a driver message can name the host, the role or the SQL. */
function failureCode(error: unknown): string {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown }
  if (message === 'Query read timeout') return 'timeout'
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'unknown'
}

/**
 * Reads the shape now and then on an interval, and keeps the gauge at what the
 * last read found. A read that fails or takes too long sets the gauge to 0: the
 * columns are then not confirmed ready. One line is logged when the shape or
 * the missing list changes, and on the first good read after a logged failure;
 * failures are logged at most once every `failureLogIntervalMs` (five minutes
 * by default), not once per refresh.
 * Returns the function that stops it.
 */
export function startIdentityMigrationDiagnostic(input: {
  db: Queryable
  metrics: Pick<GfsMetrics, 'setIdentitySchemaPrepared'>
  log: { info: (line: string) => void; warn: (line: string) => void }
  intervalMs?: number
  timeoutMs?: number
  failureLogIntervalMs?: number
}): () => void {
  const timeoutMs = input.timeoutMs ?? READ_TIMEOUT_MS
  const throttle = new LogThrottle(input.failureLogIntervalMs ?? FAILURE_LOG_INTERVAL_MS)
  let stopped = false
  let reading = false
  let lastLine: string | undefined

  const report = ({ shape, missing }: IdentityMigrationShape): void => {
    if (stopped) return
    input.metrics.setIdentitySchemaPrepared(shape === 'COMPLETE')
    const line = `[gfsc] identity_schema shape=${shape} missing=${missing.join(',') || 'none'}`
    if (line !== lastLine) input.log.info(line)
    lastLine = line
  }
  const fail = (code: string): void => {
    if (stopped) return
    input.metrics.setIdentitySchemaPrepared(false)
    const suppressed = throttle.admit('identity_schema_read_failed')
    if (suppressed !== undefined) {
      input.log.warn(`[gfsc] identity_schema_read_failed code=${code} suppressed=${suppressed}`)
      // The next good read logs the shape again, so the log shows the recovery.
      lastLine = undefined
    }
  }

  const refresh = (): void => {
    // One read at a time: after a timeout the next one waits for this one to end.
    if (reading) return
    reading = true
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      fail('timeout')
    }, timeoutMs)
    timer.unref?.()
    const settle = (deliver: () => void): void => {
      clearTimeout(timer)
      reading = false
      if (!timedOut) deliver()
    }
    void readIdentityMigrationShape(input.db).then(
      result => settle(() => report(result)),
      error => settle(() => fail(failureCode(error)))
    )
  }

  refresh()
  const interval = setInterval(refresh, input.intervalMs ?? REFRESH_INTERVAL_MS)
  interval.unref()
  return () => {
    stopped = true
    clearInterval(interval)
  }
}

import pino from 'pino'
import { TOKEN_LEAK_REDACT_PATHS } from '../utils/log/redact.js'

// A command whose result is a line on stdout sets this before it loads the logger. Each
// line is written at once: with lines that wait, the process would never end when nobody
// reads them.
const destination =
  process.env.CONTROL_API_LOG_TO_STDERR === 'true'
    ? pino.destination({ dest: 2, sync: true })
    : undefined

/**
 * Root logger. Audit-only emission (4xx/5xx, denied attempts, approval
 * transitions, cron runs) — no per-request INFO.
 */
export const rootLogger = pino(
  {
    level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
    base: { svc: 'control-api' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [...TOKEN_LEAK_REDACT_PATHS],
      remove: true,
    },
  },
  destination
)

export type Logger = typeof rootLogger

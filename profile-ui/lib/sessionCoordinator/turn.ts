import { NoAnswerError } from '../sessionErrors'
import { SESSION_LOCK, TURN_MS, WAIT_MS } from './constants'
import type { Answer, SessionDeps } from './types'

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/** One stay with the session lock: its requests share a time budget, because other pages wait. */
export type Turn = {
  left: () => number
  /** Renews sent so far. One turn may have to find out about the session twice. */
  renewals: number
  ask: (method: Method, path: string, limitMs: number, body?: unknown) => Promise<Answer>
}

/** The routes whose answer may bring the cookie of a new session. */
const ISSUES_SESSION = new Set([
  '/api/v1/auth/password-login',
  '/api/v1/invitations/accept',
  '/api/v1/invitations/password',
])

function parse(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null
  } catch {
    // Whoever needs the body checks its shape, and `text` keeps what arrived.
    return null
  }
}

export function requestInit(
  method: Method,
  body?: unknown,
  headers: Record<string, string> = {}
): RequestInit {
  const own = Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'content-type')
  return {
    method,
    credentials: 'include',
    cache: 'no-store',
    headers: {
      ...Object.fromEntries(own),
      ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

export function createTurns({
  fetch,
  locks,
  clock,
  issuanceHeaders,
}: Pick<SessionDeps, 'fetch' | 'locks' | 'clock' | 'issuanceHeaders'>) {
  async function send(path: string, init: RequestInit): Promise<Answer> {
    try {
      const response = await fetch(path, init)
      const text = await response.text()
      return {
        status: response.status,
        statusText: response.statusText,
        text,
        body: parse(text),
      }
    } catch (error) {
      return { status: 0, body: null, error }
    }
  }

  function newTurn(): Turn {
    const start = clock.mono()
    const left = () => TURN_MS - (clock.mono() - start)
    return {
      left,
      renewals: 0,
      /**
       * Goes straight to the network: anything that could ask for the lock again would wait for
       * itself. Without `keepalive`: an answer that outlives its page would write its cookie once
       * the lock is free, over somebody else's sign-in.
       */
      async ask(method, path, limitMs, body) {
        const ms = Math.min(limitMs, left())
        if (ms <= 0) return { status: 0, body: null, error: new Error('The turn ran out of time') }
        const deadline = new AbortController()
        let late = false
        const cancel = clock.after(ms, () => {
          late = true
          deadline.abort()
        })
        const headers = ISSUES_SESSION.has(path) ? issuanceHeaders : {}
        const init = { ...requestInit(method, body, headers), signal: deadline.signal }
        const answer = await send(path, init)
        cancel()
        return late && 'error' in answer ? { ...answer, error: new NoAnswerError() } : answer
      },
    }
  }

  /** Runs with the session lock, or without it when it cannot be had in time. */
  async function inTurn<T>(run: (turn: Turn) => Promise<T>): Promise<T> {
    if (!locks) return run(newTurn())
    let entered = false
    const waiting = new AbortController()
    const stopWaiting = clock.after(WAIT_MS, () => waiting.abort())
    try {
      return await locks.request(SESSION_LOCK, { signal: waiting.signal }, () => {
        entered = true
        stopWaiting()
        return run(newTurn())
      })
    } catch (error) {
      if (entered) throw error
      // The wait ran out or the browser refused the lock. Not being able to enter or to work is
      // worse than losing the exclusion.
      stopWaiting()
    }
    return run(newTurn())
  }

  return { send, newTurn, inTurn }
}

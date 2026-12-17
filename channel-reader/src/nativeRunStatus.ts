import type { RunStatus } from './types'

/** A status equal to the last one is sent again only after this time. Slack drops one after two minutes. */
export const RUN_STATUS_REFRESH_MS = 30_000

type ShownStatus = Exclude<RunStatus, { kind: 'clear' }>

export interface NativeRunStatusOptions {
  /** One call to the channel. A rejection goes to `onFailure` and no further. */
  send: (status: RunStatus) => Promise<void>
  /** True once the terminal text of the run is being written or was delivered. */
  isTerminal: () => boolean
  onFailure: (err: unknown) => void
}

export interface NativeRunStatus {
  /** Show a status, unless the run has its terminal text, the status is closed or it was just sent. */
  show(status: ShownStatus): void
  /** Send the current status again when `RUN_STATUS_REFRESH_MS` passed since the last attempt. */
  refresh(): void
  /** Remove the status. Never held back. */
  clear(): void
  /** Clear the status and refuse any other until `reopen`. */
  close(): void
  reopen(): void
  /** Resolves when the call in flight has ended, at once when there is none. Never rejects. */
  settled(): Promise<void>
}

function sameStatus(a: ShownStatus, b: ShownStatus): boolean {
  if (a.kind === 'step') return b.kind === 'step' && a.text === b.text
  return b.kind === 'thinking'
}

/**
 * The native status of one run. At most one call is in flight and one waits: a
 * newer status replaces the waiting one, so a slow channel never builds a queue.
 */
export function createNativeRunStatus(options: NativeRunStatusOptions): NativeRunStatus {
  let inFlight: Promise<void> | null = null
  let pending: RunStatus | null = null
  let current: ShownStatus = { kind: 'thinking' }
  let closed = false
  // The last `step` or `thinking` tried, whether it worked or not. `cleared` is
  // set by a later `clear`: the channel no longer shows it, so it may be resent.
  let lastTried: { status: ShownStatus; at: number; cleared: boolean } | null = null

  const refused = (): boolean => closed || options.isTerminal()

  const sendNext = (): void => {
    if (inFlight || !pending) return
    const status = pending
    pending = null
    if (status.kind !== 'clear') {
      if (refused()) return
      lastTried = { status, at: Date.now(), cleared: false }
    }
    inFlight = options
      .send(status)
      .catch(options.onFailure)
      .then(() => {
        inFlight = null
        sendNext()
      })
  }

  const enqueue = (status: RunStatus): void => {
    pending = status
    sendNext()
  }

  const clear = (): void => {
    if (lastTried) lastTried.cleared = true
    enqueue({ kind: 'clear' })
  }

  return {
    show: status => {
      if (refused()) return
      current = status
      if (
        lastTried &&
        !lastTried.cleared &&
        sameStatus(lastTried.status, status) &&
        Date.now() - lastTried.at < RUN_STATUS_REFRESH_MS
      ) {
        // The channel was just told this one, so a status that waits is out of date.
        pending = null
        return
      }
      enqueue(status)
    },
    refresh: () => {
      if (refused()) return
      if (lastTried && Date.now() - lastTried.at < RUN_STATUS_REFRESH_MS) return
      enqueue(current)
    },
    clear,
    close: () => {
      closed = true
      clear()
    },
    reopen: () => {
      closed = false
    },
    settled: () => inFlight ?? Promise.resolve(),
  }
}

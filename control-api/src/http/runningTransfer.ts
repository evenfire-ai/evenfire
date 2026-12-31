import type { Request, Response } from 'express'
import { Readable } from 'node:stream'
import { config } from '../config.js'
import type { UiAuthedRequest } from '../middleware/controlUIAuth.js'
import { rootLogger } from '../observability/logger.js'
import { type EffectCheck, beforeAdminEffect } from '../services/identity/adminEffect.js'
import { AdminProofStaleError } from '../services/identity/adminProof.js'
import { safeErrorLogMessage } from './errorHandler.js'
import { TransferClientGoneError } from './transferClientGoneError.js'
import { TransferIdleError } from './transferIdleError.js'

const CHECK_EVERY_MS = 30_000

export type TransferRules = {
  /** Asked again and again while the transfer runs. A rejection closes the transfer. */
  check: EffectCheck
  checkEveryMs?: number
  /** How long nothing may move, in either direction. Left out: no limit. */
  idleMs?: number
}

export type RunningTransfer = {
  /**
   * Belongs to the `fetch` that the proxy sends. When the transfer is closed, that
   * call rejects with the reason, which goes to the error handler.
   */
  readonly signal: AbortSignal
  /** The body of the request, for `fetch` with `duplex: 'half'`. */
  upload(source: Readable): ReadableStream<Uint8Array>
  /**
   * Passes `body` on to the client, as fast as the client reads, and ends the
   * answer. Rejects only when `body` fails. Where the transfer was closed meanwhile,
   * or the client is gone, there is nothing left to answer.
   */
  send(body: ReadableStream<Uint8Array>): Promise<void>
  /**
   * The call has ended, however it ended. To be called in a `finally`: the watch of
   * a write can last longer than its client, but not longer than its call.
   */
  finished(): void
}

/**
 * Watches a file that a proxy passes on, until the answer to the client is
 * finished. A long transfer would otherwise go on although the person who started
 * it has lost the right to it.
 *
 * The proxy checks once itself before it sends anything. From then on `check` runs
 * every 30 seconds. When it fails, or does not answer until the next one is due,
 * the transfer is closed in both directions. Where the answer has begun, the
 * connection breaks, so that the client does not take a part for the whole file.
 *
 * When the client leaves before its answer is finished, a read and an upload that has
 * not arrived completely are given up at once. A write that the server behind has
 * completely may be about to happen, so it goes on: without checks, but with its idle
 * limit.
 */
export function watchTransfer(req: Request, res: Response, rules: TransferRules): RunningTransfer {
  const controller = new AbortController()
  const { signal } = controller
  const ended = () => signal.aborted || res.closed || res.destroyed

  const close = (reason: unknown) => {
    if (signal.aborted) return
    const stale = reason instanceof AdminProofStaleError
    const log = req.log ?? rootLogger
    log.warn(
      {
        event: 'transfer_closed',
        reason: safeErrorLogMessage(reason),
        ...(stale ? { condition: reason.condition, userId: reason.userId } : {}),
        answerBegun: res.headersSent,
      },
      'closed a transfer that was still running'
    )
    controller.abort(reason)
    if (res.headersSent) res.destroy()
    // The rest of the file is not read, so the connection cannot be used again.
    else if (!req.complete) res.setHeader('connection', 'close')
  }

  let asking = false
  const ask = async () => {
    if (asking) {
      close(new Error('the check of a running transfer did not answer in time'))
      return
    }
    asking = true
    try {
      await rules.check()
      asking = false
    } catch (error) {
      if (!ended()) close(error)
    }
  }

  let checks: NodeJS.Timeout | undefined
  let idle: NodeJS.Timeout | undefined
  /** The server behind does not have the whole body that `upload` passes on. */
  let uploading = false
  let callEnded = false
  /** `close` of the answer: it is complete, or the client is gone. */
  const left = () => {
    clearInterval(checks)
    const over = callEnded || res.writableEnded || signal.aborted
    const reads = req.method === 'GET' || req.method === 'HEAD'
    if (!over && !reads && !uploading) return
    clearTimeout(idle)
    if (!over) controller.abort(new TransferClientGoneError())
  }
  if (rules.idleMs !== undefined) {
    idle = setTimeout(() => close(new TransferIdleError()), rules.idleMs)
  }
  // For a client that is gone already there is no `close` any more.
  if (ended()) left()
  else {
    checks = setInterval(() => void ask(), rules.checkEveryMs ?? CHECK_EVERY_MS)
    res.once('close', left)
  }
  const moved = () => {
    // `refresh` would start a timer again that has been cleared.
    if (!ended()) idle?.refresh()
  }

  async function* counted(source: Readable) {
    for await (const chunk of source) {
      moved()
      yield chunk as Uint8Array
    }
    uploading = false
  }

  /** Until the client has read enough, or there is no transfer any more. */
  const drained = () =>
    new Promise<void>(resolve => {
      const done = () => {
        res.off('drain', done)
        res.off('close', done)
        resolve()
      }
      res.on('drain', done)
      res.on('close', done)
    })

  return {
    signal,
    upload(source) {
      uploading = true
      // What the client has not sent by now does not come any more.
      if (ended()) left()
      return Readable.toWeb(Readable.from(counted(source))) as ReadableStream<Uint8Array>
    },
    async send(body) {
      const reader = body.getReader()
      // Ends a `read` that still waits, and releases the server behind. An error
      // of a stream that nobody reads any more has nobody to go to.
      const release = () => void reader.cancel().catch(() => {})
      signal.addEventListener('abort', release, { once: true })
      res.once('close', release)
      try {
        while (!ended()) {
          const { done, value } = await reader.read()
          if (done || ended()) break
          moved()
          if (!res.write(value)) {
            await drained()
            moved()
          }
        }
      } catch (error) {
        if (!ended()) throw error
      } finally {
        signal.removeEventListener('abort', release)
        res.off('close', release)
        if (ended()) release()
      }
      if (signal.aborted) res.destroy()
      else if (!ended()) res.end()
    },
    finished() {
      callEnded = true
      // Otherwise the client may still be reading the end of the answer.
      if (ended()) left()
    },
  }
}

/**
 * watchTransfer for a request with the session of an administrator. An old account
 * has no idle limit, as before there was one.
 */
export function watchAdminTransfer(req: UiAuthedRequest, res: Response): RunningTransfer {
  return watchTransfer(req, res, {
    check: () => beforeAdminEffect(req),
    ...(req.adminAuth?.proof ? { idleMs: config.transferIdleTimeoutMs } : {}),
  })
}

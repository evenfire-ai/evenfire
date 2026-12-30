import http from 'http'
import { createApp } from './app.js'
import { config } from './config.js'
import { startPr2ReadinessReporter } from './services/pr2ReadinessReporter.js'
import { hostWakeCoordinator } from './services/wakeAndHold.js'

/**
 * Bounded deadline for graceful shutdown. After the wake-and-hold coordinator
 * drains, only ordinary in-flight requests remain; if `server.close()` has not
 * completed by then we force exit rather than hang the pod termination.
 */
const SHUTDOWN_DEADLINE_MS = 10_000

async function bootstrap(): Promise<void> {
  const app = createApp()
  let stopReadinessReporter: () => void = () => undefined
  const server = http.createServer(app)

  server.once('error', error => {
    console.error('[RPC_PROXY] server failed during startup:', error)
    process.exit(1)
  })

  // No route supports a protocol switch. Without this listener Node hands an
  // Upgrade request to Express, and a sandbox app route would forward it to the
  // app's pod. `destroy`, not `end`: Node leaves an upgraded socket without an
  // `error` listener, so a client reset on a half-closed one ends the process.
  server.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
    socket.destroy()
  })

  // First graceful-stop path for rpc-proxy (Issue #791 §12.2): on SIGTERM/
  // SIGINT stop accepting new connections, deterministically settle every
  // parked wake-and-hold waiter, then close the server under a bounded
  // deadline. Fail loud on close error or deadline expiry.
  let shuttingDown = false
  const shutdown = (signal: string): void => {
    if (shuttingDown) return
    shuttingDown = true
    stopReadinessReporter()
    console.log(`[RPC_PROXY] ${signal} received — draining wake holds and shutting down`)
    // Settle held requests first so `server.close()` is not blocked waiting on
    // them, then stop accepting new connections.
    hostWakeCoordinator.drain('shutdown')
    const deadline = setTimeout(() => {
      console.error(
        `[RPC_PROXY] graceful shutdown deadline (${SHUTDOWN_DEADLINE_MS}ms) exceeded — forcing exit`
      )
      process.exit(1)
    }, SHUTDOWN_DEADLINE_MS)
    deadline.unref?.()
    server.close(error => {
      clearTimeout(deadline)
      if (error) {
        console.error('[RPC_PROXY] error during server.close:', error)
        process.exit(1)
      }
      console.log('[RPC_PROXY] shutdown complete')
      process.exit(0)
    })
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))

  server.listen(config.port, () => {
    stopReadinessReporter = startPr2ReadinessReporter()
    console.log(`[RPC_PROXY] listening on :${config.port}`)
  })
}

bootstrap().catch(error => {
  console.error('[RPC_PROXY] failed to start:', error)
  process.exit(1)
})

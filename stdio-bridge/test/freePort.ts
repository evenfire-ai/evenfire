import { randomInt } from 'node:crypto'
import { createServer } from 'node:net'

/** Listens once on the port and closes. */
function tryPort(port: number, host?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen({ port, host }, () => server.close(() => resolve()))
  })
}

/**
 * A port that is free on every address and on 127.0.0.1. The bridge listens on every address,
 * and for port 0 macOS can give such a listener a port that another process already holds on
 * 127.0.0.1; that process would then get the test's requests. The range is below the ports that
 * Linux (32768 and up) and macOS (49152 and up) assign by themselves, so no outgoing connection
 * takes the port before the bridge listens on it.
 */
export async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = randomInt(20000, 30000)
    try {
      await tryPort(port)
      await tryPort(port, '127.0.0.1')
      return port
    } catch (error) {
      // Taken by another process: try another port.
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    }
  }
  throw new Error('no port is free on every address and on 127.0.0.1')
}

import { Socket } from 'node:net'
import { Client, type ClientConfig } from 'pg'

const CLOSE_TIMEOUT_MS = 2_000

/**
 * A client of a command, on a socket of its own, so that ending it cannot take for
 * ever: a command has to end by itself.
 */
export function boundedCloseClient(config: ClientConfig) {
  const socket = new Socket()
  const client = new Client({ stream: () => socket, ...config })
  const close = async () => {
    // Closing waits for the server, which may never answer.
    const closing = setTimeout(() => socket.destroy(), CLOSE_TIMEOUT_MS)
    await client.end()
    clearTimeout(closing)
  }
  return { client, close }
}

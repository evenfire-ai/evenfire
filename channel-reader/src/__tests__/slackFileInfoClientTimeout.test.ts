/**
 * R2-L1 (L1-T2): the client that runs Slack `files.info` during an attachment
 * download gives up on a stalled API. A local TCP listener accepts the
 * connection and never answers; the real `WebClient`, built with the adapter's
 * `SLACK_FILE_INFO_CLIENT_OPTIONS`, must reject within its 15 s timeout. With the
 * SDK defaults (no timeout) the call stays pending.
 */
import { describe, expect, it, vi } from 'vitest'
import { WebClient } from '@slack/web-api'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { SLACK_FILE_INFO_CLIENT_OPTIONS } from '../channels/slack'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const STILL_PENDING_AFTER_MS = 20_000

describe('R2-L1 · the files.info client gives up on a stalled Slack API', () => {
  it('L1-T2 · files.info rejects on its timeout when the API accepts and never answers', async () => {
    const sockets: net.Socket[] = []
    const server = net.createServer(socket => {
      sockets.push(socket)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    let deadline: NodeJS.Timeout | undefined
    try {
      const { address, port } = server.address() as AddressInfo
      const client = new WebClient('xoxb-fixture-token', {
        ...SLACK_FILE_INFO_CLIENT_OPTIONS,
        slackApiUrl: `http://${address}:${port}/api/`,
      })
      const started = Date.now()
      const outcome = await Promise.race([
        client.files.info({ file: 'F_STALLED' }).then(
          () => 'resolved' as const,
          (err: unknown) => err
        ),
        new Promise<'still pending'>(resolve => {
          deadline = setTimeout(() => resolve('still pending'), STILL_PENDING_AFTER_MS)
        }),
      ])
      const elapsedMs = Date.now() - started

      expect(outcome).toBeInstanceOf(Error)
      expect(String((outcome as Error).message)).toContain('timeout')
      // The rejection is the 15 s timeout, not an early connection failure.
      expect(elapsedMs).toBeGreaterThanOrEqual(14_000)
      expect(elapsedMs).toBeLessThan(STILL_PENDING_AFTER_MS)
      // Witness: the listener accepted exactly one connection (no retry).
      expect(sockets).toHaveLength(1)
    } finally {
      clearTimeout(deadline)
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }, 25_000)
})

import { afterEach, expect, it, vi } from 'vitest'
import { once } from 'node:events'
import { type ServerResponse, createServer } from 'node:http'
import {
  cleanupNativeCommitTestHarness,
  createNativeCommitTestHarness,
  deferred,
} from '../../testSupport/appService.nativeCommitTestHarness.js'
import {
  testLoginResult,
  testSessionMe,
  testTeamSwitchResult,
} from '../../testSupport/authTestFixtures.js'
import { testV1SessionToken } from '../../testSupport/gfsWatch/sessionTokens.js'
import { resolvedFile } from '../../ui/src/gfs/__fixtures__/gfsProducerFixtures'
import type { AppService } from '../appService.js'
import { fetchBoundedBytes } from '../gfs/boundedDownload.js'
import { GfsClient } from '../gfs/uriHandler.js'
import { requestJson } from '../httpClient.js'

afterEach(cleanupNativeCommitTestHarness)

const resourceId = '0123456789abcdef0123456789abcdef'
const uri = 'gfs://main/' + resourceId

it.each([200, 401])(
  'delivers an already-started preview reply (%i) after the authenticated team switch commits',
  async status => {
    const { service } = await createNativeCommitTestHarness()
    const app = service as unknown as AppService
    const user = testSessionMe()
    const oldToken = testV1SessionToken('synthetic-session-a')
    const nextToken = testV1SessionToken('synthetic-session-b')
    Object.assign(app, {
      authClient: {
        passwordLogin: vi.fn().mockResolvedValue(testLoginResult(oldToken, user)),
        switchTeam: vi.fn(async (_token: string, teamId: string) =>
          testTeamSwitchResult(teamId, nextToken)
        ),
        getMe: vi.fn(async () => ({
          ...user,
          teamId: 'team-b',
          teamName: 'Team B',
        })),
      },
    })
    const old = await app.passwordLogin('user-a@example.test', 'synthetic-password')
    const started = deferred<ServerResponse>()
    const reads: string[] = []
    const server = createServer((request, reply) => {
      if (request.url?.includes('/proxy/')) {
        reads.push(request.headers.authorization ?? '')
        if (reads.length === 1) started.resolve(reply)
        else reply.end('# Current response')
      } else {
        reply.setHeader('content-type', 'application/json')
        reply.end(
          JSON.stringify({
            ok: true,
            data: resolvedFile(resourceId, 'report.md', { gfsUri: uri }),
          })
        )
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected local test server')
    Object.assign(app, {
      gfsClient: new GfsClient({
        baseUrl: 'http://' + address.address + ':' + address.port,
        requestJson,
        fetchBytes: fetchBoundedBytes,
      }),
    })
    const pending = app.downloadGfsUri(uri, 512).then(
      result => ({ text: new TextDecoder().decode(result.bytes) }),
      (error: Error) => ({ error: error.message })
    )
    try {
      const oldReply = await started.promise
      const replacement = await app.switchTeam('team-b')
      expect(replacement).toMatchObject({
        authenticated: true,
        me: { id: user.id, teamId: 'team-b' },
      })
      expect(replacement.sessionGeneration).toBeGreaterThan(old.sessionGeneration!)
      oldReply.statusCode = status
      if (status === 401) {
        oldReply.setHeader('content-type', 'application/json')
        oldReply.end(
          JSON.stringify({
            ok: false,
            error: { code: 'unauthorized', message: 'Session expired' },
          })
        )
        await expect(pending).resolves.toEqual({
          error: expect.stringMatching(/401|Session expired/i),
        })
      } else {
        oldReply.end('# Obsolete response')
        await expect(pending).resolves.toEqual({ text: '# Obsolete response' })
      }
      const current = await app.downloadGfsUri(uri, 512)
      expect(new TextDecoder().decode(current.bytes)).toBe('# Current response')
      expect(reads).toEqual(['Bearer ' + oldToken, 'Bearer ' + nextToken])
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }
)

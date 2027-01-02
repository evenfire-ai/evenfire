import { expect, it, vi } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { testSessionToken } from '../../testSupport/sessionTokens.js'
import { AppService } from '../appService'
import type { TaskProgressStreamEvent } from '../types'

const goneFixture = JSON.parse(
  readFileSync(
    new URL(
      '../../ui/src/hooks/domain/__tests__/__fixtures__/bug341TaskProgressGone.json',
      import.meta.url
    ),
    'utf8'
  )
)

it('captures the reachable gone event after progress-stream connection failures', async () => {
  // RpcProxyClient rejects when the network stream cannot be opened. AppService
  // retries that transport failure within its existing bound, then emits gone.
  const service = new AppService() as any
  service.sessionToken = testSessionToken('fixture-session-token', { userId: '7' })
  service.me = { id: 7, teamId: 'team-1' }
  service.rpcTokenManager = {
    getOrIssue: vi
      .fn()
      .mockResolvedValue({ token: 'fixture-rpc-token', scopes: ['host:activity:read'] }),
    clear: vi.fn(),
  }
  service.rpcClient = {
    openTaskProgressStream: async () => {
      throw new TypeError('fetch failed')
    },
  }
  const events: TaskProgressStreamEvent[] = []
  const closed = new Promise<void>(resolve => {
    service.startTaskProgressStream(
      'fixture-stream',
      7,
      'agent-x',
      'fixture-completion',
      ['agent-x'],
      (event: TaskProgressStreamEvent) => {
        events.push(event)
        if (event.type === 'closed') resolve()
      }
    )
  })
  try {
    await closed
    expect(events.map(event => event.type)).toEqual(['gone', 'closed'])
    expect(events[0]).toEqual(goneFixture)
    const outputPath = process.env.BUG341_GONE_OUTPUT ?? process.env.BUG341_TERMINAL_OUTPUT
    if (outputPath) writeFileSync(outputPath, JSON.stringify(events[0]))
  } finally {
    service.stopTaskProgressStream('fixture-stream')
  }
}, 3000)

/**
 * Helper sub-agents stage 1, spec test 18: a Host that dies with a helper
 * running leaves nothing a reboot could resume. The real state machine runs a
 * real spawn on the SQLite store; pod A is abandoned without stop(), and pod B
 * boots on the same database.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as path from 'node:path'
import { config as appConfig } from '../../config'
import { WITHHELD_RESULT_TEXT } from '../../subAgents/limits'
import { type SubAgentHarness, createSubAgentHarness, spawnCall } from './helpers/subAgentHarness'

const savedApproval = appConfig.enableApproval
let harness: SubAgentHarness | undefined

beforeEach(() => {
  appConfig.enableApproval = true
})
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
  appConfig.enableApproval = savedApproval
  vi.restoreAllMocks()
})

it('[18] abandoned with a helper blocked: stored state is processing; after reopen and bootstrap zero pending_approvals rows, parent idle with synthetic error, no helper tool runs', async () => {
  harness = createSubAgentHarness({
    channelType: 'rpc',
    mode: 'auto',
    store: 'sqlite',
    mcpTools: [{ name: 'jira__search', server: 'jira' }],
    script: {
      parent: [spawnCall([{ task: 'HK-restart search jira' }]), 'unused'],
      helpers: {
        'HK-restart': [
          () => {
            // The connector call is withheld (auto); the helper's next model
            // call then blocks, and the Host dies there.
            harness!.blockHelperModelCalls()
            return [{ id: 'restart-jira', name: 'jira__search', arguments: { query: 'open' } }]
          },
          'unused',
        ],
      },
    },
  })
  const dbA = harness.storeHandle!.worker.db
  const state = (db: typeof dbA) =>
    (
      db.prepare('SELECT state FROM sessions WHERE session_key = ?').get(harness!.sessionKey) as
        | { state: string }
        | undefined
    )?.state
  // The turn never settles: its helper is blocked inside its model call.
  void harness.runTurn()
  await vi.waitFor(
    () => expect(harness!.modelCalls.filter(c => c.key === 'HK-restart')).toHaveLength(2),
    { timeout: 5000 }
  )
  expect(harness.counters.helperInFlight).toBe(1)
  const blocked = harness.modelCalls.filter(c => c.key === 'HK-restart')[1]
  expect(JSON.stringify(blocked.messages)).toContain(WITHHELD_RESULT_TEXT)
  expect(harness.toolSpy('jira__search').count).toBe(0)
  await vi.waitFor(() => expect(state(dbA)).toBe('processing'), { timeout: 5000 })
  expect(
    (dbA.prepare('SELECT COUNT(*) AS n FROM pending_approvals').get() as { n: number }).n
  ).toBe(0)
  expect(harness.capacity.running).toBe(1)

  const { agent: podB, store } = await harness.abandonAndReopen()
  const dbB = store.worker.db
  expect(path.resolve(dbB.name)).toBe(path.resolve(dbA.name))
  expect(
    (dbB.prepare('SELECT COUNT(*) AS n FROM pending_approvals').get() as { n: number }).n
  ).toBe(0)
  expect(podB.getPendingApprovals()).toEqual([])
  expect(state(dbB)).toBe('idle')
  const last = dbB
    .prepare(
      `SELECT m.role, m.content FROM messages m JOIN sessions s ON s.id = m.session_id
        WHERE s.session_key = ? ORDER BY m.ordinal DESC LIMIT 1`
    )
    .get(harness.sessionKey) as { role: string; content: string }
  expect(last).toEqual({ role: 'assistant', content: '[Task interrupted by server restart]' })
  // Nothing on pod B runs the helper's withheld call: it left no row and pod B
  // holds no executor for the task.
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(harness.toolSpy('jira__search').count).toBe(0)
  expect(harness.modelCalls.filter(c => c.key === 'HK-restart')).toHaveLength(2)
})

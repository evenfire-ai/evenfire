/**
 * Helper sub-agents, spec tests 18 (stage 1) and 40 (stage 2): a Host that
 * dies with a helper running, or with a helper card open, leaves nothing a
 * reboot could resume. The real state machine runs a real spawn on the SQLite
 * store; pod A is abandoned without stop(), and pod B boots on the same
 * database.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as path from 'node:path'
import { config as appConfig } from '../../config'
import { WITHHELD_RESULT_TEXT } from '../../subAgents/limits'
import {
  HARNESS_SENDER,
  type SubAgentHarness,
  createSubAgentHarness,
  spawnCall,
} from './helpers/subAgentHarness'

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

it('[40] abandoned with a helper card open: before the restart the stored state is processing and the card is visible; after reopen and bootstrap zero pending_approvals rows, getPendingApprovals() empty, an allow of the old request id is approval_not_pending, the tool spy is 0, and the session is idle with the synthetic error', async () => {
  harness = createSubAgentHarness({
    channelType: 'rpc',
    mode: 'auto',
    store: 'sqlite',
    // Stage 2: the helper's connector call shows a card on this Desktop turn.
    subAgents: { enabled: true, helperTimeoutMs: 300_000, helperApprovalCards: true },
    mcpTools: [{ name: 'jira__create', server: 'jira' }],
    script: {
      parent: [spawnCall([{ task: 'HK-restart-card file the issue', label: 'card' }]), 'unused'],
      helpers: {
        'HK-restart-card': [
          [{ id: 'restart-card', name: 'jira__create', arguments: { query: 'open' } }],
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
  const rows = (db: typeof dbA) =>
    (db.prepare('SELECT COUNT(*) AS n FROM pending_approvals').get() as { n: number }).n
  // The turn never settles: its helper waits on the card when the Host dies.
  const started = await harness.startTurn()
  const card = await harness.waitForCard(started.taskId)

  // Control: the card is visible and the stored session is processing.
  expect(harness.agent.getPendingApprovals().map(p => p.requestId)).toEqual([card.requestId])
  expect(
    harness.progressEvents.filter(
      e => e.type === 'suspended' && e.data?.requestId === card.requestId
    )
  ).toHaveLength(1)
  await vi.waitFor(() => expect(state(dbA)).toBe('processing'), { timeout: 5000 })
  expect(rows(dbA)).toBe(0)
  expect(harness.toolSpy('jira__create').count).toBe(0)

  const { agent: podB, store } = await harness.abandonAndReopen()
  const dbB = store.worker.db
  expect(path.resolve(dbB.name)).toBe(path.resolve(dbA.name))
  expect(rows(dbB)).toBe(0)
  expect(podB.getPendingApprovals()).toEqual([])
  // The old request id is not decidable on the rebooted Host.
  expect(
    await podB.handleApproval(HARNESS_SENDER, card.requestId, false, 'rpc', 'fixture-host')
  ).toEqual(expect.objectContaining({ success: false, code: 'approval_not_pending' }))
  expect(state(dbB)).toBe('idle')
  const last = dbB
    .prepare(
      `SELECT m.role, m.content FROM messages m JOIN sessions s ON s.id = m.session_id
        WHERE s.session_key = ? ORDER BY m.ordinal DESC LIMIT 1`
    )
    .get(harness.sessionKey) as { role: string; content: string }
  expect(last).toEqual({ role: 'assistant', content: '[Task interrupted by server restart]' })
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(harness.toolSpy('jira__create').count).toBe(0)
  expect(harness.modelCalls.filter(c => c.key === 'HK-restart-card')).toHaveLength(1)
})

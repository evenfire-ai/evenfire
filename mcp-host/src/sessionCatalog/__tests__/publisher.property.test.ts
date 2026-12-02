/**
 * Property oracle for the publisher: real session events and publisher cycles,
 * with fast-check's scheduler deciding when each POST answer comes back, so
 * writes land at every point of the in-flight window. The far side answers
 * from the control-api model, or fails (5xx, 404, 401, a per-event 400 or a
 * 413 that bisect, a lost answer after applying), or is ahead of this database
 * (a restore). Ended sessions are swept, so deletes travel too. At rest, with
 * control-api healthy again and the outbox drained, the model must hold
 * exactly the projection of every rpc session.
 *
 * Checked at rest: V1 (model = projection of every live session), V2 (a swept
 * session is a delete), S2 (per key and epoch, applied versions only grow), K2
 * (one POST in flight) and ascending versions inside every POST body. A
 * rejected single event is quarantined by design; V1/V2 skip exactly those
 * sessions, and there are never more of them than rejections injected.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { parseHostEpoch } from '@clerum/session-catalog-contract'
import { buildInvalidBatchError } from '@clerum/session-catalog-contract'
import { type Conversation, ConversationState } from '../../core/types'
import type { CatalogMetaSnapshot, CatalogOutboxBatch } from '../../db/worker/protocol'
import { SessionCatalogPublisher } from '../publisher'
import {
  type CatalogHarness,
  HOST,
  USER_A,
  USER_B,
  approvalFor,
  catalogHarness,
  openRpcSession,
} from './catalogTestHelpers'
import { ControlApiModel, bodyVersions, fakeCatalogFetch } from './controlApiModel'

type Action =
  | { t: 'open'; user: 0 | 1; chat: number }
  | { t: 'start' | 'complete' | 'suspend' | 'approve' | 'cancel'; i: number }
  | { t: 'rename'; i: number; title: string }
  | { t: 'cycle' }
  | { t: 'fail'; mode: '503' | '404' | '401' | '400idx' | '413' | 'lost' }
  | { t: 'restore' }
  | { t: 'sweep' }
  | { t: 'endAndSweep'; i: number }

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    arbitrary: fc.record({
      t: fc.constant('open' as const),
      user: fc.constantFrom(0 as const, 1 as const),
      chat: fc.integer({ min: 0, max: 3 }),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      t: fc.constantFrom(
        'start' as const,
        'complete' as const,
        'suspend' as const,
        'approve' as const,
        'cancel' as const
      ),
      i: fc.nat({ max: 7 }),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      t: fc.constant('rename' as const),
      i: fc.nat({ max: 7 }),
      title: fc.constantFrom('', 'T', 'Plan'),
    }),
    weight: 1,
  },
  { arbitrary: fc.constant({ t: 'cycle' } as const), weight: 3 },
  {
    arbitrary: fc.record({
      t: fc.constant('fail' as const),
      mode: fc.constantFrom(
        '503' as const,
        '404' as const,
        '401' as const,
        '400idx' as const,
        '413' as const,
        'lost' as const
      ),
    }),
    weight: 1,
  },
  { arbitrary: fc.constant({ t: 'restore' } as const), weight: 1 },
  { arbitrary: fc.constant({ t: 'sweep' } as const), weight: 1 },
  {
    arbitrary: fc.record({ t: fc.constant('endAndSweep' as const), i: fc.nat({ max: 7 }) }),
    weight: 2,
  }
)

interface SessionsRow {
  id: string
  channel_id: string | null
  user_id: string | null
  thread_id: string | null
  title: string | null
  started_at: number
  last_activity_at: number | null
  turn_count: number
  message_count: number
  state: string
  active_task_id: string | null
}

describe('session catalog publisher property', () => {
  let h: CatalogHarness | undefined
  let publisher: SessionCatalogPublisher | undefined

  afterEach(async () => {
    await publisher?.stop()
    await h?.shutdown()
    h = undefined
  })

  it('at rest control-api holds the projection of every rpc session, whatever the answer timing', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(actionArb, { minLength: 1, maxLength: 30 }),
        async (s, actions) => {
          await publisher?.stop()
          await h?.shutdown()
          const harness = catalogHarness({ cacheSize: 64 })
          h = harness
          const model = new ControlApiModel(HOST)
          const net = fakeCatalogFetch(model)
          net.beforeRespond = () => s.schedule(Promise.resolve(), 'catalog answer')
          const p = new SessionCatalogPublisher({
            hostRef: HOST,
            gatewayBaseUrl: 'https://gateway.example',
            runOp: op => harness.handle.persistQueue.enqueueSync(op),
            getAccessToken: () => 'runtime-access',
            refreshOnUnauthorized: async () => undefined,
            redactTitle: title => title,
            fetchImpl: net.fetch,
          })
          publisher = p
          const sessions: Array<{ conv: Conversation; key: string; gone: boolean }> = []
          let rejections = 0
          const opened = new Set<string>()
          const cycles: Array<Promise<void>> = []
          // Per key and epoch, the versions the model applied, in order (S2).
          const applied = new Map<string, number[]>()
          const record = () => {
            for (const [key, row] of model.rows) {
              const id = `${key}@${row.epoch}`
              const seen = applied.get(id) ?? []
              if (seen.at(-1) !== row.version) applied.set(id, [...seen, row.version])
            }
          }
          let task = 0

          for (const action of actions) {
            const target =
              'i' in action ? sessions[action.i % Math.max(sessions.length, 1)] : undefined
            const conv = target && !target.gone ? target.conv : undefined
            switch (action.t) {
              case 'open': {
                const user = action.user === 0 ? USER_A : USER_B
                const id = `${user}:${action.chat}`
                if (opened.has(id)) break
                opened.add(id)
                sessions.push({
                  ...(await openRpcSession(harness, user, `chat-${action.chat}`)),
                  gone: false,
                })
                break
              }
              case 'start':
                if (conv?.state === ConversationState.Idle)
                  await harness.manager.startTurn(conv, 'go', `task-${(task += 1)}`, null, 'Auto')
                break
              case 'complete':
                if (conv?.state === ConversationState.Processing)
                  await harness.manager.completeTurn(conv, 'ok')
                break
              case 'suspend':
                if (conv?.state === ConversationState.Processing)
                  await harness.manager.suspendForApproval(conv, approvalFor(`req-${(task += 1)}`))
                break
              case 'approve':
                if (conv?.state === ConversationState.AwaitingApproval)
                  await harness.manager.approve(conv, false, conv.user_id)
                break
              case 'cancel':
                // Cancel while awaiting stamps ended_at: the session becomes sweepable.
                if (conv?.state === ConversationState.AwaitingApproval)
                  await harness.manager.clearPendingApproval(target!.key)
                break
              case 'endAndSweep':
                // The only way a desktop session ends: cancelled while awaiting.
                if (conv?.state === ConversationState.Idle) {
                  await harness.manager.startTurn(conv, 'go', `task-${(task += 1)}`)
                  await harness.manager.suspendForApproval(conv, approvalFor(`req-${(task += 1)}`))
                  await harness.manager.clearPendingApproval(target!.key)
                }
              // falls through
              case 'sweep': {
                await harness.handle.persistQueue.enqueueSync({
                  kind: 'sweep_expired',
                  nowEpoch: Date.now() / 1000 + 30 * 24 * 3600,
                  ttlSeconds: 1,
                })
                const ids = new Set(
                  (
                    harness.db.prepare('SELECT id FROM sessions').all() as Array<{ id: string }>
                  ).map(r => r.id)
                )
                for (const entry of sessions) if (!ids.has(entry.conv.id)) entry.gone = true
                break
              }
              case 'rename':
                if (conv) harness.manager.setTitle(conv, action.title)
                break
              case 'cycle':
                cycles.push(p.flushNow({ timeoutMs: 600_000 }))
                break
              case 'fail':
                if (action.mode === '400idx' || action.mode === '413') rejections += 1
                net.responders.push(body => {
                  switch (action.mode) {
                    case 'lost':
                      model.handle(body)
                      return 'network'
                    case '400idx':
                      return {
                        status: 400,
                        body: buildInvalidBatchError({ eventIndex: 0, reason: 'skew' }),
                      }
                    case '413':
                      return {
                        status: 413,
                        body: buildInvalidBatchError({ reason: 'body_too_large' }),
                      }
                    default:
                      return { status: Number(action.mode), body: {} }
                  }
                })
                break
              case 'restore': {
                // control-api is ahead of this database (backup restored over a
                // newer state.db): it follows a higher seq of the same db id.
                const meta = await harness.handle.persistQueue.enqueueSync<CatalogMetaSnapshot>({
                  kind: 'catalog_meta_read',
                })
                const epoch = parseHostEpoch(meta.hostEpoch)
                if (epoch.ok) model.adopt(epoch.dbId, epoch.epochSeqNumber + 2)
                break
              }
            }
            await harness.handle.persistQueue.drain()
            record()
          }

          // A bisection or a resend schedules its next answer only after the
          // previous one ran, so keep releasing until every cycle settled.
          let settled = false
          void Promise.all(cycles).then(() => {
            settled = true
          })
          for (let i = 0; i < 1_000 && !settled; i += 1) {
            await s.waitAll()
            await new Promise(resolve => setImmediate(resolve))
          }
          expect(settled).toBe(true)
          record()

          // Rest: control-api healthy, answers immediate, outbox drained.
          net.beforeRespond = undefined
          net.responders.length = 0
          for (let i = 0; i < 30; i += 1) {
            const batch = await harness.handle.persistQueue.enqueueSync<CatalogOutboxBatch>({
              kind: 'catalog_outbox_batch',
              limit: 100,
            })
            if (batch.rows.length === 0) break
            await p.flushNow({ timeoutMs: 600_000 })
            record()
          }

          expect(
            (
              harness.db
                .prepare(
                  'SELECT COUNT(*) AS n FROM session_catalog_outbox WHERE quarantined_at IS NULL'
                )
                .get() as { n: number }
            ).n
          ).toBe(0)
          const quarantined = new Set(
            (
              harness.db
                .prepare(
                  'SELECT session_id FROM session_catalog_outbox WHERE quarantined_at IS NOT NULL'
                )
                .all() as Array<{ session_id: string }>
            ).map(r => r.session_id)
          )
          expect(quarantined.size).toBeLessThanOrEqual(rejections)
          expect(net.maxConcurrent).toBeLessThanOrEqual(1)
          for (const body of net.bodies) {
            const versions = bodyVersions(body)
            expect(versions).toEqual([...versions].sort((a, b) => a - b))
          }
          for (const versions of applied.values()) {
            for (let i = 1; i < versions.length; i += 1) {
              expect(versions[i]!).toBeGreaterThan(versions[i - 1]!)
            }
          }

          const rows = harness.db
            .prepare("SELECT * FROM sessions WHERE channel_type = 'rpc'")
            .all() as SessionsRow[]
          const pending = new Set(
            (
              harness.db
                .prepare('SELECT DISTINCT session_id FROM pending_approvals')
                .all() as Array<{
                session_id: string
              }>
            ).map(r => r.session_id)
          )
          for (const entry of sessions) {
            if (!entry.gone || quarantined.has(entry.conv.id)) continue
            const user = entry.key.split(':')[0]
            const chat = entry.key.split(':').slice(3).join(':')
            expect(model.rows.get(`${user}:${chat}`)?.deleted).toBe(true)
          }
          for (const row of rows) {
            if (quarantined.has(row.id)) continue
            const held = model.rows.get(`${row.user_id}:${row.thread_id}`)
            expect(held?.deleted).toBe(false)
            expect(held?.event).toMatchObject({
              hostRef: row.channel_id,
              title: row.title ? row.title : null,
              startedAtMs: Math.round(row.started_at * 1000),
              lastActivityAtMs: Math.round((row.last_activity_at ?? row.started_at) * 1000),
              turnCount: row.turn_count,
              messageCount: row.message_count,
              state: row.state,
              activeTaskId: row.active_task_id ? row.active_task_id : null,
              pendingApproval: row.state === 'awaiting_approval' && pending.has(row.id),
            })
          }
        }
      ),
      { numRuns: 150 }
    )
  }, 180_000)
})

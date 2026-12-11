/**
 * Property oracle for the outbox: random sequences of real session
 * events (manager over the SQLite store, plus the retention sweep) interleaved
 * with a reference publisher that reads a batch, lets writes land while the
 * "POST" is in flight, and then applies it to a trivial control-api model and
 * acks. At rest (batches drained) the model must equal a projection computed
 * here, independently of the SQL one, straight from `sessions`.
 *
 * Invariants: V1 (model = projection of every live rpc session), S1 (nothing
 * from a non-rpc session), S2 (the model never applies an older version over a
 * newer one), S3 (an ack never removes a version it did not send) and K1 (one
 * outbox row per session at most).
 *
 * V2 (a swept session is gone from the model) is not checked: nothing
 * reachable removes an rpc session (a cancel leaves no end stamp and the end
 * op refuses rpc sessions). Every sweep checks instead that it keeps every
 * session, a cancelled one included: no session here ever ends.
 */
import { afterEach, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { validateCatalogEvent } from '@clerum/session-catalog-contract'
import { type Conversation, ConversationState } from '../../core/types'
import type { CatalogOutboxBatch } from '../../db/worker/protocol'
import { catalogEventFromOutboxRow } from '../outboxEvent'
import {
  type CatalogHarness,
  HOST,
  type PendingConnectView,
  USER_A,
  USER_B,
  approvalFor,
  catalogHarness,
  connectApprovalFor,
  liveHotPendingConnects,
  openChannelSession,
  openRpcSession,
} from './catalogTestHelpers'

type Action =
  | { t: 'open'; user: 0 | 1; chat: number; rpc: boolean }
  | {
      t:
        | 'start'
        | 'complete'
        | 'fail'
        | 'tool'
        | 'suspend'
        | 'suspendConnect'
        | 'approve'
        | 'deny'
        | 'cancel'
        | 'cancelAndSweep'
      i: number
    }
  | { t: 'rename'; i: number; title: string }
  | { t: 'read' }
  | { t: 'ack' }
  | { t: 'sweep' }

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  fc.record({
    t: fc.constant('open' as const),
    user: fc.constantFrom(0 as const, 1 as const),
    chat: fc.integer({ min: 0, max: 3 }),
    rpc: fc.boolean(),
  }),
  fc.record({
    t: fc.constantFrom(
      'start' as const,
      'complete' as const,
      'fail' as const,
      'tool' as const,
      'suspend' as const,
      'suspendConnect' as const,
      'approve' as const,
      'deny' as const,
      'cancel' as const,
      'cancelAndSweep' as const
    ),
    i: fc.nat({ max: 7 }),
  }),
  fc.record({
    t: fc.constant('rename' as const),
    i: fc.nat({ max: 7 }),
    title: fc.constantFrom('', 'T', 'Plan'),
  }),
  fc.constant({ t: 'read' } as const),
  fc.constant({ t: 'ack' } as const),
  fc.constant({ t: 'sweep' } as const)
)

type ModelEntry = { version: number; deleted: boolean; fields: Record<string, unknown> }

interface SessionsRow {
  id: string
  session_key: string
  channel_type: string | null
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

/**
 * Reference projection, written from the field list of the contract, not from
 * the SQL. `pendingConnect` is what the live host presents for the session.
 */
function expectedFields(
  row: SessionsRow,
  pending: boolean,
  presentedConnect: PendingConnectView
): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    hostRef: row.channel_id,
    userId: row.user_id,
    chatId: row.thread_id,
    startedAt: Math.round(row.started_at * 1000),
    lastActivityAt: Math.round((row.last_activity_at ?? row.started_at) * 1000),
    turnCount: row.turn_count,
    messageCount: row.message_count,
    state: row.state,
    activeTaskId: row.active_task_id ? row.active_task_id : null,
    pendingApproval: row.state === 'awaiting_approval' && pending,
    pendingConnect: presentedConnect,
  }
  if (row.title) fields.title = row.title
  return fields
}

describe('session catalog outbox property', () => {
  let h: CatalogHarness | undefined

  afterEach(async () => {
    await h?.shutdown()
    h = undefined
  })

  it('at rest the control-api model equals the projection of every live rpc session', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(actionArb, { minLength: 1, maxLength: 40 }), async actions => {
        await h?.shutdown()
        const harness = catalogHarness({ cacheSize: 64 })
        h = harness
        const db = harness.db
        const sessions: Array<{ conv: Conversation; key: string; rpc: boolean }> = []
        const opened = new Map<string, number>()
        const model = new Map<string, ModelEntry>()
        let inFlight: CatalogOutboxBatch | undefined
        let task = 0

        const apply = (batch: CatalogOutboxBatch) => {
          for (const row of batch.rows) {
            const event = catalogEventFromOutboxRow(row)
            const valid = validateCatalogEvent(event)
            if (!valid.ok) throw new Error(`emitted an invalid event: ${valid.reason}`)
            const current = model.get(row.sessionId)
            // control-api applies only a strictly newer version (S2).
            if (current && current.version >= row.version) continue
            model.set(row.sessionId, {
              version: row.version,
              deleted: row.kind === 'delete',
              fields: event.fields,
            })
          }
        }
        const ack = async (batch: CatalogOutboxBatch) => {
          const sent = new Map(batch.rows.map(r => [r.sessionId, r.version]))
          const before = db
            .prepare('SELECT session_id, version FROM session_catalog_outbox')
            .all() as Array<{ session_id: string; version: number }>
          await harness.handle.persistQueue.enqueueSync({
            kind: 'catalog_outbox_ack',
            pairs: batch.rows.map(r => ({ sessionId: r.sessionId, version: r.version })),
          })
          const after = new Set(
            (
              db.prepare('SELECT session_id FROM session_catalog_outbox').all() as Array<{
                session_id: string
              }>
            ).map(r => r.session_id)
          )
          // S3: a row whose version was not sent survives the ack.
          for (const row of before) {
            const sentVersion = sent.get(row.session_id)
            if (sentVersion === undefined || row.version > sentVersion) {
              expect(after.has(row.session_id)).toBe(true)
            }
          }
        }

        for (const action of actions) {
          const target =
            'i' in action ? sessions[action.i % Math.max(sessions.length, 1)] : undefined
          const conv = target?.conv
          switch (action.t) {
            case 'open': {
              const user = action.user === 0 ? USER_A : USER_B
              const id = `${action.rpc ? 'rpc' : 'slack'}:${user}:${action.chat}`
              if (opened.has(id)) break
              opened.set(id, sessions.length)
              const s = action.rpc
                ? await openRpcSession(harness, user, `chat-${action.chat}`)
                : await openChannelSession(harness, user, 'slack', 'T01', `C${action.chat}`)
              sessions.push({ ...s, rpc: action.rpc })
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
            case 'fail':
              if (conv?.state === ConversationState.Processing) await harness.manager.failTurn(conv)
              break
            case 'tool':
              if (conv?.state === ConversationState.Processing)
                harness.manager.recordToolCall(conv, {
                  name: 'shell_exec',
                  parameters: {},
                  result: 'r',
                })
              break
            case 'suspend':
              if (conv?.state === ConversationState.Processing)
                await harness.manager.suspendForApproval(conv, approvalFor(`req-${(task += 1)}`))
              break
            case 'suspendConnect':
              if (conv?.state === ConversationState.Processing)
                await harness.manager.suspendForApproval(
                  conv,
                  connectApprovalFor(action.i % 2 === 0 ? 'github' : 'jira')
                )
              break
            case 'approve':
              if (conv?.state === ConversationState.AwaitingApproval)
                await harness.manager.approve(conv, false, conv.user_id)
              break
            case 'deny':
              if (conv?.state === ConversationState.AwaitingApproval)
                await harness.manager.deny(conv, { userId: conv.user_id })
              break
            case 'cancel':
              if (conv?.state === ConversationState.AwaitingApproval)
                await harness.manager.clearPendingApproval(target!.key)
              break
            case 'rename':
              if (conv) harness.manager.setTitle(conv, action.title)
              break
            case 'read':
              if (!inFlight)
                inFlight = await harness.handle.persistQueue.enqueueSync<CatalogOutboxBatch>({
                  kind: 'catalog_outbox_batch',
                  limit: 3,
                })
              break
            case 'ack':
              if (inFlight) {
                apply(inFlight)
                await ack(inFlight)
                inFlight = undefined
              }
              break
            case 'cancelAndSweep':
              // A cancelled session is live: the sweep below must keep it.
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
                (db.prepare('SELECT id FROM sessions').all() as Array<{ id: string }>).map(
                  r => r.id
                )
              )
              for (const s of sessions) {
                expect(ids.has(s.conv.id), 'a sweep removed a session').toBe(true)
              }
              break
            }
          }
          await harness.handle.persistQueue.drain()
        }

        // Rest: finish the in-flight batch, then drain the outbox.
        if (inFlight) {
          apply(inFlight)
          await ack(inFlight)
        }
        for (;;) {
          const batch = await harness.handle.persistQueue.enqueueSync<CatalogOutboxBatch>({
            kind: 'catalog_outbox_batch',
            limit: 100,
          })
          if (batch.rows.length === 0) break
          apply(batch)
          await ack(batch)
        }

        const rows = db.prepare('SELECT * FROM sessions').all() as SessionsRow[]
        const pending = new Set(
          (
            db.prepare('SELECT DISTINCT session_id FROM pending_approvals').all() as Array<{
              session_id: string
            }>
          ).map(r => r.session_id)
        )
        // What the live host presents (hot list view, see liveHotPendingConnects);
        // server names are short,
        // so the contract bound never applies.
        const presented = await liveHotPendingConnects(harness, [USER_A, USER_B])
        const rpcIds = new Set(sessions.filter(s => s.rpc).map(s => s.conv.id))

        // S1: the model never saw a non-rpc session.
        for (const id of model.keys()) expect(rpcIds.has(id)).toBe(true)
        // V1: every live rpc session is in the model with its current projection.
        for (const row of rows) {
          if (!rpcIds.has(row.id)) continue
          expect(row.channel_id).toBe(HOST)
          const entry = model.get(row.id)
          expect(entry?.deleted).toBe(false)
          expect(entry?.fields).toEqual(
            expectedFields(row, pending.has(row.id), presented.get(row.session_key) ?? null)
          )
        }
        // K1: at most one outbox row per session, and the outbox is empty at rest.
        expect(
          (db.prepare('SELECT COUNT(*) AS n FROM session_catalog_outbox').get() as { n: number }).n
        ).toBe(0)
        expect(model.size).toBeLessThanOrEqual(rpcIds.size)
      }),
      { numRuns: 60 }
    )
  }, 120_000)
})

// P-1 oracle of the session catalog (A6): random sequences of Host, HCC and
// desktop events run against the real ingest, rebuild, read and hide services
// on a real PostgreSQL, observed through the C7 read (T4).
//
// Two oracles, of different strength:
// - A reference model that applies the spec's catalog rules (epoch, R, "no
//   row", R', swap, purge, rebuild lifecycle, hidden cap) as plain maps, one
//   step per transaction. It is not independent of the service: it encodes
//   the same rules a second time, so it catches an implementation that
//   departs from the spec, not a rule that is wrong in both.
// - The simulated Hosts' own state, which knows nothing of those rules. Each
//   time a Host is settled (outbox empty, nothing held, needs_rebuild false,
//   no restore or new state.db since its last completed swap), C7 must list
//   exactly the sessions that Host holds (S4, S5). Each run also ends with a
//   flush and a completed rebuild, after which C7 must equal every Host (S6).
//
// Two requests of a parallel command interleave for real: the first one is
// paused right after it reads the Host row and the second one starts; when
// the Host row already exists it must block on that lock. Steps that run after
// a commit (the wake and the result annotation) are released in an order
// fc.scheduler picks. The outcome must equal some interleaving of the two
// operations' model steps (linearizability), on replies, stored state, wakes
// and annotation patches; those patches are compared as a multiset, so L3's
// "last value" is asserted only after a sequential HCC status read.
//
// Runs: SESSION_CATALOG_MODEL_RUNS (default 40), up to MAX_COMMANDS commands
// each, about 30 s on a local PostgreSQL.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { randomBytes, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { Pool, type PoolClient } from 'pg'
import type request from 'supertest'
import {
  type CatalogEventV1,
  type CatalogSessionInput,
  MAX_REBUILD_ROWS,
  type PendingConnectV1,
  type RebuildError,
  type RebuildStatus,
  type SessionCatalogDbRow,
  type SessionCatalogItemV1,
  buildBindingMismatchError,
  buildIngestResponse,
  buildInvalidBatchError,
  buildRebuildEndResponse,
  buildRebuildNotActiveError,
  buildRebuildPoll,
  buildRebuildRegisterResponse,
  buildRebuildStartResponse,
  buildRebuildStatusResponse,
  buildSessionCatalogPage,
  buildStaleEpochError,
  buildUnknownNonceError,
  formatRebuildResultAnnotation,
  parseIngestBatch,
  parseRebuildPhase,
  parseRebuildResultAnnotation,
  parseSessionCatalogPage,
  serializeCatalogEvent,
  serializeCatalogRow,
  serializeRebuildPhase,
} from '@clerum/session-catalog-contract'
import { initDb } from '../src/db.js'
import {
  MAX_HIDDEN_SESSIONS_PER_USER,
  hideSessionCatalogItems,
} from '../src/services/sessionCatalog/readService.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { readAll } from './helpers/sessionCatalogRead.js'
import {
  SessionCatalogDatabase,
  databaseUrl,
  dbId as newDbId,
  quoteIdent,
} from './helpers/sessionCatalogRealPostgres.js'
import { RebuildHarness } from './helpers/sessionCatalogRebuildHarness.js'
import './realPostgres.requirement.js'
import { waitForDatabaseConnectionsToClose } from './realPostgresCleanup.ts'

// The limiter's Postgres counter runs on its own pool, outside this suite's
// database; here it lets every request through.
vi.mock('../src/services/rateLimiterService.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/rateLimiterService.js')>()),
  checkAndIncrement: vi.fn(async () => ({
    allowed: true,
    remaining: 99,
    resetMs: Date.now() + 60_000,
    windowStartMs: Date.now(),
    count: 1,
    backendAvailable: true,
  })),
}))

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const RUNS = Number(process.env.SESSION_CATALOG_MODEL_RUNS ?? 40)
const MAX_COMMANDS = 80
// Long enough that no rebuild of a run expires by itself; Expire backdates
// registrations past it.
const TIMEOUT_MS = 10 * 60_000
const BACKDATE = `interval '20 minutes'`
const CHATS = ['c0', 'c1', 'c2'] as const
// The desktop may hide a session the catalog does not have yet.
const HIDE_CHATS = ['c0', 'c1', 'c2', 'c3'] as const
const BASE_MS = 1_700_000_000_000
const PAGE = { maxItems: MAX_REBUILD_ROWS } as const
// Coverage of the run (which replies and interleavings it actually reached),
// written to the file SESSION_CATALOG_MODEL_STATS names, to judge the run count.
const coverage = new Map<string, number>()
const REQUIRED_COVERAGE = [
  'host truth checked',
  'model: newer upsert clears a pendingConnect',
  'model: no row, already processed',
  'model: purge removes a tombstone',
  'model: snapshot row loses to a newer live row',
  'model: swap removes a row',
  'model: attempts exhausted',
  'model: stale start at the cap',
  'rows 409 stale_epoch',
]
function count(key: string): void {
  coverage.set(key, (coverage.get(key) ?? 0) + 1)
}

// ─── model ─────────────────────────────────────────────────────────────────

type Wake = 'active' | 'unknown' | 'throw'

type Fields = {
  title: string | null
  startedAtMs: number
  lastActivityAtMs: number
  turnCount: number
  messageCount: number
  state: string | null
  activeTaskId: string | null
  pendingApproval: boolean
  pendingConnect: PendingConnectV1 | null
}

type MRow = {
  epoch: string
  version: number
  deleted: boolean
  fields: Fields | null
  mark: string | null
}

type MMeta = {
  dbId: string | null
  seq: number | null
  lastApplied: number
  maxKnown: number
  needsRebuild: boolean
}

type MRebuild = {
  nonce: string
  status: RebuildStatus
  attempt: number
  snapEpoch: string | null
  snapVersion: number | null
  pages: number[]
  rowCount: number | null
  error: RebuildError | null
  expired: boolean
  order: number
}

type Server = {
  hosts: string[]
  meta: Record<string, MMeta>
  rows: Record<string, MRow>
  rebuilds: Record<string, MRebuild[]>
  /** `${user}|${host}|${chat}`, in insertion order. */
  hidden: string[]
  fillers: Record<string, number>
  users: string[]
  /** `${user}|${host}` */
  grants: string[]
  order: number
}

type Reply = { status: number; body?: unknown }
type Ctx = { patches: string[]; reply?: Reply; [k: string]: unknown }
type Step = (m: Server, ctx: Ctx) => void
type ModelOp = { steps: Step[]; reply: (ctx: Ctx) => Reply }

const rowKey = (h: string, u: string, c: string) => `${h}|${u}|${c}`

function splitEpoch(epoch: string): { dbId: string; seq: number } {
  const dot = epoch.lastIndexOf('.')
  return { dbId: epoch.slice(0, dot), seq: Number(epoch.slice(dot + 1)) }
}

function ensureMeta(m: Server, h: string): MMeta {
  m.meta[h] ??= { dbId: null, seq: null, lastApplied: 0, maxKnown: 0, needsRebuild: false }
  return m.meta[h]
}

function decide(meta: MMeta, epoch: string): 'adopt' | 'follow' | 'stale' {
  const { dbId, seq } = splitEpoch(epoch)
  if (meta.dbId === null || meta.seq === null || meta.dbId !== dbId) return 'adopt'
  if (seq === meta.seq) return 'follow'
  return seq > meta.seq ? 'adopt' : 'stale'
}

function adopt(meta: MMeta, epoch: string): void {
  const { dbId, seq } = splitEpoch(epoch)
  Object.assign(meta, { dbId, seq, lastApplied: 0, maxKnown: 0, needsRebuild: true })
}

const currentEpoch = (meta: MMeta) =>
  meta.dbId === null || meta.seq === null ? null : `${meta.dbId}.${meta.seq}`
const isActive = (s: RebuildStatus) => s === 'pending' || s === 'running'
const isTerminal = (s: RebuildStatus) => !isActive(s)

function annotationOf(r: MRebuild): string {
  return formatRebuildResultAnnotation({
    nonce: r.nonce,
    status: r.status as 'completed' | 'failed' | 'superseded',
    rowCount: r.rowCount,
    error: r.error,
  })
}

function finish(
  r: MRebuild,
  status: 'completed' | 'failed' | 'superseded',
  error: RebuildError | null,
  rowCount: number | null,
  ctx: Ctx | null
): void {
  Object.assign(r, { status, error, rowCount, expired: false })
  if (ctx) ctx.patches.push(annotationOf(r))
}

function latestOf(m: Server, h: string): MRebuild | undefined {
  const all = m.rebuilds[h] ?? []
  return all.find(r => isActive(r.status)) ?? [...all].sort((a, b) => b.order - a.order)[0]
}

const findRebuild = (m: Server, h: string, nonce: string) =>
  (m.rebuilds[h] ?? []).find(r => r.nonce === nonce)

const notActive = (r: MRebuild): Reply => ({
  status: 409,
  body: buildRebuildNotActiveError({ status: r.status, rebuildError: r.error }),
})
const staleEpoch = (meta: MMeta): Reply => ({
  status: 409,
  body: buildStaleEpochError(meta.seq!),
})

function fieldsOfParsed(e: {
  title: string | null
  startedAtMs: number
  lastActivityAtMs: number
  turnCount: number
  messageCount: number
  state: string | null
  activeTaskId: string | null
  pendingApproval: boolean
  pendingConnect: PendingConnectV1 | null
}): Fields {
  return {
    title: e.title,
    startedAtMs: e.startedAtMs,
    lastActivityAtMs: e.lastActivityAtMs,
    turnCount: e.turnCount,
    messageCount: e.messageCount,
    state: e.state,
    activeTaskId: e.activeTaskId,
    pendingApproval: e.pendingApproval,
    pendingConnect: e.pendingConnect,
  }
}

/** C3: one batch, one transaction under the Host lock. */
function ingestOp(h: string, body: { hostEpoch: string; events: CatalogEventV1[] }): ModelOp {
  const parsed = parseIngestBatch(body)
  if (!parsed.ok) {
    const rejected: Reply = {
      status: 400,
      body: buildInvalidBatchError({ eventIndex: parsed.eventIndex, reason: parsed.reason }),
    }
    return { steps: [], reply: () => rejected }
  }
  const foreign = parsed.batch.events.findIndex(e => e.hostRef !== h)
  if (foreign >= 0) {
    const rejected: Reply = { status: 403, body: buildBindingMismatchError(foreign) }
    return { steps: [], reply: () => rejected }
  }
  const { hostEpoch, events } = parsed.batch
  return {
    steps: [
      (m, ctx) => {
        const meta = ensureMeta(m, h)
        const decision = decide(meta, hostEpoch)
        if (decision === 'stale') {
          ctx.reply = staleEpoch(meta)
          return
        }
        if (decision === 'adopt') adopt(meta, hostEpoch)
        const processed = meta.lastApplied
        for (const e of events) {
          if (!m.users.includes(e.userId)) continue
          const key = rowKey(h, e.userId, e.chatId)
          const row = m.rows[key]
          if (!row) {
            if (e.version <= processed) {
              ctx.coverage = [
                ...((ctx.coverage as string[]) ?? []),
                'model: no row, already processed',
              ]
              continue
            }
            m.rows[key] = {
              epoch: hostEpoch,
              version: e.version,
              deleted: e.kind === 'delete',
              fields: e.kind === 'upsert' ? fieldsOfParsed(e) : null,
              mark: null,
            }
            continue
          }
          if (row.epoch !== hostEpoch || e.version > row.version) {
            row.epoch = hostEpoch
            row.version = e.version
            if (e.kind === 'upsert') {
              if (row.fields?.pendingConnect && !e.pendingConnect && !row.deleted) {
                ctx.coverage = [
                  ...((ctx.coverage as string[]) ?? []),
                  'model: newer upsert clears a pendingConnect',
                ]
              }
              row.fields = fieldsOfParsed(e)
              row.deleted = false
            } else {
              row.deleted = true
            }
          }
        }
        const maxV = events[events.length - 1].version
        meta.lastApplied = Math.max(meta.lastApplied, maxV)
        meta.maxKnown = Math.max(meta.maxKnown, maxV)
        ctx.reply = {
          status: 200,
          body: buildIngestResponse({
            appliedThroughVersion: maxV,
            lastAppliedVersion: Math.max(meta.lastApplied, meta.maxKnown),
          }),
        }
      },
    ],
    reply: ctx => ctx.reply!,
  }
}

/** The wake after a commit: an unknown Host fails a rebuild only while pending. */
function wakeStep(h: string, wake: Wake, nonceOf: (ctx: Ctx) => string | null): Step {
  return (m, ctx) => {
    const nonce = nonceOf(ctx)
    if (nonce === null) return
    ctx.wakes = ((ctx.wakes as number | undefined) ?? 0) + 1
    if (wake !== 'unknown') return
    const r = findRebuild(m, h, nonce)
    if (!r || r.status !== 'pending') return
    finish(r, 'failed', 'unknown_host', null, ctx)
    ctx.failed = true
  }
}

/** C5 HCC registration. */
function registerOp(h: string, nonce: string, wake: Wake): ModelOp {
  return {
    steps: [
      (m, ctx) => {
        ensureMeta(m, h)
        const existing = findRebuild(m, h, nonce)
        if (!existing) {
          const active = (m.rebuilds[h] ?? []).find(r => isActive(r.status))
          if (active) finish(active, 'superseded', 'superseded', null, ctx)
          m.order += 1
          ;(m.rebuilds[h] ??= []).push({
            nonce,
            status: 'pending',
            attempt: 0,
            snapEpoch: null,
            snapVersion: null,
            pages: [],
            rowCount: null,
            error: null,
            expired: false,
            order: m.order,
          })
        }
        const latest = latestOf(m, h)!
        ctx.created = !existing
        ctx.status = existing ? existing.status : 'pending'
        ctx.latest = { nonce: latest.nonce, status: latest.status }
      },
      wakeStep(h, wake, ctx => (ctx.status === 'pending' ? nonce : null)),
    ],
    reply: ctx => {
      let status = ctx.status as RebuildStatus
      let latest = ctx.latest as { nonce: string; status: RebuildStatus }
      if (ctx.failed) {
        status = 'failed'
        if (latest.nonce === nonce) latest = { nonce, status: 'failed' }
      }
      return {
        status: ctx.created ? 201 : 200,
        body: buildRebuildRegisterResponse({ status, latest }),
      }
    },
  }
}

function statusBody(r: MRebuild, needsRebuild: boolean): unknown {
  return normalizeStatusBody(
    buildRebuildStatusResponse({
      nonce: r.nonce,
      status: r.status,
      attempt: r.attempt,
      rowCount: r.rowCount,
      error: r.error,
      completedAt: isTerminal(r.status) ? new Date(0).toISOString() : null,
      needsRebuild,
    })
  )
}

/** C5 HCC status read of the latest rebuild. */
function statusOp(h: string, wake: Wake): ModelOp {
  return {
    steps: [
      (m, ctx) => {
        const meta = m.meta[h]
        const latest = meta ? latestOf(m, h) : undefined
        if (!meta || !latest) return
        if (latest.expired && isActive(latest.status)) {
          finish(latest, 'failed', 'timeout', null, null)
        }
        // A terminal latest is rewritten after the commit on every read.
        if (isTerminal(latest.status)) ctx.patches.push(annotationOf(latest))
        ctx.nonce = latest.nonce
        ctx.needsRebuild = meta.needsRebuild
        ctx.active = isActive(latest.status)
      },
      wakeStep(h, wake, ctx => (ctx.active ? (ctx.nonce as string) : null)),
    ],
    // statusOperation builds the 200 body from the rebuild the steps left.
    reply: () => ({ status: 404, body: buildUnknownNonceError() }),
  }
}

/** C5 Host poll. */
function pollOp(h: string): ModelOp {
  return {
    steps: [
      (m, ctx) => {
        const meta = m.meta[h]
        const active = meta ? (m.rebuilds[h] ?? []).find(r => isActive(r.status)) : undefined
        if (!meta || !active) return
        if (active.expired) {
          finish(active, 'failed', 'timeout', null, ctx)
          return
        }
        ctx.reply = {
          status: 200,
          body: buildRebuildPoll({
            nonce: active.nonce,
            attempt: active.attempt,
            currentEpoch: currentEpoch(meta),
          }),
        }
      },
    ],
    reply: ctx => ctx.reply ?? { status: 204 },
  }
}

type StartInput = { phase: 'start'; nonce: string; hostEpoch: string; snapshotVersion: number }
type RowsInput = {
  phase: 'rows'
  nonce: string
  attempt: number
  pageSeq: number
  rows: Array<{ userId: string; hostRef: string; chatId: string; version: number; fields: Fields }>
}
type EndInput = { phase: 'end'; nonce: string; attempt: number; pageCount: number }
type PhaseInput = StartInput | RowsInput | EndInput

/** C5 Host phases and the C6 swap, one transaction each. */
function phaseOp(h: string, input: PhaseInput): ModelOp {
  return {
    steps: [
      (m, ctx) => {
        const meta = m.meta[h]
        const r = meta ? findRebuild(m, h, input.nonce) : undefined
        if (!meta || !r) {
          ctx.reply = { status: 404, body: buildUnknownNonceError() }
          return
        }
        if (
          input.phase === 'end' &&
          r.attempt === input.attempt &&
          (r.status === 'completed' || (r.status === 'failed' && r.error === 'incomplete_pages'))
        ) {
          ctx.reply = {
            status: 200,
            body: buildRebuildEndResponse({
              status: r.status,
              rowCount: r.rowCount,
              error: r.error,
            }),
          }
          return
        }
        if (r.expired && isActive(r.status)) finish(r, 'failed', 'timeout', null, ctx)

        if (input.phase === 'start') {
          if (!isActive(r.status)) return void (ctx.reply = notActive(r))
          if (
            r.status === 'running' &&
            r.snapEpoch === input.hostEpoch &&
            r.snapVersion === input.snapshotVersion
          ) {
            ctx.reply = { status: 200, body: buildRebuildStartResponse({ attempt: r.attempt }) }
            return
          }
          // C5: the epoch is decided before the cap, so a start the epoch rule
          // rejects spends no attempt even at the cap (H55).
          const decision = decide(meta, input.hostEpoch)
          if (decision === 'stale') {
            if (r.attempt >= 3) {
              ctx.coverage = [
                ...((ctx.coverage as string[]) ?? []),
                'model: stale start at the cap',
              ]
            }
            return void (ctx.reply = staleEpoch(meta))
          }
          if (r.attempt >= 3) {
            ctx.coverage = [...((ctx.coverage as string[]) ?? []), 'model: attempts exhausted']
            finish(r, 'failed', 'attempts_exhausted', null, ctx)
            return void (ctx.reply = notActive(r))
          }
          if (decision === 'adopt') adopt(meta, input.hostEpoch)
          Object.assign(r, {
            attempt: r.attempt + 1,
            status: 'running',
            snapEpoch: input.hostEpoch,
            snapVersion: input.snapshotVersion,
            pages: [],
          })
          ctx.reply = { status: 200, body: buildRebuildStartResponse({ attempt: r.attempt }) }
          return
        }

        if (r.status !== 'running' || r.attempt !== input.attempt) {
          return void (ctx.reply = notActive(r))
        }
        if (r.snapEpoch !== currentEpoch(meta)) return void (ctx.reply = staleEpoch(meta))

        if (input.phase === 'rows') {
          const foreign = input.rows.findIndex(row => row.hostRef !== h)
          if (foreign >= 0) {
            finish(r, 'failed', 'invalid_page', null, ctx)
            ctx.reply = { status: 403, body: buildBindingMismatchError(foreign, PAGE) }
            return
          }
          const mark = `${r.nonce}:${r.attempt}`
          let maxAccepted: number | null = null
          for (const row of input.rows) {
            if (!m.users.includes(row.userId)) continue
            const key = rowKey(h, row.userId, row.chatId)
            const stored = m.rows[key]
            if (!stored || stored.epoch !== r.snapEpoch || row.version >= stored.version) {
              m.rows[key] = {
                epoch: r.snapEpoch!,
                version: row.version,
                deleted: false,
                fields: row.fields,
                mark,
              }
            } else {
              ctx.coverage = [
                ...((ctx.coverage as string[]) ?? []),
                'model: snapshot row loses to a newer live row',
              ]
              stored.mark = mark
            }
            maxAccepted = Math.max(maxAccepted ?? 0, row.version)
          }
          if (!r.pages.includes(input.pageSeq)) r.pages.push(input.pageSeq)
          if (maxAccepted !== null) meta.maxKnown = Math.max(meta.maxKnown, maxAccepted)
          ctx.reply = { status: 204 }
          return
        }

        const complete =
          r.pages.length === input.pageCount && r.pages.every(p => p >= 0 && p < input.pageCount)
        if (!complete) {
          finish(r, 'failed', 'incomplete_pages', null, ctx)
          ctx.reply = {
            status: 200,
            body: buildRebuildEndResponse({ status: 'failed', rowCount: null, error: r.error }),
          }
          return
        }
        const mark = `${r.nonce}:${r.attempt}`
        for (const [key, row] of Object.entries(m.rows)) {
          if (!key.startsWith(`${h}|`)) continue
          const swapped =
            row.mark !== mark && (row.epoch !== r.snapEpoch || row.version <= r.snapVersion!)
          const purged = row.deleted && row.epoch === r.snapEpoch && row.version <= meta.lastApplied
          if (swapped || purged) {
            ctx.coverage = [
              ...((ctx.coverage as string[]) ?? []),
              swapped ? 'model: swap removes a row' : 'model: purge removes a tombstone',
            ]
            delete m.rows[key]
          }
        }
        const rowCount = Object.entries(m.rows).filter(
          ([key, row]) => key.startsWith(`${h}|`) && row.mark === mark
        ).length
        meta.needsRebuild = false
        finish(r, 'completed', null, rowCount, ctx)
        ctx.reply = {
          status: 200,
          body: buildRebuildEndResponse({ status: 'completed', rowCount, error: null }),
        }
      },
    ],
    reply: ctx => ctx.reply!,
  }
}

/** C8 hide with the per-user cap. */
function hideOp(user: string, items: Array<{ agent: string; chatId: string }>): ModelOp {
  return {
    steps: [
      (m, ctx) => {
        const keyOf = (i: { agent: string; chatId: string }) => `${user}|${i.agent}|${i.chatId}`
        const mine = m.hidden.filter(k => k.startsWith(`${user}|`))
        const fits = new Set(items.map(keyOf).filter(k => mine.includes(k)))
        let room = MAX_HIDDEN_SESSIONS_PER_USER - (m.fillers[user] ?? 0) - mine.length
        for (const item of items) {
          const key = keyOf(item)
          if (fits.has(key) || room <= 0) continue
          fits.add(key)
          m.hidden.push(key)
          room -= 1
        }
        const overLimit = items.flatMap((item, index) => (fits.has(keyOf(item)) ? [] : [index]))
        ctx.reply = { status: 200, body: { hidden: items.length - overLimit.length, overLimit } }
      },
    ],
    reply: ctx => ctx.reply!,
  }
}

// ─── projection of the model and of the database ───────────────────────────

type Projection = {
  meta: Record<string, MMeta | null>
  rows: Array<{ key: string; epoch: string; version: number; deleted: boolean; fields?: unknown }>
  rebuilds: Record<string, unknown[]>
  hidden: string[]
}

function rawFields(f: Fields) {
  return {
    startedAtMs: f.startedAtMs,
    lastActivityAtMs: f.lastActivityAtMs,
    turnCount: f.turnCount,
    messageCount: f.messageCount,
    state: f.state,
    activeTaskId: f.activeTaskId,
    pendingApproval: f.pendingApproval,
    pendingConnect: f.pendingConnect,
  }
}

function project(m: Server): Projection {
  const rebuilds: Record<string, unknown[]> = {}
  for (const h of m.hosts) {
    rebuilds[h] = (m.rebuilds[h] ?? [])
      .map(r => ({
        nonce: r.nonce,
        status: r.status,
        attempt: r.attempt,
        snapEpoch: r.snapEpoch,
        snapVersion: r.snapVersion,
        pages: r.pages,
        rowCount: r.rowCount,
        error: r.error,
      }))
      .sort((a, b) => (a.nonce < b.nonce ? -1 : 1))
  }
  return {
    meta: Object.fromEntries(
      m.hosts.map(h => [
        h,
        m.meta[h]
          ? {
              dbId: m.meta[h].dbId,
              seq: m.meta[h].seq,
              lastApplied: m.meta[h].lastApplied,
              maxKnown: m.meta[h].maxKnown,
              needsRebuild: m.meta[h].needsRebuild,
            }
          : null,
      ])
    ),
    rows: Object.entries(m.rows)
      .map(([key, r]) => ({
        key,
        epoch: r.epoch,
        version: r.version,
        deleted: r.deleted,
        ...(r.deleted ? {} : { fields: rawFields(r.fields!) }),
      }))
      .sort((a, b) => (a.key < b.key ? -1 : 1)),
    rebuilds,
    hidden: [...m.hidden].sort(),
  }
}

async function projectDatabase(real: Real, m: Server): Promise<Projection> {
  const meta: Record<string, MMeta | null> = {}
  const rows: Projection['rows'] = []
  const rebuilds: Record<string, unknown[]> = {}
  for (const h of m.hosts) {
    const host = await real.db.host(h)
    meta[h] = host
      ? {
          dbId: host.currentDbId,
          seq: host.currentEpochSeq,
          lastApplied: host.lastAppliedVersion,
          maxKnown: host.maxKnownVersion,
          needsRebuild: host.needsRebuild,
        }
      : null
    for (const r of await real.db.rows(h)) {
      rows.push({
        key: rowKey(h, r.userId, r.chatId),
        epoch: r.hostEpoch,
        version: r.version,
        deleted: r.deleted,
        ...(r.deleted ? {} : { fields: rawFields({ ...r, title: null }) }),
      })
    }
    const result = await real.db.admin.query(
      `SELECT nonce, status, attempt, snapshot_epoch, snapshot_version::text, pages_received,
              row_count, error
         FROM session_catalog_rebuilds WHERE host_ref = $1 ORDER BY nonce`,
      [h]
    )
    rebuilds[h] = result.rows.map(r => ({
      nonce: r.nonce,
      status: r.status,
      attempt: r.attempt,
      snapEpoch: r.snapshot_epoch,
      snapVersion: r.snapshot_version === null ? null : Number(r.snapshot_version),
      pages: r.pages_received,
      rowCount: r.row_count,
      error: r.error,
    }))
  }
  const hidden = await real.db.admin.query(
    `SELECT user_id::text || '|' || host_ref || '|' || chat_id AS k
       FROM session_catalog_hidden WHERE user_id = ANY($1::uuid[]) AND host_ref = ANY($2::text[])`,
    [m.users, m.hosts]
  )
  return {
    meta,
    rows: rows.sort((a, b) => (a.key < b.key ? -1 : 1)),
    rebuilds,
    hidden: (hidden.rows as Array<{ k: string }>).map(r => r.k).sort(),
  }
}

/** What C7 lists for `user`, built by the contract's own page producer (T1). */
function c7Of(
  user: string,
  sessions: Array<{ hostRef: string; chatId: string; fields: Fields }>,
  m: Pick<Server, 'grants' | 'hidden'>
): SessionCatalogItemV1[] {
  const rows: SessionCatalogDbRow[] = sessions
    .filter(s => m.grants.includes(`${user}|${s.hostRef}`))
    .filter(s => !m.hidden.includes(`${user}|${s.hostRef}|${s.chatId}`))
    .map(s => ({
      hostRef: s.hostRef,
      chatId: s.chatId,
      title: s.fields.title,
      lastActivityAt: s.fields.lastActivityAtMs,
      turnCount: s.fields.turnCount,
      messageCount: s.fields.messageCount,
      state: s.fields.state,
      activeTaskId: s.fields.activeTaskId,
      pendingApproval: s.fields.pendingApproval,
      pendingConnect: s.fields.pendingConnect,
    }))
    .sort((a, b) => {
      const ta = a.lastActivityAt as number
      const tb = b.lastActivityAt as number
      if (ta !== tb) return tb - ta
      if (a.hostRef !== b.hostRef) return a.hostRef < b.hostRef ? -1 : 1
      return a.chatId < b.chatId ? -1 : a.chatId > b.chatId ? 1 : 0
    })
  const page = buildSessionCatalogPage(rows, {
    userId: user,
    teamId: null,
    agent: null,
    limit: Math.max(rows.length, 1),
  })
  const parsed = parseSessionCatalogPage(JSON.parse(JSON.stringify(page)))
  if (!parsed.ok) throw new Error(`model page does not parse: ${parsed.reason}`)
  return parsed.items
}

function modelSessions(m: Server, user: string) {
  return Object.entries(m.rows).flatMap(([key, row]) => {
    const [hostRef, u, chatId] = key.split('|')
    return u === user && !row.deleted ? [{ hostRef, chatId, fields: row.fields! }] : []
  })
}

// ─── simulated Hosts (the mcp-host side, `04`) ──────────────────────────────

type Batch = { hostEpoch: string; events: CatalogEventV1[] }
type Entry = { version: number; kind: 'upsert' | 'delete'; fields: Fields }
type Rebuilder = {
  nonce: string
  epoch: string
  snapshotVersion: number
  attempt: number | null
  pageCount: number
  sentPages: number[]
  /**
   * A page read at its W_p and not sent yet: live events committed after the
   * read and published before the send are what rule R' must order (H4-H6).
   */
  read: { pageSeq: number; rows: RowsInput['rows'] } | null
}
type HostSim = {
  ref: string
  dbId: string
  seq: number
  ver: number
  sessions: Record<string, { version: number; deleted: boolean; fields: Fields }>
  outbox: Record<string, Entry>
  held: Batch | null
  sent: Batch[]
  rb: Rebuilder | null
  oldRb: Rebuilder | null
  lastEnd: EndInput | null
  checkpoints: Array<Pick<HostSim, 'seq' | 'ver' | 'sessions' | 'outbox'>>
  nonces: string[]
  /** A restore or a new state.db since the last completed swap. */
  divergedSinceSwap: boolean
}

type World = {
  server: Server
  sims: HostSim[]
  u1: string
  u2: string
  ghost: string
  keys: Array<{ user: string; chat: string }>
}

type Real = {
  harness: RebuildHarness
  db: SessionCatalogDatabase
  runtime: Pool
  interleaver: Interleaver
  boundary: Boundary
  dbName: string
}

const localEpoch = (s: HostSim) => `${s.dbId}.${s.seq}`

function sessionInput(hostRef: string, user: string, chat: string, f: Fields): CatalogSessionInput {
  return {
    userId: user,
    hostRef,
    chatId: chat,
    title: f.title,
    startedAtMs: f.startedAtMs,
    lastActivityAtMs: f.lastActivityAtMs,
    turnCount: f.turnCount,
    messageCount: f.messageCount,
    state: f.state,
    activeTaskId: f.activeTaskId,
    pendingApproval: f.pendingApproval,
    pendingConnect: f.pendingConnect,
  }
}

function eventOf(sim: HostSim, key: string, entry: Entry): CatalogEventV1 {
  const [user, chat] = key.split('|')
  return serializeCatalogEvent({
    kind: entry.kind,
    version: entry.version,
    session: sessionInput(sim.ref, user, chat, entry.fields),
  })
}

function buildBatch(sim: HostSim, n: number): Batch | null {
  const entries = Object.entries(sim.outbox)
    .sort(([, a], [, b]) => a.version - b.version)
    .slice(0, Math.max(1, n))
  if (entries.length === 0) return null
  return { hostEpoch: localEpoch(sim), events: entries.map(([k, e]) => eventOf(sim, k, e)) }
}

// The publisher's reaction (`04` C4): ack only what the answer confirms, and
// jump the epoch when control-api shows the Host is behind.
function reactToIngest(sim: HostSim, batch: Batch, reply: Reply): void {
  const body = reply.body as { lastAppliedVersion?: number; currentEpochSeq?: number }
  if (reply.status === 200) {
    if (splitEpoch(batch.hostEpoch).dbId === sim.dbId) sim.sent.push(batch)
    if (body.lastAppliedVersion! > sim.ver) {
      count('host behind on a 200')
      if (batch.hostEpoch === localEpoch(sim)) sim.seq += 1
      return
    }
    for (const e of batch.events) {
      const key = e.sessionKey.split(':')
      const user = key[0]
      const chat = key.slice(3).join(':')
      const k = `${user}|${chat}`
      if (sim.outbox[k]?.version === e.version) delete sim.outbox[k]
    }
    return
  }
  if (reply.status === 409 && batch.hostEpoch === localEpoch(sim)) {
    count('host behind on a 409')
    sim.seq = Math.max(sim.seq + 1, body.currentEpochSeq! + 1)
  }
}

function fieldsFrom(seed: FieldSeed, version: number): Fields {
  return {
    title: [null, 'Plan', 'Título ñ', 'x'][seed.title],
    startedAtMs: BASE_MS,
    lastActivityAtMs: BASE_MS + seed.lastActivity * 1000,
    turnCount: version,
    messageCount: version * 2,
    state: [null, 'idle', 'running'][seed.state],
    activeTaskId: seed.task ? `task-${version}` : null,
    pendingApproval: seed.pending,
    // Only with a pending approval, and tied to the version, so a pair that
    // outlives the upsert that dropped it shows as a stale requestId.
    pendingConnect:
      seed.pending && seed.connect
        ? {
            mcpServerName: version % 2 === 0 ? 'github' : 'my__server',
            requestId: `req-${version}`,
          }
        : null,
  }
}

function pageRows(
  world: World,
  sim: HostSim,
  pageSeq: number,
  pageCount: number
): RowsInput['rows'] {
  return world.keys.flatMap((k, index) => {
    if (index % pageCount !== pageSeq) return []
    const s = sim.sessions[`${k.user}|${k.chat}`]
    if (!s || s.deleted) return []
    return [
      { userId: k.user, hostRef: sim.ref, chatId: k.chat, version: sim.ver, fields: s.fields },
    ]
  })
}

function phaseBody(input: PhaseInput): unknown {
  if (input.phase !== 'rows') return serializeRebuildPhase(input)
  return serializeRebuildPhase({
    phase: 'rows',
    nonce: input.nonce,
    attempt: input.attempt,
    pageSeq: input.pageSeq,
    rows: input.rows.map(r =>
      serializeCatalogRow(sessionInput(r.hostRef, r.userId, r.chatId, r.fields), r.version)
    ),
  })
}

// ─── the real side: pauses, boundary, replies ──────────────────────────────

// The read of the Host row that opens every catalog transaction. Matched
// without its FOR UPDATE so that a build without the lock still pauses here
// and the second request runs inside the window instead of the test hanging.
const HOST_LOCK = /SELECT current_db_id[\s\S]*FROM session_catalog_hosts WHERE host_ref = \$1/

/**
 * A pool whose next transaction, once armed, pauses right after it takes the
 * Host lock, so a second request genuinely waits on that lock.
 */
class Interleaver {
  readonly pool: Pool
  private armed = false
  private onPaused: (() => void) | null = null
  private gate: Promise<void> = Promise.resolve()
  private open: () => void = () => {}

  constructor(base: Pool) {
    this.pool = new Proxy(base, {
      get: (target, prop, receiver) => {
        if (prop === 'query') return target.query.bind(target)
        if (prop !== 'connect') return Reflect.get(target, prop, receiver)
        return async () => {
          const client = (await target.connect()) as PoolClient
          const original = client.query.bind(client)
          const patched = client as unknown as { query: unknown; release: unknown }
          patched.query = async (text: unknown, values?: unknown) => {
            const result = await original(text as string, values as unknown[])
            if (this.armed && typeof text === 'string' && HOST_LOCK.test(text)) {
              this.armed = false
              this.onPaused?.()
              await this.gate
            }
            return result
          }
          const originalRelease = client.release.bind(client)
          patched.release = (err?: Error | boolean) => {
            delete patched.query
            patched.release = originalRelease
            return originalRelease(err)
          }
          return client
        }
      },
    })
  }

  arm(): Promise<void> {
    this.armed = true
    this.gate = new Promise(resolve => (this.open = resolve))
    return new Promise(resolve => (this.onPaused = resolve))
  }

  release(): void {
    this.armed = false
    this.onPaused = null
    this.open()
  }
}

/** The Kubernetes side of the rebuild: wake answers and annotation patches. */
class Boundary {
  scheduler: fc.Scheduler | null = null
  wake: Wake = 'active'

  async hold(label: string): Promise<void> {
    if (this.scheduler) await this.scheduler.schedule(Promise.resolve(), label)
  }
}

function asReply(res: request.Response): Reply {
  if (res.status === 204) return { status: 204 }
  if (res.status >= 500) throw new Error(`server error ${res.status}: ${JSON.stringify(res.body)}`)
  return { status: res.status, body: res.body }
}

function normalizeStatusBody(body: unknown): unknown {
  const b = body as { completedAt?: string | null }
  return { ...b, completedAt: b.completedAt !== null && b.completedAt !== undefined }
}

type Operation = {
  label: string
  /** The Host whose annotations the operation may patch; null for a hide. */
  host: string | null
  model: ModelOp
  run: () => Promise<Reply>
  react?: (reply: Reply) => void
}

function ingestOperation(
  world: World,
  real: Real,
  h: number,
  batch: Batch,
  react: boolean
): Operation {
  const sim = world.sims[h]
  return {
    host: sim.ref,
    label: `ingest(${sim.ref.slice(-4)}, ${batch.hostEpoch.slice(-3)}, v${batch.events[0].version}..v${batch.events[batch.events.length - 1].version})`,
    model: ingestOp(sim.ref, batch),
    run: async () => {
      const res = await real.harness.ingest(sim.ref, batch.hostEpoch, batch.events)
      return res.status === 200
        ? { status: 200, body: res.body }
        : { status: res.status, body: res.body }
    },
    react: react ? reply => reactToIngest(sim, batch, reply) : undefined,
  }
}

function registerOperation(
  world: World,
  real: Real,
  h: number,
  nonce: string,
  wake: Wake
): Operation {
  const ref = world.sims[h].ref
  return {
    host: ref,
    label: `register(${ref.slice(-4)}, ${nonce}, ${wake})`,
    model: registerOp(ref, nonce, wake),
    run: async () => asReply(await real.harness.register(ref, nonce)),
  }
}

function statusOperation(world: World, real: Real, h: number, wake: Wake): Operation {
  const ref = world.sims[h].ref
  const base = statusOp(ref, wake)
  let modelRef: Server | null = null
  return {
    host: ref,
    label: `status(${ref.slice(-4)}, ${wake})`,
    model: {
      steps: [
        (m, ctx) => {
          base.steps[0](m, ctx)
          modelRef = m
          if (ctx.nonce !== undefined) {
            const r = findRebuild(m, ref, ctx.nonce as string)!
            ctx.snapshotView = { ...r }
          }
        },
        base.steps[1],
      ],
      reply: ctx => {
        if (ctx.nonce === undefined) return base.reply(ctx)
        const r = ctx.failed
          ? findRebuild(modelRef!, ref, ctx.nonce as string)!
          : (ctx.snapshotView as MRebuild)
        return { status: 200, body: statusBody(r, ctx.needsRebuild as boolean) }
      },
    },
    run: async () => {
      const reply = asReply(await real.harness.status(ref))
      return reply.status === 200 ? { ...reply, body: normalizeStatusBody(reply.body) } : reply
    },
  }
}

function pollOperation(world: World, real: Real, h: number): Operation {
  const ref = world.sims[h].ref
  return {
    host: ref,
    label: `poll(${ref.slice(-4)})`,
    model: pollOp(ref),
    run: async () => asReply(await real.harness.poll(ref)),
  }
}

function phaseOperation(world: World, real: Real, h: number, input: PhaseInput): Operation {
  const ref = world.sims[h].ref
  const body = phaseBody(input)
  const parsed = parseRebuildPhase(body)
  if (!parsed.ok) throw new Error(`the producer built an invalid phase: ${parsed.reason}`)
  const detail =
    input.phase === 'start'
      ? `${input.hostEpoch.slice(-3)} V${input.snapshotVersion}`
      : input.phase === 'rows'
        ? `a${input.attempt} p${input.pageSeq} n${input.rows.length}`
        : `a${input.attempt} P${input.pageCount}`
  return {
    host: ref,
    label: `${input.phase}(${ref.slice(-4)}, ${input.nonce}, ${detail})`,
    model: phaseOp(ref, input),
    run: async () => asReply(await real.harness.phase(ref, body)),
  }
}

function hideOperation(
  world: World,
  real: Real,
  user: string,
  items: Array<{ agent: string; chatId: string }>
): Operation {
  return {
    host: null,
    label: `hide(${user === world.u1 ? 'u1' : 'u2'}, ${items.map(i => `${i.agent.slice(-4)}/${i.chatId}`).join(',')})`,
    model: hideOp(user, items),
    run: async () => ({
      status: 200,
      body: await hideSessionCatalogItems(user, items, { pool: real.runtime }),
    }),
  }
}

// Every order of the operations' steps that keeps each operation's own order.
function interleavings(counts: number[]): Array<Array<[number, number]>> {
  const out: Array<Array<[number, number]>> = []
  const walk = (next: number[], acc: Array<[number, number]>) => {
    if (next.every((n, i) => n === counts[i])) return void out.push(acc)
    next.forEach((n, i) => {
      if (n < counts[i]) {
        const copy = [...next]
        copy[i] += 1
        walk(copy, [...acc, [i, n]])
      }
    })
  }
  walk(
    counts.map(() => 0),
    []
  )
  return out
}

async function waitForLockWaiter(real: Real, settled: () => boolean): Promise<boolean> {
  for (let i = 0; i < 400; i += 1) {
    if (settled()) return false
    const r = await real.db.admin.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'`,
      [real.dbName]
    )
    if ((r.rows[0] as { n: number }).n > 0) return true
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return false
}

// Releases after-commit steps (wake, annotation) only once nothing else is
// moving, so fc.scheduler genuinely chooses between the two requests' steps.
async function drive(s: fc.Scheduler, all: Promise<unknown>): Promise<void> {
  let done = false
  void all.finally(() => (done = true))
  let last = -1
  let stable = 0
  while (!done) {
    await new Promise(resolve => setTimeout(resolve, 4))
    const count = s.count()
    if (count > 0 && count === last) {
      stable += 1
      if (stable >= 3) {
        await s.waitOne()
        stable = 0
        last = -1
        continue
      }
    } else {
      stable = 0
    }
    last = count
  }
}

type Mode = 'single' | 'interleaved' | 'concurrent'

/**
 * Runs the operations on the real side, then accepts the result only if some
 * interleaving of their model steps gives the same replies, the same stored
 * state and the same annotation patches.
 */
async function execute(
  world: World,
  real: Real,
  ops: Operation[],
  mode: Mode,
  s: fc.Scheduler | null
): Promise<Reply[]> {
  const patchesBefore = real.harness.gateway.patches.length
  const wakesBefore = real.harness.wake.calls.length
  // Both requests take the lock of an existing Host row: the second one must
  // wait for it, and the first one is then first in every accepted order.
  const mustBlock =
    mode === 'interleaved' &&
    ops.every(op => op.host !== null && op.model.steps.length > 0) &&
    world.server.meta[ops[0].host!] !== undefined
  let replies: Reply[]
  let blocked: boolean | null = null
  if (mode === 'single') {
    replies = [await ops[0].run()]
  } else {
    real.boundary.scheduler = s
    try {
      if (mode === 'interleaved') {
        const paused = real.interleaver.arm()
        let aSettled = false
        let bSettled = false
        const a = ops[0].run().finally(() => (aSettled = true))
        await Promise.race([paused, a.catch(() => undefined)])
        const b = ops[1].run().finally(() => (bSettled = true))
        if (!aSettled) blocked = await waitForLockWaiter(real, () => bSettled)
        real.interleaver.release()
        const all = Promise.allSettled([a, b])
        await drive(s!, all)
        replies = await Promise.all([a, b])
      } else {
        const all = Promise.all(ops.map(op => op.run()))
        await drive(
          s!,
          all.catch(() => undefined)
        )
        replies = await all
      }
    } finally {
      real.interleaver.release()
      real.boundary.scheduler = null
    }
  }
  const patches = real.harness.gateway.patches
    .slice(patchesBefore)
    .map(p => `${p.hostRef} ${p.value}`)
    .sort()
  for (const p of real.harness.gateway.patches.slice(patchesBefore)) {
    if (!parseRebuildResultAnnotation(p.value).ok) {
      throw new Error(`L3: a non-terminal annotation was written: ${p.value}`)
    }
  }
  if (mustBlock && blocked !== true) {
    throw new Error(
      `H1/H19: [${ops.map(o => o.label).join(' ∥ ')}] the second request did not wait on the Host lock`
    )
  }
  const wakes = real.harness.wake.calls.length - wakesBefore
  const stored = await projectDatabase(real, world.server)

  let firstMismatch: unknown = null
  for (const order of interleavings(ops.map(op => op.model.steps.length))) {
    if (blocked === true && order[0][0] !== 0) continue
    const m = structuredClone(world.server)
    const ctxs: Ctx[] = ops.map(() => ({ patches: [] }))
    for (const [i, step] of order) ops[i].model.steps[step](m, ctxs[i])
    const expected = ops.map((op, i) => op.model.reply(ctxs[i]))
    const expectedPatches = ops
      .flatMap((op, i) => ctxs[i].patches.map(v => `${op.host} ${v}`))
      .sort()
    const projection = project(m)
    // K2: one wake per registration or HCC read that finds the rebuild active.
    const expectedWakes = ctxs.reduce((n, ctx) => n + ((ctx.wakes as number | undefined) ?? 0), 0)
    if (
      expectedWakes === wakes &&
      isDeepStrictEqual(expected, replies) &&
      isDeepStrictEqual(projection, stored) &&
      isDeepStrictEqual(expectedPatches, patches)
    ) {
      world.server = m
      for (const [i, op] of ops.entries()) {
        op.react?.(replies[i])
        const error = replies[i].body as { error?: string; status?: string } | undefined
        count(
          `${op.label.split('(')[0]} ${replies[i].status}${error?.error ? ` ${error.error}` : ''}${error?.status ? ` ${error.status}` : ''}`
        )
      }
      if (mode !== 'single')
        count(
          `${mode}${blocked === null ? '' : blocked ? ' waited' : ' no-wait'} order=${order.map(([i]) => i).join('')} ${ops.map(o => o.label.split('(')[0]).join('|')}`
        )
      for (let i = 0; i < patches.length; i++) count('patch')
      for (const ctx of ctxs) for (const k of (ctx.coverage as string[] | undefined) ?? []) count(k)
      return replies
    }
    firstMismatch ??= {
      order,
      expectedWakes,
      wakes,
      expected,
      replies,
      expectedPatches,
      patches,
      ...diffProjection(projection, stored),
    }
  }
  throw new Error(
    `no interleaving of [${ops.map(o => o.label).join(' ∥ ')}] (${mode}${blocked === null ? '' : blocked ? ', B waited on the Host lock' : ', B did not wait'}) explains the result:\n${JSON.stringify(firstMismatch, null, 1)}`
  )
}

function diffProjection(expected: Projection, stored: Projection) {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(expected) as Array<keyof Projection>) {
    if (!isDeepStrictEqual(expected[key], stored[key])) {
      out[`model.${key}`] = expected[key]
      out[`db.${key}`] = stored[key]
    }
  }
  return out
}

function hostSessions(sim: HostSim, user: string) {
  return Object.entries(sim.sessions).flatMap(([key, s]) => {
    const [u, chatId] = key.split('|')
    return u === user && !s.deleted ? [{ hostRef: sim.ref, chatId, fields: s.fields }] : []
  })
}

/**
 * S4/S5 against the Host, not the model: once a Host has nothing in flight
 * and no lost line to clean (needs_rebuild false, read from the database), C7
 * lists exactly what it holds. After a restore or a new state.db the rows of
 * the earlier line stay until the next completed swap even without
 * needs_rebuild (H44 and the declared rows of an earlier epoch), so that Host
 * is skipped until then.
 */
async function checkHostTruth(world: World, real: Real, label: string): Promise<void> {
  for (const sim of world.sims) {
    if (Object.keys(sim.outbox).length > 0 || sim.held || sim.divergedSinceSwap) continue
    const host = await real.db.host(sim.ref)
    if (host?.needsRebuild) continue
    count('host truth checked')
    for (const user of [world.u1, world.u2]) {
      const listed = await readAll(real.runtime, { userId: user, agent: sim.ref, limit: 3 })
      const expected = c7Of(user, hostSessions(sim, user), world.server)
      if (!isDeepStrictEqual(listed, expected)) {
        throw new Error(
          `S4/S5 after ${label}: ${sim.ref} holds ${JSON.stringify(expected)}\nC7 lists ${JSON.stringify(listed)}`
        )
      }
    }
  }
}

/** At rest: C7 equals the model's projection and each settled Host, and S10 holds. */
async function checkAtRest(world: World, real: Real, seqSeen: Map<string, number>, label: string) {
  await checkHostTruth(world, real, label)
  for (const user of [world.u1, world.u2]) {
    const listed = await readAll(real.runtime, { userId: user, limit: 3 })
    const expected = c7Of(user, modelSessions(world.server, user), world.server)
    if (!isDeepStrictEqual(listed, expected)) {
      throw new Error(
        `C7 after ${label} (${user === world.u1 ? 'u1' : 'u2'}):\nexpected ${JSON.stringify(expected)}\nlisted   ${JSON.stringify(listed)}`
      )
    }
  }
  for (const h of world.server.hosts) {
    const meta = world.server.meta[h]
    if (!meta?.dbId) continue
    const key = `${h}|${meta.dbId}`
    if ((seqSeen.get(key) ?? 0) > meta.seq!)
      throw new Error(`S10: seq of ${key} went down after ${label}`)
    seqSeen.set(key, meta.seq!)
  }
}

// ─── commands ──────────────────────────────────────────────────────────────

type FieldSeed = {
  title: number
  lastActivity: number
  state: number
  task: boolean
  pending: boolean
  connect?: boolean
}
type ParKind =
  | 'publish'
  | 'zombie'
  | 'release'
  | 'register'
  | 'status'
  | 'poll'
  | 'start'
  | 'page'
  | 'end'
  | 'hide'
type CommandSpec =
  | { t: 'mutate'; h: number; k: number; del: boolean; f: FieldSeed }
  | { t: 'publish'; h: number; n: number }
  | { t: 'hold'; h: number; n: number }
  | { t: 'release'; h: number }
  | { t: 'zombie'; h: number; i: number }
  | { t: 'bad'; h: number; n: number; foreign: boolean; pos: number }
  | { t: 'register'; h: number; wake: Wake }
  | { t: 'reregister'; h: number; i: number; wake: Wake }
  | { t: 'status'; h: number; wake: Wake }
  | { t: 'expire'; h: number }
  | { t: 'rbPoll'; h: number; pages: number }
  | { t: 'rbStart'; h: number }
  | { t: 'rbRetryStart'; h: number }
  | { t: 'rbPage'; h: number; mode: 'next' | 'repeat' | 'foreign' }
  | { t: 'rbEnd'; h: number }
  | { t: 'rbRetryEnd'; h: number }
  | { t: 'restart'; h: number }
  | { t: 'latePage'; h: number }
  | { t: 'lateStart'; h: number }
  | { t: 'newDb'; h: number }
  | { t: 'checkpoint'; h: number }
  | { t: 'restore'; h: number; i: number }
  | { t: 'hide'; u2: boolean; items: Array<{ h: number; c: number }> }
  | { t: 'grant' }
  | { t: 'rbStep'; h: number; pages: number; steps?: number }
  | { t: 'crashLoop'; h: number; n: number; late: boolean }
  | { t: 'raise'; h: number }
  | {
      t: 'racePage'
      h: number
      pick: number
      del: boolean
      f: FieldSeed
      finish: boolean
      replay: boolean
    }
  | {
      t: 'par'
      h: number
      a: number
      b: number
      wake: Wake
      hideItems: Array<{ h: number; c: number }>
    }

type Env = { world: World; real: Real; s: fc.Scheduler; seqSeen: Map<string, number> }

function hideItemsOf(world: World, items: Array<{ h: number; c: number }>) {
  return items.map(i => ({ agent: world.sims[i.h].ref, chatId: HIDE_CHATS[i.c] }))
}

function newNonce(): string {
  return `n-${randomBytes(4).toString('hex')}`
}

// The single-request operation of a parallel command, prepared from the state
// both requests see before either runs. Null when it does not apply now.
function parallelOperation(
  env: Env,
  h: number,
  kind: ParKind,
  spec: Extract<CommandSpec, { t: 'par' }>
): Operation | null {
  const { world, real } = env
  const sim = world.sims[h]
  switch (kind) {
    case 'publish': {
      const batch = buildBatch(sim, 3)
      return batch && ingestOperation(world, real, h, batch, true)
    }
    case 'zombie':
      return sim.sent.length === 0
        ? null
        : ingestOperation(world, real, h, sim.sent[sim.sent.length - 1], false)
    case 'release': {
      if (!sim.held) return null
      const held = sim.held
      sim.held = null
      return ingestOperation(world, real, h, held, true)
    }
    case 'register': {
      const nonce = newNonce()
      sim.nonces.push(nonce)
      return registerOperation(world, real, h, nonce, spec.wake)
    }
    case 'status':
      return statusOperation(world, real, h, spec.wake)
    case 'poll':
      return pollOperation(world, real, h)
    case 'start': {
      const rb = sim.rb
      if (!rb) return null
      return withRebuilderReaction(
        phaseOperation(world, real, h, {
          phase: 'start',
          nonce: rb.nonce,
          hostEpoch: rb.epoch,
          snapshotVersion: rb.snapshotVersion,
        }),
        sim,
        rb,
        'start'
      )
    }
    case 'page': {
      const rb = sim.rb
      if (!rb || rb.attempt === null) return null
      const { pageSeq, rows } = takePage(world, sim, rb)
      return withRebuilderReaction(
        phaseOperation(world, real, h, {
          phase: 'rows',
          nonce: rb.nonce,
          attempt: rb.attempt,
          pageSeq,
          rows,
        }),
        sim,
        rb,
        'page',
        pageSeq
      )
    }
    case 'end': {
      const rb = sim.rb
      if (!rb || rb.attempt === null) return null
      return endOperation(world, real, h, rb)
    }
    case 'hide':
      return hideOperation(world, real, world.u1, hideItemsOf(world, spec.hideItems))
  }
}

const PAR_KINDS: ParKind[] = [
  'publish',
  'zombie',
  'release',
  'register',
  'status',
  'poll',
  'start',
  'page',
  'end',
  'hide',
]

// The kinds that have something to send now, so a parallel command picks two
// real requests instead of falling back to a read.
function applicableKinds(sim: HostSim): ParKind[] {
  return PAR_KINDS.filter(kind => {
    switch (kind) {
      case 'publish':
        return Object.keys(sim.outbox).length > 0
      case 'zombie':
        return sim.sent.length > 0
      case 'release':
        return sim.held !== null
      case 'start':
        return sim.rb !== null && sim.rb.attempt === null
      case 'page':
      case 'end':
        return sim.rb !== null && sim.rb.attempt !== null
      default:
        return true
    }
  })
}

// The page the rebuilder sends next: the one it already read, or a fresh read.
function takePage(
  world: World,
  sim: HostSim,
  rb: Rebuilder
): { pageSeq: number; rows: RowsInput['rows'] } {
  if (rb.read) {
    const read = rb.read
    rb.read = null
    return read
  }
  const pageSeq = nextPage(rb)
  return { pageSeq, rows: pageRows(world, sim, pageSeq, rb.pageCount) }
}

function nextPage(rb: Rebuilder): number {
  for (let p = 0; p < rb.pageCount; p += 1) if (!rb.sentPages.includes(p)) return p
  return 0
}

// The rebuilder's reaction (`04` C6): it keeps going while its phases are
// accepted and abandons the attempt on any rejection.
function withRebuilderReaction(
  op: Operation,
  sim: HostSim,
  rb: Rebuilder,
  phase: 'start' | 'page',
  pageSeq = 0
): Operation {
  return {
    ...op,
    react: reply => {
      if (sim.rb !== rb) return
      if (phase === 'start' && reply.status === 200) {
        rb.attempt = (reply.body as { attempt: number }).attempt
      } else if (phase === 'page' && reply.status === 204) {
        if (!rb.sentPages.includes(pageSeq)) rb.sentPages.push(pageSeq)
      } else {
        sim.rb = null
      }
    },
  }
}

function endOperation(world: World, real: Real, h: number, rb: Rebuilder): Operation {
  const sim = world.sims[h]
  const input: EndInput = {
    phase: 'end',
    nonce: rb.nonce,
    attempt: rb.attempt!,
    pageCount: rb.pageCount,
  }
  const op = phaseOperation(world, real, h, input)
  return {
    ...op,
    react: reply => {
      sim.lastEnd = input
      if (sim.rb === rb) sim.rb = null
      if (reply.status === 200 && (reply.body as { status?: string }).status === 'completed') {
        sim.divergedSinceSwap = false
      }
    },
  }
}

async function runSingle(env: Env, op: Operation): Promise<Reply> {
  const [reply] = await execute(env.world, env.real, [op], 'single', null)
  await checkAtRest(env.world, env.real, env.seqSeen, op.label)
  return reply
}

async function runCommand(env: Env, c: CommandSpec): Promise<void> {
  const { world, real } = env
  const sim = 'h' in c ? world.sims[c.h] : world.sims[0]
  switch (c.t) {
    case 'mutate': {
      const key = `${world.keys[c.k].user}|${world.keys[c.k].chat}`
      const previous = sim.sessions[key]
      if (c.del && (!previous || previous.deleted)) return
      sim.ver += 1
      const fields = c.del ? previous!.fields : fieldsFrom(c.f, sim.ver)
      sim.sessions[key] = { version: sim.ver, deleted: c.del, fields }
      sim.outbox[key] = { version: sim.ver, kind: c.del ? 'delete' : 'upsert', fields }
      return
    }
    case 'publish': {
      const batch = buildBatch(sim, c.n)
      if (batch) await runSingle(env, ingestOperation(world, real, c.h, batch, true))
      return
    }
    case 'hold':
      if (!sim.held) sim.held = buildBatch(sim, c.n)
      return
    case 'release': {
      if (!sim.held) return
      const held = sim.held
      sim.held = null
      await runSingle(env, ingestOperation(world, real, c.h, held, true))
      return
    }
    case 'zombie':
      if (sim.sent.length > 0) {
        // Recent batches first: a late copy of one the last swap or purge
        // just removed is what the "no row" rule is for (H10, H23).
        const batch = sim.sent[sim.sent.length - 1 - (c.i % sim.sent.length)]
        await runSingle(env, ingestOperation(world, real, c.h, batch, false))
      }
      return
    case 'bad': {
      const batch = buildBatch(sim, c.n)
      if (!batch) return
      const index = c.pos % batch.events.length
      const victim = batch.events[index]
      const [user] = victim.sessionKey.split(':')
      const other = world.sims[1 - c.h].ref
      const f = victim.fields as { startedAt: number; lastActivityAt: number }
      const session = sessionInput(c.foreign ? other : sim.ref, user, 'c9', {
        ...fieldsFrom(
          { title: 0, lastActivity: 0, state: 0, task: false, pending: false },
          victim.version
        ),
        startedAtMs: f.startedAt,
        lastActivityAtMs: f.lastActivityAt,
        // An empty title passes the producer and fails the validator (H40).
        title: c.foreign ? 'x' : '',
      })
      const events = [...batch.events]
      events[index] = serializeCatalogEvent({ kind: 'upsert', version: victim.version, session })
      await runSingle(
        env,
        ingestOperation(world, real, c.h, { hostEpoch: batch.hostEpoch, events }, false)
      )
      return
    }
    case 'register': {
      const nonce = newNonce()
      sim.nonces.push(nonce)
      real.boundary.wake = c.wake
      await runSingle(env, registerOperation(world, real, c.h, nonce, c.wake))
      return
    }
    case 'reregister':
      if (sim.nonces.length === 0) return
      real.boundary.wake = c.wake
      await runSingle(
        env,
        registerOperation(world, real, c.h, sim.nonces[c.i % sim.nonces.length], c.wake)
      )
      return
    case 'status': {
      real.boundary.wake = c.wake
      const reply = await runSingle(env, statusOperation(world, real, c.h, c.wake))
      // L3: after HCC reads a terminal latest, the annotation is its value.
      const body = reply.body as { nonce?: string; status?: RebuildStatus }
      if (reply.status === 200 && body.status && isTerminal(body.status)) {
        const r = findRebuild(world.server, sim.ref, body.nonce!)!
        const last = real.harness.gateway.last(sim.ref)
        if (last !== annotationOf(r))
          throw new Error(`L3: annotation ${last} after a terminal read of ${annotationOf(r)}`)
      }
      return
    }
    case 'expire': {
      for (const r of world.server.rebuilds[sim.ref] ?? []) if (isActive(r.status)) r.expired = true
      await real.db.admin.query(
        `UPDATE session_catalog_rebuilds SET registered_at = registered_at - ${BACKDATE} WHERE host_ref = $1`,
        [sim.ref]
      )
      return
    }
    case 'rbPoll': {
      if (sim.rb) return
      const reply = await runSingle(env, pollOperation(world, real, c.h))
      if (reply.status !== 200) return
      const poll = reply.body as { nonce: string; currentEpoch: string | null }
      // `04` C6: rotate above the epoch control-api shows, then snapshot.
      const shown = poll.currentEpoch === null ? null : splitEpoch(poll.currentEpoch)
      sim.seq =
        shown && shown.dbId === sim.dbId ? Math.max(sim.seq + 1, shown.seq + 1) : sim.seq + 1
      if (sim.ver === 0) sim.ver = 1
      sim.rb = {
        nonce: poll.nonce,
        epoch: localEpoch(sim),
        snapshotVersion: sim.ver,
        attempt: null,
        pageCount: c.pages,
        sentPages: [],
        read: null,
      }
      return
    }
    case 'rbStart': {
      const rb = sim.rb
      if (!rb || rb.attempt !== null) return
      const op = withRebuilderReaction(
        phaseOperation(world, real, c.h, {
          phase: 'start',
          nonce: rb.nonce,
          hostEpoch: rb.epoch,
          snapshotVersion: rb.snapshotVersion,
        }),
        sim,
        rb,
        'start'
      )
      await runSingle(env, op)
      return
    }
    case 'rbRetryStart': {
      const rb = sim.rb
      if (!rb || rb.attempt === null) return
      const reply = await runSingle(
        env,
        phaseOperation(world, real, c.h, {
          phase: 'start',
          nonce: rb.nonce,
          hostEpoch: rb.epoch,
          snapshotVersion: rb.snapshotVersion,
        })
      )
      if (reply.status !== 200) sim.rb = null
      return
    }
    case 'rbPage': {
      const rb = sim.rb
      if (!rb || rb.attempt === null) return
      const page =
        c.mode === 'repeat'
          ? {
              pageSeq: rb.sentPages[0] ?? 0,
              rows: pageRows(world, sim, rb.sentPages[0] ?? 0, rb.pageCount),
            }
          : takePage(world, sim, rb)
      const { pageSeq, rows } = page
      if (c.mode === 'foreign') {
        const other = world.sims[1 - c.h].ref
        rows.push({
          userId: world.u1,
          hostRef: other,
          chatId: 'c0',
          version: sim.ver,
          fields: fieldsFrom(
            { title: 1, lastActivity: 0, state: 0, task: false, pending: false },
            sim.ver
          ),
        })
      }
      const op = withRebuilderReaction(
        phaseOperation(world, real, c.h, {
          phase: 'rows',
          nonce: rb.nonce,
          attempt: rb.attempt,
          pageSeq,
          rows,
        }),
        sim,
        rb,
        'page',
        pageSeq
      )
      await runSingle(env, op)
      return
    }
    case 'rbEnd': {
      const rb = sim.rb
      if (!rb || rb.attempt === null) return
      await runSingle(env, endOperation(world, real, c.h, rb))
      return
    }
    case 'rbRetryEnd':
      if (sim.lastEnd) await runSingle(env, phaseOperation(world, real, c.h, sim.lastEnd))
      return
    case 'restart':
      if (sim.rb && sim.rb.attempt !== null) sim.oldRb = sim.rb
      sim.rb = null
      sim.held = null
      return
    case 'lateStart': {
      // H55: the start of an attempt the Host abandoned, held up in control-api
      // until after the next attempt started on a newer epoch.
      const old = sim.oldRb
      if (!old || old.attempt === null) return
      await runSingle(
        env,
        phaseOperation(world, real, c.h, {
          phase: 'start',
          nonce: old.nonce,
          hostEpoch: old.epoch,
          snapshotVersion: old.snapshotVersion,
        })
      )
      return
    }
    case 'latePage': {
      const old = sim.oldRb
      if (!old || old.attempt === null || sim.ver < old.snapshotVersion) return
      await runSingle(
        env,
        phaseOperation(world, real, c.h, {
          phase: 'rows',
          nonce: old.nonce,
          attempt: old.attempt,
          pageSeq: 0,
          rows: pageRows(world, sim, 0, old.pageCount),
        })
      )
      return
    }
    case 'newDb':
      Object.assign(sim, {
        dbId: newDbId(),
        seq: 1,
        ver: 0,
        sessions: {},
        outbox: {},
        held: null,
        sent: [],
        rb: null,
        oldRb: null,
        checkpoints: [],
        divergedSinceSwap: true,
      })
      return
    case 'checkpoint':
      sim.checkpoints.push(
        structuredClone({ seq: sim.seq, ver: sim.ver, sessions: sim.sessions, outbox: sim.outbox })
      )
      return
    case 'restore': {
      if (sim.checkpoints.length === 0) return
      Object.assign(sim, structuredClone(sim.checkpoints[c.i % sim.checkpoints.length]), {
        held: null,
        rb: null,
        oldRb: null,
        divergedSinceSwap: true,
      })
      return
    }
    case 'hide': {
      const user = c.u2 ? world.u2 : world.u1
      await runSingle(env, hideOperation(world, real, user, hideItemsOf(world, c.items)))
      return
    }
    case 'grant': {
      const grant = `${world.u2}|${world.sims[1].ref}`
      if (world.server.grants.includes(grant)) {
        world.server.grants = world.server.grants.filter(g => g !== grant)
        await real.db.admin.query(
          `DELETE FROM user_agents WHERE user_id = $1 AND agent_name = $2`,
          [world.u2, world.sims[1].ref]
        )
      } else {
        world.server.grants.push(grant)
        await real.db.admin.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)`, [
          world.u2,
          world.sims[1].ref,
        ])
      }
      await checkAtRest(world, real, env.seqSeen, 'grant')
      return
    }
    case 'rbStep': {
      // Steps of the rebuilder's own loop (`04` C6), from wherever it is now.
      for (let step = 1; step < (c.steps ?? 1); step += 1) {
        await runCommand(env, { t: 'rbStep', h: c.h, pages: c.pages })
      }
      const rb = sim.rb
      count(
        `rbStep ${!rb ? 'poll' : rb.attempt === null ? 'start' : rb.read ? 'send' : rb.sentPages.length < rb.pageCount ? 'read' : 'end'}`
      )
      if (!rb) {
        // Generation only: without an active rebuild the Host would not poll,
        // so this step plays HCC registering one first.
        const active = (world.server.rebuilds[sim.ref] ?? []).some(r => isActive(r.status))
        if (!active) return runCommand(env, { t: 'register', h: c.h, wake: 'active' })
        return runCommand(env, { t: 'rbPoll', h: c.h, pages: c.pages })
      }
      if (rb.attempt === null) return runCommand(env, { t: 'rbStart', h: c.h })
      if (rb.read) return runCommand(env, { t: 'rbPage', h: c.h, mode: 'next' })
      if (rb.sentPages.length < rb.pageCount) {
        const pageSeq = nextPage(rb)
        rb.read = { pageSeq, rows: pageRows(world, sim, pageSeq, rb.pageCount) }
        return
      }
      return runCommand(env, { t: 'rbEnd', h: c.h })
    }
    case 'crashLoop': {
      // E8 repeated (H29): the Host starts the same rebuild and dies, n times.
      for (let i = 0; i < c.n; i += 1) {
        for (let step = 0; step < 3 && !(sim.rb && sim.rb.attempt !== null); step += 1) {
          await runCommand(env, { t: 'rbStep', h: c.h, pages: 2 })
        }
        if (!sim.rb || sim.rb.attempt === null) return
        await runCommand(env, { t: 'restart', h: c.h })
      }
      await runCommand(env, { t: 'rbStep', h: c.h, pages: 2 })
      await runCommand(env, { t: 'rbStep', h: c.h, pages: 2 })
      if (c.late) await runCommand(env, { t: 'lateStart', h: c.h })
      return
    }
    case 'raise': {
      // E21 seen by the publisher while the rebuilder keeps running: the next
      // batch adopts a newer epoch, and the attempt's rows and end are stale
      // (H31).
      sim.seq += 1
      const f = { title: 2, lastActivity: 1, state: 1, task: false, pending: false }
      await runCommand(env, { t: 'mutate', h: c.h, k: 0, del: false, f })
      await runCommand(env, { t: 'publish', h: c.h, n: 100 })
      await runCommand(env, { t: 'rbStep', h: c.h, pages: 2 })
      return
    }
    case 'racePage': {
      // H4-H6: a live change to a session of a page already read at W_p,
      // published before that page is sent. The Host's rebuild is brought to
      // its start first, as its own loop would.
      for (let step = 0; step < 3 && !(sim.rb && sim.rb.attempt !== null); step += 1) {
        await runCommand(env, { t: 'rbStep', h: c.h, pages: 2 })
      }
      const rb = sim.rb
      if (!rb || rb.attempt === null) return
      if (!rb.read && rb.sentPages.length < rb.pageCount) {
        const pageSeq = nextPage(rb)
        rb.read = { pageSeq, rows: pageRows(world, sim, pageSeq, rb.pageCount) }
      }
      const read = rb.read
      count(read ? `racePage acts (del=${c.del})` : 'racePage without a page to read')
      if (!read) return
      // A session the page holds: only there does the live change compete
      // with the page's row. An upsert on an empty page creates one instead.
      const held = world.keys.filter(k =>
        read.rows.some(r => r.userId === k.user && r.chatId === k.chat)
      )
      const inPage =
        c.del || held.length > 0
          ? held
          : world.keys.filter((_, index) => index % rb.pageCount === read.pageSeq)
      if (inPage.length === 0) return
      const k = inPage[c.pick % inPage.length]
      const sentBefore = sim.sent.length
      if (c.del) {
        // The session is updated live first and then deleted, both after the
        // page read, so a late copy of the update is what "no row" must stop
        // once the purge has removed the tombstone.
        await runCommand(env, { t: 'mutate', h: c.h, k: world.keys.indexOf(k), del: false, f: c.f })
        await runCommand(env, { t: 'publish', h: c.h, n: 100 })
      }
      await runCommand(env, { t: 'mutate', h: c.h, k: world.keys.indexOf(k), del: c.del, f: c.f })
      // A second session of the page gets the opposite change, so one race
      // covers both a newer live delete (H4) and a newer live upsert (H5).
      const other = held.find(o => o !== k)
      if (other) {
        await runCommand(env, {
          t: 'mutate',
          h: c.h,
          k: world.keys.indexOf(other),
          del: !c.del,
          f: c.f,
        })
      }
      await runCommand(env, { t: 'publish', h: c.h, n: 100 })
      const raced = sim.sent.slice(sentBefore)
      // Carry the rebuild on to its swap, so the purge and the swap act on
      // what the race left (the page is still sent after the live batches).
      for (let step = 0; c.finish && sim.rb === rb && step < 8; step += 1) {
        await runCommand(env, { t: 'rbStep', h: c.h, pages: rb.pageCount })
      }
      // H10/H23: late copies of the race's batches after the swap and purge.
      if (c.replay || c.finish) {
        for (const batch of raced)
          await runSingle(env, ingestOperation(world, real, c.h, batch, false))
      }
      return
    }
    case 'par': {
      real.boundary.wake = c.wake
      const kinds = applicableKinds(sim)
      const kindA = kinds[c.a % kinds.length]
      const kindB = kinds[c.b % kinds.length]
      const a = parallelOperation(env, c.h, kindA, c) ?? statusOperation(world, real, c.h, c.wake)
      const b = parallelOperation(env, c.h, kindB, c) ?? statusOperation(world, real, c.h, c.wake)
      // Hiding takes no Host lock, so it only runs concurrently.
      const mode: Mode = kindA === 'hide' || kindB === 'hide' ? 'concurrent' : 'interleaved'
      await execute(world, real, [a, b], mode, env.s)
      await checkAtRest(world, real, env.seqSeen, `${a.label} ∥ ${b.label}`)
      return
    }
  }
}

function describeSpec(c: CommandSpec): string {
  return JSON.stringify(c)
}

class Command implements fc.AsyncCommand<{ env: Env | null }, Env> {
  constructor(readonly spec: CommandSpec) {}
  check(): boolean {
    return true
  }
  async run(_m: { env: Env | null }, env: Env): Promise<void> {
    count(`cmd ${this.spec.t}`)
    await runCommand(env, this.spec)
  }
  toString(): string {
    return describeSpec(this.spec)
  }
}

// Mostly one Host, so a rebuild there runs long enough to interleave with its
// live traffic; the other Host keeps cross-Host bindings and S1 exercised.
const h = fc.constantFrom(0, 0, 0, 1)
const wake = fc.constantFrom<Wake>('active', 'active', 'unknown', 'throw')
const fieldSeed = fc.record({
  title: fc.integer({ min: 0, max: 3 }),
  lastActivity: fc.integer({ min: 0, max: 2 }),
  state: fc.integer({ min: 0, max: 2 }),
  task: fc.boolean(),
  pending: fc.boolean(),
  connect: fc.boolean(),
})
const hideItems = fc.array(
  fc.record({ h, c: fc.integer({ min: 0, max: HIDE_CHATS.length - 1 }) }),
  { minLength: 1, maxLength: 4 }
)
const parKind = fc.nat(PAR_KINDS.length * 4)

const mutate = fc.record({
  t: fc.constant('mutate' as const),
  h,
  k: fc.integer({ min: 0, max: 8 }),
  del: fc.integer({ min: 0, max: 3 }).map(n => n === 0),
  f: fieldSeed,
})
const rbStep = fc.record({
  t: fc.constant('rbStep' as const),
  h,
  pages: fc.integer({ min: 1, max: 3 }),
  steps: fc.integer({ min: 1, max: 4 }),
})
const publish = fc.record({
  t: fc.constant('publish' as const),
  h,
  n: fc.integer({ min: 1, max: 4 }),
})
const register = fc.record({ t: fc.constant('register' as const), h, wake })
const racePage = fc.record({
  t: fc.constant('racePage' as const),
  h,
  pick: fc.nat(8),
  del: fc.boolean(),
  f: fieldSeed,
  finish: fc.boolean(),
  replay: fc.integer({ min: 0, max: 2 }).map(n => n > 0),
})
const commandArbs = [
  racePage,
  racePage,
  racePage,
  racePage,
  racePage,
  fc.record({
    t: fc.constant('crashLoop' as const),
    h,
    n: fc.integer({ min: 1, max: 4 }),
    late: fc.boolean(),
  }),
  // Two abandoned attempts leave the third running at the cap: the late start
  // of the second one is the H55 interleaving 'model: stale start at the cap' needs.
  fc.record({
    t: fc.constant('crashLoop' as const),
    h,
    n: fc.constant(2),
    late: fc.constant(true),
  }),
  fc.record({ t: fc.constant('raise' as const), h }),
  mutate,
  mutate,
  mutate,
  mutate,
  mutate,
  mutate,
  publish,
  publish,
  rbStep,
  rbStep,
  rbStep,
  rbStep,
  rbStep,
  rbStep,
  rbStep,
  rbStep,
  rbStep,
  rbStep,
  register,
  register,
  fc.record({ t: fc.constant('publish' as const), h, n: fc.integer({ min: 1, max: 4 }) }),
  fc.record({ t: fc.constant('publish' as const), h, n: fc.integer({ min: 1, max: 4 }) }),
  fc.record({ t: fc.constant('hold' as const), h, n: fc.integer({ min: 1, max: 3 }) }),
  fc.record({ t: fc.constant('release' as const), h }),
  fc.record({ t: fc.constant('zombie' as const), h, i: fc.nat(5) }),
  fc.record({ t: fc.constant('zombie' as const), h, i: fc.nat(5) }),
  fc.record({ t: fc.constant('zombie' as const), h, i: fc.nat(5) }),
  fc.record({
    t: fc.constant('bad' as const),
    h,
    n: fc.integer({ min: 1, max: 3 }),
    foreign: fc.boolean(),
    pos: fc.nat(3),
  }),
  fc.record({ t: fc.constant('register' as const), h, wake }),
  fc.record({ t: fc.constant('reregister' as const), h, i: fc.nat(3), wake }),
  fc.record({ t: fc.constant('status' as const), h, wake }),
  fc.record({ t: fc.constant('expire' as const), h }),
  fc.record({ t: fc.constant('rbPoll' as const), h, pages: fc.integer({ min: 1, max: 3 }) }),
  fc.record({ t: fc.constant('rbPoll' as const), h, pages: fc.integer({ min: 1, max: 3 }) }),
  fc.record({ t: fc.constant('rbStart' as const), h }),
  fc.record({ t: fc.constant('rbStart' as const), h }),
  fc.record({ t: fc.constant('rbRetryStart' as const), h }),
  fc.record({
    t: fc.constant('rbPage' as const),
    h,
    mode: fc.constantFrom<'next' | 'repeat' | 'foreign'>(
      'next',
      'next',
      'next',
      'repeat',
      'foreign'
    ),
  }),
  fc.record({ t: fc.constant('rbPage' as const), h, mode: fc.constant('next' as const) }),
  fc.record({ t: fc.constant('rbEnd' as const), h }),
  fc.record({ t: fc.constant('rbRetryEnd' as const), h }),
  fc.record({ t: fc.constant('restart' as const), h }),
  fc.record({ t: fc.constant('latePage' as const), h }),
  fc.record({ t: fc.constant('lateStart' as const), h }),
  fc.record({ t: fc.constant('newDb' as const), h }),
  fc.record({ t: fc.constant('checkpoint' as const), h }),
  fc.record({ t: fc.constant('restore' as const), h, i: fc.nat(3) }),
  fc.record({ t: fc.constant('hide' as const), u2: fc.boolean(), items: hideItems }),
  fc.record({ t: fc.constant('grant' as const) }),
  fc.record({ t: fc.constant('par' as const), h, a: parKind, b: parKind, wake, hideItems }),
  fc.record({ t: fc.constant('par' as const), h, a: parKind, b: parKind, wake, hideItems }),
  fc.record({ t: fc.constant('par' as const), h, a: parKind, b: parKind, wake, hideItems }),
].map(arb => (arb as fc.Arbitrary<CommandSpec>).map(spec => new Command(spec)))

// ─── end of a run: flush, rebuild, compare with the Hosts (S6) ─────────────

async function quiesce(env: Env): Promise<void> {
  const { world, real } = env
  real.boundary.wake = 'active'
  for (const [index, sim] of world.sims.entries()) {
    if (sim.held) await runCommand(env, { t: 'release', h: index })
    for (let i = 0; i < 10 && Object.keys(sim.outbox).length > 0; i += 1) {
      await runCommand(env, { t: 'publish', h: index, n: 100 })
    }
    if (Object.keys(sim.outbox).length > 0)
      throw new Error(`the outbox of ${sim.ref} did not drain`)
    sim.rb = null
    await runCommand(env, { t: 'register', h: index, wake: 'active' })
    await runCommand(env, { t: 'rbPoll', h: index, pages: 2 })
    await runCommand(env, { t: 'rbStart', h: index })
    await runCommand(env, { t: 'rbPage', h: index, mode: 'next' })
    await runCommand(env, { t: 'rbPage', h: index, mode: 'next' })
    // The commands above reassign sim.rb; TypeScript still narrows it to null.
    const rb = sim.rb as Rebuilder | null
    if (!rb || rb.sentPages.length !== 2)
      throw new Error(`the final rebuild of ${sim.ref} did not run: ${JSON.stringify(rb)}`)
    await runCommand(env, { t: 'rbEnd', h: index })
    const r = findRebuild(world.server, sim.ref, rb.nonce)!
    if (r.status !== 'completed')
      throw new Error(`the final rebuild of ${sim.ref} ended ${r.status}/${r.error}`)
    if (world.server.meta[sim.ref].needsRebuild)
      throw new Error(`needs_rebuild after a completed swap of ${sim.ref}`)
  }
  // S6: what every Host holds, filtered only by grants, hidden and deleted
  // users. The model's catalog rules play no part here.
  for (const user of [world.u1, world.u2]) {
    const truth = world.sims.flatMap(sim =>
      Object.entries(sim.sessions).flatMap(([key, s]) => {
        const [u, chatId] = key.split('|')
        return u === user && !s.deleted ? [{ hostRef: sim.ref, chatId, fields: s.fields }] : []
      })
    )
    const listed = await readAll(real.runtime, { userId: user, limit: 4 })
    const expected = c7Of(user, truth, world.server)
    if (!isDeepStrictEqual(listed, expected)) {
      throw new Error(
        `S6 after the final rebuild (${user === world.u1 ? 'u1' : 'u2'}):\nhosts hold ${JSON.stringify(expected)}\nC7 lists   ${JSON.stringify(listed)}`
      )
    }
  }
}

// ─── suite ─────────────────────────────────────────────────────────────────

describeRealPostgres('P-1 session catalog oracle on real PostgreSQL', () => {
  const database = `session_catalog_model_${randomBytes(6).toString('hex')}`
  let adminPool: Pool | undefined
  let pool: Pool | undefined
  let runtimePool: Pool | undefined
  let db!: SessionCatalogDatabase

  beforeAll(async () => {
    if (!adminUrl) throw new Error('CONTROL_API_REAL_PG_ADMIN_URL is required')
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    pool = new Pool({ connectionString: databaseUrl(adminUrl, database) })
    await initDb({ connect: () => pool!.connect() })
    runtimePool = new Pool({
      connectionString: databaseUrl(adminUrl, database),
      options: '-c role=control_api_runtime',
    })
    db = new SessionCatalogDatabase(pool, runtimePool)
  }, 60_000)

  afterAll(async () => {
    try {
      await endPoolAndWaitForClients(runtimePool)
      await endPoolAndWaitForClients(pool)
      if (!adminPool) return
      await waitForDatabaseConnectionsToClose(adminPool, database)
      await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
    } finally {
      await adminPool?.end()
    }
  })

  async function newEnv(s: fc.Scheduler, hiddenRoom: number): Promise<Env> {
    const interleaver = new Interleaver(runtimePool!)
    const harness = new RebuildHarness({ pool: interleaver.pool, timeoutMs: TIMEOUT_MS })
    const boundary = new Boundary()
    const patch = harness.gateway.patchResourceAnnotations.bind(harness.gateway)
    harness.gateway.patchResourceAnnotations = async (plural, name, annotations) => {
      await boundary.hold(`patch ${name}`)
      return patch(plural, name, annotations)
    }
    harness.wake.next = async hostRef => {
      await boundary.hold(`wake ${hostRef}`)
      if (boundary.wake === 'throw') throw new Error('apiserver unavailable')
      return boundary.wake === 'unknown'
        ? { kind: 'unknown' }
        : { kind: 'active', wakeGeneration: null }
    }
    const real: Real = {
      harness,
      db,
      runtime: runtimePool!,
      interleaver,
      boundary,
      dbName: database,
    }

    const u1 = await db.seedUser()
    const u2 = await db.seedUser()
    const ghost = randomUUID()
    const hosts = [0, 1].map(() => `host-${randomBytes(5).toString('hex')}`)
    for (const ref of hosts) {
      await db.admin.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)`, [
        u1,
        ref,
      ])
    }
    await db.admin.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)`, [
      u2,
      hosts[0],
    ])
    // u1 starts a few rows below the cap, on a Host outside the run.
    const fillers = MAX_HIDDEN_SESSIONS_PER_USER - hiddenRoom
    await db.admin.query(
      `INSERT INTO session_catalog_hidden (user_id, host_ref, chat_id)
       SELECT $1, 'filler', 'f' || g FROM generate_series(1, $2::int) g`,
      [u1, fillers]
    )
    const sims: HostSim[] = hosts.map(ref => ({
      ref,
      dbId: newDbId(),
      seq: 1,
      ver: 0,
      sessions: {},
      outbox: {},
      held: null,
      sent: [],
      rb: null,
      oldRb: null,
      lastEnd: null,
      checkpoints: [],
      nonces: [],
      divergedSinceSwap: false,
    }))
    const world: World = {
      server: {
        hosts,
        meta: {},
        rows: {},
        rebuilds: {},
        hidden: [],
        fillers: { [u1]: fillers },
        users: [u1, u2],
        grants: [`${u1}|${hosts[0]}`, `${u1}|${hosts[1]}`, `${u2}|${hosts[0]}`],
        order: 0,
      },
      sims,
      u1,
      u2,
      ghost,
      keys: [u1, u2, ghost].flatMap(user => CHATS.map(chat => ({ user, chat }))),
    }
    return { world, real, s, seqSeen: new Map() }
  }

  it(
    'P-1: any sequence of Host, HCC and desktop events, interleaved on the Host lock, matches the model at rest and converges to the Hosts',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          fc.integer({ min: 1, max: 4 }),
          fc.commands(commandArbs, { maxCommands: MAX_COMMANDS, size: 'max' }),
          async (s, hiddenRoom, cmds) => {
            const env = await newEnv(s, hiddenRoom)
            await fc.asyncModelRun(() => ({ model: { env: null }, real: env }), cmds)
            await quiesce(env)
          }
        ),
        {
          numRuns: RUNS,
          // Shrinking replays whole runs against PostgreSQL: mutation runs and
          // CI only need the red, and a stuck run fails instead of hanging.
          endOnFailure: process.env.SESSION_CATALOG_MODEL_NO_SHRINK === '1' || !!process.env.CI,
          // A run takes under 1 s on an idle PostgreSQL and near 5 s on a
          // loaded one (a CI shard shares its database), so 8 s per run keeps
          // a stuck run a failure without failing a healthy one under load.
          // RUNS stays at 40 so the coverage check below also runs in CI.
          interruptAfterTimeLimit: Math.max(120_000, RUNS * 8_000),
          markInterruptAsFailure: true,
        }
      )
      if (process.env.SESSION_CATALOG_MODEL_STATS) {
        writeFileSync(
          process.env.SESSION_CATALOG_MODEL_STATS,
          [...coverage.entries()]
            .sort()
            .map(([k, v]) => `${v}\t${k}`)
            .join('\n')
        )
      }
      // The rare branches the generator is steered to reach: a change that
      // makes one unreachable fails here instead of silently weakening P-1.
      if (RUNS >= 40) {
        expect(REQUIRED_COVERAGE.filter(key => !coverage.get(key))).toEqual([])
      }
    },
    30 * 60_000
  )

  // H19: every catalog path locks the Host and then the rebuild. With the
  // first request paused holding the Host lock, the second one waits on it
  // instead of taking the rebuild lock first, so the two never deadlock.
  it.each(['end first', 'status first'] as const)(
    'H19: an expired rebuild, its end and HCC status read interleave on the Host lock without deadlock (%s)',
    async order => {
      const env = await newEnv(fc.sample(fc.scheduler(), 1)[0], 4)
      const { world, real } = env
      const sim = world.sims[0]
      await runCommand(env, {
        t: 'mutate',
        h: 0,
        k: 0,
        del: false,
        f: { title: 1, lastActivity: 0, state: 0, task: false, pending: false },
      })
      await runCommand(env, { t: 'publish', h: 0, n: 1 })
      await runCommand(env, { t: 'register', h: 0, wake: 'active' })
      await runCommand(env, { t: 'rbPoll', h: 0, pages: 2 })
      await runCommand(env, { t: 'rbStart', h: 0 })
      await runCommand(env, { t: 'rbPage', h: 0, mode: 'next' })
      await runCommand(env, { t: 'expire', h: 0 })
      const before = await readAll(real.runtime, { userId: world.u1 })

      const nonce = sim.rb!.nonce
      const end = endOperation(world, real, 0, sim.rb!)
      const status = statusOperation(world, real, 0, 'active')
      const ops = order === 'end first' ? [end, status] : [status, end]
      const paused = real.interleaver.arm()
      let aPaused = false
      const a = ops[0].run()
      await Promise.race([paused.then(() => (aPaused = true)), a])
      expect(aPaused).toBe(true)
      let bDone = false
      const b = ops[1].run().finally(() => (bDone = true))
      const waited = await waitForLockWaiter(real, () => bDone)
      real.interleaver.release()
      const [ra, rb] = await Promise.all([a, b])
      expect(waited).toBe(true)

      const [endReply, statusReply] = order === 'end first' ? [ra, rb] : [rb, ra]
      expect(endReply).toEqual({
        status: 409,
        body: buildRebuildNotActiveError({ status: 'failed', rebuildError: 'timeout' }),
      })
      expect(statusReply).toMatchObject({
        status: 200,
        body: { status: 'failed', error: 'timeout' },
      })
      expect(await readAll(real.runtime, { userId: world.u1 })).toEqual(before)
      expect(real.harness.gateway.last(sim.ref)).toBe(
        formatRebuildResultAnnotation({ nonce, status: 'failed', error: 'timeout' })
      )
    },
    60_000
  )
})

import { expect, vi } from 'vitest'
import fc from 'fast-check'
import type { SessionCatalogDbRow } from '@clerum/session-catalog-contract'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { CatalogFeedRow } from '@lib/catalogFeedMerge.types'
import type { ChatMetadata } from '../../../../../../src/types'
import { currentCatalogSequence } from '../../../useChatStore'
import type {
  CatalogFeedKey,
  CatalogLocalEntry,
  CatalogLocalIndex,
  CatalogPublication,
} from '../../catalogFeeds.types'
import { type SessionRenames, createSessionRenames } from '../../sessionRenames'
import type { PendingRenameEntry } from '../../sessionRenames.types'
import { type FeedsHarness, createFeedsHarness } from './catalogFeedsHarness'
import { rateLimited } from './fakeCatalogServer'
import { tableTitle } from './titleTable'

/**
 * World of the title model test (A6 of mini-spec 19), shared by the property
 * run and the counterexample replays.
 *
 * A6 of mini-spec 19: the session titles of the chat list against a trivial
 * reference model.
 *
 * Real parts: the feeds engine, the merge, the resolver, the renames module
 * (`sessionRenames`, the one the controller uses), a `ChatStore` on a temp dir
 * and catalog pages encoded by the contract's producer. `fc.scheduler()` orders
 * every page, index read, PATCH, outbox update and hydration await. The
 * controller's rename and hydration flows are played by a thin driver below
 * (the hook itself is not mounted); the rules they apply come from the modules.
 *
 * The model keeps, per feed and chat, the newest page observation and the last
 * local write; per chat, the pending and settled rename by the outcome of each
 * rename, and the index title of the last applied read. At rest it checks
 * T-1…T-5, M-1 and K-1, plus N-1: a refused rename's title is never shown once
 * nothing is pending (the claim behind D-19-3).
 */

const AGENT = 'a'
export const KEYS = ['k1', 'k2'] as const
export type Key = (typeof KEYS)[number]
export const FEEDS: CatalogFeedKey[] = ['all', 'agent:a']
const T0 = Date.parse('2026-12-01T12:00:00Z')
const K1_AT = T0
/** Older than the 55 filler sessions: beyond the first page of `all`. */
const K2_AT = T0 - 3_600_000
const placeholder = (chatId: string) => `Chat ${chatId}`

/**
 * Counterexample classes already reported (each replayed, red, in
 * `catalogFeeds.titles.counterexamples.test.ts`), masked by default so a run
 * looks past them. `TITLES_MODEL_KNOWN=none` unmasks them; `TITLES_MODEL_KNOWN=CE1,…`
 * masks only those.
 */
/**
 * CE2 (#1136) and CE4 (#1998) are out of scope (D-157), CE5 too (D-160). R15 is
 * G1 r1-5 (a superseded 200 whose successor dies locally: a C19-5 decision of
 * the spec). CE6 (a row of `all` with no page next to an agent feed that has
 * one) is out of scope too (D-167).
 */
export type KnownClass = 'CE2' | 'CE4' | 'CE5' | 'CE6' | 'CE9' | 'R15' | 'F2'
export const knownClasses = new Set<KnownClass>([
  // Accepted out of scope by the spec (A4, F-2): always masked.
  'F2',
  ...((process.env.TITLES_MODEL_KNOWN ?? 'CE2,CE4,CE5,CE6,CE9,R15')
    .split(',')
    .filter(known => known !== '' && known !== 'none') as KnownClass[]),
])

// ─── World ───

interface Observation {
  title: string | null
  seq: number
}

export interface Model {
  pending: Map<Key, { title: string; id: number }>
  latest: Map<Key, number>
  settled: Map<Key, { title: string; seq: number }>
  observation: Map<string, Observation>
  /** The chat's local title (one for every feed). */
  local: Map<Key, string>
  index: Map<Key, string | null>
  refused: Set<string>
  remote: Set<Key>
  seqs: Map<string, number | null>
  /** Keys a reported counterexample class reached, with the class. */
  tainted: Map<Key, Set<KnownClass>>
  /** N-1 exemptions: the refused titles a class accepted out of scope produced, by key. */
  n1Exempt: Map<Key, Map<string, KnownClass>>
  /**
   * T-5 exemptions by key (F-1 aside): class → the catalog sequence when it was
   * set and the feeds that have not published a head issued after it. It
   * expires once both have (F-3, F-11, F-2: "until the next head").
   */
  t5Exempt: Map<Key, Map<string, { since: number; waiting: Set<CatalogFeedKey> }>>
}

export interface World {
  h: FeedsHarness
  s: fc.Scheduler
  renames: SessionRenames
  lag: boolean
  /** The session title the server holds now. */
  serverTitle: Map<Key, string | null>
  /** Every title the server held for a chat. */
  serverEver: Set<string>
  /** Chats with a 200 that arrived for a superseded rename. */
  supersededConfirmed: Set<Key>
  /** Rename titles a 200 answered. */
  confirmedTitles: Set<string>
  /** Chats with a rename rolled back after a 4xx. */
  rolledBack: Set<Key>
  /** The newest rename id the host applied, per chat. */
  applied: Map<Key, number>
  /** The host outbox, per chat. */
  outbox: Map<Key, Promise<void>>
  /** Issue order of index reads, counted as the engine counts them. */
  readIssue: number
  /** The issue of the engine read whose gate just ran (its delivery picks it up). */
  gateIssue: number
  /** The scope that read was issued in. */
  gateScope: number
  /** The issue of the last index read the mask took. */
  appliedIssue: number
  /** The authority scope generation (E-SC moves it). */
  scope: number
  /** Chats deleted here. */
  deleted: Set<Key>
  /** Who wrote each chat's title on disk last: a rename/rollback of this device or the auto-title. */
  lastDiskWriter: Map<Key, 'rename' | 'auto'>
  /** The engine's next read of agent `a`'s index fails. */
  failNextIndexRead: boolean
  /** Agent `a` is in the access list. */
  listed: boolean
  /** Host `a` is held. */
  held: boolean
  /** The engine's clock and its timers. */
  clock: { now: number; timers: Array<{ due: number; run: () => void; id: number }>; next: number }
  /** A 429 answer from the catalog, built by the real client. */
  limited: Error
  /** The controller's last reported title per chat (rollback target of a new rename). */
  reported: Map<string, { title: string; issueSeq: number }>
  model: Model
  ops: Promise<unknown>[]
  violations: string[]
  counter: number
  commandsRun: Map<string, number>
}

const cell = (feed: CatalogFeedKey, key: Key) => `${feed}|${key}`
const chatKey = (key: Key) => `${AGENT}:${key}`

function rawRow(w: World, feed: CatalogFeedKey, key: Key): CatalogFeedRow | undefined {
  return w.h.feeds.feedState(feed)?.rows.find(row => row.agent === AGENT && row.chatId === key)
}

const count = (w: World, name: string) =>
  w.commandsRun.set(name, (w.commandsRun.get(name) ?? 0) + 1)

const sched = (w: World, label: string) => w.s.schedule(Promise.resolve(label), label)

function op(w: World, promise: Promise<unknown>) {
  w.ops.push(
    promise.catch(error => {
      w.violations.push(`operation threw: ${String(error)}`)
    })
  )
}

/** Runs real disk I/O to the end, then releases one scheduled task. */
export async function step(w: World) {
  await w.h.io()
  if (w.s.count() === 0) return
  await w.s.waitOne()
  await w.h.io()
}

/** Rest: no scheduled task and no disk I/O pending. */
export async function drain(w: World) {
  for (let round = 0; round < 5000; round += 1) {
    await w.h.io()
    if (w.s.count() === 0) {
      await w.h.io()
      if (w.s.count() === 0) {
        await Promise.all(w.ops)
        await w.h.io()
        if (w.s.count() === 0) return
      }
      continue
    }
    await w.s.waitOne()
  }
  throw new Error('model: the world never came to rest')
}

// ─── Server ───

function setCatalogTitle(w: World, key: Key, title: string | null) {
  w.h.server.setRows(
    w.h.server
      .rows()
      .map(row => (row.hostRef === AGENT && row.chatId === key ? { ...row, title } : row))
  )
}

/** The session title changes on the server; its catalog row follows through the outbox. */
/**
 * A send of this device reaches the host: the session's catalog activity moves
 * to now, through the outbox like any other update. A CE6 exemption waits for
 * heads issued after the catalog has it (F-11: "the next head of all that
 * lists it").
 */
function serverActivity(w: World, key: Key, at: number) {
  const apply = () => {
    w.h.server.setRows(
      w.h.server
        .rows()
        .map(row =>
          row.hostRef === AGENT && row.chatId === key
            ? { ...row, lastActivityAt: Math.max(Number(row.lastActivityAt), at) }
            : row
        )
    )
    for (const label of ['CE6', 'CE9']) {
      const tag = w.model.t5Exempt.get(key)?.get(label)
      if (tag) {
        tag.since = currentCatalogSequence()
        tag.waiting = new Set(FEEDS)
      }
    }
  }
  if (!w.lag) {
    apply()
    return
  }
  const previous = w.outbox.get(key) ?? Promise.resolve()
  const next = previous.then(() => sched(w, `outbox ${key} activity`)).then(apply)
  w.outbox.set(key, next)
  op(w, next)
}

function serverRetitles(w: World, key: Key, title: string) {
  w.serverTitle.set(key, title)
  w.serverEver.add(title)
  if (!w.lag) {
    setCatalogTitle(w, key, title)
    return
  }
  // The host's outbox delivers one session's updates in order.
  const previous = w.outbox.get(key) ?? Promise.resolve()
  const next = previous
    .then(() => sched(w, `outbox ${key}=${title}`))
    .then(() => setCatalogTitle(w, key, title))
  w.outbox.set(key, next)
  op(w, next)
}

// ─── Engine writers, with the model's view of them ───

/** Classes that exempt a key from T-5 until both feeds publish a later head. */
const T5_CLASSES: ReadonlySet<string> = new Set(['CE5', 'CE6', 'CE9', 'R15', 'F2'])
/** Classes that exempt one refused title of a key from N-1 (out of scope, D-157). */
const N1_CLASSES: ReadonlySet<KnownClass> = new Set<KnownClass>(['CE2', 'CE4'])

function exemptFromT5(w: World, key: Key, label: string) {
  const byClass = w.model.t5Exempt.get(key) ?? new Map()
  byClass.set(label, { since: currentCatalogSequence(), waiting: new Set(FEEDS) })
  w.model.t5Exempt.set(key, byClass)
}

function taint(w: World, key: Key, known: KnownClass) {
  const classes = w.model.tainted.get(key) ?? new Set<KnownClass>()
  classes.add(known)
  w.model.tainted.set(key, classes)
  if (T5_CLASSES.has(known)) exemptFromT5(w, key, known)
}

/**
 * N-1 looks past only the very title a class accepted out of scope produced
 * (G1 r3-2): another refused title of the same key is still a violation.
 */
function exemptFromN1(w: World, key: Key, known: KnownClass, title: string) {
  const byTitle = w.model.n1Exempt.get(key) ?? new Map<string, KnownClass>()
  byTitle.set(title, known)
  w.model.n1Exempt.set(key, byTitle)
  taint(w, key, known)
}

const maskedForN1 = (w: World, key: Key, title: string) => {
  const known = w.model.n1Exempt.get(key)?.get(title)
  return known !== undefined && N1_CLASSES.has(known) && knownClasses.has(known)
}

/** T-5 looks past a key only while an exemption of an accepted or masked class lives. */
function exemptT5(w: World, key: Key) {
  for (const label of w.model.t5Exempt.get(key)?.keys() ?? []) {
    if (label === 'REMOTE' || label === 'F2') return true
    if (knownClasses.has(label as KnownClass)) return true
  }
  return false
}

/** A head published in `feed`: exemptions set before it was issued stop waiting for it. */
function expireT5(w: World, feed: CatalogFeedKey, issueSeq: number) {
  for (const [key, byClass] of w.model.t5Exempt) {
    for (const [label, tag] of byClass) {
      if (issueSeq <= tag.since) continue
      tag.waiting.delete(feed)
      if (tag.waiting.size === 0) byClass.delete(label)
    }
    if (byClass.size === 0) w.model.t5Exempt.delete(key)
  }
}

function present(w: World, feed: CatalogFeedKey, key: Key) {
  return rawRow(w, feed, key) !== undefined
}

/** Feeds a local mutator writes, in the engine's order (own feed, then `all`). */
const TARGETS: CatalogFeedKey[] = ['agent:a', 'all']

/**
 * The engine keeps one local title per chat for every feed: a write reaches a
 * feed that lists the chat only later as well. Only the user's rename and its
 * rollback write it (D-169), while the agent is in the access list, whether
 * or not its host is held.
 */
function writeLocal(w: World, key: Key, title: string | null) {
  if (title && w.listed) w.model.local.set(key, title)
}

function applyTitle(w: World, key: Key, title: string) {
  writeLocal(w, key, title)
  w.h.feeds.applyTitle(AGENT, key, title)
}

/** E-PV: a navigation's title is not a source (D-169); only the row joins. */
function upsertProvisional(w: World, key: Key, title: string) {
  const feed: CatalogFeedKey = 'agent:a'
  const listed = present(w, 'all', key) ? w.model.observation.get(cell('all', key)) : undefined
  if (!present(w, feed, key) && !w.held) {
    // A new provisional row takes `all`'s page observation of the chat (col-1).
    if (listed) w.model.observation.set(cell(feed, key), { ...listed })
    else w.model.observation.delete(cell(feed, key))
    w.model.seqs.delete(cell(feed, key))
  } else if (present(w, feed, key) && !w.held && listed) {
    // So does an existing row whose own observation is older or absent (G1 r4 col-2).
    const own = w.model.observation.get(cell(feed, key))
    if (!own || own.seq < listed.seq) w.model.observation.set(cell(feed, key), { ...listed })
  }
  w.h.feeds.upsertProvisionalEntry(AGENT, key, title)
}

/** A hydration's title is on disk (the index), never a local title (D-169). */
function upsertHydrated(w: World, key: Key, meta: CatalogLocalEntry) {
  if (!present(w, 'agent:a', key)) w.model.observation.delete(cell('agent:a', key))
  w.h.feeds.upsertHydratedEntry(AGENT, meta, meta.title)
}

/**
 * `stampActivity`: a feed that lacks the row gets a copy of the row another
 * feed holds, with its page observation.
 */
function stamp(w: World, key: Key) {
  const source = TARGETS.find(feed => present(w, feed, key))
  const sourceObservation = source ? w.model.observation.get(cell(source, key)) : undefined
  // CE6: no feed holds the chat, so every feed gets a row with no page behind it.
  // CE6 with the agent out of the list; CE9 (iteration 9) with it listed.
  if (!source) taint(w, key, w.listed ? 'CE9' : 'CE6')
  for (const feed of TARGETS) {
    if (!present(w, feed, key)) {
      if (sourceObservation) w.model.observation.set(cell(feed, key), { ...sourceObservation })
      else w.model.observation.delete(cell(feed, key))
      w.model.seqs.delete(cell(feed, key))
    }
  }
}

function onPublish(w: World, publication: CatalogPublication) {
  const feed = publication.key
  if (publication.kind === 'head') expireT5(w, feed, publication.issueSeq)
  for (const item of publication.items) {
    if (item.agent !== AGENT || !KEYS.includes(item.chatId as Key)) continue
    const key = item.chatId as Key
    const known = w.model.observation.get(cell(feed, key))
    if (!known || publication.issueSeq >= known.seq) {
      w.model.observation.set(cell(feed, key), {
        title: item.title ?? null,
        seq: publication.issueSeq,
      })
    }
  }
  for (const key of KEYS) {
    const row = rawRow(w, feed, key)
    if (!row) {
      // A head dropped the row: a later one is a new row with no sources.
      w.model.observation.delete(cell(feed, key))
      w.model.seqs.delete(cell(feed, key))
      continue
    }
    const before = w.model.seqs.get(cell(feed, key))
    if (
      before !== undefined &&
      before !== null &&
      (row.serverTitleSeq === null || row.serverTitleSeq < before)
    ) {
      w.violations.push(`M-1: ${cell(feed, key)} seq ${before} -> ${row.serverTitleSeq}`)
    }
    w.model.seqs.set(cell(feed, key), row.serverTitleSeq)
  }
  // The controller's mirror of reported titles (rollback target of a new rename).
  for (const item of publication.items) {
    const itemKey = `${item.agent}:${item.chatId}`
    const known = w.reported.get(itemKey)
    if (known && known.issueSeq > publication.issueSeq) continue
    if (item.title) w.reported.set(itemKey, { title: item.title, issueSeq: publication.issueSeq })
    else w.reported.delete(itemKey)
  }
  // A listed session exists: a rename that got a 404 can go now.
  const listed = new Set(publication.items.map(item => `${item.agent}:${item.chatId}`))
  for (const entry of w.renames.entries()) {
    if (entry.sending || entry.state !== 'in-flight') continue
    if (!listed.has(`${entry.agentRef}:${entry.chatId}`)) continue
    op(w, attemptRename(w, entry as DriverEntry))
  }
}

/**
 * An index read lands: the mask takes it only if its agent is listed and no
 * read issued after it was applied (the spec's rule; the disk itself is
 * checked in `converge`).
 */
function recordIndex(w: World, index: CatalogLocalIndex, issue: number, scope: number) {
  // A read issued in another scope is dropped by the engine's own guards.
  if (scope !== w.scope || !w.listed || issue < w.appliedIssue) return
  w.appliedIssue = issue
  for (const entry of index.entries) {
    if (KEYS.includes(entry.id as Key)) w.model.index.set(entry.id as Key, entry.title)
  }
}

// ─── The controller's rename, played with the real renames module ───

export type RenameOutcome = '200' | '4xx' | '404-200' | 'local-fail'

interface DriverEntry extends PendingRenameEntry {
  id: number
  outcome: RenameOutcome
  attempts: number
}

async function applyLocalTitleOnly(w: World, key: Key, title: string) {
  const scopeAtWrite = w.scope
  await sched(w, `disk rename ${key}=${title}`)
  await w.h.track(w.h.store.renameChat(AGENT, key, title))
  w.lastDiskWriter.set(key, 'rename')
  // The controller asks the current scope to read the index again after any
  // title write (G1 r4-1); its local title only reaches the scope it began in.
  w.h.feeds.refreshLocalIndex(AGENT)
  if (w.scope !== scopeAtWrite) return
  applyTitle(w, key, title)
}

/**
 * The first-send auto-title (controller): judged on the index as the lists
 * last read it (New Chat, no messages), written to disk, then the index is
 * read again (C19-6). The disk check in `converge` is its oracle.
 */
async function autoTitle(w: World, key: Key, title: string) {
  // No send reaches a chat deleted here.
  if (w.deleted.has(key)) return
  const entry = w.h.feeds.mask().localEntries.get(chatKey(key))
  if (entry?.title !== 'New Chat' || entry.messageCount !== 0) return
  // The controller's condition: never over a title the user gave the chat here.
  const userTitled =
    w.renames.current(chatKey(key)) !== undefined ||
    w.renames.settled(chatKey(key)) !== null ||
    w.h.feeds.hasLocalTitle(AGENT, key)
  if (userTitled) return
  count(w, 'ev:auto-title')
  await sched(w, `disk auto-title ${key}=${title}`)
  // The oracle (G1 r4-3): an auto-title never replaces on disk a title this
  // device's rename (or its rollback) wrote; a rollback back to New Chat
  // leaves no such title.
  const onDisk = (await w.h.track(w.h.store.getIndex(AGENT))).chats.find(c => c.id === key)
  if (w.lastDiskWriter.get(key) === 'rename' && onDisk?.title !== 'New Chat') {
    w.violations.push(`auto-title over a renamed title on disk: ${key}`)
  }
  await w.h.track(w.h.store.renameChat(AGENT, key, title))
  w.lastDiskWriter.set(key, 'auto')
  w.h.feeds.refreshLocalIndex(AGENT)
}

/** E-SC: the same user enters another scope (a team switch); feeds and mask start over. */
function changeScope(w: World) {
  w.scope += 1
  for (const map of [w.model.observation, w.model.seqs] as Map<string, unknown>[]) map.clear()
  w.model.local.clear()
  w.model.index.clear()
  w.appliedIssue = 0
  w.h.feeds.enterScope({
    generation: w.scope,
    scope: `scope-${w.scope}`,
    sameUser: true,
    authorityScope: { environmentKey: 'env-test', userId: 'user-test', teamId: 'team-a' },
  })
}

/** E-RM: the chat is deleted here (its rows and local title go; later writes are refused). */
function deleteChat(w: World, key: Key) {
  w.deleted.add(key)
  w.model.local.delete(key)
  w.h.authority.deleted.add(chatKey(key))
  w.h.feeds.removeRow(AGENT, key)
}

async function attemptRename(w: World, entry: DriverEntry) {
  const key = chatKey(entry.chatId as Key)
  if (entry.sending) return
  if (w.renames.current(key) !== entry) return
  entry.sending = true
  entry.attempts += 1
  const answer: '200' | '4xx' | '404' =
    entry.outcome === '4xx'
      ? '4xx'
      : entry.outcome === '404-200' && entry.attempts === 1
        ? '404'
        : '200'
  try {
    await sched(w, `PATCH ${entry.title} reaches the host`)
    if (answer === '200') {
      const applied = w.applied.get(entry.chatId as Key) ?? 0
      if (applied > entry.id) {
        count(w, 'ev:PATCH applied after a newer rename')
        // CE5: the host now holds an older rename's title than the settled one.
        taint(w, entry.chatId as Key, 'CE5')
      }
      w.applied.set(entry.chatId as Key, Math.max(applied, entry.id))
      serverRetitles(w, entry.chatId as Key, entry.title)
    }
    await sched(w, `PATCH ${entry.title} answers ${answer}`)
    const chat = entry.chatId as Key
    const modelCurrent =
      w.model.latest.get(chat) === entry.id && w.model.pending.get(chat)?.id === entry.id
    if (answer === '200') {
      if (entry.attempts > 1) count(w, 'ev:404 then 200')
      const current = w.renames.confirm(key, entry)
      if (!current) {
        count(w, 'ev:late 200 of a superseded rename')
        w.supersededConfirmed.add(entry.chatId as Key)
        // F-2 in the other order: the chain was already rolled back when this 200 landed.
        if (w.rolledBack.has(entry.chatId as Key)) {
          count(w, 'ev:late 200 after the rollback')
          taint(w, entry.chatId as Key, 'F2')
        }
      }
      if (current !== modelCurrent)
        w.violations.push(`module/model disagree on 200 of ${entry.title}`)
      w.confirmedTitles.add(entry.title)
      if (modelCurrent) {
        w.model.pending.delete(chat)
        w.model.settled.set(chat, { title: entry.title, seq: currentCatalogSequence() })
      }
      return
    }
    if (answer === '404') {
      entry.state = 'in-flight'
      return
    }
    w.model.refused.add(entry.title)
    if (w.renames.current(key) !== entry) return
    if (w.model.settled.has(chat)) count(w, 'ev:rollback over a settled rename')
    // F-2: the rollback restores the title before a chain whose superseded rename the server took.
    if (w.supersededConfirmed.has(chat)) taint(w, chat, 'F2')
    w.rolledBack.add(chat)
    w.renames.reject(key, entry)
    if (modelCurrent) w.model.pending.delete(chat)
    // CE2: with no title to roll back to (FIX 3) the refused title stays local.
    if (!entry.previousTitle) exemptFromN1(w, chat, 'CE2', entry.title)
    if (entry.previousTitle) await applyLocalTitleOnly(w, chat, entry.previousTitle)
  } finally {
    entry.sending = false
  }
}

async function rename(w: World, chat: Key, title: string, outcome: RenameOutcome) {
  const key = chatKey(chat)
  const existing = w.renames.current(key)
  let previousTitle: string
  if (existing) {
    previousTitle = existing.previousTitle
  } else {
    const reported = w.reported.get(key)
    if (reported !== undefined && w.renames.reportedTitleIsCurrent(key, reported.issueSeq)) {
      previousTitle = reported.title
    } else {
      await sched(w, `rename ${title} reads the index`)
      const index = await w.h.track(w.h.store.getIndex(AGENT))
      previousTitle = index.chats.find(c => c.id === chat)?.title ?? ''
    }
  }
  // CE4: `existing` was read before the index await; a rename registered meanwhile
  // left its unconfirmed title on disk, and it became this rename's rollback target.
  // Also when it reads the index while a rollback's disk write is still out.
  if (!existing && w.renames.current(key) && previousTitle) {
    exemptFromN1(w, chat, 'CE4', previousTitle)
  }
  if (/^R\d+$/.test(previousTitle) && !w.confirmedTitles.has(previousTitle)) {
    exemptFromN1(w, chat, 'CE4', previousTitle)
  }
  w.counter += 1
  const entry: DriverEntry = {
    agentRef: AGENT,
    chatId: chat,
    title,
    previousTitle,
    state: 'in-flight',
    sending: true,
    failureCount: 0,
    unavailableCount: 0,
    retriesExhausted: false,
    settled: false,
    id: w.counter,
    outcome,
    attempts: 0,
  }
  const replaced = w.renames.register(key, entry)
  const replacedModel = w.model.pending.get(chat)
  w.model.pending.set(chat, { title, id: entry.id })
  w.model.latest.set(chat, entry.id)
  if (outcome === 'local-fail') {
    // The local write fails (binding or disk): the controller hands the key back
    // to the rename it replaced while that one is unsettled, then rethrows.
    await sched(w, `disk rename ${chat}=${title} fails`)
    count(w, 'ev:local write failed')
    // R15 (G1 r1-5): the rename this one replaced was taken by the host, but its
    // 200 came while superseded: nothing pending, nothing settled, host on its title.
    if (replaced?.settled && w.supersededConfirmed.has(chat)) taint(w, chat, 'R15')
    w.renames.restore(key, entry, replaced)
    if (w.model.pending.get(chat)?.id === entry.id) {
      if (replaced && !replaced.settled && replacedModel) {
        w.model.pending.set(chat, replacedModel)
        w.model.latest.set(chat, replacedModel.id)
      } else {
        w.model.pending.delete(chat)
      }
    }
    return
  }
  await applyLocalTitleOnly(w, chat, title)
  entry.sending = false
  await attemptRename(w, entry)
}

// ─── The controller's hydration of a server session ───

async function hydrate(w: World, chat: Key, firstTurn: boolean, autoTitle: string) {
  const catalogTitle = w.h.feeds.catalogTitle(AGENT, chat)
  const activity = w.h.feeds.serverActivityAt(AGENT, chat) ?? T0
  await sched(w, `hydrate ${chat} loads messages`)
  // A fresh hydration with no catalog title starts the entry with the first
  // user turn: the auto-title is on disk from the entry's birth (D-169).
  const entryTitle = catalogTitle || (firstTurn ? autoTitle : '')
  const meta: ChatMetadata = await w.h.track(
    w.h.store.createChat(AGENT, chat, {
      ...(entryTitle ? { title: entryTitle } : {}),
      updatedAt: new Date(activity).toISOString(),
    })
  )
  await sched(w, `hydrate ${chat} created the entry (${meta.title})`)
  await w.h.track(w.h.store.replaceMessages(AGENT, chat, []))
  await sched(w, `hydrate ${chat} replaced messages`)
  upsertHydrated(w, chat, meta)
}

async function appendExisting(w: World, chat: Key) {
  await sched(w, `first send ${chat} creates the chat`)
  const existed = (await w.h.track(w.h.store.getIndex(AGENT))).chats.some(c => c.id === chat)
  const meta: ChatMetadata = await w.h.track(w.h.store.createChat(AGENT, chat, {}))
  // CE6 also through the index: an entry born here is a local candidate that a
  // feed re-reads without any page behind it.
  if (!existed) taint(w, chat, w.listed ? 'CE9' : 'CE6')
  stamp(w, chat)
  w.h.feeds.appendNewEntry(AGENT, meta)
  serverActivity(w, chat, w.clock.now)
}

async function readIndex(w: World) {
  const token = w.h.feeds.beginLocalRead()
  w.readIssue += 1
  const issue = w.readIssue
  const scope = w.scope
  await sched(w, 'facade samples the index')
  const index = await w.h.track(w.h.readIndex(AGENT))
  await sched(w, 'facade index answers')
  recordIndex(w, index, issue, scope)
  w.h.feeds.facadeMerged(AGENT, index, token)
}

// ─── Invariants at rest ───

function expectedRow(w: World, feed: CatalogFeedKey, key: Key) {
  const pending = w.model.pending.get(key)
  return tableTitle({
    observation: w.model.observation.get(cell(feed, key)) ?? null,
    localTitle: w.model.local.get(key) ?? null,
    pending: pending ? { title: pending.title } : null,
    settled: w.model.settled.get(key) ?? null,
    indexTitle: w.model.index.get(key) ?? null,
    placeholder: placeholder(key),
  })
}

/**
 * A head is owed: deferred behind a 429 window (or the gate), or the window is
 * still closed. The feeds are not at rest until it leaves; T-5 is judged then.
 */
function headOwed(w: World, key: Key) {
  const until = w.h.feeds.retryAfterUntil()
  const windowClosed = until !== null && w.clock.now < until
  return FEEDS.some(feed => {
    const state = w.h.feeds.feedState(feed)
    if (!state || !rawRow(w, feed, key)) return false
    return windowClosed || state.deferred !== null || state.pendingHead !== null
  })
}

/** Keys whose rows in some feed hold a page the outbox had not caught up with (F-1). */
function outboxLagging(w: World, key: Key) {
  if (!w.lag) return false
  return FEEDS.some(feed => {
    const observed = w.model.observation.get(cell(feed, key))
    return observed !== undefined && observed.title !== (w.serverTitle.get(key) ?? null)
  })
}

export function checkAtRest(w: World) {
  expect(w.violations).toEqual([])

  // V-1: an agent out of the access list keeps no index sample (V3) and no
  // local title (V13) of its chats.
  if (!w.listed) {
    const sampled = [...w.h.feeds.mask().localEntries.keys()].filter(k => k.startsWith(`${AGENT}:`))
    const titled = KEYS.filter(key => w.h.feeds.hasLocalTitle(AGENT, key))
    expect({ sampled, titled }).toEqual({ sampled: [], titled: [] })
  }

  // K-1: resolving titles emits no request, no IPC and no scheduled work.
  const calls = w.h.server.calls.length
  const reads = w.h.indexReads.length
  const scheduled = w.s.count()
  const shown = new Map<CatalogFeedKey, Map<string, { title: string; titleSource: string }>>()
  for (const feed of FEEDS) {
    const rows = new Map(
      w.h.feeds
        .visibleRows(feed)
        .filter(row => row.agent === AGENT)
        .map(row => [row.chatId, { title: row.title, titleSource: row.titleSource }])
    )
    shown.set(feed, rows)
    w.h.feeds.catalogFeed(feed)
  }
  const catalogTitles = new Map(KEYS.map(key => [key, w.h.feeds.catalogTitle(AGENT, key)]))
  expect({
    calls: w.h.server.calls.length,
    reads: w.h.indexReads.length,
    scheduled: w.s.count(),
  }).toEqual({
    calls,
    reads,
    scheduled,
  })

  for (const key of KEYS) {
    const pending = w.model.pending.get(key)
    const settled = w.model.settled.get(key)
    for (const feed of FEEDS) {
      const row = shown.get(feed)!.get(key)
      if (!row) continue
      // T-1: the table over the model's sources.
      const want = expectedRow(w, feed, key)
      expect({ feed, key, ...row }).toEqual({
        feed,
        key,
        title: want.title,
        titleSource: want.source,
      })
      // T-2: a pending rename shows everywhere.
      if (pending)
        expect({ feed, key, title: row.title }).toEqual({ feed, key, title: pending.title })
      // T-3: a confirmed rename shows over pages up to its confirmation.
      const observed = w.model.observation.get(cell(feed, key))
      if (!pending && settled && (!observed || observed.seq <= settled.seq)) {
        expect({ feed, key, title: row.title }).toEqual({ feed, key, title: settled.title })
      }
      // N-1: a refused rename's title does not come back.
      if (!pending && !maskedForN1(w, key, row.title)) {
        expect({ feed, key, refused: w.model.refused.has(row.title) }).toEqual({
          feed,
          key,
          refused: false,
        })
      }
    }

    // T-2 / T-4 on `catalogTitle`: the first in-chain row (`all` first), unless it is the placeholder.
    let expected: string | null = null
    for (const feed of FEEDS) {
      const raw = rawRow(w, feed, key)
      const state = w.h.feeds.feedState(feed)
      if (!raw || !state || raw.chainId !== state.chain.id) continue
      const resolved = shown.get(feed)!.get(key)!
      expected = resolved.titleSource === 'placeholder' ? null : resolved.title
      break
    }
    expect({ key, catalogTitle: catalogTitles.get(key) }).toEqual({ key, catalogTitle: expected })
    if (pending && expected !== null) expect(expected).toBe(pending.title)

    // T-5: one key, one title, on this device (and in the union, which prefers `all`).
    const all = shown.get('all')!.get(key)
    const own = shown.get('agent:a')!.get(key)
    // T-5 at full rest of k: out only what the spec accepts, until both feeds
    // publish a later head (D-33/F-3, F-2, F-11, CE5, R15), the outbox lag
    // (F-1), and a feed of k that owes a head or sits in the 429 window (F-12).
    const accepted = exemptT5(w, key) || outboxLagging(w, key)
    if (all && own && !accepted && !headOwed(w, key)) {
      expect({ key, all: all.title }).toEqual({ key, all: own.title })
    }
  }
}

/** Liveness: after fresh heads with nothing pending, in-chain rows show the server's title. */
export async function converge(w: World) {
  if (KEYS.some(key => w.model.pending.has(key))) return
  if (!w.listed) accessList(w, true)
  if (w.held) hold(w, false)
  // A 429 left for later may answer the first of these heads: open the window
  // again after them, and ask once more.
  for (let round = 0; round < 6; round += 1) {
    await drain(w)
    advance(w, 61_000)
    await drain(w)
    for (const feed of FEEDS) w.h.feeds.requestHead(feed, { forced: true })
    await drain(w)
  }
  advance(w, 61_000)
  await drain(w)
  checkAtRest(w)
  // I against the disk (G1 r3-3): after a re-read that works, a row whose title
  // comes from the index (no pending, settled, server or local title) shows
  // what the disk holds, whatever order the reads landed in.
  w.failNextIndexRead = false
  w.h.feeds.refreshLocalIndex(AGENT)
  await drain(w)
  checkAtRest(w)
  {
    const disk = await w.h.track(w.h.store.getIndex(AGENT))
    for (const key of KEYS) {
      for (const feed of FEEDS) {
        const row = w.h.feeds.visibleRows(feed).find(r => r.chatId === key)
        if (!row || row.titleSource !== 'local' || w.model.local.has(key)) continue
        const onDisk = disk.chats.find(c => c.id === key)?.title
        expect({ feed, key, title: row.title }).toEqual({ feed, key, title: onDisk })
      }
    }
  }
  // T-4 on disk (G1 r2-1): the placeholder is never stored as a chat's title,
  // unless the server itself titled the chat with that text.
  const disk = await w.h.track(w.h.store.getIndex(AGENT))
  for (const key of KEYS) {
    const title = disk.chats.find(c => c.id === key)?.title
    if (title === placeholder(key) && !w.serverEver.has(title)) {
      expect({ key, diskTitle: title }).toEqual({ key, diskTitle: 'not the placeholder' })
    }
  }
  for (const key of KEYS) {
    const server = w.serverTitle.get(key) ?? null
    if (!server) continue
    for (const feed of FEEDS) {
      const raw = rawRow(w, feed, key)
      const state = w.h.feeds.feedState(feed)
      if (!raw || !state || raw.chainId !== state.chain.id) continue
      const row = w.h.feeds.visibleRows(feed).find(r => r.chatId === key)!
      expect({ feed, key, title: row.title }).toEqual({ feed, key, title: server })
    }
  }
}

// ─── Commands ───

abstract class Command implements fc.AsyncCommand<World, World> {
  constructor(readonly steps: number) {}
  check() {
    return true
  }
  abstract start(w: World): void
  abstract label(): string
  async run(_model: World, w: World) {
    count(w, this.constructor.name)
    this.start(w)
    for (let i = 0; i < this.steps; i += 1) await step(w)
  }
  toString() {
    return `${this.label()}/${this.steps}`
  }
}

export class Head extends Command {
  constructor(
    readonly feed: CatalogFeedKey,
    steps: number
  ) {
    super(steps)
  }
  start(w: World) {
    w.h.feeds.requestHead(this.feed, { forced: true })
  }
  label() {
    return `Head(${this.feed})`
  }
}

export class Tail extends Command {
  start(w: World) {
    w.h.feeds.loadMore('all')
  }
  label() {
    return 'Tail(all)'
  }
}

export class IndexRead extends Command {
  start(w: World) {
    op(w, readIndex(w))
  }
  label() {
    return 'IndexRead(a)'
  }
}

export class Rename extends Command {
  constructor(
    readonly key: Key,
    readonly outcome: RenameOutcome,
    steps: number
  ) {
    super(steps)
  }
  start(w: World) {
    w.counter += 1
    op(w, rename(w, this.key, `R${w.counter}`, this.outcome))
  }
  label() {
    return `Rename(${this.key}, ${this.outcome})`
  }
}

export class Hydrate extends Command {
  constructor(
    readonly key: Key,
    readonly firstTurn: boolean,
    steps: number
  ) {
    super(steps)
  }
  start(w: World) {
    w.counter += 1
    op(w, hydrate(w, this.key, this.firstTurn, `A${w.counter}`))
  }
  label() {
    return `Hydrate(${this.key}${this.firstTurn ? ', turn 1' : ''})`
  }
}

export class AppendExisting extends Command {
  constructor(
    readonly key: Key,
    steps: number
  ) {
    super(steps)
  }
  start(w: World) {
    op(w, appendExisting(w, this.key))
  }
  label() {
    return `AppendExisting(${this.key})`
  }
}

/** The title a list shows for the chat, from the engine's own reads. */
function shownTitle(w: World, key: Key): string | null {
  for (const feed of TARGETS) {
    const row = w.h.feeds.visibleRows(feed).find(r => r.agent === AGENT && r.chatId === key)
    if (row) return row.title
  }
  return null
}

export class NavTitle extends Command {
  constructor(
    readonly key: Key,
    steps: number
  ) {
    super(steps)
  }
  /** Opening the chat from a list: the title is the one the list shows (T1). */
  start(w: World) {
    upsertProvisional(w, this.key, shownTitle(w, this.key) ?? '')
  }
  label() {
    return `NavTitle(${this.key})`
  }
}

export class Provisional extends Command {
  constructor(
    readonly key: Key,
    readonly titled: boolean,
    steps: number
  ) {
    super(steps)
  }
  /** A deep link or a notification: its title, when it carries one, is the list's. */
  start(w: World) {
    upsertProvisional(w, this.key, this.titled ? (shownTitle(w, this.key) ?? '') : '')
  }
  label() {
    return `Provisional(${this.key}${this.titled ? '' : ', untitled'})`
  }
}

export class Bump extends Command {
  constructor(
    readonly key: Key,
    steps: number
  ) {
    super(steps)
  }
  start(w: World) {
    if (!TARGETS.some(feed => present(w, feed, this.key))) return
    stamp(w, this.key)
    w.h.feeds.bumpActivity(AGENT, this.key, w.clock.now)
    serverActivity(w, this.key, w.clock.now)
  }
  label() {
    return `Bump(${this.key})`
  }
}

export class RemoteRetitle extends Command {
  constructor(
    readonly key: Key,
    steps: number
  ) {
    super(steps)
  }
  start(w: World) {
    w.counter += 1
    w.model.remote.add(this.key)
    exemptFromT5(w, this.key, 'REMOTE')
    serverRetitles(w, this.key, `X${w.counter}`)
  }
  label() {
    return `RemoteRetitle(${this.key})`
  }
}

export class Settle implements fc.AsyncCommand<World, World> {
  check() {
    return true
  }
  async run(_model: World, w: World) {
    count(w, 'Settle')
    await drain(w)
    checkAtRest(w)
  }
  toString() {
    return 'Settle'
  }
}

// ─── Access list, holds, the 429 window and time ───

/** E-AN: agent `a` leaves the access list, or comes back. */
function accessList(w: World, listed: boolean) {
  if (w.listed === listed) return
  w.listed = listed
  w.h.authority.agentNames = listed ? [AGENT, 'f'] : ['f']
  if (!listed) {
    // Its rows leave every feed, and its local titles and index sample go; no
    // read issued before it left is taken afterwards.
    w.model.local.clear()
    w.model.index.clear()
    w.readIssue += 1
    w.appliedIssue = w.readIssue
    for (const feed of FEEDS) {
      for (const key of KEYS) {
        w.model.observation.delete(cell(feed, key))
        w.model.seqs.delete(cell(feed, key))
      }
    }
  }
  w.h.feeds.agentNamesChanged()
}

/** E-HO: host `a` is held (its rows leave until a forced head), or released. */
function hold(w: World, held: boolean) {
  if (w.held === held) return
  w.held = held
  if (held) {
    w.h.authority.blocked.add(AGENT)
    for (const feed of FEEDS) {
      for (const key of KEYS) {
        w.model.observation.delete(cell(feed, key))
        w.model.seqs.delete(cell(feed, key))
      }
    }
    w.h.feeds.hideAgent(AGENT)
    return
  }
  w.h.authority.blocked.delete(AGENT)
  w.h.feeds.releaseHosts([AGENT])
}

/** Moves the engine's clock and runs the timers that came due. */
function advance(w: World, ms: number) {
  w.clock.now += ms
  for (;;) {
    const due = w.clock.timers
      .filter(timer => timer.due <= w.clock.now)
      .sort((a, b) => a.due - b.due)[0]
    if (!due) return
    w.clock.timers = w.clock.timers.filter(timer => timer !== due)
    due.run()
  }
}

export class AccessList extends Command {
  constructor(
    readonly listed: boolean,
    steps: number
  ) {
    super(steps)
  }
  start(w: World) {
    accessList(w, this.listed)
  }
  label() {
    return this.listed ? 'AgentReturns(a)' : 'AgentLeaves(a)'
  }
}

export class Hold extends Command {
  constructor(
    readonly held: boolean,
    steps: number
  ) {
    super(steps)
  }
  start(w: World) {
    hold(w, this.held)
  }
  label() {
    return this.held ? 'Hold(a)' : 'Release(a)'
  }
}

/** The next catalog request answers 429: a window for every head of the user. */
export class RateLimit extends Command {
  start(w: World) {
    w.h.server.failNext(w.limited)
  }
  label() {
    return 'RateLimit'
  }
}

export class AdvanceTime extends Command {
  start(w: World) {
    advance(w, 31_000)
  }
  label() {
    return 'AdvanceTime(31s)'
  }
}

/** The engine's next read of the agent's index fails (a later event retries it). */
export class AutoTitle extends Command {
  constructor(
    readonly key: Key,
    steps: number
  ) {
    super(steps)
  }
  start(w: World) {
    w.counter += 1
    op(w, autoTitle(w, this.key, `T${w.counter}`))
  }
  label() {
    return `AutoTitle(${this.key})`
  }
}

export class Scope extends Command {
  start(w: World) {
    changeScope(w)
  }
  label() {
    return 'Scope(team switch)'
  }
}

export class Delete extends Command {
  constructor(
    readonly key: Key,
    steps: number
  ) {
    super(steps)
  }
  start(w: World) {
    deleteChat(w, this.key)
  }
  label() {
    return `Delete(${this.key})`
  }
}

export class FailIndexRead extends Command {
  start(w: World) {
    w.failNextIndexRead = true
  }
  label() {
    return 'FailIndexRead(a)'
  }
}

/** Two hydrations of one chat (the selection and the reconcile) at once. */
export class HydrateTwice extends Command {
  constructor(
    readonly key: Key,
    readonly firstTurn: boolean,
    steps: number
  ) {
    super(steps)
  }
  start(w: World) {
    w.counter += 1
    const autoTitle = `A${w.counter}`
    op(w, hydrate(w, this.key, this.firstTurn, autoTitle))
    op(w, hydrate(w, this.key, this.firstTurn, autoTitle))
  }
  label() {
    return `HydrateTwice(${this.key}${this.firstTurn ? ', turn 1' : ''})`
  }
}

const keyArb = fc.constantFrom<Key>(...KEYS)
const stepsArb = fc.integer({ min: 0, max: 3 })

export const commandArbs = [
  fc.tuple(fc.constantFrom<CatalogFeedKey>(...FEEDS), stepsArb).map(([f, s]) => new Head(f, s)),
  stepsArb.map(s => new Tail(s)),
  stepsArb.map(s => new IndexRead(s)),
  fc
    .tuple(keyArb, fc.constantFrom<RenameOutcome>('200', '4xx', '404-200'), stepsArb)
    .map(([k, o, s]) => new Rename(k, o, s)),
  fc.tuple(keyArb, fc.boolean(), stepsArb).map(([k, t, s]) => new Hydrate(k, t, s)),
  fc.tuple(keyArb, stepsArb).map(([k, s]) => new AppendExisting(k, s)),
  fc.tuple(keyArb, stepsArb).map(([k, s]) => new NavTitle(k, s)),
  fc.tuple(keyArb, fc.boolean(), stepsArb).map(([k, t, s]) => new Provisional(k, t, s)),
  fc.tuple(keyArb, stepsArb).map(([k, s]) => new Bump(k, s)),
  fc.tuple(keyArb, stepsArb).map(([k, s]) => new RemoteRetitle(k, s)),
  fc.tuple(fc.boolean(), stepsArb).map(([l, s]) => new AccessList(l, s)),
  fc.tuple(fc.boolean(), stepsArb).map(([h, s]) => new Hold(h, s)),
  stepsArb.map(s => new RateLimit(s)),
  stepsArb.map(s => new AdvanceTime(s)),
  stepsArb.map(s => new FailIndexRead(s)),
  fc.tuple(keyArb, stepsArb).map(([k, s]) => new AutoTitle(k, s)),
  stepsArb.map(s => new Scope(s)),
  fc.tuple(keyArb, stepsArb).map(([k, s]) => new Delete(k, s)),
  fc.tuple(keyArb, fc.boolean(), stepsArb).map(([k, t, s]) => new HydrateTwice(k, t, s)),
  fc.tuple(keyArb, stepsArb).map(([k, s]) => new Rename(k, 'local-fail', s)),
  fc.constant(new Settle()),
]

/**
 * Weighted toward several renames of one chat with pages, reads and
 * hydrations in between: the token question of the settled renames.
 */
export const tokenCommandArbs = [
  ...Array.from({ length: 4 }, () =>
    fc
      .tuple(
        fc.constant<Key>('k1'),
        fc.constantFrom<RenameOutcome>('200', '4xx', '404-200', 'local-fail'),
        stepsArb
      )
      .map(([k, o, s]) => new Rename(k, o, s))
  ),
  fc.tuple(fc.boolean(), stepsArb).map(([h, s]) => new Hold(h, s)),
  fc.tuple(fc.boolean(), stepsArb).map(([l, s]) => new AccessList(l, s)),
  fc
    .tuple(fc.constant<Key>('k1'), fc.boolean(), stepsArb)
    .map(([k, t, s]) => new HydrateTwice(k, t, s)),
  fc.tuple(fc.constantFrom<CatalogFeedKey>(...FEEDS), stepsArb).map(([f, s]) => new Head(f, s)),
  stepsArb.map(s => new Tail(s)),
  stepsArb.map(s => new IndexRead(s)),
  fc.tuple(fc.constant<Key>('k1'), fc.boolean(), stepsArb).map(([k, t, s]) => new Hydrate(k, t, s)),
  fc.constant(new Settle()),
]

export const initArb = fc.record({
  k1Server: fc.constantFrom<string | null>(null, 'S1', placeholder('k1')),
  k2Server: fc.constantFrom<string | null>(null, 'S2'),
  k1Index: fc.constantFrom<string | null>(null, 'Saved', 'New Chat'),
  k2Index: fc.constantFrom<string | null>(null, 'Saved2'),
  lag: fc.boolean(),
  recentLocalActivity: fc.constant(false),
})

export type Init = typeof initArb extends fc.Arbitrary<infer T> ? T : never

// ─── Setup ───

export const commandTotals = new Map<string, number>()

export async function createWorld(s: fc.Scheduler, init: Init): Promise<World> {
  const fillers: SessionCatalogDbRow[] = Array.from({ length: 55 }, (_, i) =>
    dbRow('f', `f-${String(i).padStart(3, '0')}`, T0 - (i + 1) * 1000)
  )
  const w = {} as World
  const clock: World['clock'] = { now: Date.now(), timers: [], next: 0 }
  const h = await createFeedsHarness({
    clock: {
      now: () => clock.now,
      setTimer: (run, ms) => {
        clock.next += 1
        clock.timers.push({ due: clock.now + ms, run, id: clock.next })
        return clock.next
      },
      clearTimer: handle => {
        clock.timers = clock.timers.filter(timer => timer.id !== handle)
      },
    },
    agents: [AGENT, 'f'],
    local: async store => {
      // Opened here before (hydrated): the entry carries the server's activity.
      // `recentLocalActivity` makes it a chat used here within the outbox grace.
      const activity = (at: number) =>
        init.recentLocalActivity ? {} : { updatedAt: new Date(at).toISOString() }
      if (init.k1Index !== null) {
        await store.createChat(AGENT, 'k1', { title: init.k1Index, ...activity(K1_AT) })
      }
      if (init.k2Index !== null) {
        await store.createChat(AGENT, 'k2', { title: init.k2Index, ...activity(K2_AT) })
      }
    },
    readGate: agent => {
      // Called as the engine issues the read (right after `beginLocalRead`).
      w.readIssue += 1
      w.gateIssue = w.readIssue
      w.gateScope = w.scope
      return sched(w, `engine samples index ${agent}`).then(() => undefined)
    },
    readDeliver: (agent, read) => {
      const issue = w.gateIssue
      const scope = w.gateScope
      return read
        .then(index => w.s.schedule(Promise.resolve(index), `engine index ${agent} answers`))
        .then(index => {
          // An index read that fails is lost; the next event that asks reads again (C19-6).
          if (agent === AGENT && w.failNextIndexRead) {
            w.failNextIndexRead = false
            count(w, 'ev:index read failed')
            throw new Error('index read failed')
          }
          if (agent === AGENT) recordIndex(w, index, issue, scope)
          return index
        })
    },
    onPublish: publication => onPublish(w, publication),
    pendingRename: (agent, chatId) => w.renames.pending(`${agent}:${chatId}`),
    settledRename: (agent, chatId) => w.renames.settled(`${agent}:${chatId}`),
  })
  h.server.setRows([
    dbRow(AGENT, 'k1', K1_AT, { title: init.k1Server }),
    ...fillers,
    dbRow(AGENT, 'k2', K2_AT, { title: init.k2Server }),
  ])
  vi.stubGlobal('window', {
    clerum: {
      catalog: {
        listSessions: (query: { agent?: string; cursor?: string }) =>
          sched(w, `page ${query.agent ?? 'all'} ${query.cursor ? 'tail' : 'head'}`).then(() =>
            h.server.listSessions(query)
          ),
      },
    },
  })
  Object.assign(w, {
    h,
    s,
    renames: createSessionRenames(),
    lag: init.lag,
    listed: true,
    held: false,
    failNextIndexRead: false,
    scope: 1,
    deleted: new Set(),
    lastDiskWriter: new Map(),
    readIssue: 0,
    gateIssue: 0,
    gateScope: 1,
    appliedIssue: 0,
    clock,
    limited: await rateLimited('30'),
    serverTitle: new Map<Key, string | null>([
      ['k1', init.k1Server],
      ['k2', init.k2Server],
    ]),
    reported: new Map(),
    outbox: new Map(),
    applied: new Map(),
    supersededConfirmed: new Set(),
    serverEver: new Set([init.k1Server, init.k2Server].filter((t): t is string => !!t)),
    rolledBack: new Set(),
    confirmedTitles: new Set(),
    model: {
      pending: new Map(),
      latest: new Map(),
      settled: new Map(),
      observation: new Map(),
      local: new Map(),
      index: new Map(),
      refused: new Set(),
      remote: new Set(),
      seqs: new Map(),
      tainted: new Map(),
      n1Exempt: new Map(),
      t5Exempt: new Map(),
    },
    ops: [],
    violations: [],
    counter: 0,
    commandsRun: new Map(),
  } satisfies World)
  for (const feed of FEEDS) h.feeds.mountFeed(feed)
  h.feeds.setLoadMenuData(true)
  h.feeds.enterScope({
    generation: 1,
    scope: 'scope-a',
    sameUser: true,
    authorityScope: {
      environmentKey: 'env-test',
      userId: 'user-test',
      teamId: 'team-a',
    },
  })
  await drain(w)
  return w
}

export async function runWorld(
  s: fc.Scheduler,
  init: Init,
  commands: Iterable<fc.AsyncCommand<World, World>>
) {
  const w = await createWorld(s, init)
  try {
    checkAtRest(w)
    await fc.asyncModelRun(() => ({ model: w, real: w }), commands)
    await drain(w)
    checkAtRest(w)
    await converge(w)
  } finally {
    for (const [name, n] of w.commandsRun)
      commandTotals.set(name, (commandTotals.get(name) ?? 0) + n)
    w.h.feeds.dispose()
    vi.unstubAllGlobals()
  }
}

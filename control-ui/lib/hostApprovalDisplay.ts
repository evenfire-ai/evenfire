/**
 * What the Approvals tab shows, and the Host-changed notice.
 *
 * The tab shows one Host object, composed from its loads and its own writes,
 * so that it never shows stale or another agent's values when loads and
 * writes race.
 *
 * **Loads.** Each load takes a new epoch and is tagged with the Host. A load
 * applies only if it is the newest load this state started and its data is
 * this state's Host. A state's Host is fixed: the tab makes a state per agent.
 *
 * **Write groups** (spec §6.9 "Display state"). A write's group owns these
 * keys of the composed Host's `spec.approval`:
 * - `settings` (the off switch, the "Modes and channels" card, and a per-tool
 *   first save through its policy): `modeCeiling`, `defaultPolicy` and
 *   `channels`;
 * - `tools` (the per-tool save): `tools`.
 * Every other key, in or out of `spec.approval`, comes from loads only.
 *
 * A write's time is when it settles: the tab calls `applyWrite` once, with the
 * groups the write seeds and the stored Host its PUT answered or, after an
 * unanswered PUT, its re-read. Each successful write takes the next number of
 * the state's write sequence, and each group it seeds keeps exactly what the
 * write stored for the group's keys, an absent key included. A load records
 * the sequence number when it starts; when it lands, a group whose last write
 * settled after that keeps the write's values, and the load supplies every
 * other key. So each group shows its own write's values until a load that
 * started after that write lands.
 *
 * **Generations.** Two answers can arrive in the other order than the server
 * applied them. A write seeds the settings group only when its
 * `metadata.generation` is not lower than that of the group's current source:
 * its last write when that settled after the shown load started, else the
 * shown load. An answer or a source without a generation seeds as before. The
 * tools group takes no generation.
 *
 * **Block existence.** Whether `spec.approval` exists is no group's key: it
 * comes from the last settled write of any group when that settled after the
 * shown load started, else from the shown load. `view()` also gives the
 * settings group's source, the block existence and generation of the write or
 * load that last seeded it, for the card's base.
 *
 * **Host changed.** `notifyHostChanged` tells every Approvals tab of that
 * agent, in this document at once and in the other documents (browser tabs) of
 * this Control UI through a `BroadcastChannel`, to load again.
 */
import type { HostResource } from './api'
import { approvalBlockOf } from './approvalEffective'
import { isPlainObject } from './unknownValue'

export type WriteGroup = 'settings' | 'tools'

/** A load's place in its state: its epoch, and the write sequence when it started. */
export type ApprovalLoadToken = { epoch: number; seqAtStart: number }

export type ApprovalTabState = {
  /** Starts a load: it takes a new epoch, and every older load stops counting. */
  startLoad(): ApprovalLoadToken
  /**
   * Whether `token` is still the newest load this state started. A load
   * stays the newest after it lands, until another starts. The tab shows a
   * failed load's error, and releases Save, only for the newest load, which
   * supersedes every older one.
   */
  isNewestLoad(token: ApprovalLoadToken): boolean
  /**
   * Applies a landed load. False, with nothing changed, when `token` is not
   * the newest load this state started or `data` is not this state's Host.
   */
  applyLoad(token: ApprovalLoadToken, data: HostResource): boolean
  /**
   * Records a settled successful write and seeds the keys of each group in
   * `groups` from `stored`: the settings group only when `stored` is not of
   * a lower generation than the group's source (the header). True when it is
   * recorded, an older answer the settings group refused included: it still
   * takes a sequence number, seeds its other groups and says whether the
   * block exists. Recorded writes count even while no load has landed
   * (`snapshot()` is then still null, and the first load to land shows their
   * values if it started before them). False, with nothing recorded, when
   * `stored` is not this state's Host.
   */
  applyWrite(groups: readonly WriteGroup[], stored: HostResource): boolean
  /**
   * The composed Host: null until a load has applied. Each applied load or
   * write replaces it with a new object, and nothing else changes it. The
   * state tells no one of a change: the caller reads it again after an
   * `applyLoad` or `applyWrite` that returned true. Read-only.
   */
  snapshot(): HostResource | null
  /**
   * The composed Host and the settings group's source, from one composition,
   * so they never disagree: null until a load has applied. Read-only.
   */
  view(): ApprovalDisplayView | null
}

/** What the tab shows: the composed Host, and where its settings group came from. */
export type ApprovalDisplayView = {
  host: HostResource
  /**
   * The source that last seeded the settings group: the last settings write
   * when it settled after the shown load started, else the shown load.
   * `blockExists` is whether that source had `spec.approval`; `generation` is
   * its `metadata.generation`, undefined when it had none. A tools-only write
   * never moves it.
   */
  settingsSource: { blockExists: boolean; generation: number | undefined }
}

/** One key of a group, as a write stored it: present with its value, or absent. */
type Leaf = { present: true; value: unknown } | { present: false }

/** What a source (a load, or a write's stored Host) holds for the settings group. */
type SettingsValues = {
  block: boolean
  generation: number | undefined
  modeCeiling: Leaf
  defaultPolicy: Leaf
  channels: Leaf
}

/** A recorded write: its sequence number and what it stored. */
type Recorded<T> = { seq: number; values: T }

/** Every Control UI browser tab, of whatever build, posts and listens on this name. */
const HOST_CHANGED_CHANNEL = 'control-ui-host-approval-changed'

/**
 * The last epoch taken, by any state. Every load of every state takes the
 * next one, so a load token counts only in the state that started it, even
 * when the tab makes a new state for an agent it shows again. Never reset:
 * the epochs only have to differ.
 */
let lastEpoch = 0
const hostChangedListeners = new Map<string, Set<() => void>>()
let hostChangedChannel: BroadcastChannel | null = null

/**
 * Whether `resource` is agent `host`. A Host object always carries its name;
 * one without it cannot be shown to be this agent's, so it is refused.
 */
function isHost(resource: unknown, host: string): boolean {
  return (
    isPlainObject(resource) && isPlainObject(resource.metadata) && resource.metadata.name === host
  )
}

function leafOf(block: Record<string, unknown> | undefined, key: string): Leaf {
  return block !== undefined && Object.prototype.hasOwnProperty.call(block, key)
    ? { present: true, value: structuredClone(block[key]) }
    : { present: false }
}

/**
 * `metadata.generation`, when the source carries a number there. Shared with
 * the card save's raise guard (./hostApprovalSave step 6), which compares a
 * fresh read's generation with the card's base generation, taken from
 * `settingsSource` and so read here too.
 */
export function generationOf(source: HostResource): number | undefined {
  const generation = source.metadata?.generation
  return typeof generation === 'number' ? generation : undefined
}

function settingsValuesOf(source: HostResource): SettingsValues {
  const block = approvalBlockOf(source)
  return {
    block: block !== undefined,
    generation: generationOf(source),
    modeCeiling: leafOf(block, 'modeCeiling'),
    defaultPolicy: leafOf(block, 'defaultPolicy'),
    channels: leafOf(block, 'channels'),
  }
}

/** Whether generation `next` is known to be lower than `current`. */
function isOlder(next: number | undefined, current: number | undefined): boolean {
  return next !== undefined && current !== undefined && next < current
}

function setLeaf(block: Record<string, unknown>, key: string, leaf: Leaf): void {
  if (leaf.present) block[key] = structuredClone(leaf.value)
  else delete block[key]
}

/**
 * The display state of one Approvals tab for agent `host`.
 *
 * It checks data only against its own Host. A continuation that still holds
 * the state of an agent the tab no longer shows gets `true` from it, so the
 * tab checks that the state is its current one before it writes component
 * state.
 */
export function createApprovalTabState(host: string): ApprovalTabState {
  /** The epoch of the newest load this state started. */
  let newestEpoch = 0
  /** The write sequence: successful writes recorded so far. */
  let seq = 0
  /** The last recorded write of any group, and whether its stored Host had the block. */
  let lastWrite: Recorded<{ block: boolean }> | null = null
  /** The last write that seeded the settings group. */
  let settingsWrite: Recorded<SettingsValues> | null = null
  /** The last write that seeded the tools group. */
  let toolsWrite: Recorded<{ tools: Leaf }> | null = null
  /** The load shown, and the write sequence when it started. */
  let shown: { data: HostResource; seqAtStart: number } | null = null
  let composed: ApprovalDisplayView | null = null

  /** Whether `write` settled after the shown load started (before any load, every write does). */
  function afterShown(write: { seq: number } | null): boolean {
    return write !== null && (shown === null || write.seq > shown.seqAtStart)
  }

  /** The settings group's generation now: its last write's, else the shown load's. */
  function settingsGeneration(): number | undefined {
    if (settingsWrite && afterShown(settingsWrite)) return settingsWrite.values.generation
    return shown ? generationOf(shown.data) : undefined
  }

  function compose(): void {
    if (!shown) return
    const next = structuredClone(shown.data)
    const settings =
      settingsWrite && afterShown(settingsWrite)
        ? settingsWrite.values
        : settingsValuesOf(shown.data)
    const blockExists =
      lastWrite && afterShown(lastWrite)
        ? lastWrite.values.block
        : approvalBlockOf(shown.data) !== undefined
    if (!blockExists) {
      // The source of block existence stored none, so no group's key has a place.
      if (isPlainObject(next.spec)) delete next.spec.approval
    } else {
      // A write may say the block exists over a load that has none: the
      // groups' keys then go into an empty block, with no load-only keys.
      const block = approvalBlockOf(next) ?? {}
      setLeaf(block, 'modeCeiling', settings.modeCeiling)
      setLeaf(block, 'defaultPolicy', settings.defaultPolicy)
      setLeaf(block, 'channels', settings.channels)
      if (toolsWrite && afterShown(toolsWrite)) setLeaf(block, 'tools', toolsWrite.values.tools)
      next.spec = { ...(isPlainObject(next.spec) ? next.spec : {}), approval: block }
    }
    composed = {
      host: next,
      settingsSource: { blockExists: settings.block, generation: settings.generation },
    }
  }

  function isNewestLoad(token: ApprovalLoadToken): boolean {
    return token.epoch === newestEpoch
  }

  return {
    startLoad() {
      lastEpoch += 1
      newestEpoch = lastEpoch
      return { epoch: newestEpoch, seqAtStart: seq }
    },
    isNewestLoad,
    applyLoad(token, data) {
      if (!isNewestLoad(token) || !isHost(data, host)) return false
      shown = { data: structuredClone(data), seqAtStart: token.seqAtStart }
      compose()
      return true
    },
    applyWrite(groups, stored) {
      if (!isHost(stored, host)) return false
      seq += 1
      const block = approvalBlockOf(stored)
      lastWrite = { seq, values: { block: block !== undefined } }
      if (groups.includes('tools')) toolsWrite = { seq, values: { tools: leafOf(block, 'tools') } }
      if (groups.includes('settings')) {
        const values = settingsValuesOf(stored)
        // An older answer than the group's source arrived late: the source
        // already holds what the server applied after it.
        if (!isOlder(values.generation, settingsGeneration())) settingsWrite = { seq, values }
      }
      compose()
      return true
    },
    snapshot: () => composed?.host ?? null,
    view: () => composed,
  }
}

function isBrowser(): boolean {
  return typeof window !== 'undefined'
}

/** The pattern of readRequestCache's channel: opened lazily, only in a browser that has one. */
function ensureHostChangedChannel(): BroadcastChannel | null {
  if (!isBrowser() || typeof BroadcastChannel === 'undefined') return null
  if (!hostChangedChannel) {
    hostChangedChannel = new BroadcastChannel(HOST_CHANGED_CHANNEL)
    hostChangedChannel.onmessage = event => {
      // Only this module posts here, always with the agent's name; a message
      // without one names no agent that a tab could load. A notice heard is
      // never posted again: two browser tabs would make each other load forever.
      const host = (event.data as { host?: unknown } | null)?.host
      if (typeof host === 'string') tellHostChangedListeners(host)
    }
  }
  return hostChangedChannel
}

function tellHostChangedListeners(host: string): void {
  const listeners = hostChangedListeners.get(host)
  if (!listeners) return
  for (const listener of Array.from(listeners)) {
    try {
      listener()
    } catch (error) {
      // A listener's bug must not keep the other tabs, here or in other
      // browser tabs, from loading again. control-ui has no client logger: its
      // client code reports caught errors with console.warn (lib/api.ts).
      console.warn(
        `Host-changed notice for agent ${host}: a listener threw; the other listeners were still told.`,
        error
      )
    }
  }
}

/**
 * Tells every Approvals tab of agent `host` to load again: in this document at
 * once, and in the other documents of this Control UI through the channel,
 * whose payload is `{ host }`. A channel never hears its own message, so this
 * document's tabs hear it once.
 */
export function notifyHostChanged(host: string): void {
  tellHostChangedListeners(host)
  ensureHostChangedChannel()?.postMessage({ host })
}

/**
 * Calls `listener` on every notice for agent `host`, from this document or
 * another. A listener that throws is reported to the console, and the others
 * are still called. Returns the unsubscribe function.
 */
export function subscribeHostChanged(host: string, listener: () => void): () => void {
  // Opened now, not on the first notice: a document that only listens must
  // still hear the others.
  ensureHostChangedChannel()
  let listeners = hostChangedListeners.get(host)
  if (!listeners) {
    listeners = new Set()
    hostChangedListeners.set(host, listeners)
  }
  listeners.add(listener)
  const own = listeners
  return () => {
    own.delete(listener)
    if (own.size === 0 && hostChangedListeners.get(host) === own) {
      hostChangedListeners.delete(host)
    }
  }
}

/** Test-only: forgets every Host-changed listener and closes the channel; the next use opens a new one. */
export function __resetHostApprovalDisplayForTests(): void {
  hostChangedListeners.clear()
  if (hostChangedChannel) {
    hostChangedChannel.close()
    hostChangedChannel = null
  }
}

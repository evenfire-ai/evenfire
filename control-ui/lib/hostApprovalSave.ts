/**
 * The three approval writes of the Approvals tab, and the clock their requests
 * time out on: the per-tool save, the Modes and channels card's save, and "Set
 * to Manual now". Comments number each protocol's steps (the per-tool save's
 * 2–14, the card save's 2–14, the switch's 1–7); a number labels the code that
 * takes that step, or names the caller's part.
 *
 * The store orders the writes, not the browser. Every PUT carries the version
 * of its own fresh read, so control-api answers 409 when anything wrote the
 * Host since, and the write starts again from a new read. Each write sends
 * only its own leaves: the per-tool save the `tools.<name>` leaves the admin
 * changed (and `defaultPolicy` on a first save), the card save each setting
 * it owns that the admin changed (the highest mode, `defaultPolicy`, and each
 * channel's switch, listed people and `enabled`; and `defaultPolicy` on a
 * first save), the switch `modeCeiling: manual`. Every other value is the fresh read's. Every
 * comparison is on effective values (./approvalEffective). The one write
 * that sends no leaf of its own is the switch's removal of an empty
 * `spec.approval` its own write may have left behind (spec §6.3 B1), which
 * carries the version of a read that showed that block.
 *
 * Requests go through the real `lib/api` client. Each carries its own signal,
 * so no read joins another read in flight, and that signal is aborted on the
 * clock `getApprovalClock()` returns (a virtual one in tests): after 10 s in
 * the per-tool and card saves, after 8 s in the switch. The switch's backoff
 * and its 20 s budget run on the same clock.
 *
 * `saveTools` and `saveSettings` keep no draft or outcome between calls:
 * their callers own single-flight, the draft, the dialogs and every message
 * on screen. The switch is single-flight per Host for the whole page, so it
 * keeps the running switches here (step 1); its caller owns the report (step
 * 7). Two page-wide counts per Host keep a card raise and the switch of the
 * same browser tab from racing (spec §6.3 B1): the switch runs started, which
 * the card save checks before each PUT (its step 7), and the card saves that
 * raise and have a PUT in flight, which the switch reads as each of its reads
 * is sent, and waits on when that read finds Manual (its step 3).
 */
import { HOST_RELOAD_TO_SAVE_MESSAGE } from '@constants/hostDetails'
import { type HostResource, REQUEST_TIMED_OUT_MESSAGE, apiSend, getHost } from './api'
import {
  type CardSettings,
  type EffectiveApproval,
  type EffectiveChannel,
  type HighestMode,
  type MessagingChannel,
  SESSION_CHANNEL_TYPES,
  approvalBlockOf,
  cardSettingDifferences,
  cardSettingsOf,
  effectiveApproval,
  toolsEqual,
} from './approvalEffective'
import {
  type CardLooseningLine,
  type LooseningItem,
  cardLinesConfirmed,
  cardLooseningLines,
  looseningItems,
  looseningItemsConfirmed,
} from './approvalLoosening'
import { generationOf } from './hostApprovalDisplay'
import { type ManifestSignal, manifestSignal } from './hostManifestSignal'
import { isPlainObject, messageOf } from './unknownValue'

export type ApprovalClock = {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export type ApprovalRandom = () => number

export const realApprovalClock: ApprovalClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
}

let approvalClock: ApprovalClock = realApprovalClock
let approvalRandom: ApprovalRandom = Math.random
/** The switch's step 1: the switch running for each Host in this page. */
const runningSwitches = new Map<string, Promise<OffSwitchOutcome>>()
/** Told whenever a switch starts or ends, for any Host. */
const settingManualListeners = new Set<() => void>()
/** The switch runs started for each Host in this page (`switchRunsStarted`). */
const switchRunCounts = new Map<string, number>()
/**
 * The card saves of each Host that raise something and have a PUT in flight
 * (`raisingSavesInFlight`), one token each rather than a number: a save that
 * settles after a test reset then removes nothing a later save counted.
 */
const raisingSaves = new Map<string, Set<symbol>>()
/** Told once when a Host's raising saves drop to none (`waitForRaisingSaves`). */
const raisingSavesSettledListeners = new Map<string, Set<() => void>>()

/** The clock and random source the approval protocols run on. */
export function getApprovalClock(): { clock: ApprovalClock; random: ApprovalRandom } {
  return { clock: approvalClock, random: approvalRandom }
}

/** Test-only: runs the protocols on `clock` and `random` until the reset. */
export function __setApprovalClockForTests(clock: ApprovalClock, random: ApprovalRandom): void {
  approvalClock = clock
  approvalRandom = random
}

/**
 * Test-only: restores the real clock and random source, and forgets every
 * running switch, every `subscribeSettingManual` listener, both per-Host
 * counts (the switch runs started and the raising card saves in flight) and
 * every `waitForRaisingSaves` waiting on the second. A run or save already
 * started still ends, on the clock it started with, but no longer holds its
 * Host's slot or count, or notifies anyone; a wait already started ends only
 * at its deadline.
 */
export function __resetHostApprovalSaveForTests(): void {
  approvalClock = realApprovalClock
  approvalRandom = Math.random
  runningSwitches.clear()
  settingManualListeners.clear()
  switchRunCounts.clear()
  raisingSaves.clear()
  raisingSavesSettledListeners.clear()
}

/** How long each request of a per-tool save may take before its timer aborts it. */
const PER_TOOL_REQUEST_TIMEOUT_MS = 10_000
/** Step 8: read-and-PUT pairs before giving up. */
const PER_TOOL_MAX_ATTEMPTS = 3

/** Step 4, for `{ kind: 'conflict' }`. */
export const TOOLS_CHANGED_MESSAGE =
  'These settings changed since you opened them. Reload to see the latest.'
/** Step 3, for `{ kind: 'created_elsewhere' }`. */
export const APPROVAL_CREATED_ELSEWHERE_MESSAGE =
  "This agent's approval settings were just created elsewhere. Reload to see them."
const MAYBE_MESSAGE = 'The save may not have applied. Reload to check.'
const GAVE_UP_MESSAGE = 'The agent kept changing while saving. Try again.'

/** Step 9, for `{ kind: 'not_stored' }`; the caller shows what is live after it. */
export function notStoredMessage(fields: readonly string[]): string {
  return `This cluster's Host schema is older than this Control UI and did not store: ${fields.join(', ')}. Ask your platform team to apply the current CRDs.`
}

/**
 * The older-CRD message (spec §6.3, §6.9): for `{ kind: 'unsupported' }` in
 * place of step 11's field list, and for the switch's failure at its step 6.
 * `fields` are the 422's `fields`, the paths under `spec.approval` the
 * cluster's Host CRD does not declare.
 */
export function fieldsUnsupportedMessage(fields: readonly string[]): string {
  return `This cluster's Host schema is older than this Control UI and cannot store: ${fields.join(', ')}. Nothing was saved. Ask your platform team to apply the current CRDs.`
}

/**
 * control-api's `error` for an approval change the cluster's Host CRD cannot
 * store (hostFieldValidation.ts `APPROVAL_FIELD_UNSUPPORTED`).
 */
const APPROVAL_FIELD_UNSUPPORTED = 'approval_field_unsupported'

/**
 * control-api's approval warning codes (hostSpecValidation.ts
 * `hostApprovalCappingWarnings`). Each names one change that caps Telegram,
 * Slack or Teams sessions: a lower ceiling, a more restricting policy, or a
 * channel switch turned off while such a channel is active; or any of those
 * when control-api could not check whether one is
 * (`approval_channels_unchecked`, on that change's own field).
 */
export type ApprovalWarningCode =
  | 'approval_ceiling_lowered'
  | 'approval_policy_restricted'
  | 'approval_channel_capped'
  | 'approval_channels_unchecked'

/**
 * Step 10's sentence for `approval_ceiling_lowered`, `approval_policy_restricted`
 * and `approval_channel_capped` (spec §6.9).
 */
export const APPROVAL_LOWERED_SENTENCE =
  'Telegram, Slack and Teams chats that this change lowers will show approval cards again.'
/** Step 10's sentence for `approval_channels_unchecked` (spec §6.9). */
export const APPROVAL_UNCHECKED_SENTENCE =
  'Could not check whether this agent has a Telegram, Slack or Teams channel. If it has one, chats this change lowers will show approval cards again.'

/** The page's sentence for each code, in place of control-api's message, which names spec paths. */
const APPROVAL_WARNING_SENTENCES: Readonly<Record<ApprovalWarningCode, string>> = {
  approval_ceiling_lowered: APPROVAL_LOWERED_SENTENCE,
  approval_policy_restricted: APPROVAL_LOWERED_SENTENCE,
  approval_channel_capped: APPROVAL_LOWERED_SENTENCE,
  approval_channels_unchecked: APPROVAL_UNCHECKED_SENTENCE,
}

function isApprovalWarningCode(value: unknown): value is ApprovalWarningCode {
  return typeof value === 'string' && Object.hasOwn(APPROVAL_WARNING_SENTENCES, value)
}

/**
 * The approval codes of a PUT answer's `warnings`, in answer order; other
 * codes (stale_model_assigned) are skipped.
 */
export function approvalWarningCodesOf(answer: unknown): ApprovalWarningCode[] {
  const warnings = isPlainObject(answer) ? answer.warnings : undefined
  // No list, no warning: control-api adds `warnings` to a Host answer only
  // when it has one (resources.ts `{ ...host, warnings }`). A value that is
  // no list carries no code to show, and the Host beside it is read on its own.
  if (!Array.isArray(warnings)) return []
  return warnings.flatMap(entry =>
    isPlainObject(entry) && isApprovalWarningCode(entry.code) ? [entry.code] : []
  )
}

/** The step-10 sentence of each code, each sentence once, in order of first appearance. */
export function approvalWarningSentences(codes: readonly ApprovalWarningCode[]): string[] {
  return [...new Set(codes.map(code => APPROVAL_WARNING_SENTENCES[code]))]
}

export type ToolsSaveInput = {
  /** The agent (Host) name. */
  host: string
  /**
   * The section's base `tools`, as stored: `spec.approval.tools` of the read
   * or write response the section last took while clean, before Edit. The
   * save writes only while the stored `tools` still equal it (or already hold
   * the draft). `undefined` when that block had no `tools`, or there was no
   * block.
   */
  base: Record<string, unknown> | undefined
  /**
   * Whether that same read had no `spec.approval` (absent or null): the save
   * is the first save on an inheriting Host, which also writes the policy
   * chosen in the first-save dialog. False also after a write of the same
   * Approvals tab created the block since that read (spec section 6.9, "When
   * a write of this instance creates the block"): the save is then an
   * ordinary one, and writes no policy.
   */
  baseInherited: boolean
  /** Every override the admin wants: true is Required, false is Skip, absent is Default. */
  draftTools: Record<string, boolean>
  /** The policy chosen in the first-save dialog. Given exactly when `baseInherited`. */
  firstSavePolicy?: 'channel_users' | 'cli_only'
  /** The items of the loosening dialog the admin confirmed for this save; [] when none showed. */
  confirmedItems: LooseningItem[]
}

/**
 * - `saved`: the Host holds the draft. `stored` is the PUT's answer
 *   (`via: 'response'`), or a read of this save that already held it
 *   (`via: 'reread'`): the step-4 read, or the step-13 re-read.
 *   `approvalWarnings` are the approval codes of that answer's `warnings`
 *   (`approvalWarningCodesOf`), set only with `via: 'response'` and only
 *   when there is one: the write capped Telegram, Slack or Teams sessions
 *   (a first save choosing `cli_only`), and the caller shows step 10's
 *   sentence for each (`approvalWarningSentences`). A read carries no
 *   warnings, so a save whose answer was lost shows none. `readGeneration`
 *   is the `metadata.generation` of the fresh read whose PUT answered, set
 *   only with `via: 'response'` and only when that read had one: the
 *   Modes and channels card compares it with its base generation (spec
 *   section 6.9, card state; D3g).
 * - `conflict`: `tools` changed since the base (`TOOLS_CHANGED_MESSAGE`).
 * - `created_elsewhere`: the block appeared or disappeared since the base
 *   (`APPROVAL_CREATED_ELSEWHERE_MESSAGE`).
 * - `reconfirm`: the write would loosen beyond the confirmed dialog; `items` is
 *   the new list to show. Nothing was written.
 * - `not_stored`: the PUT was applied, but the cluster did not keep `fields`
 *   (`notStoredMessage`). `live` maps each to its effective value now stored
 *   (./approvalEffective; null for a tool with no override, or the default
 *   shell judge). Since B0 control-api refuses such a write instead
 *   (`unsupported`), so this needs an older control-api, or an apiserver
 *   that ignores strict field validation.
 * - `unsupported`: control-api's 422 `approval_field_unsupported`: the
 *   cluster's Host CRD does not declare `fields`, the 422's paths under
 *   `spec.approval`, so nothing was written (`fieldsUnsupportedMessage`).
 * - `refused`: any other 422 of control-api, field by field.
 * - `error`: nothing was written. `message` is the formatted error of a read
 *   before the PUT (`REQUEST_TIMED_OUT_MESSAGE` when the 10 s timer ended it),
 *   of a 4xx PUT other than 409 and 422 (a 401 has already gone down the
 *   session path), or the refusal of a read that carried no version.
 * - `maybe`: the PUT got no answer or a 5xx, and the re-read did not show the
 *   draft stored (or failed). The write may still land later: a known limit.
 * - `gave_up`: every attempt's PUT met a 409. Nothing was written.
 */
export type ToolsSaveOutcome =
  | {
      kind: 'saved'
      stored: HostResource
      via: 'response' | 'reread'
      approvalWarnings?: ApprovalWarningCode[]
      readGeneration?: number
    }
  | { kind: 'conflict' }
  | { kind: 'created_elsewhere' }
  | { kind: 'reconfirm'; items: LooseningItem[] }
  | { kind: 'not_stored'; fields: string[]; live: Record<string, unknown> }
  | { kind: 'unsupported'; fields: string[] }
  | { kind: 'refused'; errors: Array<{ field: string; message: string }> }
  | { kind: 'error'; message: string }
  | { kind: 'maybe'; message: 'The save may not have applied. Reload to check.' }
  | { kind: 'gave_up'; message: 'The agent kept changing while saving. Try again.' }

/** A request's end: its value, or what it threw and whether its timer ended it. */
type Settled<T> =
  | { state: 'answered'; value: T }
  | { state: 'failed'; error: unknown; timedOut: boolean }

/** One request with its own signal, aborted after `timeoutMs` on the protocol clock. */
async function timed<T>(
  clock: ApprovalClock,
  timeoutMs: number,
  send: (signal: AbortSignal) => Promise<T>
): Promise<Settled<T>> {
  const controller = new AbortController()
  const timer = clock.setTimeout(() => controller.abort(), timeoutMs)
  try {
    return { state: 'answered', value: await send(controller.signal) }
  } catch (error) {
    // Handed back, not dropped: every caller turns it into an outcome that
    // carries its message (per-tool and card steps 12 and 14, switch step 6),
    // into the per-tool or card step-13 re-read, or into the switch's next
    // attempt (step 4).
    return { state: 'failed', error, timedOut: controller.signal.aborted }
  } finally {
    clock.clearTimeout(timer)
  }
}

/** A thrown value's `status`: ApiRequestError and AuthExpiredError carry one, a failed fetch none. */
function statusOf(error: unknown): number | undefined {
  const status = isPlainObject(error) ? error.status : undefined
  return typeof status === 'number' ? status : undefined
}

/** A block's stored `tools`. One that is not an object holds no override. */
function toolsOf(block: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const tools = block?.tools
  return isPlainObject(tools) ? tools : undefined
}

function versionOf(host: unknown): string | undefined {
  const metadata = isPlainObject(host) ? host.metadata : undefined
  const version = isPlainObject(metadata) ? metadata.resourceVersion : undefined
  return typeof version === 'string' && version.length > 0 ? version : undefined
}

/** One stored override. null reads as absent, as the gate's `override ?? default` does. */
function overrideOf(tools: Record<string, unknown> | undefined, name: string): unknown {
  return tools !== undefined && Object.hasOwn(tools, name) ? (tools[name] ?? undefined) : undefined
}

/**
 * Step 5: the fresh `tools` with only the leaves the admin changed (base to
 * draft) replaced. A leaf the admin left alone keeps its fresh value.
 */
function nextTools(
  fresh: Record<string, unknown> | undefined,
  base: Record<string, unknown> | undefined,
  draft: Record<string, boolean>
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...fresh }
  for (const name of new Set([...Object.keys(base ?? {}), ...Object.keys(draft)])) {
    const was = overrideOf(base, name)
    const is = overrideOf(draft, name)
    if (Object.is(was, is)) continue
    if (is === undefined) delete next[name]
    else next[name] = is
  }
  return next
}

/**
 * Whether a read already holds what this save writes (steps 4 and 13): the
 * block exists, its `tools` equal the draft on effective values, and on a
 * first save its policy is the chosen one.
 */
function holdsSave(block: Record<string, unknown> | undefined, input: ToolsSaveInput): boolean {
  if (block === undefined || !toolsEqual(toolsOf(block), input.draftTools)) return false
  if (input.firstSavePolicy === undefined) return true
  return (
    effectiveApproval(block).policy ===
    effectiveApproval({ defaultPolicy: input.firstSavePolicy }).policy
  )
}

/**
 * Step 9: each leaf whose effective value the stored block does not hold, with
 * the value it holds. Since B0 control-api refuses a field the cluster's Host
 * CRD lacks (step 11's `unsupported`), so a field is pruned only by an older
 * control-api, or by an apiserver that ignores strict field validation; this
 * check stays for those. A CRD-defaulted value, and a pruned value whose
 * default is the value sent, read the same on both sides: they count as
 * stored. An absent ceiling has no single effective value (mcp-host reads it
 * per channel), so the ceiling compares as its stored mode or null when
 * absent: a pruned `manual` is not stored, and its live value is null.
 */
function unstoredLeaves(
  sent: Record<string, unknown>,
  stored: Record<string, unknown> | undefined
): Array<[string, unknown]> {
  const want = effectiveApproval(sent)
  const have = effectiveApproval(stored)
  const leaves: Array<[string, unknown]> = []
  const compare = (path: string, sentValue: unknown, liveValue: unknown) => {
    if (JSON.stringify(sentValue) !== JSON.stringify(liveValue)) leaves.push([path, liveValue])
  }
  const ceilingOf = (approval: EffectiveApproval) =>
    approval.modeCeilingSet ? approval.modeCeiling : null
  compare('modeCeiling', ceilingOf(want), ceilingOf(have))
  compare('defaultPolicy', want.policy, have.policy)
  compare('shellClassifierModel', want.shellClassifierModel, have.shellClassifierModel)
  for (const type of Object.keys(want.channels) as Array<keyof EffectiveApproval['channels']>) {
    for (const field of ['allowModeChange', 'enabled', 'approvers'] as const) {
      compare(`channels.${type}.${field}`, want.channels[type][field], have.channels[type][field])
    }
  }
  for (const name of new Set([...Object.keys(want.tools), ...Object.keys(have.tools)])) {
    compare(`tools.${name}`, want.tools[name] ?? null, have.tools[name] ?? null)
  }
  return leaves
}

/**
 * The Host a PUT answers, without its `warnings`. control-api answers
 * `{ ...host, warnings }` when a write newly assigns a stale model, or makes
 * an approval change that caps Telegram, Slack or Teams sessions (a lower
 * ceiling, a more restricting policy, a channel switch turned off) while
 * such a channel is active or while it cannot check whether one is
 * (resources.ts, hostSpecValidation.ts `hostApprovalCappingWarnings`). One
 * answer can carry several, one per change. Each caller reads the approval
 * warnings by code from the answer itself (`approvalWarningCodesOf`): the
 * per-tool and card saves' step 10 and the switch's step 5. A body with no
 * `spec` is no Host.
 */
function answeredHost(value: unknown): HostResource | undefined {
  if (!isPlainObject(value) || !isPlainObject(value.spec)) return undefined
  const host: Record<string, unknown> = { ...value }
  delete host.warnings
  return host as HostResource
}

/**
 * control-api's 422 lists `errors: [{ field, message }]` (per-tool and card
 * step 11, switch step 6). undefined when the body carries no such list.
 */
function fieldErrors(error: unknown): Array<{ field: string; message: string }> | undefined {
  const body = isPlainObject(error) ? error.body : undefined
  const errors = isPlainObject(body) ? body.errors : undefined
  if (!Array.isArray(errors) || errors.length === 0) return undefined
  return errors.map(entry => ({
    field: isPlainObject(entry) && typeof entry.field === 'string' ? entry.field : '',
    message:
      isPlainObject(entry) && typeof entry.message === 'string'
        ? entry.message
        : JSON.stringify(entry),
  }))
}

/**
 * The `fields` of control-api's 422 for an approval change the cluster's Host
 * CRD cannot store (per-tool and card step 11, switch step 6): a body with `error:
 * 'approval_field_unsupported'` and a non-empty list of paths. undefined for
 * any other body, which keeps the field-list handling. Nothing is dropped
 * then: control-api's `errors` name the same paths, and a control-api from
 * before B0 (dev builds only), during a rollout, answers its lock's 422 with
 * `errors` only.
 */
function unsupportedFields(error: unknown): string[] | undefined {
  const body = isPlainObject(error) ? error.body : undefined
  if (!isPlainObject(body) || body.error !== APPROVAL_FIELD_UNSUPPORTED) return undefined
  const { fields } = body
  if (!Array.isArray(fields) || fields.length === 0) return undefined
  return fields.every((field): field is string => typeof field === 'string') ? fields : undefined
}

/** Step 11. */
function refusal(
  error: unknown
): Extract<ToolsSaveOutcome, { kind: 'refused' | 'error' | 'unsupported' }> {
  const fields = unsupportedFields(error)
  if (fields) return { kind: 'unsupported', fields }
  const errors = fieldErrors(error)
  // Not the list this step shows: the formatted error says what control-api answered.
  return errors ? { kind: 'refused', errors } : { kind: 'error', message: messageOf(error) }
}

/**
 * Step 2 of the per-tool and card saves: a read of its own, on their 10 s
 * timer; the signal keeps it out of the in-flight GET join. Step 14: a read
 * that failed or timed out is the error to show. Nothing was written, so the
 * caller keeps the draft.
 */
async function readForSave(
  clock: ApprovalClock,
  host: string
): Promise<{ kind: 'read'; fresh: HostResource } | { kind: 'error'; message: string }> {
  const read = await timed(clock, PER_TOOL_REQUEST_TIMEOUT_MS, signal => getHost(host, { signal }))
  if (read.state === 'answered') return { kind: 'read', fresh: read.value }
  return {
    kind: 'error',
    message: read.timedOut ? REQUEST_TIMED_OUT_MESSAGE : messageOf(read.error),
  }
}

/**
 * Step 7 of the per-tool and card saves: the fresh read's spec with
 * `nextBlock` as its `approval`, under that read's version, on their 10 s
 * timer.
 */
function putForSave(
  clock: ApprovalClock,
  host: string,
  fresh: HostResource,
  version: string,
  nextBlock: Record<string, unknown>
): Promise<Settled<unknown>> {
  // getHost answers a Host, which carries a spec object.
  const spec = isPlainObject(fresh.spec) ? fresh.spec : {}
  return timed(clock, PER_TOOL_REQUEST_TIMEOUT_MS, signal =>
    apiSend(
      'PUT',
      `/api/v1/admin/hosts/${encodeURIComponent(host)}`,
      { metadata: { resourceVersion: version }, spec: { ...spec, approval: nextBlock } },
      {},
      {},
      { signal }
    )
  )
}

/**
 * What the per-tool and card saves do after their PUT:
 * - `stored`: the answer holds a Host (without its `warnings`); the save
 *   checks it (step 9). `answer` is the whole body, for step 10's warnings.
 * - `retry`: a 409, the Host changed since this attempt's read (step 8).
 * - `stop`: step 11's refusal of a 422, or step 12's formatted error of
 *   another 4xx. apiSend has already sent a 401 down the session path.
 * - `reread`: no answer, a 5xx (the proxy's 502 and 504 included), or an
 *   answer this save cannot read, which tells it no more than no answer
 *   (step 13).
 */
type PutStep =
  | { step: 'stored'; stored: HostResource; answer: unknown }
  | { step: 'retry' }
  | {
      step: 'stop'
      outcome: Extract<ToolsSaveOutcome, { kind: 'refused' | 'error' | 'unsupported' }>
    }
  | { step: 'reread' }

function stepAfterPut(put: Settled<unknown>): PutStep {
  if (put.state === 'answered') {
    const stored = answeredHost(put.value)
    return stored === undefined ? { step: 'reread' } : { step: 'stored', stored, answer: put.value }
  }
  const status = put.timedOut ? undefined : statusOf(put.error)
  if (status === 409) return { step: 'retry' }
  if (status === 422) return { step: 'stop', outcome: refusal(put.error) }
  if (status !== undefined && status < 500) {
    return { step: 'stop', outcome: { kind: 'error', message: messageOf(put.error) } }
  }
  return { step: 'reread' }
}

/**
 * Step 13 of the per-tool and card saves: after a PUT with no answer, or a
 * 5xx, a fresh read decides. It gives the read Host only if `holds` finds the
 * save's draft in its block; each save maps that to its own `saved`, and
 * undefined to `maybe`. The inheritance check does not apply to it: a block
 * holding exactly the draft is the save's own outcome, whoever's write
 * stored it.
 */
async function rereadHolding(
  clock: ApprovalClock,
  host: string,
  holds: (block: Record<string, unknown> | undefined) => boolean
): Promise<HostResource | undefined> {
  const read = await readForSave(clock, host)
  // A failed re-read leaves the outcome unknown. Its own error is not shown:
  // the message tells the admin to reload, which shows what is stored.
  if (read.kind === 'read' && holds(approvalBlockOf(read.fresh))) return read.fresh
  return undefined
}

/** The per-tool save's step 13 (`rereadHolding`): saved from the re-read, or maybe. */
async function decideFromReread(
  clock: ApprovalClock,
  input: ToolsSaveInput
): Promise<ToolsSaveOutcome> {
  const stored = await rereadHolding(clock, input.host, block => holdsSave(block, input))
  if (stored) return { kind: 'saved', stored, via: 'reread' }
  return { kind: 'maybe', message: MAYBE_MESSAGE }
}

/** Saves the per-tool overrides of one agent (steps 2–14). */
export async function saveTools(input: ToolsSaveInput): Promise<ToolsSaveOutcome> {
  const { firstSavePolicy } = input
  if (input.baseInherited !== (firstSavePolicy !== undefined)) {
    throw new Error(
      input.baseInherited
        ? 'saveTools: a first save on an inheriting agent needs the chosen firstSavePolicy'
        : 'saveTools: firstSavePolicy is written only by the first save on an inheriting agent'
    )
  }
  const firstSave = firstSavePolicy !== undefined
  const { clock } = getApprovalClock()

  for (let attempt = 1; attempt <= PER_TOOL_MAX_ATTEMPTS; attempt += 1) {
    // Steps 2 and 14.
    const read = await readForSave(clock, input.host)
    if (read.kind === 'error') return read
    const { fresh } = read
    const freshBlock = approvalBlockOf(fresh)

    // Step 3: the block appeared, or disappeared, since the section's base.
    if ((freshBlock === undefined) !== input.baseInherited) return { kind: 'created_elsewhere' }

    // Step 4: an earlier attempt or save already stored the draft; otherwise
    // `tools` must still be the base.
    if (holdsSave(freshBlock, input)) return { kind: 'saved', stored: fresh, via: 'reread' }
    if (!toolsEqual(toolsOf(freshBlock), input.base)) return { kind: 'conflict' }

    // Step 5. On a first save step 3 left no block to build on.
    const tools = nextTools(toolsOf(freshBlock), input.base, input.draftTools)
    const nextBlock: Record<string, unknown> = firstSave
      ? { defaultPolicy: firstSavePolicy, tools }
      : { ...freshBlock, tools }

    // Step 6: from the fresh block to the next one, at the fresh ceiling. A
    // first save is measured against the code defaults: the page cannot read
    // the cluster default it replaces.
    const items = looseningItems({
      before: firstSave ? undefined : freshBlock,
      after: nextBlock,
      ceiling: effectiveApproval(freshBlock).modeCeiling,
      firstSave,
    })
    if (!looseningItemsConfirmed(input.confirmedItems, items)) return { kind: 'reconfirm', items }

    // Step 7: never a PUT without the version of this read.
    const version = versionOf(fresh)
    if (version === undefined) return { kind: 'error', message: HOST_RELOAD_TO_SAVE_MESSAGE }
    const after = stepAfterPut(await putForSave(clock, input.host, fresh, version, nextBlock))
    // Step 8.
    if (after.step === 'retry') continue
    // Steps 11 and 12.
    if (after.step === 'stop') return after.outcome
    // Step 13.
    if (after.step === 'reread') return decideFromReread(clock, input)

    // Step 9.
    const unstored = unstoredLeaves(nextBlock, approvalBlockOf(after.stored))
    if (unstored.length > 0) {
      return {
        kind: 'not_stored',
        fields: unstored.map(([field]) => field),
        live: Object.fromEntries(unstored),
      }
    }
    // Step 10, with the answer's approval warnings: `stored` is without them.
    // The generation of this attempt's read, which the PUT's version came
    // from, tells the card whether anything changed `spec` before this write.
    const approvalWarnings = approvalWarningCodesOf(after.answer)
    const readGeneration = generationOf(fresh)
    return {
      kind: 'saved',
      stored: after.stored,
      via: 'response',
      ...(approvalWarnings.length > 0 ? { approvalWarnings } : {}),
      ...(readGeneration === undefined ? {} : { readGeneration }),
    }
  }
  return { kind: 'gave_up', message: GAVE_UP_MESSAGE }
}

/**
 * The card's base (spec §6.9): the values, generation and block existence of
 * the response or load that last seeded the `settings` write group before
 * Edit. The save runs on the base captured at Save.
 *
 * block: the base's values (undefined when there were none to read).
 * blockExists: whether spec.approval existed. It differs from `block !== undefined` only after
 * a switch outcome that wrote Manual into a block another writer created (§6.3 B1, U4b).
 */
export type SettingsBase = {
  block: Record<string, unknown> | undefined
  blockExists: boolean
  generation: number | undefined
}

/** "Who can run above Manual from a channel", as `defaultPolicy` stores each choice. */
export type CardPolicyChoice = 'channel_users' | 'designated_approvers' | 'cli_only'

export type SettingsDraft = {
  highestMode: HighestMode
  policy: CardPolicyChoice
  /** approvers as typed, blank lines dropped */
  channels: Record<MessagingChannel, EffectiveChannel>
}

/**
 * "Set to Manual now" in this browser tab when Save was pressed: whether a
 * run was going (`isSettingManual`), and how many runs had started for the
 * Host by then (`switchRunsStarted`).
 */
export type SwitchMark = { runningAtSave: boolean; startedAtSave: number }

/**
 * Step 6, for `{ kind: 'generation_moved' }`: the line above the table of the
 * confirmation dialog the card shows again (spec §6.9 step 6).
 */
export const RAISE_GUARD_LINE =
  'This agent changed while you were editing. Nothing is saved yet. Check the lines below before you save.'
/**
 * Step 6, for `{ kind: 'generation_moved' }` when the dialog cannot show (the
 * tab unmounted or shows another agent): the root toast (spec §6.9 step 6).
 */
export const RAISE_GUARD_TOAST = 'This agent changed while you were editing. Nothing was saved.'
/**
 * Step 7, for `{ kind: 'switch_ran' }` (spec §6.3 B1, "Card save running"). It
 * claims no outcome of the run, which may still be going or may have failed.
 */
export const SWITCH_RAN_MESSAGE =
  '"Set to Manual now" ran during this save, so nothing was saved. Check the result above, then save again.'
/**
 * Step 7, for `{ kind: 'switch_ran' }` when the tab unmounted or shows
 * another agent: the root toast's stop text after "Modes and channels for
 * agent <host>: " (spec §6.3 B1, §11), with no draft and no result on screen.
 */
export const SWITCH_RAN_TOAST = '"Set to Manual now" ran during this save, so nothing was saved.'

export type SettingsSaveInput = {
  /** The agent (Host) name. */
  host: string
  base: SettingsBase
  draft: SettingsDraft
  /** The lines of the dialog the admin confirmed for this save; [] when none showed. */
  confirmedLines: CardLooseningLine[]
  switchMark: SwitchMark
}

/**
 * - `saved`: the Host holds the draft. `stored` is the PUT's answer
 *   (`via: 'response'`), or a read of this save that already held it
 *   (`via: 'reread'`): the step-4 read, or the step-13 re-read. `warnings`
 *   are the approval codes of the answer's `warnings`
 *   (`approvalWarningCodesOf`), in answer order; always `[]` after a read,
 *   which carries none, so a save whose answer was lost shows none.
 *   `manifestBefore` is set when a PUT of this save was applied or may have
 *   been (`via: 'response'`, and `via: 'reread'` after the step-13 re-read)
 *   and the read that PUT was built on showed a manifest managing
 *   `spec.approval`: the apiserver moves a field's ownership to the manager
 *   whose Update changed it, so the answer or the re-read can show no Apply
 *   ownership after the card's write (as the switch's `manifestBefore`). The
 *   step-4 read follows no applied write of this save (an earlier attempt's
 *   PUT met a 409), so it carries its own signal and no `manifestBefore`.
 * - `conflict`: a setting the card owns changed since the base (step 4).
 * - `created_elsewhere`: the block appeared or disappeared since the base
 *   (step 3, `APPROVAL_CREATED_ELSEWHERE_MESSAGE`).
 * - `reconfirm`: the write would loosen beyond the confirmed dialog; `lines`
 *   is the new list to show, computed from `before` (the fresh block; none on
 *   a first save) to `after` (the block step 5 built), which the dialog's
 *   cells read. Nothing was written.
 * - `generation_moved`: the raise guard (step 6) stopped a save that raises,
 *   because the fresh read's `generation` is not the base's. Nothing was
 *   written, and the save did not retry. The caller takes `generation` as
 *   its base generation and shows the dialog again with `RAISE_GUARD_LINE`
 *   (`RAISE_GUARD_TOAST` when it cannot).
 * - `switch_ran`: the switch check (step 7) stopped a save that raises:
 *   "Set to Manual now" for this Host was running in this browser tab at
 *   Save, or a run started since (`SWITCH_RAN_MESSAGE`). Nothing was written.
 * - `not_stored`: the PUT was applied, but the stored block does not hold the
 *   draft in `fields` (`notStoredMessage`). `live` maps each to its effective
 *   value now stored (null for an absent ceiling).
 * - `unsupported`: control-api's 422 `approval_field_unsupported`: the
 *   cluster's Host CRD does not declare `fields`, so nothing was written
 *   (`fieldsUnsupportedMessage`).
 * - `refused`: any other 422 of control-api, field by field.
 * - `error`: nothing was written, as `ToolsSaveOutcome`'s `error`; also
 *   "Reload the page to save" for a save that raises when the fresh read or
 *   the base has no generation (step 6).
 * - `maybe`: the PUT got no answer or a 5xx, and the re-read did not show the
 *   draft stored (or failed). The write may still land later: a known limit.
 * - `gave_up`: every attempt's PUT met a 409. Nothing was written.
 */
export type SettingsSaveOutcome =
  | {
      kind: 'saved'
      stored: HostResource
      via: 'response' | 'reread'
      warnings: ApprovalWarningCode[]
      manifestBefore?: ManifestSignal
    }
  | { kind: 'conflict' }
  | { kind: 'created_elsewhere' }
  | {
      kind: 'reconfirm'
      lines: CardLooseningLine[]
      before: Record<string, unknown> | undefined
      after: Record<string, unknown>
    }
  | { kind: 'generation_moved'; generation: number }
  | { kind: 'switch_ran' }
  | { kind: 'not_stored'; fields: string[]; live: Record<string, unknown> }
  | Extract<ToolsSaveOutcome, { kind: 'unsupported' }>
  | { kind: 'refused'; errors: Array<{ field: string; message: string }> }
  | { kind: 'error'; message: string }
  | { kind: 'maybe'; message: 'The save may not have applied. Reload to check.' }
  | { kind: 'gave_up'; message: 'The agent kept changing while saving. Try again.' }

/**
 * The draft's settings on effective values: what `cardSettingsOf` reads from
 * a block that stores every one of them. Listed people compare as a set.
 */
export function draftSettings(draft: SettingsDraft): CardSettings {
  return cardSettingsOf({
    ...(draft.highestMode === 'fixed_channels_only' ? {} : { modeCeiling: draft.highestMode }),
    defaultPolicy: draft.policy,
    channels: draft.channels,
  })
}

/**
 * Writes into `block` each setting whose draft value differs from `was`, and
 * leaves every other key as it is.
 *
 * - "Allow all in Telegram, Slack and Teams only" removes `modeCeiling`.
 * - The policy is written as chosen (`channel_users` for "Everyone").
 * - A channel block is created only for a channel the draft sets a field in.
 *   A `channels` or channel entry that is no object reads as off; a write into
 *   it starts from an empty object, so the channels it leaves out then read
 *   their defaults, and step 6 lists any rise that makes.
 * - Listed people compare as a set and are written as typed: a list the admin
 *   emptied is written as `approvers: []` (§6.2).
 * - `enabled` is removed only by "Unblock" (the draft's true over the base's
 *   false): an absent `enabled` reads as true. The card never writes
 *   `enabled: false` and never adds `enabled` (§6.2); a draft that lowers it
 *   is left for step 9 to report.
 */
function writeChangedSettings(
  block: Record<string, unknown>,
  was: CardSettings,
  draft: SettingsDraft
): void {
  const want = draftSettings(draft)
  if (want.highestMode !== was.highestMode) {
    if (want.highestMode === 'fixed_channels_only') delete block.modeCeiling
    else block.modeCeiling = want.highestMode
  }
  if (JSON.stringify(want.policy) !== JSON.stringify(was.policy)) {
    block.defaultPolicy = draft.policy
  }
  for (const type of Object.keys(want.channels) as MessagingChannel[]) {
    const from = was.channels[type]
    const to = want.channels[type]
    const set: Record<string, unknown> = {}
    if (to.allowModeChange !== from.allowModeChange) set.allowModeChange = to.allowModeChange
    if (JSON.stringify(to.approvers) !== JSON.stringify(from.approvers)) {
      set.approvers = [...draft.channels[type].approvers]
    }
    const unblock = to.enabled && !from.enabled
    if (Object.keys(set).length === 0 && !unblock) continue
    // Defensive: the Host CRD types `channels` and each entry as objects, so
    // no apiserver write stores another value here.
    const channels = isPlainObject(block.channels) ? { ...block.channels } : {}
    const entry = isPlainObject(channels[type]) ? { ...channels[type], ...set } : set
    if (unblock) delete entry.enabled
    channels[type] = entry
    block.channels = channels
  }
}

/**
 * Step 5: the block the card save sends.
 *
 * - On a first save (`!base.blockExists`), step 3 left no fresh block. The
 *   block holds the chosen `defaultPolicy` and each setting whose draft value
 *   differs from the code default (`cardSettingsOf(undefined)`), and nothing
 *   else: a draft that keeps the default switches writes no channel block.
 * - Otherwise it is the fresh block with each setting whose draft value
 *   differs from the base's replaced (`writeChangedSettings`). `tools`,
 *   `shellClassifierModel` and every setting the admin left alone keep their
 *   fresh values, a non-mode `modeCeiling` included.
 */
export function buildSettingsBlock(
  fresh: Record<string, unknown> | undefined,
  base: SettingsBase,
  draft: SettingsDraft
): Record<string, unknown> {
  if (!base.blockExists) {
    const block: Record<string, unknown> = { defaultPolicy: draft.policy }
    writeChangedSettings(block, cardSettingsOf(undefined), draft)
    return block
  }
  const block: Record<string, unknown> = { ...fresh }
  writeChangedSettings(block, cardSettingsOf(base.block), draft)
  return block
}

/**
 * Whether a read already holds the draft (steps 4 and 13): its block exists
 * and holds every setting the card owns at the draft's effective value. On a
 * first save that includes the chosen policy, and the existence matters: an
 * agent with no block reads the same effective values as the code defaults.
 */
function holdsSettings(block: Record<string, unknown> | undefined, draft: SettingsDraft): boolean {
  return (
    block !== undefined &&
    cardSettingDifferences(cardSettingsOf(block), draftSettings(draft)).length === 0
  )
}

/**
 * Each setting's effective value by its `cardSettingDifferences` path, for
 * `not_stored`'s `live`. An absent ceiling has no single effective value
 * (mcp-host reads it per channel), so it is null, as in `unstoredLeaves`.
 */
function cardSettingValues(settings: CardSettings): Record<string, unknown> {
  const values: Record<string, unknown> = {
    modeCeiling: settings.highestMode === 'fixed_channels_only' ? null : settings.highestMode,
    defaultPolicy: settings.policy,
  }
  for (const [type, channel] of Object.entries(settings.channels)) {
    for (const [field, value] of Object.entries(channel)) {
      values[`channels.${type}.${field}`] = value
    }
  }
  return values
}

/**
 * The manifest signal of `fresh`, the read a PUT of this save was built on,
 * for a `saved` that PUT decides: set only when that read showed a manifest.
 */
function manifestBeforeOf(fresh: HostResource): { manifestBefore?: ManifestSignal } {
  const manifestBefore = manifestSignal(fresh)
  return manifestBefore.managed ? { manifestBefore } : {}
}

/**
 * The card save's step 13 (`rereadHolding`): saved from the re-read, with no
 * warnings (a warning in the lost answer is not shown) and the manifest
 * signal of `fresh`, the read the PUT that may have landed was built on; or
 * maybe.
 */
async function decideSettingsFromReread(
  clock: ApprovalClock,
  input: SettingsSaveInput,
  fresh: HostResource
): Promise<SettingsSaveOutcome> {
  const stored = await rereadHolding(clock, input.host, block => holdsSettings(block, input.draft))
  if (stored) {
    return { kind: 'saved', stored, via: 'reread', warnings: [], ...manifestBeforeOf(fresh) }
  }
  return { kind: 'maybe', message: MAYBE_MESSAGE }
}

/**
 * Steps 7–13 for one attempt's PUT: `retry` after a 409 (step 8), else the
 * save's outcome.
 */
async function putSettings(
  clock: ApprovalClock,
  input: SettingsSaveInput,
  fresh: HostResource,
  version: string,
  nextBlock: Record<string, unknown>
): Promise<SettingsSaveOutcome | 'retry'> {
  const after = stepAfterPut(await putForSave(clock, input.host, fresh, version, nextBlock))
  // Step 8.
  if (after.step === 'retry') return 'retry'
  // Steps 11 and 12.
  if (after.step === 'stop') return after.outcome
  // Step 13.
  if (after.step === 'reread') return decideSettingsFromReread(clock, input, fresh)

  // Step 9: against the draft, not the request, so a fault in step 5 is not
  // reported as saved. A CRD default counts as stored.
  const live = cardSettingsOf(approvalBlockOf(after.stored))
  const fields = cardSettingDifferences(draftSettings(input.draft), live)
  if (fields.length > 0) {
    const values = cardSettingValues(live)
    return {
      kind: 'not_stored',
      fields,
      live: Object.fromEntries(fields.map(field => [field, values[field]])),
    }
  }
  // Step 10, with the answer's approval warnings: `stored` is without them.
  // The read the PUT was built on gives the manifest signal the answer may no
  // longer show, as for the switch.
  return {
    kind: 'saved',
    stored: after.stored,
    via: 'response',
    warnings: approvalWarningCodesOf(after.answer),
    ...manifestBeforeOf(fresh),
  }
}

/**
 * The runs of "Set to Manual now" started for agent `host` in this page
 * (spec §6.3 B1): each run counts once, when it starts; a call that joins a
 * running switch does not. The card captures it at Save
 * (`SwitchMark.startedAtSave`), and its save compares before each PUT.
 */
export function switchRunsStarted(host: string): number {
  return switchRunCounts.get(host) ?? 0
}

/**
 * The card saves of agent `host` in this page that raise something and have
 * a PUT in flight (spec §6.3 B1, "A raise of this tab already sent"): each
 * counts from just before its PUT is sent until that PUT's answer settles,
 * or, when step 13 decides instead (no answer, a 5xx, or a 2xx with no
 * Host), until its re-read settles. A save that raises nothing never counts.
 */
export function raisingSavesInFlight(host: string): number {
  return raisingSaves.get(host)?.size ?? 0
}

/**
 * Resolves 'settled' once agent `host` has no raising card save in flight
 * (at once when it has none), or 'timeout' when `clock` reaches `deadlineMs`,
 * a time on that clock, not a delay (at once when it is already there).
 */
export function waitForRaisingSaves(
  host: string,
  clock: ApprovalClock,
  deadlineMs: number
): Promise<'settled' | 'timeout'> {
  if (raisingSavesInFlight(host) === 0) return Promise.resolve('settled')
  if (clock.now() >= deadlineMs) return Promise.resolve('timeout')
  return new Promise(resolve => {
    const listeners = raisingSavesSettledListeners.get(host) ?? new Set<() => void>()
    raisingSavesSettledListeners.set(host, listeners)
    let timer: unknown
    const settled = () => {
      clock.clearTimeout(timer)
      resolve('settled')
    }
    timer = clock.setTimeout(() => {
      listeners.delete(settled)
      resolve('timeout')
    }, deadlineMs - clock.now())
    listeners.add(settled)
  })
}

/**
 * Step 7: counts a card save that raises as in flight for `host`, and returns
 * the function that ends that count. The last save of a Host to end settles
 * every `waitForRaisingSaves` waiting on it.
 */
function countRaisingSave(host: string): () => void {
  const saves = raisingSaves.get(host) ?? new Set<symbol>()
  raisingSaves.set(host, saves)
  const token = Symbol(host)
  saves.add(token)
  return () => {
    // After a test reset, this save's set is no longer the Host's: the reset
    // already dropped its count.
    if (raisingSaves.get(host) !== saves) return
    saves.delete(token)
    if (saves.size > 0) return
    raisingSaves.delete(host)
    const listeners = raisingSavesSettledListeners.get(host)
    raisingSavesSettledListeners.delete(host)
    for (const listener of listeners ?? []) listener()
  }
}

/**
 * Step 7's switch check (spec §6.3 B1, "Card save running"): "Set to Manual
 * now" for this Host was running in this browser tab when Save was pressed,
 * or a run has started since. A save that raises then stops, whatever the
 * run's outcome.
 */
function switchRanSinceSave({ host, switchMark }: SettingsSaveInput): boolean {
  return switchMark.runningAtSave || switchRunsStarted(host) > switchMark.startedAtSave
}

/**
 * Saves the Modes and channels card's settings of one agent (spec §6.9 steps
 * 2–14). Its caller owns step 1 (single-flight, the captured input, the
 * switch mark), the dialogs and every message on screen.
 */
export async function saveSettings(input: SettingsSaveInput): Promise<SettingsSaveOutcome> {
  const { base, draft } = input
  const { clock } = getApprovalClock()

  for (let attempt = 1; attempt <= PER_TOOL_MAX_ATTEMPTS; attempt += 1) {
    // Steps 2 and 14.
    const read = await readForSave(clock, input.host)
    if (read.kind === 'error') return read
    const { fresh } = read
    const freshBlock = approvalBlockOf(fresh)

    // Step 3: the block appeared, or disappeared, since the base.
    if ((freshBlock !== undefined) !== base.blockExists) return { kind: 'created_elsewhere' }

    // Step 4, on every attempt, so a retry never re-applies a draft over a
    // setting another writer changed in between: an earlier attempt or save
    // already stored the draft; otherwise every owned setting must still be
    // the base's.
    if (holdsSettings(freshBlock, draft)) {
      return { kind: 'saved', stored: fresh, via: 'reread', warnings: [] }
    }
    if (cardSettingDifferences(cardSettingsOf(freshBlock), cardSettingsOf(base.block)).length > 0) {
      return { kind: 'conflict' }
    }

    // Step 5.
    const nextBlock = buildSettingsBlock(freshBlock, base, draft)

    // Step 6: the lines from the fresh block to the next one; on a first save
    // (no fresh block) Telegram, Slack and Teams over the cluster default.
    const lines = cardLooseningLines({ before: freshBlock, after: nextBlock })
    if (!cardLinesConfirmed(input.confirmedLines, lines)) {
      return { kind: 'reconfirm', lines, before: freshBlock, after: nextBlock }
    }
    const raises = lines.length > 0

    // Step 6, the raise guard, on every attempt: a save that raises lands only
    // at the base's generation. The Host's generation moves on a change of
    // `spec` and on nothing else, so this stops a raise over any spec change
    // since the base, which includes a switch that wrote Manual after another
    // raise: step 4's compare of values reads that as unchanged. The stop is
    // not a 409 and is not retried; the caller confirms again. A save that
    // raises nothing skips the guard, so no spec change delays a tightening.
    if (raises) {
      const generation = generationOf(fresh)
      // The apiserver always sends a generation. Without one on either side
      // the guard cannot hold, so nothing is sent.
      if (generation === undefined || base.generation === undefined) {
        return { kind: 'error', message: HOST_RELOAD_TO_SAVE_MESSAGE }
      }
      if (generation !== base.generation) return { kind: 'generation_moved', generation }
    }

    // Step 7: never a PUT without the version of this read.
    const version = versionOf(fresh)
    if (version === undefined) return { kind: 'error', message: HOST_RELOAD_TO_SAVE_MESSAGE }
    // Step 7, the switch check, right before each PUT of a save that raises.
    // Nothing awaits between the check, the count and the request leaving.
    if (raises && switchRanSinceSave(input)) return { kind: 'switch_ran' }
    const endCount = raises ? countRaisingSave(input.host) : undefined
    let outcome: SettingsSaveOutcome | 'retry'
    try {
      outcome = await putSettings(clock, input, fresh, version, nextBlock)
    } finally {
      endCount?.()
    }
    if (outcome !== 'retry') return outcome
  }
  return { kind: 'gave_up', message: GAVE_UP_MESSAGE }
}

/** How long each request of a switch run may take before its timer aborts it. */
const OFF_SWITCH_REQUEST_TIMEOUT_MS = 8_000
/** Step 4: no attempt starts later than this after the call. */
const OFF_SWITCH_BUDGET_MS = 20_000
/**
 * Step 4's jitter. Retry n waits a random time in [half, whole) of
 * min(cap, base · 2^(n−1)): never less than 125 ms, never more than 2 s, so six
 * retries take under 8 s whatever the random source draws, well inside the
 * 20 s budget.
 */
const OFF_SWITCH_BACKOFF_BASE_MS = 250
const OFF_SWITCH_BACKOFF_CAP_MS = 2_000
/** What the fallback command shows for a value no read gave, or one that is no Kubernetes name. */
const NAMESPACE_PLACEHOLDER = '<namespace>'
const NAME_PLACEHOLDER = '<name>'
/** A Kubernetes namespace: an RFC 1123 label. */
const KUBERNETES_NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
/** A Kubernetes object name: an RFC 1123 subdomain (apimachinery's pattern and length). */
const KUBERNETES_NAME =
  /^(?=.{1,253}$)[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/
/** The last error of an attempt whose read, or whose PUT's 2xx answer, held no Host. */
const NO_HOST_MESSAGE = 'Control API answered without a Host.'

/**
 * Spec §6.3 B1 ("A raise of this tab already sent", row B1g): the failure of
 * a run whose read found Manual while a card save of this page that raises
 * had a PUT in flight, and whose 20 s budget ended before that save settled.
 * The run wrote nothing, and the raise may still land.
 */
export const IN_FLIGHT_RAISE_MESSAGE =
  'Manual may not hold: a save from this page was still in flight. Press again.'

/** The older-CRD 422's path for the switch's one leaf (spec §6.3 B0). */
const MODE_CEILING_FIELD = 'spec.approval.modeCeiling'

/**
 * Spec §6.3 B1 ("Empty settings remain"): the failure of a run that may have
 * left an empty `spec.approval` it could not remove, after "Manual was not
 * saved.", which the tab adds. `error` is the formatted error of the check's
 * last request, or one of the four fixed texts below.
 */
export function emptySettingsMessage(error: string): string {
  return `This cluster's Host schema is older than this Control UI and did not store the highest mode. The agent may now have empty approval settings of its own, which replace the cluster default, and Control UI could not remove them: ${error}`
}
/** `emptySettingsMessage`'s error when a removal got a 2xx and the block is still there. */
export const EMPTY_BLOCK_STILL_STORED_ERROR =
  'the removal was answered, but the empty settings are still stored.'
/** `emptySettingsMessage`'s error when the run's budget ended before the removal. */
export const EMPTY_BLOCK_NO_TIME_ERROR =
  'the time for this press ran out before the removal could be sent.'
/** `emptySettingsMessage`'s error when the generation moved further, or could not be read. */
export const EMPTY_BLOCK_CHANGED_AGAIN_ERROR =
  'the agent was changed again before the removal could be sent.'
/** `emptySettingsMessage`'s error when the check's read carried no `resourceVersion`. */
export const EMPTY_BLOCK_NO_VERSION_ERROR =
  'Control API answered without a version, so the removal could not be sent.'

/**
 * "Manual" is the ceiling of every session channel: a stored `modeCeiling` of
 * `manual` (or a present value that is not a mode). An absent `modeCeiling`,
 * or no `spec.approval` at all, is not Manual: mcp-host then runs Telegram,
 * Slack and Teams sessions at allow_all (./approvalEffective `ceilings`).
 *
 * - `saved`: the ceiling is Manual now, and this run wrote it, or may have.
 *   `stored` is the PUT's answer, or, after a PUT whose answer was lost or a
 *   5xx, the run's next read once it shows Manual.
 *   `manifestBefore` is set only when one of the run's own reads, before its
 *   write, showed a manifest managing `spec.approval`: the apiserver moves a
 *   field's ownership to the manager whose Update changed it, so the answer
 *   can show no Apply ownership after the switch's own write.
 *   `warnings` are the approval codes of the PUT's answer
 *   (`approvalWarningCodesOf`), in answer order: `approval_ceiling_lowered`
 *   while a Telegram, Slack or Teams channel of the agent is active, or
 *   `approval_channels_unchecked` when control-api could not check whether
 *   one is. The tab shows the page's sentence for each code
 *   (`approvalWarningSentences`), never control-api's message, which names
 *   spec paths. Always `[]` when the run's next read decided: a lost answer
 *   carries no warning to show.
 *   `created` is true when the run's PUT that stored Manual was built on a
 *   read with no `spec.approval`, so this run created the block (spec §6.3
 *   B1). When another writer created the block first and the run wrote
 *   Manual into it, it is false. After a lost answer the run cannot tell its
 *   own write from another's: it is true only when its last PUT was built on
 *   a read with no block and the read that decided finds exactly the block
 *   that PUT writes, `{ modeCeiling: 'manual' }` (`isSwitchBlock`). A block
 *   that holds more is not the run's alone, so it is false: the card's base
 *   then keeps "no block", and its next Save stops at the inheritance check
 *   instead of passing over another writer's change (§6.9 step 3). When
 *   another writer stored exactly `{ modeCeiling: 'manual' }` after the lost
 *   answer, it is still true. That is harmless: the block is the one this run
 *   writes, so the card's base takes nothing another writer changed.
 *   `readGeneration` is the `metadata.generation` of the read under the PUT
 *   whose answer decided; undefined when the run's next read decided, or when
 *   that read had none.
 * - `already`: the run's read found the ceiling Manual, and no attempt of
 *   this run may have written. `stored` is that read.
 * - `failed`: nothing this run sent is known to have stored Manual. `message`
 *   is the last error: the client's formatted error of the last request,
 *   `REQUEST_TIMED_OUT_MESSAGE` for one the 8 s timer ended, the older-CRD
 *   message (`fieldsUnsupportedMessage`) for control-api's 422
 *   `approval_field_unsupported`, each `field: message` of any other 422,
 *   the step-9 message for a PUT answer that does not hold Manual, or
 *   "Reload the page to save" for a read with no version, or
 *   `IN_FLIGHT_RAISE_MESSAGE` when the budget ended while the run waited for
 *   this page's raising card saves (step 3, D5w). After the empty-block
 *   check (`checkEmptyBlock`, spec §6.3 B1) it is the older-CRD message for
 *   `spec.approval.modeCeiling` when the check removed the empty block the
 *   run left, or found none, or `emptySettingsMessage` when empty settings
 *   may remain. `fallback` is the first of these that applies (spec §6.3 B1):
 *   1. null after the older-CRD failure, even when the run's last read had
 *      no block: on such a cluster the JSON patch stores nothing either, and
 *      the merge patch would store an empty `spec.approval`, which replaces
 *      the cluster default;
 *   2. the command that removes an empty block
 *      (`offSwitchRemoveBlockFallback`) when empty settings may remain;
 *   3. the merge patch that adds the block (`offSwitchNoBlockFallback`) when
 *      the run's last read had no `spec.approval`;
 *   4. the how-to's JSON patch (`offSwitchFallback`, step 6).
 *   `offSwitchCommandOf` tells the tab which one it is, for its intro and line.
 *   `mayHaveSaved` is true when a PUT of this run may still have stored
 *   Manual: one was sent and its answer was lost, timed out, a 5xx or a 2xx
 *   with no Host, and no later answer of the run settled the ceiling. The run
 *   ended on another error after that, so the ceiling may be Manual now. Two
 *   answers settle it as not stored: a PUT answer holding a Host that is not
 *   Manual (step 5), and the older-CRD 422 (step 6), since every PUT of the
 *   run sends the `modeCeiling` that cluster's Host CRD lacks. It is false
 *   after the older-CRD failure and the empty-settings failure.
 */
export type OffSwitchOutcome =
  | {
      kind: 'saved'
      stored: HostResource
      manifestBefore?: ManifestSignal
      warnings: ApprovalWarningCode[]
      created: boolean
      readGeneration: number | undefined
    }
  | { kind: 'already'; stored: HostResource }
  | { kind: 'failed'; message: string; fallback: string | null; mayHaveSaved: boolean }

/** An attempt the run makes again (step 4), after `retryAfterMs` and a backoff. */
type OffSwitchRetry = { kind: 'retry'; message: string; retryAfterMs: number }

/**
 * Step 3, D5w: this page's raising card saves settled inside the budget while
 * the run waited, so it reads again at once, with no backoff.
 */
type OffSwitchReread = { kind: 'reread' }

type OffSwitchRun = {
  host: string
  clock: ApprovalClock
  /** The namespace of this run's latest successful read. */
  namespace?: string
  /** The caller's namespace, for the fallback when no read of this run succeeded. */
  callerNamespace?: string
  /** A PUT of this run may have been applied: it was sent, and its answer was lost or a 5xx. */
  mayHaveWritten: boolean
  /** The first manifest signal one of this run's reads showed, if any. */
  manifestBefore?: ManifestSignal
  /** The run's latest read that answered a Host had no `spec.approval` (fallback rule 2). */
  lastReadNoBlock: boolean
  /** The run's latest PUT was built on a read with no `spec.approval` (`created`). */
  lastPutNoBlock: boolean
  /** How many reads of this run answered a Host: each such read's number. */
  reads: number
  /**
   * The read under the run's last PUT that was built on a read with no
   * `spec.approval` and was answered 2xx or may have landed (no answer, a
   * timeout, a 5xx): its generation is the empty-block check's base, and
   * `read` its number. undefined while the run has no such PUT, so a run whose
   * PUTs were all refused runs no check. What the run's first read showed
   * does not matter: a run that started on a block another writer then
   * removed has such a PUT too.
   */
  noBlockPutRead?: { generation: number | undefined; read: number }
  /** The number of the run's latest read that found `spec.approval` empty (`sawPruning`). */
  lastEmptyRead?: number
  /** A PUT answer showed that the Host CRD prunes the ceiling: a 2xx without Manual, or the older-CRD 422. */
  prunedAnswer: boolean
  /** Step 4's budget: no attempt starts after this time on `clock`. */
  deadline: number
}

/**
 * "Set to Manual now" for agent `host` (steps 1–6). It lowers the
 * ceiling to `manual`, on an agent with no `spec.approval` by creating the
 * block `{ modeCeiling: 'manual' }` (spec §6.3 B1), and changes nothing else
 * in `spec`. On a Host CRD that lacks `modeCeiling`, where strict validation
 * is not applied, that write stores an empty block instead; the run removes
 * it again when its own write is the only change of `spec` since
 * (`checkEmptyBlock`, spec §6.3 B1).
 *
 * Single-flight per Host in this page (step 1): a call while a switch runs
 * for `host` returns the running promise and sends nothing, and its `options`
 * are not used. `isSettingManual` and `subscribeSettingManual` show the
 * running switch in every mounted tab. A run that starts counts once in
 * `switchRunsStarted`, which the card save checks (spec §6.3 B1); a call that
 * joins it does not count.
 *
 * `options.namespace` is the Host's namespace as the calling tab last loaded
 * it. Only the failure's kubectl fallback uses it, and only when no read of
 * this run succeeded: the switch decides nothing from page data, which can be
 * older than the Host.
 */
export function setManualNow(
  host: string,
  options: { namespace?: string } = {}
): Promise<OffSwitchOutcome> {
  const running = runningSwitches.get(host)
  if (running) return running
  switchRunCounts.set(host, switchRunsStarted(host) + 1)
  const run: Promise<OffSwitchOutcome> = runOffSwitch(host, options.namespace).finally(() => {
    // After a test reset the slot is free, or holds a newer run.
    if (runningSwitches.get(host) !== run) return
    runningSwitches.delete(host)
    notifySettingManual()
  })
  runningSwitches.set(host, run)
  notifySettingManual()
  return run
}

/** Whether "Set to Manual now" is running for agent `host` in this page. */
export function isSettingManual(host: string): boolean {
  return runningSwitches.has(host)
}

/**
 * Calls `listener` whenever a switch starts or ends, for any Host; it reads
 * `isSettingManual` for its own. A listener that throws is reported to the
 * console, and the others are still called. Returns the unsubscribe function.
 */
export function subscribeSettingManual(listener: () => void): () => void {
  settingManualListeners.add(listener)
  return () => {
    settingManualListeners.delete(listener)
  }
}

function notifySettingManual(): void {
  for (const listener of Array.from(settingManualListeners)) {
    try {
      listener()
    } catch (error) {
      // A listener's bug must not change the switch's outcome, throw out of
      // setManualNow, or keep the other listeners from hearing. control-ui has
      // no client logger: its client code reports caught errors with
      // console.warn, with what failed and the error (lib/api.ts, HostWizard).
      console.warn(
        'Set to Manual now: a setting-Manual listener threw; the switch and the other listeners went on.',
        error
      )
    }
  }
}

/**
 * Steps 2–6, on the clock and random source of the call, then the empty-block
 * check of spec §6.3 B1 when the run ends without Manual stored.
 */
async function runOffSwitch(
  host: string,
  callerNamespace: string | undefined
): Promise<OffSwitchOutcome> {
  const { clock, random } = getApprovalClock()
  const run: OffSwitchRun = {
    host,
    clock,
    callerNamespace,
    mayHaveWritten: false,
    lastReadNoBlock: false,
    lastPutNoBlock: false,
    reads: 0,
    prunedAnswer: false,
    deadline: clock.now() + OFF_SWITCH_BUDGET_MS,
  }
  const outcome = await offSwitchAttempts(run, random)
  // Spec §6.3 B1 ("An empty block is removed again", D6c): only a run with a
  // PUT built on a no-block read that was answered 2xx or may have landed can
  // have left an empty block behind, whatever its first read showed.
  if (outcome.kind !== 'failed' || !run.noBlockPutRead) return outcome
  return checkEmptyBlock(run, random, outcome, run.noBlockPutRead)
}

/** Steps 2–6: the attempts, each after a backoff, until an outcome or the budget's end. */
async function offSwitchAttempts(
  run: OffSwitchRun,
  random: ApprovalRandom
): Promise<OffSwitchOutcome> {
  const { clock, deadline } = run
  for (let retry = 1; ; ) {
    const result = await offSwitchAttempt(run)
    // Step 3, D5w: the wait for this page's raising saves ended inside the
    // budget. The next read starts now; it is no retry, so no backoff.
    if (result.kind === 'reread') continue
    if (result.kind === 'saved' && run.manifestBefore) {
      return { ...result, manifestBefore: run.manifestBefore }
    }
    if (result.kind !== 'retry') return result
    // Step 4: no new attempt starts later than 20 s after the call. A
    // Retry-After that ends past that leaves no attempt to make.
    const now = clock.now()
    if (now >= deadline || now + result.retryAfterMs > deadline) {
      return offSwitchFailed(run, result.message)
    }
    await sleep(clock, Math.min(result.retryAfterMs + backoffMs(retry, random), deadline - now))
    // A timer can fire late (a throttled background tab): the next attempt
    // still never starts after the deadline.
    if (clock.now() > deadline) return offSwitchFailed(run, result.message)
    retry += 1
  }
}

/** One attempt (steps 2–5): a fresh read, and a PUT unless it is already Manual. */
async function offSwitchAttempt(
  run: OffSwitchRun
): Promise<OffSwitchOutcome | OffSwitchRetry | OffSwitchReread> {
  const { clock, host } = run
  // Step 3, D5w: this page's raising card saves in flight as the read is
  // sent, not as its answer arrives. control-api can serve this read before
  // it applies a raise PUT whose answer then reaches the browser first: by
  // the time this read's answer arrives the count is back to 0, though the
  // raise landed after what the read shows (B1 Ruling 11). Nothing awaits
  // between this count and the read leaving.
  const raisingAtRead = raisingSavesInFlight(host)
  // Step 2: a read of its own; the signal keeps it out of the in-flight GET join.
  const read = await timed(clock, OFF_SWITCH_REQUEST_TIMEOUT_MS, signal =>
    getHost(host, { signal })
  )
  if (read.state === 'failed') {
    const status = read.timedOut ? undefined : statusOf(read.error)
    const message = read.timedOut ? REQUEST_TIMED_OUT_MESSAGE : messageOf(read.error)
    // Step 6: a 4xx other than 409 and 429 ends the run, as on the PUT: a
    // 401, 403 or 404 does not change within 20 s, and a kill switch reports
    // a failure at once. apiGet has already sent a 401 down the session path,
    // once. A session change during the read raises the same 401 error,
    // without calling the session handler (api.ts, assertNetworkCurrent), so
    // that run ends too, with "Session expired". That is intended: a run under
    // a changed identity should be started by the new identity.
    if (status !== undefined && status < 500 && status !== 409 && status !== 429) {
      return offSwitchFailed(run, message)
    }
    // Step 4: no answer, an abort, a 5xx (502 and 504 included), a 409 or a 429.
    return { kind: 'retry', message, retryAfterMs: retryAfterMsOf(read.error) }
  }
  const fresh = read.value
  // An answer that is no Host says nothing about the ceiling.
  if (!isHostObject(fresh)) return { kind: 'retry', message: NO_HOST_MESSAGE, retryAfterMs: 0 }
  run.namespace = namespaceOf(fresh) ?? run.namespace
  const block = approvalBlockOf(fresh)
  run.lastReadNoBlock = block === undefined
  run.reads += 1
  if (isEmptyBlock(fresh.spec.approval)) run.lastEmptyRead = run.reads
  // Before any write of this attempt: the signal the write itself may remove.
  const signal = manifestSignal(fresh)
  if (signal.managed && !run.manifestBefore) run.manifestBefore = signal

  // Step 3. An agent with no `spec.approval` (absent or null) runs Desktop and
  // email at Manual and Telegram, Slack and Teams at allow_all: not Manual, so
  // `ceilingIsManual` is false and step 4 writes. Since PR B1 that PUT
  // creates the block `{ modeCeiling: 'manual' }` (D6), which mcp-host then
  // uses instead of the cluster default as a whole; the outcome's `created`
  // lets the tab say so. Only a run that sent nothing that may have landed
  // says "already".
  if (ceilingIsManual(block)) {
    // A PUT of this run that may have landed fences every raise PUT read
    // before it: the Host changed since this run's first read, which was not
    // Manual, so such a raise meets a 409 and its retry stops at the card's
    // switch check. No wait is needed here.
    if (run.mayHaveWritten) {
      // `created` after a lost answer: only a block that is exactly the one
      // the no-block PUT writes can be this run's own.
      const created = run.lastPutNoBlock && isSwitchBlock(fresh.spec.approval)
      return { kind: 'saved', stored: fresh, warnings: [], created, readGeneration: undefined }
    }
    // D5w (spec §6.3 B1, row B1g): never "already" while a raise of this
    // page was in flight when the read was sent, or is now. That raise can
    // land after this read. Wait for it inside the budget, then read again:
    // a raise that landed is not Manual, and the next attempt writes Manual.
    if (raisingAtRead > 0 || raisingSavesInFlight(host) > 0) return waitForRaises(run)
    return { kind: 'already', stored: fresh }
  }

  // Step 4: the fresh spec with `modeCeiling: manual`, never without this read's version.
  const version = versionOf(fresh)
  if (version === undefined) return offSwitchFailed(run, HOST_RELOAD_TO_SAVE_MESSAGE)
  const spec = isPlainObject(fresh.spec) ? fresh.spec : {}
  run.lastPutNoBlock = block === undefined
  // The empty-block check's base, should this PUT be answered 2xx or land unanswered.
  const noBlockRead =
    block === undefined ? { generation: generationOf(fresh), read: run.reads } : undefined
  const put = await timed(clock, OFF_SWITCH_REQUEST_TIMEOUT_MS, signal =>
    apiSend(
      'PUT',
      `/api/v1/admin/hosts/${encodeURIComponent(host)}`,
      {
        metadata: { resourceVersion: version },
        spec: { ...spec, approval: { ...block, modeCeiling: 'manual' } },
      },
      {},
      {},
      { signal }
    )
  )

  if (put.state === 'answered') {
    if (noBlockRead) run.noBlockPutRead = noBlockRead
    const stored = answeredHost(put.value)
    if (stored === undefined) {
      // A 2xx this run cannot read: the write was accepted, so the next read decides.
      run.mayHaveWritten = true
      return { kind: 'retry', message: NO_HOST_MESSAGE, retryAfterMs: 0 }
    }
    // Step 5: the step-9 prune check on the switch's one leaf, on effective
    // values. Since B0 control-api refuses a modeCeiling an older CRD lacks
    // (step 6's older-CRD 422); an older control-api, or an apiserver that
    // ignores strict field validation, prunes it instead. An absent ceiling
    // is not Manual for Telegram, Slack and Teams sessions: not stored. On
    // an agent that had no block, the pruned write stored an empty one,
    // which the empty-block check after the run removes (`checkEmptyBlock`).
    if (ceilingIsManual(approvalBlockOf(stored))) {
      // D11: every approval code of the answer, by code; `stored` is without them.
      const warnings = approvalWarningCodesOf(put.value)
      return {
        kind: 'saved',
        stored,
        warnings,
        created: block === undefined,
        readGeneration: generationOf(fresh),
      }
    }
    // This answer is the Host as stored now, and it is not Manual. No earlier
    // PUT of the run can store Manual after it. If this write changed the
    // stored object, it moved the version, so every earlier PUT now meets a
    // 409. If it left the object as it was, something rewrites the ceiling the
    // switch sends, and it would rewrite an earlier PUT's the same way. So
    // Manual was not saved, even after a PUT whose answer was lost.
    run.prunedAnswer = true
    return offSwitchFailed(run, notStoredMessage(['modeCeiling']), { mayHaveSaved: false })
  }

  const status = put.timedOut ? undefined : statusOf(put.error)
  const message = put.timedOut ? REQUEST_TIMED_OUT_MESSAGE : messageOf(put.error)
  // Step 4: the Host changed since this attempt's read (either 409 reason), or
  // a 429. Neither stored anything.
  if (status === 409) return { kind: 'retry', message, retryAfterMs: 0 }
  if (status === 429) return { kind: 'retry', message, retryAfterMs: retryAfterMsOf(put.error) }
  // Step 6. apiSend has already sent a 401 down the session path.
  if (status === 422) {
    const fields = unsupportedFields(put.error)
    // The older-CRD 422 settles the ceiling as not stored. Every PUT of the
    // run sends the same modeCeiling, which this cluster's Host CRD lacks:
    // control-api refused an earlier one the same way, and an older
    // control-api, during a rollout, pruned it. So Manual was not saved, even
    // after a PUT whose answer was lost. It shows no command: on that cluster
    // the command stores nothing either.
    if (fields) {
      run.prunedAnswer = true
      return offSwitchFailed(run, fieldsUnsupportedMessage(fields), {
        mayHaveSaved: false,
        command: 'none',
      })
    }
    return offSwitchFailed(run, fieldErrorsMessage(put.error) ?? message)
  }
  if (status !== undefined && status < 500) return offSwitchFailed(run, message)
  // Step 4: no answer (the 8 s timer included), or a 5xx, 502 or 504. The
  // write may have landed, so from here this run never says "already".
  run.mayHaveWritten = true
  if (noBlockRead) run.noBlockPutRead = noBlockRead
  return { kind: 'retry', message, retryAfterMs: 0 }
}

/**
 * Spec §6.3 B1 ("An empty block is removed again", D6c, row B16i). Strict
 * field validation is control-api's (B0). Without it, a Host CRD that lacks
 * `modeCeiling` prunes the switch's ceiling, and a PUT on an agent with no
 * block stores `spec.approval: {}`, which replaces the cluster default. This
 * runs once, after `failure`, for a run that may have stored such a block.
 *
 * It reads the Host fresh: the PUT's answer is the replace response, and
 * status writes and wake annotations move the `resourceVersion` after it.
 * The block is the run's own, and safe to remove, only when it is `{}` and
 * its generation is exactly one above `base`, the read under the run's last
 * no-block PUT that may have stored: the run's write is then the only change
 * of `spec` since. The removal PUTs that read's spec without `approval`, at
 * that read's version, on the 8 s timer. A 409 reads again, after a backoff:
 * `{}` at the same generation means only status or annotations moved, and the
 * removal is sent again while the budget lasts. A writer that changed `spec`
 * moved the generation, so the removal is never sent over their change.
 *
 * - Removed, or no block found after something showed pruning: the
 *   older-CRD failure, with no command. The agent is as the run found it.
 * - A block that holds anything is never removed: `failure`.
 * - `{}` still stored, a generation that moved further or cannot be read, or
 *   a check that cannot tell after something showed pruning: the
 *   empty-settings failure, with the removal command. Without such evidence
 *   (`sawPruning`) a check that cannot tell, or that finds no block, ends
 *   with `failure`: "Manual may have been saved" after a lost answer.
 */
async function checkEmptyBlock(
  run: OffSwitchRun,
  random: ApprovalRandom,
  failure: OffSwitchOutcome,
  base: { generation: number | undefined }
): Promise<OffSwitchOutcome> {
  const { clock, host } = run
  const cannotTell = (error: string) =>
    sawPruning(run) ? emptySettingsFailed(run, error) : failure
  for (let retry = 1; ; ) {
    // Inside the run's budget: no request of the check starts later than 20 s after the press.
    if (clock.now() > run.deadline) return cannotTell(EMPTY_BLOCK_NO_TIME_ERROR)
    const read = await timed(clock, OFF_SWITCH_REQUEST_TIMEOUT_MS, signal =>
      getHost(host, { signal })
    )
    if (read.state === 'failed') {
      return cannotTell(read.timedOut ? REQUEST_TIMED_OUT_MESSAGE : messageOf(read.error))
    }
    const fresh = read.value
    if (!isHostObject(fresh)) return cannotTell(NO_HOST_MESSAGE)
    run.namespace = namespaceOf(fresh) ?? run.namespace
    run.reads += 1
    const approval = fresh.spec.approval
    if (approval === undefined || approval === null) {
      return sawPruning(run) ? olderCrdFailed(run) : failure
    }
    if (!isEmptyBlock(approval)) return failure
    run.lastEmptyRead = run.reads
    const generation = generationOf(fresh)
    if (
      base.generation === undefined ||
      generation === undefined ||
      generation !== base.generation + 1
    ) {
      return emptySettingsFailed(run, EMPTY_BLOCK_CHANGED_AGAIN_ERROR)
    }
    const version = versionOf(fresh)
    if (version === undefined) return emptySettingsFailed(run, EMPTY_BLOCK_NO_VERSION_ERROR)
    if (clock.now() > run.deadline) return emptySettingsFailed(run, EMPTY_BLOCK_NO_TIME_ERROR)
    const spec: Record<string, unknown> = { ...fresh.spec }
    delete spec.approval
    const removal = await timed(clock, OFF_SWITCH_REQUEST_TIMEOUT_MS, signal =>
      apiSend(
        'PUT',
        `/api/v1/admin/hosts/${encodeURIComponent(host)}`,
        { metadata: { resourceVersion: version }, spec },
        {},
        {},
        { signal }
      )
    )
    if (removal.state === 'answered') {
      const stored = answeredHost(removal.value)
      if (stored === undefined) return emptySettingsFailed(run, NO_HOST_MESSAGE)
      return stored.spec.approval === undefined || stored.spec.approval === null
        ? olderCrdFailed(run)
        : emptySettingsFailed(run, EMPTY_BLOCK_STILL_STORED_ERROR)
    }
    const status = removal.timedOut ? undefined : statusOf(removal.error)
    if (status !== 409) {
      return emptySettingsFailed(
        run,
        removal.timedOut ? REQUEST_TIMED_OUT_MESSAGE : messageOf(removal.error)
      )
    }
    // The Host changed since the check's read: read again, after a backoff
    // (the backoff is the switch's own, inside the same budget).
    const now = clock.now()
    if (now >= run.deadline) return emptySettingsFailed(run, EMPTY_BLOCK_NO_TIME_ERROR)
    await sleep(clock, Math.min(backoffMs(retry, random), run.deadline - now))
    retry += 1
  }
}

/**
 * Whether something showed that the Host CRD prunes the ceiling (spec §6.3 B1,
 * "Only with evidence of pruning"): a 2xx answer without Manual or the
 * older-CRD 422, whenever they came in the run, or a read that found
 * `spec.approval` empty at or after the base read. An earlier `{}` was
 * someone else's, and says nothing about the run's own write.
 */
function sawPruning(run: OffSwitchRun): boolean {
  const base = run.noBlockPutRead
  return (
    run.prunedAnswer ||
    (base !== undefined && run.lastEmptyRead !== undefined && run.lastEmptyRead >= base.read)
  )
}

/**
 * A raw `spec.approval` that is exactly the block the switch's PUT writes on
 * an agent with no block, `{ modeCeiling: 'manual' }` (spec §6.3 B1). The CRD
 * defaults nothing at that level, so a stored copy of it holds no other key.
 */
function isSwitchBlock(approval: unknown): boolean {
  return (
    isPlainObject(approval) &&
    Object.keys(approval).length === 1 &&
    approval.modeCeiling === 'manual'
  )
}

/** A raw `spec.approval` that is a block with no key: what a pruned ceiling leaves of the switch's. */
function isEmptyBlock(approval: unknown): boolean {
  return isPlainObject(approval) && Object.keys(approval).length === 0
}

/**
 * The older-CRD failure (spec §6.3 B0 and B1): control-api's message for
 * `spec.approval.modeCeiling`, nothing stored, and no command. The tab adds
 * the "Nobody (Desktop only)" hint.
 */
function olderCrdFailed(run: OffSwitchRun): OffSwitchOutcome {
  return offSwitchFailed(run, fieldsUnsupportedMessage([MODE_CEILING_FIELD]), {
    mayHaveSaved: false,
    command: 'none',
  })
}

/** Empty settings remain (spec §6.3 B1): `error` in the message, and the removal command. */
function emptySettingsFailed(run: OffSwitchRun, error: string): OffSwitchOutcome {
  return offSwitchFailed(run, emptySettingsMessage(error), {
    mayHaveSaved: false,
    command: 'remove_block',
  })
}

/**
 * Step 3, D5w: waits for this page's raising card saves of the run's Host to
 * settle, until the run's deadline. Settled inside the budget, the run reads
 * again. Otherwise it fails with `IN_FLIGHT_RAISE_MESSAGE`: it wrote nothing
 * (a run whose PUT may have landed never waits), so `mayHaveSaved` is false,
 * and its last read showed a block, so the fallback is the JSON patch.
 */
async function waitForRaises(run: OffSwitchRun): Promise<OffSwitchOutcome | OffSwitchReread> {
  const waited = await waitForRaisingSaves(run.host, run.clock, run.deadline)
  // The wait's own timer can fire late (a throttled background tab), after a
  // raise that settled past the deadline: no read starts after it either.
  if (waited === 'timeout' || run.clock.now() > run.deadline) {
    return offSwitchFailed(run, IN_FLIGHT_RAISE_MESSAGE)
  }
  return { kind: 'reread' }
}

/**
 * Whether mcp-host runs every session of this block under a Manual ceiling.
 * It reads the ceiling from the Host's own block only: a stored `manual`, or
 * a present value that is not a mode, is Manual on every channel; an absent
 * ceiling, or no block, is allow_all for Telegram, Slack and Teams.
 */
function ceilingIsManual(block: Record<string, unknown> | undefined): boolean {
  const { ceilings } = effectiveApproval(block)
  return SESSION_CHANNEL_TYPES.every(channel => ceilings[channel] === 'manual')
}

/**
 * A read's answer is a Host object when it has `metadata` and `spec` objects.
 * Without `spec` it would have no approval block, which reads as an agent with
 * no approval settings of its own, though nothing in it says what the
 * ceiling is.
 */
function isHostObject(value: unknown): value is HostResource {
  return isPlainObject(value) && isPlainObject(value.metadata) && isPlainObject(value.spec)
}

function namespaceOf(host: HostResource): string | undefined {
  const namespace = host.metadata?.namespace
  return typeof namespace === 'string' && namespace.length > 0 ? namespace : undefined
}

/**
 * A 429's `Retry-After` as the client read it (the header, or the body's
 * `retryAfterSeconds`), in ms; 0 when it gave none. The client's `retryAtMs`
 * is on the real clock, so it is not used.
 */
function retryAfterMsOf(error: unknown): number {
  const seconds = isPlainObject(error) ? error.retryAfterSeconds : undefined
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
    ? seconds * 1_000
    : 0
}

/** Retry `retry`'s backoff (1-based): see `OFF_SWITCH_BACKOFF_BASE_MS`. */
function backoffMs(retry: number, random: ApprovalRandom): number {
  const whole = Math.min(OFF_SWITCH_BACKOFF_CAP_MS, OFF_SWITCH_BACKOFF_BASE_MS * 2 ** (retry - 1))
  return Math.floor(whole / 2 + random() * (whole / 2))
}

function sleep(clock: ApprovalClock, ms: number): Promise<void> {
  return new Promise(resolve => {
    clock.setTimeout(resolve, ms)
  })
}

/** Step 6: a 422's errors on one line, each `field: message`. */
function fieldErrorsMessage(error: unknown): string | undefined {
  return fieldErrors(error)
    ?.map(({ field, message }) => (field ? `${field}: ${message}` : message))
    .join('; ')
}

/**
 * A failed run. `mayHaveSaved` is whether a PUT of the run may still have
 * stored Manual: by default, whether one may have been applied. `command`
 * is the kubectl command the outcome carries as its `fallback` (the order
 * on `OffSwitchOutcome`):
 * - `'none'`: none, after the older-CRD failure (step 6, spec §6.3 B0 and B1);
 * - `'remove_block'`: the command that removes an empty block
 *   (`offSwitchRemoveBlockFallback`), when empty settings may remain;
 * - `'auto'`, the default: the merge patch that adds the block when the run's
 *   last read had no `spec.approval`, else the how-to's JSON patch.
 */
function offSwitchFailed(
  run: OffSwitchRun,
  message: string,
  {
    mayHaveSaved = run.mayHaveWritten,
    command = 'auto',
  }: { mayHaveSaved?: boolean; command?: 'auto' | 'none' | 'remove_block' } = {}
): OffSwitchOutcome {
  const namespace = run.namespace ?? run.callerNamespace
  const commands = {
    none: () => null,
    remove_block: () => offSwitchRemoveBlockFallback(run.host, namespace),
    auto: () =>
      run.lastReadNoBlock
        ? offSwitchNoBlockFallback(run.host, namespace)
        : offSwitchFallback(run.host, namespace),
  }
  return { kind: 'failed', message, fallback: commands[command](), mayHaveSaved }
}

/**
 * The command's target. The admin pastes it into a shell, so a name or
 * namespace that is no Kubernetes name (no Host can have one) stays a
 * placeholder, as does a namespace nothing gave.
 */
function kubectlTarget(name: string, namespace: string | undefined): string {
  const ns =
    namespace !== undefined && KUBERNETES_NAMESPACE.test(namespace)
      ? namespace
      : NAMESPACE_PLACEHOLDER
  const host = KUBERNETES_NAME.test(name) ? name : NAME_PLACEHOLDER
  return `-n ${ns} patch host ${host}`
}

/** The patches of the three commands, after `kubectl -n <namespace> patch host <name>`. */
const ADD_CEILING_PATCH = `--type=json -p '[{"op":"add","path":"/spec/approval/modeCeiling","value":"manual"}]'`
const CREATE_BLOCK_PATCH = `--type=merge -p '{"spec":{"approval":{"modeCeiling":"manual"}}}'`
const REMOVE_BLOCK_PATCH = `--type=json -p '[{"op":"test","path":"/spec/approval","value":{}},{"op":"remove","path":"/spec/approval"}]'`

/**
 * Step 6: the how-to's command that lowers the ceiling by hand, with the
 * name and namespace checks of `kubectlTarget`. Exported for the tab, which
 * shows it for a run that threw.
 *
 * The JSON Patch op is `add`, not `replace`: `replace` fails when the block
 * has no `modeCeiling`, which the Host CRD does not default, while `add` sets
 * it either way. Both fail when `spec.approval` is absent: a run whose last
 * read had no block shows `offSwitchNoBlockFallback` instead.
 */
export function offSwitchFallback(name: string, namespace: string | undefined): string {
  return `kubectl ${kubectlTarget(name, namespace)} ${ADD_CEILING_PATCH}`
}

/**
 * Step 6's fallback for a failed run whose last read had no `spec.approval`
 * (spec §6.3 B1, step 3's merge patch), with the same name and namespace
 * checks. It creates the block with `modeCeiling: manual`, which replaces the
 * cluster default for that agent, as the switch's own write would. A merge
 * patch, not a JSON Patch `add` of `/spec/approval`: on a block created since
 * the read, `add` would replace the whole block, while the merge patch sets
 * only `modeCeiling` and keeps the rest.
 */
function offSwitchNoBlockFallback(name: string, namespace: string | undefined): string {
  return `kubectl ${kubectlTarget(name, namespace)} ${CREATE_BLOCK_PATCH}`
}

/**
 * The fallback of a run that may have left an empty `spec.approval` it could
 * not remove (spec §6.3 B1, "Empty settings remain"), with the same name and
 * namespace checks: it removes the block, so the cluster default applies
 * again. A `test` operation first makes kubectl refuse the patch unless the
 * stored block is still exactly `{}`, so a block another writer has filled
 * since is not deleted. The tab shows it after its own intro, with a line that asks for a
 * reload first: when the agent shows no approval settings of its own, there
 * is nothing to remove.
 */
function offSwitchRemoveBlockFallback(name: string, namespace: string | undefined): string {
  return `kubectl ${kubectlTarget(name, namespace)} ${REMOVE_BLOCK_PATCH}`
}

/**
 * What a failed run's command does, so the tab can show it with its own
 * intro and line (spec §6.3 B1): add the ceiling (`offSwitchFallback`),
 * create the block (`offSwitchNoBlockFallback`) or remove an empty block
 * (`offSwitchRemoveBlockFallback`). `kubectlTarget` keeps the name and
 * namespace to Kubernetes names, so the patch at the end tells them apart.
 */
type OffSwitchCommand = 'add_ceiling' | 'create_block' | 'remove_block'

export function offSwitchCommandOf(command: string): OffSwitchCommand {
  if (command.endsWith(` ${REMOVE_BLOCK_PATCH}`)) return 'remove_block'
  if (command.endsWith(` ${CREATE_BLOCK_PATCH}`)) return 'create_block'
  return 'add_ceiling'
}

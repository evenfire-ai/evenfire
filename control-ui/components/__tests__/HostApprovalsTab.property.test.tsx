/**
 * The approval settings property suite (spec §7 A6 "Property suite", plan Task
 * 23). It renders the real agent page over the fake control-api, through the
 * page harness, and runs generated interleavings of the spec §7 A2 events
 * E1–E23 as fast-check commands. The oracle is the history: the safety
 * properties S1–S8 and the liveness properties L1–L5 (spec §7 A4) are checked
 * on the fake's log, on the stored Host as it changed, and on the rendered
 * page.
 *
 * **PR B1, the Modes and channels card** (spec §7 PR B, plan Task 20). The
 * model also runs the card's commands (Edit, each field, Save, Cancel, and the
 * confirmation dialog's confirm and back) and the events F1–F10, F12, F13,
 * F15 and F17–F24, reached through the PR A commands, `ExternalSpec` (F21),
 * `PerToolFirstSave` (F19), a card PUT held or hung before its apply (F23)
 * and a per-tool save between the card's Edit and its Save (F24). The CRD
 * choice includes a v0.12.1 cluster whose apiserver ignores strict field
 * validation (`ignoresStrict`), where the switch's PUT on an agent with no
 * block stores `{}`: the run fails, says that the agent now has empty
 * settings, and leaves them. F11 (a channel connected during a write), F14 (a
 * PR A tab) and F16 (two browser tabs) stay out; U11, U20 and U16 cover them,
 * and S9 is U11's and the contract test's. Its checks, each counted by name:
 * S2card, S3card, S4cardAfterSwitch (S4 over outcomes), S7card,
 * S7dialogClosed, S10, S11, S12, S13, S14fence and S14noFence, L6, L7, and
 * the base's own (cardBaseCreation, cardBaseSwitch, cardBaseSwitchStale,
 * cardBaseSwitchRead).
 *
 * **The card's base in the oracle** (spec A6). When the card turns dirty the
 * suite reads what the edit view showed and takes, as the base, the answer
 * this view could have shown (its own loads, and this instance's own
 * settings-group write answers) that shows those values, of the highest
 * generation (`captureCardBase`); hidden lists come from that answer. Then
 * only two things of the same instance move the base, each taken from the
 * fake's log: a raise-guard stop (the base takes its read's generation), and
 * an own write, a switch run or a per-tool save, by one rule
 * (`applyCardOwnWrites`):
 * - a write whose stored Host is of an older generation than the base changes
 *   nothing;
 * - otherwise a switch gives the base its ceiling, and a write that created
 *   the block gives it existence and `defaultPolicy`;
 * - the base takes the write's generation only when the read under the PUT
 *   that decided the write had the base's generation. Any other write leaves
 *   the generation, so the next raise stops at the raise guard.
 * Own writes that settle while a card save of the instance runs are held
 * until that save settles, then applied in the order they settled. A load
 * never moves the base of a dirty card; a clean card takes the next load as
 * its base. A dirty card that comes back to its base keeps that base until a
 * load or an own write brings new data, even when no single answer holds it.
 *
 * **Scheduling.** The fake's `schedule` hook hands each Host-route point that
 * decides an ordering to `fc.scheduler()`: a read's arrival (it takes its
 * answer from the store then), a write's apply, and every delivery. A `Step`
 * command releases one of them inside `act`; the scheduler picks which. Every
 * other request (`/admin/llm-models`, routes the fake does not model) passes
 * at once. The protocols run on the virtual clock (test/fixtures/approvalClock),
 * which only `AdvanceClock` and the drain at the end move.
 *
 * **Who sent each request.** `saveTools`, `saveSettings` and `setManualNow`
 * are wrapped, unchanged, so that each call runs inside an `AsyncLocalStorage` context;
 * `fetch` reads the context and tags the fake's log entry. A request with no
 * tag is a load, or one of the page's older saves (Overview, Model,
 * guardrails); the pre-PR A tab's PUT (E23) is the suite's own, with its own
 * tag. The wrappers also record each save's and each switch's outcome. What
 * the page shows is read from the DOM; every toast is recorded as it appears.
 *
 * **When each property is checked.**
 * - After every step and press: S5 (the tab shows only its agent's data; a
 *   continuation writes nothing into it), L1 and S6 (a written group, and
 *   the block's existence, show the write's values or a later load's, never
 *   an older load's; the settings group may also show a source of a higher
 *   generation, spec §6.9), and, as a
 *   save or a switch settles, L2 (message and draft after an error), L4 (the
 *   outcome is shown in its tab), L5 (the tab loads again) and S4's "no
 *   switch result without a run".
 * - Also after every step, each approval toast both ways: it comes from a
 *   save or a switch that settled in that step, with that outcome's text and
 *   tone, and each outcome that owes a toast shows one (a saved
 *   continuation's approval warnings included, L6). A success toast with
 *   no `saved` save behind it breaks S3; with no `saved` or `already` switch,
 *   S4. So does a success toast in other words, unless it is one of the
 *   page's own save toasts.
 * - Also after every step, for the card: S11 (after a write of this instance
 *   created the block, the tab never shows the agent inheriting unless a
 *   later load says so); and as a write settles, L6 (each approval warning of
 *   its answer is shown: in the card's notice, the switch's result, the
 *   per-tool section, or the root toast) and L7 (after a switch outcome of
 *   this instance, a card in Edit has Manual as its draft's highest mode).
 * - At rest, once the scheduler is drained and the clock has run out: S1, S2,
 *   S3, S4, S7 and S8 on the history, L1 and L2 again, L3, and L4 (every
 *   switch run was shown, in its tab or by its toast); and for the card
 *   S2card, S3card, S4 over outcomes (S4cardAfterSwitch), S7card, S10, S12,
 *   S13, S14 (a run that reports Manual leaves no raise of this page that can
 *   still be stored, and writes over a Manual it finds only for such a raise)
 *   and cardBaseSwitchRead.
 * - After a fixed example: that it reached the case it pins (`PINS`), as a
 *   harness check.
 * The properties a step breaks are thrown together, so a counterexample names
 * each one.
 *
 * **The oracle's own readers.** The ceiling and the channel switches come
 * from mcp-host's `readModeCeiling` and `readChannelSwitch`. The ceiling is
 * read per session channel (`rpc`, `email`, `telegram`, `slack`, `teams`) on
 * a loaded Host: an absent one is allow_all for Telegram, Slack and Teams and
 * manual for the others (#1828 M1), so "Manual", for the switch, is manual on
 * all five. The block, the
 * tools (true, false or absent), the policy, the approvers and the judge come
 * from readers in this file, not from the product's helpers. The one product
 * helper left is `looseningItems`, for S7 (see its import). The card's
 * outcomes (S4 over outcomes, S7card's lines, the notice's lowering sentences)
 * compose mcp-host's `requestedApprovalMode`, `readModeCeiling`,
 * `readChannelCap` and `effectiveApprovalMode`, as the A6 outcome fixture
 * does (`reachOf`), never `lib/approvalEffective`. The section's
 * "Unsaved changes" decides nothing: the suite keeps its own dirty flag from
 * the rows it set.
 *
 * **Runs (PR A Ruling 53).** `APPROVAL_MODEL_RUNS` generated runs (default 50, see
 * Budget) follow the fixed `EXAMPLES`. `APPROVAL_MODEL_SEED` sets the seed, which is
 * logged; `APPROVAL_MODEL_PATH` with `APPROVAL_MODEL_REPLAY` replays a reported
 * failure (its `path` and its commands' `replayPath`);
 * `APPROVAL_MODEL_NO_SHRINK=1` reports the first failure unshrunk (mutant
 * runs); `APPROVAL_MODEL_DEBUG=1` prints each command and each release.
 *
 * **What is out of the model.**
 * - A 401, and a session change in this or another document (E17's last
 *   cases): both end the session, and a session change posts on a
 *   BroadcastChannel that other test files in other threads hear. Scenario
 *   tests cover them (hostApprovalSave.*.test.ts, T25).
 * - A hung `/detail` load, an older save's hung request, and a hung pre-PR A
 *   PUT: they time out on the real 30 s client timer, not the virtual clock.
 * - E24 (a reload while the switch runs) and E25 (two browser tabs).
 * - Ruling 52: every seeded block goes through the run's CRD, and the CRD
 *   never changes in a run, so no per-tool PUT stores less than it sends;
 *   the per-tool prune check (§6.4 step 9) never fires here. Under the
 *   v0.12.1 CRD the switch writes a `modeCeiling` the CRD lacks: control-api
 *   sends it with strict field validation and answers 422
 *   `approval_field_unsupported` (§6.9), nothing is stored, and the switch
 *   fails with the older-CRD message and no kubectl command (§6.3). With
 *   `ignoresStrict` the apiserver prunes it instead: the switch's PUT stores
 *   no ceiling (and `{}` on an agent with no block, which stays), and a card PUT that
 *   writes a field the CRD lacks stores without it (`not_stored`).
 *
 * The agents are `alpha` and `beta`, names no other test file uses: the
 * Host-changed notice also crosses threads on its BroadcastChannel.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import fc from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  effectiveApprovalMode,
  readChannelCap,
  readChannelSwitch,
  readModeCeiling,
  requestedApprovalMode,
} from '../../../mcp-host/src/core/approval/approvalMode'
import type { ApprovalConfig } from '../../../mcp-host/src/core/extensions/approvalTypes'
import {
  FIRST_SAVE_DIALOG_TITLE,
  FIRST_SAVE_POLICY_LABEL,
  LOOSENING_CANCEL_LABEL,
  LOOSENING_CONFIRM_LABEL,
  LOOSENING_DIALOG_TITLE,
} from '../../components/HostApprovalSection/constants'
import type { FirstSavePolicy, RowState } from '../../components/HostApprovalSection/types'
import {
  CANCEL_LABEL,
  CHANNEL_LABELS,
  CREATED_BLOCK_TEXT,
  EDIT_LABEL,
  HIGHEST_MODE_LABEL,
  INHERITED_POLICY_TEXT,
  MODES_CARD_TITLE,
  MODES_SAVED_TOAST,
  RESULT_CHANNEL_LABELS,
  UNBLOCKED_TEXT,
  UNBLOCK_LABEL,
  WHO_CAN_RAISE_LABEL,
} from '../../components/HostApprovalsTab/constants'
import { apiSend } from '../../lib/api'
import type { HighestMode, MessagingChannel } from '../../lib/approvalEffective'
// S7 only: spec A6 makes the loosening oracle (approvalLoosening.oracle.test.ts,
// checked against mcp-host's asks fixture) the check of the item list itself;
// this suite checks that every item a write loosens was in a confirmed dialog.
import { looseningItems } from '../../lib/approvalLoosening'
import { notifyHostChanged } from '../../lib/hostApprovalDisplay'
import {
  type ApprovalWarningCode,
  type CardPolicyChoice,
  EMPTY_SETTINGS_STORED_MESSAGE,
  type OffSwitchOutcome,
  RAISE_GUARD_LINE,
  type SettingsSaveInput,
  type SettingsSaveOutcome,
  type ToolsSaveInput,
  type ToolsSaveOutcome,
  __setApprovalClockForTests,
  isSettingManual,
  setManualNow,
} from '../../lib/hostApprovalSave'
import {
  type VirtualClock,
  createVirtualClock,
  seededRandom,
} from '../../test/fixtures/approvalClock'
import {
  type HostPageHandle,
  pageMountDefaults,
  perToolSection,
  renderHostPage,
  resetApprovalTestState,
} from '../../test/fixtures/approvalPageHarness'
import { materializeHostResource } from '../../test/fixtures/contextResource'
import {
  type FakeControlApi,
  type FakeControlApiOptions,
  type FakeHold,
  type FakeLogEntry,
  type HostObject,
  createFakeControlApi,
} from '../../test/fixtures/fakeControlApi'
import { buildGuardrailDetailScenario } from '../../test/fixtures/guardrailProducer'
import {
  type HostCrdApprovalVersion,
  defaultApprovalBlock,
  loadHostCrdApprovalSchema,
  pruneApprovalBlock,
} from '../../test/fixtures/hostCrdApproval'

// ── The two protocol entry points, wrapped so that their requests carry a tag ──

const tracking = vi.hoisted(() => ({
  save: null as
    | null
    | ((input: ToolsSaveInput, run: () => Promise<ToolsSaveOutcome>) => Promise<ToolsSaveOutcome>),
  manual: null as
    | null
    | ((host: string, run: () => Promise<OffSwitchOutcome>) => Promise<OffSwitchOutcome>),
  card: null as
    | null
    | ((
        input: SettingsSaveInput,
        run: () => Promise<SettingsSaveOutcome>
      ) => Promise<SettingsSaveOutcome>),
}))

vi.mock('../../lib/hostApprovalSave', async importOriginal => {
  const actual = await importOriginal<typeof import('../../lib/hostApprovalSave')>()
  return {
    ...actual,
    saveTools: (input: ToolsSaveInput) =>
      tracking.save ? tracking.save(input, () => actual.saveTools(input)) : actual.saveTools(input),
    saveSettings: (input: SettingsSaveInput) =>
      tracking.card
        ? tracking.card(input, () => actual.saveSettings(input))
        : actual.saveSettings(input),
    setManualNow: (host: string, options?: { namespace?: string }) =>
      tracking.manual
        ? tracking.manual(host, () => actual.setManualNow(host, options))
        : actual.setManualNow(host, options),
  }
})

// ── Budget (Ruling 53) ──────────────────────────────────────────────────────

// N = 50, below the spec's 100 (PR A Ruling 53: the largest N under 60 s inside the
// whole control-ui run; B1 Ruling 47). For PR A, on an Apple M4 with Node 24
// (9 workers), N = 100 took 54-78 s there and N = 75 took 41-48 s. With the
// Modes and channels card (plan Task 20, seed 101, 10 cores) and 36 fixed
// examples, N = 75 took 64.7-65.6 s there, N = 60 61.7-64.0 s, N = 55
// 57.4-58.1 s (within 2 s of the limit) and N = 50 51.8-52.5 s; with 42
// examples, N = 50 took 44.4-55.6 s in 3 runs, with 47 54.4-56.0 s, and with
// the 48 of the third review round 54.7-55.6 s. Alone, N = 75 takes 22-28 s.
// APPROVAL_MODEL_RUNS=100 runs the spec's N.
const NUM_RUNS = Number(process.env.APPROVAL_MODEL_RUNS ?? 50)
const MAX_COMMANDS = 60
/**
 * The per-test timeout, per run: about twice the slowest mean time per run
 * measured inside the whole control-ui run (0.67 s with the card: 64.0 s over
 * 96 runs at N = 60; PR A's was 0.68 s, 78.4 s over 116 runs; single runs
 * there took up to 2.5 s). About 132 s at N = 50 with 48 examples, and it
 * grows with APPROVAL_MODEL_RUNS.
 */
const TIMEOUT_MS_PER_RUN = 1_350

// ── Agents, and what marks each one's data (S5) ─────────────────────────────

type Agent = 'alpha' | 'beta'
const AGENTS: readonly Agent[] = ['alpha', 'beta']
const OTHER: Readonly<Record<Agent, Agent>> = { alpha: 'beta', beta: 'alpha' }
/** The native rows each agent's drafts and external writes touch: disjoint, so a row tells the agent. */
const NATIVE: Readonly<Record<Agent, readonly string[]>> = {
  alpha: ['shell_exec', 'http_request', 'json_transform', 'cron_manage'],
  beta: ['browser_open', 'clerum__generate_pdf', 'system_info', 'workflow_trigger'],
}
/** A custom row only an external writer sets. */
const PROBE: Readonly<Record<Agent, string>> = { alpha: 'alpha_probe', beta: 'beta_probe' }
/** Telegram approvers, which the read view shows under "Only listed people". */
const APPROVERS: Readonly<Record<Agent, readonly string[]>> = {
  alpha: ['alpha-7001', 'alpha-7002'],
  beta: ['beta-8001', 'beta-8002'],
}

const APPROVALS_SLUG = 'approval-settings'
type TabSlug = 'approval-settings' | 'overview' | 'model' | 'advanced'
const TAB_LABEL: Readonly<Record<TabSlug, string>> = {
  'approval-settings': 'Approvals',
  overview: 'Overview',
  model: 'Models & creds',
  advanced: 'Advanced',
}
const HOST_ROUTE = /^\/api\/v1\/admin\/hosts\/([^/]+)(\/detail)?$/

// ── Recorded answers (CLAUDE.md push rule 5) ────────────────────────────────

type WireAnswer = { status: number; body: unknown }

function wire(path: string): WireAnswer {
  const { status, body } = JSON.parse(readFileSync(resolve(__dirname, path), 'utf8')) as WireAnswer
  return { status, body }
}

// control-api's production 500 (recorded on /detail; the same handler answers
// every Host route), its 403 envelope (recorded on a PUT), its 422, and the
// proxy's own 502 and 504.
const SERVER_500 = wire('../../../control-api/test/fixtures/wire/host-detail-500.wire.json')
const SERVER_403 = wire('../../../control-api/test/fixtures/wire/host-put-403.wire.json')
const SERVER_422 = wire('../../../control-api/test/fixtures/wire/host-put-422.wire.json')
const PROXY_502 = wire('../../test/fixtures/wire/proxy-502.wire.json')
const PROXY_504 = wire('../../test/fixtures/wire/proxy-504.wire.json')

// ── Copy the checks read (spec §6.3 step 7, §6.4, §6.5; written out) ────────

const TOOLS_SAVED_TOAST = 'Per-tool overrides saved.'
/**
 * Spec §6.9 step 10, written out: the sentence a save's continuation adds for
 * each approval warning (L6).
 */
const APPROVAL_LOWERED_TEXT =
  'Telegram, Slack and Teams chats that this change lowers will show approval cards again.'
const APPROVAL_WARNING_TEXT: Readonly<Record<ApprovalWarningCode, string>> = {
  approval_ceiling_lowered: APPROVAL_LOWERED_TEXT,
  approval_policy_restricted: APPROVAL_LOWERED_TEXT,
  approval_channel_capped: APPROVAL_LOWERED_TEXT,
  approval_channels_unchecked:
    'Could not check whether this agent has a Telegram, Slack or Teams channel. If it has one, chats this change lowers will show approval cards again.',
}
/**
 * The success toasts of the page's own saves that the model presses: Overview
 * and Model (app/hosts/[name]/page.tsx) and the guardrail removal
 * (components/HostGuardrailsSection). Every other success toast must be an
 * approval toast that an outcome owes.
 */
const PAGE_SAVE_TOASTS: ReadonlySet<string> = new Set([
  'Agent configuration saved.',
  'Model configuration saved.',
  'sample-hook removed from this agent.',
])
const MODE_BY_LABEL: Readonly<Record<string, 'manual' | 'auto' | 'allow_all'>> = {
  Manual: 'manual',
  Auto: 'auto',
  'Allow all': 'allow_all',
}
/** The Highest mode value of an agent that stores no ceiling (#1828 M1, spec §6.2). */
const FIXED_CHANNELS_ONLY_LABEL = 'Allow all, except email'
/** The label of the Modes and channels card's policy row (spec §6.2). */
const POLICY_ROW_LABEL = 'Who can run above Manual from a channel'
const POLICY_TEXT: Readonly<Record<'open' | 'cli_only' | 'designated_approvers', string>> = {
  open: 'Everyone',
  cli_only: 'Nobody (Desktop only)',
  designated_approvers: 'Only listed people',
}
const CLUSTER_DEFAULT_TEXT = 'Set by the cluster default (not shown here).'
const INHERITING_TEXT = 'This agent has no approval settings of its own.'

// ── Types ───────────────────────────────────────────────────────────────────

type Owner = { kind: 'save' | 'switch' | 'legacy' | 'card'; id: number }
type Tools = Record<string, boolean>
type OlderKind = 'overview' | 'model' | 'guardrails'

/** The section's base for S2: what it showed when it became dirty, and the log entry that held it. */
type BaseCapture = { tools: Tools; inherited: boolean; logLen: number; source: number | 'seed' }

/** What a press of Save (or Confirm, or Retry) hands the save it starts. */
type Press = {
  viewId: number
  draft: Tools
  base: BaseCapture | null
  /** The labels of the loosening dialog confirmed for this call; null when none was. */
  labels: string[] | null
  /**
   * The policy the suite chose in the first-save dialog it answered for this
   * save; absent when no such dialog showed. The oracle's first-save policy
   * is this, never the section's own input.
   */
  firstSavePolicy?: FirstSavePolicy
}

type View = {
  id: number
  instanceId: number
  agent: Agent
  base: BaseCapture | null
  /** The press whose dialog is open, for the Confirm that follows it. */
  dialog: Press | null
  /**
   * The last write that seeded each write group (spec §6.9 "Display state"):
   * `settings` (`modeCeiling`, `defaultPolicy`, `channels`; the switch and a
   * per-tool first save) and `tools` (the per-tool save).
   */
  groupWrites: { settings?: GroupWrite; tools?: GroupWrite }
  /** The last settled write of any group, which says whether the block exists. */
  lastWrite?: GroupWrite
  /** The log when the view opened, and whether it has shown a Host or a failed first load. */
  openedLogLen: number
  shown: boolean
  firstLoadFailed: boolean
  /** The switch's result the tab showed after the last step. */
  result: string
  /**
   * The oracle's own "dirty": the rows the admin set differ from the base, by
   * the oracle's reader, in the edit session the suite last opened.
   */
  dirty: boolean
  /** The Modes and channels card of this view, as the oracle holds it. */
  card: CardOracle
  /**
   * The block-creating writes of this instance that settled in this view: a
   * switch run that created the block, a card first save and a per-tool first
   * save (spec §6.9, "When a write of this instance creates the block"; S11, S12).
   */
  creations: Array<{
    kind: 'switch' | 'card' | 'save'
    owner: Owner
    settleLogLen: number
    settleStep: number
  }>
  /**
   * The answers this instance's own writes seeded the settings group with in
   * this view (the switch, card saves, per-tool first saves), from the log:
   * with this view's loads, what the card could have shown (`captureCardBase`).
   */
  settingsSeeds: Array<{ host: HostObject; seq: number; tick: number }>
}

/**
 * The card's base (spec A6, "The card's base in the oracle"): the block, its
 * existence and its generation, from the logged answer it was captured from,
 * and since then the replacements of this instance's own writes.
 */
type CardBase = {
  block: Record<string, unknown> | undefined
  exists: boolean
  generation: number | undefined
  /** The logged answer the base was captured from (its seq). */
  source: number
  logLen: number
  /** The step the card turned dirty in. */
  step: number
  /**
   * A switch run's own rule and its log disagree on whether it created the
   * block (after a lost answer): S2card does not hold a write to existence.
   */
  existenceUncertain?: boolean
  /**
   * The switch run whose stored Host is newer than `generation`, which it left
   * as it was: another write came between the base and the run's read. The
   * next raise from this base must stop at the raise guard (cardBaseSwitchRead).
   */
  keptBySwitch?: number
}

/** A write of this instance other than the card's own, as the card takes it, from the log. */
type CardOwnWrite = {
  origin: 'switch' | 'tools'
  /** The Host the write stored, or the Manual one the switch found. */
  host: HostObject
  created: boolean
  /** The generation of the read under the PUT that decided it; none when a later read did. */
  readGeneration: number | undefined
  /** The switch run, when `origin` is `switch`. */
  record?: SwitchRecord
}

/**
 * The card's draft as the oracle reads it: the edit view's highest mode,
 * policy and switches, and the lists the suite typed and the channels it
 * unblocked in this edit session. A list it did not type is the base's.
 */
type CardDraftOracle = {
  mode: HighestMode
  policy: CardPolicyChoice | null
  switches: Record<MessagingChannel, boolean>
  listed: Partial<Record<MessagingChannel, string[]>>
  unblocked: MessagingChannel[]
}

/** What a card Save (or a dialog's confirm) hands the save it starts. */
type CardPress = {
  viewId: number
  draft: CardDraftOracle
  /** The oracle's base when Save was pressed; a raise-guard stop moves its generation. */
  base: CardBase
  /** The chat types of the dialog confirmed for this save; null when no dialog showed. */
  labels: SessionChannel[] | null
  /** The confirmed dialog showed the raise guard's line (spec §6.9 step 6). */
  guardLine: boolean
  /** The step Save was pressed in. */
  pressStep: number
}

type CardOracle = {
  /** The card shows its edit view (read from the page after each step). */
  editing: boolean
  dirty: boolean
  base: CardBase | null
  /** The lists typed and the channels unblocked in this edit session. */
  listed: Partial<Record<MessagingChannel, string[]>>
  unblocked: Set<MessagingChannel>
  /** The press whose dialog is open, for the confirm that follows it. */
  dialog: CardPress | null
  /** Own writes held while a card save of this view runs, in the order they settled. */
  held: CardOwnWrite[]
  /** Each own write a dirty card's base took, in order, with the generation it left, for the pins. */
  applied: Array<{ kind: 'tools' | 'switch'; generation: number | undefined; step: number }>
  /** The edit view after the last step; null out of Edit. */
  form: CardForm | null
  /**
   * The base generation of a clean card in Edit after an own write, or after
   * its draft came back to its base: it holds until a load of the view is
   * delivered after `tick`, which the clean card takes as its base. `base` is
   * set when an own write or an edit made the draft equal to a dirty card's
   * base: the card still shows that base, which no single answer may hold.
   */
  kept: {
    generation: number | undefined
    tick: number
    bySwitch?: number
    base?: CardBase
  } | null
  /** The last switch that closed the card's dialog, until a load after it was seen (S7dialogClosed). */
  closedDialog: { switchId: number; tick: number } | null
}

type CardSaveRecord = {
  card: true
  id: number
  agent: Agent
  input: SettingsSaveInput
  press: CardPress
  instanceId: number
  viewId: number
  startStep: number
  outcome?: SettingsSaveOutcome
  settleStep?: number
  settleLogLen?: number
  /** It settled in the view (the card) that ran it. */
  settledInView?: boolean
  /** afterCommand has applied its settle; until then the card's save still runs for the oracle. */
  processed?: boolean
  /** When the save settled on the suite's ordering clock (`World.tick`). */
  settleTick?: number
  /** When the save started (its Save or confirm) on that clock. */
  startTick: number
}

type GroupWrite = { stored: HostObject; settleLogLen: number; settleStep: number }

/** A page instance: `mountStep` is the step it mounted in (requests sent before belong to another). */
type Instance = { id: number; agent: Agent; tab: TabSlug; viewId: number | null; mountStep: number }

type SaveRecord = {
  id: number
  agent: Agent
  input: ToolsSaveInput
  press: Press
  instanceId: number
  viewId: number
  startStep: number
  sectionDropped: boolean
  outcome?: ToolsSaveOutcome
  settleStep?: number
  settleLogLen?: number
  /** It settled (a re-asking `reconfirm` has not): the tab reported it. */
  reported?: boolean
  /** Whether it settled in the tab and section it ran in. */
  settledInView?: boolean
}

type SwitchRecord = {
  id: number
  agent: Agent
  instanceId: number
  startClock: number
  startStep: number
  outcome?: OffSwitchOutcome
  settleStep?: number
  settleLogLen?: number
  settleClock?: number
  shown: boolean
  /** An `AdvanceClock` command moved the clock while the run went on (L3 then promises nothing). */
  clockMoved: boolean
  /** Whether it settled in the instance and agent that ran it. */
  settledInInstance?: boolean
  /**
   * Run by a second Approvals tab of the agent in this browser tab
   * (`SwitchElsewhere`), which shows its outcome itself: no toast of it here.
   */
  elsewhere?: boolean
}

type StoreEvent = {
  agent: Agent
  kind: 'external' | 'bump' | 'request'
  entry?: FakeLogEntry
  owner?: Owner | null
  before: HostObject
  after: HostObject
  step: number
  logLen: number
}

type FaultKind =
  | 'drop'
  | 'applied-504'
  | 'applied-502'
  | 'unapplied-504'
  | 'hang'
  | '403'
  | '422'
  | '500'
  | '502'
  | '504'
  | '429'
  /** Held before its apply until `ReleaseHold` (or `ApplyLate`) lets it go. */
  | 'hold'
type FaultTarget = 'put' | 'read' | 'load'

type Fault = {
  agent: Agent
  target: FaultTarget
  kind: FaultKind
  method: string
  path: string
  hold: FakeHold
  entrySeq?: number
  /** A write whose apply waits for `ApplyLate` (E22). */
  applyHeld: boolean
  appliedLate: boolean
}

type ToastSeen = { text: string; tone: string; step: number }

type Stats = { events: Record<string, number>; checks: Record<string, number> }

type World = {
  scheduler: fc.Scheduler
  fake: FakeControlApi
  clock: VirtualClock
  crd: HostCrdApprovalVersion
  /** The apiserver prunes a field the CRD lacks instead of refusing it (no strict field validation). */
  ignoresStrict: boolean
  /** Agents with an active Telegram, Slack or Teams channel: control-api's capping check warns. */
  liveBot: Agent[]
  page: HostPageHandle
  instance: Instance
  instanceSeq: number
  views: Map<number, View>
  viewSeq: number
  owners: Map<number, Owner | null>
  /** The step each logged request was sent in. */
  sentAt: Map<number, number>
  saves: SaveRecord[]
  switches: SwitchRecord[]
  cardSaves: CardSaveRecord[]
  legacyCount: number
  press: Press | null
  cardPress: CardPress | null
  /** A switch run starting now is a second Approvals tab's (`SwitchElsewhere`). */
  elsewhere: boolean
  justSettled: Array<SaveRecord | SwitchRecord | CardSaveRecord>
  /** The step each scheduled read arrived in: it took its answer from the store then. */
  arrivedAt: Map<number, number>
  /** The step each scheduled write reached its apply point (accepted or refused there). */
  appliedAt: Map<number, number>
  /**
   * One clock over every request's send, arrival and delivery, and every card
   * save's settle: it orders what a step's single number cannot.
   */
  tick: number
  sentTick: Map<number, number>
  arrivedTick: Map<number, number>
  /** The fake reached the delivery point; set even when the client had given up. */
  deliveredTick: Map<number, number>
  seeds: Record<Agent, HostObject>
  observed: Record<Agent, HostObject>
  appliedSeen: Set<number>
  timeline: StoreEvent[]
  faults: Fault[]
  conflicts: Record<Agent, number>
  toasts: ToastSeen[]
  observer: MutationObserver
  /** Log seqs in the order their answers reached the client, and as a set. */
  deliveries: number[]
  delivered: Set<number>
  /** The properties broken in this step, each with what broke it. */
  violations: string[]
  /** The section's message after the last step, to tell one a continuation wrote. */
  lastMessage: string | null
  step: number
  renames: number
  stats: Stats
}

type Model = Record<string, never>

// ── Small helpers ───────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Equality of JSON values; object key order is ignored, array order is not. */
function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => sameJson(item, b[index]))
    )
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a)
    return (
      keys.length === Object.keys(b).length &&
      keys.every(key => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
    )
  }
  return a === b
}

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T)
}

function violation(property: string, message: string): Error {
  return new Error(`${property}: ${message}`)
}

/** Records a broken property; the step's checks all run, then `raise` throws them together. */
function flag(w: World, property: string, message: string): void {
  w.violations.push(`${property}: ${message}`)
}

function raise(w: World): void {
  if (w.violations.length === 0) return
  const list = w.violations.splice(0)
  throw new Error(
    `${list.length} propert${list.length === 1 ? 'y' : 'ies'} broken at step ${w.step}:\n${list.join('\n')}`
  )
}

function harnessError(message: string): Error {
  return new Error(`property suite harness: ${message}`)
}

function count(stats: Stats, kind: 'events' | 'checks', key: string, by = 1): void {
  stats[kind][key] = (stats[kind][key] ?? 0) + by
}

function agentOfPath(path: string): Agent | null {
  const match = HOST_ROUTE.exec(path)
  const name = match ? decodeURIComponent(match[1]) : null
  return name === 'alpha' || name === 'beta' ? name : null
}

function isDetailPath(path: string): boolean {
  return HOST_ROUTE.exec(path)?.[2] === '/detail'
}

/** The Host a logged read answered: a Host GET's body, or a `/detail` bundle's `host`. */
function hostOfRead(entry: FakeLogEntry): HostObject | undefined {
  if (entry.response?.status !== 200) return undefined
  const body = entry.response.body
  if (isDetailPath(entry.path)) return isRecord(body) ? (body.host as HostObject) : undefined
  return body as HostObject
}

// ── The oracle's readers (spec A6: independent of the code under test) ────
//
// None of these is the product's (lib/approvalEffective). The ceiling and the
// channel switches are mcp-host's own readers, imported by relative path as
// approvalEffective.parity.test.ts does; the block, the three-valued tools,
// the policy and the rest are local, written to mcp-host's semantics.

const CHANNEL_TYPES = ['telegram', 'email', 'slack', 'teams'] as const

/** The Host's own `spec.approval`, as mcp-host takes it: an object, or none (the agent inherits). */
function blockOf(host: unknown): Record<string, unknown> | undefined {
  const spec = isRecord(host) ? host.spec : undefined
  const block = isRecord(spec) ? spec.approval : undefined
  return isRecord(block) ? block : undefined
}

/**
 * mcp-host reads the ceiling and the switches from the Host's own block only.
 * Every block here is one mcp-host has read (`hostLoaded`).
 */
function snapshotOf(block: Record<string, unknown> | undefined) {
  // The stored block, as it is: `ApprovalConfig` declares fields a stored
  // block may lack, and the two readers read every field as unknown.
  const config = block as unknown as ApprovalConfig | undefined
  return { effective: config, hostSpec: config, hostLoaded: true }
}

/**
 * The ceiling a Desktop (rpc) session runs under (approvalMode.ts
 * readModeCeiling): the one a per-tool save's loosening check is measured at.
 */
function ceilingOfBlock(
  block: Record<string, unknown> | undefined
): 'manual' | 'auto' | 'allow_all' {
  return readModeCeiling(snapshotOf(block), 'rpc')
}

/** The session channels mcp-host reads a ceiling for; `rpc` is Desktop. */
const SESSION_CHANNELS = ['rpc', 'email', 'telegram', 'slack', 'teams'] as const
type SessionChannel = (typeof SESSION_CHANNELS)[number]

/** Every session channel's ceiling, as one comparable value. */
function ceilingKeyOfBlock(block: Record<string, unknown> | undefined): string {
  return JSON.stringify(
    SESSION_CHANNELS.map(channel => [channel, readModeCeiling(snapshotOf(block), channel)])
  )
}

function ceilingKeyOf(host: unknown): string {
  return ceilingKeyOfBlock(blockOf(host))
}

/** "Manual", as the switch reports it: every session channel's ceiling is manual. */
function manualEverywhere(host: unknown): boolean {
  return SESSION_CHANNELS.every(
    channel => readModeCeiling(snapshotOf(blockOf(host)), channel) === 'manual'
  )
}

/** What the Highest mode row's value says of each channel's ceiling. */
function shownCeilingKey(label: string): string {
  const mode = MODE_BY_LABEL[label]
  if (mode !== undefined) return ceilingKeyOfBlock({ modeCeiling: mode })
  if (label === FIXED_CHANNELS_ONLY_LABEL) return ceilingKeyOfBlock({})
  return label
}

/**
 * `tools`, three-valued: an override is an explicit true or false; an absent,
 * null or undefined value is no override, and key order does not matter.
 * The model writes nothing else, so any other value is a harness error.
 */
function overridesOf(block: Record<string, unknown> | undefined): Tools {
  const tools = block?.tools
  const out: Tools = {}
  if (!isRecord(tools)) return out
  for (const [name, value] of Object.entries(tools)) {
    if (value === null || value === undefined) continue
    if (typeof value !== 'boolean') throw harnessError(`tools.${name} is ${JSON.stringify(value)}`)
    out[name] = value
  }
  return out
}

function effectiveTools(host: unknown): Tools {
  return overridesOf(blockOf(host))
}

/** Two override maps hold the same overrides. */
function sameTools(a: Tools, b: Tools): boolean {
  const keys = Object.keys(a)
  return (
    keys.length === Object.keys(b).length &&
    keys.every(key => Object.hasOwn(b, key) && b[key] === a[key])
  )
}

/**
 * `defaultPolicy` as mcp-host's readApproverPolicy (approverPolicy.ts) reads
 * it: absent, null, empty and `channel_users` are the open policy; an unknown
 * value refuses every channel approval.
 */
function policyOf(block: Record<string, unknown> | undefined): string {
  const policy = block?.defaultPolicy
  if (policy === undefined || policy === null || policy === '' || policy === 'channel_users') {
    return 'open'
  }
  if (policy === 'cli_only' || policy === 'designated_approvers') return policy
  return `unknown:${typeof policy === 'string' ? policy : JSON.stringify(policy)}`
}

/** A channel's switch (mcp-host readChannelSwitch), `enabled` (absent is on) and approvers (a set of exact strings). */
function channelOf(
  block: Record<string, unknown> | undefined,
  type: (typeof CHANNEL_TYPES)[number]
) {
  const channels = block?.channels
  const entry = isRecord(channels) ? channels[type] : undefined
  return {
    switch: readChannelSwitch(snapshotOf(block), type),
    enabled: isRecord(entry) && entry.enabled !== undefined ? entry.enabled : true,
    approvers: [
      ...new Set(approversOf(isRecord(entry) ? entry.approvers : undefined, type)),
    ].sort(),
  }
}

/**
 * A channel's approvers as exact strings, never coerced; absent is none. The
 * model writes them only as lists of strings, and mcp-host refuses any other
 * shape (approverPolicy.ts), so one is a harness error.
 */
function approversOf(listed: unknown, type: string): string[] {
  if (listed === undefined) return []
  if (!Array.isArray(listed) || !listed.every(item => typeof item === 'string')) {
    throw harnessError(`channels.${type}.approvers is ${JSON.stringify(listed)}, not a string list`)
  }
  return listed
}

/** The judge model: a trimmed string, or none (the code default). */
function judgeOf(block: Record<string, unknown> | undefined): string | null {
  const model = block?.shellClassifierModel
  return typeof model === 'string' && model.trim().length > 0 ? model.trim() : null
}

/**
 * Every leaf of a spec, by dotted path: arrays and scalars are leaves, objects
 * are walked, and `approval` also has a leaf for its existence. An empty object
 * has no leaf: `tools: {}` and no `tools` read the same.
 */
function leaves(spec: unknown): Map<string, string> {
  const out = new Map<string, string>()
  const walk = (value: unknown, path: string) => {
    if (isRecord(value)) {
      for (const [key, child] of Object.entries(value)) walk(child, path ? `${path}.${key}` : key)
      return
    }
    out.set(path, JSON.stringify(value))
  }
  if (isRecord(spec)) {
    walk(spec, '')
    if (isRecord(spec.approval)) out.set('approval', '{block}')
  }
  return out
}

function changedKeys(before: Map<string, string>, after: Map<string, string>): string[] {
  const keys = new Set([...before.keys(), ...after.keys()])
  return [...keys].filter(key => before.get(key) !== after.get(key))
}

/** Leaves whose effective value differs between two blocks (spec decision 13), by the oracle's readers. */
function unstoredLeaves(
  sent: Record<string, unknown> | undefined,
  stored: Record<string, unknown> | undefined
): string[] {
  const out: string[] = []
  if (ceilingKeyOfBlock(sent) !== ceilingKeyOfBlock(stored)) out.push('modeCeiling')
  if (policyOf(sent) !== policyOf(stored)) out.push('defaultPolicy')
  if (judgeOf(sent) !== judgeOf(stored)) out.push('shellClassifierModel')
  for (const type of CHANNEL_TYPES) {
    if (!sameJson(channelOf(sent, type), channelOf(stored, type))) out.push(`channels.${type}`)
  }
  if (!sameTools(overridesOf(sent), overridesOf(stored))) out.push('tools')
  return out
}

// ── The card's settings and outcomes, by the oracle's readers ──────────────

const MODE_RANK: Readonly<Record<'manual' | 'auto' | 'allow_all', number>> = {
  manual: 0,
  auto: 1,
  allow_all: 2,
}
/** Telegram, Slack and Teams: no approval step, so a first save's line is the cluster default's. */
const FIXED_SESSION_CHANNELS: ReadonlySet<SessionChannel> = new Set(['telegram', 'slack', 'teams'])
/** The channels whose settings the card owns. */
const CARD_CHANNELS: readonly MessagingChannel[] = ['telegram', 'slack', 'teams', 'email']

/**
 * The highest mode a session of `owner` (undefined: anyone not listed) runs at
 * on `type` under `block` (spec §6.9, the outcome function), composed from
 * mcp-host's own readers as the A6 outcome fixture composes them:
 * min(requested allow_all, ceiling, channel cap).
 */
function reachOf(
  block: Record<string, unknown> | undefined,
  type: SessionChannel,
  owner: string | undefined
): 'manual' | 'auto' | 'allow_all' {
  const snapshot = snapshotOf(block)
  return effectiveApprovalMode(
    requestedApprovalMode(type, 'allow_all'),
    readModeCeiling(snapshot, type),
    readChannelCap(snapshot, type, owner)
  )
}

/** The owners whose outcome can differ: anyone not listed, and each person listed in either block. */
function ownersOf(
  ...blocks: Array<Record<string, unknown> | undefined>
): Array<string | undefined> {
  const listed = new Set<string>()
  for (const block of blocks) {
    for (const type of CHANNEL_TYPES) {
      for (const id of channelOf(block, type).approvers) if (id !== '') listed.add(id)
    }
  }
  return [undefined, ...listed]
}

/**
 * The chat types with a loosening line from `before` to `after` (spec §6.6,
 * "Card changes"): some owner's outcome rises. On a first save (`before`
 * undefined) Desktop and email are measured from the code defaults, and each
 * of Telegram, Slack and Teams that ends above Manual is a line, whatever the
 * cluster default was (spec A6's named exception).
 */
function risingChannels(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>
): Set<SessionChannel> {
  const firstSave = before === undefined
  const out = new Set<SessionChannel>()
  for (const type of SESSION_CHANNELS) {
    for (const owner of ownersOf(before, after)) {
      const now = reachOf(after, type, owner)
      if (firstSave && FIXED_SESSION_CHANNELS.has(type)) {
        if (now !== 'manual') out.add(type)
        continue
      }
      if (MODE_RANK[now] > MODE_RANK[reachOf(before ?? {}, type, owner)]) out.add(type)
    }
  }
  return out
}

/** A write raised an outcome above Manual: some chat type and owner end above Manual, and higher than before. */
function raisedAboveManual(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined
): boolean {
  return SESSION_CHANNELS.some(type =>
    ownersOf(before, after).some(owner => {
      const now = reachOf(after, type, owner)
      return now !== 'manual' && MODE_RANK[now] > MODE_RANK[reachOf(before, type, owner)]
    })
  )
}

/**
 * The settings the card owns (spec §6.9), each on its effective value by the
 * oracle's readers: the ceiling per session channel, the policy, and each
 * channel's switch, `enabled` and listed people (a set).
 */
function cardSettingsOfBlock(block: Record<string, unknown> | undefined): Map<string, string> {
  const out = new Map<string, string>([
    ['modeCeiling', ceilingKeyOfBlock(block)],
    ['defaultPolicy', policyOf(block)],
  ])
  for (const type of CARD_CHANNELS) {
    const channel = channelOf(block, type)
    out.set(`channels.${type}.switch`, channel.switch)
    out.set(`channels.${type}.enabled`, JSON.stringify(channel.enabled))
    out.set(`channels.${type}.approvers`, JSON.stringify(channel.approvers))
  }
  return out
}

/** The card settings whose effective values differ. */
function cardDifferences(a: Map<string, string>, b: Map<string, string>): string[] {
  return [...a.keys()].filter(key => a.get(key) !== b.get(key))
}

/**
 * The settings a card draft stands for, over the base it was set on: the
 * highest mode, the policy (the base's while none is chosen), each switch,
 * `enabled` (true after "Unblock", else the base's) and the listed people
 * (the list typed, else the base's).
 */
function draftCardSettings(draft: CardDraftOracle, base: CardBase): Map<string, string> {
  const out = new Map<string, string>([
    [
      'modeCeiling',
      ceilingKeyOfBlock(draft.mode === 'fixed_channels_only' ? {} : { modeCeiling: draft.mode }),
    ],
    [
      'defaultPolicy',
      draft.policy === null ? policyOf(base.block) : policyOf({ defaultPolicy: draft.policy }),
    ],
  ])
  for (const type of CARD_CHANNELS) {
    const was = channelOf(base.block, type)
    const typed = draft.listed[type]
    out.set(
      `channels.${type}.switch`,
      readChannelSwitch(
        snapshotOf({ channels: { [type]: { allowModeChange: draft.switches[type] } } }),
        type
      )
    )
    out.set(
      `channels.${type}.enabled`,
      JSON.stringify(draft.unblocked.includes(type) ? true : was.enabled)
    )
    out.set(
      `channels.${type}.approvers`,
      JSON.stringify(typed ? [...new Set(typed)].sort() : was.approvers)
    )
  }
  return out
}

/** The draft differs from its base (spec §6.9 States): on a setting, or a policy chosen with no block. */
function cardDraftDirty(draft: CardDraftOracle, base: CardBase): boolean {
  return (
    cardDifferences(draftCardSettings(draft, base), cardSettingsOfBlock(base.block)).length > 0 ||
    (draft.policy !== null && !base.exists)
  )
}

/** The CRD prunes and defaults the block, as the apiserver does on write (Ruling 52). */
function throughCrd(
  block: Record<string, unknown>,
  crd: HostCrdApprovalVersion
): Record<string, unknown> {
  const schema = loadHostCrdApprovalSchema(crd)
  return defaultApprovalBlock(pruneApprovalBlock(block, schema), schema)
}

// ── DOM readers ─────────────────────────────────────────────────────────────

function tabRoot(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.cu-host-approvals-tab')
}

/**
 * A button by its accessible name (its `aria-label`, or else its text). Read
 * with selectors, not role queries: the suite reads the page after every step.
 */
function button(scope: ParentNode, name: string | RegExp): HTMLButtonElement | null {
  for (const node of scope.querySelectorAll<HTMLButtonElement>('button')) {
    const label = node.getAttribute('aria-label') ?? (node.textContent ?? '').trim()
    if (typeof name === 'string' ? label === name : name.test(label)) return node
  }
  return null
}

/** An open dialog of `role` by its title (DialogShell's `aria-labelledby`). */
function dialogNamed(role: 'dialog' | 'alertdialog', title: string): HTMLElement | null {
  for (const node of document.querySelectorAll<HTMLElement>(`[role="${role}"]`)) {
    const labelId = node.getAttribute('aria-labelledby')
    const label = labelId ? document.getElementById(labelId)?.textContent : null
    if ((label ?? '').trim() === title) return node
  }
  return null
}

function usable(element: HTMLElement | null): element is HTMLElement {
  return (
    element !== null &&
    !(element as HTMLButtonElement).disabled &&
    element.getAttribute('aria-disabled') !== 'true'
  )
}

/** The overrides the section's rows show, read or edit view: true is Required, false is Skip. */
function shownRows(section: HTMLElement): Tools {
  const rows: Tools = {}
  for (const row of section.querySelectorAll<HTMLElement>('[data-tool-row]')) {
    const name = row.dataset.toolRow ?? ''
    if (row.dataset.toolState === 'required') rows[name] = true
    else if (row.dataset.toolState === 'skip') rows[name] = false
  }
  return rows
}

function editing(section: HTMLElement): boolean {
  return button(section, 'Cancel') !== null
}

function sectionMessage(section: HTMLElement): HTMLElement | null {
  return section.querySelector<HTMLElement>('.cu-host-approval-section__message')
}

function dialogOpen(): boolean {
  return document.querySelector('[role="dialog"], [role="alertdialog"]') !== null
}

function inheritingShown(root: HTMLElement): boolean {
  return Array.from(root.querySelectorAll('.cu-host-approvals-tab__banner')).some(node =>
    (node.textContent ?? '').includes(INHERITING_TEXT)
  )
}

/** A read-view row's value, by its label, in the tab. */
function rowValue(root: HTMLElement, label: string): string | null {
  const term = Array.from(root.querySelectorAll('dt')).find(node => node.textContent === label)
  return (
    term?.nextElementSibling?.querySelector('.cu-host-approvals-tab__value')?.textContent ?? null
  )
}

/** Every open dialog of `role` titled `title`. */
function dialogsNamed(role: 'dialog' | 'alertdialog', title: string): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(`[role="${role}"]`)).filter(node => {
    const labelId = node.getAttribute('aria-labelledby')
    const label = labelId ? document.getElementById(labelId)?.textContent : null
    return (label ?? '').trim() === title
  })
}

/** The card's confirmation dialog: it shares the per-tool dialog's title, and holds the card's table. */
function cardDialog(): HTMLElement | null {
  return (
    dialogsNamed('alertdialog', LOOSENING_DIALOG_TITLE).find(
      node => node.querySelector('.cu-host-approvals-tab__dialog') !== null
    ) ?? null
  )
}

/** The per-tool section's loosening dialog (not the card's). */
function toolsDialog(): HTMLElement | null {
  return (
    dialogsNamed('alertdialog', LOOSENING_DIALOG_TITLE).find(
      node => node.querySelector('.cu-host-approvals-tab__dialog') === null
    ) ?? null
  )
}

/** The Modes and channels card, by its heading. */
function cardRoot(): HTMLElement | null {
  const heading = Array.from(document.querySelectorAll<HTMLElement>('h3')).find(
    node => node.textContent === MODES_CARD_TITLE
  )
  return heading?.closest<HTMLElement>('section') ?? null
}

function cardEditing(card: HTMLElement): boolean {
  return card.querySelector('[data-card-action="save"]') !== null
}

function cardFieldset(card: HTMLElement, legend: string): HTMLFieldSetElement | null {
  return (
    Array.from(card.querySelectorAll<HTMLFieldSetElement>('fieldset')).find(
      node => node.querySelector('legend')?.textContent === legend
    ) ?? null
  )
}

/** A channel's row of the card's channel table, by its row header. */
function cardChannelRow(card: HTMLElement, channel: MessagingChannel): HTMLElement | null {
  const header = Array.from(card.querySelectorAll<HTMLElement>('th[scope="row"]')).find(
    node => node.textContent === CHANNEL_LABELS[channel]
  )
  return header?.closest<HTMLElement>('tr') ?? null
}

/** What the card's edit view shows, read with the oracle's own selectors. */
type CardForm = {
  mode: HighestMode | null
  policy: CardPolicyChoice | null
  /** The policy group says the agent has no settings of its own (`INHERITED_POLICY_TEXT`). */
  inherited: boolean
  switches: Record<MessagingChannel, boolean>
  /** Each channel's listed people as typed, while the column shows them. */
  listed: Partial<Record<MessagingChannel, string[]>>
  /** Each channel the row says is blocked for listed people (with Unblock), while shown. */
  blocked: Partial<Record<MessagingChannel, boolean>>
}

function checkedValue(fieldset: HTMLFieldSetElement | null): string | null {
  return fieldset?.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.value ?? null
}

function listedEntries(text: string): string[] {
  return text.split(/\r?\n/).filter(line => line.trim() !== '')
}

function cardForm(card: HTMLElement): CardForm {
  const policyGroup = cardFieldset(card, WHO_CAN_RAISE_LABEL)
  const switches = {} as Record<MessagingChannel, boolean>
  const listed: CardForm['listed'] = {}
  const blocked: CardForm['blocked'] = {}
  for (const channel of CARD_CHANNELS) {
    const row = cardChannelRow(card, channel)
    switches[channel] =
      row?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked ?? false
    const area = row?.querySelector<HTMLTextAreaElement>('textarea')
    if (area) listed[channel] = listedEntries(area.value)
    if (row && area) {
      blocked[channel] =
        button(row, UNBLOCK_LABEL) !== null || (row.textContent ?? '').includes(UNBLOCKED_TEXT)
    }
  }
  return {
    mode: checkedValue(cardFieldset(card, HIGHEST_MODE_LABEL)) as HighestMode | null,
    policy: checkedValue(policyGroup) as CardPolicyChoice | null,
    inherited: (policyGroup?.textContent ?? '').includes(INHERITED_POLICY_TEXT),
    switches,
    listed,
    blocked,
  }
}

/** The highest-mode radio a block seeds, by the oracle's reader. */
function highestModeOfBlock(block: Record<string, unknown> | undefined): HighestMode {
  const ceiling = block?.modeCeiling
  if (ceiling === undefined) return 'fixed_channels_only'
  return ceiling === 'auto' || ceiling === 'allow_all' ? ceiling : 'manual'
}

/** The policy radio a block seeds: none with no block, or for a value that is none of the three. */
function policyChoiceOfBlock(block: Record<string, unknown> | undefined): CardPolicyChoice | null {
  if (block === undefined) return null
  const policy = policyOf(block)
  if (policy === 'open') return 'channel_users'
  return policy === 'cli_only' || policy === 'designated_approvers' ? policy : null
}

/** Whether a clean edit view showing `form` shows the values of `block`. */
function formShows(form: CardForm, block: Record<string, unknown> | undefined): boolean {
  if (form.mode !== highestModeOfBlock(block)) return false
  if (form.policy !== policyChoiceOfBlock(block)) return false
  if (form.inherited !== (block === undefined)) return false
  for (const channel of CARD_CHANNELS) {
    const stored = channelOf(block, channel)
    if (form.switches[channel] !== (stored.switch === 'allow_all')) return false
    const listed = form.listed[channel]
    if (listed && !sameJson([...new Set(listed)].sort(), stored.approvers)) return false
    const blocked = form.blocked[channel]
    if (blocked !== undefined && blocked !== (stored.enabled === false)) return false
  }
  return true
}

/** The chat types of the card dialog's table rows. */
function cardDialogChannels(dialog: HTMLElement): SessionChannel[] {
  const byLabel = new Map(
    Object.entries(RESULT_CHANNEL_LABELS).map(([type, label]) => [label, type as SessionChannel])
  )
  return Array.from(dialog.querySelectorAll<HTMLElement>('tbody th[scope="row"]'))
    .map(node => byLabel.get(node.textContent ?? ''))
    .filter((type): type is SessionChannel => type !== undefined)
}

// ── The world of one run ────────────────────────────────────────────────────

const requestOwner = new AsyncLocalStorage<Owner>()

type BlockSeed = {
  ceiling: 'manual' | 'auto' | 'allow_all' | null
  policy: 'channel_users' | 'cli_only' | 'designated_approvers' | null
  tools: Array<[number, boolean]>
  approvers: number
  probe: boolean | null
  /** Telegram stores `enabled: false`, set outside the card (spec §6.2, "Unblock"). */
  blocked?: boolean
}

type Setup = {
  crd: HostCrdApprovalVersion
  /**
   * The apiserver ignores strict field validation (a control-api without B0,
   * spec §6.3 B1): a field the CRD lacks is pruned, not refused. Only the
   * v0.12.1 CRD lacks one, so it matters only there.
   */
  ignoresStrict?: boolean
  start: Agent
  blocks: Record<Agent, BlockSeed | null>
  /** Agents with an active Telegram, Slack or Teams channel (#1828 M2); none when absent. */
  liveBot?: Agent[]
  random: number
  /** A fixed example's name: what it must reach (`PINS`). Generated runs have none. */
  pin?: keyof typeof PINS
}

function blockFrom(agent: Agent, seed: BlockSeed): Record<string, unknown> {
  const tools: Record<string, boolean> = {}
  for (const [slot, value] of seed.tools) tools[NATIVE[agent][slot % NATIVE[agent].length]] = value
  if (seed.probe !== null) tools[PROBE[agent]] = seed.probe
  return {
    ...(seed.ceiling ? { modeCeiling: seed.ceiling } : {}),
    ...(seed.policy ? { defaultPolicy: seed.policy } : {}),
    channels: {
      telegram: {
        approvers: APPROVERS[agent].slice(0, 1 + (seed.approvers % 2)),
        ...(seed.blocked ? { enabled: false } : {}),
      },
    },
    tools,
  }
}

/** A seeded Host. A block goes through the run's CRD; a Host with none keeps none (Ruling 52). */
function seedHost(agent: Agent, seed: BlockSeed | null, crd: HostCrdApprovalVersion): HostObject {
  const spec: Record<string, unknown> = {}
  if (agent === 'alpha') {
    const [scenarioHost] = buildGuardrailDetailScenario('sample-hook', agent).hosts.items
    spec.guardrails = scenarioHost.spec?.guardrails
  }
  const block = seed === null ? undefined : blockFrom(agent, seed)
  if (isRecord(block)) spec.approval = throughCrd(block, crd)
  return materializeHostResource(
    {
      metadata: { name: agent },
      spec: {
        host: agent,
        contextRef: 'ctx-a',
        secretRef: `${agent}-llm`,
        channels: [],
        model: { provider: 'openai', name: 'gpt-5.4-mini' },
      },
    },
    { spec }
  )
}

function emptyStats(): Stats {
  return { events: {}, checks: {} }
}

const totals = { runs: 0, ms: [] as number[], stats: emptyStats() }

function addStats(into: Stats, from: Stats): void {
  for (const kind of ['events', 'checks'] as const) {
    for (const [key, value] of Object.entries(from[kind])) count(into, kind, key, value)
  }
}

function scheduleHook(world: () => World): NonNullable<FakeControlApiOptions['schedule']> {
  return async (point, entry) => {
    const w = world()
    const agent = agentOfPath(entry.path)
    if (agent === null) return
    if (point === 'arrival' && entry.kind === 'write') return
    if (point === 'apply' && entry.kind === 'read') return
    await w.scheduler.schedule(
      Promise.resolve(),
      `${point} ${entry.method} ${entry.path.replace('/api/v1/admin/hosts/', '')} #${entry.seq}`
    )
    if (point === 'apply') w.appliedAt.set(entry.seq, w.step)
    if (point === 'arrival') {
      w.arrivedAt.set(entry.seq, w.step)
      w.arrivedTick.set(entry.seq, (w.tick += 1))
      // F23: a switch read arrives while a card PUT that raises is sent and not applied.
      if (w.owners.get(entry.seq)?.kind === 'switch' && cardRaiseInFlight(w, agent)) {
        count(w.stats, 'events', 'F23')
      }
    }
    if (point === 'delivery') {
      w.deliveries.push(entry.seq)
      w.delivered.add(entry.seq)
      w.deliveredTick.set(entry.seq, (w.tick += 1))
    }
    // E6, timed: a status write lands just before a versioned PUT applies (L3).
    if (point === 'apply' && entry.versionSent !== undefined && w.conflicts[agent] > 0) {
      w.conflicts[agent] -= 1
      w.fake.bumpVersion(agent, 'status')
      count(w.stats, 'events', 'E6')
    }
  }
}

/**
 * Lets the work a release or a press started run to its end: macrotask turns
 * until two in a row leave the log, the scheduler, the toasts and the clock as
 * they were (at most 20). Every turn is inside the caller's `act`.
 */
async function flush(w: World): Promise<void> {
  let last = ''
  for (let turn = 0; turn < 20; turn += 1) {
    await new Promise(done => setImmediate(done))
    const now = `${w.fake.log.length}/${w.scheduler.count()}/${w.toasts.length}/${w.clock.pending()}`
    if (turn >= 1 && now === last) return
    last = now
  }
}

async function inAct(w: World, fn: () => void | Promise<void>): Promise<void> {
  await act(async () => {
    await fn()
    await flush(w)
  })
}

async function startWorld(scheduler: fc.Scheduler, setup: Setup): Promise<World> {
  cleanup()
  resetApprovalTestState()
  const clock = createVirtualClock()
  __setApprovalClockForTests(clock, seededRandom(setup.random))
  const seeds = {
    alpha: seedHost('alpha', setup.blocks.alpha, setup.crd),
    beta: seedHost('beta', setup.blocks.beta, setup.crd),
  }
  let world: World | undefined
  const fake = createFakeControlApi({
    hosts: { alpha: seeds.alpha, beta: seeds.beta },
    crd: setup.crd,
    versionRule: true,
    ignoresStrictFieldValidation: setup.ignoresStrict ?? false,
    activeFixedModeChannels: setup.liveBot ?? [],
    defaults: pageMountDefaults(),
    schedule: scheduleHook(() => world as World),
  })
  const owners = new Map<number, Owner | null>()
  const sentAt = new Map<number, number>()
  const tagged: FakeControlApi = {
    ...fake,
    fetch: (input, init) => {
      const owner = requestOwner.getStore() ?? null
      const before = fake.log.length
      const response = fake.fetch(input, init)
      if (fake.log.length > before) {
        const entry = fake.log[before]
        owners.set(entry.seq, owner)
        sentAt.set(entry.seq, world?.step ?? 0)
        if (world) {
          world.sentTick.set(entry.seq, (world.tick += 1))
        }
        // The fake gives an armed hold to the first matching request after it.
        const fault = world?.faults.find(
          item =>
            item.entrySeq === undefined && item.method === entry.method && item.path === entry.path
        )
        if (fault) fault.entrySeq = entry.seq
      }
      return response
    },
  }
  const toasts: ToastSeen[] = []
  const observer = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement) || !node.classList.contains('cu-toast')) continue
        const tone = Array.from(node.classList)
          .find(name => name.startsWith('cu-toast--'))
          ?.slice('cu-toast--'.length)
        toasts.push({
          text: node.querySelector('.cu-toast__text')?.textContent ?? '',
          tone: tone ?? '',
          step: world?.step ?? 0,
        })
      }
    }
  })
  observer.observe(document.body, { childList: true, subtree: true })
  let page: HostPageHandle | undefined
  world = {
    scheduler,
    fake,
    clock,
    crd: setup.crd,
    ignoresStrict: setup.ignoresStrict ?? false,
    liveBot: setup.liveBot ?? [],
    page: undefined as unknown as HostPageHandle,
    instance: { id: 1, agent: setup.start, tab: APPROVALS_SLUG, viewId: null, mountStep: 0 },
    instanceSeq: 1,
    views: new Map(),
    viewSeq: 0,
    owners,
    sentAt,
    saves: [],
    switches: [],
    cardSaves: [],
    legacyCount: 0,
    press: null,
    cardPress: null,
    elsewhere: false,
    justSettled: [],
    arrivedAt: new Map(),
    appliedAt: new Map(),
    tick: 0,
    sentTick: new Map(),
    arrivedTick: new Map(),
    deliveredTick: new Map(),
    seeds: { alpha: clone(seeds.alpha), beta: clone(seeds.beta) },
    observed: { alpha: fake.stored('alpha'), beta: fake.stored('beta') },
    appliedSeen: new Set(),
    timeline: [],
    faults: [],
    conflicts: { alpha: 0, beta: 0 },
    toasts,
    observer,
    deliveries: [],
    delivered: new Set(),
    violations: [],
    lastMessage: null,
    step: 0,
    renames: 0,
    stats: emptyStats(),
  }
  openView(world)
  installTracking(world)
  const started = world
  // The page's mount reads that the fake does not schedule answer at once:
  // their continuations run inside this act.
  await inAct(started, () => {
    page = renderHostPage({ fake: tagged, name: setup.start, tab: APPROVALS_SLUG })
  })
  started.page = page as HostPageHandle
  return started
}

function openView(w: World): void {
  if (w.instance.tab !== APPROVALS_SLUG) {
    w.instance.viewId = null
    return
  }
  w.viewSeq += 1
  w.views.set(w.viewSeq, {
    id: w.viewSeq,
    instanceId: w.instance.id,
    agent: w.instance.agent,
    base: null,
    dialog: null,
    groupWrites: {},
    openedLogLen: w.fake.log.length,
    shown: false,
    firstLoadFailed: false,
    result: '',
    dirty: false,
    card: newCardOracle(),
    creations: [],
    settingsSeeds: [],
  })
  w.instance.viewId = w.viewSeq
}

function newCardOracle(): CardOracle {
  return {
    editing: false,
    dirty: false,
    base: null,
    listed: {},
    unblocked: new Set(),
    dialog: null,
    held: [],
    applied: [],
    form: null,
    kept: null,
    closedDialog: null,
  }
}

function currentView(w: World): View | null {
  return w.instance.viewId === null ? null : (w.views.get(w.instance.viewId) ?? null)
}

function installTracking(w: World): void {
  tracking.save = (input, run) => {
    const press = w.press
    const view = press ? w.views.get(press.viewId) : undefined
    if (!press || !view) {
      // Not thrown: the section turns a throw of saveTools into an error
      // outcome. Flagged, it fails the step this save starts in.
      flag(w, 'harness', 'saveTools ran outside a press of Save, Confirm or Retry')
      return run()
    }
    const record: SaveRecord = {
      id: w.saves.length + 1,
      agent: view.agent,
      input: clone(input),
      press,
      instanceId: view.instanceId,
      viewId: view.id,
      startStep: w.step,
      sectionDropped: false,
    }
    w.saves.push(record)
    count(w.stats, 'events', 'E1')
    if (w.switches.some(item => item.agent === record.agent && !item.outcome)) {
      count(w.stats, 'events', 'E12')
    }
    if (w.cardSaves.some(save => save.agent === record.agent && !save.outcome)) {
      count(w.stats, 'events', 'F7')
    }
    return requestOwner.run({ kind: 'save', id: record.id }, run).then(outcome => {
      record.outcome = outcome
      record.settleStep = w.step
      record.settleLogLen = w.fake.log.length
      w.justSettled.push(record)
      return outcome
    })
  }
  tracking.manual = (host, run) => {
    const agent = host as Agent
    const record: SwitchRecord = {
      id: w.switches.length + 1,
      agent,
      instanceId: w.elsewhere ? -1 : w.instance.id,
      startClock: w.clock.now(),
      startStep: w.step,
      // A second Approvals tab shows its own outcome (L4 is that tab's).
      shown: w.elsewhere,
      clockMoved: false,
      ...(w.elsewhere ? { elsewhere: true } : {}),
    }
    w.switches.push(record)
    count(w.stats, 'events', 'E2')
    if (w.saves.some(save => save.agent === agent && !save.outcome)) count(w.stats, 'events', 'E12')
    if (w.cardSaves.some(save => save.agent === agent && !save.outcome)) {
      count(w.stats, 'events', 'F20')
    }
    return requestOwner.run({ kind: 'switch', id: record.id }, run).then(outcome => {
      record.outcome = outcome
      record.settleStep = w.step
      record.settleLogLen = w.fake.log.length
      record.settleClock = w.clock.now()
      w.justSettled.push(record)
      return outcome
    })
  }
  tracking.card = (input, run) => {
    const press = w.cardPress
    const view = press ? w.views.get(press.viewId) : undefined
    if (!press || !view) {
      // Not thrown: the card turns a throw of saveSettings into an error
      // outcome. Flagged, it fails the step this save starts in.
      flag(w, 'harness', 'saveSettings ran outside a press of the card Save or its dialog confirm')
      return run()
    }
    const record: CardSaveRecord = {
      card: true,
      id: w.cardSaves.length + 1,
      agent: view.agent,
      input: clone(input),
      press,
      instanceId: view.instanceId,
      viewId: view.id,
      startStep: w.step,
      startTick: (w.tick += 1),
    }
    w.cardSaves.push(record)
    count(w.stats, 'events', 'F1')
    // F7: a per-tool save of the agent is in flight too. F20: a switch run of
    // the agent goes on while this save runs (or starts while it does, below).
    if (w.saves.some(save => save.agent === record.agent && !save.outcome)) {
      count(w.stats, 'events', 'F7')
    }
    if (w.switches.some(item => item.agent === record.agent && !item.outcome)) {
      count(w.stats, 'events', 'F20')
    }
    return requestOwner.run({ kind: 'card', id: record.id }, run).then(outcome => {
      record.outcome = outcome
      record.settleStep = w.step
      record.settleLogLen = w.fake.log.length
      record.settleTick = w.tick += 1
      w.justSettled.push(record)
      return outcome
    })
  }
}

async function stopWorld(w: World): Promise<void> {
  w.observer.disconnect()
  tracking.save = null
  tracking.manual = null
  tracking.card = null
  cleanup()
  resetApprovalTestState()
  vi.unstubAllGlobals()
}

// ── History ─────────────────────────────────────────────────────────────────

/** Records every change of a stored Host since the last look, with the request that made it. */
function observeStores(w: World, cause: 'external' | 'other'): void {
  for (const agent of AGENTS) {
    const now = w.fake.stored(agent)
    const before = w.observed[agent]
    if (sameJson(now, before)) continue
    const applied = w.fake.log.filter(
      entry =>
        entry.kind === 'write' &&
        entry.applied &&
        !w.appliedSeen.has(entry.seq) &&
        agentOfPath(entry.path) === agent
    )
    if (applied.length > 1) throw harnessError(`two writes applied to ${agent} in one step`)
    for (const entry of applied) w.appliedSeen.add(entry.seq)
    const entry = applied[0]
    const kind = entry ? 'request' : cause === 'external' ? 'external' : 'bump'
    if (kind === 'bump' && !sameJson(now.spec, before.spec)) {
      throw harnessError(`${agent}'s spec changed with no request and no external write`)
    }
    w.timeline.push({
      agent,
      kind,
      entry,
      owner: entry ? (w.owners.get(entry.seq) ?? null) : undefined,
      before,
      after: now,
      step: w.step,
      logLen: w.fake.log.length,
    })
    w.observed[agent] = now
    if (entry && w.crd === 'v0.12.1') {
      const sent = isRecord(entry.body) ? (entry.body.spec as Record<string, unknown>) : undefined
      if (unstoredLeaves(blockOf({ spec: sent }), blockOf(now)).length > 0)
        count(w.stats, 'events', 'E7')
    }
  }
}

// ── Steps and the drain ─────────────────────────────────────────────────────

async function step(w: World): Promise<void> {
  w.step += 1
  if (w.scheduler.count() === 0) {
    await inAct(w, () => undefined)
  } else {
    await act(async () => {
      await w.scheduler.waitOne()
      await flush(w)
    })
    if (process.env.APPROVAL_MODEL_DEBUG) {
      const released = w.scheduler
        .report()
        .filter(item => item.status !== 'pending')
        .at(-1)
      console.info(`  [${w.step}] released ${released?.label ?? '?'}`)
    }
  }
  afterCommand(w)
}

async function advanceClock(w: World, ms: number): Promise<void> {
  w.step += 1
  await inAct(w, () => w.clock.advance(ms))
  afterCommand(w)
}

/** Releases every scheduled point and runs the clock until nothing is left to happen. */
async function drain(w: World): Promise<void> {
  for (let guard = 0; guard < 4000; guard += 1) {
    if (w.scheduler.count() > 0) {
      await step(w)
      continue
    }
    const [next] = w.clock.timers()
    if (next) {
      await advanceClock(w, Math.max(0, next.remaining))
      continue
    }
    await step(w)
    if (w.scheduler.count() === 0 && w.clock.pending() === 0) return
  }
  throw harnessError('the run did not come to rest')
}

// ── After every command and step: settle checks, S5, S6 ───────────────────

function afterCommand(w: World): void {
  observeStores(w, 'other')
  trackSection(w)
  trackView(w)
  const view = currentView(w)
  const card = cardRoot()
  if (view) view.card.editing = onApprovals(w) && card !== null && cardEditing(card)
  const settled = w.justSettled.splice(0)
  // A save that settled in its tab in this same step explains the tab's toast
  // and the section's message; a continuation's checks leave those to it.
  const inViewSaves = settled.filter(
    (record): record is SaveRecord => isToolsSave(record) && saveInView(w, record)
  )
  for (const record of settled) {
    if (isCardSave(record)) settleCardSave(w, record)
    else if (isToolsSave(record)) settleSave(w, record, inViewSaves)
    else settleSwitch(w, record)
  }
  trackCard(w)
  checkApprovalToasts(w, settled)
  checkSwitchResult(w, settled)
  checkS5(w)
  checkS11(w)
  checkGroups(w, false)
  const section = perToolSection()
  const message = section ? sectionMessage(section) : null
  w.lastMessage = message ? (message.textContent ?? '') : null
  raise(w)
}

type Settled = SaveRecord | SwitchRecord | CardSaveRecord

function isCardSave(record: Settled): record is CardSaveRecord {
  return 'card' in record
}

function isToolsSave(record: Settled): record is SaveRecord {
  return 'input' in record && !('card' in record)
}

function isSwitch(record: Settled): record is SwitchRecord {
  return !('input' in record)
}

/**
 * S4 on the page: a switch result the tab shows comes from a run of the
 * switch, for this agent, that settled in this step.
 */
function checkSwitchResult(w: World, settled: readonly Settled[]): void {
  const view = currentView(w)
  const root = tabRoot()
  if (!view || !root || !onApprovals(w)) return
  const result = root.querySelector('.cu-host-approvals-tab__switch-result')?.textContent ?? ''
  if (result !== '' && result !== view.result) {
    const ran = settled.some(
      record =>
        isSwitch(record) && record.agent === view.agent && record.instanceId === w.instance.id
    )
    if (!ran)
      flag(
        w,
        'S4',
        `the ${view.agent} tab shows a switch result no run of the switch settled: "${result.slice(0, 60)}"`
      )
  }
  view.result = result
}

function onApprovals(w: World): boolean {
  return w.instance.tab === APPROVALS_SLUG
}

/** A save in flight loses its section when the tab drops it (C13); it then reports to the root toast. */
function trackSection(w: World): void {
  if (!onApprovals(w) || perToolSection() !== null) return
  for (const save of w.saves) {
    if (save.outcome === undefined && save.instanceId === w.instance.id) save.sectionDropped = true
  }
}

/** E14: the view's first load failed (its banner shows, with nothing loaded). */
function trackView(w: World): void {
  const view = currentView(w)
  const root = tabRoot()
  if (!view || !root || !onApprovals(w)) return
  if (rowValue(root, 'Highest mode') !== null) view.shown = true
  const banner = root.querySelector('.cu-host-approvals-tab__error') !== null
  if (!view.shown && banner && !view.firstLoadFailed) {
    view.firstLoadFailed = true
    count(w.stats, 'events', 'E14')
  }
}

function toastsThisStep(w: World): ToastSeen[] {
  return w.toasts.filter(toast => toast.step === w.step)
}

/** Whether a save settles where it ran: its tab, its agent, the section it ran in (spec §6.5). */
function saveInView(w: World, save: SaveRecord): boolean {
  return (
    onApprovals(w) &&
    save.instanceId === w.instance.id &&
    w.instance.agent === save.agent &&
    !save.sectionDropped
  )
}

const DRAFT_KEPT: ReadonlySet<ToolsSaveOutcome['kind']> = new Set([
  'conflict',
  'created_elsewhere',
  'unsupported',
  'refused',
  'error',
  'gave_up',
  'not_stored',
])

function settleSave(w: World, save: SaveRecord, inViewSaves: readonly SaveRecord[]): void {
  save.reported = true
  save.settledInView = saveInView(w, save)
  const outcome = save.outcome as ToolsSaveOutcome
  const inView = saveInView(w, save)
  const view = currentView(w)
  const section = perToolSection()
  const reconfirmAsked = outcome.kind === 'reconfirm' && inView && toolsDialog() !== null
  if (reconfirmAsked) {
    // Not settled: the dialog asks again in the same edit session.
    save.reported = false
    count(w.stats, 'events', 'reconfirm')
    return
  }
  // S5 (spec §6.5 "After unmount"): a continuation writes nothing into the tab
  // and reports through the root toast, naming the agent.
  if (!inView) {
    // Its root toast is checked with every other toast of the step
    // (checkApprovalToasts).
    count(w.stats, 'checks', 'S5')
    const message = section ? sectionMessage(section) : null
    if (inViewSaves.length === 0 && message && (message.textContent ?? '') !== w.lastMessage) {
      flag(
        w,
        'S5',
        `save #${save.id} of ${save.agent} settled away from its tab and wrote a message into the ${w.instance.agent} section`
      )
    }
  } else if (outcome.kind === 'saved') {
    if (view) {
      if (view.groupWrites.settings) count(w.stats, 'events', 'E18')
      const write = groupWrite(w, outcome.stored as HostObject, save.settleLogLen)
      view.groupWrites.tools = write
      view.lastWrite = write
      // A first save writes the policy too, so it seeds the settings group.
      const owner: Owner = { kind: 'save', id: save.id }
      const first = save.press.firstSavePolicy !== undefined
      if (first) {
        seedSettings(view, write)
        view.creations.push({
          kind: 'save',
          owner,
          settleLogLen: write.settleLogLen,
          settleStep: w.step,
        })
      }
      // The card of this instance takes it as an own write (D3g).
      const own = ownWriteFacts(w, owner, outcome.stored as HostObject)
      if (own) cardOwnWrite(w, view, { origin: 'tools', created: first, ...own })
      // After the card took it: a clean card's base came from an answer before this one.
      if (first) recordSettingsSeed(w, view, owner, outcome.stored as HostObject)
      // L6: the section shows the sentence of each approval warning of its
      // answer (spec §6.9 B0), read from the logged answer.
      const codes = loggedWarnings(
        w,
        { kind: 'save', id: save.id },
        outcome.stored as HostObject,
        outcome.approvalWarnings ?? []
      )
      for (const sentence of warningSentences(codes)) {
        if (!(section?.textContent ?? '').includes(sentence)) {
          flag(
            w,
            'L6',
            `save #${save.id}'s answer warned, and its section does not say "${sentence}"`
          )
        }
      }
    }
  } else {
    // L2: after an error, a message, and the draft while its edit session is open.
    count(w.stats, 'checks', 'L2')
    const message = section ? sectionMessage(section) : null
    if (!message) {
      flag(w, 'L2', `save #${save.id} ended with ${outcome.kind} and the section shows no message`)
    }
    if (DRAFT_KEPT.has(outcome.kind) && save.viewId === view?.id && section) {
      if (!editing(section) || !sameTools(shownRows(section), save.press.draft)) {
        flag(w, 'L2', `save #${save.id} ended with ${outcome.kind} and its draft is not on screen`)
      }
    }
  }
  checkL5(w, save.agent, save.settleLogLen as number, `save #${save.id} (${outcome.kind})`)
}

function settleSwitch(w: World, record: SwitchRecord): void {
  const outcome = record.outcome as OffSwitchOutcome
  const inInstance = switchInInstance(w, record)
  record.settledInInstance = inInstance
  const root = tabRoot()
  // L4: every outcome is shown, in the tab that ran it or as a root toast naming the agent.
  count(w.stats, 'checks', 'L4')
  if (inInstance) {
    const result = root?.querySelector('.cu-host-approvals-tab__switch-result')?.textContent ?? ''
    const expected =
      outcome.kind !== 'failed'
        ? 'Manual is saved.'
        : switchShowsMayHaveSaved(w, record)
          ? 'Manual may have been saved. Reload to check.'
          : 'Manual was not saved.'
    // Shown in the tab that ran it; a continuation is shown by its toast.
    record.shown = result.startsWith(expected)
    if (!record.shown) {
      flag(
        w,
        'L4',
        `switch #${record.id} ended ${outcome.kind} and its tab shows "${result.slice(0, 80)}"`
      )
    }
    const emptied = switchEmptyAnswer(w, record) !== undefined
    if (result.includes(EMPTY_SETTINGS_STORED_MESSAGE) !== emptied) {
      flag(
        w,
        'S13emptyShown',
        `switch #${record.id} ${emptied ? 'stored {}' : 'stored no {}'}, and its tab shows "${result.slice(0, 160)}"`
      )
    }
    if (outcome.kind !== 'failed') {
      const view = currentView(w)
      if (view) {
        if (view.groupWrites.tools) count(w.stats, 'events', 'E18')
        const write = groupWrite(w, outcome.stored as HostObject, record.settleLogLen)
        view.lastWrite = write
        seedSettings(view, write)
        if (outcome.kind === 'saved' && outcome.created) {
          view.creations.push({
            kind: 'switch',
            owner: { kind: 'switch', id: record.id },
            settleLogLen: write.settleLogLen,
            settleStep: w.step,
          })
        }
        const owner: Owner = { kind: 'switch', id: record.id }
        const own = ownWriteFacts(w, owner, outcome.stored as HostObject, outcome.kind)
        checkCreatedFlag(w, record)
        if (own) {
          const created = switchCreatedByLog(w, record)
          cardOwnWrite(w, view, { origin: 'switch', created, record, ...own })
        }
        // After the card took it: a clean card's base came from an answer before this one.
        recordSettingsSeed(w, view, owner, outcome.stored as HostObject)
      }
      // L6: the result shows the sentence of each approval warning of its
      // answer (§6.3 B1, D11), read from the logged answer.
      if (outcome.kind === 'saved') {
        const codes = loggedWarnings(
          w,
          { kind: 'switch', id: record.id },
          outcome.stored as HostObject,
          outcome.warnings
        )
        for (const sentence of warningSentences(codes)) {
          if (!result.includes(sentence)) {
            flag(
              w,
              'L6',
              `switch #${record.id}'s answer warned, and its result does not say "${sentence}"`
            )
          }
        }
      }
    }
  }
  checkL5(w, record.agent, record.settleLogLen as number, `switch #${record.id} (${outcome.kind})`)
}

// ── The card in the oracle (spec A6, "The card's base in the oracle") ──────

/** The card PUT raises an outcome over the read it was built on (`risingChannels`). */
function cardPutRaises(w: World, save: CardSaveRecord, put: FakeLogEntry): boolean {
  const read = freshReadOf(w, { kind: 'card', id: save.id }, put)
  const fresh = read ? blockOf(hostOfRead(read)) : undefined
  return risingChannels(fresh, blockOf({ spec: sentSpec(put) }) ?? {}).size > 0
}

/** A card PUT of `agent` that raises an outcome is sent, not applied, and its save still runs. */
function cardRaiseInFlight(w: World, agent: Agent): boolean {
  return w.cardSaves.some(
    save =>
      save.agent === agent &&
      !save.outcome &&
      cardPuts(w, save).some(put => !put.applied && !put.delivered && cardPutRaises(w, save, put))
  )
}

/** The card of `view` has a save running: one it started that afterCommand has not settled yet. */
function cardSaving(w: World, view: View): boolean {
  return w.cardSaves.some(save => save.viewId === view.id && !save.processed)
}

/**
 * The logged answer that decided an outcome holding `stored`: the last
 * delivered 2xx PUT answer of `owner` with that spec and generation, else the
 * last delivered read of it that held them.
 */
function decidingAnswer(w: World, owner: Owner, stored: HostObject): FakeLogEntry | undefined {
  const holds = (host: unknown) =>
    isRecord(host) &&
    sameJson(host.spec, stored.spec) &&
    generationOfHost(host) === generationOfHost(stored)
  const own = w.fake.log.filter(entry => {
    const tag = w.owners.get(entry.seq)
    return tag?.kind === owner.kind && tag.id === owner.id && entry.delivered
  })
  const write = own
    .filter(entry => {
      const status = entry.response?.status ?? 0
      return entry.kind === 'write' && status >= 200 && status < 300 && holds(entry.response?.body)
    })
    .at(-1)
  return write ?? own.filter(entry => entry.kind === 'read' && holds(hostOfRead(entry))).at(-1)
}

/** A settings-group write of this instance in `view`: its logged answer, for `captureCardBase`. */
function recordSettingsSeed(w: World, view: View, owner: Owner, stored: HostObject): void {
  const entry = decidingAnswer(w, owner, stored)
  const host = entry?.kind === 'read' ? hostOfRead(entry) : (entry?.response?.body as HostObject)
  if (!entry || !host) return
  view.settingsSeeds.push({ host, seq: entry.seq, tick: (w.tick += 1) })
}

/** The approval warning codes of an answer's `warnings`, in answer order, by the oracle's reader. */
function approvalCodesOf(body: unknown): ApprovalWarningCode[] {
  const warnings = isRecord(body) ? body.warnings : undefined
  if (!Array.isArray(warnings)) return []
  return warnings.flatMap(entry =>
    isRecord(entry) &&
    typeof entry.code === 'string' &&
    Object.hasOwn(APPROVAL_WARNING_TEXT, entry.code)
      ? [entry.code as ApprovalWarningCode]
      : []
  )
}

/**
 * L6's expected warnings (spec §6.9 step 10, §6.3 B1): the codes of the PUT
 * answer that decided a saved outcome, none when a read decided it, read from
 * the fake's log. The outcome must report the same codes; what is shown is
 * held to these, never to the outcome's own.
 */
function loggedWarnings(
  w: World,
  owner: Owner,
  stored: HostObject,
  reported: readonly ApprovalWarningCode[]
): ApprovalWarningCode[] {
  const entry = decidingAnswer(w, owner, stored)
  const codes = entry?.kind === 'write' ? approvalCodesOf(entry.response?.body) : []
  count(w.stats, 'checks', 'L6')
  if (!sameJson([...reported], codes)) {
    flag(
      w,
      'L6',
      `${owner.kind} #${owner.id} reported warnings ${JSON.stringify(reported)}, and its answer carried ${JSON.stringify(codes)}`
    )
  }
  return codes
}

/** Each code's sentence, once, in order of first appearance. */
function warningSentences(codes: readonly ApprovalWarningCode[]): string[] {
  return [...new Set(codes.map(code => APPROVAL_WARNING_TEXT[code]))]
}

/**
 * What the log says of an own write that settled with `stored`: the Host of
 * the answer that decided it, and the generation of the read under it. A PUT's
 * answer has the read the PUT was built on; an Already Manual run changed
 * nothing, so its own read is the one. After a lost answer a later read
 * decides, and nothing says which generation the write itself was built on.
 * A harness error when no logged answer holds `stored`.
 */
function ownWriteFacts(
  w: World,
  owner: Owner,
  stored: HostObject,
  kind: 'saved' | 'already' = 'saved'
): Pick<CardOwnWrite, 'host' | 'readGeneration'> | undefined {
  const entry = decidingAnswer(w, owner, stored)
  if (!entry) {
    flag(w, 'harness', `no logged answer of ${owner.kind} #${owner.id} holds its outcome's Host`)
    return undefined
  }
  if (entry.kind === 'read') {
    const host = hostOfRead(entry) as HostObject
    return { host, readGeneration: kind === 'already' ? generationOfHost(host) : undefined }
  }
  const read = freshReadOf(w, owner, entry)
  return {
    host: entry.response?.body as HostObject,
    readGeneration: read ? generationOfHost(hostOfRead(read)) : undefined,
  }
}

/** An own write of this instance settled: the card takes it now, or once its running save settles. */
function cardOwnWrite(w: World, view: View, write: CardOwnWrite): void {
  const card = view.card
  // F22: a section of this instance is dirty when a write creates the block.
  if (write.created && (view.dirty || card.dirty)) count(w.stats, 'events', 'F22')
  // F24: a per-tool save its PUT answered, with the card's draft open.
  if (write.origin === 'tools' && write.readGeneration !== undefined && card.dirty) {
    count(w.stats, 'events', 'F24')
  }
  if (cardSaving(w, view)) {
    card.held.push(write)
    // A clean card shows the write's data and keeps its base generation meanwhile.
    if (card.editing && !card.dirty) {
      const clean = cleanCardBase(w, view)
      card.kept = clean && { ...clean, base: undefined }
    }
    return
  }
  if (write.origin === 'switch' && card.editing) count(w.stats, 'events', 'F2')
  applyCardOwnWrites(w, view, [write])
}

/**
 * The base generation of a clean card in Edit before this step's writes: the
 * one an earlier own write left it, or else that of the answer it showed.
 */
function cleanCardBase(w: World, view: View): CardOracle['kept'] {
  const { kept, form } = view.card
  if (kept && !loadedSince(w, view, kept.tick)) return kept
  const shown = form ? shownAnswer(w, view, form) : undefined
  if (!shown) return null
  return { generation: generationOfHost(shown.host), tick: (w.tick += 1) }
}

/**
 * Own writes on the card in Edit, in the order they settled (spec §6.3 B1, D5;
 * §6.9, D3g; the header's rule). A write older than the base changes nothing.
 * Else the base takes a switch's ceiling, and existence and `defaultPolicy` from
 * a write that created the block; its generation moves only when the read
 * under the write had it. A switch taken closes an open dialog and leaves
 * Manual as the draft's highest mode (L7).
 */
function applyCardOwnWrites(w: World, view: View, writes: readonly CardOwnWrite[]): void {
  const card = view.card
  if (!card.editing) return
  let taken: SwitchRecord | undefined
  let stale: SwitchRecord | undefined
  for (const write of writes) {
    const base = card.dirty ? card.base : null
    const clean = base ? null : cleanCardBase(w, view)
    if (!base && !clean) continue
    const before = base ? base.generation : clean?.generation
    const after = generationOfHost(write.host)
    if (before !== undefined && after !== undefined && after < before) {
      if (write.origin === 'switch' && base) stale = write.record
      continue
    }
    const moves = before !== undefined && after !== undefined && write.readGeneration === before
    const generation = moves ? after : before
    const kept = moves ? undefined : base ? base.keptBySwitch : clean?.bySwitch
    const keptBySwitch =
      write.origin === 'switch' && !moves && after !== before ? write.record?.id : kept
    if (write.origin === 'switch') taken = write.record
    if (!base) {
      card.kept = { generation, tick: (w.tick += 1), bySwitch: keptBySwitch }
      continue
    }
    const block: Record<string, unknown> = { ...(base.block ?? {}) }
    const stored = blockOf(write.host)
    const keys = [
      ...(write.origin === 'switch' ? ['modeCeiling'] : []),
      ...(write.created ? ['defaultPolicy'] : []),
    ]
    for (const key of keys) {
      if (stored && Object.hasOwn(stored, key)) block[key] = stored[key]
      else delete block[key]
    }
    // After a lost answer a switch decides `created` by its own rule
    // (B1 Ruling 38: the re-read block is exactly the one its PUT writes);
    // where that rule and the log part, the card's base existence is the
    // product's call, and S2card does not hold the write to it. A creation
    // both show makes existence certain again (B1 Ruling 50).
    const outcome = write.record?.outcome
    const reported = outcome ? outcome.kind === 'saved' && outcome.created : write.created
    card.base = {
      ...base,
      block: write.origin === 'switch' || write.created ? block : base.block,
      exists: write.created || base.exists,
      existenceUncertain:
        write.created !== reported ? true : write.created ? false : base.existenceUncertain,
      generation,
      keptBySwitch,
    }
    card.applied.push({ kind: write.origin, generation, step: w.step })
    if (write.created) count(w.stats, 'checks', 'cardBaseCreation')
    if (write.origin === 'switch') count(w.stats, 'checks', 'cardBaseSwitch')
    else if (moves) count(w.stats, 'events', 'cardBaseToolsWrite')
  }
  if (taken) {
    if (card.dialog) card.closedDialog = { switchId: taken.id, tick: (w.tick += 1) }
    card.dialog = null
    checkL7(w, taken)
  } else if (stale) {
    checkStaleSwitch(w, view, stale)
  }
}

/**
 * cardBaseSwitchStale: a switch whose Host is older than the card's base
 * leaves the card as it was. The draft keeps its highest mode, and a dialog
 * that was open, or that the save which just stopped asked again with, stays.
 */
function checkStaleSwitch(w: World, view: View, record: SwitchRecord): void {
  const root = cardRoot()
  const { form, dialog, base } = view.card
  if (!root || !form) return
  const { mode } = cardForm(root)
  // A draft at Manual looks the same whether the card took the switch or not.
  if (form.mode !== 'manual') count(w.stats, 'checks', 'cardBaseSwitchStale')
  if (mode !== form.mode) {
    flag(
      w,
      'cardBaseSwitchStale',
      `switch #${record.id} is older than the card's base (generation ${base?.generation}), and the draft went from ${form.mode} to ${mode}`
    )
  }
  if (dialog && cardDialog() === null) {
    flag(
      w,
      'cardBaseSwitchStale',
      `switch #${record.id} is older than the card's base (generation ${base?.generation}), and the card's dialog closed`
    )
  }
}

/**
 * L7: after a switch run of this instance that stored Manual or found it, a
 * card in Edit has Manual as its draft's highest mode, and no confirmation
 * dialog of the earlier draft is open (§6.3 B1, D5).
 */
function checkL7(w: World, record: SwitchRecord): void {
  const card = cardRoot()
  if (!card || !cardEditing(card)) return
  count(w.stats, 'checks', 'L7')
  const mode = cardForm(card).mode
  if (mode !== 'manual') {
    flag(
      w,
      'L7',
      `switch #${record.id} ended ${record.outcome?.kind} and the card's draft shows ${mode}`
    )
  }
  if (cardDialog() !== null) {
    flag(w, 'L7', `switch #${record.id} ended and the card's confirmation dialog is still open`)
  }
}

/**
 * The run created the block, by its log: a PUT of it was applied, before it
 * settled, that was built on a read with no block.
 */
function switchCreatedByLog(w: World, record: SwitchRecord): boolean {
  const owner: Owner = { kind: 'switch', id: record.id }
  return writesOf(w, owner).some(put => {
    const event = applyEvent(w, put)
    if (!event || event.step > (record.settleStep ?? Infinity)) return false
    const read = freshReadOf(w, owner, put)
    return read !== undefined && blockOf(hostOfRead(read)) === undefined
  })
}

/**
 * The run's `created` against its log where the log decides it: a run whose
 * PUT answered with the Host it reports created the block exactly when that
 * PUT was built on a read with no block (§6.3 B1). After a lost answer the
 * run decides by its own rule (B1 Ruling 38), which the log cannot check;
 * the card's base still follows the log (`switchCreatedByLog`).
 */
function checkCreatedFlag(w: World, record: SwitchRecord): void {
  const outcome = record.outcome
  if (outcome?.kind !== 'saved') return
  const owner: Owner = { kind: 'switch', id: record.id }
  const put = writesOf(w, owner)
    .filter(
      entry =>
        entry.delivered &&
        entry.response?.status === 200 &&
        isRecord(entry.response.body) &&
        sameJson((entry.response.body as HostObject).spec, outcome.stored.spec)
    )
    .at(-1)
  if (!put) return
  const read = ownedReads(w, owner).find(
    entry => hostOfRead(entry)?.metadata.resourceVersion === put.versionSent
  )
  if (!read) return
  count(w.stats, 'checks', 'S11')
  const noBlock = blockOf(hostOfRead(read)) === undefined
  if (outcome.created !== noBlock) {
    flag(
      w,
      'S11',
      `switch #${record.id} reported created ${outcome.created} for a PUT built on a read ${noBlock ? 'with no block' : 'with a block'}`
    )
  }
}

/**
 * A card save settled. In its card (the view that ran it, still shown): a
 * success seeds the settings group, closes the edit view and, on a first
 * save, is a block-creating write; a raise-guard stop moves the base
 * generation to its read's and asks again; a `reconfirm` asks again. Then the
 * own writes held meanwhile apply, in the order they settled. Elsewhere it
 * is a continuation, which the root toast reports (checkApprovalToasts).
 */
function settleCardSave(w: World, save: CardSaveRecord): void {
  save.processed = true
  const outcome = save.outcome as SettingsSaveOutcome
  const inView = onApprovals(w) && w.instance.viewId === save.viewId
  save.settledInView = inView
  const view = w.views.get(save.viewId)
  count(w.stats, 'events', `card:${outcome.kind}`)
  // F12: the cluster's Host CRD lacks a field the card sent (refused, or pruned).
  if (outcome.kind === 'unsupported' || outcome.kind === 'not_stored') {
    count(w.stats, 'events', 'F12')
  }
  // F8: on an agent with no approval settings, another writer created the block first.
  if (outcome.kind === 'created_elsewhere' && !save.press.base.exists) {
    count(w.stats, 'events', 'F8')
  }
  if (!inView || !view) {
    count(w.stats, 'events', 'F15')
    checkL5(w, save.agent, save.settleLogLen as number, `card save #${save.id} (${outcome.kind})`)
    return
  }
  const card = view.card
  if (outcome.kind === 'saved') {
    if (view.groupWrites.tools) count(w.stats, 'events', 'F18')
    const write = groupWrite(w, outcome.stored as HostObject, save.settleLogLen)
    view.lastWrite = write
    seedSettings(view, write)
    recordSettingsSeed(w, view, { kind: 'card', id: save.id }, outcome.stored as HostObject)
    if (!save.press.base.exists) {
      view.creations.push({
        kind: 'card',
        owner: { kind: 'card', id: save.id },
        settleLogLen: write.settleLogLen,
        settleStep: w.step,
      })
    }
    // L6: the card's notice shows each approval warning's sentence (§6.9 step 10).
    const notice = Array.from(
      cardRoot()?.querySelectorAll('.cu-host-approvals-tab__card-notice p') ?? []
    ).map(node => node.textContent ?? '')
    const codes = loggedWarnings(
      w,
      { kind: 'card', id: save.id },
      outcome.stored as HostObject,
      outcome.warnings
    )
    for (const sentence of warningSentences(codes)) {
      if (!notice.includes(sentence)) {
        flag(
          w,
          'L6',
          `card save #${save.id}'s answer warned, and the card's notice does not say "${sentence}"`
        )
      }
    }
  } else if (outcome.kind === 'generation_moved') {
    // §6.9 step 6: the base takes the stop's read generation, from that read.
    const read = ownedReads(w, { kind: 'card', id: save.id })
      .filter(
        entry => entry.delivered && generationOfHost(hostOfRead(entry)) === outcome.generation
      )
      .at(-1)
    if (!read)
      flag(w, 'harness', `card save #${save.id} stopped on a generation no read of it gave`)
    const generation = read ? generationOfHost(hostOfRead(read)) : outcome.generation
    const moved = { generation, keptBySwitch: undefined }
    if (card.base) card.base = { ...card.base, ...moved }
    card.dialog = { ...save.press, base: { ...save.press.base, ...moved }, labels: null }
  } else if (outcome.kind === 'reconfirm') {
    card.dialog = { ...save.press, labels: null }
  }
  applyCardOwnWrites(w, view, card.held.splice(0))
  // A stop whose dialog asks again in its edit session has not ended (§6.9
  // step 6): it fires no notice.
  if (outcome.kind === 'generation_moved' || outcome.kind === 'reconfirm') return
  checkL5(w, save.agent, save.settleLogLen as number, `card save #${save.id} (${outcome.kind})`)
}

/**
 * The card's edit state after a step: out of Edit, the oracle's draft and base
 * are gone. S7dialogClosed: the card shows no dialog but the one a Save, or a
 * stopped save, opened and no switch closed since. A closed one is looked for
 * again after the load that follows the switch, which gives the card new data.
 */
function trackCard(w: World): void {
  const view = currentView(w)
  if (!view) return
  const root = cardRoot()
  const card = view.card
  card.editing = onApprovals(w) && root !== null && cardEditing(root)
  if (!card.editing) {
    card.dirty = false
    card.base = null
    card.listed = {}
    card.unblocked = new Set()
    card.kept = null
    card.closedDialog = null
  }
  recheckCardDirty(w, view)
  if (cardDialog() === null) {
    card.dialog = null
    if (card.closedDialog && loadedSince(w, view, card.closedDialog.tick)) {
      count(w.stats, 'checks', 'S7dialogClosed')
      card.closedDialog = null
    }
  } else if (card.dialog === null && w.cardPress === null) {
    const closed = card.closedDialog
    flag(
      w,
      'S7dialogClosed',
      closed
        ? `the ${view.agent} card shows the dialog that switch #${closed.switchId} closed`
        : `the ${view.agent} card shows a dialog no Save opened`
    )
  }
  card.form = card.editing && root ? cardForm(root) : null
}

/** A load of this view reached the client after `tick`. */
function loadedSince(w: World, view: View, tick: number): boolean {
  return loadDeliveries(w, view.agent).some(
    entry =>
      entry.seq > view.openedLogLen &&
      hostOfRead(entry) !== undefined &&
      (w.deliveredTick.get(entry.seq) ?? 0) > tick
  )
}

/**
 * S11: after a write of this instance created `spec.approval`, the tab
 * never shows the agent as inheriting, unless a load sent after that write
 * settled says so (spec §7 PR B A4).
 */
function checkS11(w: World): void {
  const view = currentView(w)
  const root = tabRoot()
  const last = view?.creations.at(-1)
  if (!view || !root || !last || !onApprovals(w)) return
  if (cardRoot() === null && rowValue(root, 'Highest mode') === null) return
  count(w.stats, 'checks', 'S11')
  if (!inheritingShown(root)) return
  const saysSo = loads(w, view.agent, last.settleLogLen, true).some(
    host => blockOf(host) === undefined
  )
  if (!saysSo) {
    flag(
      w,
      'S11',
      `the ${view.agent} tab shows it inheriting after this instance's ${last.kind} created the block at step ${last.settleStep}`
    )
  }
}

function switchInInstance(w: World, record: SwitchRecord): boolean {
  return onApprovals(w) && record.instanceId === w.instance.id && w.instance.agent === record.agent
}

/**
 * Whether the run's last answer showed the ceiling is not Manual now, after
 * which no earlier PUT of the run can store it: a 2xx PUT answer holding a
 * Host that is not Manual on every channel, or a PUT answered 422
 * `approval_field_unsupported` (§6.9): the CRD lacks the `modeCeiling` every
 * PUT of the run sends, so none of them stored it. The answers are read from
 * the fake's log. A read with no approval block settles nothing since PR B1:
 * the switch then writes the block (§6.3 B1, D6).
 */
function switchSettledNotManual(w: World, record: SwitchRecord): boolean {
  return w.fake.log.some(entry => {
    const tag = w.owners.get(entry.seq)
    const body = entry.response?.body
    if (
      tag?.kind !== 'switch' ||
      tag.id !== record.id ||
      entry.kind !== 'write' ||
      !entry.delivered
    ) {
      return false
    }
    if (entry.response?.status === 422) {
      return isRecord(body) && body.error === 'approval_field_unsupported'
    }
    return (
      entry.response?.status === 200 &&
      isRecord(body) &&
      isRecord(body.spec) &&
      !manualEverywhere(body)
    )
  })
}

/**
 * Whether a PUT of the switch run may have stored Manual, as far as the run
 * can know: one whose answer it never received (hung, dropped or timed out),
 * or a 5xx. Read from the fake's log, not from the outcome. This suite's PUT
 * answers that are 2xx always hold a Host, so a 2xx answer never leaves the
 * ceiling in doubt: it shows what was stored. Under the v0.12.1 CRD the
 * switch's PUT answers 422 and stores nothing (see "What is out of the
 * model").
 */
function switchMayHaveSaved(w: World, record: SwitchRecord): boolean {
  return w.fake.log.some(entry => {
    const tag = w.owners.get(entry.seq)
    return (
      tag?.kind === 'switch' &&
      tag.id === record.id &&
      entry.kind === 'write' &&
      (!entry.delivered || (entry.response?.status ?? 0) >= 500)
    )
  })
}

/**
 * The run's PUT answered 2xx with an empty `spec.approval`: what an apiserver
 * that ignores strict field validation keeps of `{ modeCeiling: 'manual' }` on
 * a CRD without that field.
 */
function switchEmptyAnswer(w: World, record: SwitchRecord): FakeLogEntry | undefined {
  return writesOf(w, { kind: 'switch', id: record.id }).find(
    put =>
      put.delivered &&
      put.response?.status === 200 &&
      isRecord(put.response.body) &&
      sameJson(blockOf(put.response.body), {})
  )
}

/**
 * Whether a failed run shows "Manual may have been saved": a PUT of it may
 * have stored Manual, and no later answer settled that it did not.
 */
function switchShowsMayHaveSaved(w: World, record: SwitchRecord): boolean {
  return switchMayHaveSaved(w, record) && !switchSettledNotManual(w, record)
}

/** A toast the step must show: who owes it, its text, its tone, and the property it proves. */
type ToastDue = {
  owner: string
  matches: (text: string) => boolean
  tone: string
  /**
   * What a missing or mistoned toast breaks: L4 for a switch, S5 for a save's
   * continuation, L6 for a saved continuation with approval warnings, S3 for
   * a save's success in its tab.
   */
  property: string
  /** Called when the toast is found: a switch continuation is then shown (L4). */
  onShown?: () => void
}

/**
 * The approval toasts (spec §6.3 step 7, §6.4 step 10, §6.5): every other toast
 * is the page's.
 */
function isApprovalToast(text: string): boolean {
  return (
    text.startsWith('Per-tool overrides') ||
    text.startsWith('Manual ') ||
    text.startsWith('Modes and channels')
  )
}

/**
 * The lowering sentences of a card save's notice (spec §6.9 step 10), by the
 * oracle's readers, from the save's base to the stored block: "Approvals that
 * chats already gave apply again at Manual." when a chat type and owner falls
 * from above Manual to Manual, and "In Telegram, Slack and Teams, calls that
 * Allow all refused now ask in the chat." when one of those three falls from
 * Allow all. A first save claims nothing for those three, whose cluster
 * default the page cannot read (B1 Ruling 34); Desktop and email are measured
 * from the code defaults.
 */
function cardLoweringSentences(base: CardBase, stored: HostObject): string[] {
  const before = base.exists ? (base.block ?? {}) : {}
  const after = blockOf(stored) ?? {}
  let toManual = false
  let leftAllowAll = false
  for (const type of SESSION_CHANNELS) {
    if (!base.exists && FIXED_SESSION_CHANNELS.has(type)) continue
    for (const owner of ownersOf(before, after)) {
      const was = reachOf(before, type, owner)
      const now = reachOf(after, type, owner)
      if (was !== 'manual' && now === 'manual') toManual = true
      if (FIXED_SESSION_CHANNELS.has(type) && was === 'allow_all' && now !== 'allow_all') {
        leftAllowAll = true
      }
    }
  }
  return [
    ...(toManual ? ['Approvals that chats already gave apply again at Manual.'] : []),
    ...(leftAllowAll
      ? ['In Telegram, Slack and Teams, calls that Allow all refused now ask in the chat.']
      : []),
  ]
}

/** The toast a card save owes (spec §6.9 step 10, its three openings; §11). */
function cardToastDue(w: World, record: CardSaveRecord): ToastDue | null {
  const outcome = record.outcome as SettingsSaveOutcome
  const owner = `card save #${record.id} of ${record.agent} (${outcome.kind})`
  if (record.settledInView) {
    // In its card only a success toasts; the card shows the rest, and asks
    // again after a reconfirm or a raise-guard stop.
    return outcome.kind === 'saved'
      ? { owner, matches: text => text === MODES_SAVED_TOAST, tone: 'success', property: 'S3card' }
      : null
  }
  const agent = record.agent
  if (outcome.kind === 'saved') {
    const codes = loggedWarnings(
      w,
      { kind: 'card', id: record.id },
      outcome.stored as HostObject,
      outcome.warnings
    )
    const sentences = [
      ...warningSentences(codes),
      ...cardLoweringSentences(record.press.base, outcome.stored as HostObject),
    ]
    const text = [`Modes and channels saved for agent ${agent}.`, ...sentences].join(' ')
    // L6: no card shows the answer's warnings, so the toast carries them.
    return {
      owner,
      matches: shown => shown === text,
      tone: sentences.length > 0 ? 'warning' : 'success',
      property: codes.length > 0 ? 'L6' : 'S5',
    }
  }
  if (outcome.kind === 'maybe') {
    const text = `Modes and channels for agent ${agent}: ${outcome.message}`
    return { owner, matches: shown => shown === text, tone: 'warning', property: 'S5' }
  }
  const prefix = `Modes and channels for agent ${agent}`
  return { owner, matches: shown => shown.startsWith(prefix), tone: 'error', property: 'S5' }
}

/** The toast each outcome that settled this step owes, by the copy of spec §6.3, §6.5 and Task 21c. */
function toastsDue(w: World, settled: readonly Settled[]): ToastDue[] {
  const due: ToastDue[] = []
  for (const record of settled) {
    if (isCardSave(record)) {
      const toast = cardToastDue(w, record)
      if (toast) due.push(toast)
      continue
    }
    if (isToolsSave(record)) {
      if (!record.reported) continue
      const outcome = record.outcome as ToolsSaveOutcome
      const owner = `save #${record.id} of ${record.agent} (${outcome.kind})`
      if (saveInView(w, record)) {
        // In its tab only a success toasts; the section shows the rest.
        if (outcome.kind === 'saved') {
          due.push({
            owner,
            matches: text => text === TOOLS_SAVED_TOAST,
            tone: 'success',
            property: 'S3',
          })
        }
        continue
      }
      const prefix = `Per-tool overrides for agent ${record.agent}`
      if (outcome.kind === 'saved') {
        const saved = `Per-tool overrides saved for agent ${record.agent}.`
        // L6: no section shows the answer's approval warnings, so the toast
        // carries each one's sentence, once, as a warning.
        const sentences = [
          ...warningSentences(
            loggedWarnings(
              w,
              { kind: 'save', id: record.id },
              outcome.stored as HostObject,
              outcome.approvalWarnings ?? []
            )
          ),
        ]
        if (sentences.length > 0) {
          const text = [saved, ...sentences].join(' ')
          due.push({ owner, matches: shown => shown === text, tone: 'warning', property: 'L6' })
        } else {
          due.push({ owner, matches: shown => shown === saved, tone: 'success', property: 'S5' })
        }
      } else if (outcome.kind === 'maybe') {
        const text = `${prefix}: The save may not have applied. Reload to check.`
        due.push({ owner, matches: shown => shown === text, tone: 'warning', property: 'S5' })
      } else if (outcome.kind === 'reconfirm') {
        const text = `${prefix}: The save was not sent`
        due.push({ owner, matches: shown => shown.startsWith(text), tone: 'error', property: 'S5' })
      } else if (outcome.kind === 'not_stored') {
        const text = `${prefix}: This cluster's Host schema is older`
        due.push({ owner, matches: shown => shown.startsWith(text), tone: 'error', property: 'S5' })
      } else {
        const text = `${prefix} were not saved. `
        due.push({ owner, matches: shown => shown.startsWith(text), tone: 'error', property: 'S5' })
      }
      continue
    }
    // A second Approvals tab shows its own run's outcome (SwitchElsewhere).
    if (record.elsewhere) continue
    const outcome = record.outcome as OffSwitchOutcome
    const owner = `switch #${record.id} of ${record.agent} (${outcome.kind})`
    const applied = 'Running chats apply it at their next tool call.'
    // A failure after a PUT that may have stored Manual never says it was not
    // saved, unless a later answer of the run settled the ceiling as not Manual.
    const mayHaveSaved = outcome.kind === 'failed' && switchShowsMayHaveSaved(w, record)
    const emptied = switchEmptyAnswer(w, record) !== undefined
    if (switchInInstance(w, record)) {
      // In its tab the result shows the outcome; only a failure also toasts.
      if (outcome.kind === 'failed') {
        const lead = mayHaveSaved
          ? 'Manual may have been saved. Reload to check. '
          : 'Manual was not saved. '
        due.push({
          owner,
          matches: text =>
            text.startsWith(lead) && text.includes(EMPTY_SETTINGS_STORED_MESSAGE) === emptied,
          tone: 'error',
          property: 'L4',
        })
      }
      continue
    }
    const onShown = () => {
      record.shown = true
    }
    if (outcome.kind === 'failed') {
      const text = mayHaveSaved
        ? `Manual may have been saved for agent ${record.agent}. Reload to check. `
        : `Manual was not saved for agent ${record.agent}. `
      // The kubectl command follows unless the outcome has none: on a CRD
      // without `modeCeiling` it stores nothing either (§6.3).
      const command = 'To set Manual by hand, run: kubectl'
      due.push({
        owner,
        matches: shown =>
          shown.startsWith(text) &&
          shown.includes(EMPTY_SETTINGS_STORED_MESSAGE) === emptied &&
          (outcome.fallback !== null ? shown.includes(command) : !shown.includes('kubectl')),
        tone: 'error',
        property: 'L4',
        onShown,
      })
    } else {
      // Review I-1: what still runs without a card. No Host of this suite is
      // set by a manifest, so no manifest warning follows.
      const stillRunning =
        "Still running without a card: tools set to Skip, tools that never ask, approvals chats already gave and scheduled tasks; the agent's Approvals tab lists the tools."
      const already = outcome.kind === 'already' ? ' It was already Manual.' : ''
      // §6.3 B1: the created-block text when the run's write created the
      // block (D6), then the page's sentence for each approval warning code
      // of the answer, once each (#1828 M2, D11).
      const codes =
        outcome.kind === 'saved'
          ? loggedWarnings(
              w,
              { kind: 'switch', id: record.id },
              outcome.stored as HostObject,
              outcome.warnings
            )
          : []
      const added =
        outcome.kind === 'saved'
          ? [...(outcome.created ? [CREATED_BLOCK_TEXT] : []), ...warningSentences(codes)]
              .map(sentence => ` ${sentence}`)
              .join('')
          : ''
      const text = `Manual is saved for agent ${record.agent}.${already} ${applied}${added} ${stillRunning}`
      due.push({
        owner,
        matches: shown => shown === text,
        tone: 'success',
        // L6: the toast carries the answer's approval warnings.
        property: codes.length > 0 ? 'L6' : 'L4',
        onShown,
      })
    }
  }
  return due
}

/**
 * Ruling 67(2): every approval toast this step shows comes from an outcome
 * that settled in it, with that outcome's text and tone, and every outcome
 * that owes a toast shows one. A success toast with no `saved` save (S3) or
 * no `saved` or `already` switch (S4) behind it is a false success, and so is
 * a success toast in any other words but the page's own save toasts.
 */
function checkApprovalToasts(w: World, settled: readonly Settled[]): void {
  const shown = toastsThisStep(w).filter(toast => isApprovalToast(toast.text))
  const unmatched = [...shown]
  for (const expected of toastsDue(w, settled)) {
    const index = unmatched.findIndex(
      toast => expected.matches(toast.text) && toast.tone === expected.tone
    )
    if (index >= 0) {
      unmatched.splice(index, 1)
      expected.onShown?.()
      count(w.stats, 'checks', 'toasts')
      if (expected.property === 'L6') count(w.stats, 'checks', 'L6')
      continue
    }
    const near = unmatched.find(toast => expected.matches(toast.text))
    flag(
      w,
      expected.property,
      near
        ? `${expected.owner}: its toast has tone ${near.tone}, not ${expected.tone}`
        : `${expected.owner}: no ${expected.tone} toast says so`
    )
  }
  for (const toast of unmatched) {
    const manual = toast.text.startsWith('Manual ')
    const card = toast.text.startsWith('Modes and channels')
    const property =
      toast.tone === 'success' ? (manual ? 'S4' : card ? 'S3card' : 'S3') : manual ? 'L4' : 'S5'
    flag(
      w,
      property,
      `a ${toast.tone} toast no outcome of this step owes: "${toast.text.slice(0, 120)}"`
    )
  }
  // Ruling 67(2) holds every success toast to an outcome, whatever its words:
  // one in other words is a false success unless it is one of the page's own.
  const switchOnly = settled.length > 0 && settled.every(isSwitch)
  for (const toast of toastsThisStep(w)) {
    if (toast.tone !== 'success' || isApprovalToast(toast.text)) continue
    if (PAGE_SAVE_TOASTS.has(toast.text)) continue
    flag(
      w,
      switchOnly ? 'S4' : 'S3',
      `a success toast that is neither an approval toast nor the page's own: "${toast.text.slice(0, 120)}"`
    )
  }
}

/**
 * A settled group write, with the log length when it settled: before the
 * Host-changed notice it fires sends the load that follows it.
 */
function groupWrite(w: World, stored: HostObject, settleLogLen: number | undefined): GroupWrite {
  if (settleLogLen === undefined) throw harnessError('a group write with no settle point')
  return { stored: clone(stored), settleLogLen, settleStep: w.step }
}

/** A Host's `metadata.generation`; undefined when it has none. */
function generationOfHost(host: unknown): number | undefined {
  const metadata = isRecord(host) ? host.metadata : undefined
  return isRecord(metadata) && typeof metadata.generation === 'number'
    ? metadata.generation
    : undefined
}

/** Whether `a` is of a known lower generation than `b`. */
function olderGeneration(a: unknown, b: unknown): boolean {
  const [ga, gb] = [generationOfHost(a), generationOfHost(b)]
  return ga !== undefined && gb !== undefined && ga < gb
}

/**
 * Records a settings write (spec §6.9): an answer older than the group's
 * last recorded write never replaces it. The tab also refuses an answer
 * older than the load it shows; the oracle does not track which load that
 * is, so `checkGroups` allows any load of a higher generation than the write.
 */
function seedSettings(view: View, write: GroupWrite): void {
  const current = view.groupWrites.settings
  if (current && olderGeneration(write.stored, current.stored)) return
  view.groupWrites.settings = write
}

/** L5: a settled approval write loads the agent's mounted Approvals tab again. */
function checkL5(w: World, agent: Agent, settleLogLen: number, what: string): void {
  if (!onApprovals(w) || w.instance.agent !== agent) return
  count(w.stats, 'checks', 'L5')
  const reloaded = w.fake.log.some(
    entry =>
      entry.seq > settleLogLen &&
      entry.kind === 'read' &&
      entry.path === `/api/v1/admin/hosts/${agent}/detail`
  )
  if (!reloaded) flag(w, 'L5', `${what} settled and the ${agent} tab did not load again`)
}

/** The tools a Skip list names: in the Manual description, or in the switch's message. */
function skipListed(text: string): string[] {
  const names: string[] = []
  for (const match of text.matchAll(/tools set to Skip \(([^)]*)\)/g)) {
    for (const part of match[1].split(/[;,]/)) {
      const name = part.trim()
      if (/^[a-z][a-z0-9_]*$/.test(name) && name !== 'none') names.push(name)
    }
  }
  return names
}

/** S5: the tab shows only the agent it is for. */
function checkS5(w: World): void {
  const root = tabRoot()
  if (!root || !onApprovals(w)) return
  const agent = w.instance.agent
  const other = OTHER[agent]
  const own = new Set([...NATIVE[agent], PROBE[agent]])
  const text = root.textContent ?? ''
  const section = perToolSection()
  const foreign = [...(section ? Object.keys(shownRows(section)) : []), ...skipListed(text)].filter(
    name => !own.has(name)
  )
  foreign.push(
    ...[PROBE[other], ...APPROVERS[other], `host ${other} `].filter(marker => text.includes(marker))
  )
  if (foreign.length > 0)
    flag(w, 'S5', `the ${agent} tab shows ${[...new Set(foreign)].join(', ')}`)
  // Non-vacuous: the other agent's data can still reach this tab. A save or
  // switch of it is in flight, or a load of it that this instance sent (a
  // kept page that showed it) has not answered. A remount starts a new
  // instance, so its loads count no more.
  const pendingLoad = w.fake.log.some(
    entry =>
      entry.path === `/api/v1/admin/hosts/${other}/detail` &&
      sentStep(w, entry) >= w.instance.mountStep &&
      !w.delivered.has(entry.seq)
  )
  if (currentView(w) && (pendingLoad || inFlight(w, other))) count(w.stats, 'checks', 'S5')
}

/**
 * What the oracle compares (spec §6.9 "Display state"): the settings group's
 * ceiling and policy, the tools group's tools, and whether the block exists,
 * which follows the last settled write of any group.
 */
type GroupName = 'settings' | 'tools' | 'block'
type GroupValues =
  | { ceiling: string; policy: string }
  | { tools: Tools | null }
  | { block: boolean }

/** The policy row's value for a Host: the cluster default when it has no block. */
function policyKeyOf(host: unknown): string {
  const block = blockOf(host)
  if (block === undefined) return CLUSTER_DEFAULT_TEXT
  const policy = policyOf(block)
  return policy.startsWith('unknown:') ? 'unknown' : POLICY_TEXT[policy as keyof typeof POLICY_TEXT]
}

/** What the tab shows of a group now, or null when it shows nothing of it. */
function shownGroup(group: GroupName): GroupValues | null {
  const root = tabRoot()
  if (!root) return null
  const mode = rowValue(root, 'Highest mode')
  if (mode === null) return null
  if (group === 'block') return { block: !inheritingShown(root) }
  if (group === 'settings') {
    const policyValue = rowValue(root, POLICY_ROW_LABEL) ?? ''
    return {
      ceiling: shownCeilingKey(mode),
      policy: policyValue.startsWith('Unknown policy') ? 'unknown' : policyValue,
    }
  }
  const section = perToolSection()
  const readView =
    section !== null && !editing(section) && button(section, 'Edit Per-tool overrides') !== null
  return { tools: readView ? shownRows(section) : null }
}

function sameGroup(shown: GroupValues, source: unknown, group: GroupName): boolean {
  const expected = groupOf(source, group)
  if ('tools' in shown && 'tools' in expected) {
    return shown.tools === null || sameTools(shown.tools, expected.tools ?? {})
  }
  if ('block' in shown && 'block' in expected) return shown.block === expected.block
  return (
    'ceiling' in shown &&
    'ceiling' in expected &&
    shown.ceiling === expected.ceiling &&
    shown.policy === expected.policy
  )
}

/** The loads of `agent` sent after (`after`) or up to (`!after`) log length `logLen` that answered. */
function loads(w: World, agent: Agent, logLen: number, after: boolean): HostObject[] {
  return w.fake.log
    .filter(
      entry =>
        (after ? entry.seq > logLen : entry.seq <= logLen) &&
        entry.delivered &&
        entry.path === `/api/v1/admin/hosts/${agent}/detail`
    )
    .map(hostOfRead)
    .filter((host): host is HostObject => host !== undefined)
}

/**
 * L1 and S6, for each group the tab has a successful write of, and for the
 * block's existence after any write (spec §6.5, §6.9):
 * - L1: from the step the write settled, the group shows what the write
 *   stored, or what a load sent after it answered, even when that load
 *   failed (`atRest` also counts the refresh-failed case at rest);
 * - S6: it never shows the values of a load sent before the write settled
 *   (the write's own re-read is the write's value, not a load).
 * The settings group is never seeded from a lower generation than its
 * source, so it may also show a load of a higher generation than the write,
 * whenever that load was sent: such a load is never stale.
 */
function checkGroups(w: World, atRest: boolean): void {
  const view = currentView(w)
  if (!view || !onApprovals(w)) return
  for (const group of ['settings', 'tools', 'block'] as const) {
    const write = group === 'block' ? view.lastWrite : view.groupWrites[group]
    if (!write) continue
    const what = group === 'block' ? 'block existence' : `the ${group} group`
    const shown = shownGroup(group)
    if (shown === null) continue
    const later = loads(w, view.agent, write.settleLogLen, true)
    const newer =
      group === 'settings'
        ? loads(w, view.agent, write.settleLogLen, false).filter(host =>
            olderGeneration(write.stored, host)
          )
        : []
    const allowed = [write.stored, ...later, ...newer]
    const older = loads(w, view.agent, write.settleLogLen, false).filter(
      host => !allowed.some(source => sameGroup(groupOf(host, group), source, group))
    )
    if (later.length === 0) count(w.stats, 'checks', atRest ? 'L1' : 'L1step')
    if (older.length > 0) count(w.stats, 'checks', 'S6')
    if (allowed.some(source => sameGroup(shown, source, group))) continue
    flag(
      w,
      'L1',
      `${what} shows ${JSON.stringify(shown)}: not what its write stored at step ${write.settleStep}, nor a later load`
    )
    if (older.some(host => sameGroup(shown, host, group))) {
      flag(
        w,
        'S6',
        `${what} shows the values of a load sent before its write settled at step ${write.settleStep}`
      )
    }
  }
}

/** A Host's values for a group, as the tab shows them. */
function groupOf(host: unknown, group: GroupName): GroupValues {
  if (group === 'settings') return { ceiling: ceilingKeyOf(host), policy: policyKeyOf(host) }
  if (group === 'block') return { block: blockOf(host) !== undefined }
  return { tools: effectiveTools(host) }
}

// ── The checks at rest ──────────────────────────────────────────────────────

function savePuts(w: World, save: SaveRecord): FakeLogEntry[] {
  return w.fake.log.filter(entry => {
    const owner = w.owners.get(entry.seq)
    return entry.kind === 'write' && owner?.kind === 'save' && owner.id === save.id
  })
}

function ownedReads(w: World, owner: Owner): FakeLogEntry[] {
  return w.fake.log.filter(entry => {
    const tag = w.owners.get(entry.seq)
    return entry.kind === 'read' && tag?.kind === owner.kind && tag.id === owner.id
  })
}

function applyEvent(w: World, entry: FakeLogEntry): StoreEvent | undefined {
  return w.timeline.find(event => event.entry?.seq === entry.seq)
}

function sentSpec(entry: FakeLogEntry): Record<string, unknown> {
  return (entry.body as { spec: Record<string, unknown> }).spec
}

/**
 * The keys a card write owns (spec §6.9 step 5): each setting its draft
 * changes from its base, a changed channel's whole entry (the CRD fills a
 * new entry's `allowModeChange`), and on a first save the whole block.
 */
function cardOwnedKeys(save: CardSaveRecord): { has(key: string): boolean } {
  const { base, draft } = save.press
  if (!base.exists) return { has: key => key === 'approval' || key.startsWith('approval.') }
  const changed = cardDifferences(draftCardSettings(draft, base), cardSettingsOfBlock(base.block))
  const channels = CARD_CHANNELS.filter(type =>
    changed.some(key => key.startsWith(`channels.${type}.`))
  )
  return {
    has: key =>
      (key === 'approval.modeCeiling' && changed.includes('modeCeiling')) ||
      (key === 'approval.defaultPolicy' && changed.includes('defaultPolicy')) ||
      channels.some(type => key.startsWith(`approval.channels.${type}`)),
  }
}

/** The keys a Control UI approval write owns (spec §6.4 step 5, §6.3). */
function ownedKeys(w: World, owner: Owner): { has(key: string): boolean } {
  // The switch also owns the block's existence since PR B1: on an agent with
  // no approval block its write creates one (§6.3 B1, D6).
  if (owner.kind === 'switch') return new Set(['approval', 'approval.modeCeiling'])
  if (owner.kind === 'card') return cardOwnedKeys(w.cardSaves[owner.id - 1])
  const save = w.saves[owner.id - 1]
  const base = save.press.base?.tools ?? {}
  const draft = save.press.draft
  const keys = new Set<string>()
  for (const name of new Set([...Object.keys(base), ...Object.keys(draft)])) {
    if (base[name] !== draft[name]) keys.add(`approval.tools.${name}`)
  }
  if (save.press.firstSavePolicy !== undefined) {
    keys.add('approval')
    keys.add('approval.defaultPolicy')
  }
  return keys
}

/**
 * S1: no lost update. An accepted Control UI approval write changes only the
 * keys it owns (ownedKeys); every other key keeps the value the store held,
 * which is the last value another writer (or the CRD's default) gave it.
 */
function checkS1(w: World): void {
  for (const agent of AGENTS) {
    // Keys another writer set since the seed: where a stale write would show.
    const setByOthers = new Set<string>()
    for (const event of w.timeline.filter(item => item.agent === agent)) {
      const before = leaves(event.before.spec)
      const after = leaves(event.after.spec)
      const changed = changedKeys(before, after)
      const cui =
        event.kind === 'request' &&
        (event.owner?.kind === 'save' ||
          event.owner?.kind === 'switch' ||
          event.owner?.kind === 'card')
      if (!cui) {
        for (const key of changed) setByOthers.add(key)
        continue
      }
      const owned = ownedKeys(w, event.owner as Owner)
      // Non-vacuous: keys another writer set that this write does not own.
      count(w.stats, 'checks', 'S1', [...setByOthers].filter(key => !owned.has(key)).length)
      for (const key of changed) {
        if (owned.has(key)) continue
        flag(
          w,
          'S1',
          `${event.owner?.kind} #${event.owner?.id} changed ${agent}'s ${key}, which it does not own: ${before.get(key)} → ${after.get(key)}`
        )
      }
    }
  }
}

/** S2: a per-tool write lands only on its base, or on its draft. */
function checkS2(w: World): void {
  for (const save of w.saves) {
    const base = save.press.base
    if (!base) throw harnessError(`save #${save.id} has no base`)
    // Non-vacuous: `tools` moved off the base between the base and the save's end.
    const moved = w.timeline.some(
      event =>
        event.agent === save.agent &&
        event.logLen > base.logLen &&
        event.step <= (save.settleStep ?? w.step) &&
        !sameTools(effectiveTools(event.after), base.tools)
    )
    if (moved) count(w.stats, 'checks', 'S2')
    for (const put of savePuts(w, save)) {
      const event = applyEvent(w, put)
      if (!event) continue
      const tools = effectiveTools(event.before)
      if (!sameTools(tools, base.tools) && !sameTools(tools, save.press.draft)) {
        flag(
          w,
          'S2',
          `save #${save.id}'s PUT #${put.seq} landed on tools ${JSON.stringify(tools)}, neither its base ${JSON.stringify(base.tools)} nor its draft ${JSON.stringify(save.press.draft)}`
        )
      }
    }
  }
}

/** S3: no false success, no false failure. */
function checkS3(w: World): void {
  for (const save of w.saves) {
    const outcome = save.outcome
    if (!outcome) throw harnessError(`save #${save.id} never ended`)
    const applied = savePuts(w, save)
      .map(put => ({ put, event: applyEvent(w, put) }))
      .filter((item): item is { put: FakeLogEntry; event: StoreEvent } => item.event !== undefined)
    for (const { put, event } of applied) {
      const unstored = unstoredLeaves(blockOf({ spec: sentSpec(put) }), blockOf(event.after))
      if (outcome.kind === 'saved' && unstored.length > 0) {
        flag(
          w,
          'S3',
          `save #${save.id} reported saved, but PUT #${put.seq} did not store ${unstored.join(', ')}`
        )
      }
    }
    if (outcome.kind === 'saved') {
      count(w.stats, 'checks', 'S3')
      const stored = outcome.stored
      if (!sameTools(effectiveTools(stored), save.press.draft)) {
        flag(
          w,
          'S3',
          `save #${save.id} reported saved on tools ${JSON.stringify(effectiveTools(stored))}, not its draft ${JSON.stringify(save.press.draft)}`
        )
      }
      const policy = save.press.firstSavePolicy
      if (
        policy !== undefined &&
        !sameJson(policyOf(blockOf(stored)), policyOf({ defaultPolicy: policy }))
      ) {
        flag(w, 'S3', `first save #${save.id} reported saved without its policy ${policy}`)
      }
      // Ruling 69: only answers the save received are its evidence. The fake
      // records an answer before it delivers one, and a hung, dropped or
      // timed-out request is never delivered.
      const evidence = [...savePuts(w, save), ...ownedReads(w, { kind: 'save', id: save.id })]
        .filter(entry => entry.delivered)
        .map(entry => entry.response?.body)
      if (!evidence.some(body => isRecord(body) && sameJson(body.spec, stored.spec))) {
        flag(w, 'S3', `save #${save.id} reported saved from a Host no request of it answered`)
      }
    }
    // No false failure: live for every save with an applied PUT (a wrong
    // prune check could report any of them not stored). `not_stored` needs
    // an applied PUT of the save that did lose a leaf; Ruling 52 keeps every
    // PUT whole here, so it never shows.
    if (applied.length > 0) count(w.stats, 'checks', 'S3noFalseFailure')
    if (outcome.kind === 'not_stored') {
      const lost = applied.some(
        ({ put, event }) =>
          unstoredLeaves(blockOf({ spec: sentSpec(put) }), blockOf(event.after)).length > 0
      )
      if (!lost) {
        flag(
          w,
          'S3',
          `save #${save.id} reported not stored, but its write stored every leaf it sent`
        )
      }
    }
  }
}

/** S4: the off switch's report, and no Control UI write but the switch sets the ceiling. */
function checkS4(w: World): void {
  for (const record of w.switches) {
    const outcome = record.outcome
    if (!outcome) throw harnessError(`switch #${record.id} never ended`)
    const owner: Owner = { kind: 'switch', id: record.id }
    if (outcome.kind === 'failed') continue
    count(w.stats, 'checks', 'S4')
    // #1828 M2, D11: control-api's approval warnings come only for an agent
    // with a live bot (no channel list fails in this suite).
    if (
      outcome.kind === 'saved' &&
      outcome.warnings.length > 0 &&
      !w.liveBot.includes(record.agent)
    ) {
      flag(w, 'S4', `switch #${record.id} reported an approval warning with no live bot`)
    }
    // Ruling 69: only reads whose answer the switch received are its evidence.
    const reads = ownedReads(w, owner).filter(read => {
      const host = hostOfRead(read)
      return read.delivered && host !== undefined && sameJson(host.spec, outcome.stored.spec)
    })
    const writes = w.timeline.filter(
      event => event.owner?.kind === 'switch' && event.owner.id === record.id
    )
    const readSaw = reads.some(read => manualEverywhere(hostOfRead(read)))
    const wrote = writes.some(event => manualEverywhere(event.after))
    if (outcome.kind === 'already' && (!readSaw || writes.length > 0)) {
      flag(
        w,
        'S4',
        `switch #${record.id} reported Already Manual with no read of its own that saw Manual`
      )
    }
    if (!readSaw && !wrote) {
      flag(
        w,
        'S4',
        `switch #${record.id} reported Manual with no read or write of its own that holds it`
      )
    }
    if (!manualEverywhere(outcome.stored)) {
      flag(
        w,
        'S4',
        `switch #${record.id} reported Manual from a Host whose ceilings are ${ceilingKeyOf(outcome.stored)}`
      )
    }
  }
  // The switch writes one thing: every PUT it sends, stored or not, asks for Manual.
  for (const record of w.switches) {
    for (const put of writesOf(w, { kind: 'switch', id: record.id })) {
      if (blockOf({ spec: sentSpec(put) })?.modeCeiling === 'manual') continue
      flag(w, 'S4', `switch #${record.id}'s PUT #${put.seq} does not ask for Manual`)
    }
  }
  for (const event of w.timeline) {
    if (event.kind !== 'request') continue
    // R23: control-api accepts a version-less PUT only when it leaves
    // `spec.approval` as stored (the version rule, spec §6.8).
    if (
      event.owner?.kind === 'legacy' &&
      !sameJson(event.before.spec.approval, event.after.spec.approval)
    ) {
      flag(
        w,
        'S4',
        `the pre-PR A PUT #${event.entry?.seq} was accepted and changed ${event.agent}'s approval block`
      )
    }
    const before = ceilingKeyOf(event.before)
    const after = ceilingKeyOf(event.after)
    if (event.owner?.kind === 'switch') {
      const owner = event.owner
      const outcome = w.switches.find(record => record.id === owner.id)?.outcome
      // Every switch PUT applied stores Manual. Under v0.12.1 with
      // strict field validation none is applied: control-api refuses the
      // modeCeiling the CRD lacks (422, §6.9), and a refused PUT makes no
      // event here. Without it the apiserver prunes the ceiling (S13): the
      // PUT stores none, and its run must fail.
      if (!manualEverywhere(event.after)) {
        const pruned =
          w.ignoresStrict && w.crd === 'v0.12.1' && blockOf(event.after)?.modeCeiling === undefined
        if (pruned && outcome?.kind === 'failed') count(w.stats, 'checks', 'S13')
        else
          flag(
            w,
            'S4',
            `switch PUT #${event.entry?.seq} stored ${after}, and its run reported ${outcome?.kind}`
          )
      }
      continue
    }
    // PR B1: the card writes the ceiling; its writes are held to S4 over
    // outcomes (checkS4card). The clause "no Control UI write other than the
    // switch sets the ceiling" holds for PR A's writers only (spec §7 PR B A4).
    if (event.owner?.kind === 'card') continue
    const afterSwitch = w.switches.some(
      record =>
        record.agent === event.agent &&
        record.outcome &&
        record.outcome.kind !== 'failed' &&
        (record.settleStep ?? Infinity) <= event.step
    )
    if (afterSwitch) count(w.stats, 'checks', 'S4')
    if (before !== after) {
      flag(
        w,
        'S4',
        `${event.owner?.kind ?? 'an older save'}'s PUT #${event.entry?.seq} moved ${event.agent}'s ceiling ${before} → ${after}`
      )
    }
  }
}

/** R23: the pre-PR A PUTs that would have changed the approval block, and were refused. */
function countLegacyRefusals(w: World): void {
  for (const entry of w.fake.log) {
    if (w.owners.get(entry.seq)?.kind !== 'legacy' || !entry.arrived) continue
    const body = entry.response?.body
    if (isRecord(body) && body.reason === 'approval_requires_version') {
      count(w.stats, 'checks', 'S4')
      count(w.stats, 'events', 'E23refused')
    }
  }
}

/** S7: every loosening item of a logged per-tool write was in a dialog confirmed for that save. */
function checkS7(w: World): void {
  for (const save of w.saves) {
    const firstSave = save.press.firstSavePolicy !== undefined
    const reads = ownedReads(w, { kind: 'save', id: save.id })
    for (const put of savePuts(w, save)) {
      const read = reads.find(
        entry => hostOfRead(entry)?.metadata.resourceVersion === put.versionSent
      )
      if (!read) throw harnessError(`save #${save.id}'s PUT #${put.seq} has no read of its version`)
      const fresh = blockOf(hostOfRead(read))
      const items = looseningItems({
        before: firstSave ? undefined : fresh,
        after: blockOf({ spec: sentSpec(put) }) ?? {},
        ceiling: ceilingOfBlock(fresh),
        firstSave,
      })
      if (items.length > 0) count(w.stats, 'checks', 'S7')
      const labels = new Set(save.press.labels ?? [])
      for (const item of items) {
        const label = item.path.startsWith('tools.') ? item.path.slice('tools.'.length) : 'Policy'
        if (!labels.has(label)) {
          flag(
            w,
            'S7',
            `save #${save.id}'s PUT #${put.seq} loosens ${item.path} (${item.rule}), which no dialog confirmed for it listed`
          )
        }
      }
    }
  }
}

/** S8: an older save always sends a version and never replaces another approval block. */
function checkS8(w: World): void {
  for (const entry of w.fake.log) {
    if (entry.kind !== 'write' || w.owners.get(entry.seq) !== null) continue
    if (agentOfPath(entry.path) === null) continue
    if (entry.versionSent === undefined) {
      flag(w, 'S8', `older save PUT #${entry.seq} carries no version`)
    }
    const event = applyEvent(w, entry)
    // Non-vacuous: the approval block changed after the state the save's form version names.
    const agent = agentOfPath(entry.path)
    const events = w.timeline.filter(item => item.agent === agent && item.logLen <= entry.seq)
    const formState = events.findLastIndex(
      item => item.after.metadata.resourceVersion === entry.versionSent
    )
    if (
      events
        .slice(formState + 1)
        .some(item => !sameJson(item.before.spec.approval, item.after.spec.approval))
    ) {
      count(w.stats, 'checks', 'S8')
    }
    if (event && !sameJson(sentSpec(entry).approval, event.before.spec.approval)) {
      flag(
        w,
        'S8',
        `older save PUT #${entry.seq} was accepted with an approval block other than the stored one`
      )
    }
  }
}

/**
 * L2 at rest: once every load has settled, an edit the admin left off its
 * base (by the oracle's reader, not the section's own "Unsaved changes") can
 * be saved.
 */
function checkL2(w: World): void {
  const section = perToolSection()
  const view = currentView(w)
  if (!section || !view?.dirty || !onApprovals(w) || !editing(section) || dialogOpen()) return
  count(w.stats, 'checks', 'L2')
  if (!usable(button(section, 'Save'))) {
    flag(w, 'L2', 'every load has settled and Save is still disabled')
  }
}

/**
 * How L3 sees a switch run: its conflicts (writes answered 409), and every
 * other request. An other is a request the switch never received (hung,
 * dropped or timed out: not delivered, Ruling 68) or any answer but 200 or a
 * write's 409. L3 holds the run only when it met one to six conflicts and
 * nothing else, and no `AdvanceClock` command moved the clock during it.
 */
function l3Run(
  w: World,
  record: SwitchRecord
): { conflicts: FakeLogEntry[]; others: FakeLogEntry[]; held: boolean } {
  const requests = w.fake.log.filter(entry => {
    const tag = w.owners.get(entry.seq)
    return tag?.kind === 'switch' && tag.id === record.id
  })
  const conflicts = requests.filter(
    entry => entry.kind === 'write' && entry.response?.status === 409
  )
  const others = requests.filter(
    entry =>
      !entry.delivered ||
      !(
        entry.response?.status === 200 ||
        (entry.kind === 'write' && entry.response?.status === 409)
      )
  )
  const held =
    conflicts.length > 0 && conflicts.length <= 6 && others.length === 0 && !record.clockMoved
  return { conflicts, others, held }
}

/**
 * L3: the switch succeeds through up to six conflicts inside its 20 s budget.
 * The spec promises that only after consecutive conflicts, so L3 holds only a
 * run whose every request was delivered and answered 200, or 409 for a
 * write (l3Run). Without a moved clock, a held run's time is its backoff
 * waits alone: the drain runs the clock only to the next timer, and only when
 * no request of the run is still to be answered.
 */
function checkL3(w: World): void {
  for (const record of w.switches) {
    const outcome = record.outcome
    if (!outcome) continue
    const { conflicts, held } = l3Run(w, record)
    if (!held) continue
    // L3 promises a save where one can be stored: not under a CRD that lacks
    // the ceiling it writes (its PUT answers 422, so l3Run holds no such run).
    // An agent with no approval block is no exception since PR B1: the
    // switch's write creates the block (§6.3 B1, D6).
    if (outcome.kind === 'failed' && switchSettledNotManual(w, record)) continue
    const elapsed = (record.settleClock ?? 0) - record.startClock
    count(w.stats, 'checks', 'L3')
    if (outcome.kind === 'failed') {
      flag(
        w,
        'L3',
        `switch #${record.id} failed after ${conflicts.length} conflicts, ${elapsed} ms into its 20 s budget`
      )
    }
  }
}

/**
 * E16's cases: the older saves' PUTs of `agent` with an approval write and a
 * load that answered between the save's read and its PUT.
 */
function olderSavesBetween(w: World, agent: Agent): FakeLogEntry[] {
  return w.fake.log.filter(put => {
    if (put.kind !== 'write' || w.owners.get(put.seq) !== null || agentOfPath(put.path) !== agent) {
      return false
    }
    const read = [...w.fake.log]
      .reverse()
      .find(
        entry =>
          entry.seq < put.seq &&
          entry.kind === 'read' &&
          entry.path === put.path &&
          w.owners.get(entry.seq) === null
      )
    if (!read) return false
    const approvalWrite = w.timeline.some(
      event =>
        event.agent === agent &&
        event.logLen >= read.seq &&
        event.logLen <= put.seq &&
        !sameJson(event.before.spec.approval, event.after.spec.approval)
    )
    const load = w.fake.log.some(
      entry =>
        entry.path === `/api/v1/admin/hosts/${agent}/detail` &&
        entry.seq > read.seq &&
        entry.seq < put.seq &&
        entry.delivered
    )
    return approvalWrite && load
  })
}

/** Events read off the history once the run is at rest: E10, E16, E17. */
function countHistoryEvents(w: World): void {
  const order = new Map(w.deliveries.map((seq, index) => [seq, index]))
  for (const agent of AGENTS) {
    const loads = w.fake.log.filter(
      entry => entry.path === `/api/v1/admin/hosts/${agent}/detail` && order.has(entry.seq)
    )
    // E10: within one tab view, a load sent in a later step answered first.
    // (A mount, and a Retry, send the tab's load and the page's in one step.)
    for (const later of loads) {
      const view = [...w.views.values()]
        .filter(item => item.agent === agent && item.openedLogLen < later.seq)
        .at(-1)
      if (!view) continue
      const overtaken = loads.some(
        earlier =>
          earlier.seq < later.seq &&
          earlier.seq > view.openedLogLen &&
          w.sentAt.get(earlier.seq) !== w.sentAt.get(later.seq) &&
          (order.get(earlier.seq) as number) > (order.get(later.seq) as number)
      )
      if (overtaken) count(w.stats, 'events', 'E10')
    }
    // E16: an older save's PUT, with an approval write and a load landing between its read and it.
    count(w.stats, 'events', 'E16', olderSavesBetween(w, agent).length)
  }
  countCardEvents(w)
  // E17: a protocol's read before its PUT failed (network, 5xx, 403, 429, or its timeout).
  for (const entry of w.fake.log) {
    const owner = w.owners.get(entry.seq)
    if (
      entry.kind !== 'read' ||
      (owner?.kind !== 'save' && owner?.kind !== 'switch' && owner?.kind !== 'card')
    ) {
      continue
    }
    if (entry.response?.status !== 200 || !entry.delivered) count(w.stats, 'events', 'E17')
  }
}

// ── The card's checks at rest (spec §7 PR B A4) ───────────────────────────

function cardPuts(w: World, save: CardSaveRecord): FakeLogEntry[] {
  return writesOf(w, { kind: 'card', id: save.id })
}

/** The read of `owner` a PUT was built on: the one whose version it sent. */
function freshReadOf(w: World, owner: Owner, put: FakeLogEntry): FakeLogEntry | undefined {
  return ownedReads(w, owner).find(
    entry => hostOfRead(entry)?.metadata.resourceVersion === put.versionSent
  )
}

/** A channel's entry of a block, when it is an object. */
function channelEntry(
  block: Record<string, unknown> | undefined,
  type: MessagingChannel
): Record<string, unknown> | undefined {
  const channels = block?.channels
  const entry = isRecord(channels) ? channels[type] : undefined
  return isRecord(entry) ? entry : undefined
}

/**
 * S2 for the card: a card PUT lands only where each setting the card owns
 * holds its base's value or its draft's, on effective values, and the block
 * exists as its base said (step 3).
 */
function checkS2card(w: World): void {
  for (const save of w.cardSaves) {
    const { base } = save.press
    const was = cardSettingsOfBlock(base.block)
    const draft = draftCardSettings(save.press.draft, base)
    for (const put of cardPuts(w, save)) {
      const event = applyEvent(w, put)
      if (!event) continue
      count(w.stats, 'checks', 'S2card')
      const before = blockOf(event.before)
      if (!base.existenceUncertain && (before !== undefined) !== base.exists) {
        flag(
          w,
          'S2',
          `card save #${save.id}'s PUT #${put.seq} landed on ${before === undefined ? 'no block' : 'a block'}, and its base had ${base.exists ? 'one' : 'none'}`
        )
      }
      const at = cardSettingsOfBlock(before)
      const off = [...at.keys()].filter(
        key => at.get(key) !== was.get(key) && at.get(key) !== draft.get(key)
      )
      if (off.length > 0) {
        flag(
          w,
          'S2',
          `card save #${save.id}'s PUT #${put.seq} landed where ${off.join(', ')} held neither its base's value nor its draft's`
        )
      }
    }
  }
}

/** S3 for the card: success only when every setting it owns holds the draft; no false failure. */
function checkS3card(w: World): void {
  for (const save of w.cardSaves) {
    const outcome = save.outcome
    if (!outcome) throw harnessError(`card save #${save.id} never ended`)
    const draft = draftCardSettings(save.press.draft, save.press.base)
    const applied = cardPuts(w, save)
      .map(put => ({ put, event: applyEvent(w, put) }))
      .filter((item): item is { put: FakeLogEntry; event: StoreEvent } => item.event !== undefined)
    if (outcome.kind === 'saved') {
      count(w.stats, 'checks', 'S3card')
      const stored = blockOf(outcome.stored)
      const off = cardDifferences(cardSettingsOfBlock(stored), draft)
      if (stored === undefined || off.length > 0) {
        flag(
          w,
          'S3',
          `card save #${save.id} reported saved, and the stored ${stored === undefined ? 'Host has no block' : `block does not hold its draft's ${off.join(', ')}`}`
        )
      }
      for (const { put, event } of applied) {
        const lost = cardDifferences(
          cardSettingsOfBlock(blockOf({ spec: sentSpec(put) })),
          cardSettingsOfBlock(blockOf(event.after))
        )
        if (lost.length > 0) {
          flag(
            w,
            'S3',
            `card save #${save.id} reported saved, but PUT #${put.seq} did not store ${lost.join(', ')}`
          )
        }
      }
      const evidence = [...cardPuts(w, save), ...ownedReads(w, { kind: 'card', id: save.id })]
        .filter(entry => entry.delivered)
        .map(entry => entry.response?.body)
      const answered = evidence.some(body => {
        const host = isRecord(body) && isRecord(body.host) ? body.host : body
        return isRecord(host) && sameJson(host.spec, outcome.stored.spec)
      })
      if (!answered) {
        flag(w, 'S3', `card save #${save.id} reported saved from a Host no request of it answered`)
      }
    }
    // No false failure: `not_stored` needs an applied PUT whose stored block
    // does not hold the draft. Counted apart, as PR A's S3noFalseFailure is:
    // S3card counts only the saved case it asserts.
    if (applied.length > 0) count(w.stats, 'checks', 'S3cardNoFalseFailure')
    if (outcome.kind === 'not_stored') {
      const last = applied.at(-1)
      if (
        !last ||
        cardDifferences(cardSettingsOfBlock(blockOf(last.event.after)), draft).length === 0
      ) {
        flag(w, 'S3', `card save #${save.id} reported not stored, and its write stored the draft`)
      }
    }
  }
}

/**
 * The point a switch run's report stands for (spec §7 PR B A4, S4): its own
 * write that stored Manual, or the read whose answer it reports (after a lost
 * answer, or for Already Manual), with that Host's generation and the step it
 * happened in. Null for a failed run.
 */
function switchPoint(
  w: World,
  record: SwitchRecord
): { step: number; generation: number | undefined; read?: FakeLogEntry } | null {
  const outcome = record.outcome
  if (!outcome || outcome.kind === 'failed') return null
  if (outcome.kind === 'saved') {
    const wrote = w.timeline
      .filter(
        event =>
          event.owner?.kind === 'switch' &&
          event.owner.id === record.id &&
          manualEverywhere(event.after)
      )
      .at(-1)
    if (wrote) return { step: wrote.step, generation: generationOfHost(wrote.after) }
  }
  const read = ownedReads(w, { kind: 'switch', id: record.id })
    .filter(entry => {
      const host = hostOfRead(entry)
      return (
        entry.delivered &&
        host !== undefined &&
        sameJson(host.spec, outcome.stored.spec) &&
        generationOfHost(host) === generationOfHost(outcome.stored)
      )
    })
    .at(-1)
  if (!read) return null
  return {
    step: w.arrivedAt.get(read.seq) ?? sentStep(w, read),
    generation: generationOfHost(hostOfRead(read)),
    read,
  }
}

/**
 * S4 for PR B1, over outcomes (spec §7 PR B A4): after a switch run's
 * success or Already Manual, no card write raises any chat type's outcome
 * above Manual (`reachOf`, by mcp-host's readers over the stored block) when
 * its read came before the run's write, or its base generation is older than
 * the Host the run reported, or its PUT was sent before the run read Manual
 * (S14 holds the run itself to that one). A write that raises nothing (a
 * tightening after an outside raise, R20) is outside the invariant.
 */
function checkS4card(w: World): void {
  for (const event of w.timeline) {
    if (event.kind !== 'request' || event.owner?.kind !== 'card') continue
    const save = w.cardSaves[event.owner.id - 1]
    const put = event.entry as FakeLogEntry
    const raised = raisedAboveManual(blockOf(event.before), blockOf(event.after))
    const read = freshReadOf(w, { kind: 'card', id: save.id }, put)
    const readStep = read ? (w.arrivedAt.get(read.seq) ?? sentStep(w, read)) : undefined
    const baseGeneration = save.press.base.generation
    for (const record of w.switches) {
      if (record.agent !== event.agent) continue
      const point = switchPoint(w, record)
      if (!point || point.step >= event.step) continue
      count(w.stats, 'checks', 'S4cardAfterSwitch')
      if (!raised) continue
      const what = `card save #${save.id}'s PUT #${put.seq} raised an outcome above Manual after switch #${record.id} (${record.outcome?.kind})`
      if (record.outcome?.kind === 'saved' && readStep !== undefined && readStep < point.step) {
        flag(w, 'S4', `${what}, from a read before the switch's write`)
      }
      if (
        baseGeneration === undefined ||
        point.generation === undefined ||
        baseGeneration < point.generation
      ) {
        flag(
          w,
          'S4',
          `${what}, from a base of generation ${baseGeneration}, older than the switch's ${point.generation}`
        )
        continue
      }
      // An Already Manual run: no raise sent before its read reached the
      // browser is stored after it, and none built on a read from before it
      // is sent later while its save still ran (the switch check, D5s).
      if (record.outcome?.kind === 'already' && point.read) {
        const delivered = w.deliveredTick.get(point.read.seq) ?? Infinity
        if ((w.sentTick.get(put.seq) ?? Infinity) < delivered) {
          flag(w, 'S4', `${what}: its PUT was sent before the switch's read was delivered (B1g)`)
        } else if (
          (save.settleTick ?? Infinity) > delivered &&
          read &&
          (w.arrivedTick.get(read.seq) ?? Infinity) < delivered
        ) {
          flag(w, 'S4', `${what}, from a read before the switch's Already Manual (D5s)`)
        }
      }
    }
  }
  // Spec A6's named case: a card save after a switch from a base other than
  // Manual (B1b), whether or not it sent a PUT. None of its PUTs may land a
  // raise; most stop at the base check with no PUT.
  for (const save of w.cardSaves) {
    if (manualEverywhere({ spec: { approval: save.press.base.block } })) continue
    const after = w.switches.some(record => {
      const point = record.agent === save.agent ? switchPoint(w, record) : null
      return point !== null && point.step > save.press.base.step && point.step < save.startStep
    })
    if (!after) continue
    count(w.stats, 'checks', 'S4cardAfterSwitch')
    for (const put of cardPuts(w, save)) {
      const event = applyEvent(w, put)
      if (event && raisedAboveManual(blockOf(event.before), blockOf(event.after))) {
        flag(
          w,
          'S4',
          `card save #${save.id}'s PUT #${put.seq} raised an outcome above Manual from a base other than Manual, after a switch`
        )
      }
    }
  }
}

/** Each card PUT of `agent` that raises an outcome, in the order they were sent. */
function raisingPuts(w: World, agent: Agent): FakeLogEntry[] {
  return w.cardSaves
    .filter(save => save.agent === agent)
    .flatMap(save => cardPuts(w, save).filter(put => cardPutRaises(w, save, put)))
}

/**
 * S14, over the history of this page's card saves and switch runs. A raising
 * card PUT stays storable while the Host is at the version it carries, even
 * when the browser gave it up. So a read of Manual ends a run, except at a
 * version such a PUT was sent with: there the run writes Manual at that
 * version, which moves it, and the raise is refused.
 * - S14fence: after a run that reports Manual, no raising PUT sent before the
 *   run's last answer is stored; and a run that reads Manual at the version of
 *   one sends its PUT there next, whatever it sent before.
 * - S14noFence: any other read of Manual is the run's last request. The run is
 *   `saved` when an earlier PUT of it may have landed, else `already`.
 */
function checkS14(w: World): void {
  for (const record of w.switches) {
    const owner: Owner = { kind: 'switch', id: record.id }
    const raises = raisingPuts(w, record.agent)
    const requests = w.fake.log.filter(entry => {
      const tag = w.owners.get(entry.seq)
      return tag?.kind === 'switch' && tag.id === record.id
    })
    const what = `switch #${record.id} (${record.outcome?.kind})`
    const settled = record.settleStep ?? Infinity
    const lastAnswer = Math.max(
      ...requests
        .filter(entry => entry.delivered)
        .map(entry => w.deliveredTick.get(entry.seq) ?? 0),
      0
    )
    const manualReads = ownedReads(w, owner).filter(
      read => read.delivered && manualEverywhere(hostOfRead(read))
    )
    if (record.outcome?.kind === 'saved' || record.outcome?.kind === 'already') {
      for (const put of raises) {
        if ((w.sentTick.get(put.seq) ?? Infinity) >= lastAnswer) continue
        const applied = applyEvent(w, put)
        if (applied && applied.step > settled) {
          flag(
            w,
            'S14fence',
            `the raising card PUT #${put.seq}, sent before ${what} ended, was stored after it`
          )
        }
        // Something to fence: still on its way at the run's end, at a version the run read.
        const pending = (w.appliedAt.get(put.seq) ?? Infinity) > settled
        const met = manualReads.some(
          read => hostOfRead(read)?.metadata.resourceVersion === put.versionSent
        )
        if (pending && met) count(w.stats, 'checks', 'S14fence')
      }
    }
    for (const read of manualReads) {
      const version = hostOfRead(read)?.metadata.resourceVersion
      const at = w.deliveredTick.get(read.seq) ?? 0
      const held = raises.find(
        put => put.versionSent === version && (w.sentTick.get(put.seq) ?? Infinity) < at
      )
      const next = requests.find(entry => entry.seq > read.seq)
      if (held) {
        if (next?.kind !== 'write' || next.versionSent !== version) {
          flag(
            w,
            'S14fence',
            `${what} read Manual at the version of the raising card PUT #${held.seq}, and did not write Manual at it`
          )
        }
        continue
      }
      const expected = switchMayHaveSaved(w, record) ? 'saved' : 'already'
      if (next || record.outcome?.kind !== expected) {
        flag(
          w,
          'S14noFence',
          `${what} read Manual (#${read.seq}) at a version no raising card PUT carries, and ${next ? `sent ${next.method} #${next.seq}` : `did not end ${expected}`}`
        )
      }
      // The run whose only read this was: it sent no PUT.
      if (requests.length === 1) count(w.stats, 'checks', 'S14noFence')
    }
  }
}

/**
 * The raises a switch run fenced: a card PUT that raises, let go only after the
 * run ended, and refused, because a PUT of the run was stored at its version.
 */
function fencedRaises(w: World): Array<{ save: CardSaveRecord; record: SwitchRecord }> {
  return w.cardSaves.flatMap(save =>
    cardPuts(w, save)
      .filter(put => cardPutRaises(w, save, put) && !put.applied)
      .flatMap(put =>
        w.switches
          .filter(
            record =>
              record.agent === save.agent &&
              record.outcome?.kind === 'saved' &&
              (w.appliedAt.get(put.seq) ?? -1) > (record.settleStep ?? Infinity) &&
              writesOf(w, { kind: 'switch', id: record.id }).some(
                fence => fence.applied && fence.versionSent === put.versionSent
              )
          )
          .map(record => ({ save, record }))
      )
  )
}

/**
 * cardBaseSwitchRead: a switch whose own read was newer than the card's base
 * left the base's generation, so a raise from that base sends no PUT. It stops
 * at the raise guard, unless an earlier check stops it first.
 */
function checkCardBaseSwitchRead(w: World): void {
  for (const save of w.cardSaves) {
    const { keptBySwitch, generation } = save.press.base
    if (keptBySwitch === undefined) continue
    for (const put of cardPuts(w, save).filter(item => cardPutRaises(w, save, item))) {
      flag(
        w,
        'cardBaseSwitchRead',
        `card save #${save.id}'s PUT #${put.seq} raises from a base of generation ${generation}, which switch #${keptBySwitch} did not read`
      )
    }
    if (save.outcome?.kind === 'generation_moved') {
      count(w.stats, 'checks', 'cardBaseSwitchRead')
    }
  }
}

/** The block the oracle's card draft stands for, over its base: each setting as the draft holds it. */
function draftBlockOf(press: CardPress): Record<string, unknown> {
  const { base, draft } = press
  const block: Record<string, unknown> = { ...(base.block ?? {}) }
  if (draft.mode === 'fixed_channels_only') delete block.modeCeiling
  else block.modeCeiling = draft.mode
  if (draft.policy !== null) block.defaultPolicy = draft.policy
  const channels: Record<string, unknown> = isRecord(block.channels) ? { ...block.channels } : {}
  for (const type of CARD_CHANNELS) {
    const entry: Record<string, unknown> = { ...(channelEntry(base.block, type) ?? {}) }
    entry.allowModeChange = draft.switches[type]
    const typed = draft.listed[type]
    if (typed) entry.approvers = typed
    if (draft.unblocked.includes(type)) delete entry.enabled
    channels[type] = entry
  }
  block.channels = channels
  return block
}

/** The save's draft raises an outcome over its base (a loosening line, spec §6.6). */
function raisesFrom(save: CardSaveRecord): boolean {
  const { base } = save.press
  return (
    risingChannels(base.exists ? (base.block ?? {}) : undefined, draftBlockOf(save.press)).size > 0
  )
}

/**
 * S7 for the card: every chat type with a loosening line in a logged card
 * PUT, from the fresh read it was built on to the block it sent
 * (`risingChannels`), was a row of the dialog confirmed for that save, and
 * every first save was confirmed.
 */
function checkS7card(w: World): void {
  for (const save of w.cardSaves) {
    const owner: Owner = { kind: 'card', id: save.id }
    for (const put of cardPuts(w, save)) {
      const read = freshReadOf(w, owner, put)
      if (!read)
        throw harnessError(`card save #${save.id}'s PUT #${put.seq} has no read of its version`)
      const fresh = blockOf(hostOfRead(read))
      const rising = risingChannels(fresh, blockOf({ spec: sentSpec(put) }) ?? {})
      if (rising.size > 0 || fresh === undefined) count(w.stats, 'checks', 'S7card')
      if (fresh === undefined && save.press.labels === null) {
        flag(w, 'S7', `card save #${save.id} is a first save, and no dialog was confirmed for it`)
      }
      const listed = new Set(save.press.labels ?? [])
      for (const type of rising) {
        if (!listed.has(type)) {
          flag(
            w,
            'S7',
            `card save #${save.id}'s PUT #${put.seq} raises ${type}, which no dialog confirmed for it listed`
          )
        }
      }
    }
  }
}

/** A spec without its approval block. */
function withoutApproval(spec: Record<string, unknown>): Record<string, unknown> {
  const { approval: _approval, ...rest } = spec
  void _approval
  return rest
}

/**
 * S10: a card PUT changes only the settings the card owns, copies the rest of
 * the spec from its fresh read, never writes `enabled: false` and never adds
 * `enabled` ("Unblock" removes it). A per-tool PUT writes no card setting but
 * a first save's `defaultPolicy`.
 */
function checkS10(w: World): void {
  for (const save of w.cardSaves) {
    const owner: Owner = { kind: 'card', id: save.id }
    for (const put of cardPuts(w, save)) {
      const host = hostOfRead(freshReadOf(w, owner, put) as FakeLogEntry)
      if (!host)
        throw harnessError(`card save #${save.id}'s PUT #${put.seq} has no read of its version`)
      count(w.stats, 'checks', 'S10')
      const fresh = blockOf(host)
      const spec = sentSpec(put)
      const sent = blockOf({ spec })
      const what = `card save #${save.id}'s PUT #${put.seq}`
      if (!sameJson(withoutApproval(spec), withoutApproval(host.spec))) {
        flag(w, 'S10', `${what} changed the spec outside spec.approval`)
      }
      const keys = new Set([...Object.keys(fresh ?? {}), ...Object.keys(sent ?? {})])
      for (const key of keys) {
        if (['modeCeiling', 'defaultPolicy', 'channels'].includes(key)) continue
        if (!sameJson(fresh?.[key], sent?.[key]))
          flag(w, 'S10', `${what} wrote ${key}, which it does not own`)
      }
      for (const type of CARD_CHANNELS) {
        const sentEnabled = channelEntry(sent, type)?.enabled
        if (sentEnabled !== undefined && sentEnabled !== channelEntry(fresh, type)?.enabled) {
          flag(w, 'S10', `${what} wrote channels.${type}.enabled: ${JSON.stringify(sentEnabled)}`)
        }
      }
    }
  }
  for (const save of w.saves) {
    const owner: Owner = { kind: 'save', id: save.id }
    for (const put of savePuts(w, save)) {
      const read = freshReadOf(w, owner, put)
      if (!read) continue
      count(w.stats, 'checks', 'S10')
      const fresh = blockOf(hostOfRead(read))
      const sent = blockOf({ spec: sentSpec(put) })
      const owned =
        fresh === undefined
          ? ['modeCeiling', 'channels']
          : ['modeCeiling', 'defaultPolicy', 'channels']
      for (const key of owned) {
        if (!sameJson(fresh?.[key], sent?.[key])) {
          flag(w, 'S10', `per-tool save #${save.id}'s PUT #${put.seq} wrote the card's ${key}`)
        }
      }
    }
  }
}

/**
 * S12 (spec §7 PR B A4, as amended by B1 Rulings 46 and 48), over stored
 * state: a per-tool save never stores a first-save policy for an agent whose
 * block a write of this instance created; if another writer removes that
 * block before the save's read, the agent inherits again and the save is a
 * first save. Checked for each save whose base had no block, once such a
 * write settled:
 * - a save that starts after that write is no first save;
 * - no PUT built from a read that shows the block carries a first-save policy;
 * - a PUT built from a read taken before that creation may still be sent:
 *   its version is older than the creating write, so control-api refuses it
 *   (409) and stores nothing, and the retry stops at step 3
 *   (`S12staleRead`, example `perToolStaleFirstSave`);
 * - no PUT of the save that carries a first-save policy is stored, unless
 *   another writer removed the block after the creating write applied and
 *   the PUT was built from a read taken after that removal: the agent
 *   inherits again (B1 Ruling 48; `S12removedSince`, examples
 *   `perToolFirstSaveAfterRemoval` and `perToolFirstSaveRemovedBeforeAnswer`).
 */
function checkS12(w: World): void {
  for (const save of w.saves) {
    const view = w.views.get(save.viewId)
    const base = save.press.base
    if (!view || !base?.inherited) continue
    const created = view.creations.find(
      item =>
        item.settleLogLen >= base.logLen && item.settleLogLen <= (save.settleLogLen ?? Infinity)
    )
    if (!created) continue
    count(w.stats, 'checks', 'S12')
    if (save.startStep > created.settleStep && save.input.baseInherited) {
      flag(
        w,
        'S12',
        `per-tool save #${save.id} started as a first save after this instance's ${created.kind} created the block`
      )
    }
    for (const put of savePuts(w, save)) {
      if (put.seq <= created.settleLogLen) continue
      const read = freshReadOf(w, { kind: 'save', id: save.id }, put)
      const fresh = read ? blockOf(hostOfRead(read)) : undefined
      const sent = blockOf({ spec: sentSpec(put) })
      if (sameJson(fresh?.defaultPolicy, sent?.defaultPolicy)) continue
      const what = `per-tool save #${save.id}'s PUT #${put.seq} carries a first-save policy after this instance created the block (read #${read?.seq} ${fresh === undefined ? 'with no block' : 'with a block'}, answered ${put.response?.status}, applied ${put.applied})`
      if (fresh !== undefined) {
        flag(w, 'S12', `${what}: built from a read that shows the block`)
        continue
      }
      // Built from a read taken before the creation applied: a stale version.
      const arrived = read ? (w.arrivedAt.get(read.seq) ?? Infinity) : Infinity
      const staleRead =
        arrived < created.settleStep &&
        w.timeline.some(
          event =>
            event.agent === save.agent &&
            event.step > arrived &&
            event.step <= created.settleStep &&
            blockOf(event.before) === undefined &&
            blockOf(event.after) !== undefined
        )
      if (staleRead) {
        count(w.stats, 'checks', 'S12staleRead')
        const stored = put.applied || applyEvent(w, put) !== undefined
        if (put.response?.status !== 409 || stored) {
          flag(w, 'S12', `${what}: built from a read before the creation, and not refused with 409`)
        }
        continue
      }
      if (put.applied || applyEvent(w, put) !== undefined) {
        // From the creating write's apply, not its settle: a removal can land
        // between the two.
        const appliedAt =
          w.timeline.find(
            event =>
              event.owner?.kind === created.owner.kind &&
              event.owner.id === created.owner.id &&
              blockOf(event.before) === undefined &&
              blockOf(event.after) !== undefined
          )?.step ?? created.settleStep
        const removedSince = w.timeline.some(
          event =>
            event.agent === save.agent &&
            event.owner?.kind !== 'switch' &&
            event.owner?.kind !== 'card' &&
            event.owner?.kind !== 'save' &&
            event.step > appliedAt &&
            event.step < arrived &&
            blockOf(event.before) !== undefined &&
            blockOf(event.after) === undefined
        )
        if (removedSince) count(w.stats, 'checks', 'S12removedSince')
        else flag(w, 'S12', `${what}: it was stored`)
      }
    }
  }
}

/**
 * S13 (spec §7 PR B A4), what an older CRD does to an approval write:
 * - with strict field validation, no approval write stores a block that lacks
 *   a field the request sent: on a CRD without that field it stores nothing;
 * - without it, a switch run whose PUT was answered with an empty
 *   `spec.approval` fails with `EMPTY_SETTINGS_STORED_MESSAGE`, offers no
 *   command, does not say that Manual may have been saved, and sends nothing
 *   more; no other run says so (S13emptyShown);
 * - no switch run removes `spec.approval`, empty or not.
 */
function checkS13(w: World): void {
  const schema = loadHostCrdApprovalSchema(w.crd)
  // S13strict: strict field validation is control-api's (B0), and here the
  // fake's model of it (fakeControlApi `undeclaredApprovalPaths`). No
  // control-ui change can make this clause fail; only a change of the fake's
  // strict model can. It pins that the suite's older-CRD runs refuse.
  if (!w.ignoresStrict) {
    for (const entry of w.fake.log) {
      const owner = w.owners.get(entry.seq)
      if (entry.kind !== 'write' || !owner || owner.kind === 'legacy') continue
      const sent = blockOf({ spec: sentSpec(entry) })
      if (!sent || sameJson(pruneApprovalBlock(sent, schema), sent)) continue
      count(w.stats, 'checks', 'S13')
      count(w.stats, 'checks', 'S13strict')
      if (entry.applied) {
        flag(
          w,
          'S13',
          `${owner.kind} #${owner.id}'s PUT #${entry.seq} sent a field the CRD lacks and was stored`
        )
      }
    }
  }
  for (const record of w.switches) {
    const { outcome } = record
    if (!outcome) continue
    for (const event of w.timeline) {
      if (event.owner?.kind !== 'switch' || event.owner.id !== record.id) continue
      count(w.stats, 'checks', 'S13')
      if (blockOf(event.before) !== undefined && blockOf(event.after) === undefined) {
        flag(w, 'S13', `switch #${record.id}'s PUT #${event.entry?.seq} removed spec.approval`)
      }
    }
    const says = outcome.kind === 'failed' && outcome.message === EMPTY_SETTINGS_STORED_MESSAGE
    const answer = switchEmptyAnswer(w, record)
    if (!answer) {
      if (says) {
        flag(
          w,
          'S13emptyShown',
          `switch #${record.id} says the agent has empty settings, and no PUT of it stored {}`
        )
      }
      continue
    }
    const more = w.fake.log.find(entry => {
      const tag = w.owners.get(entry.seq)
      return tag?.kind === 'switch' && tag.id === record.id && entry.seq > answer.seq
    })
    if (more) {
      flag(
        w,
        'S13emptyShown',
        `switch #${record.id} stored {} with PUT #${answer.seq}, then sent ${more.method} #${more.seq}`
      )
    }
    if (!says || outcome.fallback !== null || outcome.mayHaveSaved) {
      flag(
        w,
        'S13emptyShown',
        `switch #${record.id} stored {}, and ended ${JSON.stringify(outcome).slice(0, 200)}`
      )
    } else if (record.shown) {
      count(w.stats, 'checks', 'S13emptyShown')
    }
  }
}

/**
 * The card's events read off the history (spec §7 PR B A2): F3 a switch write
 * (this tab's, or another admin's write of Manual) between a card save's read
 * and its PUT; F4 a switch write between the
 * card's base and its save's read, from a base other than Manual; F5a and F5b
 * from a base of Manual, the ceiling raised and a switch bringing it back, or
 * a switch run that found Manual; F6 another writer's change of a card
 * setting since the base; F9 the same between Save and the save's read.
 */
function countCardEvents(w: World): void {
  const cardChange = (event: StoreEvent) =>
    cardDifferences(
      cardSettingsOfBlock(blockOf(event.before)),
      cardSettingsOfBlock(blockOf(event.after))
    ).length > 0
  for (const save of w.cardSaves) {
    const first = ownedReads(w, { kind: 'card', id: save.id })[0]
    const readStep = first ? (w.arrivedAt.get(first.seq) ?? save.startStep) : save.startStep
    const since = w.timeline.filter(
      event =>
        event.agent === save.agent && event.step > save.press.base.step && event.step < readStep
    )
    const baseManual = manualEverywhere({ spec: { approval: save.press.base.block } })
    const switchWrites = since.filter(event => event.owner?.kind === 'switch')
    if (!baseManual && switchWrites.length > 0) count(w.stats, 'events', 'F4')
    if (
      baseManual &&
      since.some(event => !manualEverywhere(event.after)) &&
      switchWrites.some(event => manualEverywhere(event.after))
    ) {
      count(w.stats, 'events', 'F5a')
    }
    const foundManual = w.switches.some(record => {
      if (record.agent !== save.agent || record.outcome?.kind !== 'already') return false
      const point = switchPoint(w, record)
      return (
        point?.read !== undefined &&
        point.read.seq > save.press.base.logLen &&
        point.step < readStep
      )
    })
    if (baseManual && foundManual) count(w.stats, 'events', 'F5b')
    if (since.some(event => event.kind === 'external' && cardChange(event))) {
      count(w.stats, 'events', 'F6')
    }
    if (
      w.timeline.some(
        event =>
          event.agent === save.agent &&
          event.kind === 'external' &&
          event.step > save.press.pressStep &&
          event.step < readStep &&
          cardChange(event)
      )
    ) {
      count(w.stats, 'events', 'F9')
    }
    for (const put of cardPuts(w, save)) {
      const read = freshReadOf(w, { kind: 'card', id: save.id }, put)
      const from = read ? w.arrivedAt.get(read.seq) : undefined
      const to = w.appliedAt.get(put.seq)
      if (from === undefined || to === undefined) continue
      // A switch of this browser tab, or another admin's write of Manual.
      const between = w.timeline.some(
        event =>
          event.agent === save.agent &&
          (event.owner?.kind === 'switch' ||
            (event.kind === 'external' &&
              !manualEverywhere(event.before) &&
              manualEverywhere(event.after))) &&
          event.step > from &&
          event.step < to
      )
      if (between) count(w.stats, 'events', 'F3')
    }
  }
}

function checkAtRest(w: World): void {
  countHistoryEvents(w)
  // L4 at rest: every run's outcome was shown, in its tab or by its toast.
  for (const record of w.switches) {
    count(w.stats, 'checks', 'L4rest')
    if (!record.shown) flag(w, 'L4', `switch #${record.id} ended and was never shown`)
  }
  checkS1(w)
  checkS2(w)
  checkS2card(w)
  checkS3(w)
  checkS3card(w)
  checkS4(w)
  checkS4card(w)
  checkS14(w)
  checkCardBaseSwitchRead(w)
  countLegacyRefusals(w)
  checkS7(w)
  checkS7card(w)
  checkS8(w)
  checkS10(w)
  checkS12(w)
  checkS13(w)
  checkGroups(w, true)
  checkL2(w)
  checkL3(w)
  raise(w)
}

// ── Commands ────────────────────────────────────────────────────────────────

abstract class Command implements fc.AsyncCommand<Model, World> {
  check(): boolean {
    return true
  }
  abstract perform(w: World): Promise<void>
  async run(_model: Model, w: World): Promise<void> {
    if (process.env.APPROVAL_MODEL_DEBUG) console.info(`[${w.step}] ${this.toString()}`)
    await this.perform(w)
  }
  abstract toString(): string
}

/** Releases `times` scheduled points, one per step. */
class Step extends Command {
  constructor(readonly times: number) {
    super()
  }
  async perform(w: World) {
    for (let index = 0; index < this.times; index += 1) await step(w)
  }
  toString() {
    return `Step(${this.times})`
  }
}

/** Releases points until the next save or switch ends (at most `max`): the admin waits for it. */
class UntilSettled extends Command {
  constructor(readonly max: number) {
    super()
  }
  async perform(w: World) {
    const ended = () =>
      w.saves.filter(save => save.outcome).length + w.switches.filter(item => item.outcome).length
    const before = ended()
    await stepUntil(w, () => ended() > before, this.max)
  }
  toString() {
    return `UntilSettled(${this.max})`
  }
}

/** Moves the virtual clock: request timeouts, the switch's backoff and its 20 s budget. */
class AdvanceClock extends Command {
  constructor(readonly ms: number) {
    super()
  }
  async perform(w: World) {
    // The drain moves the clock only to the next timer; this command can jump
    // past a run's budget, so L3 holds no run this command moved.
    for (const record of w.switches) if (!record.outcome) record.clockMoved = true
    await advanceClock(w, this.ms)
  }
  toString() {
    return `AdvanceClock(${this.ms})`
  }
}

async function interact(w: World, fn: () => void): Promise<void> {
  w.step += 1
  await inAct(w, fn)
  afterCommand(w)
}

/** Releases scheduled points until `ready` holds, at most `max`: the admin waits for the page. */
async function stepUntil(w: World, ready: () => boolean, max: number): Promise<boolean> {
  for (let index = 0; index < max && !ready(); index += 1) {
    if (w.scheduler.count() === 0) break
    await step(w)
  }
  return ready()
}

/** Goes to the Approvals tab of the agent shown, remounting the page as the shipped build does. */
async function ensureApprovals(w: World): Promise<void> {
  if (!onApprovals(w)) await remount(w, w.instance.agent, APPROVALS_SLUG)
}

/** The section, ready for an edit: loaded, in either view, with no dialog open. */
function editable(): HTMLElement | null {
  const section = perToolSection()
  if (!section || dialogOpen()) return null
  return editing(section) || button(section, 'Edit Per-tool overrides') !== null ? section : null
}

/**
 * Edit if needed, then the rows. S2's base is what the rows showed when the
 * session turned dirty, by the oracle's own reader: §6.4's section takes new
 * data as its base while clean, so the base freezes at the first change that
 * leaves the draft off it.
 */
async function editRows(w: World, changes: ReadonlyArray<[number, RowState]>): Promise<void> {
  const view = currentView(w)
  const section = editable()
  if (!view || !section) return
  const edit = button(section, 'Edit Per-tool overrides')
  if (edit) {
    await interact(w, () => fireEvent.click(edit))
    view.dirty = false
    // A new edit session: its base is taken at its first change.
    view.base = null
  }
  for (const [slot, state] of changes) {
    const current = perToolSection()
    if (!current || !editing(current) || dialogOpen()) return
    const name = NATIVE[view.agent][slot % NATIVE[view.agent].length]
    const select = current.querySelector<HTMLSelectElement>(`#approval-${name}`)
    if (!select || select.disabled) return
    const capture = {
      tools: shownRows(current),
      inherited: inheritingShown(tabRoot() as HTMLElement),
      logLen: w.fake.log.length,
    }
    // Rows set back to the base leave the session clean. The base this
    // session took is kept while the rows equal its tools, rather than one
    // built from these rows and the banner: the banner may already show a
    // newer load that the editing section did not take. A clean section does
    // take a newer load as its base, though, so after a clean newer load with
    // the same tools the kept base is older than the section's. Their tools
    // are equal, and S1 and S2 read only the tools; the counts (S2's
    // non-vacuity, E15) and example 18's pin read the kept base's other fields.
    const kept =
      !view.dirty && view.base !== null && sameTools(view.base.tools, capture.tools)
        ? view.base
        : null
    const base = view.dirty && view.base ? view.base.tools : capture.tools
    await interact(w, () => fireEvent.change(select, { target: { value: state } }))
    const after = perToolSection()
    if (!after) return
    const dirtyNow = !sameTools(shownRows(after), base)
    if (!view.dirty && dirtyNow) {
      view.base = kept ?? { ...capture, source: baseSource(w, view.agent, capture) }
    }
    view.dirty = dirtyNow
  }
}

/** The logged answer the section's base came from (spec A6: S2's base is a logged read or write response). */
function baseSource(
  w: World,
  agent: Agent,
  capture: { tools: Tools; inherited: boolean }
): number | 'seed' {
  const matches = (host: unknown) =>
    (blockOf(host) === undefined) === capture.inherited &&
    sameTools(effectiveTools(host), capture.tools)
  for (let index = w.fake.log.length - 1; index >= 0; index -= 1) {
    const entry = w.fake.log[index]
    if (agentOfPath(entry.path) !== agent || !entry.delivered || entry.response?.status !== 200) {
      continue
    }
    const host = entry.kind === 'read' ? hostOfRead(entry) : (entry.response.body as HostObject)
    if (host && matches(host)) return entry.seq
  }
  if (matches(w.seeds[agent])) return 'seed'
  throw harnessError(
    `the ${agent} section's base ${JSON.stringify(capture)} matches no logged answer`
  )
}

/** Handles the first-save dialog a press opened: picks the policy and saves. */
async function answerFirstSave(w: World, press: Press, policy: FirstSavePolicy): Promise<void> {
  const dialog = dialogNamed('dialog', FIRST_SAVE_DIALOG_TITLE)
  if (!dialog) return
  fireEvent.change(within(dialog).getByLabelText(FIRST_SAVE_POLICY_LABEL), {
    target: { value: policy },
  })
  const save = button(dialog, 'Save')
  if (!save) throw harnessError('the first-save dialog has no Save')
  // The answer stays on the press: a loosening dialog that follows confirms it.
  press.firstSavePolicy = policy
  w.press = press
  try {
    await interact(w, () => fireEvent.click(save))
  } finally {
    w.press = null
  }
}

function rememberDialog(w: World, press: Press): void {
  const view = w.views.get(press.viewId)
  if (view && toolsDialog()) {
    view.dialog = press
  }
}

/** Save, once or twice in one tick (E11), then the first-save dialog's policy. */
async function pressSave(w: World, policy: FirstSavePolicy, double: boolean): Promise<void> {
  const view = currentView(w)
  const section = perToolSection()
  if (!view || !section || dialogOpen()) return
  const save = button(section, 'Save')
  if (!usable(save)) return
  const press: Press = {
    viewId: view.id,
    draft: shownRows(section),
    base: view.base,
    labels: null,
  }
  if (double) count(w.stats, 'events', 'E11')
  const before = w.saves.length
  w.press = press
  try {
    await interact(w, () => {
      fireEvent.click(save)
      if (double) fireEvent.click(save)
    })
  } finally {
    w.press = null
  }
  if (w.saves.length - before > 1) throw violation('C2', 'one press of Save started two saves')
  await answerFirstSave(w, press, policy)
  rememberDialog(w, press)
}

/** The loosening dialog's Save: the labels it lists are the ones this save confirms (S7). */
async function confirmDialog(w: World): Promise<void> {
  const view = currentView(w)
  const dialog = toolsDialog()
  if (!view || !dialog || !view.dialog) return
  const labels = Array.from(dialog.querySelectorAll<HTMLElement>('[data-loosening-item]')).map(
    node => node.dataset.looseningItem ?? ''
  )
  const confirm = button(dialog, LOOSENING_CONFIRM_LABEL)
  if (!confirm) throw harnessError('the loosening dialog has no confirm button')
  w.press = { ...view.dialog, labels }
  try {
    await interact(w, () => fireEvent.click(confirm))
  } finally {
    w.press = null
  }
}

/** E1 (the edit before it). */
class EditTools extends Command {
  constructor(readonly changes: Array<[number, RowState]>) {
    super()
  }
  async perform(w: World) {
    await editRows(w, this.changes)
  }
  toString() {
    return `EditTools(${JSON.stringify(this.changes)})`
  }
}

/** E1 / E11: Save, once or twice in one tick. */
class PressSave extends Command {
  constructor(
    readonly policy: FirstSavePolicy,
    readonly double: boolean
  ) {
    super()
  }
  async perform(w: World) {
    await pressSave(w, this.policy, this.double)
  }
  toString() {
    return `PressSave(${this.policy}, ${this.double})`
  }
}

/**
 * E1 whole: to the Approvals tab, wait for the section, edit, wait for Save,
 * press it, answer the first-save dialog, and confirm a loosening dialog now
 * or leave it open for a later `ConfirmDialog` (E20).
 */
class SaveDraft extends Command {
  constructor(
    readonly changes: Array<[number, RowState]>,
    readonly policy: FirstSavePolicy,
    readonly confirmNow: boolean,
    readonly double: boolean
  ) {
    super()
  }
  async perform(w: World) {
    await ensureApprovals(w)
    if (!(await stepUntil(w, () => editable() !== null, 12))) return
    await editRows(w, this.changes)
    const saveReady = () => {
      const section = perToolSection()
      return section !== null && !dialogOpen() && usable(button(section, 'Save'))
    }
    if (!(await stepUntil(w, saveReady, 8))) return
    await pressSave(w, this.policy, this.double)
    if (this.confirmNow) await confirmDialog(w)
  }
  toString() {
    return `SaveDraft(${JSON.stringify(this.changes)}, ${this.policy}, ${this.confirmNow}, ${this.double})`
  }
}

/** The loosening dialog's Save. */
class ConfirmDialog extends Command {
  async perform(w: World) {
    await confirmDialog(w)
  }
  toString() {
    return 'ConfirmDialog'
  }
}

class BackOut extends Command {
  async perform(w: World) {
    const loosening = toolsDialog()
    const first = dialogNamed('dialog', FIRST_SAVE_DIALOG_TITLE)
    const back = loosening
      ? button(loosening, LOOSENING_CANCEL_LABEL)
      : first
        ? button(first, 'Cancel')
        : null
    if (back) await interact(w, () => fireEvent.click(back))
  }
  toString() {
    return 'BackOut'
  }
}

/** E3. */
class PressCancel extends Command {
  async perform(w: World) {
    const section = perToolSection()
    if (!section || dialogOpen()) return
    const cancel = button(section, 'Cancel')
    if (!usable(cancel)) return
    count(w.stats, 'events', 'E3')
    await interact(w, () => fireEvent.click(cancel))
  }
  toString() {
    return 'PressCancel'
  }
}

/** The tab's load Retry, or the section's Retry after an error (a new save). */
class PressRetry extends Command {
  constructor(readonly policy: FirstSavePolicy) {
    super()
  }
  async perform(w: World) {
    const view = currentView(w)
    const root = tabRoot()
    if (!view || !root || dialogOpen()) return
    const banner = root.querySelector<HTMLElement>('.cu-host-approvals-tab__error')
    const loadRetry = banner ? button(banner, 'Retry') : null
    if (usable(loadRetry)) {
      await interact(w, () => fireEvent.click(loadRetry))
      return
    }
    const section = perToolSection()
    const message = section ? sectionMessage(section) : null
    const saveRetry = message ? button(message, 'Retry') : null
    if (!section || !usable(saveRetry)) return
    const press: Press = {
      viewId: view.id,
      draft: shownRows(section),
      base: view.base,
      labels: null,
    }
    w.press = press
    try {
      await interact(w, () => fireEvent.click(saveRetry))
    } finally {
      w.press = null
    }
    await answerFirstSave(w, press, this.policy)
    rememberDialog(w, press)
  }
  toString() {
    return `PressRetry(${this.policy})`
  }
}

/** E2 / E19: Set to Manual now, once or twice in one tick; it needs no loaded data. */
class SetToManual extends Command {
  constructor(readonly double: boolean) {
    super()
  }
  async perform(w: World) {
    await ensureApprovals(w)
    const root = tabRoot()
    if (!root) return
    const press = button(root, /^(Set to Manual now|Setting Manual…)$/)
    if (!press) return
    if (isSettingManual(w.instance.agent) || this.double) count(w.stats, 'events', 'E19')
    const before = w.switches.length
    await interact(w, () => {
      fireEvent.click(press)
      if (this.double) fireEvent.click(press)
    })
    if (w.switches.length - before > 1) {
      throw violation('C2', 'one press of Set to Manual now started two runs')
    }
  }
  toString() {
    return `SetToManual(${this.double})`
  }
}

/** L3: the next `times` versioned PUTs of the agent shown meet a conflict, then Set to Manual now. */
class SwitchThroughConflicts extends Command {
  constructor(readonly times: number) {
    super()
  }
  async perform(w: World) {
    await ensureApprovals(w)
    w.conflicts[w.instance.agent] = this.times
    await new SetToManual(false).perform(w)
  }
  toString() {
    return `SwitchThroughConflicts(${this.times})`
  }
}

type ExternalChange =
  | { kind: 'tools'; slot: number; value: boolean | null }
  | { kind: 'ceiling'; value: 'manual' | 'auto' | 'allow_all' | null }
  | { kind: 'policy'; value: 'channel_users' | 'cli_only' | 'designated_approvers' | null }
  | { kind: 'approvers'; take: number }
  | { kind: 'channelSwitch'; value: boolean }
  | { kind: 'judge'; value: string | null }
  | { kind: 'create' }
  | { kind: 'remove' }
  | { kind: 'spec' }

function setLeaf(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value === null) delete target[key]
  else target[key] = value
}

/** E4, E4x, E5, E15, E21: another writer (an admin, kubectl, a manifest apply). */
class External extends Command {
  constructor(
    readonly agent: Agent,
    readonly change: ExternalChange
  ) {
    super()
  }
  async perform(w: World) {
    const { agent, change } = this
    const before = w.fake.stored(agent)
    const hadBlock = isRecord(before.spec.approval)
    let intended: Record<string, unknown> = {}
    w.fake.writeExternal(agent, spec => {
      mutate(spec)
      intended = clone(spec)
    })
    function mutate(spec: Record<string, unknown>): void {
      if (change.kind === 'spec') {
        spec.contextRef = `ctx-${w.timeline.length + 1}`
        return
      }
      if (change.kind === 'remove') {
        delete spec.approval
        return
      }
      const block = isRecord(spec.approval) ? spec.approval : {}
      spec.approval = block
      if (change.kind === 'create') {
        block.channels = { telegram: { approvers: [APPROVERS[agent][0]] } }
        return
      }
      if (change.kind === 'tools') {
        const tools = isRecord(block.tools) ? block.tools : {}
        const names = [...NATIVE[agent], PROBE[agent]]
        setLeaf(tools, names[change.slot % names.length], change.value)
        block.tools = tools
      } else if (change.kind === 'ceiling') {
        setLeaf(block, 'modeCeiling', change.value)
      } else if (change.kind === 'policy') {
        setLeaf(block, 'defaultPolicy', change.value)
      } else if (change.kind === 'approvers') {
        block.channels = {
          ...(isRecord(block.channels) ? block.channels : {}),
          telegram: { approvers: APPROVERS[agent].slice(0, 1 + (change.take % 2)) },
        }
      } else if (change.kind === 'channelSwitch') {
        const channels = isRecord(block.channels) ? block.channels : {}
        channels.slack = {
          ...(isRecord(channels.slack) ? channels.slack : {}),
          allowModeChange: change.value,
        }
        block.channels = channels
      } else {
        setLeaf(block, 'shellClassifierModel', change.value)
      }
    }
    w.step += 1
    observeStores(w, 'external')
    // E7: the CRD pruned a leaf the writer set.
    const sent = blockOf({ spec: intended })
    if (sent && !sameJson(pruneApprovalBlock(sent, loadHostCrdApprovalSchema(w.crd)), sent)) {
      count(w.stats, 'events', 'E7')
    }
    const after = w.fake.stored(agent)
    const hasBlock = isRecord(after.spec.approval)
    const tools = !sameTools(effectiveTools(before), effectiveTools(after))
    if (hadBlock !== hasBlock) {
      count(w.stats, 'events', 'blockCreatedOrRemoved')
      // E15 proper: an edit on this agent is under way, its base taken from
      // the block as it was (a first save, or one whose block disappears).
      const editing = [...w.views.values()].some(
        view => view.agent === agent && view.base !== null && view.base.inherited !== hasBlock
      )
      if (editing || w.saves.some(save => save.agent === agent && !save.outcome)) {
        count(w.stats, 'events', 'E15')
      }
    }
    if (tools) count(w.stats, 'events', 'E4')
    if (!sameJson(blockOf(before), blockOf(after)) && !tools) count(w.stats, 'events', 'E4x')
    if (change.kind === 'spec') count(w.stats, 'events', 'E5')
    const raised = !manualEverywhere(after) && manualEverywhere(before)
    if (
      raised &&
      w.switches.some(
        record => record.agent === agent && record.outcome && record.outcome.kind !== 'failed'
      )
    ) {
      count(w.stats, 'events', 'E21')
    }
    // E20: between a per-tool dialog (open, or confirmed and saving) and the write.
    if (
      ceilingKeyOf(before) !== ceilingKeyOf(after) &&
      (toolsDialog() !== null || w.saves.some(save => save.agent === agent && !save.outcome))
    ) {
      count(w.stats, 'events', 'E20')
    }
    await interact(w, () => undefined)
  }
  toString() {
    return `External(${this.agent}, ${JSON.stringify(this.change)})`
  }
}

/** E6: a status write, a wake annotation, or another writer's post-write patch. */
class Bump extends Command {
  constructor(
    readonly agent: Agent,
    readonly kind: 'status' | 'annotation' | 'post-write'
  ) {
    super()
  }
  async perform(w: World) {
    w.fake.bumpVersion(this.agent, this.kind)
    count(w.stats, 'events', 'E6')
    await interact(w, () => undefined)
  }
  toString() {
    return `Bump(${this.agent}, ${this.kind})`
  }
}

/** E6, timed: the next `times` versioned PUTs of the agent each meet a status write just before they apply. */
class ArmConflicts extends Command {
  constructor(
    readonly agent: Agent,
    readonly times: number
  ) {
    super()
  }
  async perform(w: World) {
    w.conflicts[this.agent] = this.times
  }
  toString() {
    return `ArmConflicts(${this.agent}, ${this.times})`
  }
}

const FAULT_ROUTE: Readonly<Record<FaultTarget, { method: string; suffix: string }>> = {
  put: { method: 'PUT', suffix: '' },
  read: { method: 'GET', suffix: '' },
  load: { method: 'GET', suffix: '/detail' },
}

/** E13, E14, E17: the next request of a kind gets a fault. */
class ArmFault extends Command {
  constructor(
    readonly agent: Agent,
    readonly target: FaultTarget,
    readonly kind: FaultKind
  ) {
    super()
  }
  async perform(w: World) {
    const { method, suffix } = FAULT_ROUTE[this.target]
    const path = `/api/v1/admin/hosts/${this.agent}${suffix}`
    // One armed hold per route: the fake refuses two that match one request.
    if (
      w.faults.some(
        fault => fault.method === method && fault.path === path && fault.entrySeq === undefined
      )
    )
      return
    const fault: Fault = {
      agent: this.agent,
      target: this.target,
      kind: this.kind,
      method,
      path,
      hold: w.fake.hold({ method, path }),
      applyHeld: false,
      appliedLate: false,
    }
    w.faults.push(fault)
    void fault.hold.arrived
      .then(() => strike(w, fault))
      .catch((error: unknown) => {
        // Raised by the next step's checks, which name it, rather than lost
        // as an unhandled rejection.
        flag(w, 'harness', String(error))
      })
  }
  toString() {
    return `ArmFault(${this.agent}, ${this.target}, ${this.kind})`
  }
}

/** The fault, when its request arrives. A hang only on a protocol's request, which its own clock ends. */
function strike(w: World, fault: Fault): void {
  const entry = w.fake.log.find(item => item.seq === fault.entrySeq)
  if (!entry) throw harnessError(`a hold on ${fault.method} ${fault.path} struck no logged request`)
  const owner = w.owners.get(entry.seq)
  const protocol = owner?.kind === 'save' || owner?.kind === 'switch' || owner?.kind === 'card'
  const { hold } = fault
  switch (fault.kind) {
    case 'drop':
      hold.dropResponse()
      break
    case 'applied-504':
    case 'applied-502':
      hold.applyNow()
      if (fault.kind === 'applied-504') hold.respondWith(PROXY_504.status, PROXY_504.body)
      else hold.respondWith(PROXY_502.status, PROXY_502.body)
      break
    case 'unapplied-504':
      fault.applyHeld = entry.kind === 'write'
      hold.respondWith(PROXY_504.status, PROXY_504.body)
      break
    case 'hang':
      if (protocol) {
        fault.applyHeld = entry.kind === 'write'
        hold.hang()
      } else {
        hold.dropResponse()
      }
      break
    case '403':
      hold.respondWith(SERVER_403.status, SERVER_403.body)
      break
    case '422':
      hold.respondWith(SERVER_422.status, SERVER_422.body)
      break
    case '500':
      hold.respondWith(SERVER_500.status, SERVER_500.body)
      break
    case '502':
      hold.respondWith(PROXY_502.status, PROXY_502.body)
      break
    case '504':
      hold.respondWith(PROXY_504.status, PROXY_504.body)
      break
    case '429':
      // No producer answers 429 on these routes (no rate limiter is mounted):
      // the status alone, with no body, as the client reads one.
      hold.respondWith(429, undefined)
      break
    case 'hold':
      // Waits before its apply until ReleaseHold delivers it, or ApplyLate
      // applies it after the client gave up.
      fault.applyHeld = entry.kind === 'write'
      break
  }
  if (entry.kind === 'write') {
    // E13 is a PUT with no answer or a 5xx; a 403 or 422 is a refusal.
    const refusal = fault.kind === '403' || fault.kind === '422'
    const kind = fault.kind === 'hold' ? 'putHeld' : refusal ? 'putRefusal' : 'E13'
    count(w.stats, 'events', kind)
    // F10: the same for a card PUT.
    if (owner?.kind === 'card' && kind === 'E13') count(w.stats, 'events', 'F10')
  } else if (isDetailPath(entry.path)) {
    count(w.stats, 'events', 'loadFault')
  }
}

/** E22: control-api applies a write the browser gave up on. */
class ApplyLate extends Command {
  async perform(w: World) {
    const fault = w.faults.find(item => item.applyHeld && !item.appliedLate)
    if (!fault) return
    fault.appliedLate = true
    const entry = w.fake.log.find(item => item.seq === fault.entrySeq)
    if (entry && !entry.applied) count(w.stats, 'events', 'E22')
    // F13: a card PUT the browser abandoned.
    if (entry && !entry.applied && w.owners.get(entry.seq)?.kind === 'card') {
      count(w.stats, 'events', 'F13')
    }
    fault.hold.applyNow()
    await interact(w, () => undefined)
  }
  toString() {
    return 'ApplyLate'
  }
}

/** Lets a held PUT go: control-api applies it and answers (F23 when a switch read meanwhile). */
class ReleaseHold extends Command {
  async perform(w: World) {
    const fault = w.faults.find(
      item => item.kind === 'hold' && item.entrySeq !== undefined && !item.appliedLate
    )
    if (!fault) return
    fault.appliedLate = true
    fault.hold.deliverNow()
    await interact(w, () => undefined)
  }
  toString() {
    return 'ReleaseHold'
  }
}

/**
 * "Set to Manual now" in a second Approvals tab of the agent in this browser
 * tab (spec U2's second instance): the same module-level run, and the
 * Host-changed notice that tab fires when its run settles, which loads this
 * tab again. That tab shows the outcome itself, so it owes no toast here, and
 * its outcome is not this instance's: it moves no card base (F3, F4, F5a, F5b).
 *
 * Its limits: no component is rendered for that tab, so nothing of its own
 * screen is checked (result, toast, card), and it shares this document's
 * module state (the running-switch map, the run counts, the versions of the
 * raising card PUTs), as a second instance in the same browser tab does. It is not a
 * second browser tab: those have separate module state, and F16 and E25
 * stay out of the model.
 */
class SwitchElsewhere extends Command {
  constructor(readonly agent: Agent) {
    super()
  }
  async perform(w: World) {
    if (isSettingManual(this.agent)) return
    const agent = this.agent
    w.elsewhere = true
    try {
      await interact(w, () => {
        void setManualNow(agent).then(
          () => notifyHostChanged(agent),
          (error: unknown) => {
            // The run turns every failure into an outcome; a throw is a bug,
            // which the next step's checks name.
            flag(w, 'harness', `a switch elsewhere threw: ${String(error)}`)
          }
        )
      })
    } finally {
      w.elsewhere = false
    }
  }
  toString() {
    return `SwitchElsewhere(${this.agent})`
  }
}

function inFlight(w: World, agent?: Agent): boolean {
  return (
    w.saves.some(save => !save.outcome && (agent === undefined || save.agent === agent)) ||
    w.switches.some(record => !record.outcome && (agent === undefined || record.agent === agent))
  )
}

/** The step a logged request was sent in: the tagged `fetch` records it for every request. */
function sentStep(w: World, entry: FakeLogEntry): number {
  const step = w.sentAt.get(entry.seq)
  if (step === undefined) throw harnessError(`request #${entry.seq} was logged with no send step`)
  return step
}

async function remount(w: World, agent: Agent, tab: TabSlug): Promise<void> {
  if (onApprovals(w)) count(w.stats, 'events', 'E8')
  if (inFlight(w)) count(w.stats, 'events', 'E9')
  await interact(w, () => {
    const link = Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]')).find(
      node => (node.textContent ?? '').trim() === TAB_LABEL[tab]
    )
    if (link && agent === w.instance.agent) fireEvent.click(link)
    w.page.remount({ name: agent, tab })
    w.instanceSeq += 1
    w.instance = { id: w.instanceSeq, agent, tab, viewId: null, mountStep: w.step }
    openView(w)
  })
}

/** E8: a header tab (the shipped build remounts the page). */
class Navigate extends Command {
  constructor(readonly tab: TabSlug) {
    super()
  }
  async perform(w: World) {
    await remount(w, w.instance.agent, this.tab)
  }
  toString() {
    return `Navigate(${this.tab})`
  }
}

/** E9: another agent; remounted as the shipped build does, or kept (harness only). */
class SwitchAgent extends Command {
  constructor(readonly kept: boolean) {
    super()
  }
  async perform(w: World) {
    const next = OTHER[w.instance.agent]
    if (!this.kept) {
      await remount(w, next, w.instance.tab)
      return
    }
    if (inFlight(w)) count(w.stats, 'events', 'E9')
    await interact(w, () => {
      w.page.rerenderKept({ name: next })
      w.instance.agent = next
      openView(w)
    })
  }
  toString() {
    return `SwitchAgent(${this.kept ? 'kept' : 'remount'})`
  }
}

/** E16: an Overview, Model or guardrails save: to its tab, wait for its control, press. */
class OlderSave extends Command {
  constructor(readonly kind: OlderKind) {
    super()
  }
  async perform(w: World) {
    const tab: TabSlug =
      this.kind === 'overview' ? 'overview' : this.kind === 'model' ? 'model' : 'advanced'
    if (w.instance.tab !== tab) await remount(w, w.instance.agent, tab)
    const agent = w.instance.agent
    if (this.kind === 'overview') {
      const edit = () => button(document, 'Edit agent name')
      if (!(await stepUntil(w, () => usable(edit()), 12))) return
      await interact(w, () => fireEvent.click(edit() as HTMLElement))
      const input = document.getElementById('host-display-name')
      if (!input) return
      w.renames += 1
      await interact(w, () =>
        fireEvent.change(input, { target: { value: `${agent} renamed ${w.renames}` } })
      )
      const save = button(document, 'Save agent name')
      if (!usable(save)) return
      await interact(w, () => fireEvent.click(save))
    } else if (this.kind === 'model') {
      const edit = () => button(document, 'Edit')
      if (!(await stepUntil(w, () => usable(edit()), 12))) return
      await interact(w, () => fireEvent.click(edit() as HTMLElement))
      const dialog = dialogNamed('dialog', 'Edit model & credentials')
      const save = dialog ? button(dialog, 'Save') : null
      if (!usable(save)) return
      await interact(w, () => fireEvent.click(save))
    } else {
      const actions = () => button(document, 'Actions for sample-hook')
      if (!(await stepUntil(w, () => usable(actions()), 12))) return
      await interact(w, () => fireEvent.click(actions() as HTMLElement))
      const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
        node => (node.textContent ?? '').trim() === 'Remove from Pre-call'
      )
      if (!item) return
      await interact(w, () => fireEvent.click(item))
      const remove = button(document, 'Remove')
      if (!usable(remove)) return
      await interact(w, () => fireEvent.click(remove))
    }
    count(w.stats, 'events', 'olderSavePress')
  }
  toString() {
    return `OlderSave(${this.kind})`
  }
}

/** E8 / E19: the same agent and tab in a new page instance (a remount). */
class Remount extends Command {
  async perform(w: World) {
    await remount(w, w.instance.agent, w.instance.tab)
  }
  toString() {
    return 'Remount'
  }
}

/** E23: a tab still on pre-PR A code PUTs its stale read's block with new tools and no version. */
class LegacyPut extends Command {
  constructor(
    readonly agent: Agent,
    readonly pick: number,
    readonly tools: Array<[number, boolean]>
  ) {
    super()
  }
  async perform(w: World) {
    const reads = w.fake.log
      .filter(entry => entry.kind === 'read' && agentOfPath(entry.path) === this.agent)
      .map(hostOfRead)
      .filter((host): host is HostObject => host !== undefined)
    const source = reads.length > 0 ? reads[this.pick % reads.length] : w.seeds[this.agent]
    const spec = clone(source.spec)
    const tools: Record<string, boolean> = {}
    for (const [slot, value] of this.tools)
      tools[NATIVE[this.agent][slot % NATIVE[this.agent].length]] = value
    spec.approval = { ...(isRecord(spec.approval) ? spec.approval : {}), tools }
    w.legacyCount += 1
    count(w.stats, 'events', 'E23')
    const id = w.legacyCount
    await interact(w, () => {
      void requestOwner.run({ kind: 'legacy', id }, () =>
        apiSend('PUT', `/api/v1/admin/hosts/${this.agent}`, { spec }).catch(() => {
          // The pre-PR A tab's own outcome is not under test: the fake's log
          // keeps control-api's answer, which S4 and the version rule read.
          return undefined
        })
      )
    })
  }
  toString() {
    return `LegacyPut(${this.agent}, ${this.pick}, ${JSON.stringify(this.tools)})`
  }
}

// ── The card's commands (spec §6.2 edit view, §6.6 dialog, §6.9 save) ──────

type CardChange =
  | { kind: 'mode'; mode: HighestMode }
  | { kind: 'switch'; channel: MessagingChannel; on: boolean }
  | { kind: 'policy'; policy: CardPolicyChoice }
  | { kind: 'listed'; channel: MessagingChannel; take: number }
  | { kind: 'unblock'; channel: MessagingChannel }

/** The listed people the suite types for an agent: its own IDs only (S5 reads the other's). */
function listedPool(agent: Agent, take: number): string[] {
  const pool = [...APPROVERS[agent], `${agent}-7003`]
  return [[], [pool[0]], [pool[0], pool[1]], [pool[1], pool[2]]][take % 4]
}

/**
 * The answer the clean edit view shows, by the oracle's reader (spec A6): of
 * the answers this view could have shown (spec A4: its own delivered loads, and
 * the answers this instance's own writes seeded the settings group with; never
 * another instance's answer, or another save's fresh read), the one whose
 * values `form` holds, of the highest generation, the latest among equals. The
 * display state never seeds the settings group from a lower generation, so the
 * card's own base is never newer than this one.
 */
function shownAnswer(
  w: World,
  view: View,
  form: CardForm
): { host: HostObject; source: number } | undefined {
  const candidates: Array<{ host: HostObject; source: number; order: number }> = []
  for (const entry of loadDeliveries(w, view.agent)) {
    if (entry.seq <= view.openedLogLen || !entry.delivered) continue
    const host = hostOfRead(entry)
    if (!host || !formShows(form, blockOf(host))) continue
    candidates.push({ host, source: entry.seq, order: w.deliveredTick.get(entry.seq) ?? 0 })
  }
  for (const seed of view.settingsSeeds) {
    if (formShows(form, blockOf(seed.host))) {
      candidates.push({ host: seed.host, source: seed.seq, order: seed.tick })
    }
  }
  return candidates.sort(
    (a, b) => (generationOfHost(b.host) ?? 0) - (generationOfHost(a.host) ?? 0) || b.order - a.order
  )[0]
}

/**
 * The card's base when it turns dirty: the values of the answer the clean edit
 * view showed (`shownAnswer`), at its generation, or at the one an own write
 * left when no load has reached the clean card since (`CardOracle.kept`). A
 * card that came back to its base, with no new data since, still has that base.
 */
function captureCardBase(w: World, view: View, form: CardForm, logLen: number): CardBase | null {
  const { kept } = view.card
  const held = kept && !loadedSince(w, view, kept.tick) ? kept : null
  if (held?.base && formShows(form, held.base.block)) {
    return { ...held.base, logLen, step: w.step }
  }
  const best = shownAnswer(w, view, form)
  if (!best) {
    flag(
      w,
      'harness',
      `the ${view.agent} card's base ${JSON.stringify(form)} matches no logged answer`
    )
    return null
  }
  const block = blockOf(best.host)
  return {
    block: clone(block),
    exists: block !== undefined,
    generation: held ? held.generation : generationOfHost(best.host),
    keptBySwitch: held?.bySwitch,
    source: best.source,
    logLen,
    step: w.step,
  }
}

/** The card's draft now: the form, and the lists typed in this session while they are hidden. */
function currentCardDraft(view: View, form: CardForm): CardDraftOracle {
  return {
    mode: form.mode ?? 'fixed_channels_only',
    policy: form.policy,
    switches: form.switches,
    listed: { ...view.card.listed, ...form.listed },
    unblocked: [...view.card.unblocked],
  }
}

/**
 * The oracle's dirty flag after the card's draft or base moved: a draft back
 * on its base is clean, and the card then takes new data as its base again.
 * Until a load or an own write brings some, the clean card keeps its base, and
 * the next change starts from it (`CardOracle.kept`).
 */
function recheckCardDirty(w: World, view: View): void {
  const card = cardRoot()
  const { base, dirty } = view.card
  if (!dirty || !base || !card || !cardEditing(card)) return
  if (!cardDraftDirty(currentCardDraft(view, cardForm(card)), base)) {
    view.card.dirty = false
    view.card.base = null
    view.card.kept = {
      generation: base.generation,
      tick: (w.tick += 1),
      bySwitch: base.keptBySwitch,
      base,
    }
  }
}

/** One change of the card's draft, as the admin makes it; the base is taken when it turns dirty. */
async function applyCardChange(w: World, change: CardChange): Promise<void> {
  const view = currentView(w)
  const card = cardRoot()
  if (!view || !card || !cardEditing(card) || dialogOpen()) return
  const before = cardForm(card)
  const logLen = w.fake.log.length
  let fire: (() => void) | null = null
  if (change.kind === 'mode' || change.kind === 'policy') {
    const fieldset = cardFieldset(
      card,
      change.kind === 'mode' ? HIGHEST_MODE_LABEL : WHO_CAN_RAISE_LABEL
    )
    const value = change.kind === 'mode' ? change.mode : change.policy
    const radio = fieldset?.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)
    if (radio && !radio.disabled && !radio.checked) fire = () => fireEvent.click(radio)
  } else {
    const row = cardChannelRow(card, change.channel)
    if (change.kind === 'switch') {
      const box = row?.querySelector<HTMLInputElement>('input[type="checkbox"]')
      if (box && !box.disabled && box.checked !== change.on) fire = () => fireEvent.click(box)
    } else if (change.kind === 'listed') {
      const area = row?.querySelector<HTMLTextAreaElement>('textarea')
      const ids = listedPool(view.agent, change.take)
      if (area && !area.disabled) {
        fire = () => fireEvent.change(area, { target: { value: ids.join('\n') } })
      }
    } else {
      const unblock = row ? button(row, UNBLOCK_LABEL) : null
      if (usable(unblock)) fire = () => fireEvent.click(unblock)
    }
  }
  if (fire === null) return
  if (cardSaving(w, view)) count(w.stats, 'events', 'F17')
  // Clean before this change: the form showed the base. (The step's own
  // recheck may clean the card before the code below runs.)
  const wasClean = !view.card.dirty || view.card.base === null
  await interact(w, fire)
  const after = cardRoot()
  if (!after || !cardEditing(after)) return
  if (change.kind === 'listed')
    view.card.listed[change.channel] = listedPool(view.agent, change.take)
  if (change.kind === 'unblock') view.card.unblocked.add(change.channel)
  const draft = currentCardDraft(view, cardForm(after))
  if (wasClean) {
    const base = captureCardBase(w, view, before, logLen)
    if (base && cardDraftDirty(draft, base)) {
      view.card.base = base
      view.card.dirty = true
    }
  } else {
    recheckCardDirty(w, view)
  }
}

/** The card's Edit: a new edit session, clean, with no base yet. */
async function cardEdit(w: World): Promise<void> {
  const view = currentView(w)
  const card = cardRoot()
  if (!view || !card || cardEditing(card) || dialogOpen()) return
  const edit = button(card, `${EDIT_LABEL} ${MODES_CARD_TITLE}`)
  if (!usable(edit)) return
  await interact(w, () => fireEvent.click(edit))
  const held = view.card.held
  view.card = { ...newCardOracle(), held, editing: cardEditing(cardRoot() ?? card) }
}

/** The card's Save: the save starts at once, or after its dialog's confirm (spec §6.6). */
async function pressCardSave(w: World): Promise<void> {
  const view = currentView(w)
  const card = cardRoot()
  if (!view || !card || !cardEditing(card) || dialogOpen()) return
  const save = card.querySelector<HTMLButtonElement>('[data-card-action="save"]')
  if (!usable(save)) return
  const { base } = view.card
  if (!view.card.dirty || !base) {
    flag(w, 'harness', `the ${view.agent} card's Save is enabled, and the oracle's draft is clean`)
    return
  }
  const press: CardPress = {
    viewId: view.id,
    draft: currentCardDraft(view, cardForm(card)),
    base: clone(base),
    labels: null,
    guardLine: false,
    pressStep: w.step + 1,
  }
  w.cardPress = press
  view.card.closedDialog = null
  try {
    await interact(w, () => fireEvent.click(save))
  } finally {
    w.cardPress = null
  }
  if (cardDialog()) view.card.dialog = press
}

/**
 * The card dialog's Save: the chat types it lists are the ones this save
 * confirms (S7card). The save checks the card's base generation of now, which
 * an own write may have moved since Save; the block and its existence stay
 * the ones the dialog was opened with.
 */
async function confirmCardDialog(w: World): Promise<void> {
  const view = currentView(w)
  const dialog = cardDialog()
  if (!view || !dialog || !view.card.dialog) return
  const confirm = button(dialog, LOOSENING_CONFIRM_LABEL)
  if (!confirm) throw harnessError('the card dialog has no confirm button')
  const pressed = view.card.dialog
  const clean = view.card.dirty ? null : cleanCardBase(w, view)
  const now = clean
    ? { generation: clean.generation, keptBySwitch: clean.bySwitch }
    : view.card.base
  w.cardPress = {
    ...pressed,
    base: now
      ? { ...pressed.base, generation: now.generation, keptBySwitch: now.keptBySwitch }
      : pressed.base,
    labels: cardDialogChannels(dialog),
    guardLine: (dialog.textContent ?? '').includes(RAISE_GUARD_LINE),
  }
  view.card.dialog = null
  try {
    await interact(w, () => fireEvent.click(confirm))
  } finally {
    w.cardPress = null
  }
}

class CardEdit extends Command {
  async perform(w: World) {
    await ensureApprovals(w)
    await cardEdit(w)
  }
  toString() {
    return 'CardEdit'
  }
}

class CardSetHighestMode extends Command {
  constructor(readonly mode: HighestMode) {
    super()
  }
  async perform(w: World) {
    await applyCardChange(w, { kind: 'mode', mode: this.mode })
  }
  toString() {
    return `CardSetHighestMode(${this.mode})`
  }
}

class CardSetSwitch extends Command {
  constructor(
    readonly channel: MessagingChannel,
    readonly on: boolean
  ) {
    super()
  }
  async perform(w: World) {
    await applyCardChange(w, { kind: 'switch', channel: this.channel, on: this.on })
  }
  toString() {
    return `CardSetSwitch(${this.channel}, ${this.on})`
  }
}

class CardSetPolicy extends Command {
  constructor(readonly policy: CardPolicyChoice) {
    super()
  }
  async perform(w: World) {
    await applyCardChange(w, { kind: 'policy', policy: this.policy })
  }
  toString() {
    return `CardSetPolicy(${this.policy})`
  }
}

class CardSetListed extends Command {
  constructor(
    readonly channel: MessagingChannel,
    readonly take: number
  ) {
    super()
  }
  async perform(w: World) {
    await applyCardChange(w, { kind: 'listed', channel: this.channel, take: this.take })
  }
  toString() {
    return `CardSetListed(${this.channel}, ${this.take})`
  }
}

class CardUnblock extends Command {
  constructor(readonly channel: MessagingChannel) {
    super()
  }
  async perform(w: World) {
    await applyCardChange(w, { kind: 'unblock', channel: this.channel })
  }
  toString() {
    return `CardUnblock(${this.channel})`
  }
}

/** F1 (the edit before it): Save; a raced second press is F17. */
class CardSave extends Command {
  async perform(w: World) {
    const view = currentView(w)
    if (view && cardSaving(w, view)) count(w.stats, 'events', 'F17')
    await pressCardSave(w)
  }
  toString() {
    return 'CardSave'
  }
}

class CardConfirm extends Command {
  async perform(w: World) {
    await confirmCardDialog(w)
  }
  toString() {
    return 'CardConfirm'
  }
}

/** "Back to editing" in the card's dialog. */
class CardBack extends Command {
  async perform(w: World) {
    const view = currentView(w)
    const dialog = cardDialog()
    const back = dialog ? button(dialog, LOOSENING_CANCEL_LABEL) : null
    if (!view || !back) return
    await interact(w, () => fireEvent.click(back))
    view.card.dialog = null
  }
  toString() {
    return 'CardBack'
  }
}

/** The card's Cancel (F17 while its save runs: the button is disabled then). */
class CardCancel extends Command {
  async perform(w: World) {
    const view = currentView(w)
    const card = cardRoot()
    if (!view || !card || !cardEditing(card) || dialogOpen()) return
    const cancel = Array.from(
      card.querySelectorAll<HTMLButtonElement>('.cu-host-approvals-tab__card-actions button')
    ).find(node => (node.textContent ?? '').trim() === CANCEL_LABEL)
    if (cardSaving(w, view)) count(w.stats, 'events', 'F17')
    if (!usable(cancel ?? null)) return
    await interact(w, () => fireEvent.click(cancel as HTMLButtonElement))
  }
  toString() {
    return 'CardCancel'
  }
}

/**
 * F1 whole: to the Approvals tab, wait for the card, Edit, the changes, wait
 * for Save, press it, and confirm the dialog now or leave it open for a later
 * `CardConfirm` (F9, F2 with the dialog open).
 */
class CardSaveDraft extends Command {
  constructor(
    readonly changes: CardChange[],
    readonly confirmNow: boolean
  ) {
    super()
  }
  async perform(w: World) {
    await ensureApprovals(w)
    const ready = () => {
      const card = cardRoot()
      return (
        card !== null &&
        !dialogOpen() &&
        (cardEditing(card) || usable(button(card, `${EDIT_LABEL} ${MODES_CARD_TITLE}`)))
      )
    }
    if (!(await stepUntil(w, ready, 12))) return
    await cardEdit(w)
    for (const change of this.changes) await applyCardChange(w, change)
    const saveReady = () => {
      const card = cardRoot()
      return (
        card !== null &&
        !dialogOpen() &&
        usable(card.querySelector<HTMLElement>('[data-card-action="save"]'))
      )
    }
    if (!(await stepUntil(w, saveReady, 8))) return
    await pressCardSave(w)
    if (this.confirmNow) await confirmCardDialog(w)
  }
  toString() {
    return `CardSaveDraft(${JSON.stringify(this.changes)}, ${this.confirmNow})`
  }
}

/** F21: a change of spec outside the card's settings (spec §7 PR B, B2g). */
class ExternalSpec extends Command {
  constructor(readonly agent: Agent) {
    super()
  }
  async perform(w: World) {
    const view = currentView(w)
    if (view?.agent === this.agent && view.card.dirty) count(w.stats, 'events', 'F21')
    await new External(this.agent, { kind: 'spec' }).perform(w)
  }
  toString() {
    return `ExternalSpec(${this.agent})`
  }
}

/** F19: a per-tool first save that chooses its policy, on an agent with no approval settings. */
class PerToolFirstSave extends Command {
  constructor(
    readonly policy: FirstSavePolicy,
    readonly slot: number
  ) {
    super()
  }
  async perform(w: World) {
    await ensureApprovals(w)
    const root = tabRoot()
    if (
      root !== null &&
      inheritingShown(root) &&
      this.policy === 'cli_only' &&
      w.liveBot.includes(w.instance.agent)
    ) {
      count(w.stats, 'events', 'F19')
    }
    await new SaveDraft([[this.slot, 'required']], this.policy, true, false).perform(w)
  }
  toString() {
    return `PerToolFirstSave(${this.policy}, ${this.slot})`
  }
}

// ── Arbitraries ─────────────────────────────────────────────────────────────

const agentArb = fc.constantFrom<Agent>('alpha', 'beta')
const policyArb = fc.constantFrom<FirstSavePolicy>('channel_users', 'cli_only')
const rowStateArb = fc.constantFrom<RowState>('default', 'required', 'skip')

const externalChangeArb: fc.Arbitrary<ExternalChange> = fc.oneof(
  fc.record({
    kind: fc.constant('tools' as const),
    slot: fc.nat(4),
    value: fc.constantFrom(true, false, null),
  }),
  fc.record({
    kind: fc.constant('ceiling' as const),
    value: fc.constantFrom('manual' as const, 'auto' as const, 'allow_all' as const, null),
  }),
  fc.record({
    kind: fc.constant('policy' as const),
    value: fc.constantFrom(
      'channel_users' as const,
      'cli_only' as const,
      'designated_approvers' as const,
      null
    ),
  }),
  fc.record({ kind: fc.constant('approvers' as const), take: fc.nat(1) }),
  fc.record({ kind: fc.constant('channelSwitch' as const), value: fc.boolean() }),
  fc.record({
    kind: fc.constant('judge' as const),
    value: fc.constantFrom('gpt-5.5', 'gpt-4.1-mini', null),
  }),
  fc.constant({ kind: 'create' as const }),
  fc.constant({ kind: 'remove' as const }),
  fc.constant({ kind: 'spec' as const })
)

const faultArb = fc.oneof(
  fc.tuple(
    agentArb,
    fc.constant<FaultTarget>('put'),
    fc.constantFrom<FaultKind>(
      'drop',
      'applied-504',
      'applied-502',
      'unapplied-504',
      'hang',
      'hold',
      '403',
      '422'
    )
  ),
  fc.tuple(
    agentArb,
    fc.constant<FaultTarget>('read'),
    fc.constantFrom<FaultKind>('drop', '500', '502', '504', '403', '429', 'hang')
  ),
  fc.tuple(
    agentArb,
    fc.constant<FaultTarget>('load'),
    fc.constantFrom<FaultKind>('drop', '500', '502', '504')
  )
)

const stepArb = fc.integer({ min: 1, max: 3 }).map(times => new Step(times))
const changesArb = fc.array(fc.tuple(fc.nat(3), rowStateArb), { minLength: 1, maxLength: 3 })
const saveDraftArb = fc
  .tuple(
    changesArb,
    policyArb,
    fc.constantFrom(true, true, true, false),
    fc.constantFrom(false, false, false, true)
  )
  .map(
    ([changes, policy, confirmNow, double]) => new SaveDraft(changes, policy, confirmNow, double)
  )
const externalArb = fc
  .tuple(agentArb, externalChangeArb)
  .map(([agent, change]) => new External(agent, change))
const faultCommandArb = faultArb.map(([agent, target, kind]) => new ArmFault(agent, target, kind))

const cardChannelArb = fc.constantFrom<MessagingChannel>('telegram', 'slack', 'teams', 'email')
const highestModeArb = fc.constantFrom<HighestMode>(
  'manual',
  'auto',
  'allow_all',
  'fixed_channels_only'
)
const cardPolicyArb = fc.constantFrom<CardPolicyChoice>(
  'channel_users',
  'designated_approvers',
  'cli_only'
)
const cardChangeArb: fc.Arbitrary<CardChange> = fc.oneof(
  { weight: 3, arbitrary: highestModeArb.map(mode => ({ kind: 'mode' as const, mode })) },
  {
    weight: 2,
    arbitrary: fc
      .tuple(cardChannelArb, fc.boolean())
      .map(([channel, on]) => ({ kind: 'switch' as const, channel, on })),
  },
  { weight: 2, arbitrary: cardPolicyArb.map(policy => ({ kind: 'policy' as const, policy })) },
  {
    weight: 1,
    arbitrary: fc
      .tuple(cardChannelArb, fc.nat(3))
      .map(([channel, take]) => ({ kind: 'listed' as const, channel, take })),
  },
  { weight: 1, arbitrary: cardChannelArb.map(channel => ({ kind: 'unblock' as const, channel })) }
)
const cardSaveDraftArb = fc
  .tuple(
    fc.array(cardChangeArb, { minLength: 1, maxLength: 3 }),
    fc.constantFrom(true, true, false)
  )
  .map(([changes, confirmNow]) => new CardSaveDraft(changes, confirmNow))
/** One change of the card's draft, as its own command. */
const cardChangeCommandArb: fc.Arbitrary<Command> = cardChangeArb.map(change => {
  switch (change.kind) {
    case 'mode':
      return new CardSetHighestMode(change.mode)
    case 'switch':
      return new CardSetSwitch(change.channel, change.on)
    case 'policy':
      return new CardSetPolicy(change.policy)
    case 'listed':
      return new CardSetListed(change.channel, change.take)
    case 'unblock':
      return new CardUnblock(change.channel)
  }
})

/** Weighted by repetition (fc.commands picks each entry alike). */
const commandArbs: Array<fc.Arbitrary<fc.AsyncCommand<Model, World>>> = [
  // The Modes and channels card (PR B1).
  cardSaveDraftArb,
  cardSaveDraftArb,
  cardSaveDraftArb,
  fc.constant(new CardEdit()),
  cardChangeCommandArb,
  cardChangeCommandArb,
  fc.constant(new CardSave()),
  fc.constant(new CardConfirm()),
  fc.constant(new CardBack()),
  fc.constant(new CardCancel()),
  agentArb.map(agent => new ExternalSpec(agent)),
  fc.tuple(policyArb, fc.nat(3)).map(([policy, slot]) => new PerToolFirstSave(policy, slot)),
  agentArb.map(agent => new SwitchElsewhere(agent)),
  fc.constant(new ReleaseHold()),
  // PR A.
  stepArb,
  stepArb,
  stepArb,
  stepArb,
  stepArb,
  stepArb,
  fc.integer({ min: 4, max: 8 }).map(times => new Step(times)),
  fc.integer({ min: 4, max: 8 }).map(times => new Step(times)),
  fc.constant(new UntilSettled(16)),
  saveDraftArb,
  saveDraftArb,
  saveDraftArb,
  changesArb.map(changes => new EditTools(changes)),
  fc
    .tuple(policyArb, fc.constantFrom(false, false, true))
    .map(([policy, double]) => new PressSave(policy, double)),
  fc.constant(new ConfirmDialog()),
  fc.constant(new BackOut()),
  fc.constant(new PressCancel()),
  fc.constant(new PressCancel()),
  policyArb.map(policy => new PressRetry(policy)),
  fc.boolean().map(double => new SetToManual(double)),
  fc.boolean().map(double => new SetToManual(double)),
  externalArb,
  externalArb,
  externalArb,
  fc
    .tuple(
      agentArb,
      fc.constantFrom('status' as const, 'annotation' as const, 'post-write' as const)
    )
    .map(([agent, kind]) => new Bump(agent, kind)),
  fc
    .tuple(agentArb, fc.constantFrom(1, 2, 6))
    .map(([agent, times]) => new ArmConflicts(agent, times)),
  faultCommandArb,
  faultCommandArb,
  fc.constant(new ApplyLate()),
  fc.constant(new ApplyLate()),
  fc.constantFrom(4, 6, 7).map(times => new SwitchThroughConflicts(times)),
  fc.constantFrom(500, 3_000, 9_000, 21_000).map(ms => new AdvanceClock(ms)),
  fc
    .constantFrom<TabSlug>(
      'approval-settings',
      'approval-settings',
      'overview',
      'model',
      'advanced'
    )
    .map(tab => new Navigate(tab)),
  fc.boolean().map(kept => new SwitchAgent(kept)),
  fc.constant(new Remount()),
  fc.constantFrom<OlderKind>('overview', 'model', 'guardrails').map(kind => new OlderSave(kind)),
  fc
    .tuple(agentArb, fc.nat(20), fc.array(fc.tuple(fc.nat(3), fc.boolean()), { maxLength: 2 }))
    .map(([agent, pick, tools]) => new LegacyPut(agent, pick, tools)),
]

const blockSeedArb: fc.Arbitrary<BlockSeed> = fc.record({
  ceiling: fc.constantFrom('manual' as const, 'auto' as const, 'allow_all' as const, null),
  policy: fc.constantFrom(
    'channel_users' as const,
    'cli_only' as const,
    'designated_approvers' as const,
    null
  ),
  tools: fc.array(fc.tuple(fc.nat(3), fc.boolean()), { maxLength: 3 }),
  approvers: fc.nat(1),
  probe: fc.constantFrom(true, false, null),
  blocked: fc.constantFrom(false, false, false, true),
})

/**
 * The cluster: the current Host CRD, or the v0.12.1 one with strict field
 * validation (B0) or without it (a control-api without B0, spec §6.3 B1).
 */
const clusterArb = fc.constantFrom(
  { crd: 'current' as const, ignoresStrict: false },
  { crd: 'current' as const, ignoresStrict: false },
  { crd: 'current' as const, ignoresStrict: false },
  { crd: 'v0.12.1' as const, ignoresStrict: false },
  { crd: 'v0.12.1' as const, ignoresStrict: true }
)

const setupArb: fc.Arbitrary<Setup> = fc
  .record({
    cluster: clusterArb,
    start: agentArb,
    blocks: fc.record({
      alpha: fc.option(blockSeedArb, { freq: 4, nil: null }),
      beta: fc.option(blockSeedArb, { freq: 2, nil: null }),
    }),
    liveBot: fc.subarray<Agent>(['alpha', 'beta']),
    random: fc.nat(),
  })
  .map(({ cluster, ...rest }) => ({ ...rest, ...cluster }))

// ── The property ────────────────────────────────────────────────────────────

// ── What each fixed example must reach (Ruling 67(5), M9) ─────────────────

function savesOf(w: World, kind: ToolsSaveOutcome['kind']): SaveRecord[] {
  return w.saves.filter(save => save.outcome?.kind === kind)
}

function writesOf(w: World, owner: Owner): FakeLogEntry[] {
  return w.fake.log.filter(entry => {
    const tag = w.owners.get(entry.seq)
    return entry.kind === 'write' && tag?.kind === owner.kind && tag.id === owner.id
  })
}

/** The deliveries of `agent`'s `/detail` loads, in the order they reached the client. */
function loadDeliveries(w: World, agent: Agent): FakeLogEntry[] {
  const path = `/api/v1/admin/hosts/${agent}/detail`
  return w.deliveries
    .map(seq => w.fake.log.find(entry => entry.seq === seq))
    .filter((entry): entry is FakeLogEntry => entry?.path === path)
}

/**
 * Each fixed example's case, checked at rest: null when the run reached it,
 * else what it missed. A scenario that stops reaching its case fails as a
 * harness error, not as a quiet pass.
 */
const PINS = {
  noticeLoadAfterWrite: (w: World) => {
    const settled = savesOf(w, 'saved')[0]?.settleLogLen
    const late =
      settled !== undefined &&
      loadDeliveries(w, 'alpha').some(
        entry => entry.seq > settled && blockOf(hostOfRead(entry)) === undefined
      )
    return late ? null : 'no load sent after the save answered with the block removed'
  },
  twoSavesOneStep: (w: World) => {
    const [a, b] = w.saves
    const ok =
      a?.settleStep !== undefined &&
      a.settleStep === b?.settleStep &&
      a.settledInView !== b.settledInView
    return ok ? null : 'no continuation and in-tab save settled in one step'
  },
  olderLoadAfterWrite: (w: World) => {
    const save = savesOf(w, 'saved')[0]
    const settled = save?.settleLogLen
    const write = save ? writesOf(w, { kind: 'save', id: save.id }).at(-1) : undefined
    // The save's last PUT must have answered: a load counts only after it.
    const writeDelivered = write ? w.deliveries.indexOf(write.seq) : -1
    const older =
      settled !== undefined &&
      writeDelivered >= 0 &&
      loadDeliveries(w, 'alpha').some(
        entry => entry.seq <= settled && w.deliveries.indexOf(entry.seq) > writeDelivered
      )
    const switches = w.switches.filter(item => item.outcome && item.outcome.kind !== 'failed')
    return older && switches.length === 2
      ? null
      : 'no load sent before the save answered after it, or not two switches'
  },
  conflictBeforeWrite: (w: World) => {
    const save = savesOf(w, 'conflict')[0]
    return save && writesOf(w, { kind: 'save', id: save.id }).length === 0
      ? null
      : 'no save stopped on its base with no PUT'
  },
  unappliedProxy504: (w: World) => {
    const save = savesOf(w, 'maybe')[0]
    const put = save ? writesOf(w, { kind: 'save', id: save.id })[0] : undefined
    return put && put.response?.status === 504 && !put.applied
      ? null
      : 'no unapplied 504 PUT ended "may not have applied"'
  },
  keptContinuation: (w: World) => {
    const save = savesOf(w, 'saved')[0]
    return save && save.agent === 'alpha' && save.settledInView === false
      ? null
      : "alpha's save did not settle away from its tab"
  },
  reconfirmAtWrite: (w: World) => {
    const reasked = w.saves.some(save => save.outcome?.kind === 'reconfirm' && !save.reported)
    const confirmed = savesOf(w, 'saved').some(save => save.press.labels?.includes('shell_exec'))
    return reasked && confirmed ? null : 'the save did not re-ask and then write shell_exec'
  },
  lateApply: (w: World) => {
    const save = savesOf(w, 'maybe')[0]
    const put = save ? writesOf(w, { kind: 'save', id: save.id })[0] : undefined
    return put?.applied && !put.delivered ? null : 'no abandoned PUT was applied later'
  },
  step4SuccessNoApply: (w: World) => {
    const save = savesOf(w, 'saved')[0]
    const puts = save ? writesOf(w, { kind: 'save', id: save.id }) : []
    const reread = save?.outcome?.kind === 'saved' && save.outcome.via === 'reread'
    return reread && puts.length > 0 && puts.every(put => put.response?.status === 409)
      ? null
      : "no save ended saved from a read with only 409'd PUTs"
  },
  outsideRaiseAfterSwitch: (w: World) => {
    const settled = w.switches.find(item => item.outcome?.kind === 'saved')?.settleStep
    const raised =
      settled !== undefined &&
      w.timeline.some(
        event => event.kind === 'external' && event.step > settled && !manualEverywhere(event.after)
      )
    return raised ? null : 'no outside raise after the switch saved Manual'
  },
  refreshFailed: (w: World) => {
    const settled = savesOf(w, 'saved')[0]?.settleLogLen
    const failed =
      settled !== undefined &&
      w.fake.log.some(
        entry =>
          entry.path === '/api/v1/admin/hosts/alpha/detail' &&
          entry.seq > settled &&
          entry.response?.status === 500
      )
    return failed ? null : 'the save did not settle with its refresh failing'
  },
  sixConflicts: (w: World) => {
    const record = w.switches[0]
    // L3 must hold this run (l3Run): six conflicts and nothing else.
    const run = record ? l3Run(w, record) : undefined
    return record?.outcome?.kind === 'saved' && run?.held && run.conflicts.length === 6
      ? null
      : 'the switch did not save Manual through six conflicts that L3 holds'
  },
  switchContinuation: (w: World) => {
    const record = w.switches[0]
    return record?.outcome && record.settledInInstance === false && record.shown
      ? null
      : 'the switch did not settle away from its tab with its toast'
  },
  olderSaveRefused: (w: World) => {
    const put = w.fake.log.find(entry => entry.kind === 'write' && w.owners.get(entry.seq) === null)
    return put?.response?.status === 409 && olderSavesBetween(w, 'alpha').includes(put)
      ? null
      : 'no older save was refused after an approval write and a load'
  },
  firstSavePolicy: (w: World) => {
    const save = savesOf(w, 'saved')[0]
    const stored = save?.outcome?.kind === 'saved' ? save.outcome.stored : undefined
    return save?.press.firstSavePolicy === 'cli_only' && policyOf(blockOf(stored)) === 'cli_only'
      ? null
      : 'no first save stored "Nobody (Desktop only)"'
  },
  continuationToasts: (w: World) => {
    const save = savesOf(w, 'maybe')[0]
    const record = w.switches.find(item => item.outcome?.kind === 'failed')
    return save?.settledInView === false && record?.settledInInstance === false && record.shown
      ? null
      : 'no save and no switch ended away from their tab with their toasts'
  },
  hungReadSkipsL3: (w: World) => {
    const record = w.switches[0]
    if (!record?.outcome) return 'the switch did not end'
    const run = l3Run(w, record)
    // A read of this run that a hang struck, and that never reached the switch.
    const hungRead = run.others.some(
      entry =>
        entry.kind === 'read' &&
        !entry.delivered &&
        w.faults.some(fault => fault.kind === 'hang' && fault.entrySeq === entry.seq)
    )
    return hungRead && run.conflicts.length > 0 && !record.clockMoved && !run.held
      ? null
      : 'the switch did not meet conflicts and a hung read, with L3 skipping it for the read'
  },
  baseKeptAfterRemoval: (w: World) => {
    const view = currentView(w)
    const root = tabRoot()
    // Still editing, dirty, from a base with the block, under the inheriting banner.
    return view?.dirty && view.base?.inherited === false && root !== null && inheritingShown(root)
      ? null
      : 'the section did not edit from a base with the block while the tab showed none'
  },
  switchOverStaleNoBlock: (w: World) => {
    const record = w.switches[0]
    const settled = record?.settleLogLen
    // The load the switch's notice sends fails, so the tab keeps its last
    // load, which had no block, composed with the switch's answer. The block
    // exists, as the last settled write says (spec §6.9), so the tab is not
    // inheriting.
    const reloadFailed =
      settled !== undefined &&
      w.fake.log.some(
        entry =>
          entry.path === '/api/v1/admin/hosts/alpha/detail' &&
          entry.seq > settled &&
          entry.response?.status === 500
      )
    const lastLoad = settled === undefined ? undefined : loads(w, 'alpha', settled, false).at(-1)
    const root = tabRoot()
    return record?.outcome?.kind === 'saved' &&
      reloadFailed &&
      lastLoad !== undefined &&
      blockOf(lastLoad) === undefined &&
      root !== null &&
      !inheritingShown(root)
      ? null
      : 'the switch did not save Manual over a load with no block, with its reload failing, and the tab not inheriting'
  },
  noBlockSwitch: (w: World) => {
    const record = w.switches[0]
    const outcome = record?.outcome
    const puts = record ? writesOf(w, { kind: 'switch', id: record.id }) : []
    return outcome?.kind === 'saved' &&
      outcome.created &&
      puts.length === 1 &&
      sameJson(w.fake.stored('alpha').spec.approval, { modeCeiling: 'manual' })
      ? null
      : 'the switch did not create { modeCeiling: manual } on an agent with no approval block, in one write'
  },
  absentCeilingLiveBot: (w: World) => {
    const record = w.switches[0]
    const outcome = record?.outcome
    const put = record ? writesOf(w, { kind: 'switch', id: record.id })[0] : undefined
    const before = w.timeline.find(event => event.entry?.seq === put?.seq)?.before
    return outcome?.kind === 'saved' &&
      outcome.warnings.includes('approval_ceiling_lowered') &&
      !outcome.created &&
      before !== undefined &&
      blockOf(before) !== undefined &&
      blockOf(before)?.modeCeiling === undefined
      ? null
      : 'the switch did not save Manual over an absent ceiling with the live-bot warning'
  },
  switchMaybeSaved: (w: World) => {
    const record = w.switches[0]
    return record?.outcome?.kind === 'failed' &&
      record.settledInInstance === true &&
      record.shown &&
      switchMayHaveSaved(w, record)
      ? null
      : 'the switch did not fail in its tab after a PUT that may have stored Manual'
  },
  // ── The Modes and channels card (PR B1, Task 20) ──────────────────────────
  cardB1a: (w: World) => {
    const save = w.cardSaves.find(
      item =>
        item.outcome?.kind === 'conflict' &&
        raisesFrom(item) &&
        cardPuts(w, item).some(put => put.response?.status === 409)
    )
    const outside = w.timeline.some(
      event => event.kind === 'external' && manualEverywhere(event.after)
    )
    return save && outside && blockOf(w.fake.stored('alpha'))?.modeCeiling === 'manual'
      ? null
      : 'no raising card PUT met a 409 after an outside Manual write and ended in a conflict'
  },
  cardB1b: (w: World) => {
    const elsewhere = w.switches.find(item => item.elsewhere && item.outcome?.kind === 'saved')
    const save = w.cardSaves.find(
      item =>
        item.outcome?.kind === 'conflict' &&
        cardPuts(w, item).length === 0 &&
        item.press.base.block?.modeCeiling === 'auto'
    )
    // Its notice load was delivered to the dirty card before Save.
    const noticeLoad =
      elsewhere?.settleLogLen !== undefined &&
      save !== undefined &&
      loadDeliveries(w, 'alpha').some(
        entry =>
          entry.seq > (elsewhere.settleLogLen as number) &&
          (w.deliveredTick.get(entry.seq) ?? Infinity) < save.startTick
      )
    return elsewhere && save && noticeLoad
      ? null
      : "no dirty card from Auto saw another tab's switch write Manual, then stopped at its base check with no PUT"
  },
  cardB1c: (w: World) =>
    fencedRaises(w).some(
      ({ save }) => save.press.labels !== null && save.outcome?.kind === 'maybe'
    ) && manualEverywhere(w.fake.stored('alpha'))
      ? null
      : 'no abandoned raise from a confirmed dialog was refused after a switch wrote Manual at its version',
  // B1c with a held PUT: the raise PUT is held, its timer aborts it, and the
  // save ends at its step-13 re-read; the switch then finds Manual at the
  // PUT's version and writes it; the held PUT is released and refused.
  cardB1cHeldAbandoned: (w: World) =>
    fencedRaises(w).some(({ save }) => {
      const put = cardPuts(w, save)[0]
      return (
        save.press.labels !== null &&
        save.outcome?.kind === 'maybe' &&
        put !== undefined &&
        !put.delivered &&
        w.faults.some(
          fault => fault.kind === 'hold' && fault.entrySeq === put.seq && fault.appliedLate
        )
      )
    }) && manualEverywhere(w.fake.stored('alpha'))
      ? null
      : 'no held raise the browser gave up on was refused after a switch wrote Manual at its version',
  // As above, and the switch's first PUT is lost to a 504 that stored nothing:
  // its next read still finds Manual at the raise's version, so it writes again.
  cardFenceAfterLostAnswer: (w: World) =>
    fencedRaises(w).some(({ save, record }) => {
      const version = cardPuts(w, save)[0]?.versionSent
      const [first, second] = writesOf(w, { kind: 'switch', id: record.id }).filter(
        put => put.versionSent === version
      )
      return first?.response?.status === 504 && !first.applied && second?.applied === true
    }) && manualEverywhere(w.fake.stored('alpha'))
      ? null
      : "no switch wrote Manual twice at an abandoned raise's version, after a first PUT that stored nothing",
  // S4's first fenced case, within one tab (D5s): the card's read arrives,
  // the switch's read finds Manual and reaches the browser first, and the
  // card's raise is stopped by the switch check before any PUT.
  cardSwitchCheckAlready: (w: World) => {
    const record = w.switches.find(item => item.outcome?.kind === 'already')
    const point = record ? switchPoint(w, record) : null
    const save = w.cardSaves.find(item => item.outcome?.kind === 'switch_ran')
    const read = save ? ownedReads(w, { kind: 'card', id: save.id })[0] : undefined
    const delivered = point?.read ? w.deliveredTick.get(point.read.seq) : undefined
    return save &&
      read &&
      delivered !== undefined &&
      cardPuts(w, save).length === 0 &&
      (w.arrivedTick.get(read.seq) ?? Infinity) < delivered &&
      (w.deliveredTick.get(read.seq) ?? 0) > delivered
      ? null
      : 'no raise whose read came before an Already Manual run stopped at the switch check'
  },
  // The base is what this view showed (spec A4): a clean card at generation 1,
  // another writer raises, a second tab's switch writes Manual at generation
  // 3 and its answer is delivered, and the card turns dirty before any newer
  // load reaches it. Its raise stops at the raise guard.
  cardStaleBaseGuard: (w: World) => {
    const elsewhere = w.switches.find(item => item.elsewhere && item.outcome?.kind === 'saved')
    const save = w.cardSaves[0]
    return elsewhere?.outcome?.kind === 'saved' &&
      generationOfHost(elsewhere.outcome.stored) === 3 &&
      save?.press.base.generation === 1 &&
      save.outcome?.kind === 'generation_moved' &&
      cardPuts(w, save).length === 0
      ? null
      : "no card took its base at generation 1 under a second tab's switch at generation 3, then stopped at the raise guard"
  },
  // A switch older than the card's base: it found Manual while the card save
  // ran; that save then stopped at the raise guard on a newer generation, and
  // its dialog asks again. The held switch leaves the draft and the dialog.
  cardStaleSwitchEvent: (w: World) => {
    const record = w.switches.find(item => item.outcome?.kind === 'already')
    const stop = w.cardSaves.find(item => item.outcome?.kind === 'generation_moved')
    const found =
      record?.outcome?.kind === 'already' ? generationOfHost(record.outcome.stored) : undefined
    const moved = stop?.outcome?.kind === 'generation_moved' ? stop.outcome.generation : undefined
    const root = cardRoot()
    return found !== undefined &&
      moved !== undefined &&
      found < moved &&
      (record?.settleStep ?? Infinity) < (stop?.settleStep ?? 0) &&
      root !== null &&
      cardForm(root).mode === 'auto' &&
      cardDialog() !== null
      ? null
      : 'no switch held under a card save was older than the generation that save stopped on, with its dialog still open'
  },
  // A switch whose read is newer than the card's base, after another writer's
  // change outside the card: it leaves the base generation, and the next
  // raise stops at the raise guard with no PUT.
  cardSwitchKeepsBase: (w: World) => {
    const record = w.switches.find(item => item.outcome?.kind === 'already')
    const save = w.cardSaves.find(item => item.press.base.keptBySwitch === record?.id)
    return record &&
      save?.outcome?.kind === 'generation_moved' &&
      cardPuts(w, save).length === 0 &&
      raisesFrom(save)
      ? null
      : 'no raise stopped at the raise guard from a base that a newer switch left at its generation'
  },
  // A switch closes the dialog of a card whose only change is a raise, which
  // leaves the card clean; the load that follows does not bring it back.
  cardDialogClosedBySwitch: (w: World) => {
    const card = currentView(w)?.card
    return w.switches[0]?.outcome?.kind === 'saved' &&
      (w.stats.checks.S7dialogClosed ?? 0) > 0 &&
      card?.editing === true &&
      !card.dirty &&
      w.cardSaves.length === 0
      ? null
      : 'no switch closed the dialog of an open card, which a later load then reached'
  },
  // A switch leaves the card clean on a base that no answer holds: Manual from
  // the switch, and the policy from before another writer changed it. The next
  // change, made before a load comes, starts from that base.
  cardCleanOnKeptBase: (w: World) => {
    const record = w.switches[0]
    const base = currentView(w)?.card.base
    const answers = w.fake.log.map(entry =>
      blockOf(entry.kind === 'read' ? hostOfRead(entry) : (entry.response?.body as HostObject))
    )
    return record?.outcome?.kind === 'saved' &&
      base?.block?.modeCeiling === 'manual' &&
      base.keptBySwitch === record.id &&
      !answers.some(
        block =>
          block?.modeCeiling === 'manual' && block.defaultPolicy === base.block?.defaultPolicy
      )
      ? null
      : 'no change started from a base with the Manual of a switch and an older policy than its answer'
  },
  // The held path (spec §6.9 step 3): a per-tool first save creates the block
  // and this tab's switch writes Manual while a card first save runs; once
  // that save stops, both apply, in the order they settled.
  // The card's next Save lands on that base.
  cardHeldCreationThenSwitch: (w: World) => {
    const stop = w.cardSaves.find(item => item.outcome?.kind === 'switch_ran')
    const created = w.saves.find(item => item.press.firstSavePolicy === 'cli_only')
    const record = w.switches.find(item => item.outcome?.kind === 'saved')
    const view = stop ? w.views.get(stop.viewId) : undefined
    const atSettle = view?.card.applied.filter(item => item.step === stop?.settleStep) ?? []
    const createdAt =
      created?.outcome?.kind === 'saved' ? generationOfHost(created.outcome.stored) : undefined
    const switchAt =
      record?.outcome?.kind === 'saved' ? generationOfHost(record.outcome.stored) : undefined
    const next = w.cardSaves.find(
      item => stop !== undefined && item.id > stop.id && item.outcome?.kind === 'saved'
    )
    const nextBase = next?.press.base
    return stop &&
      created?.settleStep !== undefined &&
      record?.settleStep !== undefined &&
      (stop.settleStep ?? 0) > record.settleStep &&
      createdAt !== undefined &&
      switchAt !== undefined &&
      sameJson(atSettle, [
        { kind: 'tools', generation: createdAt, step: stop.settleStep },
        { kind: 'switch', generation: switchAt, step: stop.settleStep },
      ]) &&
      nextBase?.exists === true &&
      nextBase.generation === switchAt &&
      nextBase.block?.modeCeiling === 'manual' &&
      nextBase.block?.defaultPolicy === 'cli_only' &&
      cardPuts(w, next as CardSaveRecord).some(put => put.applied)
      ? null
      : 'no card save stopped with a held creation and switch, applied in that order, then landed on that base'
  },
  // B1g at send time: this tab's switch read is sent while the card's raise
  // PUT is in flight; the raise applies and its answer comes before the
  // read's. The run must not report Already Manual: it writes at the version
  // it read, meets a 409, reads the raise and writes Manual over it.
  cardB1gSentInFlight: (w: World) => {
    const record = w.switches.find(item => item.settledInInstance === true)
    const save = w.cardSaves.find(item => item.outcome?.kind === 'saved' && raisesFrom(item))
    const put = save ? cardPuts(w, save)[0] : undefined
    const read = record
      ? ownedReads(w, { kind: 'switch', id: record.id }).find(
          entry =>
            put !== undefined &&
            (w.sentTick.get(entry.seq) ?? 0) > (w.sentTick.get(put.seq) ?? Infinity) &&
            (w.deliveredTick.get(put.seq) ?? Infinity) <
              (w.deliveredTick.get(entry.seq) ?? Infinity) &&
            manualEverywhere(hostOfRead(entry))
        )
      : undefined
    const first = record ? writesOf(w, { kind: 'switch', id: record.id })[0] : undefined
    return record?.outcome?.kind === 'saved' &&
      read !== undefined &&
      first?.versionSent === put?.versionSent &&
      first?.response?.status === 409 &&
      blockOf(w.fake.stored('alpha'))?.modeCeiling === 'manual'
      ? null
      : 'the switch did not read Manual during a raise sent before it and answered first, then store Manual'
  },
  cardB1d: (w: World) => {
    const record = w.switches.find(
      item => item.outcome?.kind === 'saved' && item.settledInInstance === true
    )
    const next = w.cardSaves.find(
      item => record?.settleStep !== undefined && item.startStep > record.settleStep
    )
    const put = next ? cardPuts(w, next).at(-1) : undefined
    return record &&
      (w.stats.checks.L7 ?? 0) > 0 &&
      put !== undefined &&
      blockOf({ spec: sentSpec(put) })?.modeCeiling === 'manual'
      ? null
      : 'the switch did not move an open card to Manual before its next PUT, which holds Manual'
  },
  cardB1e: (w: World) => {
    const stop = w.cardSaves.find(
      item => item.outcome?.kind === 'generation_moved' && cardPuts(w, item).length === 0
    )
    const landed = w.cardSaves.find(
      item =>
        stop !== undefined &&
        item.id > stop.id &&
        item.press.guardLine &&
        item.outcome?.kind === 'saved' &&
        raisesFrom(item)
    )
    // Since the base: another writer raised, then a second tab's switch,
    // which saved, wrote Manual back, both before the stopped save.
    const elsewhere = w.switches.find(item => item.elsewhere && item.outcome?.kind === 'saved')
    const raise = w.timeline.find(
      event =>
        event.kind === 'external' &&
        stop !== undefined &&
        event.step > stop.press.base.step &&
        !manualEverywhere(event.after)
    )
    const back = w.timeline.find(
      event =>
        event.owner?.kind === 'switch' &&
        event.owner.id === elsewhere?.id &&
        manualEverywhere(event.after)
    )
    return stop &&
      landed &&
      raise !== undefined &&
      back !== undefined &&
      raise.step < back.step &&
      back.step < stop.startStep
      ? null
      : 'no raise stopped at the raise guard after a raise and a switch back, then landed from the dialog with its line'
  },
  cardB1g: (w: World) => {
    const record = w.switches.find(item => item.settledInInstance === true)
    const owner: Owner = { kind: 'switch', id: record?.id ?? 0 }
    // A read of the run found Manual while a card PUT that raises was held;
    // the run wrote at that version, and the released PUT was refused.
    const save = fencedRaises(w).find(item => item.record.id === record?.id)?.save
    return record?.outcome?.kind === 'saved' &&
      ownedReads(w, owner).some(read => manualEverywhere(hostOfRead(read))) &&
      save?.outcome?.kind === 'switch_ran' &&
      blockOf(w.fake.stored('alpha'))?.modeCeiling === 'manual'
      ? null
      : 'the switch did not write Manual at the version of a held raise of this tab, which then stopped'
  },
  cardNobodyRemovesCeiling: (w: World) => {
    const record = w.switches.find(item => item.outcome?.kind === 'saved')
    const raised = w.cardSaves.some(
      item => item.outcome?.kind === 'saved' && raisesFrom(item) && item.id === 1
    )
    const removing = w.cardSaves.find(
      item =>
        record?.settleStep !== undefined &&
        item.startStep > record.settleStep &&
        item.outcome?.kind === 'saved' &&
        // The dialog confirmed for it, before its PUT, listed Desktop alone.
        sameJson(item.press.labels, ['rpc']) &&
        cardPuts(w, item).some(put => {
          const sent = blockOf({ spec: sentSpec(put) })
          return (
            put.applied && sent?.modeCeiling === undefined && sent?.defaultPolicy === 'cli_only'
          )
        })
    )
    const stored = blockOf(w.fake.stored('alpha'))
    const onlyDesktop = SESSION_CHANNELS.every(type =>
      ownersOf(stored).every(
        owner => reachOf(stored, type, owner) === (type === 'rpc' ? 'allow_all' : 'manual')
      )
    )
    return raised && removing && onlyDesktop && stored?.modeCeiling === undefined
      ? null
      : 'no draft removed the ceiling under "Nobody (Desktop only)" after a raise and a switch, from a dialog that listed Desktop, leaving only Desktop above Manual'
  },
  cardB4s: (w: World) => {
    const view = currentView(w)
    const creation = view?.creations.find(item => item.kind === 'switch' || item.kind === 'save')
    const save = w.saves.find(
      item =>
        creation !== undefined &&
        item.press.base?.inherited === true &&
        item.startStep > creation.settleStep &&
        item.input.baseInherited === false &&
        item.outcome?.kind === 'saved' &&
        savePuts(w, item).every(put => {
          const read = freshReadOf(w, { kind: 'save', id: item.id }, put)
          const fresh = read ? blockOf(hostOfRead(read)) : undefined
          return sameJson(fresh?.defaultPolicy, blockOf({ spec: sentSpec(put) })?.defaultPolicy)
        })
    )
    const root = tabRoot()
    return save && root !== null && !inheritingShown(root)
      ? null
      : "no block creation of this tab ended the per-tool edit's inheriting state before its save"
  },
  cardB15: (w: World) => {
    // The codes of the PUT answer that decided the save, from the fake's log.
    const codesOf = (item: CardSaveRecord) => {
      const entry =
        item.outcome?.kind === 'saved'
          ? decidingAnswer(w, { kind: 'card', id: item.id }, item.outcome.stored as HostObject)
          : undefined
      return entry?.kind === 'write' ? approvalCodesOf(entry.response?.body) : []
    }
    const save = w.cardSaves.find(
      item =>
        item.settledInView === true &&
        codesOf(item).includes('approval_ceiling_lowered') &&
        codesOf(item).includes('approval_policy_restricted')
    )
    const notice = Array.from(
      cardRoot()?.querySelectorAll('.cu-host-approvals-tab__card-notice p') ?? []
    ).map(node => node.textContent ?? '')
    return save && warningSentences(codesOf(save)).every(sentence => notice.includes(sentence))
      ? null
      : 'no capping card save on a Host with an active channel showed each warning of its answer'
  },
  cardB16: (w: World) => {
    const record = w.switches[0]
    const outcome = record?.outcome
    const puts = record ? writesOf(w, { kind: 'switch', id: record.id }) : []
    const result =
      tabRoot()?.querySelector('.cu-host-approvals-tab__switch-result')?.textContent ?? ''
    return outcome?.kind === 'saved' &&
      outcome.created &&
      puts.length === 1 &&
      sameJson(w.fake.stored('alpha').spec.approval, { modeCeiling: 'manual' }) &&
      result.includes(CREATED_BLOCK_TEXT)
      ? null
      : 'the switch did not create { modeCeiling: manual } with the created-block result'
  },
  // S12 (B1 Ruling 46): a per-tool first save whose read came before this
  // tab's card first save created the block sends its policy after the
  // creation settled; control-api refuses it (409) and stores nothing, and
  // the retry stops at step 3.
  perToolStaleFirstSave: (w: World) => {
    const card = w.cardSaves.find(item => item.outcome?.kind === 'saved' && !item.press.base.exists)
    const save = w.saves.find(
      item =>
        item.press.firstSavePolicy !== undefined &&
        item.outcome?.kind === 'created_elsewhere' &&
        savePuts(w, item).some(
          put =>
            card?.settleLogLen !== undefined &&
            put.seq > card.settleLogLen &&
            put.response?.status === 409 &&
            !put.applied &&
            blockOf({ spec: sentSpec(put) })?.defaultPolicy === 'channel_users'
        )
    )
    return card && save
      ? null
      : 'no per-tool first save sent its policy on a read from before this tab created the block'
  },
  // S12's last sentence (B1 Ruling 48): the per-tool first save started before
  // this tab's switch created the block, another writer removed the block,
  // and the save's read, taken after that, stores its policy as a first save:
  // the agent inherits again.
  perToolFirstSaveAfterRemoval: (w: World) => {
    const record = w.switches.find(item => item.outcome?.kind === 'saved' && item.outcome.created)
    const removed = w.timeline.some(
      event =>
        event.kind === 'external' &&
        record?.settleStep !== undefined &&
        event.step > record.settleStep &&
        blockOf(event.before) !== undefined &&
        blockOf(event.after) === undefined
    )
    const save = w.saves.find(
      item =>
        record !== undefined &&
        item.startStep < record.startStep &&
        item.outcome?.kind === 'saved' &&
        policyOf(blockOf(item.outcome.stored)) === 'cli_only'
    )
    return record && removed && save
      ? null
      : 'no per-tool first save stored its policy after another writer removed the block this tab created'
  },
  // As above, with the removal between the switch PUT's apply and its answer.
  perToolFirstSaveRemovedBeforeAnswer: (w: World) => {
    const record = w.switches.find(item => item.outcome?.kind === 'saved' && item.outcome.created)
    const put = record ? writesOf(w, { kind: 'switch', id: record.id })[0] : undefined
    const applied = put ? applyEvent(w, put)?.step : undefined
    const removal = w.timeline.find(
      event =>
        event.kind === 'external' &&
        blockOf(event.before) !== undefined &&
        blockOf(event.after) === undefined
    )
    const save = w.saves.find(
      item =>
        item.outcome?.kind === 'saved' && policyOf(blockOf(item.outcome.stored)) === 'cli_only'
    )
    return record?.settleStep !== undefined &&
      applied !== undefined &&
      removal !== undefined &&
      removal.step > applied &&
      removal.step < record.settleStep &&
      save !== undefined
      ? null
      : 'no first save stored its policy after a removal between the switch PUT and its answer'
  },
  // B8 (U12i), S3card's no false success: an apiserver that ignores strict
  // field validation prunes the card's ceiling, and the save is not stored.
  cardPrunedNotStored: (w: World) => {
    const save = w.cardSaves.find(item => item.outcome?.kind === 'not_stored')
    const pruned = save
      ? cardPuts(w, save).some(put => {
          const event = applyEvent(w, put)
          return (
            event !== undefined &&
            blockOf({ spec: sentSpec(put) })?.modeCeiling === 'manual' &&
            blockOf(event.after)?.modeCeiling === undefined
          )
        })
      : false
    return pruned ? null : 'no card PUT was stored without its ceiling and reported not stored'
  },
  // S13emptyShown: an apiserver that ignores strict field validation stores
  // `{}` for the switch's PUT; the run says so, sends nothing more, and leaves it.
  switchLeavesEmptyShown: (w: World) => {
    const record = w.switches[0]
    const outcome = record?.outcome
    return outcome?.kind === 'failed' &&
      outcome.message === EMPTY_SETTINGS_STORED_MESSAGE &&
      outcome.fallback === null &&
      record.shown &&
      writesOf(w, { kind: 'switch', id: record.id }).length === 1 &&
      sameJson(w.fake.stored('alpha').spec.approval, {})
      ? null
      : 'the switch did not leave {} after one PUT and show the empty-settings failure'
  },
  switchStrictRefused: (w: World) => {
    const record = w.switches[0]
    const puts = record ? writesOf(w, { kind: 'switch', id: record.id }) : []
    const refused = puts.some(put => {
      const body = put.response?.body
      return (
        put.response?.status === 422 &&
        !put.applied &&
        isRecord(body) &&
        body.error === 'approval_field_unsupported'
      )
    })
    return refused &&
      record?.outcome?.kind === 'failed' &&
      w.fake.stored('alpha').spec.approval === undefined
      ? null
      : 'the switch was not refused by strict field validation on the older CRD'
  },
} satisfies Record<string, (w: World) => string | null>

function checkPin(w: World, pin: keyof typeof PINS | undefined): void {
  if (pin === undefined) return
  const missed = PINS[pin](w)
  if (missed !== null) flag(w, 'harness', `example ${pin} did not reach its case: ${missed}`)
}

// ── Fixed examples ──────────────────────────────────────────────────────────

/**
 * The scheduler of a fixed example: each release takes the next point the
 * script names (by label), when that point is waiting, and otherwise the
 * oldest waiting point. With no script it is first in, first out, so an
 * example runs the same way every time. A script that no longer matches the
 * requests the page sends still runs to the end on FIFO, and then fails the
 * run as a harness error (`checkScriptFollowed`): its example would no
 * longer reach the interleaving it pins.
 */
function scriptedScheduler(script: readonly string[] = []): fc.Scheduler {
  type Task = { id: number; label: string; status: 'pending' | 'resolved'; release: () => void }
  const tasks: Task[] = []
  const released: Task[] = []
  /** Scripted points released out of their turn (by FIFO before the script reached them). */
  const passedOver: string[] = []
  let cursor = 0
  const scheduler = {
    schedule<T>(task: Promise<T>, label = ''): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        tasks.push({
          id: tasks.length + 1,
          label,
          status: 'pending',
          release: () => void task.then(resolve, reject),
        })
      })
    },
    count: () => tasks.filter(task => task.status === 'pending').length,
    async waitOne(): Promise<void> {
      const waiting = tasks.filter(task => task.status === 'pending')
      if (waiting.length === 0) throw new Error('No task scheduled')
      // A scripted point FIFO already released is passed over, and reported.
      while (cursor < script.length && released.some(task => task.label === script[cursor])) {
        passedOver.push(script[cursor])
        cursor += 1
      }
      const scripted = waiting.find(task => task.label === script[cursor])
      if (scripted) cursor += 1
      const next = scripted ?? waiting[0]
      next.status = 'resolved'
      released.push(next)
      next.release()
    },
    report: () =>
      [...released, ...tasks.filter(task => task.status === 'pending')].map(task => ({
        status: task.status,
        schedulingType: 'promise' as const,
        taskId: task.id,
        label: task.label,
      })),
    /** The script's points it did not release in their turn: none when the example ran as written. */
    unfollowed: () => [...passedOver, ...script.slice(cursor)],
    toString: () => `scriptedScheduler(${JSON.stringify(script)})`,
    [fc.cloneMethod]: () => scriptedScheduler(script),
  }
  return scheduler as unknown as fc.Scheduler
}

/**
 * An example whose script no longer matches the requests the page sends would
 * pass without reaching its interleaving: that is a harness failure.
 */
function checkScriptFollowed(w: World): void {
  const unfollowed = (w.scheduler as { unfollowed?: () => string[] }).unfollowed?.() ?? []
  if (unfollowed.length > 0) {
    flag(w, 'harness', `the example's script was not followed: ${unfollowed.join(', ')}`)
  }
}

type Example = [fc.Scheduler, Setup, Array<fc.AsyncCommand<Model, World>>]

const OPEN_BLOCK: BlockSeed = {
  ceiling: 'allow_all',
  policy: null,
  tools: [],
  approvers: 0,
  probe: null,
}

/**
 * Scenarios run before the generated runs, each on a scripted (or FIFO)
 * scheduler. The first two are the regressions of two suite bugs that
 * generated runs found. The others pin interleavings that generated runs
 * reach only rarely; each property's mutant fails one of them.
 */
const EXAMPLES: Example[] = [
  // A suite bug a generated run found (seed 101, under an earlier version of
  // this file): the load a save's Host-changed notice sends is a load after the write,
  // though it is sent in the step the write settles in. Another writer then
  // removes the block before that load arrives, and the tab shows no block.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: OPEN_BLOCK, beta: null },
      random: 1,
      pin: 'noticeLoadAfterWrite',
    },
    [
      new SaveDraft([[2, 'required']], 'channel_users', true, false),
      new UntilSettled(16),
      new External('alpha', { kind: 'remove' }),
      new Step(8),
    ],
  ],
  // A suite bug a generated run found (seed 303, under an earlier version of
  // this file): a continuation and a save in its own tab settle in one step (both reads
  // time out together); the section's message is the second save's.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: null, beta: null },
      random: 2,
      pin: 'twoSavesOneStep',
    },
    [
      new ArmFault('alpha', 'read', 'hang'),
      new SaveDraft([[2, 'required']], 'cli_only', true, false),
      new Navigate('approval-settings'),
      new ArmFault('alpha', 'read', 'hang'),
      new SaveDraft([[2, 'required']], 'cli_only', true, false),
      new AdvanceClock(10_000),
    ],
  ],
  // S6 at the page level. A switch settles, and the load its notice sends
  // reads the Host before a per-tool save's PUT applies; the save settles,
  // its own notice's load fails (500), then that older load answers; a
  // second switch settles. The tools group keeps the save's values.
  [
    scriptedScheduler([
      'apply PUT alpha #5',
      'delivery PUT alpha #5',
      'arrival GET alpha/detail #7',
      'arrival GET alpha #6',
      'delivery GET alpha #6',
      'apply PUT alpha #8',
      'delivery PUT alpha #8',
      'delivery GET alpha/detail #7',
    ]),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'auto' }, beta: null },
      random: 3,
      pin: 'olderLoadAfterWrite',
    },
    [
      new Step(4),
      new SetToManual(false),
      new Step(2),
      new SaveDraft([[2, 'required']], 'cli_only', true, false),
      new Step(6),
      new ArmFault('alpha', 'load', '500'),
      new Step(2),
      new Step(2),
      new SetToManual(false),
    ],
  ],
  // S2: another writer changes `tools` after the section became dirty and
  // before its save reads the Host; the save stops (step 4), with no PUT.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: OPEN_BLOCK, beta: null },
      random: 4,
      pin: 'conflictBeforeWrite',
    },
    [
      new Step(4),
      new EditTools([[2, 'required']]),
      new External('alpha', { kind: 'tools', slot: 0, value: false }),
      new PressSave('cli_only', false),
    ],
  ],
  // S3: the PUT is answered by the proxy's 504 and not applied; the re-read
  // (step 13) does not hold the draft, so the save is not reported saved.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: OPEN_BLOCK, beta: null },
      random: 5,
      pin: 'unappliedProxy504',
    },
    [
      new Step(4),
      new ArmFault('alpha', 'put', 'unapplied-504'),
      new SaveDraft([[2, 'required']], 'cli_only', true, false),
    ],
  ],
  // S5: a kept page moves to beta while alpha's save runs; alpha's outcome
  // goes to the root toast, naming alpha, and nothing of it into beta's tab.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: OPEN_BLOCK, beta: OPEN_BLOCK },
      random: 6,
      pin: 'keptContinuation',
    },
    [
      new Step(4),
      new SaveDraft([[2, 'required']], 'cli_only', true, false),
      new SwitchAgent(true),
      new Step(12),
    ],
  ],
  // E20 and S7: while the loosening dialog is open, another writer raises the
  // ceiling, so shell_exec's Required → Default loosens at the write; the
  // save asks again (step 6) and writes only after that second dialog.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'manual', tools: [[0, true]] }, beta: null },
      random: 7,
      pin: 'reconfirmAtWrite',
    },
    [
      new Step(4),
      new SaveDraft(
        [
          [0, 'default'],
          [3, 'skip'],
        ],
        'cli_only',
        false,
        false
      ),
      new External('alpha', { kind: 'ceiling', value: 'auto' }),
      new ConfirmDialog(),
      new Step(2),
      new ConfirmDialog(),
    ],
  ],
  // E13 and E22: the PUT hangs, its 10 s timer ends it, the re-read finds the
  // draft not stored ("may not have applied"); control-api applies the PUT
  // later, and its version still matches.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: OPEN_BLOCK, beta: null },
      random: 8,
      pin: 'lateApply',
    },
    [
      new Step(4),
      new ArmFault('alpha', 'put', 'hang'),
      new SaveDraft([[2, 'required']], 'cli_only', true, false),
      new Step(2),
      new AdvanceClock(10_000),
      new Step(2),
      new ApplyLate(),
    ],
  ],
  // S3 on the success paths of §6.4 steps 4 and 13: the save's PUT meets a
  // 409, because another writer raised the ceiling and then stored the
  // draft's tools; the next read holds the draft, so the save is saved. Its
  // own PUT never applied, and the ceiling it copied is not stored. On this
  // path checkS3 holds the save to the leaves it owns, as steps 4 and 13 do;
  // a PUT of the save that applied is held to every leaf it sent.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'auto' }, beta: null },
      random: 9,
      pin: 'step4SuccessNoApply',
    },
    [
      new Step(4),
      new SaveDraft([[2, 'required']], 'cli_only', true, false),
      new Step(2),
      new External('alpha', { kind: 'ceiling', value: 'allow_all' }),
      new External('alpha', { kind: 'tools', slot: 2, value: true }),
      new Step(4),
    ],
  ],
  // E21 and S4: after the switch reports Manual, a writer outside the
  // Control UI raises the ceiling again.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'auto' }, beta: null },
      random: 10,
      pin: 'outsideRaiseAfterSwitch',
    },
    [
      new Step(4),
      new SetToManual(false),
      new UntilSettled(16),
      new External('alpha', { kind: 'ceiling', value: 'allow_all' }),
    ],
  ],
  // L1 and S6 on the settings group: the tab loaded alpha with no block, a
  // writer outside the tab then created one, and the switch saves Manual on
  // it. The load its notice sends fails, so the tab keeps its last load
  // composed with the switch's answer: the block exists, as the last settled
  // write says (spec §6.9), and the Highest mode shows what the switch stored
  // (the shrunk counterexample of seeds 4242 and 1643544292).
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: null, beta: null },
      random: 22,
      pin: 'switchOverStaleNoBlock',
    },
    [
      new Step(4),
      new External('alpha', { kind: 'create' }),
      new ArmFault('alpha', 'load', '500'),
      new SetToManual(false),
      new UntilSettled(16),
    ],
  ],
  // B16 (§6.3 B1, D6) and S4: an agent with no approval block. The switch's
  // one write creates `{ modeCeiling: 'manual' }`, and the result says so.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: null, beta: null },
      random: 20,
      pin: 'noBlockSwitch',
    },
    [new Step(4), new SetToManual(false), new UntilSettled(16)],
  ],
  // #1828 M1 and M2: a block of its own with no ceiling is not Manual for
  // Telegram, Slack and Teams, so the switch writes it; with a live bot,
  // control-api answers the lowered-ceiling warning, which the result shows.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: null }, beta: null },
      liveBot: ['alpha'],
      random: 21,
      pin: 'absentCeilingLiveBot',
    },
    [new Step(4), new SetToManual(false), new UntilSettled(16)],
  ],
  // L1 at rest: a save settles and the load its notice sends fails (500); the
  // tools group keeps what the save stored.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: OPEN_BLOCK, beta: null },
      random: 11,
      pin: 'refreshFailed',
    },
    [
      new Step(4),
      new ArmFault('alpha', 'load', '500'),
      new SaveDraft([[2, 'required']], 'cli_only', true, false),
    ],
  ],
  // L3: six status writes in a row each land just before the switch's PUT,
  // and the switch still saves Manual inside its 20 s budget.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'auto' }, beta: null },
      random: 12,
      pin: 'sixConflicts',
    },
    [new Step(4), new SwitchThroughConflicts(6)],
  ],
  // L4: the page moves to Overview while the switch runs; its outcome goes to
  // the root toast, naming the agent.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'auto' }, beta: null },
      random: 13,
      pin: 'switchContinuation',
    },
    [new Step(4), new SetToManual(false), new Navigate('overview'), new Step(10)],
  ],
  // E16 and S8: an Overview save sends its read; another writer lowers the
  // ceiling; the Approvals tab mounts and its load lands; then the save's
  // read answers, and its PUT, which carries the form's older version, is
  // refused (409).
  [
    scriptedScheduler([
      'arrival GET alpha #5',
      'arrival GET alpha/detail #6',
      'delivery GET alpha/detail #6',
      'delivery GET alpha #5',
    ]),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'auto' }, beta: null },
      random: 14,
      pin: 'olderSaveRefused',
    },
    [
      new OlderSave('overview'),
      new External('alpha', { kind: 'ceiling', value: 'manual' }),
      new Navigate('approval-settings'),
      new Step(10),
    ],
  ],
  // S3 on a first save: the admin chooses "Nobody (Desktop only)" in the
  // first-save dialog; the save stores that policy with the draft.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: null, beta: null },
      random: 15,
      pin: 'firstSavePolicy',
    },
    [new Step(4), new SaveDraft([[2, 'required']], 'cli_only', true, false)],
  ],
  // Continuations' root toasts (Ruling 67(2)): a save whose PUT hangs is left
  // for Overview and ends "may not have applied"; then a switch whose read
  // gets control-api's 403 is left the same way and fails. Each toast names
  // the agent, with its outcome's words and tone.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: OPEN_BLOCK, beta: null },
      random: 16,
      pin: 'continuationToasts',
    },
    [
      new Step(4),
      new ArmFault('alpha', 'put', 'hang'),
      new SaveDraft([[2, 'required']], 'cli_only', true, false),
      new Step(2),
      new Navigate('overview'),
      new AdvanceClock(10_000),
      new Step(4),
      new Navigate('approval-settings'),
      new ArmFault('alpha', 'read', '403'),
      new SetToManual(false),
      new Navigate('overview'),
      new Step(4),
    ],
  ],
  // L3 (Ruling 68, the review's probe): two of the switch's reads hang and
  // time out on its 8 s read timer while it meets conflicts, and its budget
  // runs out. The time went to the hung reads, not to conflicts, so L3 does
  // not hold the run. Example 12's jitter seed, as in the probe.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'auto' }, beta: null },
      random: 12,
      pin: 'hungReadSkipsL3',
    },
    [
      new Step(4),
      new ArmFault('alpha', 'read', 'hang'),
      new SwitchThroughConflicts(6),
      new ArmFault('alpha', 'read', 'hang'),
    ],
  ],
  // S2's base (harness; seed 383083814 found it): an edit session takes its
  // base with the block. The block is removed outside, and the switch's
  // notice load puts the inheriting banner on the tab while the section
  // still edits from its base. A row set back to the base, then another
  // changed, must keep that session's base. The switch's PUT is refused
  // (403): since PR B1 a switch that writes would create the block again
  // (§6.3 B1, D6), and the tab would not show the banner.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, probe: true }, beta: null },
      random: 18,
      pin: 'baseKeptAfterRemoval',
    },
    [
      new Step(4),
      new EditTools([[2, 'skip']]),
      new External('alpha', { kind: 'remove' }),
      new ArmFault('alpha', 'put', '403'),
      new SetToManual(false),
      new Step(6),
      new EditTools([
        [2, 'default'],
        [1, 'required'],
      ]),
    ],
  ],
  // L4 for a failure after a PUT that may have stored Manual: the proxy
  // answers the switch's first PUT with a 504, and control-api refuses the
  // next one (403). The tab and its toast say Manual may have been saved.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'auto' }, beta: null },
      random: 19,
      pin: 'switchMaybeSaved',
    },
    [
      new Step(4),
      new ArmFault('alpha', 'put', '504'),
      new SetToManual(false),
      new Step(4),
      new ArmFault('alpha', 'put', '403'),
    ],
  ],
  // ── The Modes and channels card (PR B1, Task 20) ──────────────────────────
  // B1a (U1): a raising card PUT is sent; before it applies another writer
  // stores Manual, so it meets a 409, and the retry's base check stops it.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'auto' }, beta: null },
      random: 31,
      pin: 'cardB1a',
    },
    [
      new Step(4),
      new CardSaveDraft([{ kind: 'mode', mode: 'allow_all' }], true),
      new Step(2),
      new External('alpha', { kind: 'ceiling', value: 'manual' }),
      new UntilSettled(16),
    ],
  ],
  // B1b (U2): the dirty card's base shows Auto; a second Approvals tab of
  // this browser runs the switch, whose notice load reaches the dirty card;
  // Save stops at its base check with no PUT.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'auto' }, beta: null },
      random: 32,
      pin: 'cardB1b',
    },
    [
      new Step(4),
      new CardEdit(),
      new CardSetPolicy('cli_only'),
      new SwitchElsewhere('alpha'),
      new Step(12),
      new CardSave(),
      new UntilSettled(8),
    ],
  ],
  // B1c (U3), S14fence: the base shows Manual; the card's raise PUT hangs and
  // the browser gives it up; the switch then finds Manual at the version that
  // PUT carries and writes Manual there; control-api refuses the abandoned
  // raise when it reaches it afterwards.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'manual' }, beta: null },
      random: 33,
      pin: 'cardB1c',
    },
    [
      new Step(4),
      new ArmFault('alpha', 'put', 'hang'),
      new CardSaveDraft([{ kind: 'mode', mode: 'auto' }], true),
      new Step(2),
      new AdvanceClock(10_000),
      new UntilSettled(8),
      new SetToManual(false),
      new UntilSettled(16),
      new ApplyLate(),
      new Step(4),
    ],
  ],
  // S4's first fenced case, within one tab (D5s, U24): the base shows Manual
  // and Save is pressed; the card's read arrives; this tab's switch reads
  // Manual and that answer reaches the browser first (Already Manual, no PUT
  // in flight); the card's read is then delivered, and the switch check stops
  // the raise before its PUT.
  [
    scriptedScheduler([
      'arrival GET alpha #4',
      'arrival GET alpha #5',
      'delivery GET alpha #5',
      'delivery GET alpha #4',
    ]),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'manual' }, beta: null },
      random: 47,
      pin: 'cardSwitchCheckAlready',
    },
    [
      new Step(4),
      new CardSaveDraft([{ kind: 'mode', mode: 'auto' }], true),
      new SetToManual(false),
      new UntilSettled(16),
      new Step(6),
    ],
  ],
  // Spec A4's base: the card is clean at generation 1 (Manual); another
  // writer raises (generation 2); a second tab's switch writes Manual
  // (generation 3), and its answer is delivered; the card turns dirty with a
  // raise before the load that notice sends reaches it, which then keeps the
  // dirty base. The base is the load the card showed, at generation 1, so the
  // raise stops at the raise guard.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'manual' }, beta: null },
      random: 48,
      pin: 'cardStaleBaseGuard',
    },
    [
      new Step(4),
      new CardEdit(),
      new External('alpha', { kind: 'ceiling', value: 'allow_all' }),
      new SwitchElsewhere('alpha'),
      new Step(4),
      new CardSetHighestMode('auto'),
      // The notice's load now reaches the dirty card, which keeps its base.
      new Step(2),
      new CardSave(),
      new CardConfirm(),
      new Step(6),
    ],
  ],
  // The held path: on an agent with no approval settings the
  // card's first save is confirmed and its read is held; the per-tool section
  // saves a first save with "Nobody (Desktop only)", which creates the block;
  // this tab's switch then writes Manual. The card's read is released: the
  // save stops at the switch check, then the held creation and the held
  // switch apply, in that order. The card's next Save lands on that base.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: null, beta: null },
      random: 49,
      pin: 'cardHeldCreationThenSwitch',
    },
    [
      new Step(4),
      new CardSaveDraft([{ kind: 'policy', policy: 'channel_users' }], false),
      new ArmFault('alpha', 'read', 'hold'),
      new CardConfirm(),
      new Step(1),
      new PerToolFirstSave('cli_only', 1),
      new UntilSettled(16),
      new SetToManual(false),
      new UntilSettled(16),
      new ReleaseHold(),
      new Step(8),
      new CardSave(),
      new Step(8),
    ],
  ],
  // B1g at send time: the card's raise PUT is sent; this tab's switch then
  // sends its read, which finds Manual; the raise applies and is answered (the
  // save settles) before the switch's read is delivered.
  [
    scriptedScheduler([
      'arrival GET alpha #4',
      'delivery GET alpha #4',
      'arrival GET alpha #6',
      'apply PUT alpha #5',
      'delivery PUT alpha #5',
      'delivery GET alpha #6',
    ]),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'manual' }, beta: null },
      random: 52,
      pin: 'cardB1gSentInFlight',
    },
    [
      new Step(4),
      new CardSaveDraft([{ kind: 'mode', mode: 'auto' }], true),
      new Step(2),
      new SetToManual(false),
      new UntilSettled(16),
      new UntilSettled(16),
    ],
  ],
  // B1c with a held PUT: as cardB1c, with the raise PUT held before its apply,
  // aborted by its 10 s timer, and released after the switch ended.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'manual' }, beta: null },
      random: 56,
      pin: 'cardB1cHeldAbandoned',
    },
    [
      new Step(4),
      new ArmFault('alpha', 'put', 'hold'),
      new CardSaveDraft([{ kind: 'mode', mode: 'auto' }], true),
      new Step(2),
      new AdvanceClock(10_000),
      new UntilSettled(8),
      new Step(4),
      new SetToManual(false),
      new UntilSettled(16),
      new Step(4),
      new ReleaseHold(),
      new Step(4),
    ],
  ],
  // S14fence after a lost answer: as above, and the proxy answers the switch's
  // first PUT with a 504 that stored nothing. Its retry finds Manual at the
  // raise's version still, and writes again before it ends.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'manual' }, beta: null },
      random: 57,
      pin: 'cardFenceAfterLostAnswer',
    },
    [
      new Step(4),
      new ArmFault('alpha', 'put', 'hold'),
      new CardSaveDraft([{ kind: 'mode', mode: 'auto' }], true),
      new Step(2),
      new AdvanceClock(10_000),
      new UntilSettled(8),
      new Step(4),
      new ArmFault('alpha', 'put', 'unapplied-504'),
      new SetToManual(false),
      new Step(4),
      new AdvanceClock(3_000),
      new UntilSettled(16),
      new Step(4),
      new ReleaseHold(),
      new Step(4),
    ],
  ],
  // cardBaseSwitchStale: the card's raise is confirmed; this tab's switch reads
  // Manual at generation 1 and ends first, held under the save; another writer
  // changes the spec outside the card; the save's read then finds generation 2
  // and stops at the raise guard, whose dialog asks again. The held switch is
  // older than that base: the draft stays at Auto, and the dialog stays.
  [
    scriptedScheduler([
      'arrival GET alpha #5',
      'delivery GET alpha #5',
      'arrival GET alpha #4',
      'delivery GET alpha #4',
    ]),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'manual' }, beta: null },
      random: 58,
      pin: 'cardStaleSwitchEvent',
    },
    [
      new Step(4),
      new CardSaveDraft([{ kind: 'mode', mode: 'auto' }], true),
      new SetToManual(false),
      new Step(2),
      new ExternalSpec('alpha'),
      new Step(6),
    ],
  ],
  // cardBaseSwitchRead: the card is dirty at generation 1; another writer
  // changes the spec outside the card (generation 2); this tab's switch finds
  // Manual there. The base keeps generation 1, so the raise the admin then
  // confirms stops at the raise guard and asks again.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'manual' }, beta: null },
      random: 59,
      pin: 'cardSwitchKeepsBase',
    },
    [
      new Step(4),
      new CardEdit(),
      new CardSetSwitch('telegram', false),
      new ExternalSpec('alpha'),
      new SetToManual(false),
      new UntilSettled(16),
      new Step(4),
      new CardSetHighestMode('auto'),
      new CardSave(),
      new CardConfirm(),
      new Step(4),
    ],
  ],
  // S7dialogClosed: the card's only change is a raise, and its dialog is open;
  // this tab's switch closes it and leaves the card clean, which then takes
  // the load that follows. The dialog stays closed.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'auto' }, beta: null },
      random: 60,
      pin: 'cardDialogClosedBySwitch',
    },
    [
      new Step(4),
      new CardEdit(),
      new CardSetHighestMode('allow_all'),
      new CardSave(),
      new SetToManual(false),
      new UntilSettled(16),
      new Step(8),
    ],
  ],
  // The card's only change is a raise; another writer changes the policy; this
  // tab's switch writes Manual, which leaves the card clean with the policy it
  // had. The admin changes a chat type before the load that follows arrives.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'auto' }, beta: null },
      random: 61,
      pin: 'cardCleanOnKeptBase',
    },
    [
      new Step(4),
      new CardEdit(),
      new CardSetHighestMode('allow_all'),
      new External('alpha', { kind: 'policy', value: 'cli_only' }),
      new SetToManual(false),
      new UntilSettled(16),
      new CardSetSwitch('telegram', false),
    ],
  ],
  // B1d (U4), L7: this tab's switch saves Manual while the card is in Edit
  // with a raise; the draft's highest mode becomes Manual, and the next Save
  // sends Manual.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'auto' }, beta: null },
      random: 34,
      pin: 'cardB1d',
    },
    [
      new Step(4),
      new CardEdit(),
      new CardSetHighestMode('allow_all'),
      new CardSetPolicy('cli_only'),
      new SetToManual(false),
      new UntilSettled(16),
      new Step(4),
      new CardSave(),
      new UntilSettled(16),
    ],
  ],
  // B1e (U3g): since Edit another writer raised the ceiling and a second
  // tab's switch brought it back; the raise stops at the raise guard with no
  // PUT, the dialog asks again with its line, and confirming lands it.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'manual' }, beta: null },
      random: 35,
      pin: 'cardB1e',
    },
    [
      new Step(4),
      new CardEdit(),
      new CardSetHighestMode('auto'),
      new External('alpha', { kind: 'ceiling', value: 'allow_all' }),
      new SwitchElsewhere('alpha'),
      new Step(12),
      new CardSave(),
      new CardConfirm(),
      new UntilSettled(8),
      new CardConfirm(),
      new UntilSettled(16),
    ],
  ],
  // B1g (U24w), F23: the card's raise PUT is held before its apply; this
  // tab's switch reads Manual meanwhile and writes Manual at that version at
  // once; the raise is then released and refused, and its save stops.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'manual' }, beta: null },
      random: 36,
      pin: 'cardB1g',
    },
    [
      new Step(4),
      new ArmFault('alpha', 'put', 'hold'),
      new CardSaveDraft([{ kind: 'mode', mode: 'auto' }], true),
      new Step(2),
      new SetToManual(false),
      new UntilSettled(16),
      new ReleaseHold(),
      new UntilSettled(16),
      new Step(6),
    ],
  ],
  // S4 over outcomes: a raise, then the switch, then a draft that removes
  // modeCeiling under "Nobody (Desktop only)": its dialog lists Desktop, it
  // lands, and Desktop alone can go above Manual, up to Allow all.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'manual' }, beta: null },
      random: 37,
      pin: 'cardNobodyRemovesCeiling',
    },
    [
      new Step(4),
      new CardSaveDraft([{ kind: 'mode', mode: 'auto' }], true),
      new UntilSettled(16),
      new SetToManual(false),
      new UntilSettled(16),
      new Step(4),
      new CardSaveDraft(
        [
          { kind: 'policy', policy: 'cli_only' },
          { kind: 'mode', mode: 'fixed_channels_only' },
        ],
        true
      ),
      new UntilSettled(16),
    ],
  ],
  // B4s (U23), S11, S12: on an agent with no approval settings the per-tool
  // section is dirty; this tab's switch creates the block; the section's
  // next Save is no first save and sends no policy.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: null, beta: null },
      random: 38,
      pin: 'cardB4s',
    },
    [
      new Step(4),
      new EditTools([[2, 'required']]),
      new SetToManual(false),
      new UntilSettled(16),
      new Step(4),
      new PressSave('cli_only', false),
      new UntilSettled(16),
    ],
  ],
  // B15 (U18), L6: a card save that lowers the ceiling and restricts the
  // policy on an agent with an active Telegram, Slack or Teams channel; each
  // warning of its answer shows in the card.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: { ...OPEN_BLOCK, ceiling: 'allow_all' }, beta: null },
      liveBot: ['alpha'],
      random: 39,
      pin: 'cardB15',
    },
    [
      new Step(4),
      new CardSaveDraft(
        [
          { kind: 'mode', mode: 'manual' },
          { kind: 'policy', policy: 'cli_only' },
        ],
        true
      ),
      new UntilSettled(16),
      new Step(4),
    ],
  ],
  // B16 (U19): the switch on an agent with no approval settings creates
  // `{ modeCeiling: 'manual' }`, and the result says so.
  [
    scriptedScheduler(),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: null, beta: null },
      random: 40,
      pin: 'cardB16',
    },
    [new Step(4), new SetToManual(false), new UntilSettled(16)],
  ],
  // S12 over stored state (B1 Ruling 46, see checkS12): this tab's card
  // first save and per-tool first save run together on an agent with no
  // approval settings; the per-tool read arrives before the card's PUT
  // creates the block and is answered after the card save settled.
  [
    scriptedScheduler([
      'arrival GET alpha #5',
      'arrival GET alpha #4',
      'delivery GET alpha #4',
      'apply PUT alpha #6',
      'delivery PUT alpha #6',
      'delivery GET alpha #5',
    ]),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: null, beta: null },
      random: 45,
      pin: 'perToolStaleFirstSave',
    },
    [
      new Step(4),
      new CardSaveDraft([{ kind: 'policy', policy: 'cli_only' }], true),
      new PerToolFirstSave('channel_users', 1),
      new UntilSettled(16),
      new UntilSettled(16),
    ],
  ],
  // S12's last sentence (B1 Ruling 48, see checkS12): a per-tool first save is
  // pressed; this tab's switch creates the block before the save's read
  // arrives; another writer then removes the block; the save's read finds
  // none, so the agent inherits again, and the save stores its policy.
  [
    scriptedScheduler([
      'arrival GET alpha #5',
      'delivery GET alpha #5',
      'apply PUT alpha #6',
      'delivery PUT alpha #6',
    ]),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: null, beta: null },
      random: 46,
      pin: 'perToolFirstSaveAfterRemoval',
    },
    [
      new Step(4),
      new PerToolFirstSave('cli_only', 1),
      new SetToManual(false),
      new Step(4),
      new External('alpha', { kind: 'remove' }),
      new UntilSettled(16),
      new UntilSettled(16),
    ],
  ],
  // As above, with the outside removal between the switch PUT's apply and its
  // answer: S12removedSince's window opens at the creating write's apply.
  [
    scriptedScheduler([
      'arrival GET alpha #5',
      'delivery GET alpha #5',
      'apply PUT alpha #6',
      'arrival GET alpha #4',
      'delivery PUT alpha #6',
      'delivery GET alpha #4',
    ]),
    {
      crd: 'current',
      start: 'alpha',
      blocks: { alpha: null, beta: null },
      random: 50,
      pin: 'perToolFirstSaveRemovedBeforeAnswer',
    },
    [
      new Step(4),
      new PerToolFirstSave('cli_only', 1),
      new SetToManual(false),
      new Step(3),
      new External('alpha', { kind: 'remove' }),
      new UntilSettled(16),
      new UntilSettled(16),
    ],
  ],
  // B8 (U12i): no strict field validation on the older CRD; the card's Manual
  // is pruned, and the save reports it not stored, with what is live.
  [
    scriptedScheduler(),
    {
      crd: 'v0.12.1',
      ignoresStrict: true,
      start: 'alpha',
      blocks: { alpha: OPEN_BLOCK, beta: null },
      random: 44,
      pin: 'cardPrunedNotStored',
    },
    [
      new Step(4),
      new CardSaveDraft([{ kind: 'mode', mode: 'manual' }], true),
      new UntilSettled(16),
    ],
  ],
  // S13emptyShown (B16i, U38f): no strict field validation, an agent with no
  // block; the switch's PUT stores `{}`. The run shows the empty-settings
  // failure and sends nothing more, and `{}` stays.
  [
    scriptedScheduler(),
    {
      crd: 'v0.12.1',
      ignoresStrict: true,
      start: 'alpha',
      blocks: { alpha: null, beta: null },
      random: 42,
      pin: 'switchLeavesEmptyShown',
    },
    [new Step(4), new SetToManual(false), new UntilSettled(16), new Step(4)],
  ],
  // S13's first clause (U29): with strict field validation, the switch's PUT
  // on the older CRD is refused, and nothing is stored.
  [
    scriptedScheduler(),
    {
      crd: 'v0.12.1',
      start: 'alpha',
      blocks: { alpha: null, beta: null },
      random: 43,
      pin: 'switchStrictRefused',
    },
    [new Step(4), new SetToManual(false), new UntilSettled(16)],
  ],
]

/** PR B1's checks, each counted by name at least once per suite run (plan Task 20). */
const CARD_CHECKS: readonly string[] = [
  'S2card',
  'S3card',
  'S4cardAfterSwitch',
  'S7card',
  'S7dialogClosed',
  'S10',
  'S11',
  'S12',
  'S12staleRead',
  'S12removedSince',
  'S13',
  'S13strict',
  'S13emptyShown',
  'S14fence',
  'S14noFence',
  'L6',
  'L7',
  'cardBaseCreation',
  'cardBaseSwitch',
  'cardBaseSwitchStale',
  'cardBaseSwitchRead',
]

const SEED = Number(process.env.APPROVAL_MODEL_SEED ?? Date.now() % 2_147_483_647)
const TEST_TIMEOUT_MS = (NUM_RUNS + EXAMPLES.length) * TIMEOUT_MS_PER_RUN
/**
 * Ruling 70: shrinking a failure stops this long before the test timeout. The
 * run then fails with its message and the smallest counterexample found so
 * far. The deadline is checked between shrink candidates only, so a candidate
 * still running at the timeout would end as "Test timed out"; the margin
 * covers the slowest single run seen (2.5 s), and the first failure's message
 * is logged before shrinking starts in any case.
 */
const REPORT_MARGIN_MS = 20_000

describe('approval settings — property suite (spec §7 A4, A6)', () => {
  beforeEach(() => resetApprovalTestState())
  afterEach(() => {
    tracking.save = null
    tracking.manual = null
    tracking.card = null
    resetApprovalTestState()
    vi.unstubAllGlobals()
  })
  afterAll(() => {
    const sorted = [...totals.ms].sort((a, b) => a - b)
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0
    console.info(
      `approval property suite: seed=${SEED} runs=${totals.runs} median=${median}ms ` +
        `max=${sorted.at(-1) ?? 0}ms total=${sorted.reduce((sum, ms) => sum + ms, 0)}ms\n` +
        `events ${JSON.stringify(totals.stats.events)}\nchecks ${JSON.stringify(totals.stats.checks)}`
    )
  })

  it(
    'keeps S1–S8, S10–S14 and L1–L7 for generated interleavings of E1–E23 and the card F-events',
    async () => {
      console.info(`approval property suite: seed=${SEED} numRuns=${NUM_RUNS}`)
      const shrinkUntil = Date.now() + TEST_TIMEOUT_MS - REPORT_MARGIN_MS
      let runIndex = -1
      let failed = false
      await fc.assert(
        fc.asyncProperty(
          fc.scheduler(),
          setupArb,
          fc.commands(commandArbs, {
            maxCommands: MAX_COMMANDS,
            size: 'max',
            // With APPROVAL_MODEL_PATH, replays a shrunk failure's commands.
            ...(process.env.APPROVAL_MODEL_REPLAY
              ? { replayPath: process.env.APPROVAL_MODEL_REPLAY }
              : {}),
          }),
          async (scheduler, setup, commands) => {
            // Ruling 70: past the deadline each further shrink candidate is
            // skipped untried, so fast-check ends at once with the smallest
            // failure it has found.
            if (failed && Date.now() > shrinkUntil) fc.pre(false)
            if (!failed) runIndex += 1
            try {
              await runOnce(scheduler, setup, commands)
            } catch (error) {
              if (!failed) {
                failed = true
                // Logged before shrinking starts, so the failure shows even
                // if what follows is cut short.
                const path = process.env.APPROVAL_MODEL_PATH ?? String(runIndex)
                console.error(
                  `approval property suite: first failure, seed=${SEED} path=${path}\n` +
                    (error instanceof Error ? error.message : String(error))
                )
              }
              throw error
            }
          }
        ),
        {
          // fast-check counts the examples, which run first, in numRuns.
          numRuns: NUM_RUNS + EXAMPLES.length,
          seed: SEED,
          examples: EXAMPLES,
          // For mutant runs: report the first counterexample without shrinking it.
          endOnFailure: process.env.APPROVAL_MODEL_NO_SHRINK === '1',
          // Replays one run of a reported failure (its seed and path).
          ...(process.env.APPROVAL_MODEL_PATH ? { path: process.env.APPROVAL_MODEL_PATH } : {}),
        }
      )
      expect(totals.runs).toBeGreaterThan(0)
      // Every property was checked at least once, so none passed vacuously.
      // The fixed examples feed each one, so this holds with
      // APPROVAL_MODEL_RUNS=0 too: a generator change cannot starve one. A
      // replay (APPROVAL_MODEL_PATH) is not held to it: fast-check then skips
      // the values before the path, the fixed examples among them, and runs
      // only what the path names, so a passing replay could fail here.
      if (!process.env.APPROVAL_MODEL_PATH) {
        const properties = [1, 2, 3, 4, 5, 6, 7, 8]
          .map(n => `S${n}`)
          .concat([1, 2, 3, 4, 5].map(n => `L${n}`))
          // PR B1's card (spec §7 PR B A4); S13 also by each of its clauses.
          .concat(CARD_CHECKS)
        expect(
          properties.filter(property => (totals.stats.checks[property] ?? 0) < 1),
          `properties never checked (checks ${JSON.stringify(totals.stats.checks)})`
        ).toEqual([])
      }
    },
    TEST_TIMEOUT_MS
  )
})

/** One run: a world from the setup, the commands, the drain, and the checks at rest. */
async function runOnce(
  scheduler: fc.Scheduler,
  setup: Setup,
  commands: Iterable<fc.AsyncCommand<Model, World>>
): Promise<void> {
  const started = Date.now()
  const world = await startWorld(scheduler, setup)
  try {
    await fc.asyncModelRun(() => ({ model: {}, real: world }), commands)
    await drain(world)
    checkScriptFollowed(world)
    checkPin(world, setup.pin)
    checkAtRest(world)
    totals.runs += 1
    totals.ms.push(Date.now() - started)
    addStats(totals.stats, world.stats)
  } finally {
    await stopWorld(world)
  }
}

import type { ReactNode, Ref } from 'react'
import type { ToastOptions } from '@components/Toast/types'
import type { HostResource } from '@lib/api'
import type { HighestMode, MessagingChannel, SessionChannelType } from '@lib/approvalEffective'
import type { CardLooseningLine } from '@lib/approvalLoosening'
import type { ApprovalDisplayView, ApprovalTabState } from '@lib/hostApprovalDisplay'
import type {
  CardPolicyChoice,
  OffSwitchOutcome,
  SettingsBase,
  SettingsDraft,
  SettingsSaveInput,
  SettingsSaveOutcome,
} from '@lib/hostApprovalSave'

export interface HostApprovalsTabProps {
  /**
   * The agent (Host) the tab shows. A kept instance given another agent shows
   * that agent from its own first load: nothing of the previous one stays.
   */
  host: string
  /**
   * Called when the admin presses the tab's Retry, alongside the tab's own
   * reload. The host page uses it to retry its own read of the agent if that
   * read failed; the tab reads nothing of the page's state.
   */
  onRetry?: () => void
}

/**
 * What the tab shows for one agent. A new view, with a new display state,
 * starts whenever the tab is given another agent; its `host` and `state` never
 * change after that.
 */
export interface ApprovalsTabView {
  host: string
  /** The agent's display state (lib/hostApprovalDisplay): load epochs, write groups. */
  state: ApprovalTabState
  /**
   * `state.view().host` as of the last load or write the state applied: null
   * until a load applies.
   */
  snapshot: HostResource | null
  /**
   * `state.view().settingsSource`, from the same call as `snapshot`: the
   * block existence and generation of the load or write that last seeded the
   * settings group. Null until a load applies.
   */
  settingsSource: ApprovalDisplayView['settingsSource'] | null
  /**
   * Whether the newest load has not settled, applied or failed. It is the Save
   * release the per-tool section waits for, so Save re-enables once the
   * newest load has settled, even a failed one.
   */
  loadPending: boolean
  /**
   * The failure of the last load that settled, for the tab's banner. It stays
   * while a newer load runs, until that load settles; null once a load
   * applied.
   */
  loadError: string | null
  /**
   * The outcome of the last "Set to Manual now" this tab ran that settled
   * while it showed this agent. Null until one does, and
   * from the next press until that run settles.
   */
  switchResult: OffSwitchOutcome | null
  /**
   * The last "Set to Manual now" run of this tab that stored Manual or found
   * it while the tab showed this agent, as the Modes and channels card takes
   * it (spec section 6.3 B1, D5). Null until one does; a failed run leaves it
   * as it was.
   */
  switchEvent: ModesCardOwnWrite | null
  /**
   * The last per-tool save of this tab that saved while the tab showed this
   * agent, as the Modes and channels card takes it (spec section 6.9, card
   * state; D3g). Null until one does.
   */
  ownToolsWrite: ModesCardOwnWrite | null
}

/** A load's end, as the tab applies it. */
export type LoadResult = { kind: 'answered'; host: unknown } | { kind: 'failed'; error: unknown }

/**
 * A root toast: for an outcome the tab no longer shows (after it unmounted or
 * moved to another agent), or for a failed "Set to Manual now".
 */
export interface ContinuationToast {
  message: string
  options: ToastOptions
}

export interface OffSwitchProps {
  /** The agent the tab shows. */
  host: string
  /** The outcome to show (`ApprovalsTabView.switchResult`). */
  result: OffSwitchOutcome | null
  /** Starts the switch for `host`. Called only while no switch runs for it. */
  onSetManual: () => void
}

/** A run that stored Manual or found it. */
export interface SavedResultProps {
  outcome: Extract<OffSwitchOutcome, { kind: 'saved' | 'already' }>
}

/** A run that failed. */
export type FailedOffSwitch = Extract<OffSwitchOutcome, { kind: 'failed' }>

export interface FailedResultProps {
  outcome: FailedOffSwitch
}

export interface ReadRowProps {
  label: string
  /** The row's value, shown first. */
  value: ReactNode
  /** Notes under the value, each its own paragraph; a note's text is its key. */
  notes?: readonly string[]
  children?: ReactNode
}

export interface ResultRowProps {
  /** The approval block the lines read. */
  block: Record<string, unknown>
  /** The policy is the cluster default's, which the page cannot show (`resultLineOf`). */
  policyFromClusterDefault: boolean
  /** The notes under a chat type's line; none when absent. */
  notesOf?: (channel: SessionChannelType) => readonly string[]
}

export interface LoadErrorBannerProps {
  message: string
  /** A load is running: Retry waits for it to settle. */
  pending: boolean
  onRetry: () => void
}

/**
 * The Modes and channels card's draft: what the admin edits (spec section 6.9,
 * card state). Edit seeds it from the base.
 */
export type CardDraft = {
  highestMode: HighestMode
  /**
   * The chosen "Who can run above Manual from a channel". Null while none is
   * selected: on an agent with no settings of its own, or a stored policy that
   * is none of the three. Save then needs a choice.
   */
  policy: CardPolicyChoice | null
  /**
   * `listedText` is the "Listed people" text area, one ID per line; Edit seeds
   * it with the stored array as stored, joined with a line break.
   */
  channels: Record<
    MessagingChannel,
    { allowModeChange: boolean; enabled: boolean; listedText: string }
  >
}

export type ModesCardState = {
  /** The composed Host the card last took. */
  stored: HostResource | null
  /** What the admin saw: the values, existence and generation a save runs on. */
  base: SettingsBase
  draft: CardDraft
  editing: boolean
  /** Each Edit starts a new edit session; `close` ends only the one it names. */
  editSession: number
  /** §6.9 card state: an open, clean card that took different values says so. */
  changedElsewhere: boolean
  /**
   * §6.3 B1 (D5): a switch run of this tab moved the open card's highest mode;
   * the kind of its outcome picks the notice (`SWITCH_NOTICES`). The card has
   * one notice: this and `changedElsewhere` are never both set, and the later
   * event's notice replaces the earlier one, except that a switch whose stored
   * Host brought a clean card another writer's change leaves "changed
   * elsewhere" (B1 Ruling 37). An edit of the draft ends either.
   */
  switchNotice: 'saved' | 'already' | null
  /**
   * The `seq` of the last switch event applied to the card (0 before one). A
   * confirmation dialog shows only while this is the value it was opened with
   * (`ModesCardDialogState`), so every new state of the card carries it on. A
   * per-tool write, and a write that changes nothing, do not move it.
   */
  switchApplied: number
}

/** What the tab passes the card. */
export type ModesCardInput = {
  /** `view().host` of the tab's display state. */
  stored: HostResource | null
  /** `view().settingsSource`, from the same `view()` call as `stored`. */
  source: ApprovalDisplayView['settingsSource']
  /**
   * A save of this card runs. An own write of this tab that comes meanwhile is
   * held, with its stored Host, and applied once the save has settled (spec
   * section 6.9 step 3).
   */
  saving: boolean
  /**
   * This tab's last switch event and its last per-tool save that saved, each
   * null before one. A new one comes in the render that brings its stored Host
   * as new data, which tells this tab's own change from another writer's
   * (B1 Ruling 37). The hook takes each once, by its `seq`.
   */
  switchEvent: ModesCardOwnWrite | null
  ownToolsWrite: ModesCardOwnWrite | null
}

/** One message of the "Listed people" parser, on its line (counted from 1, blank lines too). */
export type ListedPeopleMessage = { line: number; message: string }

/**
 * A channel's "Listed people" as the card reads them. Only a list the admin
 * changed is validated (spec section 6.2): an unchanged one has no errors
 * and no hints.
 */
export type ListedPeopleState = {
  /**
   * What Save sends for the channel: the base list when unchanged, or when a
   * hidden list has an error; else the entries as typed.
   */
  approvers: string[]
  /**
   * Errors of a changed list. They block Save while "Only listed people" is
   * chosen; under another policy they keep the list out of it.
   */
  errors: ListedPeopleMessage[]
  /** Hints of a changed list; they never block Save. */
  hints: ListedPeopleMessage[]
}

export type ModesCard = {
  state: ModesCardState
  /** The draft differs from the base on effective values, or a policy was chosen with no block. */
  isDirty: boolean
  /** What Save sends; null while an error, a missing policy or an unknown policy blocks Save. */
  saveInput: SettingsDraft | null
  /** Each channel's listed people, with the errors and hints the edit view shows. */
  listed: Record<MessagingChannel, ListedPeopleState>
  /**
   * The block the draft stands for: the block Save would build on the base,
   * with the base's own `defaultPolicy` (or none) while no policy is chosen.
   * The edit view's Result lines read it.
   */
  draftBlock: Record<string, unknown>
  edit(): void
  cancel(): void
  close(editSession: number): void
  setHighestMode(mode: HighestMode): void
  setPolicy(policy: CardPolicyChoice): void
  setSwitch(channel: MessagingChannel, on: boolean): void
  setListedText(channel: MessagingChannel, text: string): void
  unblock(channel: MessagingChannel): void
  /** A raise-guard stop (§6.9 step 6): the stop's read generation becomes the base's. */
  applyGuardStop(generation: number): void
}

/**
 * A write of this tab that reaches the Modes and channels card: a "Set to
 * Manual now" run that stored Manual or found it (`origin: 'switch'`, spec
 * section 6.3 B1), or a per-tool save that saved (`origin: 'tools'`, spec
 * section 6.9, card state, D3g).
 */
export type ModesCardOwnWrite = {
  /** One count for both origins, in the order the writes settled. */
  seq: number
  origin: 'switch' | 'tools'
  /** `already`: a switch run that found Manual and wrote nothing. */
  kind: 'saved' | 'already'
  /** The Host of the write's own answer, or of the read that decided it. */
  stored: HostResource
  /** This write created the agent's approval block. */
  created: boolean
  /**
   * The generation of the read under the PUT whose answer decided; undefined
   * when a later read decided, or for a read with no generation. For `already`
   * it is the generation of `stored`. Only a write whose read had the card's
   * base generation moves that generation.
   */
  readGeneration: number | undefined
}

/** The card's edit view (spec section 6.2, "Edit view"). */
export type ModesCardEditProps = {
  card: ModesCard
  /** The tab's newest load has not settled: the Save release. */
  loadPending: boolean
  /** A save of this card runs: Save, Cancel and every control are disabled. */
  saving: boolean
  onSave: () => void
  onCancel: () => void
}

/** What a card save reports when it ends (`ModesCardProps.onSettled`). */
export type ModesCardSettleInfo = {
  /** The save's base had no `spec.approval`: a saved one created the block. */
  firstSave: boolean
  /**
   * The card that ran the save still shows its agent, and shows the outcome
   * itself. False when that card is gone (the tab dropped it, or shows
   * another agent), or for a raise-guard stop its dialog can no longer ask
   * again: no card on screen shows it, so the tab's root toast does.
   */
  shown: boolean
  /**
   * A saved outcome's notice (spec section 6.9 step 10): the sentences of its
   * answer's approval warnings, then the lowering sentences, then the manifest
   * warning when the notice has any. [] for every other outcome.
   */
  notice: readonly string[]
  /**
   * A `created_elsewhere` stop whose block a write of this tab created while
   * the save ran (`ownBlockCreations` above the count taken at Save, as of
   * the save's end): the root toast then gives `BLOCK_CREATED_SAVE_AGAIN_TEXT`
   * (spec section 6.9 steps 3 and 10; B1 Ruling 40). The card's own banner reads
   * the count again at each render (`ModesCardMessage.creationsAtSave`).
   * False for every other outcome.
   */
  createdHere: boolean
}

/**
 * One card save, as captured when Save was pressed (spec section 6.9 step 1).
 * A save confirmed in the dialog runs on the card's base generation at the
 * confirm, not the captured one.
 */
export type ModesCardSaveRun = {
  input: SettingsSaveInput
  /** The block Save builds from the base and the draft (`ModesCard.draftBlock`). */
  built: Record<string, unknown>
  /** The edit session the save started in. */
  editSession: number
  /** The `onSettled` of the render where Save was pressed. */
  report: ModesCardProps['onSettled']
  /**
   * `ownBlockCreations` when Save was pressed: a count above it when the save
   * stops at the inheritance check means this tab created the block meanwhile.
   */
  creationsAtSave: number
}

/**
 * The card's confirmation dialog, for one save; `guard` after a raise-guard
 * stop. `pair` holds the blocks its lines were computed from, which its cells
 * read: the base and the block Save builds, or a `reconfirm`'s own pair.
 * `switchApplied` is the card's (`ModesCardState`) when the dialog was opened:
 * once a switch event has been applied, the dialog no longer shows (D5).
 */
export type ModesCardDialogState = {
  run: ModesCardSaveRun
  guard: boolean
  pair: { before: Record<string, unknown> | undefined; after: Record<string, unknown> }
  switchApplied: number
}

/**
 * An outcome the card's error banner shows: every one that is not a success
 * or a raise-guard stop (which asks again, or goes to the root toast).
 */
export type ModesCardMessage = {
  outcome: Exclude<SettingsSaveOutcome, { kind: 'saved' | 'generation_moved' }>
  /** An `error` raised in the edit session still open: offer Retry, which is Save. */
  retry: boolean
  /**
   * `ownBlockCreations` when the save's Save was pressed. While the banner
   * shows a `created_elsewhere` stop, a count above it means a write of this
   * tab created the block, and the banner says to save again
   * (`BLOCK_CREATED_SAVE_AGAIN_TEXT`, spec section 6.9 step 3). It is read at
   * each render, so a creating write whose answer comes after the stop still
   * changes the text (B1 Ruling 41).
   */
  creationsAtSave: number
}

export type ModesCardDialogProps = {
  /** The lines to confirm (spec section 6.6). */
  lines: readonly CardLooseningLine[]
  /**
   * The block the lines run from: the base's, or a `reconfirm`'s fresh block;
   * undefined on a first save, whose Telegram, Slack and Teams read "Depends on…".
   */
  before: Record<string, unknown> | undefined
  /** The block the lines run to: `ModesCard.draftBlock` as captured at Save, or a `reconfirm`'s. */
  after: Record<string, unknown>
  /** The base had no `spec.approval`: the dialog always shows, with the cluster-default note. */
  firstSave: boolean
  /** The raise guard stopped the save: its line shows above the table. */
  guard: boolean
  onCancel: () => void
  onConfirm: () => void
}

/** What the tab passes the Modes and channels card. */
export type ModesCardProps = {
  /** The agent the tab shows. */
  host: string
  /** `view().host` of the tab's display state. */
  stored: HostResource | null
  /** `view().settingsSource`, from the same `view()` call as `stored`. */
  source: ApprovalDisplayView['settingsSource']
  /** The tab's newest load has not settled: the Save release. */
  loadPending: boolean
  /**
   * Block-creating writes of this tab instance so far: the card's own first
   * saves, the per-tool first saves and the "Set to Manual now" runs that
   * created the block.
   */
  ownBlockCreations: number
  /** The card's heading, which the tab focuses after a Retry that loads. */
  headingRef?: Ref<HTMLHeadingElement>
  /** The last switch run of this tab that stored Manual or found it; null before one. */
  switchEvent: ModesCardOwnWrite | null
  /** The last per-tool save of this tab that saved; null before one. */
  ownToolsWrite: ModesCardOwnWrite | null
  /**
   * Every card save that ends: not a stop whose dialog asks again in the same
   * edit session (`reconfirm`, and the raise guard's `generation_moved`).
   */
  onSettled: (outcome: SettingsSaveOutcome, info: ModesCardSettleInfo) => void
}

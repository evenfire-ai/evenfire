import type { RefObject } from 'react'
import type { HostResource } from '@lib/api'
import type { EffectiveApproval } from '@lib/approvalEffective'
import type { LooseningItem } from '@lib/approvalLoosening'
import type { CodeDefault, NativeToolMeta } from '@lib/approvalNativeTools'
import type { ToolsSaveInput, ToolsSaveOutcome } from '@lib/hostApprovalSave'

export type RowState = 'default' | 'required' | 'skip'

/** A custom row is always set: Required or Skip. Removing it is Default. */
export type CustomRowState = Exclude<RowState, 'default'>

export type ApprovalCeiling = EffectiveApproval['modeCeiling']

/** The policy a first save writes: one of the two the first-save dialog offers. */
export type FirstSavePolicy = NonNullable<ToolsSaveInput['firstSavePolicy']>

export interface HostApprovalSectionProps {
  /** The agent (Host) the section shows and saves. */
  host: string
  /**
   * The Host the tab shows for `host`, or null while it has none: the
   * Approvals tab renders the section only once it has shown an agent, and
   * passes null while a kept page moves to another agent, until that agent's
   * first load. If that first load fails, the tab drops the section (it has
   * no stored base to edit from) and shows a new one later. A save
   * the dropped section was running still reports through `onSettled`, and
   * the tab then sends its outcome to the root toast, naming the agent. The
   * section takes `stored` as described in `useApprovalToolsSection`.
   */
  stored: HostResource | null
  /** Whether that Host has no `spec.approval` of its own: a save is a first save. */
  inherited: boolean
  /**
   * The block-creating writes of this tab instance: the switch runs that
   * created the block, the card's first saves and the per-tool first saves.
   * The count never goes down, and the section counts from the value it
   * mounts with. When it moves up, a write of this tab created the block
   * (spec section 6.9, "When a write of this instance creates the block"):
   * an open dialog of a first save (the policy dialog, or the loosening
   * dialog after a policy choice) closes with `BLOCK_CREATED_SAVE_AGAIN_TEXT`, an
   * edit still dirty stops inheriting with its draft kept, so its next Save
   * writes no policy, and a running first save that stops at the inheritance
   * check says to save again (step 3). The section's own first save moves it
   * too; that save has closed its edit session by then. The count is the tab
   * instance's, and a kept section moves between agents, so the section counts
   * each rise for the agent it shows then (`CreditedCreations`): a save's stop
   * says to save again only after writes counted for its own agent (B1 Ruling 45).
   */
  ownBlockCreations: number
  /** The ceiling Desktop chats run under, for the loosening dialog's items. */
  ceiling: ApprovalCeiling
  /**
   * Told the outcome of each save that ends: `saved`, or the outcome that
   * stopped it. A `reconfirm` is reported only when the loosening dialog
   * cannot ask again: the section has unmounted, shows another agent, or the
   * edit session that started the save is no longer the open one. That save
   * ends with nothing written and its draft gone, so the tab can say it needs
   * confirming again (`RECONFIRM_NOT_SENT_MESSAGE`); on the same agent the
   * section shows that message itself. Otherwise the dialog asks again and the
   * save goes on: it ends after the admin confirms, or ends unreported, with
   * nothing written, if they go back. A Retry after an error is a new save. It
   * is the callback the section was rendered with when Save was pressed, so
   * its closure names the save's agent, and it is called even when the
   * section has since unmounted or shows another agent. `info.firstSave` is
   * whether the save ran on a base with no approval block: it created the
   * block, with the policy the first-save dialog chose. `info.createdHere` is
   * whether a `created_elsewhere` stop came after a block-creating write of
   * this tab for the save's agent since Save, as of the save's end: the tab's
   * root toast then gives step 3's own text (spec section 6.9 step 3; B1 Ruling
   * 45). The section's own message reads the count again at each render.
   */
  onSettled: (outcome: ToolsSaveOutcome, info: { firstSave: boolean; createdHere: boolean }) => void
  /**
   * The Save release: true while the tab's
   * newest load of this agent has not settled, applied or failed. Save stays
   * disabled while it is true; Cancel and the rows do not wait for it. A tab
   * that loads after a save sets it from inside `onSettled`, so no frame shows
   * Save enabled between the save settling and that load starting. Absent
   * means no load is pending.
   */
  loadPending?: boolean
}

/** What the section last took from its props. */
export interface ApprovalToolsStored {
  host: HostResource | null
  inherited: boolean
}

/** The stored tools when Edit was pressed: what the save is built on. */
export interface ApprovalToolsBase {
  /** `spec.approval.tools` as stored, for the save's base check; undefined when there was none. */
  tools: Record<string, unknown> | undefined
  /**
   * Whether there was no approval block: the save is a first save. A write of
   * this tab that created the block ends it for an edit still dirty
   * (`ownBlockCreations`).
   */
  inherited: boolean
}

/** The overrides the admin wants: true is Required, false is Skip, absent is Default. */
export type ApprovalToolsDraft = Record<string, boolean>

export interface ApprovalToolsSectionState {
  stored: ApprovalToolsStored
  base: ApprovalToolsBase
  draft: ApprovalToolsDraft
  editing: boolean
  /** The current edit session's token. Each Edit takes the next one. */
  editSession: number
}

export interface ApprovalToolsSection {
  state: ApprovalToolsSectionState
  /** Opens a new edit session on the stored data. */
  edit(): void
  /** Ends the edit session and drops the draft. */
  cancel(): void
  /** Ends the edit session only if `editSession` is still the current one. */
  close(editSession: number): void
  setRow(name: string, state: RowState): void
  addCustom(name: string, state: CustomRowState): void
  removeCustom(name: string): void
  /** Whether the draft differs from the base on effective values. */
  isDirty: boolean
}

/** One run of the save protocol, and what its outcome is checked against. */
export interface SaveRun {
  input: ToolsSaveInput
  /** The edit session the save started in. */
  editSession: number
  /** The `onSettled` of the render where Save was pressed. */
  report: HostApprovalSectionProps['onSettled']
  /**
   * The block-creating writes of this tab counted for the save's agent when
   * Save was pressed (`CreditedCreations`): a count above it when the save
   * stops at the inheritance check means a write of this tab created that
   * agent's block (spec section 6.9 step 3).
   */
  creationsAtSave: number
}

/**
 * The tab's `ownBlockCreations` as the section last saw it (`seen`), and each
 * rise counted for the agent the section showed when it came (`byAgent`).
 */
export interface CreditedCreations {
  seen: number
  byAgent: ReadonlyMap<string, number>
}

/** The dialog the section shows: the first save's policy, then the loosening items. */
export type SectionDialog =
  | {
      kind: 'first_save'
      editSession: number
      report: SaveRun['report']
      creationsAtSave: SaveRun['creationsAtSave']
    }
  | { kind: 'loosening'; items: LooseningItem[]; run: SaveRun }

/**
 * A save's outcome as the section shows it: the outcomes that end with a
 * message, a `reconfirm` the loosening dialog could not ask again included.
 */
export type SectionMessage = Exclude<ToolsSaveOutcome, { kind: 'saved' }>

export interface ShownMessage {
  /**
   * The outcome. A first-save dialog that a block-creating write of this tab
   * closed shows as the stop its save would meet, `created_elsewhere`.
   */
  outcome: SectionMessage
  /**
   * For an error raised in the edit session still open: offer Retry. Retry is
   * Save: it saves the draft as it is when pressed, through the same dialogs,
   * and is disabled whenever Save is.
   */
  retry?: boolean
  /**
   * The writes counted for the save's agent when Save was pressed
   * (`SaveRun.creationsAtSave`). While the message shows, a
   * `created_elsewhere` reads `BLOCK_CREATED_SAVE_AGAIN_TEXT` whenever the
   * count for that agent now is above it (spec section 6.9 step 3), read at
   * each render, so a creating write of this tab whose answer comes after the
   * stop still counts. A message belongs to the agent it was raised for.
   */
  creationsAtSave: number
}

export interface ReadViewProps {
  stored: ApprovalToolsStored
  ceiling: ApprovalCeiling
}

export interface ReadRowProps {
  name: string
  required: boolean
  ceiling: ApprovalCeiling
}

export interface EditViewProps {
  draft: ApprovalToolsDraft
  /** The ceiling Desktop chats run under, for each row's live loosening mark. */
  ceiling: ApprovalCeiling
  saving: boolean
  onSetRow: ApprovalToolsSection['setRow']
  onAddCustom: ApprovalToolsSection['addCustom']
  onRemoveCustom: ApprovalToolsSection['removeCustom']
}

export interface EditRowProps {
  tool: NativeToolMeta
  state: RowState
  ceiling: ApprovalCeiling
  disabled: boolean
  onChange: ApprovalToolsSection['setRow']
}

export interface OverrideMarkProps {
  name: string
  /** The row's override: true is Required, false is Skip, undefined is Default. */
  override: boolean | undefined
  ceiling: ApprovalCeiling
}

export interface AddCustomToolProps {
  customNames: readonly string[]
  disabled: boolean
  onAdd: ApprovalToolsSection['addCustom']
}

export interface OutcomeMessageProps {
  message: ShownMessage
  /** The writes counted for the agent the section shows now, compared with `message.creationsAtSave`. */
  creations: number
  messageRef: RefObject<HTMLDivElement>
  /** Retry is disabled whenever Save is. */
  retryDisabled: boolean
  onRetry: () => void
}

/** The outcomes of a save that stopped before its write landed, with a reason to give. */
export type SaveStop = Extract<
  ToolsSaveOutcome,
  { kind: 'conflict' | 'created_elsewhere' | 'unsupported' | 'refused' | 'error' | 'gave_up' }
>

export interface SaveOutcomeBodyProps {
  /** An outcome both cards can show; a `reconfirm` reads the same whatever it would ask. */
  outcome: Exclude<SectionMessage, { kind: 'reconfirm' }> | { kind: 'reconfirm' }
  /** What the caller says of a `conflict`. */
  conflictText: string
  /**
   * A write of this tab created the block a `created_elsewhere` stopped at:
   * it says to save again (`BLOCK_CREATED_SAVE_AGAIN_TEXT`).
   */
  createdHere: boolean
  /** Retry after an `error`; null while it is not offered. */
  retry: { disabled: boolean; onRetry: () => void } | null
}

export interface FirstSaveDialogProps {
  open: boolean
  onCancel: () => void
  onSave: (policy: FirstSavePolicy) => void
}

export interface LooseningDialogProps {
  open: boolean
  items: readonly LooseningItem[]
  /** The draft being saved, to tell a removed row from one set to Skip. */
  draft: ApprovalToolsDraft
  onCancel: () => void
  onConfirm: () => void
}

/** What a loosening item's text is built from. */
export interface LooseningItemSubject {
  /** The tool's name. */
  name: string
  /** The draft no longer holds an override for it. */
  removed: boolean
  /** The tool's conditional-default text, when it has one. */
  conditions?: string
}

export type { CodeDefault, NativeToolMeta }

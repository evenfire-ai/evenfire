import { useCallback, useMemo, useState } from 'react'
import type { HostResource } from '@lib/api'
import { approvalBlockOf, effectiveApproval, toolsEqual } from '@lib/approvalEffective'
import { isPlainObject } from '@lib/unknownValue'
import type {
  ApprovalToolsBase,
  ApprovalToolsDraft,
  ApprovalToolsSection,
  ApprovalToolsSectionState,
  ApprovalToolsStored,
  CustomRowState,
  RowState,
} from './types'

/** A Host's name: what tells one agent's data from another's. */
function hostName(host: HostResource | null): string | null {
  const name = host?.metadata?.name
  return typeof name === 'string' && name.length > 0 ? name : null
}

/** The base a save builds on: the stored `tools` as the protocol compares them (`saveTools`, step 4). */
function baseOf(stored: ApprovalToolsStored): ApprovalToolsBase {
  if (stored.inherited) return { tools: undefined, inherited: true }
  const tools = approvalBlockOf(stored.host)?.tools
  return { tools: isPlainObject(tools) ? { ...tools } : undefined, inherited: false }
}

/**
 * The overrides a row can show, on effective values: true and false as
 * stored; absent and null are Default. A value the CRD schema refuses
 * (it types them as boolean) shows as Default on both sides of the dirty check.
 */
function draftOf(tools: Record<string, unknown> | undefined): ApprovalToolsDraft {
  return effectiveApproval({ tools }).tools
}

/** The section with no edit open on `stored`: base and draft follow it. */
function settledOn(
  stored: ApprovalToolsStored,
  editing: boolean,
  editSession: number
): ApprovalToolsSectionState {
  const base = baseOf(stored)
  return { stored, base, draft: draftOf(base.tools), editing, editSession }
}

function isDirty(state: ApprovalToolsSectionState): boolean {
  return !toolsEqual(draftOf(state.base.tools), state.draft)
}

/**
 * New data from the tab: a clean section takes it as stored, base and draft;
 * a dirty one updates stored only, so the base stays what it was when editing
 * started, and a save writes only over that base. Another agent's data, or
 * none, ends the edit
 * session: a draft never moves from one agent to another.
 */
function take(
  previous: ApprovalToolsSectionState,
  stored: ApprovalToolsStored
): ApprovalToolsSectionState {
  const name = hostName(stored.host)
  const sameHost = name !== null && name === hostName(previous.stored.host)
  if (!sameHost) return settledOn(stored, false, previous.editSession)
  if (!isDirty(previous)) return settledOn(stored, previous.editing, previous.editSession)
  return { ...previous, stored }
}

/**
 * A write of this tab created the block (spec section 6.9, "When a write of
 * this instance creates the block"): a section still dirty after taking that
 * write's data stops inheriting. Its base `tools` and its draft stay, so its
 * next Save is an ordinary save and writes no policy (S12). A clean section
 * has taken the write's data as its base already, and Edit starts from the
 * data the tab shows.
 */
function takeOwnBlockCreation(previous: ApprovalToolsSectionState): ApprovalToolsSectionState {
  if (!previous.base.inherited || !isDirty(previous)) return previous
  return { ...previous, base: { ...previous.base, inherited: false } }
}

function withDraft(
  previous: ApprovalToolsSectionState,
  change: (draft: ApprovalToolsDraft) => void
): ApprovalToolsSectionState {
  if (!previous.editing) return previous
  const draft = { ...previous.draft }
  change(draft)
  return { ...previous, draft }
}

/**
 * The block-creating writes of this tab the section has taken (it counts from
 * the value it mounts with), and whether one waits for a save to settle.
 */
type Creations = { taken: number; held: boolean }

/**
 * The per-tool section's state, `{ stored, base, draft, editing }`: `stored`
 * is what the section last took from its props, `base` is
 * `stored` when Edit was pressed, and `draft` is the edit. Each Edit starts a
 * new edit session with its own token; `close` ends only the session it names.
 *
 * New props are taken while rendering, so no frame shows the old data with the
 * new props. In one render the new data is taken first, then the rule for a
 * block-creating write of this tab (`ownBlockCreations` moved up). While a
 * save of the section runs (`saving`), that rule waits until the save has
 * settled (spec section 6.9 step 3); the running save keeps what it captured
 * at Save.
 */
export function useApprovalToolsSection(
  stored: HostResource | null,
  inherited: boolean,
  ownBlockCreations: number,
  saving: boolean
): ApprovalToolsSection {
  const [state, setState] = useState<ApprovalToolsSectionState>(() =>
    settledOn({ host: stored, inherited }, false, 0)
  )
  const [creations, setCreations] = useState<Creations>(() => ({
    taken: ownBlockCreations,
    held: false,
  }))
  const newData = state.stored.host !== stored || state.stored.inherited !== inherited
  const created = ownBlockCreations > creations.taken || creations.held
  const applyCreation = created && !saving
  if (newData || applyCreation) {
    setState(previous => {
      const next =
        previous.stored.host === stored && previous.stored.inherited === inherited
          ? previous
          : take(previous, { host: stored, inherited })
      return applyCreation ? takeOwnBlockCreation(next) : next
    })
  }
  const held = created && saving
  if (creations.taken !== ownBlockCreations || creations.held !== held) {
    setCreations({ taken: ownBlockCreations, held })
  }

  const edit = useCallback(() => {
    setState(previous => settledOn(previous.stored, true, previous.editSession + 1))
  }, [])

  const cancel = useCallback(() => {
    setState(previous =>
      previous.editing ? settledOn(previous.stored, false, previous.editSession) : previous
    )
  }, [])

  const close = useCallback((editSession: number) => {
    setState(previous =>
      previous.editing && previous.editSession === editSession
        ? settledOn(previous.stored, false, previous.editSession)
        : previous
    )
  }, [])

  const setRow = useCallback((name: string, rowState: RowState) => {
    setState(previous =>
      withDraft(previous, draft => {
        if (rowState === 'default') delete draft[name]
        else draft[name] = rowState === 'required'
      })
    )
  }, [])

  const addCustom = useCallback((name: string, rowState: CustomRowState) => {
    setState(previous =>
      withDraft(previous, draft => {
        draft[name] = rowState === 'required'
      })
    )
  }, [])

  const removeCustom = useCallback((name: string) => {
    setState(previous =>
      withDraft(previous, draft => {
        delete draft[name]
      })
    )
  }, [])

  const dirty = useMemo(() => isDirty(state), [state])

  return { state, edit, cancel, close, setRow, addCustom, removeCustom, isDirty: dirty }
}

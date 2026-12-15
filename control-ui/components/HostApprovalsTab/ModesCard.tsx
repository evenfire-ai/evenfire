'use client'

import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import {
  BLOCK_CREATED_SAVE_AGAIN_TEXT,
  CLUSTER_DEFAULT_TEXT,
  RECONFIRM_NOT_SENT_MESSAGE,
} from '@components/HostApprovalSection/constants'
import { Button } from '@components/ui'
import type { HostResource } from '@lib/api'
import {
  type MessagingChannel,
  type SessionChannelType,
  approvalBlockOf,
  cardSettingsOf,
  effectiveApproval,
} from '@lib/approvalEffective'
import { cardLooseningLines, cardLowerings } from '@lib/approvalLoosening'
import {
  APPROVAL_CREATED_ELSEWHERE_MESSAGE,
  SWITCH_RAN_MESSAGE,
  type SettingsBase,
  type SettingsSaveOutcome,
  type SwitchMark,
  approvalWarningSentences,
  fieldsUnsupportedMessage,
  isSettingManual,
  notStoredMessage,
  saveSettings,
  switchRunsStarted,
} from '@lib/hostApprovalSave'
import { getProviderDisplayLabel } from '@lib/llm'
import { messageOf } from '@lib/unknownValue'
import { ModesCardDialog } from './ModesCardDialog'
import { ModesCardEdit } from './ModesCardEdit'
import { NeverAskList, ReadRow, ResultRow, manualDescriptionOf } from './ReadViews'
import { manifestSignal, manifestWarningText } from './banners'
import {
  ALLOW_ALL_DESCRIPTION,
  AUTO_DESCRIPTION,
  CARD_CONFLICT_MESSAGE,
  CHANNEL_SETTINGS_NOTE,
  EDIT_LABEL,
  FIXED_CHANNELS_ONLY_LABEL,
  FIXED_CHANNELS_ONLY_NOTE,
  FIXED_CHANNEL_ALLOW_ALL_DESCRIPTION,
  HIGHEST_MODE_LABEL,
  JUDGE_DEFAULT_MODEL,
  JUDGE_LABEL,
  JUDGE_NOTE,
  LEFT_ALLOW_ALL_SENTENCE,
  LOWERED_TO_MANUAL_SENTENCE,
  MODES_CARD_TITLE,
  MODE_LABELS,
  RETRY_LABEL,
  SAVE_REFUSED_TEXT,
  WHO_CAN_RAISE_LABEL,
  listedPeopleNote,
  policyText,
  refusedFieldText,
  storedNowText,
} from './constants'
import type {
  ModesCardDialogState,
  ModesCardMessage,
  ModesCardProps,
  ModesCardSaveRun,
  ModesCardSwitchEvent,
} from './types'
import { useModesCard } from './useModesCard'

type Block = Record<string, unknown>

/**
 * The Highest mode row: the mode and its full description, and whether a chat
 * runs at Manual under it, so the row lists the tools that never ask. With no
 * stored `modeCeiling`, mcp-host reads the ceiling per channel: Allow all for
 * Telegram, Slack and Teams, with no approval step there, and Manual for
 * Desktop and email.
 */
function highestModeRow(block: Block): { value: string; notes: string[]; manualApplies: boolean } {
  const highestMode = cardSettingsOf(block).highestMode
  switch (highestMode) {
    case 'fixed_channels_only':
      return {
        value: FIXED_CHANNELS_ONLY_LABEL,
        notes: [FIXED_CHANNELS_ONLY_NOTE, FIXED_CHANNEL_ALLOW_ALL_DESCRIPTION],
        manualApplies: true,
      }
    case 'manual':
      return {
        value: MODE_LABELS.manual,
        notes: [manualDescriptionOf(block, false)],
        manualApplies: true,
      }
    case 'auto':
      return { value: MODE_LABELS.auto, notes: [AUTO_DESCRIPTION], manualApplies: false }
    case 'allow_all':
      return { value: MODE_LABELS.allow_all, notes: [ALLOW_ALL_DESCRIPTION], manualApplies: false }
  }
}

/**
 * The Host's chat provider and its stored judge model, shown without a badge.
 * An absent provider is OpenAI, as the Models & creds tab reads it.
 */
function judgeText(host: HostResource, model: string | null): string {
  const provider = host.spec?.model?.provider
  const label = getProviderDisplayLabel(
    typeof provider === 'string' && provider.trim() ? provider.trim() : 'openai'
  )
  return `${label} · ${model ?? JUDGE_DEFAULT_MODEL}`
}

/**
 * The line under a channel's Result line: under a stored "Only listed
 * people", the people listed for it, the same distinct, non-empty entries
 * the line counts. None for Desktop, which has no list, and none for a
 * channel that lists no one.
 */
function listedNotes(
  block: Block,
  channel: SessionChannelType,
  listedPolicy: boolean
): readonly string[] {
  if (!listedPolicy || channel === 'rpc') return []
  const messaging = channel as MessagingChannel
  const people = effectiveApproval(block).channels[messaging].approvers.filter(id => id !== '')
  return people.length > 0 ? [listedPeopleNote(people, messaging === 'email')] : []
}

/**
 * The read view (spec section 6.2, "Read view") of the card's base: the
 * highest mode, the shell judge, the policy, and each chat type's Result line.
 */
function ReadView({
  block,
  inheriting,
  shown,
}: {
  block: Block
  inheriting: boolean
  shown: HostResource
}) {
  const approval = effectiveApproval(block)
  const mode = highestModeRow(block)
  // The judge works in Auto, which a session can reach only under a stored
  // Auto or Allow all ceiling.
  const judged = approval.modeCeilingSet && approval.modeCeiling !== 'manual'
  // An agent with no approval settings of its own takes its policy from the
  // cluster default, which the page cannot show.
  const listedPolicy = !inheriting && approval.policy === 'designated_approvers'
  return (
    <>
      <dl className="cu-host-approvals-tab__rows">
        <ReadRow label={HIGHEST_MODE_LABEL} notes={mode.notes} value={mode.value}>
          {mode.manualApplies ? <NeverAskList /> : null}
        </ReadRow>
        {judged ? (
          <ReadRow
            label={JUDGE_LABEL}
            notes={[JUDGE_NOTE]}
            value={judgeText(shown, approval.shellClassifierModel)}
          />
        ) : null}
        <ReadRow
          label={WHO_CAN_RAISE_LABEL}
          value={inheriting ? CLUSTER_DEFAULT_TEXT : policyText(approval.policy)}
        />
        <ResultRow
          block={block}
          notesOf={channel => listedNotes(block, channel, listedPolicy)}
          policyFromClusterDefault={inheriting}
        />
      </dl>
      <p className="cu-host-approvals-tab__note">{CHANNEL_SETTINGS_NOTE}</p>
    </>
  )
}

/**
 * The block a save measures its lines and lowerings from: none on a first
 * save (lib/approvalLoosening). A base whose block exists but held no values
 * to read (the composed Host had none) is read as the code defaults, as the
 * build reads it (`buildSettingsBlock`).
 */
function measuredFrom(base: SettingsBase): Record<string, unknown> | undefined {
  return base.blockExists ? (base.block ?? {}) : undefined
}

/** "Set to Manual now" in this browser tab now: the switch check's mark (spec section 6.3 B1). */
function switchMarkOf(host: string): SwitchMark {
  return { runningAtSave: isSettingManual(host), startedAtSave: switchRunsStarted(host) }
}

/**
 * A saved outcome's notice (spec section 6.9 step 10): the sentence of each
 * approval warning of its answer, then, each under its condition, the two
 * lowering sentences, from the captured base to the stored block (on a first
 * save, no claim for Telegram, Slack and Teams, whose cluster default the
 * page cannot read: B1 Ruling 34, `cardLowerings`). A notice
 * with any sentence adds, on a manifest-managed agent, the manifest warning
 * the switch's result shows (section 6.7), taken the way the switch takes it
 * (`switchManifestWarning`): the answer's own signal first, since it can show
 * values, else the one the save's read showed before its write
 * (`manifestBefore`), which the write may have removed.
 */
function savedNoticeOf(
  run: ModesCardSaveRun,
  outcome: Extract<SettingsSaveOutcome, { kind: 'saved' }>
): string[] {
  // A saved Host with no block holds the draft only when the draft equals
  // the code defaults, which `{}` reads as.
  const after = approvalBlockOf(outcome.stored) ?? {}
  const lowerings = cardLowerings({ before: measuredFrom(run.input.base), after })
  const sentences = [
    ...approvalWarningSentences(outcome.warnings),
    ...(lowerings.toManual ? [LOWERED_TO_MANUAL_SENTENCE] : []),
    ...(lowerings.leftAllowAll ? [LEFT_ALLOW_ALL_SENTENCE] : []),
  ]
  if (sentences.length === 0) return sentences
  const answered = manifestSignal(outcome.stored)
  const manifest = answered.managed ? answered : (outcome.manifestBefore ?? answered)
  return manifest.managed ? [...sentences, manifestWarningText(manifest.values)] : sentences
}

/** Whether the focus is in `root`, or nowhere (the page body, or an element that is gone). */
function focusInOrLost(root: HTMLElement | null): boolean {
  const focused = document.activeElement
  if (focused === null || focused === document.body || !focused.isConnected) return true
  return root?.contains(focused) ?? false
}

/** The error banner's text for each outcome it shows (spec section 6.9 steps 3–14). */
function messageBody(
  { outcome, retry, creationsAtSave }: ModesCardMessage,
  ownBlockCreations: number,
  retryDisabled: boolean,
  onRetry: () => void
): React.ReactElement {
  switch (outcome.kind) {
    case 'conflict':
      return <>{CARD_CONFLICT_MESSAGE}</>
    case 'created_elsewhere':
      // Step 3: a block this tab created while the save ran is not from
      // elsewhere. Read now, so a creating write that reached the tab after
      // the stop still counts (B1 Ruling 41).
      return (
        <>
          {ownBlockCreations > creationsAtSave
            ? BLOCK_CREATED_SAVE_AGAIN_TEXT
            : APPROVAL_CREATED_ELSEWHERE_MESSAGE}
        </>
      )
    case 'reconfirm':
      // Its edit session ended, so its draft is gone and no dialog can ask.
      return <>{RECONFIRM_NOT_SENT_MESSAGE}</>
    case 'switch_ran':
      return <>{SWITCH_RAN_MESSAGE}</>
    case 'not_stored':
      return (
        <>
          <p className="cu-host-approvals-tab__card-message-text">
            {notStoredMessage(outcome.fields)}
          </p>
          <p className="cu-host-approvals-tab__card-message-text">
            {storedNowText(outcome.fields, outcome.live)}
          </p>
        </>
      )
    case 'unsupported':
      return <>{fieldsUnsupportedMessage(outcome.fields)}</>
    case 'refused':
      return (
        <>
          <p className="cu-host-approvals-tab__card-message-text">{SAVE_REFUSED_TEXT}</p>
          <ul className="cu-host-approvals-tab__card-message-list">
            {outcome.errors.map(error => (
              <li key={`${error.field} ${error.message}`}>{refusedFieldText(error)}</li>
            ))}
          </ul>
        </>
      )
    case 'error':
      return (
        <>
          <p className="cu-host-approvals-tab__card-message-text">{outcome.message}</p>
          {retry ? (
            <Button disabled={retryDisabled} size="sm" variant="ghost" onClick={onRetry}>
              {RETRY_LABEL}
            </Button>
          ) : null}
        </>
      )
    case 'maybe':
    case 'gave_up':
      return <>{outcome.message}</>
  }
}

/**
 * The Modes and channels card (spec section 6.2): the highest mode, the
 * shell judge, who can run above Manual from a channel, and the Result line
 * of each chat type.
 *
 * Everything it shows comes from the card's base (`useModesCard`), which takes
 * the block's existence from the settings source, not from the composed Host:
 * in the display state's late-answer window the composed Host can carry an
 * empty block while the settings source has none, and the card then reads as
 * an agent with no approval settings of its own. Only the judge row's provider
 * comes from the Host the card last took.
 *
 * Its heading takes the focus from code only, after a Retry that loads, so
 * keyboard users are not dropped to the page body. Edit opens the edit view
 * (`ModesCardEdit`) on an edit session of the card's state; the heading stays
 * in both views. Cancel, and a success that closes the edit view, give the
 * focus to Edit.
 *
 * **Save** (spec section 6.9). Save takes the block the Result lines show
 * (`draftBlock`, the save's own build) and its lines from the base
 * (section 6.6). It shows the confirmation dialog when a line rises, and on
 * every first save; nothing is sent until the admin confirms there ("Back to
 * editing" gives the focus back to Save). The save runs on the base, draft,
 * confirmed lines and switch mark captured then, one at a time per card:
 * Save, Cancel and every control are disabled while it runs, and a raced
 * second press is refused. When it ends:
 * - a `reconfirm` in the same edit session asks again with its new lines;
 * - the raise guard's stop (`generation_moved`) in the same edit session
 *   moves the base generation (`applyGuardStop`) and asks again at once, the
 *   guard's line above the table; confirming starts a new save, on the
 *   original Save's switch mark (B1 Ruling 33);
 * - every other end goes to the tab (`onSettled`), which seeds a success and
 *   shows its toast, and sends whatever no card on screen can show to the
 *   root toast. The card that ran it, still showing its agent, then shows a
 *   success as the read view of that edit session only, with the notice of
 *   step 10 under the title until the next Edit; and every other outcome in
 *   its error banner, which takes the focus. A save that may not have applied
 *   (`maybe`) closes that edit session, as its base is no longer known, and
 *   the next Edit starts from what the tab loads (B1 Ruling 63); every other
 *   stop keeps the draft. A stop at
 *   the inheritance check after a block-creating write of this tab since Save
 *   (`ownBlockCreations` above the count taken at Save, read at each render)
 *   says to save again (step 3); the hook applies that write's rule once the
 *   save has settled.
 *
 * **This tab's per-tool saves** (spec section 6.9, card state; D3g). Each one
 * that saved reaches the card as `ownToolsWrite`, in the render that seeds its
 * stored Host, and the card takes each once, by its number: the base
 * generation follows it only when its read had the base generation
 * (`applyOwnToolsWrite`). A per-tool first save also counts as a
 * block-creating write.
 *
 * **"Set to Manual now" of this tab** (spec section 6.3 B1, D5, D5s). A run
 * that stored Manual or found it reaches the card as a switch event, in the
 * render that brings its stored Host as new data, and the card takes each
 * event once, by its number; one it mounts with is not new. With no save
 * running, an open confirmation dialog closes, and a card in Edit moves its
 * base and draft to the outcome (`applySwitchOutcome`) and shows the
 * outcome's notice; when the run's stored Host brought a clean card another
 * writer's change, "changed elsewhere" shows instead (B1 Ruling 37). A card in
 * the read view takes nothing from it. While a
 * save runs, the save keeps the input it captured at Save, and the card
 * holds the events, in order: once the save has settled, either way, the same
 * rule applies to each if the card is still in Edit. Held events are not
 * merged, so a run that created the block keeps its effect when a later run
 * found Manual. A failed run sends no event, so the card never says that
 * Manual was set after one.
 */
export function ModesCard({
  host,
  stored,
  source,
  loadPending,
  ownBlockCreations,
  headingRef,
  switchEvent,
  ownToolsWrite,
  onSettled,
}: ModesCardProps) {
  const titleId = useId()
  const [saving, setSaving] = useState(false)
  const card = useModesCard({ stored, source, ownBlockCreations, saving, switchEvent })
  const { state, isDirty, saveInput } = card
  const { base, stored: shown, editing } = state
  const [message, setMessage] = useState<ModesCardMessage | null>(null)
  const [dialog, setDialog] = useState<ModesCardDialogState | null>(null)

  // The switch events this card has taken, by number: one it mounts with is
  // not new. Events that come while a save runs are held, in order, until the
  // save has settled (D5s). Both are taken while rendering, after the hook has
  // taken the event's stored Host as new data, so no frame shows that data
  // without the event's notice. The tab unmounts the card when it shows
  // another agent, so every event a card takes is of its own agent. The held
  // list is set from this render's value, not by an updater, so a render
  // React runs twice holds an event once.
  const [switchTaken, setSwitchTaken] = useState(switchEvent?.seq ?? 0)
  const [heldSwitches, setHeldSwitches] = useState<readonly ModesCardSwitchEvent[]>([])
  const newSwitch = switchEvent !== null && switchEvent.seq !== switchTaken ? switchEvent : null
  if (newSwitch !== null) setSwitchTaken(newSwitch.seq)
  if (saving) {
    if (newSwitch !== null) setHeldSwitches([...heldSwitches, newSwitch])
  } else {
    const due = newSwitch === null ? heldSwitches : [...heldSwitches, newSwitch]
    if (due.length > 0) {
      if (heldSwitches.length > 0) setHeldSwitches([])
      // D5: the admin never confirms a dialog that lists a raise the draft no
      // longer holds. The dialog gives the focus back to its opener.
      if (dialog !== null) setDialog(null)
      for (const event of due) card.applySwitchOutcome(event.stored, event.created, event.kind)
    }
  }

  // This tab's per-tool saves, taken once each by number, in the render that
  // brings the stored Host each seeded (D3g); one the card mounts with is not
  // new. The hook compares the save's read generation with the base's.
  const [toolsTaken, setToolsTaken] = useState(ownToolsWrite?.seq ?? 0)
  if (ownToolsWrite !== null && ownToolsWrite.seq !== toolsTaken) {
    setToolsTaken(ownToolsWrite.seq)
    card.applyOwnToolsWrite(ownToolsWrite.readGeneration, ownToolsWrite.generation)
  }
  // Step 10's notice: in this component, not the card's state, so no load
  // clears it; the next Edit does.
  const [notice, setNotice] = useState<readonly string[]>([])
  const savingRef = useRef(false)
  const mountedRef = useRef(false)
  const sectionRef = useRef<HTMLElement | null>(null)
  const messageRef = useRef<HTMLDivElement | null>(null)
  // The card action to focus once the render that brings it commits.
  const focusRef = useRef<'edit' | 'save' | null>(null)
  // What a save's end checks: the agent and the card state shown now. Written
  // when a render commits, so a render React never commits does not move them.
  const hostRef = useRef(host)
  const stateRef = useRef(state)
  const creationsRef = useRef(ownBlockCreations)
  useLayoutEffect(() => {
    hostRef.current = host
    stateRef.current = state
    creationsRef.current = ownBlockCreations
  }, [host, state, ownBlockCreations])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // The error banner takes the focus, so a keyboard or screen reader user meets it first.
  useEffect(() => {
    if (message) messageRef.current?.focus()
  }, [message])

  useEffect(() => {
    const target = focusRef.current
    if (target === null) return
    focusRef.current = null
    sectionRef.current?.querySelector<HTMLElement>(`[data-card-action="${target}"]`)?.focus()
  })

  function settle(outcome: SettingsSaveOutcome, run: ModesCardSaveRun): void {
    // Only this card, still showing the save's agent, shows its outcome.
    const shownHere = mountedRef.current && hostRef.current === run.input.host
    const current = stateRef.current
    const sameSession = shownHere && current.editing && current.editSession === run.editSession
    // A stop whose dialog can ask again, in the edit session that started the
    // save, has not ended: nothing was written, and the admin confirms again.
    if (sameSession && outcome.kind === 'reconfirm') {
      // Its lines run from the fresh read to the block the write built, so its
      // cells read that pair, not the base and the draft.
      setDialog({
        run: { ...run, input: { ...run.input, confirmedLines: outcome.lines } },
        guard: false,
        pair: { before: outcome.before, after: outcome.after },
      })
      return
    }
    if (sameSession && outcome.kind === 'generation_moved') {
      card.applyGuardStop(outcome.generation)
      const input = { ...run.input, base: { ...run.input.base, generation: outcome.generation } }
      const pair = { before: measuredFrom(input.base), after: run.built }
      setDialog({
        run: { ...run, input: { ...input, confirmedLines: cardLooseningLines(pair) } },
        guard: true,
        pair,
      })
      return
    }
    const notice = outcome.kind === 'saved' ? savedNoticeOf(run, outcome) : []
    // Step 3: a block-creating write of this tab since Save made the block,
    // so the admin saves again on it. Decided before the report, so the root
    // toast of a stop no card shows says so too (B1 Ruling 40); the card's own
    // banner reads the count again at each render (B1 Ruling 41).
    const createdHere =
      outcome.kind === 'created_elsewhere' && creationsRef.current > run.creationsAtSave
    // The tab hears every save that ends. A raise-guard stop that can no
    // longer ask again is shown by no card: the tab's root toast carries it.
    run.report(outcome, {
      firstSave: !run.input.base.blockExists,
      shown: shownHere && outcome.kind !== 'generation_moved',
      notice,
      createdHere,
    })
    if (!shownHere) return
    switch (outcome.kind) {
      case 'saved':
        // Only the save's own edit session closes; the focus goes to Edit
        // unless the admin has put it somewhere else since.
        if (sameSession && focusInOrLost(sectionRef.current)) focusRef.current = 'edit'
        card.close(run.editSession)
        setNotice(notice)
        return
      case 'generation_moved':
        return
      case 'maybe':
        // The write may have landed, so this edit session's base is no longer
        // known: close it rather than let Save retry from it, as the per-tool
        // section does. The next Edit starts from what the tab loads, so a
        // first save that did land is not stopped as created elsewhere
        // (B1 Ruling 63). The banner takes the focus.
        card.close(run.editSession)
        setMessage({ outcome, retry: false, creationsAtSave: run.creationsAtSave })
        return
      case 'error':
        // Nothing was written. Retry, offered while this edit session is the
        // open one, is Save: it saves the draft as it is when pressed.
        setMessage({ outcome, retry: sameSession, creationsAtSave: run.creationsAtSave })
        return
      case 'created_elsewhere':
      case 'conflict':
      case 'reconfirm':
      case 'switch_ran':
      case 'not_stored':
      case 'unsupported':
      case 'refused':
      case 'gave_up':
        setMessage({ outcome, retry: false, creationsAtSave: run.creationsAtSave })
        return
    }
    // Every kind returns above: a new kind fails to compile here.
    const unhandled: never = outcome
    void unhandled
  }

  async function runSave(run: ModesCardSaveRun): Promise<void> {
    // One save at a time: a raced second activation is refused with no state change.
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setMessage(null)
    let outcome: SettingsSaveOutcome
    try {
      outcome = await saveSettings(run.input)
    } catch (error) {
      // saveSettings turns every request's failure into an outcome, so a throw
      // is a bug. It is shown as an error with Retry, not dropped.
      outcome = { kind: 'error', message: messageOf(error) }
    } finally {
      savingRef.current = false
      if (mountedRef.current) setSaving(false)
    }
    settle(outcome, run)
  }

  function handleSave(): void {
    if (savingRef.current || !state.editing || !isDirty || saveInput === null || loadPending) {
      return
    }
    // One build: the lines come from the block the Result lines show, which
    // is the block the save checks its lines against (`draftBlock`).
    const built = card.draftBlock
    const pair = { before: measuredFrom(state.base), after: built }
    const lines = cardLooseningLines(pair)
    const run: ModesCardSaveRun = {
      input: {
        host,
        base: state.base,
        draft: saveInput,
        confirmedLines: lines,
        switchMark: switchMarkOf(host),
      },
      built,
      editSession: state.editSession,
      // The callback of this render names this save's agent.
      report: onSettled,
      creationsAtSave: ownBlockCreations,
    }
    // A first save always asks (D4f): the cluster default it replaces cannot be read.
    if (lines.length > 0 || !state.base.blockExists) {
      setDialog({ run, guard: false, pair })
      return
    }
    void runSave(run)
  }

  function handleEdit(): void {
    setMessage(null)
    setNotice([])
    card.edit()
  }

  function handleCancel(): void {
    setMessage(null)
    setDialog(null)
    focusRef.current = 'edit'
    card.cancel()
  }

  // With no Host there is nothing to read: the tab shows its skeleton or its
  // load error instead.
  if (shown === null) return null

  const saveDisabled = !editing || !isDirty || saveInput === null || loadPending
  const dialogOpen =
    dialog !== null && editing && state.editSession === dialog.run.editSession && !saving
  return (
    <section aria-labelledby={titleId} className="cu-host-approvals-tab__group" ref={sectionRef}>
      <div className="cu-host-approvals-tab__card-header">
        <h3 className="cu-host-approvals-tab__title" id={titleId} ref={headingRef} tabIndex={-1}>
          {MODES_CARD_TITLE}
        </h3>
        {editing ? null : (
          <Button data-card-action="edit" size="sm" variant="ghost" onClick={handleEdit}>
            {EDIT_LABEL}
          </Button>
        )}
      </div>
      {/* Mounted with the card and empty until a save has a notice, so the
          notice is announced when it appears. */}
      <div
        className={
          notice.length > 0
            ? 'cu-banner cu-banner--warning cu-host-approvals-tab__card-notice'
            : 'cu-host-approvals-tab__card-notice'
        }
      >
        <div aria-live="polite" role="status">
          {notice.map(sentence => (
            <p key={sentence}>{sentence}</p>
          ))}
        </div>
      </div>
      {message ? (
        <div
          className="cu-banner cu-banner--error cu-host-approvals-tab__card-message"
          ref={messageRef}
          role="alert"
          tabIndex={-1}
        >
          {messageBody(message, ownBlockCreations, saving || saveDisabled, handleSave)}
        </div>
      ) : null}
      {editing ? (
        <ModesCardEdit
          card={card}
          loadPending={loadPending}
          saving={saving}
          onCancel={handleCancel}
          onSave={handleSave}
        />
      ) : (
        <ReadView block={base.block ?? {}} inheriting={!base.blockExists} shown={shown} />
      )}
      {dialogOpen ? (
        <ModesCardDialog
          after={dialog.pair.after}
          before={dialog.pair.before}
          firstSave={!dialog.run.input.base.blockExists}
          guard={dialog.guard}
          lines={dialog.run.input.confirmedLines}
          onCancel={() => {
            setDialog(null)
            focusRef.current = 'save'
          }}
          onConfirm={() => {
            setDialog(null)
            void runSave(dialog.run)
          }}
        />
      ) : null}
    </section>
  )
}

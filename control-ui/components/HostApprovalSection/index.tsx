'use client'

import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { RecordList, RecordListRow } from '@clerum/frontend-components'
import { MODES_CARD_TITLE, MODE_LABELS } from '@components/HostApprovalsTab/constants'
import { IconAlertTriangle, IconX } from '@components/icons'
import { Button, Field, SelectInput, TextInput } from '@components/ui'
import { approvalBlockOf, effectiveApproval } from '@lib/approvalEffective'
import { looseningItems } from '@lib/approvalLoosening'
import { NATIVE_TOOLS } from '@lib/approvalNativeTools'
import {
  APPROVAL_CREATED_ELSEWHERE_MESSAGE,
  TOOLS_CHANGED_MESSAGE,
  type ToolsSaveOutcome,
  approvalWarningSentences,
  fieldsUnsupportedMessage,
  notStoredMessage,
  saveTools,
} from '@lib/hostApprovalSave'
import { FirstSaveDialog } from './FirstSaveDialog'
import { LooseningDialog } from './LooseningDialog'
import {
  BLOCK_CREATED_SAVE_AGAIN_TEXT,
  CLUSTER_DEFAULT_TEXT,
  CUSTOM_TOOL_HINT,
  EXPLICIT_REQUIRED_NOTES,
  NO_OVERRIDES_TEXT,
  RECONFIRM_NOT_SENT_MESSAGE,
  SAVE_REFUSED_TEXT,
  UNSAVED_CHANGES_TEXT,
  looseningItemText,
} from './constants'
import { useApprovalToolsSection } from './hooks'
import type {
  AddCustomToolProps,
  CreditedCreations,
  EditRowProps,
  EditViewProps,
  FirstSavePolicy,
  HostApprovalSectionProps,
  OutcomeMessageProps,
  OverrideMarkProps,
  ReadRowProps,
  ReadViewProps,
  RowState,
  SaveRun,
  SectionDialog,
  ShownMessage,
} from './types'

const ROW_STATE_LABELS: Record<RowState, string> = {
  default: 'Default',
  required: 'Required',
  skip: 'Skip',
}

const NATIVE_BY_NAME = new Map(NATIVE_TOOLS.map(tool => [tool.name, tool]))
const CUSTOM_NAME_RE = /^[a-z][a-z0-9_]*$/

function validateCustomName(value: string, customNames: readonly string[]): string | null {
  if (!value.trim()) return null // empty is "not yet typed", not an error
  if (!CUSTOM_NAME_RE.test(value)) {
    return 'Use lower snake_case (start with a letter; letters, digits, underscore).'
  }
  if (NATIVE_BY_NAME.has(value)) {
    return `"${value}" is already in the tool list above. Set that row instead.`
  }
  if (customNames.includes(value)) {
    return `"${value}" is already in your custom rows. Remove that row to change it.`
  }
  return null
}

function rowStateOf(draft: Record<string, boolean>, name: string): RowState {
  if (!Object.hasOwn(draft, name)) return 'default'
  return draft[name] ? 'required' : 'skip'
}

/** What a `not_stored` field holds now, as the message names it. */
function liveText(field: string, value: unknown): string {
  if (field.startsWith('tools.')) {
    return value === true ? 'Required' : value === false ? 'Skip' : 'Default'
  }
  if (value === null || value === undefined) return 'not set'
  return typeof value === 'string' ? value : JSON.stringify(value)
}

function DesktopOnlyChip() {
  return (
    <span className="cu-chip" title="Registered only in Desktop chats.">
      Desktop only
    </span>
  )
}

/**
 * The warning on an override that lets calls run without a card where the
 * tool's own default asks: the loosening function against the code
 * defaults, so no tool that asks by default is missed. The read view marks
 * what is stored; the edit view marks the draft as the admin changes it. The
 * text is the tool's riskHint, or else its rule's text.
 */
function OverrideMark({ name, override, ceiling }: OverrideMarkProps) {
  if (override === undefined) return null
  const [item] = looseningItems({
    before: undefined,
    after: { tools: { [name]: override } },
    ceiling,
    firstSave: false,
  })
  if (!item) return null
  const text = NATIVE_BY_NAME.get(name)?.riskHint ?? looseningItemText(item, { [name]: override })
  return (
    <span aria-label={text} className="cu-host-approval-row__mark" role="img" title={text}>
      <IconAlertTriangle />
    </span>
  )
}

/**
 * The per-tool overrides of one agent: a read view of what is
 * stored, and an edit view that saves through the versioned protocol
 * (`lib/hostApprovalSave`). One save runs at a time per section instance;
 * while it runs, Save, Cancel and every row are disabled. The loosening
 * dialog, and on an agent with no approval settings of its own the policy
 * dialog, come before the save. Every outcome that stops the save
 * shows here, with the focus on it; the tab hears every save that ends through
 * `onSettled`, and owns loads, the success toast and the Host-changed notice.
 * A save whose answer carries approval warnings (spec §6.9 step 10) also shows
 * their sentences here, with its success: a notice that takes no focus and
 * stays until the next Edit or another agent, through the tab's loads. Its
 * polite live region is mounted with the section and stays empty until then,
 * so the sentences are announced as they appear: a polite region inserted
 * with its text already in it is not reliably announced. Its box takes the
 * warning style only while it shows them.
 *
 * A write of this tab that creates the block (`ownBlockCreations` moves up;
 * spec section 6.9, "When a write of this instance creates the block") ends
 * the inheriting state of an edit still dirty, with its draft kept, so its
 * next Save writes no policy. An open dialog of a first save (the policy
 * dialog, or the loosening dialog after a policy choice) closes with
 * `BLOCK_CREATED_SAVE_AGAIN_TEXT`, shown as the stop its save would meet.
 * A save that stops at the inheritance check after such a write since Save
 * says to save again too (step 3), here or in the tab's root toast; the rule
 * then applies once it has settled. Only writes that came while the section
 * showed the save's agent count for that save (B1 Ruling 45).
 */
export function HostApprovalSection({
  host,
  stored,
  inherited,
  ceiling,
  ownBlockCreations,
  onSettled,
  loadPending = false,
}: HostApprovalSectionProps) {
  const [saving, setSaving] = useState(false)
  const section = useApprovalToolsSection(stored, inherited, ownBlockCreations, saving)
  const { state, isDirty } = section
  const [message, setMessage] = useState<ShownMessage | null>(null)
  const [dialog, setDialog] = useState<SectionDialog | null>(null)
  // The block-creating writes of this tab, each rise counted for the agent the
  // section shows when it comes: the tab's count is the instance's, and a kept
  // section moves between agents, so a stop of one agent's save says to save
  // again only after writes for that agent (B1 Ruling 45). A rise that comes
  // while a dialog of a first save is open, the policy dialog or the
  // loosening dialog that follows a policy choice, closes it in the render
  // where the hook ends the edit's inheriting state: the agent has settings of
  // its own now, and the policy would no longer replace the cluster default.
  // Its message takes the focus, as a stop does, and nothing is written.
  const [credits, setCredits] = useState<CreditedCreations>(() => ({
    seen: ownBlockCreations,
    byAgent: new Map(),
  }))
  if (credits.seen !== ownBlockCreations) {
    const added = ownBlockCreations - credits.seen
    const byAgent = new Map(credits.byAgent)
    if (added > 0) byAgent.set(host, (byAgent.get(host) ?? 0) + added)
    setCredits({ seen: ownBlockCreations, byAgent })
    const firstSaveDialog =
      dialog?.kind === 'first_save'
        ? { editSession: dialog.editSession, creationsAtSave: dialog.creationsAtSave }
        : dialog?.kind === 'loosening' && dialog.run.input.baseInherited
          ? { editSession: dialog.run.editSession, creationsAtSave: dialog.run.creationsAtSave }
          : null
    if (
      added > 0 &&
      firstSaveDialog !== null &&
      state.editing &&
      state.editSession === firstSaveDialog.editSession
    ) {
      setDialog(null)
      setMessage({
        outcome: { kind: 'created_elsewhere' },
        creationsAtSave: firstSaveDialog.creationsAtSave,
      })
    }
  }
  // Step 10's sentences for the approval warnings of the last save's answer.
  const [approvalNotice, setApprovalNotice] = useState<string[] | null>(null)
  const [shownHost, setShownHost] = useState(host)
  const savingRef = useRef(false)
  const mountedRef = useRef(true)
  const messageRef = useRef<HTMLDivElement | null>(null)
  // The values a continuation must check: what the section shows now. They
  // are written when a render commits, so a render React never commits (a
  // transition to another agent that suspends) does not move them.
  const hostRef = useRef(host)
  const stateRef = useRef(state)
  const creditsRef = useRef(credits.byAgent)
  useLayoutEffect(() => {
    hostRef.current = host
    stateRef.current = state
    creditsRef.current = credits.byAgent
  }, [host, state, credits])
  // The writes counted for the agent shown now: what Save records, and what
  // a message of this agent compares with.
  const creationsHere = credits.byAgent.get(host) ?? 0

  // A message, notice or dialog belongs to the agent it was raised for.
  if (shownHost !== host) {
    setShownHost(host)
    setMessage(null)
    setApprovalNotice(null)
    setDialog(null)
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // The focus goes to the message, so a keyboard or screen reader user meets it first.
  useEffect(() => {
    if (message) messageRef.current?.focus()
  }, [message])

  function settle(outcome: ToolsSaveOutcome, run: SaveRun): void {
    // Only the instance that ran the save, still showing that agent,
    // shows its outcome.
    const shown = mountedRef.current && hostRef.current === run.input.host
    const current = stateRef.current
    const sameSession = shown && current.editing && current.editSession === run.editSession
    // A reconfirm has not settled while the dialog can ask again, in the edit
    // session that started the save. Otherwise nothing was written, the save
    // ends here, and it is reported like any other end.
    if (outcome.kind === 'reconfirm' && sameSession) {
      setDialog({
        kind: 'loosening',
        items: outcome.items,
        run: { ...run, input: { ...run.input, confirmedItems: outcome.items } },
      })
      return
    }
    // The tab hears every save that ends, even when the section is gone or
    // shows another agent. Step 3: a block-creating write of this tab for the
    // save's agent since Save made the block, so a root toast says to save
    // again too (B1 Ruling 45). Decided from the counts the last commit holds.
    const createdHere =
      outcome.kind === 'created_elsewhere' &&
      (creditsRef.current.get(run.input.host) ?? 0) > run.creationsAtSave
    run.report(outcome, { firstSave: run.input.baseInherited, createdHere })
    if (!shown) return
    switch (outcome.kind) {
      case 'saved': {
        section.close(run.editSession)
        // The write landed, so the notice takes no focus. An outcome without
        // `approvalWarnings` is a save whose answer carried none.
        const sentences = approvalWarningSentences(outcome.approvalWarnings ?? [])
        setApprovalNotice(sentences.length > 0 ? sentences : null)
        return
      }
      case 'maybe':
        // The write may have landed, so this edit session's base is no longer
        // known: close it rather than let Save retry from it. The next Edit
        // starts from what the tab loads.
        section.close(run.editSession)
        setMessage({ outcome, creationsAtSave: run.creationsAtSave })
        return
      case 'error':
        // Nothing was written. Retry, offered while this edit session is the
        // open one, is Save: it saves the draft as it is when pressed.
        setMessage({ outcome, retry: sameSession, creationsAtSave: run.creationsAtSave })
        return
      default:
        // Every other stop, and a reconfirm whose edit session is no longer
        // the open one: its draft is gone, so the dialog has nothing to ask.
        // A `created_elsewhere` after a block-creating write of this tab
        // since Save says to save again (step 3; `OutcomeMessage`).
        setMessage({ outcome, creationsAtSave: run.creationsAtSave })
    }
  }

  async function runSave(run: SaveRun): Promise<void> {
    // One save at a time: a raced second activation is refused with no state change.
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setMessage(null)
    let outcome: ToolsSaveOutcome
    try {
      outcome = await saveTools(run.input)
    } catch (error) {
      // saveTools throws only when its caller breaks its contract (a first-save
      // policy without an inheriting base, or the reverse). Shown, not dropped.
      outcome = { kind: 'error', message: error instanceof Error ? error.message : String(error) }
    } finally {
      savingRef.current = false
      if (mountedRef.current) setSaving(false)
    }
    settle(outcome, run)
  }

  /** Builds the save from the edit session and sends it, after the loosening dialog when it has items. */
  function proceed(
    policy: FirstSavePolicy | undefined,
    report: SaveRun['report'],
    creationsAtSave: SaveRun['creationsAtSave']
  ): void {
    const { base, draft, editSession } = state
    const draftTools = { ...draft }
    const items = looseningItems({
      before: base.inherited ? undefined : { tools: base.tools },
      after: policy ? { defaultPolicy: policy, tools: draftTools } : { tools: draftTools },
      ceiling,
      firstSave: base.inherited,
    })
    const run: SaveRun = {
      input: {
        host,
        base: base.inherited ? undefined : base.tools,
        baseInherited: base.inherited,
        draftTools,
        ...(policy ? { firstSavePolicy: policy } : {}),
        confirmedItems: items,
      },
      editSession,
      report,
      creationsAtSave,
    }
    if (items.length > 0) {
      setDialog({ kind: 'loosening', items, run })
      return
    }
    void runSave(run)
  }

  function handleSave(): void {
    if (savingRef.current || !state.editing || !isDirty || loadPending) return
    // The callback of this render names this save's agent (types.ts).
    if (state.base.inherited) {
      setDialog({
        kind: 'first_save',
        editSession: state.editSession,
        report: onSettled,
        creationsAtSave: creationsHere,
      })
      return
    }
    proceed(undefined, onSettled, creationsHere)
  }

  function handleEdit(): void {
    setMessage(null)
    setApprovalNotice(null)
    section.edit()
  }

  function handleCancel(): void {
    setMessage(null)
    section.cancel()
  }

  const saveDisabled = !state.editing || !isDirty || loadPending

  const dialogOpen =
    dialog !== null &&
    state.editing &&
    state.editSession ===
      (dialog.kind === 'first_save' ? dialog.editSession : dialog.run.editSession)

  return (
    <div className="cu-host-approval-section">
      <div className="cu-host-approval-section__header">
        <h3 className="cu-host-approval-section__title">Per-tool overrides</h3>
        {!state.editing && state.stored.host !== null ? (
          <Button size="sm" variant="ghost" onClick={handleEdit}>
            Edit
          </Button>
        ) : null}
      </div>
      <p className="cu-muted cu-host-approval-section__description">
        Skip or require approval for individual tools when an agent calls them. Default keeps each
        tool&apos;s own setting. At {MODE_LABELS.allow_all}, tools set to Required run with no card
        too. {MODES_CARD_TITLE} sets which chats can run at {MODE_LABELS.allow_all}.
      </p>

      {message ? (
        <OutcomeMessage
          message={message}
          creations={creationsHere}
          messageRef={messageRef}
          retryDisabled={saving || saveDisabled}
          onRetry={handleSave}
        />
      ) : null}
      <div className={approvalNotice ? 'cu-banner cu-banner--warning' : undefined}>
        <div aria-live="polite" role="status">
          {approvalNotice ? approvalNotice.join(' ') : null}
        </div>
      </div>

      <div>
        {state.stored.host === null ? (
          <div className="cu-empty" role="status" aria-label="Loading approval tools">
            Loading per-tool overrides…
          </div>
        ) : state.editing ? (
          <EditView
            ceiling={ceiling}
            draft={state.draft}
            saving={saving}
            onAddCustom={section.addCustom}
            onRemoveCustom={section.removeCustom}
            onSetRow={section.setRow}
          />
        ) : (
          <ReadView ceiling={ceiling} stored={state.stored} />
        )}
      </div>

      {state.editing ? (
        <div className="cu-host-approval-section__actions">
          {isDirty ? (
            <span className="cu-host-approval-section__dirty" role="status">
              {UNSAVED_CHANGES_TEXT}
            </span>
          ) : null}
          <Button disabled={saving} size="sm" variant="ghost" onClick={handleCancel}>
            Cancel
          </Button>
          <Button disabled={saveDisabled} loading={saving} variant="primary" onClick={handleSave}>
            Save
          </Button>
        </div>
      ) : null}

      {dialogOpen && dialog.kind === 'first_save' ? (
        <FirstSaveDialog
          open
          onCancel={() => setDialog(null)}
          onSave={policy => {
            setDialog(null)
            proceed(policy, dialog.report, dialog.creationsAtSave)
          }}
        />
      ) : null}
      {dialogOpen && dialog.kind === 'loosening' ? (
        <LooseningDialog
          open
          draft={dialog.run.input.draftTools}
          items={dialog.items}
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            setDialog(null)
            void runSave(dialog.run)
          }}
        />
      ) : null}
    </div>
  )
}

function ReadView({ stored, ceiling }: ReadViewProps) {
  if (stored.inherited) return <div className="cu-empty">{CLUSTER_DEFAULT_TEXT}</div>
  const tools = effectiveApproval(approvalBlockOf(stored.host)).tools
  const names = Object.keys(tools).sort()
  if (names.length === 0) return <div className="cu-empty">{NO_OVERRIDES_TEXT}</div>
  return (
    <RecordList>
      {names.map(name => (
        <ReadRow ceiling={ceiling} key={name} name={name} required={tools[name]} />
      ))}
    </RecordList>
  )
}

function ReadRow({ name, required, ceiling }: ReadRowProps) {
  const native = NATIVE_BY_NAME.get(name)
  const note = required ? EXPLICIT_REQUIRED_NOTES[name] : undefined
  const label = required
    ? note
      ? `${ROW_STATE_LABELS.required} (explicit): ${note}`
      : ROW_STATE_LABELS.required
    : ROW_STATE_LABELS.skip
  return (
    <RecordListRow data-tool-row={name} data-tool-state={required ? 'required' : 'skip'}>
      <span className="cu-host-approval-row__heading">
        <span className="cu-host-approval-row__name">{name}</span>
        {native?.desktopOnly ? <DesktopOnlyChip /> : null}
      </span>
      <span className="cu-host-approval-row__state">
        {label}
        <OverrideMark ceiling={ceiling} name={name} override={required} />
      </span>
    </RecordListRow>
  )
}

function EditView({
  draft,
  ceiling,
  saving,
  onSetRow,
  onAddCustom,
  onRemoveCustom,
}: EditViewProps) {
  const customNames = Object.keys(draft)
    .filter(name => !NATIVE_BY_NAME.has(name))
    .sort()
  return (
    <>
      <RecordList>
        {NATIVE_TOOLS.map(tool => (
          <EditRow
            ceiling={ceiling}
            disabled={saving}
            key={tool.name}
            onChange={onSetRow}
            state={rowStateOf(draft, tool.name)}
            tool={tool}
          />
        ))}
      </RecordList>
      {customNames.length > 0 ? (
        <RecordList className="cu-host-approval-section__custom">
          {customNames.map(name => (
            <RecordListRow
              data-tool-row={name}
              data-tool-state={draft[name] ? 'required' : 'skip'}
              key={name}
            >
              <span className="cu-host-approval-row__name">{name}</span>
              <span className="cu-host-approval-row__state">
                {draft[name] ? ROW_STATE_LABELS.required : ROW_STATE_LABELS.skip}
                <OverrideMark ceiling={ceiling} name={name} override={draft[name]} />
                <Button
                  aria-label={`Remove ${name}`}
                  disabled={saving}
                  icon
                  size="sm"
                  variant="ghost-danger"
                  onClick={() => onRemoveCustom(name)}
                >
                  <IconX />
                </Button>
              </span>
            </RecordListRow>
          ))}
        </RecordList>
      ) : null}
      <AddCustomTool customNames={customNames} disabled={saving} onAdd={onAddCustom} />
    </>
  )
}

function EditRow({ tool, state, ceiling, disabled, onChange }: EditRowProps) {
  const id = `approval-${tool.name}`
  const defaultLabel = tool.conditional
    ? 'Default (varies)'
    : `Default (${tool.codeDefault === 'required' ? ROW_STATE_LABELS.required : ROW_STATE_LABELS.skip})`
  return (
    <RecordListRow
      className="cu-host-approval-row"
      data-tool-row={tool.name}
      data-tool-state={state}
    >
      <Field
        description={
          <>
            {tool.desktopOnly ? <DesktopOnlyChip /> : null}
            <span className="cu-host-approval-row__description">{tool.description}</span>
            {tool.conditional ? (
              <span className="cu-host-approval-row__description">
                {tool.conditional.conditions}
              </span>
            ) : null}
          </>
        }
        htmlFor={id}
        label={tool.name}
      >
        <span className="cu-host-approval-row__state">
          <SelectInput
            className="cu-host-approval-row__select"
            compact
            disabled={disabled}
            id={id}
            value={state}
            onChange={event => onChange(tool.name, event.target.value as RowState)}
          >
            <option value="default">{defaultLabel}</option>
            <option value="required">{ROW_STATE_LABELS.required}</option>
            <option value="skip">{ROW_STATE_LABELS.skip}</option>
          </SelectInput>
          <OverrideMark
            ceiling={ceiling}
            name={tool.name}
            override={state === 'default' ? undefined : state === 'required'}
          />
        </span>
      </Field>
    </RecordListRow>
  )
}

function AddCustomTool({ customNames, disabled, onAdd }: AddCustomToolProps) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [rowState, setRowState] = useState<'required' | 'skip'>('required')
  const contentId = useId()
  const inputId = useId()
  const hintId = useId()
  const errorId = useId()
  const error = validateCustomName(name, customNames)

  function add(): void {
    const trimmed = name.trim()
    if (error || !trimmed) return
    onAdd(trimmed, rowState)
    setName('')
    setRowState('required')
  }

  return (
    <div className="cu-host-approval-section__add">
      <Button
        // The form exists only while open; aria-controls names it only then.
        aria-controls={open ? contentId : undefined}
        aria-expanded={open}
        disabled={disabled}
        size="sm"
        variant="ghost"
        onClick={() => setOpen(value => !value)}
      >
        Add a tool by name
      </Button>
      {open ? (
        <div className="cu-host-approval-section__add-form" id={contentId}>
          <Field
            // Field gives its hint no id; this one names the hint for the input.
            description={<span id={hintId}>{CUSTOM_TOOL_HINT}</span>}
            error={error}
            errorId={errorId}
            htmlFor={inputId}
            label="Tool name"
          >
            <TextInput
              aria-describedby={error ? `${hintId} ${errorId}` : hintId}
              aria-invalid={error ? true : undefined}
              disabled={disabled}
              id={inputId}
              invalid={Boolean(error)}
              placeholder="tool_name"
              value={name}
              onChange={event => setName(event.target.value)}
            />
          </Field>
          <div className="cu-host-approval-section__add-row">
            <SelectInput
              aria-label="Approval state for the new custom tool"
              compact
              disabled={disabled}
              value={rowState}
              onChange={event => setRowState(event.target.value === 'skip' ? 'skip' : 'required')}
            >
              <option value="required">{ROW_STATE_LABELS.required}</option>
              <option value="skip">{ROW_STATE_LABELS.skip}</option>
            </SelectInput>
            <Button
              disabled={disabled || Boolean(error) || !name.trim()}
              size="sm"
              variant="ghost"
              onClick={add}
            >
              Add
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function OutcomeMessage({
  message,
  creations,
  messageRef,
  retryDisabled,
  onRetry,
}: OutcomeMessageProps) {
  const { outcome, retry, creationsAtSave } = message
  let body: React.ReactNode
  switch (outcome.kind) {
    case 'conflict':
      body = TOOLS_CHANGED_MESSAGE
      break
    case 'created_elsewhere':
      // Step 3: a block a write of this tab created since Save is not from
      // elsewhere. Read now, so a creating write whose answer reached the tab
      // after the stop still counts.
      body =
        creations > creationsAtSave
          ? BLOCK_CREATED_SAVE_AGAIN_TEXT
          : APPROVAL_CREATED_ELSEWHERE_MESSAGE
      break
    case 'reconfirm':
      body = RECONFIRM_NOT_SENT_MESSAGE
      break
    case 'refused':
      body = (
        <>
          <p className="cu-host-approval-section__message-text">{SAVE_REFUSED_TEXT}</p>
          <ul className="cu-host-approval-section__message-list">
            {outcome.errors.map(({ field, message: text }) => (
              <li key={`${field} ${text}`}>{field ? `${field}: ${text}` : text}</li>
            ))}
          </ul>
        </>
      )
      break
    case 'unsupported':
      // The older-CRD message, in place of the field list (spec §6.4).
      body = (
        <p className="cu-host-approval-section__message-text">
          {fieldsUnsupportedMessage(outcome.fields)}
        </p>
      )
      break
    case 'not_stored':
      body = (
        <>
          <p className="cu-host-approval-section__message-text">
            {notStoredMessage(outcome.fields)}
          </p>
          <p className="cu-host-approval-section__message-text">
            {`Stored now: ${outcome.fields
              .map(field => `${field}: ${liveText(field, outcome.live[field])}`)
              .join('; ')}`}
          </p>
        </>
      )
      break
    case 'error':
      body = (
        <>
          <p className="cu-host-approval-section__message-text">{outcome.message}</p>
          {retry ? (
            <Button disabled={retryDisabled} size="sm" variant="ghost" onClick={onRetry}>
              Retry
            </Button>
          ) : null}
        </>
      )
      break
    default:
      body = outcome.message
  }
  return (
    <div
      className="cu-banner cu-banner--error cu-host-approval-section__message"
      ref={messageRef}
      role="alert"
      tabIndex={-1}
    >
      {body}
    </div>
  )
}

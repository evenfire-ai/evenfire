'use client'

import React, { type ReactNode, useEffect, useId, useRef } from 'react'
import {
  DataTable,
  TableCell,
  TableHeaderCell,
  TableRow,
  TableViewport,
} from '@clerum/frontend-components'
import { UNSAVED_CHANGES_TEXT } from '@components/HostApprovalSection/constants'
import { Button, CheckboxField, Field, TextAreaInput } from '@components/ui'
import { type MessagingChannel, cardSettingsOf } from '@lib/approvalEffective'
import { NeverAskList, ResultRow, manualDescriptionOf } from './ReadViews'
import {
  ALLOW_ALL_DESCRIPTION,
  AUTO_DESCRIPTION,
  BLOCKED_ROW_TEXT,
  CANCEL_LABEL,
  CHANGED_ELSEWHERE_TEXT,
  CHANNEL_COLUMN_LABEL,
  CHANNEL_LABELS,
  CHANNEL_ORDER,
  CHANNEL_SETTINGS_NOTE,
  CHANNEL_SWITCH_NOTE,
  DETAILS_LABEL,
  HIGHEST_MODE_CHOICES,
  HIGHEST_MODE_LABEL,
  HIGHEST_MODE_LINES,
  HOW_TO_FIND_IDS_LABEL,
  HOW_TO_FIND_IDS_URL,
  INHERITED_POLICY_TEXT,
  LISTED_PEOPLE_HINTS,
  LISTED_PEOPLE_LABEL,
  MAY_RUN_ABOVE_MANUAL_LABEL,
  POLICY_CHOICES,
  SAVE_LABEL,
  SWITCH_NOTICES,
  UNBLOCKED_TEXT,
  UNBLOCK_LABEL,
  WHO_CAN_RAISE_LABEL,
  hiddenListNotSavedText,
  listedLinesText,
  unknownPolicyChoiceText,
} from './constants'
import type { ListedPeopleMessage, ModesCard, ModesCardEditProps } from './types'

/**
 * One radio, labelled by the shared Field: the label, the line beside it, and
 * what follows (a mode's Details). The input sits outside the Field so that
 * the Field's label names it through htmlFor.
 */
function Choice({
  name,
  value,
  label,
  line,
  checked,
  disabled,
  onChoose,
  children,
}: {
  name: string
  value: string
  label: string
  line: string
  checked: boolean
  disabled: boolean
  onChoose: () => void
  children?: ReactNode
}) {
  const inputId = useId()
  const lineId = useId()
  return (
    <div className="cu-host-approvals-tab__card-option">
      <input
        aria-describedby={lineId}
        checked={checked}
        disabled={disabled}
        id={inputId}
        name={name}
        type="radio"
        value={value}
        onChange={onChoose}
      />
      <Field htmlFor={inputId} label={label}>
        <span className="cu-host-approvals-tab__card-option-line" id={lineId}>
          {line}
        </span>
      </Field>
      {children}
    </div>
  )
}

/**
 * "Details" of Manual, Auto or Allow all: the full description the read view
 * shows, and for Manual the tools that never ask (spec section 6.2).
 */
function ModeDetails({
  mode,
  description,
  neverAsk,
}: {
  mode: string
  description: string
  neverAsk: boolean
}) {
  return (
    <details className="cu-host-approvals-tab__card-details">
      <summary>
        {DETAILS_LABEL}
        <span className="sr-only"> of {mode}</span>
      </summary>
      <p className="cu-host-approvals-tab__note">{description}</p>
      {neverAsk ? <NeverAskList /> : null}
    </details>
  )
}

/**
 * The four highest-mode radios. The first three store `modeCeiling`; the
 * fourth removes it. The edit view opens only from Edit, which it replaces,
 * so when it mounts the checked radio takes the focus: it would otherwise
 * fall to the page body.
 */
function HighestModeGroup({ card, saving }: { card: ModesCard; saving: boolean }) {
  const name = useId()
  const groupRef = useRef<HTMLFieldSetElement | null>(null)
  const { base, draft } = card.state
  const descriptions: Record<'manual' | 'auto' | 'allow_all', string> = {
    manual: manualDescriptionOf(base.block, !base.blockExists),
    auto: AUTO_DESCRIPTION,
    allow_all: ALLOW_ALL_DESCRIPTION,
  }
  useEffect(() => {
    groupRef.current?.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.focus()
  }, [])
  return (
    <fieldset className="cu-host-approvals-tab__card-group" ref={groupRef}>
      <legend className="cu-host-approvals-tab__card-legend">{HIGHEST_MODE_LABEL}</legend>
      {HIGHEST_MODE_CHOICES.map(({ value, label }) => (
        <Choice
          checked={draft.highestMode === value}
          disabled={saving}
          key={value}
          label={label}
          line={HIGHEST_MODE_LINES[value]}
          name={name}
          value={value}
          onChoose={() => card.setHighestMode(value)}
        >
          {value === 'fixed_channels_only' ? null : (
            <ModeDetails
              description={descriptions[value]}
              mode={label}
              neverAsk={value === 'manual'}
            />
          )}
        </Choice>
      ))}
    </fieldset>
  )
}

/**
 * "Who can run above Manual from a channel". No radio is checked on an agent
 * with no approval settings of its own, or for a stored policy that is none of
 * the three; the group then says so, and Save waits for a choice. The prompt
 * also describes the group, so a screen reader that tabs into the radios
 * reads it.
 */
function PolicyGroup({ card, saving }: { card: ModesCard; saving: boolean }) {
  const name = useId()
  const promptId = useId()
  const { base, draft } = card.state
  const stored = cardSettingsOf(base.block).policy
  let prompt: string | null = null
  if (draft.policy === null && !base.blockExists) prompt = INHERITED_POLICY_TEXT
  else if (draft.policy === null && typeof stored === 'object') {
    prompt = unknownPolicyChoiceText(stored.unknown)
  }
  return (
    <fieldset
      aria-describedby={prompt === null ? undefined : promptId}
      className="cu-host-approvals-tab__card-group"
    >
      <legend className="cu-host-approvals-tab__card-legend">{WHO_CAN_RAISE_LABEL}</legend>
      {prompt === null ? null : (
        <p className="cu-host-approvals-tab__note" id={promptId}>
          {prompt}
        </p>
      )}
      {POLICY_CHOICES.map(({ value, label, description }) => (
        <Choice
          checked={draft.policy === value}
          disabled={saving}
          key={value}
          label={label}
          line={description}
          name={name}
          value={value}
          onChoose={() => card.setPolicy(value)}
        />
      ))}
    </fieldset>
  )
}

/**
 * Each distinct message once, in the order they first appear, with the lines
 * it is about: a long list with one mistake repeated shows one item.
 */
function messagesByLines(
  messages: readonly ListedPeopleMessage[]
): Array<{ message: string; text: string }> {
  const linesOf = new Map<string, number[]>()
  for (const { line, message } of messages) {
    linesOf.set(message, [...(linesOf.get(message) ?? []), line])
  }
  return [...linesOf].map(([message, lines]) => ({
    message,
    text: listedLinesText(lines, message),
  }))
}

/**
 * A channel's "Listed people": its text area, the hint under it, and the
 * errors and hints of a list the admin changed, each with its lines. A channel whose stored
 * `enabled` is false says so, with "Unblock"; after it, "Unblocked. Save to
 * apply." The people stay listed either way. That state also describes the
 * text area, which takes the focus from Unblock as the button goes, so the
 * focus stays in the row and the new state is read there.
 */
function ListedPeopleCell({
  card,
  channel,
  labelledBy,
  saving,
  storedEnabled,
}: {
  card: ModesCard
  channel: MessagingChannel
  labelledBy: string
  saving: boolean
  storedEnabled: boolean
}) {
  const stateId = useId()
  const hintId = useId()
  const messagesId = useId()
  const cellRef = useRef<HTMLDivElement | null>(null)
  const { draft } = card.state
  const { errors, hints } = card.listed[channel]
  const errorTexts = messagesByLines(errors)
  const hintTexts = messagesByLines(hints)
  const shown = errorTexts.length + hintTexts.length > 0
  const describedBy = [storedEnabled ? null : stateId, hintId, shown ? messagesId : null]
    .filter(id => id !== null)
    .join(' ')
  function unblock(): void {
    card.unblock(channel)
    cellRef.current?.querySelector('textarea')?.focus()
  }
  return (
    <div className="cu-host-approvals-tab__card-listed" ref={cellRef}>
      {storedEnabled ? null : draft.channels[channel].enabled ? (
        <p className="cu-host-approvals-tab__card-blocked" id={stateId}>
          {UNBLOCKED_TEXT}
        </p>
      ) : (
        <div className="cu-host-approvals-tab__card-blocked">
          <p id={stateId}>{BLOCKED_ROW_TEXT}</p>
          <Button disabled={saving} size="sm" variant="secondary" onClick={unblock}>
            {UNBLOCK_LABEL}
          </Button>
        </div>
      )}
      <TextAreaInput
        aria-describedby={describedBy}
        aria-invalid={errorTexts.length > 0 ? true : undefined}
        aria-labelledby={labelledBy}
        disabled={saving}
        invalid={errorTexts.length > 0}
        monospace
        rows={3}
        value={draft.channels[channel].listedText}
        onChange={event => card.setListedText(channel, event.target.value)}
      />
      <span className="cu-field__hint" id={hintId}>
        {LISTED_PEOPLE_HINTS[channel]}
      </span>
      {shown ? (
        <ul className="cu-host-approvals-tab__card-messages" id={messagesId}>
          {errorTexts.map(({ message, text }) => (
            <li className="cu-field__error" key={`error:${message}`}>
              {text}
            </li>
          ))}
          {hintTexts.map(({ message, text }) => (
            <li className="cu-field__hint" key={`hint:${message}`}>
              {text}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/**
 * The channel table: each channel type's "May run above Manual" switch and,
 * only while "Only listed people" is chosen, its listed people. A list the
 * column hides keeps its draft. Each control is named by its row and its
 * column.
 */
function ChannelTable({ card, saving }: { card: ModesCard; saving: boolean }) {
  const ids = useId()
  const { base, draft } = card.state
  const listedPolicy = draft.policy === 'designated_approvers'
  const stored = cardSettingsOf(base.block).channels
  const column = { channel: `${ids}-channel`, switch: `${ids}-switch`, listed: `${ids}-listed` }
  return (
    <div className="cu-host-approvals-tab__card-channels">
      <TableViewport embedded>
        <DataTable className="cu-host-approvals-tab__card-table" variant="embedded">
          <thead>
            <tr>
              <TableHeaderCell id={column.channel} label={CHANNEL_COLUMN_LABEL} />
              <TableHeaderCell id={column.switch} label={MAY_RUN_ABOVE_MANUAL_LABEL} />
              {listedPolicy ? (
                <TableHeaderCell id={column.listed} label={LISTED_PEOPLE_LABEL} />
              ) : null}
            </tr>
          </thead>
          <tbody>
            {CHANNEL_ORDER.map(channel => {
              const row = `${ids}-${channel}`
              return (
                <TableRow key={channel}>
                  <th id={row} scope="row">
                    {CHANNEL_LABELS[channel]}
                  </th>
                  <TableCell>
                    <CheckboxField
                      aria-labelledby={`${row} ${column.switch}`}
                      checked={draft.channels[channel].allowModeChange}
                      disabled={saving}
                      label={null}
                      onChange={event => card.setSwitch(channel, event.target.checked)}
                    />
                  </TableCell>
                  {listedPolicy ? (
                    <TableCell>
                      <ListedPeopleCell
                        card={card}
                        channel={channel}
                        labelledBy={`${row} ${column.listed}`}
                        saving={saving}
                        storedEnabled={stored[channel].enabled}
                      />
                    </TableCell>
                  ) : null}
                </TableRow>
              )
            })}
          </tbody>
        </DataTable>
      </TableViewport>
      <p className="cu-host-approvals-tab__note">{CHANNEL_SWITCH_NOTE}</p>
      {listedPolicy ? (
        <a className="cu-link" href={HOW_TO_FIND_IDS_URL} rel="noreferrer" target="_blank">
          {HOW_TO_FIND_IDS_LABEL}
        </a>
      ) : null}
    </div>
  )
}

/**
 * The card's edit view (spec section 6.2, "Edit view"): the highest mode,
 * who can run above Manual from a channel, the channel table, the Result
 * lines of the draft, the channel settings note, and Cancel and Save below
 * them, so the admin passes the outcome before saving.
 *
 * Save is enabled only while the card is open in Edit and dirty, the draft can
 * be saved (`saveInput`: a policy is chosen, and no shown list has an error),
 * the tab's newest load has settled, and no save runs. The card runs the save
 * (`onSave`) and Cancel (`onCancel`), and finds Save by `data-card-action` to
 * give it the focus back.
 */
export function ModesCardEdit({ card, loadPending, saving, onSave, onCancel }: ModesCardEditProps) {
  const { state, isDirty, saveInput, draftBlock } = card
  const { base, draft } = state
  const saveDisabled = !state.editing || !isDirty || saveInput === null || loadPending || saving
  const notSaved =
    draft.policy === 'designated_approvers'
      ? []
      : CHANNEL_ORDER.filter(channel => card.listed[channel].errors.length > 0)
  // The card's state holds one of the first two at most (`useModesCard`); each
  // notice shows as its own paragraph, so the view never hides one behind another.
  const notices = [
    ...(state.changedElsewhere ? [CHANGED_ELSEWHERE_TEXT] : []),
    ...(state.switchNotice === null ? [] : [SWITCH_NOTICES[state.switchNotice]]),
    ...(notSaved.length === 0
      ? []
      : [hiddenListNotSavedText(notSaved.map(channel => CHANNEL_LABELS[channel]))]),
  ]
  return (
    <>
      {/* Mounted with the edit view and empty until it has a notice, so the
          notice is announced when it appears: "changed elsewhere", the
          switch's (`switchNotice`), or a hidden list that is not saved. */}
      <div
        aria-live="polite"
        className={notices.length === 0 ? undefined : 'cu-banner cu-banner--info'}
        role="status"
      >
        {notices.map(text => (
          <p className="cu-host-approvals-tab__card-status-text" key={text}>
            {text}
          </p>
        ))}
      </div>
      <HighestModeGroup card={card} saving={saving} />
      <PolicyGroup card={card} saving={saving} />
      <ChannelTable card={card} saving={saving} />
      <dl className="cu-host-approvals-tab__rows">
        <ResultRow
          block={draftBlock}
          policyFromClusterDefault={!base.blockExists && draft.policy === null}
        />
      </dl>
      <p className="cu-host-approvals-tab__note">{CHANNEL_SETTINGS_NOTE}</p>
      <div className="cu-host-approvals-tab__card-actions">
        {isDirty ? (
          <span className="cu-host-approvals-tab__card-dirty" role="status">
            {UNSAVED_CHANGES_TEXT}
          </span>
        ) : null}
        <Button disabled={saving} size="sm" variant="ghost" onClick={onCancel}>
          {CANCEL_LABEL}
        </Button>
        <Button
          data-card-action="save"
          disabled={saveDisabled}
          loading={saving}
          variant="primary"
          onClick={onSave}
        >
          {SAVE_LABEL}
        </Button>
      </div>
    </>
  )
}

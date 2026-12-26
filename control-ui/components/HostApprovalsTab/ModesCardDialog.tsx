'use client'

import React from 'react'
import {
  ConfirmationDialog,
  DataTable,
  TableCell,
  TableHeaderCell,
  TableRow,
  TableViewport,
} from '@clerum/frontend-components'
import {
  LOOSENING_CANCEL_LABEL,
  LOOSENING_CONFIRM_LABEL,
  LOOSENING_DIALOG_TITLE,
} from '@components/HostApprovalSection/constants'
import { IconAlertTriangle } from '@components/icons'
import {
  type ApprovalMode,
  type SessionChannelType,
  effectiveApproval,
  modeRank,
} from '@lib/approvalEffective'
import type { CardLooseningLine } from '@lib/approvalLoosening'
import { RAISE_GUARD_LINE } from '@lib/hostApprovalSave'
import {
  AFTER_SAVE_COLUMN_LABEL,
  ALLOW_ALL_DESCRIPTION,
  AUTO_DESCRIPTION,
  CARD_FIRST_SAVE_DESCRIPTION,
  CARD_LOOSENING_DESCRIPTION,
  CHANNEL_COLUMN_LABEL,
  CLUSTER_DEFAULT_NOW_TEXT,
  CLUSTER_DEFAULT_REPLACED_NOTE,
  EMAIL_EVERYONE_RAISE_NOTE,
  EMAIL_LISTED_RAISE_NOTE,
  MODE_LABELS,
  NOW_COLUMN_LABEL,
  RESULT_CHANNEL_LABELS,
  addedPeopleText,
  earlierRaisesNote,
} from './constants'
import { RESULT_CHANNELS, resultLineOf } from './resultLines'
import type { ModesCardDialogProps } from './types'

/** One row of the table: a chat type whose outcome rises, and the people it adds. */
type DialogRow = { channel: SessionChannelType; now: string; after: string; added: string[] }

/**
 * The rows: one per chat type with a line, in the Result lines' order, each
 * cell that chat type's Result line before and after the save. On a first
 * save the "Now" of Telegram, Slack and Teams is the cluster default's,
 * which the page cannot read (the lines say `cluster_default`). "Added:"
 * names the people whose own line this is and who were not listed before:
 * a person added whose outcome does not rise is no line, and no addition
 * the admin confirms. It shows only under "Only listed people": under any
 * other policy a listing gives nothing.
 *
 * A first save (`before` undefined) is otherwise read as `{}`, the code
 * defaults, as lib/approvalLoosening measures it: Desktop and email read the
 * Host alone (Desktop up to Allow all, email at Manual), and no one is listed.
 */
function rowsOf(
  lines: readonly CardLooseningLine[],
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>
): DialogRow[] {
  const listedBefore = effectiveApproval(before ?? {}).channels
  const listedCounts = effectiveApproval(after).policy === 'designated_approvers'
  return RESULT_CHANNELS.flatMap(channel => {
    const own = lines.filter(line => line.channel === channel)
    if (own.length === 0) return []
    const was: readonly string[] = channel === 'rpc' ? [] : listedBefore[channel].approvers
    const added = listedCounts
      ? own.flatMap(({ owner }) => (owner !== null && !was.includes(owner) ? [owner] : []))
      : []
    const fromClusterDefault = own.some(line => line.now === 'cluster_default')
    return [
      {
        channel,
        now: fromClusterDefault
          ? CLUSTER_DEFAULT_NOW_TEXT
          : resultLineOf(before ?? {}, channel).text,
        after: resultLineOf(after, channel).text,
        added,
      },
    ]
  })
}

/** The highest of `modes`, or null for none. */
function highest(modes: readonly ApprovalMode[]): ApprovalMode | null {
  return modes.reduce<ApprovalMode | null>(
    (top, mode) => (top === null || modeRank(mode) > modeRank(top) ? mode : top),
    null
  )
}

/**
 * The notes under the table (spec section 6.6), each from the lines:
 * - the full description of each mode a line reaches, Auto before Allow all;
 * - when the Desktop or the email row rises, that earlier raises return, up
 *   to the highest mode those rows reach;
 * - when the email row rises, who counts as a sender, by the policy saved;
 * - on a first save, that the cluster default it replaces may have been
 *   stricter.
 */
function notesOf(
  lines: readonly CardLooseningLine[],
  after: Record<string, unknown>,
  firstSave: boolean
): string[] {
  const reached = new Set(lines.map(line => line.after))
  const notes: string[] = []
  if (reached.has('auto')) notes.push(AUTO_DESCRIPTION)
  if (reached.has('allow_all')) notes.push(ALLOW_ALL_DESCRIPTION)
  const sessionKept = highest(
    lines.filter(line => line.channel === 'rpc' || line.channel === 'email').map(line => line.after)
  )
  if (sessionKept !== null) notes.push(earlierRaisesNote(MODE_LABELS[sessionKept]))
  if (lines.some(line => line.channel === 'email')) {
    // Email rises only under a policy that lets someone above Manual.
    const policy = effectiveApproval(after).policy
    if (policy === 'designated_approvers') notes.push(EMAIL_LISTED_RAISE_NOTE)
    else if (policy === 'open') notes.push(EMAIL_EVERYONE_RAISE_NOTE)
  }
  if (firstSave) notes.push(CLUSTER_DEFAULT_REPLACED_NOTE)
  return notes
}

/**
 * The card's confirmation dialog (spec section 6.6, "Card changes" and
 * "First save on an inheriting Host"). It lists every line of the save it
 * confirms, from the card's base to the block Save builds, and nothing is
 * sent until the admin confirms. A first save always shows it; with no line,
 * it has no table and says the agent gets its own settings. After the raise
 * guard stopped a save (§6.9 step 6), the guard's line follows the
 * description, above the table, and is part of the dialog's accessible
 * description.
 */
export function ModesCardDialog({
  lines,
  before,
  after,
  firstSave,
  guard,
  onCancel,
  onConfirm,
}: ModesCardDialogProps) {
  const rows = rowsOf(lines, before, after)
  const description =
    firstSave && rows.length === 0 ? CARD_FIRST_SAVE_DESCRIPTION : CARD_LOOSENING_DESCRIPTION
  return (
    <ConfirmationDialog
      cancelLabel={LOOSENING_CANCEL_LABEL}
      confirmLabel={LOOSENING_CONFIRM_LABEL}
      description={
        <>
          {description}
          {guard ? <p className="cu-host-approvals-tab__dialog-guard">{RAISE_GUARD_LINE}</p> : null}
        </>
      }
      icon={<IconAlertTriangle />}
      open
      title={LOOSENING_DIALOG_TITLE}
      tone="warning"
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      <div className="cu-host-approvals-tab__dialog">
        {rows.length > 0 ? (
          <TableViewport embedded>
            <DataTable className="cu-host-approvals-tab__dialog-table" variant="embedded">
              <thead>
                <tr>
                  <TableHeaderCell label={CHANNEL_COLUMN_LABEL} />
                  <TableHeaderCell label={NOW_COLUMN_LABEL} />
                  <TableHeaderCell label={AFTER_SAVE_COLUMN_LABEL} />
                </tr>
              </thead>
              <tbody>
                {rows.map(row => (
                  <TableRow key={row.channel}>
                    <th scope="row">{RESULT_CHANNEL_LABELS[row.channel]}</th>
                    <TableCell>
                      <span className="cu-host-approvals-tab__dialog-line">{row.now}</span>
                    </TableCell>
                    <TableCell>
                      <span className="cu-host-approvals-tab__dialog-line">{row.after}</span>
                      {row.added.length > 0 ? (
                        <p className="cu-host-approvals-tab__dialog-added">
                          {addedPeopleText(row.added)}
                        </p>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
              </tbody>
            </DataTable>
          </TableViewport>
        ) : null}
        {notesOf(lines, after, firstSave).map(note => (
          <p className="cu-host-approvals-tab__dialog-note" key={note}>
            {note}
          </p>
        ))}
      </div>
    </ConfirmationDialog>
  )
}

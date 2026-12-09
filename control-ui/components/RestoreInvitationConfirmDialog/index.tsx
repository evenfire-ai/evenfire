'use client'

import { useId, useState } from 'react'
import { DialogShell } from '@clerum/frontend-components'
import { Field, TextInput } from '@components/ui'
import { formatRemovedDate, formatRestoreInvitationTeams } from '@lib/memberRestore'
import type { RestoreInvitationConfirmDialogProps } from './types'

const MAX_REASON_LENGTH = 512

/**
 * Asks the admin to confirm that an invitation to a removed member's address
 * restores their account when accepted. The owning page mounts it after the
 * invitation route answered 409 `member_email_retired`, and resends the same
 * request with `restoreRemovedMember: {reason}` on confirm.
 */
export function RestoreInvitationConfirmDialog({
  removedAt,
  teams,
  busy,
  error,
  onCancel,
  onConfirm,
}: RestoreInvitationConfirmDialogProps) {
  const reasonId = useId()
  const [reason, setReason] = useState('')
  const trimmedReason = reason.trim()

  return (
    <DialogShell
      busy={busy}
      description={`This person was removed on ${formatRemovedDate(removedAt)}. If they accept this invitation, their account is restored with only these teams: ${formatRestoreInvitationTeams(teams)}.`}
      error={error || undefined}
      footer={
        <>
          <button
            className="eft-dialog__button eft-dialog__button--secondary"
            disabled={busy}
            onClick={onCancel}
            type="button"
          >
            Cancel
          </button>
          <button
            className="eft-dialog__button eft-dialog__button--primary"
            disabled={busy || !trimmedReason}
            onClick={() => onConfirm(trimmedReason)}
            type="button"
          >
            {busy ? 'Sending…' : 'Invite and restore'}
          </button>
        </>
      }
      onDismiss={onCancel}
      open
      title="Restore a removed member?"
    >
      <Field htmlFor={reasonId} label="Reason (required)">
        <TextInput
          disabled={busy}
          id={reasonId}
          maxLength={MAX_REASON_LENGTH}
          onChange={event => setReason(event.target.value)}
          value={reason}
        />
      </Field>
    </DialogShell>
  )
}

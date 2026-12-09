'use client'

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { DialogShell } from '@clerum/frontend-components'
import { SelectionDropdown } from '@components/SelectionDropdown'
import { CheckboxField, Field, SelectInput, TextInput } from '@components/ui'
import { createRestoreRemovedUserRequest, isSilentApiError, restoreRemovedUser } from '@lib/api'
import type { RestoreRemovedUserRequest, TeamRole } from '@lib/api'
import { describeRestoreError, formatRemovedDate } from '@lib/memberRestore'
import { formatTeamRole } from '@lib/teamRoles'
import type { RestoreMemberDialogProps, RestoreRoleSelectProps } from './types'

const TEAM_ROLES: TeamRole[] = ['member', 'inviter', 'admin']
const MAX_REASON_LENGTH = 512

function RoleSelect({ ariaLabel, disabled, onChange, value }: RestoreRoleSelectProps) {
  return (
    <SelectInput
      aria-label={ariaLabel}
      compact
      disabled={disabled}
      onChange={event => onChange(event.target.value as TeamRole)}
      value={value}
    >
      {TEAM_ROLES.map(role => (
        <option key={role} value={role}>
          {formatTeamRole(role)}
        </option>
      ))}
    </SelectInput>
  )
}

/**
 * Restores a removed member with only the access chosen here. The parent mounts
 * it while a member is selected, so one mount is one open: the request identity
 * is created on open and reused by every retry, and a response that arrives
 * after the dialog closed is dropped.
 */
export function RestoreMemberDialog({
  member,
  teams,
  onDismiss,
  onRestored,
}: RestoreMemberDialogProps) {
  const otherTeamsId = useId()
  const reasonId = useId()
  const [tickedTeamIds, setTickedTeamIds] = useState<string[]>([])
  const [previousRoles, setPreviousRoles] = useState<Record<string, TeamRole>>(() =>
    Object.fromEntries(member.previousTeams.map(team => [team.teamId, team.role]))
  )
  const [otherTeamIds, setOtherTeamIds] = useState<string[]>([])
  const [otherTeamsRole, setOtherTeamsRole] = useState<TeamRole>('member')
  const [reason, setReason] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const requestRef = useRef<RestoreRemovedUserRequest | null>(null)
  const submittingRef = useRef(false)
  const openRef = useRef(false)

  useEffect(() => {
    openRef.current = true
    requestRef.current = createRestoreRemovedUserRequest()
    return () => {
      openRef.current = false
      requestRef.current = null
    }
  }, [])

  const previousTeamIds = useMemo(
    () => new Set(member.previousTeams.map(team => team.teamId)),
    [member.previousTeams]
  )
  const otherTeamOptions = useMemo(
    () =>
      teams
        .filter(team => !previousTeamIds.has(team.id))
        .map(team => ({ value: team.id, label: team.name })),
    [previousTeamIds, teams]
  )
  const trimmedReason = reason.trim()
  const canSubmit = trimmedReason.length > 0 && !submitting
  const memberLabel = member.displayName || member.name || member.email

  function toggleTeam(teamId: string, ticked: boolean) {
    setTickedTeamIds(current => {
      const others = current.filter(id => id !== teamId)
      return ticked ? [...others, teamId] : others
    })
  }

  async function submit() {
    if (submittingRef.current || !canSubmit) return
    submittingRef.current = true
    setSubmitting(true)
    setError('')
    const ticked = new Set(tickedTeamIds)
    const chosenTeams = [
      ...member.previousTeams
        .filter(team => ticked.has(team.teamId))
        .map(team => ({ teamId: team.teamId, role: previousRoles[team.teamId] || team.role })),
      ...otherTeamIds.map(teamId => ({ teamId, role: otherTeamsRole })),
    ]
    const request = requestRef.current ?? (requestRef.current = createRestoreRemovedUserRequest())
    try {
      const result = await restoreRemovedUser(
        member.id,
        { reason: trimmedReason, lifecycleVersion: member.lifecycleVersion, teams: chosenTeams },
        request
      )
      if (!openRef.current) return
      requestRef.current = null
      onRestored({ id: result.id, lifecycleVersion: result.lifecycleVersion })
    } catch (caught) {
      // A 401 already went through the session-expiry handler.
      if (!openRef.current || isSilentApiError(caught)) return
      setError(describeRestoreError(caught))
    } finally {
      submittingRef.current = false
      if (openRef.current) setSubmitting(false)
    }
  }

  return (
    <DialogShell
      busy={submitting}
      description={`${memberLabel} (${member.email}) was removed on ${formatRemovedDate(member.removedAt)}. Restoring makes the account active again with only the access you choose below. Sessions, connectors, approval channels, Host and workflow access are not restored.`}
      error={error || undefined}
      footer={
        <>
          <button
            className="eft-dialog__button eft-dialog__button--secondary"
            disabled={submitting}
            onClick={onDismiss}
            type="button"
          >
            Cancel
          </button>
          <button
            className="eft-dialog__button eft-dialog__button--primary"
            disabled={!canSubmit}
            onClick={() => void submit()}
            type="button"
          >
            {submitting ? 'Restoring…' : 'Restore account'}
          </button>
        </>
      }
      onDismiss={onDismiss}
      open
      size="large"
      title="Restore member?"
    >
      <div className="cu-field">
        <span className="cu-field__label">Previously in</span>
        {member.previousTeams.length > 0 ? (
          <ul className="cu-restore-member__teams">
            {member.previousTeams.map(team => (
              <li className="cu-restore-member__team" key={team.teamId}>
                <CheckboxField
                  checked={tickedTeamIds.includes(team.teamId)}
                  className="cu-checkbox-field--centered"
                  disabled={submitting}
                  label={team.teamName}
                  onChange={event => toggleTeam(team.teamId, event.currentTarget.checked)}
                />
                <RoleSelect
                  ariaLabel={`Role in ${team.teamName}`}
                  disabled={submitting}
                  onChange={role =>
                    setPreviousRoles(current => ({ ...current, [team.teamId]: role }))
                  }
                  value={previousRoles[team.teamId] || team.role}
                />
              </li>
            ))}
          </ul>
        ) : (
          <p className="cu-muted-note--compact">No previous teams.</p>
        )}
      </div>

      <div className="cu-field">
        <label htmlFor={otherTeamsId}>Add to other teams</label>
        <SelectionDropdown
          disabled={submitting}
          emptyLabel="No other teams."
          id={otherTeamsId}
          inline
          onChange={setOtherTeamIds}
          options={otherTeamOptions}
          placeholder="Select teams"
          searchPlaceholder="Search teams..."
          selectionLabel="Selected teams"
          value={otherTeamIds}
        />
        <RoleSelect
          ariaLabel="Role in other teams"
          disabled={submitting}
          onChange={setOtherTeamsRole}
          value={otherTeamsRole}
        />
      </div>

      <Field htmlFor={reasonId} label="Reason (required)">
        <TextInput
          disabled={submitting}
          id={reasonId}
          maxLength={MAX_REASON_LENGTH}
          onChange={event => setReason(event.target.value)}
          value={reason}
        />
      </Field>
    </DialogShell>
  )
}

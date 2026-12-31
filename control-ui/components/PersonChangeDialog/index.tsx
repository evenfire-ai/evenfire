'use client'

import { useEffect, useRef, useState } from 'react'
import { ConfirmationDialog, DialogShell } from '@clerum/frontend-components'
import { OnboardingMailQuestion } from '@components/OnboardingMailQuestion'
import { useToast } from '@components/Toast'
import { CheckboxField } from '@components/ui'
import {
  describeAdministratorError,
  describeReadError,
  saysPersonIsGone,
} from '@lib/administratorErrors'
import { demoteAdministrator, promoteMember, removePerson } from '@lib/administrators'
import type { DesignationResult, ObservedChange } from '@lib/administrators.types'
import {
  deleteAdminTeam,
  getAdminTeams,
  getAdminUserTeams,
  isSilentApiError,
  newRequestId,
} from '@lib/api'
import type { OnboardingMailTarget } from '@lib/hooks/useOnboardingMail'
import { saysIdentityCapabilitiesChanged } from '@lib/identityCapabilities'
import { describeDifference, readObservedPerson } from '@lib/observedPerson'
import type { ObservedPerson } from '@lib/observedPerson.types'
import type { DeleteCandidateTeam } from '@lib/profileAdminDelete'
import { formatTeamNames, getSoloMemberTeamsForUser } from '@lib/profileAdminDelete'
import { PERSON_CHANGE_TEXTS, alreadyDone } from './texts'
import type { PersonChange, PersonChangeDialogProps, PersonChangeTarget } from './types'

const SEND: Record<
  PersonChange,
  (change: ObservedChange) => Promise<DesignationResult | { deleted: boolean }>
> = {
  promote: promoteMember,
  demote: demoteAdministrator,
  remove: removePerson,
}

async function readTeamsWithoutOthers(userId: string): Promise<DeleteCandidateTeam[]> {
  const [own, all] = await Promise.all([getAdminUserTeams(userId), getAdminTeams()])
  return getSoloMemberTeamsForUser(own.items || [], all.items || [])
}

/** Deletes the teams that the removal left empty, and returns those that are still there. */
async function deleteTeams(teams: DeleteCandidateTeam[]): Promise<DeleteCandidateTeam[]> {
  const results = await Promise.allSettled(teams.map(team => deleteAdminTeam(team.id)))
  return teams.filter((_, index) => results[index]?.status === 'rejected')
}

function PersonChangeConfirmation({
  target,
  onClose,
  onChanged,
  onOutdated,
  onModeChanged,
}: PersonChangeDialogProps & { target: PersonChangeTarget }) {
  const { change, userId } = target
  const texts = PERSON_CHANGE_TEXTS[change]
  const { showToast } = useToast()
  const [person, setPerson] = useState<ObservedPerson | null>(null)
  const [teams, setTeams] = useState<DeleteCandidateTeam[]>([])
  const [teamsUnknown, setTeamsUnknown] = useState('')
  const [withTeams, setWithTeams] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [promoted, setPromoted] = useState<OnboardingMailTarget | null>(null)
  const closeButton = useRef<HTMLButtonElement | null>(null)
  const sending = useRef(false)
  // The same key for every attempt with what the administrator saw, so that a repeated
  // request is not carried out twice.
  const attempt = useRef<{ generation: string; idempotencyKey: string } | null>(null)
  const open = useRef(true)

  function showFailure(failure: unknown, text: string) {
    if (isSilentApiError(failure)) return
    setError(text)
    if (saysIdentityCapabilitiesChanged(failure)) onModeChanged()
  }

  useEffect(() => {
    open.current = true
    async function load() {
      const [read, ownTeams] = await Promise.allSettled([
        readObservedPerson(userId),
        change === 'remove' ? readTeamsWithoutOthers(userId) : [],
      ])
      if (!open.current) return
      if (read.status === 'rejected') {
        const isGone = saysPersonIsGone(read.reason)
        if (isGone) onOutdated()
        showFailure(
          read.reason,
          isGone || saysIdentityCapabilitiesChanged(read.reason)
            ? describeAdministratorError(read.reason)
            : describeReadError(read.reason, 'Failed to load this person')
        )
        return
      }
      setPerson(read.value)
      if (alreadyDone(change, read.value)) onOutdated()
      if (ownTeams.status === 'fulfilled') setTeams(ownTeams.value)
      else {
        setTeamsUnknown(
          describeReadError(ownTeams.reason, 'Failed to check teams before removing this person')
        )
      }
    }
    void load()
    return () => {
      open.current = false
    }
    // Once for each dialog: its key is the person and the change.
  }, [])

  /** Shows the person as they are now, for a new decision with a new key. */
  async function showWhatChanged(before: ObservedPerson, refusal: string) {
    onOutdated()
    try {
      const now = await readObservedPerson(userId)
      if (!open.current) return
      setPerson(now)
      setError(`${refusal} ${describeDifference(before, now)}`)
    } catch (readError) {
      if (!open.current) return
      // Nobody may confirm what they cannot see.
      setPerson(null)
      showFailure(readError, `${refusal} ${describeReadError(readError, '')}`.trim())
    }
  }

  async function confirm() {
    if (!person || sending.current) return
    sending.current = true
    setPending(true)
    setError('')
    if (attempt.current?.generation !== person.generation) {
      attempt.current = { generation: person.generation, idempotencyKey: newRequestId() }
    }
    try {
      const result = await SEND[change]({
        userId,
        observedGeneration: person.generation,
        idempotencyKey: attempt.current.idempotencyKey,
      })
      const kept = withTeams ? await deleteTeams(teams) : []
      if (!open.current) return
      if (kept.length > 0) {
        showToast(
          `${texts.done(person.name)} ${kept.length === 1 ? 'This team' : 'These teams'} could not be deleted: ${formatTeamNames(kept)}.`,
          { tone: 'error' }
        )
      } else {
        showToast(texts.done(person.name), { tone: 'success' })
      }
      onChanged(target)
      if (change === 'promote' && 'outcome' in result && result.outcome === 'changed') {
        setPromoted({ userId, generation: result.generation, email: person.email })
        return
      }
      onClose()
    } catch (failure) {
      if (!open.current) return
      const text = describeAdministratorError(failure)
      if ((failure as { code?: unknown }).code === 'target_changed') {
        await showWhatChanged(person, text)
        return
      }
      if (saysPersonIsGone(failure)) {
        setPerson({ ...person, isRemoved: true })
        onOutdated()
      }
      showFailure(failure, text)
    } finally {
      sending.current = false
      if (open.current) setPending(false)
    }
  }

  if (promoted && person) {
    return (
      <DialogShell
        open
        title={texts.done(person.name)}
        onDismiss={onClose}
        // Not the button that sends: one more Enter than needed would send the mail.
        initialFocusRef={closeButton}
        footer={
          <button
            ref={closeButton}
            type="button"
            className="eft-dialog__button eft-dialog__button--secondary"
            onClick={onClose}
          >
            Close
          </button>
        }
      >
        <OnboardingMailQuestion person={promoted} />
      </DialogShell>
    )
  }

  const settled = person ? alreadyDone(change, person) : null
  const undecided = person !== null && settled === null
  return (
    <ConfirmationDialog
      open
      title={
        person ? texts.title(person.name) : error ? 'This person could not be loaded' : 'Loading…'
      }
      description={
        person
          ? (settled ??
            texts.consequences(
              person,
              <>
                <strong>{person.name}</strong> ({person.email})
              </>
            ))
          : undefined
      }
      tone={texts.tone}
      confirmLabel={texts.confirmLabel}
      confirmDisabled={!undecided}
      pending={pending}
      error={error || undefined}
      onCancel={onClose}
      onConfirm={() => void confirm()}
    >
      {undecided && (teamsUnknown || teams.length > 0) ? (
        <>
          {teamsUnknown ? <div className="cu-banner cu-banner--error">{teamsUnknown}</div> : null}
          {teams.length > 0 ? (
            <CheckboxField
              checked={withTeams}
              disabled={pending}
              label="Delete empty teams too"
              description={`Also delete ${teams.length === 1 ? 'this team' : 'these teams'} after the account is removed: ${formatTeamNames(teams)}.`}
              onChange={event => setWithTeams(event.currentTarget.checked)}
            />
          ) : null}
        </>
      ) : null}
    </ConfirmationDialog>
  )
}

/**
 * Asks before somebody is promoted, demoted or removed, for unified accounts. It reads the
 * person when it opens, because the lists do not know what a change has to repeat, and an
 * answer for another person can never reach it. After a promotion it asks about the mail.
 */
export function PersonChangeDialog(props: PersonChangeDialogProps) {
  const { target } = props
  if (!target) return null
  return (
    <PersonChangeConfirmation
      key={`${target.change}:${target.userId}`}
      {...props}
      target={target}
    />
  )
}

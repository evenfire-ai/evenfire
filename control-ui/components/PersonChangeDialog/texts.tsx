import type { ReactNode } from 'react'
import { MEMBER_REMOVAL_ENDS } from '@constants/memberRemoval'
import type { ObservedPerson } from '@lib/observedPerson.types'
import type { PersonChange } from './types'

type ChangeTexts = {
  title: (name: string) => string
  confirmLabel: string
  tone: 'info' | 'warning' | 'error'
  /** What the person keeps and loses. */
  consequences: (person: ObservedPerson, who: ReactNode) => ReactNode
  done: (name: string) => string
}

export const PERSON_CHANGE_TEXTS: Record<PersonChange, ChangeTexts> = {
  promote: {
    title: name => `Make ${name} an administrator?`,
    confirmLabel: 'Make administrator',
    tone: 'info',
    consequences: (_person, who) => (
      <>
        <p>{who} gets full access to Control UI and signs in with the account they have now.</p>
        <p>Their teams, agents and access to the Desktop App stay as they are.</p>
      </>
    ),
    done: name => `${name} is an administrator now.`,
  },
  demote: {
    title: name => `Demote ${name}?`,
    confirmLabel: 'Demote',
    tone: 'warning',
    consequences: (_person, who) => (
      <>
        <p>
          {who} loses access to Control UI at once. This also ends their Desktop EvenDrive operator
          access and cancels the open admin invitations they sent.
        </p>
        <p>
          They stay a member: their account, password, teams, agents and access to the Desktop App
          stay as they are.
        </p>
      </>
    ),
    done: name => `${name} is no longer an administrator and stays a member.`,
  },
  remove: {
    title: name => `Remove ${name}?`,
    confirmLabel: 'Remove',
    tone: 'error',
    consequences: (person, who) => (
      <>
        <p>
          {who} can no longer sign in. This ends their {MEMBER_REMOVAL_ENDS}. It cannot be undone.
        </p>
        {person.isAdministrator ? (
          <p>
            They are an administrator: this also ends their access to Control UI and cancels the
            open admin invitations they sent.
          </p>
        ) : null}
      </>
    ),
    done: name => `${name} was removed.`,
  },
}

/** Why there is nothing to confirm any more, or null. */
export function alreadyDone(change: PersonChange, person: ObservedPerson): string | null {
  if (person.isRemoved) return `${person.name} has already been removed.`
  if (change === 'promote' && person.isAdministrator) {
    return `${person.name} is an administrator already.`
  }
  if (change === 'demote' && !person.isAdministrator) {
    return `${person.name} is not an administrator any more.`
  }
  return null
}

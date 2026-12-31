'use client'

import { useEffect, useRef, useState } from 'react'
import { SingleValueEditDialog } from '@clerum/frontend-components'
import { useToast } from '@components/Toast'
import { Field, TextInput } from '@components/ui'
import {
  describeAdministratorError,
  describeMailError,
  describeReadError,
  saysPersonIsGone,
} from '@lib/administratorErrors'
import { changeMemberAddress } from '@lib/administrators'
import { isSilentApiError, requestControlUISettingsEmailChange } from '@lib/api'
import { saysIdentityCapabilitiesChanged } from '@lib/identityCapabilities'
import { describeDifference, readObservedPerson } from '@lib/observedPerson'
import type { MemberAddressDialogProps } from './types'

const sameAddress = (left: string, right: string) =>
  left.trim().toLowerCase() === right.trim().toLowerCase()

/** Changes the address that a person signs in with, for unified accounts. */
export function MemberAddressDialog({
  open,
  person,
  isCurrent,
  onClose,
  onPerson,
  onConfirmationSent,
  onModeChanged,
}: MemberAddressDialogProps) {
  const { showToast } = useToast()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const sending = useRef(false)
  const shown = useRef(true)

  useEffect(() => {
    shown.current = true
    return () => {
      shown.current = false
    }
  }, [])

  useEffect(() => {
    if (open) setError('')
  }, [open])

  function finish(email: string) {
    showToast(`${person.name} signs in with ${email} now.`, { tone: 'success' })
    onClose()
  }

  /** Somebody else was faster, or an earlier attempt without an answer has done it. */
  async function showWhatChanged(email: string, refusal: string) {
    try {
      const now = await readObservedPerson(person.id)
      if (!shown.current) return
      onPerson(now)
      if (sameAddress(now.email, email)) finish(now.email)
      else setError(`${refusal} ${describeDifference(person, now)}`)
    } catch (failure) {
      if (!shown.current || isSilentApiError(failure)) return
      setError(`${refusal} ${describeReadError(failure, '')}`.trim())
    }
  }

  async function save(typed: string) {
    if (sending.current) return
    const email = typed.trim()
    sending.current = true
    setPending(true)
    setError('')
    try {
      if (isCurrent) {
        const { confirmation } = await requestControlUISettingsEmailChange(email)
        if (!shown.current) return
        onConfirmationSent(confirmation.email)
        onClose()
        return
      }
      const result = await changeMemberAddress({
        userId: person.id,
        observedGeneration: person.generation,
        observedEmail: person.email,
        email,
      })
      if (!shown.current) return
      onPerson({ ...person, email: result.email, generation: result.generation })
      finish(result.email)
    } catch (failure) {
      if (!shown.current || isSilentApiError(failure)) return
      const text = isCurrent ? describeMailError(failure) : describeAdministratorError(failure)
      if ((failure as { code?: unknown }).code === 'target_changed') {
        await showWhatChanged(email, text)
        return
      }
      if (saysPersonIsGone(failure)) {
        // The page has no address to change then, and no dialog that could show the text.
        showToast(text, { tone: 'error' })
        onPerson({ ...person, isRemoved: true })
        onClose()
        return
      }
      setError(text)
      if (saysIdentityCapabilitiesChanged(failure)) onModeChanged()
    } finally {
      sending.current = false
      if (shown.current) setPending(false)
    }
  }

  return (
    <SingleValueEditDialog<string>
      open={open}
      initialValue={person.email}
      isEqual={sameAddress}
      title="Change primary email"
      description={
        isCurrent
          ? 'You get an email at the new address. Your address changes when you confirm it there.'
          : `${person.name} signs in with this address. The new one counts at once, and links that were sent to the old one stop working.`
      }
      error={error || undefined}
      pending={pending}
      saveLabel={isCurrent ? 'Send confirmation' : 'Change email'}
      onDismiss={onClose}
      onSave={value => void save(value)}
      renderEditor={({ value, onChange, disabled }) => (
        <Field label="Primary email" htmlFor="member-address-input" required>
          <TextInput
            id="member-address-input"
            type="email"
            required
            value={value}
            onChange={event => onChange(event.target.value)}
            disabled={disabled}
          />
        </Field>
      )}
    />
  )
}

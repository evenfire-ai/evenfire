'use client'

import { type FormEvent, useState } from 'react'
import { useRouter } from 'next/navigation'
import { CONTROL_ROUTES } from '@constants/routes'
import type { AdministratorInvitationRefusal } from '@lib/administratorInvitation.types'
import {
  FORM_CHANGED,
  administratorInvitationRefusal,
  administratorInvitationText,
  isFinalInvitationCode,
  newAdministratorFormRefusal,
} from '@lib/administratorInvitationErrors'
import { completeAdministratorInvitation } from '@lib/api'
import { AuthTextField } from '../AuthTextField'
import { Button } from '../ui'
import { InvitationRefused } from './InvitationRefused'
import type { AdministratorInvitationProps } from './types'

/**
 * Creates the account of a new administrator, with unified accounts. Without JavaScript the
 * form goes to the route of `action`.
 */
export function AdministratorInvitation({
  csrfToken,
  email,
  initialName,
  initialRefusal,
  token,
}: AdministratorInvitationProps) {
  const router = useRouter()
  const [name, setName] = useState(initialName)
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [refusal, setRefusal] = useState<AdministratorInvitationRefusal | null>(initialRefusal)
  const [saving, setSaving] = useState(false)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const wrong = newAdministratorFormRefusal({ name, password, confirmPassword })
    setRefusal(wrong)
    if (wrong) return

    setSaving(true)
    try {
      const { login } = await completeAdministratorInvitation({
        token,
        email,
        name: name.trim(),
        password,
      })
      // Still saving: this form stays until the next page is there, and must not be sent again.
      router.push(CONTROL_ROUTES.adminInvitations.setupComplete({ login: login.email }))
    } catch (error) {
      setSaving(false)
      const refused = administratorInvitationRefusal(error)
      setRefusal(refused)
      // The page then asks again which form it has to show.
      if (refused.code === FORM_CHANGED) {
        router.push(CONTROL_ROUTES.adminInvitations.detail(token, { error: FORM_CHANGED }))
      }
    }
  }

  if (refusal && isFinalInvitationCode(refusal.code)) {
    return <InvitationRefused code={refusal.code} />
  }

  const field = (fieldName: 'name' | 'password' | 'confirmPassword') => ({
    id: `administrator-invitation-${fieldName}`,
    name: fieldName,
    disabled: saving,
    error: refusal?.field === fieldName ? administratorInvitationText(refusal.code) : undefined,
  })

  return (
    <form
      method="post"
      action={CONTROL_ROUTES.adminInvitations.complete(token)}
      onSubmit={event => void handleSubmit(event)}
      noValidate
    >
      <input type="hidden" name="email" value={email} />
      <input type="hidden" name="csrfToken" value={csrfToken} />
      <div className="cu-admin-invite-email">
        <span className="cu-settings-row__label">Email</span>
        <span className="cu-settings-row__value">{email}</span>
      </div>
      <AuthTextField
        {...field('name')}
        label="Name"
        autoComplete="name"
        value={name}
        onValueChange={setName}
      />
      <AuthTextField
        {...field('password')}
        label="Password"
        type="password"
        autoComplete="new-password"
        value={password}
        onValueChange={setPassword}
      />
      <AuthTextField
        {...field('confirmPassword')}
        label="Confirm password"
        type="password"
        autoComplete="new-password"
        value={confirmPassword}
        onValueChange={setConfirmPassword}
      />
      {refusal && !refusal.field ? (
        <div className="cu-banner cu-banner--error" role="alert">
          {administratorInvitationText(refusal.code)}
        </div>
      ) : null}
      <Button type="submit" variant="primary" block className="cu-login-submit" loading={saving}>
        {saving ? 'Finishing...' : 'Finish setup'}
      </Button>
    </form>
  )
}

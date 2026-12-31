'use client'

import { type FormEvent, useState } from 'react'
import {
  administratorInvitationText,
  newAdministratorFormRefusal,
} from '@lib/administratorInvitationErrors'
import { type FirstSetupField, firstSetupRefusal } from '@lib/administratorSignInErrors'
import { completeFirstSetup } from '@lib/api'
import { AuthPageCard } from '../AuthPageCard'
import { AuthTextField } from '../AuthTextField'
import { Button } from '../ui'
import type { FirstSetupProps } from './types'

type FieldName = FirstSetupField | 'confirmPassword'

/** Creates the first administrator of an installation in which administrators are members. */
export function FirstSetup({ onDone, onDoneBefore, onRecheck }: FirstSetupProps) {
  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState('')
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FieldName, string>>>({})
  const [saving, setSaving] = useState(false)

  function missingOrWrong(): Partial<Record<FieldName, string>> {
    if (!email.trim()) return { email: 'Email is required.' }
    const wrong = newAdministratorFormRefusal({ name, password, confirmPassword })
    return wrong?.field ? { [wrong.field]: administratorInvitationText(wrong.code) } : {}
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    setError('')
    const wrong = missingOrWrong()
    setFieldErrors(wrong)
    if (Object.keys(wrong).length > 0) return

    setSaving(true)
    const address = email.trim()
    try {
      await completeFirstSetup({ email: address, name: name.trim(), password })
      await onDone(address)
    } catch (setupError) {
      const { text, field: wrongField, setup } = firstSetupRefusal(setupError)
      if (wrongField) setFieldErrors({ [wrongField]: text })
      else setError(text)
      if (setup === 'unknown') onRecheck(address)
      if (setup === 'doneBefore') onDoneBefore()
    } finally {
      setSaving(false)
    }
  }

  const field = (name: FieldName) => ({
    id: `cu-setup-${name}`,
    error: fieldErrors[name],
    disabled: saving,
  })

  return (
    <AuthPageCard title="Set up Evenfire">
      <p className="cu-code-hint">
        Create the first administrator. You sign in to Control UI, Profile UI and the Desktop App
        with this email address and password.
      </p>
      <form onSubmit={event => void handleSubmit(event)} noValidate>
        <AuthTextField
          {...field('email')}
          label="Email"
          type="email"
          autoComplete="username"
          value={email}
          onValueChange={setEmail}
        />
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
        {error ? (
          <div className="cu-banner cu-banner--error" role="alert">
            {error}
          </div>
        ) : null}
        <Button type="submit" variant="primary" block className="cu-login-submit" loading={saving}>
          {saving ? 'Creating administrator...' : 'Create administrator'}
        </Button>
      </form>
    </AuthPageCard>
  )
}

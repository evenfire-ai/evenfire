'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { CreateStepFlow } from '@components/CreateStepFlow'
import { OnboardingMailQuestion } from '@components/OnboardingMailQuestion'
import { useToast } from '@components/Toast'
import { Button, Field, TextInput } from '@components/ui'
import { CONTROL_ROUTES } from '@constants/routes'
import {
  describeAdministratorError,
  describeInvitationError,
  describeReadError,
  isOutcomeUnknown,
  saysPersonIsGone,
} from '@lib/administratorErrors'
import { inviteAdministrator, lookUpAddress } from '@lib/administrators'
import type { ExpectedAccount } from '@lib/administrators.types'
import { isSilentApiError, newRequestId } from '@lib/api'
import { saysIdentityCapabilitiesChanged } from '@lib/identityCapabilities'
import { ADDRESS_STEP, REVIEW_STEPS } from './constants'
import type { CheckedAddress, InviteAdministratorProps, PromotedPerson } from './types'

const ADMINS = CONTROL_ROUTES.usersAndTeams.admins()
const ADDRESS_FORM_ID = 'administrator-address-form'

const MAIL_FAILED_CODES: ReadonlySet<unknown> = new Set([
  'member_registration_unavailable',
  'member_registration_misconfigured',
])

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code

/** What was shown about the address is not true any more. */
const isStale = (failure: unknown) =>
  codeOf(failure) === 'target_changed' || saysPersonIsGone(failure)

/** What is sent back of the answer, or null when there is nothing to confirm. */
function expectedOf({ found }: CheckedAddress): ExpectedAccount | null {
  if (found.kind === 'new_account') return 'new_account'
  if (found.kind !== 'member') return null
  return { userId: found.userId, adminGeneration: found.adminGeneration }
}

const nameOf = ({ email, found }: CheckedAddress) =>
  (found.kind === 'member' && found.displayName) || email

function Review({ checked }: { checked: CheckedAddress }) {
  const { email, found } = checked
  if (found.kind === 'administrator') {
    return (
      <p>
        <strong>{email}</strong> belongs to somebody who is an administrator already. There is
        nothing to do.
      </p>
    )
  }
  if (found.kind === 'removed') {
    return (
      <p>
        <strong>{email}</strong> belongs to an account that was removed. A removed account cannot
        become an administrator. Use another email address.
      </p>
    )
  }
  return (
    <>
      <div className="cu-summary-list">
        {found.kind === 'member' ? (
          <div className="cu-summary-list__row">
            <span>Member</span>
            <strong>{nameOf(checked)}</strong>
          </div>
        ) : null}
        <div className="cu-summary-list__row">
          <span>Email</span>
          <strong>{email}</strong>
        </div>
        <div className="cu-summary-list__row">
          <span>What happens</span>
          <strong>
            {found.kind === 'member'
              ? 'This member becomes an administrator'
              : 'An invitation is sent by email'}
          </strong>
        </div>
      </div>
      <p className="cu-muted-note--compact">
        {found.kind === 'member'
          ? 'They get full access to Control UI and sign in with the account they have now. Their teams, agents and access to the Desktop App stay as they are. No invitation is sent.'
          : 'The link in the email asks for a name and a password and creates an account with full access to Control UI.'}
      </p>
    </>
  )
}

/** Invites an administrator, or promotes the member who has the address, for unified accounts. */
export function InviteAdministrator({ onModeChanged }: InviteAdministratorProps) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { showToast } = useToast()
  const [email, setEmail] = useState(searchParams.get('email') || '')
  const [checked, setChecked] = useState<CheckedAddress | null>(null)
  const [promoted, setPromoted] = useState<PromotedPerson | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const addressForm = useRef<HTMLFormElement | null>(null)
  const sending = useRef(false)
  // The same key as long as the same is asked for, so that a repeated request sends no second
  // invitation.
  const attempt = useRef<{ intent: string; idempotencyKey: string } | null>(null)
  const open = useRef(true)

  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
    }
  }, [])

  function showFailure(failure: unknown, text: string) {
    if (isSilentApiError(failure)) return
    setError(text)
    if (saysIdentityCapabilitiesChanged(failure)) onModeChanged()
  }

  /** One request at a time. What it answers is dropped when the page is gone. */
  async function whileBusy(work: () => Promise<void>) {
    if (sending.current) return
    sending.current = true
    setBusy(true)
    setError('')
    try {
      await work()
    } finally {
      sending.current = false
      if (open.current) setBusy(false)
    }
  }

  async function lookUp(address: string, explanation = '') {
    try {
      const found = await lookUpAddress(address)
      if (!open.current) return
      setChecked({ email: address, found })
      setError(explanation)
    } catch (failure) {
      if (!open.current) return
      setChecked(null)
      // A lookup changes nothing, also when nobody has answered it.
      const text = isOutcomeUnknown(failure)
        ? describeReadError(failure, 'The address could not be checked.')
        : describeAdministratorError(failure)
      showFailure(failure, `${explanation} ${text}`.trim())
    }
  }

  function checkAddress() {
    const address = email.trim()
    if (!address) return
    void whileBusy(() => lookUp(address))
  }

  async function send(address: CheckedAddress, expected: ExpectedAccount) {
    const intent = JSON.stringify([address.email, expected])
    const repeated = attempt.current?.intent === intent ? attempt.current : null
    const { idempotencyKey } = repeated ?? { idempotencyKey: newRequestId() }
    attempt.current = { intent, idempotencyKey }
    try {
      const outcome = await inviteAdministrator(address.email, expected, idempotencyKey)
      if (!open.current) return
      if (outcome.kind === 'promoted') {
        setPromoted({
          userId: outcome.result.userId,
          generation: outcome.result.generation,
          name: nameOf(address),
          email: address.email,
          already: outcome.result.outcome === 'already',
        })
        return
      }
      showToast(`Admin invitation sent to ${outcome.invitation.email}.`, { tone: 'success' })
      router.push(ADMINS)
    } catch (failure) {
      if (!open.current) return
      if (isStale(failure)) {
        await lookUp(address.email, describeAdministratorError(failure))
        return
      }
      // The invitation is over, and its key would only find it again. When a mail fails, that
      // is so for the first request with a key: a repeat leaves the invitation open.
      const code = codeOf(failure)
      if (code === 'invitation_ended' || (!repeated && MAIL_FAILED_CODES.has(code))) {
        attempt.current = null
      }
      showFailure(
        failure,
        expected === 'new_account'
          ? describeInvitationError(failure)
          : describeAdministratorError(failure)
      )
    }
  }

  if (promoted) {
    return (
      <div className="cu-agent-step-panel">
        <div className="cu-form-stack cu-agent-form-stack">
          <div className="cu-banner cu-banner--ok" role="status">
            <strong>{promoted.name}</strong> ({promoted.email}){' '}
            {promoted.already
              ? 'was an administrator already.'
              : 'was promoted and is an administrator now.'}{' '}
            They sign in to Control UI with the account they have.
          </div>
          {promoted.already ? null : <OnboardingMailQuestion person={promoted} />}
          <div className="cu-create-actions">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => router.push(CONTROL_ROUTES.usersAndTeams.user(promoted.userId))}
            >
              View member
            </Button>
            <Button variant="primary" size="sm" onClick={() => router.push(ADMINS)}>
              Back to admins
            </Button>
          </div>
        </div>
      </div>
    )
  }

  const review = checked ? REVIEW_STEPS[checked.found.kind] : null
  const steps = [ADDRESS_STEP, review ?? REVIEW_STEPS.new_account]
  const expected = checked && expectedOf(checked)
  const backToAddress = () => {
    setChecked(null)
    setError('')
  }
  return (
    <CreateStepFlow
      ariaLabel="Invite admin steps"
      className="cu-create-step-flow--2"
      currentStep={checked ? 1 : 0}
      onStepChange={step => (step === 0 ? backToAddress() : addressForm.current?.requestSubmit())}
      canSelectStep={step => !busy && (step === 0 || checked !== null || Boolean(email.trim()))}
      steps={steps}
      stepLabels={steps.map(({ label }) => label)}
      titleId="invite-administrator-step-title"
    >
      <div className="cu-form-stack cu-agent-form-stack">
        {checked ? (
          <Review checked={checked} />
        ) : (
          <form
            id={ADDRESS_FORM_ID}
            ref={addressForm}
            onSubmit={event => {
              event.preventDefault()
              checkAddress()
            }}
          >
            <Field
              label="Email"
              htmlFor="administrator-email"
              required
              description="If a member has this address, that member becomes an administrator. Otherwise an invitation is sent."
            >
              <TextInput
                id="administrator-email"
                type="email"
                value={email}
                onChange={event => setEmail(event.target.value)}
                placeholder="admin@example.com"
                disabled={busy}
                autoFocus
              />
            </Field>
          </form>
        )}
      </div>

      {error ? (
        <div className="cu-banner cu-banner--error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="cu-create-actions">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => (checked ? backToAddress() : router.push(ADMINS))}
          disabled={busy}
        >
          {checked ? 'Back' : 'Cancel'}
        </Button>
        {!checked ? (
          <Button
            type="submit"
            form={ADDRESS_FORM_ID}
            variant="primary"
            size="sm"
            disabled={busy || !email.trim()}
          >
            {busy ? 'Checking…' : 'Continue'}
          </Button>
        ) : review?.confirmLabel && expected ? (
          <Button
            variant="primary"
            size="sm"
            onClick={() => void whileBusy(() => send(checked, expected))}
            disabled={busy}
          >
            {busy ? 'Working…' : review.confirmLabel}
          </Button>
        ) : (
          <Button variant="primary" size="sm" onClick={() => router.push(ADMINS)}>
            Back to admins
          </Button>
        )}
      </div>
    </CreateStepFlow>
  )
}

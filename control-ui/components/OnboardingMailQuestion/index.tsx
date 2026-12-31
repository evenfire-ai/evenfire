'use client'

import { useRef, useState } from 'react'
import { Button } from '@components/ui'
import { ONBOARDING_MAIL_NOT_SUPPORTED } from '@lib/administratorErrors'
import { useOnboardingMail } from '@lib/hooks/useOnboardingMail'
import type { OnboardingMailQuestionProps } from './types'

/** After these the same request can only fail again. */
const FINAL_CODES: ReadonlySet<unknown> = new Set([ONBOARDING_MAIL_NOT_SUPPORTED, 'target_changed'])

/**
 * Asks whether to tell somebody who was promoted, wherever that was done. The promotion is
 * over, so a failure stays here. That the accounts work differently is only said: reading the
 * mode again can replace the page, and with it the message that the promotion was made.
 */
export function OnboardingMailQuestion({ person }: OnboardingMailQuestionProps) {
  const { userId, generation, email } = person
  const mail = useOnboardingMail()
  const [sent, setSent] = useState(false)
  const question = useRef<HTMLDivElement | null>(null)

  async function send() {
    // The button is disabled now and may be gone afterwards. A browser takes the focus from it,
    // and a dialog around this would hear no key any more.
    question.current?.focus()
    if (await mail.send({ userId, generation, email })) setSent(true)
  }

  const sending = mail.sendingTo !== null
  const isOver = sent || FINAL_CODES.has(mail.failure?.code)
  return (
    <div className="cu-form-stack cu-agent-form-stack" ref={question} tabIndex={-1}>
      {sent ? <p>An email about their admin access was sent to {email}.</p> : null}
      {isOver ? null : (
        <div>
          <p>
            The promotion has sent no email. Do you want to send them one that says that they are an
            administrator now?
          </p>
          <p className="cu-muted-note--compact">
            It is no invitation and sets no password. If they have none yet, use Send password reset
            in the list of admins first. Somebody who signs in with an identity provider needs none.
          </p>
        </div>
      )}
      {mail.failure ? (
        <div className="cu-banner cu-banner--error" role="alert">
          {mail.failure.text}
        </div>
      ) : null}
      {isOver ? null : (
        <div>
          <Button size="sm" onClick={() => void send()} disabled={sending}>
            {sending ? 'Sending…' : 'Send email about admin access'}
          </Button>
        </div>
      )}
    </div>
  )
}

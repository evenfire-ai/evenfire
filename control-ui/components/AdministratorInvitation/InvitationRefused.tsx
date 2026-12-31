import { CONTROL_ROUTES } from '@constants/routes'
import { administratorInvitationText } from '@lib/administratorInvitationErrors'
import type { InvitationRefusedProps } from './types'

/** Why the invitation cannot be accepted, and the way on if there is one. */
export function InvitationRefused({ code }: InvitationRefusedProps) {
  const accepted = code === 'already_accepted'
  return (
    <>
      <div className={`cu-banner cu-banner--${accepted ? 'info' : 'error'}`} role="alert">
        {administratorInvitationText(code)}
      </div>
      {accepted ? (
        <a
          className="cu-btn cu-btn--primary cu-btn--block cu-login-submit"
          href={CONTROL_ROUTES.login}
        >
          Go to sign in
        </a>
      ) : null}
    </>
  )
}

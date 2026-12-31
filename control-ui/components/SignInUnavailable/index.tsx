import { AuthPageCard } from '../AuthPageCard'
import { Button } from '../ui'
import type { SignInUnavailableProps } from './types'

/** Instead of a form that nobody could use, while it is not known who administers. */
export function SignInUnavailable({ answered, checking, onRetry }: SignInUnavailableProps) {
  return (
    <AuthPageCard title="Sign-in is not available">
      <div className="cu-banner cu-banner--error" role="alert">
        {answered
          ? 'Evenfire cannot verify who administers it right now, so nobody can sign in to Control UI.'
          : 'There was no answer from Evenfire about how to sign in.'}{' '}
        Try again in a moment. If this stays, check the logs of control-api.
      </div>
      <Button
        block
        variant="primary"
        className="cu-login-submit"
        loading={checking}
        onClick={onRetry}
      >
        Try again
      </Button>
    </AuthPageCard>
  )
}

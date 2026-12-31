import { AuthPageCard } from '@components/AuthPageCard'
import { CONTROL_ROUTES } from '@constants/routes'

/**
 * Where the mail to somebody who became an administrator leads. They can sign in already, so
 * nothing is checked here and the page is the same for everybody: it cannot say whether a link
 * is valid, or that somebody has an account.
 */
export default function ControlAdminOnboardingPage() {
  return (
    <AuthPageCard title="Sign in to Control UI">
      <p className="cu-code-hint">
        Administrators sign in to Control UI with the account they already have in Evenfire. There
        is nothing to confirm on this page, and no new password to set.
      </p>
      <p className="cu-code-hint">
        Your access does not depend on the email that led you here or on its link.
      </p>
      <a
        className="cu-btn cu-btn--primary cu-btn--block cu-login-submit"
        href={CONTROL_ROUTES.login}
      >
        Go to sign in
      </a>
    </AuthPageCard>
  )
}

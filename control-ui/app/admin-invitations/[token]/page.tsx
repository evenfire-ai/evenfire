import Image from 'next/image'
import { AdministratorInvitation } from '@components/AdministratorInvitation'
import { InvitationRefused } from '@components/AdministratorInvitation/InvitationRefused'
import { AuthPageCard } from '@components/AuthPageCard'
import { REQUEST_TIMED_OUT_CODE } from '@constants/requestErrors'
import {
  administratorInvitationField,
  administratorInvitationRefusal,
} from '@lib/administratorInvitationErrors'
import { createControlAdminInvitationCsrfToken } from '@lib/controlAdminCsrf'
import { invitationErrorText } from '@lib/controlAdminInvitationErrors'
import {
  readIdentityCapabilitiesServer,
  validateControlAdminInvitationServer,
} from '@lib/controlAdminPublicServerApi'
import { AdminInvitationForm } from './AdminInvitationForm'

interface AdminInvitationPageProps {
  params: Promise<{ token?: string }>
  searchParams: Promise<{
    error?: string
    field?: string
    name?: string
    username?: string
    separateDesktopPassword?: string
  }>
}

type InvitationQuery = Awaited<AdminInvitationPageProps['searchParams']>

/** The page with unified accounts, and while nobody can tell which accounts there are. */
async function unifiedInvitation(token: string, query: InvitationQuery, isAvailable: boolean) {
  if (!token) return <InvitationRefused code="token_missing" />
  if (!isAvailable) return <InvitationRefused code="authority_unverifiable" />
  let email: string
  try {
    email = (await validateControlAdminInvitationServer(token)).email
  } catch (error) {
    const { code } = administratorInvitationRefusal(error)
    // That text is about an account that may exist now, and here nobody has asked for one.
    return <InvitationRefused code={code === REQUEST_TIMED_OUT_CODE ? 'request_failed' : code} />
  }
  return (
    <>
      <p className="cu-code-hint">
        Choose your name and password to finish accepting this invitation. You sign in to Control
        UI, Profile UI and the Desktop App with your email address and this password.
      </p>
      <AdministratorInvitation
        csrfToken={createControlAdminInvitationCsrfToken(token)}
        email={email}
        initialName={String(query.name || '')}
        initialRefusal={
          query.error
            ? {
                code: String(query.error),
                field: administratorInvitationField(String(query.field || '')),
              }
            : null
        }
        token={token}
      />
    </>
  )
}

export default async function AcceptControlAdminInvitationPage({
  params,
  searchParams,
}: AdminInvitationPageProps) {
  const { token: rawToken } = await params
  const query = await searchParams
  const token = String(rawToken || '')
  const capabilities = await readIdentityCapabilitiesServer()
  if (capabilities?.identityMode !== 'legacy') {
    return (
      <AuthPageCard title="Become an admin">
        {await unifiedInvitation(token, query, capabilities?.identityMode === 'canonical')}
      </AuthPageCard>
    )
  }
  let email = ''
  let pageError = ''
  const formError = query.error ? invitationErrorText(String(query.error)) : ''
  const formErrorField = String(query.field || '')
  const initialUsername = String(query.username || '')
  const initialUseSameMemberPassword = query.separateDesktopPassword === 'true' ? false : true
  let csrfToken = ''
  let desktopAccess: Awaited<
    ReturnType<typeof validateControlAdminInvitationServer>
  >['desktopAccess'] = null

  if (!token) {
    pageError = 'Invitation token is missing.'
  } else {
    try {
      const response = await validateControlAdminInvitationServer(token)
      email = response.email
      desktopAccess = response.desktopAccess || null
      csrfToken = createControlAdminInvitationCsrfToken(token)
    } catch (validateError) {
      pageError =
        validateError instanceof Error ? validateError.message : 'Failed to open admin invitation'
    }
  }

  return (
    <main className="cu-app cu-app--auth">
      <div className="cu-card cu-card--auth cu-admin-invite-card">
        <div className="cu-card__body">
          <div className="cu-login-brand">
            <Image
              className="cu-sidebar__brand-mark cu-sidebar__brand-mark--light"
              src="/brand/logotype-light.svg"
              alt=""
              width={184}
              height={44}
              aria-hidden="true"
            />
            <Image
              className="cu-sidebar__brand-mark cu-sidebar__brand-mark--dark"
              src="/brand/logotype-dark.svg"
              alt="Evenfire"
              width={184}
              height={44}
            />
            <h1 className="cu-sidebar__title cu-sidebar__title--page">Become an admin</h1>
          </div>
          <p className="cu-code-hint">
            Set your Control UI username and password to finish accepting this invitation.
            {desktopAccess ? ' This invitation also includes Desktop App access.' : ''}
          </p>

          {pageError ? <div className="cu-banner cu-banner--error">{pageError}</div> : null}
          {!pageError && email ? (
            <AdminInvitationForm
              csrfToken={csrfToken}
              desktopTeams={desktopAccess?.teams || []}
              email={email}
              hasDesktopAccess={Boolean(desktopAccess)}
              initialError={formError}
              initialErrorField={formErrorField}
              initialUsername={initialUsername}
              initialUseSameMemberPassword={initialUseSameMemberPassword}
              token={token}
            />
          ) : null}
        </div>
      </div>
    </main>
  )
}

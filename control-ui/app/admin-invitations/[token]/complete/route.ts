import { NextRequest } from 'next/server'
import { CONTROL_ROUTES } from '@constants/routes'
import type { AdministratorInvitationRefusal } from '@lib/administratorInvitation.types'
import {
  FORM_CHANGED,
  administratorInvitationRefusal,
  newAdministratorFormRefusal,
} from '@lib/administratorInvitationErrors'
import { verifyControlAdminInvitationCsrfToken } from '@lib/controlAdminCsrf'
import { invitationRefusal } from '@lib/controlAdminInvitationErrors'
import type { InvitationFieldName } from '@lib/controlAdminInvitationErrors.types'
import {
  completeAdministratorInvitationServer,
  completeControlAdminInvitationServer,
} from '@lib/controlAdminPublicServerApi'
import { saysIdentityCapabilitiesChanged } from '@lib/identityCapabilities'
import { sameOriginRedirect } from '@lib/sameOriginRedirect'

type InvitationErrorOptions = {
  field?: InvitationFieldName | null
  separateDesktopPassword?: boolean
  username?: string
}

function invitationPath(token: string, code: string, options: InvitationErrorOptions = {}): string {
  const searchParams = new URLSearchParams({ error: code })
  if (options.field) searchParams.set('field', options.field)
  if (options.username) searchParams.set('username', options.username)
  if (options.separateDesktopPassword) searchParams.set('separateDesktopPassword', 'true')
  return CONTROL_ROUTES.adminInvitations.detail(token, Object.fromEntries(searchParams))
}

function setupCompletePath(login: string): string {
  const searchParams = new URLSearchParams({ login })
  return CONTROL_ROUTES.adminInvitations.setupComplete(Object.fromEntries(searchParams))
}

/** The form with unified accounts. It has a name and no username. */
async function acceptWithUnifiedAccounts(token: string, formData: FormData): Promise<Response> {
  const text = (field: string) => String(formData.get(field) || '')
  const name = text('name').trim()
  const refused = ({ code, field }: AdministratorInvitationRefusal) =>
    sameOriginRedirect(
      CONTROL_ROUTES.adminInvitations.detail(token, {
        error: code,
        ...(field ? { field } : {}),
        ...(name ? { name } : {}),
      })
    )

  if (!verifyControlAdminInvitationCsrfToken(token, text('csrfToken'))) {
    return refused({ code: 'form_expired', field: null })
  }
  const password = text('password')
  const wrong = newAdministratorFormRefusal({
    name,
    password,
    confirmPassword: text('confirmPassword'),
  })
  if (wrong) return refused(wrong)

  try {
    const email = text('email').trim().toLowerCase()
    const { login } = await completeAdministratorInvitationServer({ token, email, name, password })
    return sameOriginRedirect(setupCompletePath(login.email))
  } catch (error) {
    return refused(administratorInvitationRefusal(error))
  }
}

export async function POST(req: NextRequest, context: { params: Promise<{ token?: string }> }) {
  const { token: rawToken } = await context.params
  const token = String(rawToken || '')
  const formData = await req.formData()
  if (token && formData.has('name')) return acceptWithUnifiedAccounts(token, formData)
  const email = String(formData.get('email') || '')
    .trim()
    .toLowerCase()
  const username = String(formData.get('username') || '').trim()
  const password = String(formData.get('password') || '')
  const confirmPassword = String(formData.get('confirmPassword') || '')
  const memberPassword = String(formData.get('memberPassword') || '')
  const confirmMemberPassword = String(formData.get('confirmMemberPassword') || '')
  const requestedSameMemberPassword = formData
    .getAll('useSameMemberPassword')
    .some(value => String(value) === 'true')
  const useSameMemberPassword =
    requestedSameMemberPassword || (!memberPassword && !confirmMemberPassword)
  const csrfToken = String(formData.get('csrfToken') || '')
  const formErrorPath = (code: string, field?: InvitationFieldName | null) =>
    invitationPath(token, code, {
      field,
      separateDesktopPassword: !useSameMemberPassword,
      username,
    })

  if (!token) {
    return sameOriginRedirect(invitationPath(token, 'token_missing'))
  }
  if (!verifyControlAdminInvitationCsrfToken(token, csrfToken)) {
    return sameOriginRedirect(invitationPath(token, 'form_expired'))
  }
  if (!email || !username || !password || !confirmPassword) {
    if (!username) return sameOriginRedirect(formErrorPath('username_required', 'username'))
    if (!password) return sameOriginRedirect(formErrorPath('password_required', 'password'))
    if (!confirmPassword) {
      return sameOriginRedirect(formErrorPath('password_confirmation_required', 'confirmPassword'))
    }
    return sameOriginRedirect(formErrorPath('fields_required'))
  }
  if (password.length < 8 || password.length > 256) {
    return sameOriginRedirect(formErrorPath('invalid_password', 'password'))
  }
  if (password !== confirmPassword) {
    return sameOriginRedirect(formErrorPath('password_mismatch', 'confirmPassword'))
  }
  if (!useSameMemberPassword && (memberPassword.length < 8 || memberPassword.length > 256)) {
    return sameOriginRedirect(formErrorPath('invalid_member_password', 'memberPassword'))
  }
  if (!useSameMemberPassword && memberPassword !== confirmMemberPassword) {
    return sameOriginRedirect(formErrorPath('member_password_mismatch', 'confirmMemberPassword'))
  }

  try {
    const response = await completeControlAdminInvitationServer({
      token,
      email,
      username,
      password,
      useSameMemberPassword,
      memberPassword: useSameMemberPassword ? undefined : memberPassword,
    })
    return sameOriginRedirect(setupCompletePath(response.login.username))
  } catch (error) {
    if (saysIdentityCapabilitiesChanged(error)) {
      return sameOriginRedirect(invitationPath(token, FORM_CHANGED))
    }
    const { code, field } = invitationRefusal(error)
    return sameOriginRedirect(formErrorPath(code, field))
  }
}

import { config } from '../config.js'
import { memberRegistrationServiceRequest } from '../memberRegistrationServiceClient.js'
import type { EffectCheck } from './identity/adminEffect.js'

export async function registerAndSendControlAdminInvitation(
  email: string,
  invitationUuid: string,
  issuedAt: string,
  expiresAt: string,
  options: { desktopTeamNames?: string[]; check?: EffectCheck } = {}
): Promise<void> {
  await memberRegistrationServiceRequest<{ sent: true; registered: true }>(
    'POST',
    '/control-admin-invitations/invitations',
    {
      destinationBaseUrl: config.controlUiBaseUrl,
      body: {
        email,
        invitationUuid,
        issuedAt,
        expiresAt,
        controlUiBaseUrl: config.controlUiBaseUrl,
        appName: config.controlUiAppName,
        desktopTeamNames: options.desktopTeamNames || [],
      },
      check: options.check,
    }
  )
}

export async function validateControlAdminInvitationToken(
  token: string,
  email?: string
): Promise<{ email: string; invitationUuid: string }> {
  const result = await memberRegistrationServiceRequest<{
    valid: true
    email: string
    invitationUuid: string
  }>('POST', '/control-admin-invitations/validate', {
    destinationBaseUrl: config.controlUiBaseUrl,
    body: {
      token,
      email,
    },
  })
  return {
    email: result.email,
    invitationUuid: result.invitationUuid,
  }
}

export async function registerAndSendControlAdminEmailConfirmation(
  email: string,
  confirmationUuid: string,
  issuedAt: string,
  expiresAt: string,
  options: { check?: EffectCheck } = {}
): Promise<void> {
  await memberRegistrationServiceRequest<{ sent: true; registered: true }>(
    'POST',
    '/control-admin-email-confirmations/confirmations',
    {
      destinationBaseUrl: config.controlUiBaseUrl,
      body: {
        email,
        confirmationUuid,
        issuedAt,
        expiresAt,
        controlUiBaseUrl: config.controlUiBaseUrl,
        appName: config.controlUiAppName,
      },
      check: options.check,
    }
  )
}

export async function validateControlAdminEmailConfirmationToken(
  token: string,
  email?: string
): Promise<{ email: string; confirmationUuid: string }> {
  const result = await memberRegistrationServiceRequest<{
    valid: true
    email: string
    confirmationUuid: string
  }>('POST', '/control-admin-email-confirmations/validate', {
    destinationBaseUrl: config.controlUiBaseUrl,
    body: {
      token,
      email,
    },
  })
  return {
    email: result.email,
    confirmationUuid: result.confirmationUuid,
  }
}

export async function registerAndSendControlAdminPasswordReset(
  email: string,
  resetUuid: string,
  issuedAt: string,
  expiresAt: string
): Promise<void> {
  await memberRegistrationServiceRequest<{ sent: true; registered: true }>(
    'POST',
    '/control-admin-password-resets/resets',
    {
      destinationBaseUrl: config.controlUiBaseUrl,
      body: {
        email,
        resetUuid,
        issuedAt,
        expiresAt,
        controlUiBaseUrl: config.controlUiBaseUrl,
        appName: config.controlUiAppName,
      },
    }
  )
}

export async function validateControlAdminPasswordResetToken(
  token: string,
  email?: string
): Promise<{ email: string; resetUuid: string }> {
  const result = await memberRegistrationServiceRequest<{
    valid: true
    email: string
    resetUuid: string
  }>('POST', '/control-admin-password-resets/validate', {
    destinationBaseUrl: config.controlUiBaseUrl,
    body: {
      token,
      email,
    },
  })
  return {
    email: result.email,
    resetUuid: result.resetUuid,
  }
}

/** What the mail to a member who became an administrator is made of. */
export type ControlAdminOnboarding = {
  email: string
  onboardingUuid: string
  issuedAt: string
  expiresAt: string
  controlUiBaseUrl: string
  appName: string
}

/** The service is of a release from before this mail, so that repeating the request is no use. */
export class ControlAdminOnboardingNotSupportedError extends Error {
  readonly status = 501
  readonly code = 'onboarding_email_not_supported'

  constructor() {
    super(
      'The service that sends the emails does not have this one yet. It has to be updated ' +
        'first, so trying again does not help. The person is an administrator all the same.'
    )
    this.name = 'ControlAdminOnboardingNotSupportedError'
  }
}

export async function registerAndSendControlAdminOnboarding(
  onboarding: ControlAdminOnboarding,
  options: { check?: EffectCheck } = {}
): Promise<void> {
  try {
    await memberRegistrationServiceRequest<{ sent: true; registered: true }>(
      'POST',
      '/control-admin-onboardings/onboardings',
      {
        // The one that is sent, because the credential is bound to its host.
        destinationBaseUrl: onboarding.controlUiBaseUrl,
        body: onboarding,
        check: options.check,
      }
    )
  } catch (error) {
    // Only a refusal has it. Every other error has its answer already.
    const status = (error as { upstreamStatus?: number } | null)?.upstreamStatus
    if (status === undefined) throw error
    if (status === 404) throw new ControlAdminOnboardingNotSupportedError()
    // Without the text of the service, which could name the address. The status tells
    // the reasons apart.
    throw new Error(`the onboarding email was refused by the service that sends it (${status})`)
  }
}

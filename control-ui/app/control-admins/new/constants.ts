export const INVITE_ADMIN_STEPS = {
  email: {
    label: 'Email',
    description: 'Enter admin email',
    title: 'Admin email',
    subtitle: 'Send a Control UI admin invitation to this email address.',
  },
  review: {
    label: 'Review',
    description: 'Confirm invitation',
    title: 'Review invitation',
    subtitle: 'The invitee will set their username and password after accepting the email.',
  },
  teams: {
    label: 'Teams',
    description: 'Choose Desktop App teams',
    title: 'Desktop App access',
    subtitle: 'Select the teams this admin should join as a member.',
  },
  send: {
    label: 'Send invitation',
    description: 'Review access',
    title: 'Send invitation',
    subtitle: 'Send one email for Control UI admin and Desktop App access.',
  },
}

export const ADMIN_ONLY_STEP_IDS = ['email', 'review'] as const
export const DESKTOP_ACCESS_STEP_IDS = ['email', 'review', 'teams', 'send'] as const

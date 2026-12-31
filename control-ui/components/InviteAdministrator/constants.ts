import type { AddressLookup } from '@lib/administrators.types'

export const ADDRESS_STEP = {
  label: 'Email',
  description: 'Enter email address',
  title: 'Email address',
  subtitle: 'The next step shows whether somebody here already has this address.',
}

const REVIEW = { label: 'Review', description: 'Confirm' }

/** The second step, by what the lookup of the address has answered. */
export const REVIEW_STEPS: Record<
  AddressLookup['kind'],
  typeof ADDRESS_STEP & { confirmLabel: string | null }
> = {
  new_account: {
    ...REVIEW,
    title: 'Invite a new administrator',
    subtitle: 'Nobody has an account with this address yet.',
    confirmLabel: 'Send invite',
  },
  member: {
    ...REVIEW,
    title: 'Promote a member',
    subtitle: 'A member already has this address.',
    confirmLabel: 'Make administrator',
  },
  administrator: {
    ...REVIEW,
    title: 'Already an administrator',
    subtitle: 'An administrator already has this address.',
    confirmLabel: null,
  },
  removed: {
    ...REVIEW,
    title: 'Removed account',
    subtitle: 'An account that was removed has this address.',
    confirmLabel: null,
  },
}

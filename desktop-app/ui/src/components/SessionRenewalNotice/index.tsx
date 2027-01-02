import { StatusBanner } from '@components/Common'
import type { SessionRenewalNoticeProps } from './types'

const NOTICES = {
  unrenewed:
    'Evenfire could not renew your session. What you see may be out of date. It keeps trying; check your connection.',
  upgrade: 'This version of Evenfire is too old to renew your session. Update Evenfire.',
} as const

/**
 * The session goes on, so nothing on screen is taken away. The region stays when it says nothing:
 * a screen reader announces what changes in a region, not one that arrives with its text. Then it
 * takes no room, not even the gap of the panel.
 */
export function SessionRenewalNotice({ state }: SessionRenewalNoticeProps) {
  const quiet = state === 'ok'
  return (
    <div role="status" aria-live="polite" className={quiet ? 'visually-hidden' : undefined}>
      {quiet ? null : <StatusBanner tone="warn" text={NOTICES[state]} />}
    </div>
  )
}

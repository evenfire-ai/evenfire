'use client'

import { Button } from '@components/ui'
import type { IdentityModeNoticeProps } from './types'

/** Stands in place of a form as long as nobody can tell which accounts administrators have. */
export function IdentityModeNotice({ identity }: IdentityModeNoticeProps) {
  const unavailable = identity.capabilities?.identityMode === 'unavailable'
  if (!unavailable && !identity.failed) {
    return (
      <p className="cu-muted" role="status">
        Loading…
      </p>
    )
  }
  return (
    <>
      <div className="cu-banner cu-banner--error" role="alert">
        {unavailable
          ? 'Evenfire cannot verify right now who is an administrator. Nobody can be invited, promoted, demoted or removed until it can.'
          : 'Control API did not say how administrators are managed here. Check that it is running.'}
      </div>
      <div>
        <Button size="sm" onClick={identity.reload} disabled={identity.loading}>
          Try again
        </Button>
      </div>
    </>
  )
}

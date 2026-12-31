'use client'

import { Button } from '@components/ui'
import type { MemberAccessSectionProps } from './types'

/** Whether a person administers, and what an administrator can do about it. */
export function MemberAccessSection({
  person,
  isCurrent,
  administrators,
  onChoose,
}: MemberAccessSectionProps) {
  const { list, error, loading, reload } = administrators
  return (
    <section className="cu-settings-section" aria-label="Access">
      <div className="cu-settings-section__header">
        <span className="cu-settings-section__title">Access</span>
      </div>
      <div className="cu-settings-row">
        <div className="cu-settings-row__main">
          <span className="cu-settings-row__label">Control UI</span>
          <span className="cu-settings-row__value">
            {person.isAdministrator ? 'Administrator' : 'No access'}
          </span>
          <span className="cu-settings-row__hint">
            {isCurrent
              ? 'This is your own account. Only another administrator can demote or remove you.'
              : person.isAdministrator
                ? 'Has full access to Control UI. A demotion ends that, access as a member stays.'
                : 'Is a member. An administrator has full access to Control UI in addition.'}
          </span>
        </div>
        {/* Until it is known who looks at the page, nobody is offered to remove themselves. */}
        {isCurrent === false ? (
          <div className="cu-settings-row__actions">
            {person.isAdministrator ? (
              <Button size="sm" onClick={() => onChoose('demote')}>
                Demote…
              </Button>
            ) : (
              <Button size="sm" onClick={() => onChoose('promote')}>
                Make administrator…
              </Button>
            )}
            <Button size="sm" variant="ghost-danger" onClick={() => onChoose('remove')}>
              Remove…
            </Button>
          </div>
        ) : null}
      </div>
      {error && !list ? (
        <>
          <div className="cu-banner cu-banner--error" role="alert">
            {error}
          </div>
          <div>
            <Button size="sm" onClick={reload} disabled={loading}>
              Try again
            </Button>
          </div>
        </>
      ) : null}
    </section>
  )
}

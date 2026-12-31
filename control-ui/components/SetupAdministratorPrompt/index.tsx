'use client'

import { Button } from '@components/ui'
import type { SetupAdministratorPromptProps } from './types'

/**
 * Reminds every other administrator of whoever has only prepared the installation. It stays
 * until that person is demoted or removed.
 */
export function SetupAdministratorPrompt({
  administrators,
  onChoose,
}: SetupAdministratorPromptProps) {
  return administrators
    .filter(({ isSetupOnly, isCurrent }) => isSetupOnly && !isCurrent)
    .map(({ id, name, email }) => (
      <aside
        key={id}
        className="cu-banner cu-banner--warning cu-banner--dismissible"
        aria-label="Administrator of the first setup"
      >
        <span>
          <strong>{name || email}</strong> ({email}) prepared this installation and is still an
          administrator. Demote or remove this account when it is not needed any more.
        </span>
        <span className="cu-banner__actions">
          <Button size="sm" onClick={() => onChoose({ userId: id, change: 'demote' })}>
            Demote
          </Button>
          <Button
            size="sm"
            variant="danger"
            onClick={() => onChoose({ userId: id, change: 'remove' })}
          >
            Remove
          </Button>
        </span>
      </aside>
    ))
}

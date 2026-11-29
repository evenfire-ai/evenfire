import { forwardRef } from 'react'
import { Button as AntButton } from 'antd'

export type CompactNavigationToggleProps = {
  expanded: boolean
  onClick?: () => void
}

export const CompactNavigationToggle = forwardRef<HTMLButtonElement, CompactNavigationToggleProps>(
  function CompactNavigationToggle({ expanded, onClick }, ref) {
    return (
      <AntButton
        ref={ref}
        className="compact-navigation-toggle"
        data-testid="compact-navigation-toggle"
        aria-label="Open navigation"
        aria-controls="desktop-sidebar-navigation"
        aria-expanded={expanded}
        htmlType="button"
        onClick={onClick}
        size="small"
        type="text"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2 4h12M2 8h12M2 12h12" />
        </svg>
      </AntButton>
    )
  }
)

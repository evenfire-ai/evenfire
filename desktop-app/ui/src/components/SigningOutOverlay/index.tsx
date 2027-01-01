import { useId, useRef } from 'react'
import { useDialogFocusBoundary } from '@components/DialogFocus/useDialogFocusBoundary'

/**
 * Covers the window from the moment an exit is asked for until main replaces it. The controls of
 * the window itself stay above it, so the user can still close or minimize it.
 */
export function SigningOutOverlay() {
  const dialogRef = useRef<HTMLElement>(null)
  const statusId = useId()
  useDialogFocusBoundary({
    open: true,
    aboveOthers: true,
    dialogRef,
    restoreFocus: previous => {
      // If the exit does not happen. What is behind is still inert while this unmounts.
      queueMicrotask(() => {
        if (previous?.isConnected) previous.focus()
      })
      return null
    },
  })

  return (
    <div className="boot-overlay">
      <section
        ref={dialogRef}
        tabIndex={-1}
        className="boot-screen glass-card"
        role="dialog"
        aria-modal="true"
        aria-busy="true"
        aria-labelledby={statusId}
      >
        <div className="boot-progress" aria-hidden="true" />
        <p id={statusId} className="boot-status muted">
          Signing out…
        </p>
      </section>
    </div>
  )
}

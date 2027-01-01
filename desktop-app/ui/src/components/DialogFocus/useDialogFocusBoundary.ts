import { useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'

type DialogFocusBoundaryOptions = {
  open: boolean
  /** Keeps the focus from every boundary without it, also from one that opens later. */
  aboveOthers?: boolean
  dialogRef: RefObject<HTMLElement | null>
  initialFocusRef?: RefObject<HTMLElement | null>
  focusableSelector?: string
  restoreFocus: (previous: HTMLElement | null) => HTMLElement | null
}

/** Only one acts: two that keep the focus inside would take it from each other without end. */
const openBoundaries: Array<{ aboveOthers: boolean }> = []
const actingBoundary = () =>
  openBoundaries.findLast(({ aboveOthers }) => aboveOthers) ?? openBoundaries.at(-1)

/** Shared focus containment for application-owned modal surfaces. */
export function useDialogFocusBoundary({
  open,
  aboveOthers = false,
  dialogRef,
  initialFocusRef,
  focusableSelector = 'button:not(:disabled)',
  restoreFocus,
}: DialogFocusBoundaryOptions): void {
  const restoreFocusRef = useRef(restoreFocus)
  restoreFocusRef.current = restoreFocus

  useLayoutEffect(() => {
    if (!open) return
    const boundary = { aboveOthers }
    openBoundaries.push(boundary)
    const acts = () => actingBoundary() === boundary
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const dialog = dialogRef.current
    ;(initialFocusRef?.current ?? dialog)?.focus()

    const getFocusable = () =>
      Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(focusableSelector) ?? [])
    const keepFocusInside = (event: FocusEvent) => {
      if (!acts()) return
      const currentDialog = dialogRef.current
      if (currentDialog && !currentDialog.contains(event.target as Node)) {
        ;(getFocusable()[0] ?? currentDialog).focus()
      }
    }
    const containTab = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || !acts()) return
      const currentDialog = dialogRef.current
      if (!currentDialog) return
      const targets = getFocusable()
      const first = targets[0] ?? currentDialog
      const last = targets.at(-1) ?? currentDialog
      if (
        event.shiftKey &&
        (document.activeElement === first || document.activeElement === currentDialog)
      ) {
        event.preventDefault()
        last.focus()
      } else if (
        !event.shiftKey &&
        (document.activeElement === last || document.activeElement === currentDialog)
      ) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('focusin', keepFocusInside)
    window.addEventListener('keydown', containTab)
    return () => {
      openBoundaries.splice(openBoundaries.indexOf(boundary), 1)
      document.removeEventListener('focusin', keepFocusInside)
      window.removeEventListener('keydown', containTab)
      restoreFocusRef.current(previous)?.focus()
    }
  }, [open, aboveOthers, dialogRef, initialFocusRef, focusableSelector])
}

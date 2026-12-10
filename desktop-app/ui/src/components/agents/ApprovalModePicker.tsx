import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Button, Menu } from 'antd'
import type { MenuProps } from 'antd'
import { useClickOutside } from '@hooks/useClickOutside'
import { useHostApprovalMode } from '@hooks/useHostApprovalMode'
import { type ApprovalMode, type HostApprovalModeView, MODE_RANK } from '@lib/hostApprovalModeStore'

export interface ApprovalModePickerProps {
  agentRef: string
  chatId: string
}

const ALLOW_ALL_CONFIRM =
  'Allow all runs tools in this chat without asking. Scheduled tasks and Host guardrail checks still ask. Continue?'
const FIRST_SEND_LOCK_HINT = 'The approval mode can change once the first message reaches the Host.'
const SAVING_HINT = 'Saving the approval mode…'
const CLASSIFIER_NOTE = 'shell always asks on this model'
const WRITE_ERROR = 'The approval mode could not be saved.'

const MODE_OPTIONS: ReadonlyArray<{ mode: ApprovalMode; label: string; testId: string }> = [
  { mode: 'manual', label: 'Manual', testId: 'approval-mode-option-manual' },
  { mode: 'auto', label: 'Auto-approve', testId: 'approval-mode-option-auto' },
  { mode: 'allow_all', label: 'Allow all', testId: 'approval-mode-option-allow-all' },
]

function modeName(mode: ApprovalMode): string {
  return MODE_OPTIONS.find(option => option.mode === mode)?.label ?? 'Manual'
}

/** Allow all is offered while the limit is unknown or allows it. */
function offersAllowAll(modeLimit: ApprovalMode | null): boolean {
  return modeLimit === null || modeLimit === 'allow_all'
}

/**
 * The menu's note on the Host limit: what the chat was set to when the Host
 * runs less, or which modes the Host allows when some rows are not offered.
 */
function limitNote(view: HostApprovalModeView): string | null {
  if (view.storedMode !== view.effectiveMode) {
    return `Set to ${modeName(view.storedMode)}; this Host limits this chat to ${modeName(view.effectiveMode)}.`
  }
  if (view.modeLimit !== null && view.modeLimit !== 'allow_all') {
    return `This Host limits this chat to ${modeName(view.modeLimit)}.`
  }
  return null
}

function savedAnnouncement(view: HostApprovalModeView): string {
  if (view.storedMode !== view.effectiveMode) {
    return `Approval mode set to ${modeName(view.storedMode)}; this Host limits this chat to ${modeName(view.effectiveMode)}.`
  }
  return `Approval mode set to ${modeName(view.effectiveMode)}.`
}

/**
 * Session approval-mode control, sat next to the model selector in the
 * composer. It reuses the model selector's chip and upward popover so the two
 * controls read as one pair.
 *
 * "Allow all" asks before it writes; the confirmation replaces the menu inside
 * the popover, takes focus, keeps Tab inside, and hands focus back to the chip
 * when it is confirmed, cancelled or closed with Escape. A click outside
 * closes it and leaves focus where the user clicked. When a lower limit closes
 * it instead, focus goes to the Allow-all row (see below).
 *
 * The composer mounts the picker without a key, so a chat switch only changes
 * its props. The menu and the confirmation reset during that render, so nothing
 * opened for one chat ever shows or acts on the next. The same happens when the
 * chat's first send starts: the store refuses a change in that window.
 *
 * One mode write is in flight per chat. While the chat's save is unanswered
 * the chip is busy (`aria-busy`, `aria-disabled`) and does not open, and the
 * store refuses a second pick, so two saves can never be answered out of
 * order. The chip stays focusable: a pick hands focus back to it just before
 * the save starts.
 *
 * Whether the chat's latest pick was not saved lives in the approval-mode
 * store, per chat, so the error follows the chat across switches and remounts.
 * Opening the menu again clears it.
 *
 * The chip shows the mode the Host runs. Modes above the Host's limit for the
 * chat stay in the menu but are not offered (`aria-disabled`, described by a
 * note that names the limit); when the chat is set above the limit, the note
 * says so. With no answer from the Host yet the limit is unknown and every
 * mode is offered. Opening the menu re-reads the limit, so rows follow an
 * admin's change. When a read lowers the limit below Allow all while its
 * confirmation is open, the popover goes back to the menu in that render and
 * focus returns to the Allow-all row, which the note now describes; Confirm
 * also checks the store's limit at the click. A saved pick is announced
 * through a polite status region, with the limit when the Host runs less than
 * the pick.
 *
 * When the session's model cannot run the shell classifier and the mode is
 * auto, the chip turns warning-toned and says so in its tooltip and to screen
 * readers; the open menu says it too.
 */
export function ApprovalModePicker({ agentRef, chatId }: ApprovalModePickerProps) {
  const selectionChatId = chatId || null
  const approval = useHostApprovalMode(agentRef, selectionChatId)
  const {
    label,
    effectiveMode,
    modeLimit,
    shellClassifierAvailable,
    firstSendInFlight,
    writeInFlight,
    saveFailed,
    selectMode,
    clearSaveFailure,
    refreshLimit,
    readView,
  } = approval
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const [refocusAllowAll, setRefocusAllowAll] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const confirmRef = useRef<HTMLButtonElement | null>(null)
  const classifierNoteId = useId()
  const confirmTextId = useId()
  const limitNoteId = useId()

  // The chip cannot open while the first send or a save for this chat is in flight.
  const locked = firstSendInFlight || writeInFlight

  // Reset during render, not in an effect: a passive effect would commit the
  // previous chat's menu under the next chat first, and could undo a click
  // that lands before it runs.
  const scopeKey = `${agentRef}::${selectionChatId ?? ''}`
  const [renderedFor, setRenderedFor] = useState({ scopeKey, locked })
  if (renderedFor.scopeKey !== scopeKey || renderedFor.locked !== locked) {
    if (renderedFor.scopeKey !== scopeKey || (locked && !renderedFor.locked)) {
      setOpen(false)
      setConfirming(false)
    }
    if (renderedFor.scopeKey !== scopeKey) setAnnouncement('')
    setRenderedFor({ scopeKey, locked })
  } else if (confirming && !offersAllowAll(modeLimit)) {
    // A read lowered the limit below Allow all while its confirmation was open
    // (the menu's own refresh, or any other read of the Host). Back to the
    // menu in this render, so Allow all above the limit cannot be confirmed;
    // the row now shows as not offered and the note names the limit.
    setConfirming(false)
    setRefocusAllowAll(true)
  }
  // The chat on screen after the last commit, for a save that settles later.
  const shownScopeKey = useRef(scopeKey)
  useLayoutEffect(() => {
    shownScopeKey.current = scopeKey
  })

  const chipLabel = label ?? 'Manual'
  const showClassifierNote = effectiveMode === 'auto' && shellClassifierAvailable === false
  const menuOpen = open && !locked
  const limitNoteText = limitNote(approval)
  const modeItems = MODE_OPTIONS.map(option => {
    const isActive = option.mode === effectiveMode
    const aboveLimit = modeLimit !== null && MODE_RANK[option.mode] > MODE_RANK[modeLimit]
    return { option, isActive, aboveLimit }
  })
  const antMenuItems = modeItems.map(({ option, isActive, aboveLimit }) => ({
    key: option.mode,
    role: 'menuitemradio',
    'aria-checked': isActive,
    'aria-describedby': aboveLimit && limitNoteText ? limitNoteId : undefined,
    'data-testid': option.testId,
    className: `model-selector-item${isActive ? ' model-selector-item--active' : ''}`,
    label: (
      <>
        <span className="model-selector-item-label">{option.label}</span>
        {isActive ? (
          <svg
            className="model-selector-item-check"
            viewBox="0 0 16 16"
            aria-hidden="true"
            focusable="false"
          >
            <path d="m3.5 8.5 3 3 6-6" />
          </svg>
        ) : null}
      </>
    ),
  })) as NonNullable<MenuProps['items']>

  const close = useCallback(() => {
    setOpen(false)
    setConfirming(false)
  }, [])

  // Ant Design Menu.Item does not forward this ARIA attribute to its row.
  // Keep above-limit choices focusable, and expose their unavailable state on
  // the actual menuitem after Ant Design has committed the row.
  useLayoutEffect(() => {
    if (!menuOpen || confirming) return
    for (const { option, aboveLimit } of modeItems) {
      const row = containerRef.current?.querySelector<HTMLElement>(
        `[data-testid="${option.testId}"]`
      )
      if (!row) continue
      if (aboveLimit) row.setAttribute('aria-disabled', 'true')
      else row.removeAttribute('aria-disabled')
    }
  }, [confirming, menuOpen, modeItems])

  const focusChip = useCallback(() => {
    containerRef.current?.querySelector<HTMLElement>('.model-selector-chip')?.focus()
  }, [])

  // A pointer elsewhere closes the menu and leaves focus where the user clicked.
  useClickOutside(containerRef, menuOpen, close)

  // ESC closes the popover, matching the model selector, and hands focus back.
  useEffect(() => {
    if (!menuOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      close()
      focusChip()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [menuOpen, close, focusChip])

  // A confirmation closed by a lower limit took focus with it. Hand it to the
  // row that opened the confirmation; its description names the limit.
  useLayoutEffect(() => {
    if (!refocusAllowAll) return
    setRefocusAllowAll(false)
    containerRef.current
      ?.querySelector<HTMLElement>('[data-testid="approval-mode-option-allow-all"]')
      ?.focus()
  }, [refocusAllowAll])

  const choose = (mode: ApprovalMode) => {
    close()
    focusChip()
    const pickedFor = scopeKey
    void selectMode(mode).then(saved => {
      // Announce a saved pick only while its chat is still on screen.
      if (saved && shownScopeKey.current === pickedFor) {
        setAnnouncement(savedAnnouncement(readView()))
      }
    })
  }

  // Tab and Shift+Tab wrap between the two buttons, also when a click on the
  // text left focus on the confirmation itself.
  const keepFocusInConfirmation = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return
    const active = document.activeElement
    const fromContainer = active === event.currentTarget
    if (event.shiftKey && (fromContainer || active === cancelRef.current)) {
      event.preventDefault()
      confirmRef.current?.focus()
    } else if (!event.shiftKey && (fromContainer || active === confirmRef.current)) {
      event.preventDefault()
      cancelRef.current?.focus()
    }
  }

  return (
    <div className="model-selector model-selector--up" ref={containerRef}>
      <Button
        type="text"
        shape="round"
        size="small"
        tabIndex={0}
        className={`model-selector-chip${locked ? ' model-selector-chip--disabled' : ''}${
          showClassifierNote ? ' model-selector-chip--warning' : ''
        }${!firstSendInFlight ? ' model-selector-chip--interactive' : ''}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-disabled={locked || undefined}
        aria-busy={writeInFlight || undefined}
        aria-label={`Approval mode — ${chipLabel}`}
        aria-describedby={showClassifierNote ? classifierNoteId : undefined}
        data-testid="approval-mode-picker"
        title={
          firstSendInFlight
            ? FIRST_SEND_LOCK_HINT
            : writeInFlight
              ? SAVING_HINT
              : showClassifierNote
                ? `${chipLabel}: ${CLASSIFIER_NOTE}`
                : undefined
        }
        onClick={() => {
          if (locked) return
          if (!open) {
            clearSaveFailure()
            void refreshLimit()
          }
          setConfirming(false)
          setOpen(current => !current)
        }}
      >
        <span className="model-selector-chip-glyph" aria-hidden="true" />
        <span
          className="model-selector-chip-label"
          data-testid={label ? 'approval-mode-label' : undefined}
        >
          {chipLabel}
        </span>
        <svg
          className="model-selector-chip-caret"
          viewBox="0 0 16 16"
          aria-hidden="true"
          focusable="false"
        >
          <path d={menuOpen ? 'm4.5 6 3.5 3.5L11.5 6' : 'm4.5 10 3.5-3.5L11.5 10'} />
        </svg>
      </Button>
      {showClassifierNote ? (
        <span
          id={classifierNoteId}
          className="visually-hidden"
          data-testid="approval-mode-classifier-note"
        >
          {CLASSIFIER_NOTE}
        </span>
      ) : null}

      {/* A polite live region, not role="status": the composer has its own status line. */}
      <span
        className="visually-hidden"
        aria-live="polite"
        aria-atomic="true"
        data-testid="approval-mode-status"
      >
        {announcement}
      </span>

      {saveFailed && !menuOpen ? (
        <span
          className="approval-mode-picker-error"
          data-testid="approval-mode-write-error"
          role="alert"
        >
          {WRITE_ERROR}
        </span>
      ) : null}

      {menuOpen && confirming ? (
        <div
          className="model-selector-popover"
          role="dialog"
          aria-label="Confirm allow all"
          aria-describedby={confirmTextId}
          tabIndex={-1}
          onKeyDown={keepFocusInConfirmation}
        >
          <p id={confirmTextId} className="approval-mode-picker-confirm-text">
            {ALLOW_ALL_CONFIRM}
          </p>
          <div className="approval-mode-picker-confirm-actions">
            <Button
              ref={cancelRef}
              autoFocus
              htmlType="button"
              size="small"
              type="text"
              data-testid="approval-mode-cancel-allow-all"
              onClick={() => {
                close()
                focusChip()
              }}
            >
              Cancel
            </Button>
            <Button
              ref={confirmRef}
              htmlType="button"
              size="small"
              type="primary"
              data-testid="approval-mode-confirm-allow-all"
              onClick={event => {
                // The confirmation opens where the menu was, and this button
                // sits under the right end of the "Allow all" row. The second
                // click of a double-click on that row lands here, so only a
                // single click or a key press (detail 0) confirms.
                if (event.detail > 1) return
                // The store's limit at the click, not the one this render
                // saw: a read can land between the two.
                if (!offersAllowAll(readView().modeLimit)) return
                choose('allow_all')
              }}
            >
              Allow all
            </Button>
          </div>
        </div>
      ) : null}

      {menuOpen && !confirming ? (
        <div className="model-selector-popover">
          {shellClassifierAvailable === false ? (
            <p
              className="model-selector-notice model-selector-notice--warning"
              data-testid="approval-mode-classifier-menu-note"
            >
              Shell always asks on this model.
            </p>
          ) : null}
          {limitNoteText ? (
            <p
              id={limitNoteId}
              className="model-selector-notice"
              data-testid="approval-mode-limit-note"
            >
              {limitNoteText}
            </p>
          ) : null}
          <Menu
            className="model-selector-list"
            mode="vertical"
            selectable
            selectedKeys={[effectiveMode]}
            aria-label="Select approval mode"
            items={antMenuItems}
            onClick={({ key }) => {
              const option = MODE_OPTIONS.find(item => item.mode === key)
              if (!option) return
              const aboveLimit = modeLimit !== null && MODE_RANK[option.mode] > MODE_RANK[modeLimit]
              if (aboveLimit) return
              if (option.mode === 'allow_all') setConfirming(true)
              else choose(option.mode)
            }}
          />
        </div>
      ) : null}
    </div>
  )
}

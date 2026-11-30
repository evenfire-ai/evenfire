import { useEffect, useId, useRef, useState } from 'react'
import { Button, Modal, Typography } from 'antd'
import type { ConfirmDialogProps } from './types'

export function ConfirmDialog({
  body,
  returnFocusTo,
  fallbackFocusWithin,
  cancelLabel = 'Cancel',
  confirmLabel = 'Confirm',
  onCancel,
  onConfirm,
  title,
  tone = 'primary',
}: ConfirmDialogProps) {
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const focusTargetsRef = useRef({ returnFocusTo, fallbackFocusWithin })
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null)
  const onCancelRef = useRef(onCancel)
  const [pending, setPending] = useState(false)
  const pendingRef = useRef(false)
  onCancelRef.current = onCancel
  focusTargetsRef.current = { returnFocusTo, fallbackFocusWithin }

  useEffect(() => {
    dialogRef.current?.setAttribute('aria-busy', String(pending))
  }, [pending])

  const handleConfirm = () => {
    if (pendingRef.current) return
    const result = onConfirm()
    if (!result || typeof result.then !== 'function') return

    pendingRef.current = true
    setPending(true)
    dialogRef.current?.focus()
    void Promise.resolve(result).finally(() => {
      pendingRef.current = false
      setPending(false)
    })
  }

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    cancelButtonRef.current?.focus()
    const keepFocusInside = (event: FocusEvent) => {
      const dialog = dialogRef.current
      if (dialog && !dialog.contains(event.target as Node)) {
        const target = dialog.querySelector<HTMLElement>('button:not(:disabled)') ?? dialog
        target.focus()
      }
    }
    const handleKeyboard = (event: KeyboardEvent) => {
      const dialog = dialogRef.current
      if (!dialog) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (!pendingRef.current) onCancelRef.current()
      }
      if (event.key !== 'Tab') return
      const buttons = Array.from(
        dialog.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
      )
      const first = buttons[0] ?? dialog
      const last = buttons.at(-1) ?? dialog
      if (
        event.shiftKey &&
        (document.activeElement === first || document.activeElement === dialog)
      ) {
        event.preventDefault()
        last.focus()
      } else if (
        !event.shiftKey &&
        (document.activeElement === last || document.activeElement === dialog)
      ) {
        event.preventDefault()
        first.focus()
      }
    }
    const handleBackdropMouseDown = (event: MouseEvent) => {
      const modalRoot = cancelButtonRef.current?.closest('.ant-modal-root')
      const mask = modalRoot?.querySelector('.ant-modal-mask')
      if (event.target === mask && !pendingRef.current) onCancelRef.current()
    }
    window.addEventListener('keydown', handleKeyboard)
    document.addEventListener('focusin', keepFocusInside)
    document.addEventListener('mousedown', handleBackdropMouseDown)
    return () => {
      window.removeEventListener('keydown', handleKeyboard)
      document.removeEventListener('focusin', keepFocusInside)
      document.removeEventListener('mousedown', handleBackdropMouseDown)
      const { returnFocusTo: opener, fallbackFocusWithin: region } = focusTargetsRef.current
      const target = opener?.isConnected
        ? opener
        : previous?.isConnected &&
            previous !== document.body &&
            previous !== document.documentElement
          ? previous
          : region?.isConnected
            ? region.querySelector<HTMLElement>('button:not(:disabled), [href], [tabindex="0"]')
            : null
      target?.focus()
    }
  }, [])

  return (
    <Modal
      aria-busy={pending}
      centered
      closable={false}
      classNames={{ body: 'confirm-dialog-body' }}
      focusable={{
        focusTriggerAfterClose: false,
        trap: false,
      }}
      afterOpenChange={open => {
        if (open) cancelButtonRef.current?.focus()
      }}
      keyboard={false}
      mask={{ closable: false }}
      onCancel={() => {
        if (!pendingRef.current) onCancelRef.current()
      }}
      open
      scrollLock={false}
      title={
        <Typography.Title className="confirm-dialog__title" id={titleId} level={3}>
          {title}
        </Typography.Title>
      }
      panelRef={dialog => {
        dialogRef.current = dialog
        dialog?.setAttribute('aria-labelledby', titleId)
      }}
      zIndex={2300}
      footer={
        <div className="confirm-dialog-actions">
          <Button
            autoFocus
            disabled={pending}
            htmlType="button"
            onClick={() => {
              if (!pendingRef.current) onCancelRef.current()
            }}
            ref={cancelButtonRef}
            size="small"
            type="text"
          >
            {cancelLabel}
          </Button>
          <Button
            aria-busy={pending}
            danger={tone === 'danger'}
            disabled={pending}
            loading={pending}
            htmlType="button"
            onClick={handleConfirm}
            size="small"
            type="primary"
          >
            {confirmLabel}
          </Button>
        </div>
      }
    >
      {body}
    </Modal>
  )
}

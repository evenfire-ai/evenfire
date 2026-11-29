import { useEffect, useId, useRef, useState } from 'react'
import { Button, Modal, Typography } from 'antd'
import type { ConfirmDialogProps } from './types'

export function ConfirmDialog({
  body,
  cancelLabel = 'Cancel',
  confirmLabel = 'Confirm',
  onCancel,
  onConfirm,
  title,
  tone = 'primary',
}: ConfirmDialogProps) {
  const titleId = useId()
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null)
  const onCancelRef = useRef(onCancel)
  const [pending, setPending] = useState(false)
  const pendingRef = useRef(false)
  onCancelRef.current = onCancel

  useEffect(() => {
    const focusCancel = window.setTimeout(() => cancelButtonRef.current?.focus(), 0)
    const handleBackdropMouseDown = (event: MouseEvent) => {
      const modalRoot = cancelButtonRef.current?.closest('.ant-modal-root')
      const mask = modalRoot?.querySelector('.ant-modal-mask')
      if (event.target === mask && !pendingRef.current) onCancelRef.current()
    }
    document.addEventListener('mousedown', handleBackdropMouseDown)
    return () => {
      window.clearTimeout(focusCancel)
      document.removeEventListener('mousedown', handleBackdropMouseDown)
    }
  }, [])

  const handleConfirm = () => {
    if (pendingRef.current) return
    const result = onConfirm()
    if (!result || typeof result.then !== 'function') return

    pendingRef.current = true
    setPending(true)
    void Promise.resolve(result).finally(() => {
      pendingRef.current = false
      setPending(false)
    })
  }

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
      keyboard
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
      panelRef={dialog => dialog?.setAttribute('aria-labelledby', titleId)}
      zIndex={2300}
      footer={
        <div className="confirm-dialog-actions">
          <Button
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

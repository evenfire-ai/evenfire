import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Button, Modal } from 'antd'
import { IconClose } from '@components/SidebarNav/icons'
import { useWorkspaceModalStyle } from '@hooks/useWorkspaceModalStyle'
import { GfsImagePreviewBody } from './Body'
import type { GfsImagePreviewProps } from './types'

/**
 * Ant Design modal chrome around {@link GfsImagePreviewBody}. The body owns the
 * fetch/copy/size-guard so this modal and `FilePreviewPage` share one
 * implementation.
 */
export function GfsImagePreview({
  byteLength,
  fileName,
  gfsUri,
  dataBase64,
  mimeType,
  onClose,
  reloadVersion,
  unavailable = false,
  onDownloadError,
}: GfsImagePreviewProps) {
  const titleId = useId()
  const panelRef = useCallback(
    (panel: HTMLDivElement | null) => {
      panel?.setAttribute('aria-labelledby', titleId)
    },
    [titleId]
  )
  const copyContentRef = useRef<(() => Promise<boolean>) | null>(null)
  const copiedResetTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [copyContentReady, setCopyContentReady] = useState(false)
  const [copied, setCopied] = useState(false)
  const backdropStyle = useWorkspaceModalStyle()

  const clearCopiedResetTimeout = useCallback(() => {
    if (copiedResetTimeoutRef.current !== null) {
      clearTimeout(copiedResetTimeoutRef.current)
      copiedResetTimeoutRef.current = null
    }
  }, [])

  const handleCopyContentReady = useCallback(
    (copy: (() => Promise<boolean>) | null) => {
      copyContentRef.current = copy
      setCopyContentReady(Boolean(copy))
      if (!copy) {
        clearCopiedResetTimeout()
        setCopied(false)
      }
    },
    [clearCopiedResetTimeout]
  )

  const handleCopy = async () => {
    const copy = copyContentRef.current
    if (!copy) return
    clearCopiedResetTimeout()
    setCopied(false)
    try {
      if (!(await copy())) return
      clearCopiedResetTimeout()
      setCopied(true)
      copiedResetTimeoutRef.current = setTimeout(() => {
        copiedResetTimeoutRef.current = null
        setCopied(false)
      }, 2_000)
    } catch {
      setCopied(false)
    }
  }

  useEffect(() => clearCopiedResetTimeout, [clearCopiedResetTimeout])

  // This modal is also used by plugin-provided GFS resources, which do not mount
  // FilePreviewPage's shared toolbar. Keep Copy beside Close for both sources.
  const copyButton =
    dataBase64 !== undefined || gfsUri !== undefined ? (
      <Button
        className="da-gfs-image-preview-dialog__copy"
        htmlType="button"
        aria-label={copied ? 'Copied image to clipboard' : 'Copy image to clipboard'}
        disabled={!copyContentReady}
        onClick={() => void handleCopy()}
        size="small"
        type="text"
      >
        <span className="da-gfs-preview-button__label">{copied ? 'Copied' : 'Copy'}</span>
      </Button>
    ) : null

  return (
    <Modal
      aria-labelledby={titleId}
      classNames={{ root: 'da-gfs-image-preview-modal' }}
      closable={{
        closeIcon: <IconClose width={18} height={18} />,
        'aria-label': 'Close image preview',
      }}
      footer={null}
      mask={{ closable: true }}
      onCancel={onClose}
      open
      panelRef={panelRef}
      styles={{
        root: backdropStyle,
        body: { padding: 0 },
        container: { padding: 0, background: 'transparent', boxShadow: 'none' },
      }}
      title={null}
      width="min(960px, 100%)"
    >
      <section className="da-gfs-image-preview-dialog">
        {unavailable ? (
          <>
            <header className="da-gfs-image-preview-dialog__header">
              <h3 id={titleId}>File unavailable</h3>
            </header>
            <div className="da-gfs-image-preview-dialog__body">
              <div className="empty-state">
                <p className="muted">This item is no longer available.</p>
              </div>
            </div>
          </>
        ) : (
          <GfsImagePreviewBody
            key={gfsUri}
            byteLength={byteLength}
            contentVersion={reloadVersion}
            fileName={fileName}
            gfsUri={gfsUri}
            dataBase64={dataBase64}
            mimeType={mimeType}
            onDownloadError={onDownloadError}
            onCopyContentReady={handleCopyContentReady}
            titleId={titleId}
            headerActions={copyButton}
          />
        )}
      </section>
    </Modal>
  )
}

export { GfsImagePreviewBody } from './Body'
export type { GfsImagePreviewProps, GfsImagePreviewSource } from './types'

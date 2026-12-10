import { useId, useState } from 'react'
import { Alert, Button, Input, Modal } from 'antd'
import type { GfsNameDialogProps } from './nameDialog.types'

/** Modal that edits one GFS resource name (new folder, rename). */
export function GfsNameDialog({
  title,
  description,
  formLabel,
  fieldLabel,
  submitLabel,
  placeholder,
  initialValue = '',
  busy,
  error,
  onSubmit,
  onCancel,
}: GfsNameDialogProps) {
  const titleId = useId()
  const descriptionId = useId()
  const inputId = useId()
  const [value, setValue] = useState(initialValue)
  const trimmed = value.trim()

  return (
    <Modal
      open
      aria-describedby={descriptionId}
      aria-labelledby={titleId}
      centered
      classNames={{ container: 'da-gfs-new-folder-dialog', root: 'da-gfs-new-folder-modal' }}
      closable={false}
      footer={null}
      keyboard={!busy}
      mask={{ closable: !busy }}
      onCancel={onCancel}
      styles={{ body: { padding: 0 }, container: { padding: 0 } }}
      title={
        <h3 className="da-gfs-new-folder-dialog__title" id={titleId}>
          {title}
        </h3>
      }
      width={420}
    >
      <p className="da-gfs-new-folder-dialog__copy" id={descriptionId}>
        {description}
      </p>
      <form
        aria-label={formLabel}
        className="da-gfs-new-folder-dialog__form"
        onSubmit={event => {
          event.preventDefault()
          onSubmit(value)
        }}
      >
        <label className="da-gfs-new-folder-dialog__field" htmlFor={inputId}>
          <span>{fieldLabel}</span>
          <Input
            aria-label={fieldLabel}
            autoComplete="off"
            autoFocus
            disabled={busy}
            id={inputId}
            placeholder={placeholder}
            spellCheck={false}
            value={value}
            onChange={event => setValue(event.currentTarget.value)}
          />
        </label>
        {error ? <Alert title={error} showIcon type="error" /> : null}
        <footer className="da-gfs-new-folder-dialog__actions">
          <Button disabled={busy} htmlType="button" onClick={onCancel} type="text">
            Cancel
          </Button>
          <Button
            disabled={!trimmed || trimmed === initialValue}
            htmlType="submit"
            loading={busy}
            type="primary"
          >
            {submitLabel}
          </Button>
        </footer>
      </form>
    </Modal>
  )
}

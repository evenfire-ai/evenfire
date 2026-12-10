import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Button as AntButton, Dropdown, type MenuProps } from 'antd'
import { IconMoreVertical } from '@components/SidebarNav/icons'

type AccessRowMenuProps = {
  disabled?: boolean
  label: string
  onRemove: () => void | Promise<void>
  /**
   * Where the panel mounts. Defaults to document.body. GfsGrantList passes its
   * hosting dialog: the window-level Share modal is layered at this panel's
   * z-index, so a body panel would only win by DOM order.
   */
  portalContainer?: HTMLElement | null
}

export function AccessRowMenu({
  disabled = false,
  label,
  onRemove,
  portalContainer = null,
}: AccessRowMenuProps) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const close = useCallback((restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }, [])

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) close()
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close(true)
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [close, open])

  useEffect(() => {
    if (disabled && open) close()
  }, [close, disabled, open])

  useEffect(() => {
    if (!open || disabled) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close(true)
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [close, disabled, open])

  useLayoutEffect(() => {
    if (!open || disabled) return
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
  }, [disabled, open])

  const items: MenuProps['items'] = [
    {
      key: 'remove-access',
      label: 'Remove access',
      danger: true,
      onClick: () => {
        close(true)
        void onRemove()
      },
    },
  ]

  return (
    <span className="da-gfs-access-row-menu">
      <Dropdown
        destroyOnHidden
        open={open && !disabled}
        onOpenChange={nextOpen => setOpen(!disabled && nextOpen)}
        menu={{ items, 'aria-label': `Actions for ${label}` }}
        placement="bottomRight"
        trigger={['click']}
        getPopupContainer={() => portalContainer ?? document.body}
        popupRender={menu => (
          <div className="da-gfs-access-row-menu__panel" ref={menuRef}>
            {menu}
          </div>
        )}
      >
        <AntButton
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label={`Actions for ${label}`}
          className="da-gfs-resource-menu__trigger"
          disabled={disabled}
          htmlType="button"
          icon={<IconMoreVertical />}
          ref={triggerRef}
          size="small"
          type="text"
        />
      </Dropdown>
    </span>
  )
}

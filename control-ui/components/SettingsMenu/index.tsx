'use client'

import { useEffect, useId, useRef, useState } from 'react'
import Link from 'next/link'
import { IconLogout, IconSettings } from '@components/Sidebar/icons'
import { CONTROL_ROUTES } from '@constants/routes'
import type { SettingsMenuProps } from './types'

export function SettingsMenu({ active, compact, onNavigate, onLogout }: SettingsMenuProps) {
  const [open, setOpen] = useState(false)
  const wrapper = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const id = useId()
  const initialFocus = useRef<'first' | 'last'>('first')

  useEffect(() => {
    if (!open) return
    const items = menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]')
    const index = initialFocus.current === 'last' ? (items?.length ?? 1) - 1 : 0
    items?.[index]?.focus()
    function dismiss(event: PointerEvent) {
      if (!wrapper.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open])

  function close() {
    setOpen(false)
    trigger.current?.focus()
  }

  return (
    <div
      ref={wrapper}
      className={`cu-settings-menu${compact ? ' cu-settings-menu--compact' : ''}`}
      onBlur={event => {
        const leftMenu =
          menu.current?.contains(event.target) && !menu.current.contains(event.relatedTarget)
        if (leftMenu || !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
      onKeyDown={event => {
        if (event.key === 'Escape' && open) {
          event.preventDefault()
          event.stopPropagation()
          close()
        }
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault()
          if (!open) {
            initialFocus.current = event.key === 'ArrowUp' || event.key === 'End' ? 'last' : 'first'
            setOpen(true)
            return
          }
          const items = Array.from(
            menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []
          )
          const current = items.indexOf(document.activeElement as HTMLElement)
          const next =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? items.length - 1
                : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
          items[next]?.focus()
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={
          compact ? 'cu-mobile-header__action' : 'cu-sidebar__item cu-sidebar__item--utility'
        }
        data-active={active ? 'true' : 'false'}
        aria-label="Settings"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onPointerDown={event => {
          // Keep focus in the menu until click closes it, avoiding blur reopening it.
          if (open) event.preventDefault()
        }}
        onClick={() => {
          initialFocus.current = 'first'
          if (open) close()
          else setOpen(true)
        }}
      >
        <span className="cu-sidebar__icon">
          <IconSettings />
        </span>
        {!compact && (
          <>
            <span className="cu-sidebar__label">Settings</span>
            <svg className="cu-settings-menu__chevron" viewBox="0 0 16 16" aria-hidden="true">
              <path d="m4.5 6 3.5 3.5L11.5 6" />
            </svg>
          </>
        )}
      </button>
      {open && (
        <div
          ref={menu}
          id={id}
          role="menu"
          aria-label="Settings"
          className="cu-settings-menu__popover"
        >
          <Link
            href={CONTROL_ROUTES.settings.ui}
            role="menuitem"
            tabIndex={-1}
            className="cu-sidebar__item"
            data-active={active ? 'true' : 'false'}
            onClick={() => {
              close()
              onNavigate?.()
            }}
          >
            <span className="cu-sidebar__icon">
              <IconSettings />
            </span>
            <span>Settings</span>
          </Link>
          {onLogout && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="cu-sidebar__item cu-settings-menu__logout"
              onClick={() => {
                close()
                onLogout()
              }}
            >
              <span className="cu-sidebar__icon">
                <IconLogout />
              </span>
              <span>Logout</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ToastStack } from '../index'

const toastStyles = readFileSync(resolve(__dirname, '../../../../styles.css'), 'utf8')

function cssRule(selector: string) {
  const match = toastStyles.match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`))
  return match?.[1] ?? ''
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ToastStack', () => {
  it('renders nothing without items', () => {
    const { container } = render(<ToastStack items={[]} />)
    expect(container.firstChild).toBeNull()
  })

  it('places a controlled notification stack at the bottom without changing its toast semantics', () => {
    render(
      <ToastStack items={[{ id: 9, tone: 'info', text: 'Preparing archive' }]} placement="bottom" />
    )
    const stack = document.querySelector('.toast-stack')
    expect(stack?.classList.contains('toast-stack--bottom')).toBe(true)
    expect(screen.getByRole('status').textContent).toContain('Preparing archive')
    expect(cssRule('.toast-stack--bottom')).toContain('bottom: var(--space-3)')
  })

  it('renders each toast with its tone role and no action button by default', () => {
    render(
      <ToastStack
        items={[
          { id: 1, tone: 'info', text: 'Saved.' },
          { id: 2, tone: 'error', text: 'Boom.' },
        ]}
      />
    )
    expect(screen.getByRole('status').textContent).toContain('Saved.')
    expect(screen.getByRole('alert').textContent).toContain('Boom.')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('renders warning feedback with the warning alert semantics', () => {
    render(<ToastStack items={[{ id: 3, tone: 'warn', text: 'Skipped 1 entry' }]} />)
    const toast = screen.getByRole('status')
    expect(toast.textContent).toContain('Skipped 1 entry')
    expect(toast.className).toContain('ant-alert-warning')
    expect(toast.querySelector('.ant-alert-icon')).not.toBeNull()
  })

  it('runs the toast action and dismisses through onDismiss when clicked', () => {
    const onAction = vi.fn()
    const onDismiss = vi.fn()
    render(
      <ToastStack
        items={[
          {
            id: 7,
            tone: 'info',
            text: 'Attachments kept',
            action: { label: 'Discard all', ariaLabel: 'Discard all kept attachments', onAction },
          },
        ]}
        onDismiss={onDismiss}
      />
    )
    const action = screen.getByRole('button', { name: 'Discard all kept attachments' })
    fireEvent.click(action)
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(onDismiss).toHaveBeenCalledWith(7)
  })

  it('runs the action without an onDismiss handler', () => {
    const onAction = vi.fn()
    render(
      <ToastStack
        items={[
          {
            id: 8,
            tone: 'info',
            text: 'Attachments kept',
            action: { label: 'Discard all', onAction },
          },
        ]}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Discard all' }))
    expect(onAction).toHaveBeenCalledTimes(1)
  })
})

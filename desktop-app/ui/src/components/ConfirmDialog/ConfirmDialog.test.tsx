// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ConfirmDialog } from './index'

describe('ConfirmDialog', () => {
  afterEach(() => {
    cleanup()
    document.getElementById('confirm-dialog-focus-outside')?.remove()
  })

  it('focuses Cancel and calls onCancel once for an Escape keypress', async () => {
    const onCancel = vi.fn()
    render(
      <ConfirmDialog
        body="This action cannot be undone."
        onCancel={onCancel}
        onConfirm={vi.fn()}
        title="Delete file?"
      />
    )

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }))
    )
    fireEvent.keyDown(window, { key: 'Escape' })

    expect(screen.getByRole('dialog', { name: 'Delete file?' })).toBeTruthy()
    expect(screen.getByRole('heading', { level: 3, name: 'Delete file?' })).toBeTruthy()
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it('keeps focus contained in the dialog', async () => {
    const outsideButton = document.createElement('button')
    outsideButton.id = 'confirm-dialog-focus-outside'
    outsideButton.textContent = 'Outside action'
    document.body.append(outsideButton)

    render(
      <ConfirmDialog
        body="This action cannot be undone."
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        title="Delete file?"
      />
    )

    outsideButton.focus()

    await waitFor(() =>
      expect(
        screen.getByRole('dialog', { name: 'Delete file?' }).contains(document.activeElement)
      ).toBe(true)
    )
    outsideButton.remove()
  })

  it('cancels on backdrop mousedown without requiring a mask click', () => {
    const onCancel = vi.fn()
    render(
      <ConfirmDialog
        body="This action cannot be undone."
        onCancel={onCancel}
        onConfirm={vi.fn()}
        title="Delete file?"
      />
    )

    const mask = document.querySelector('.ant-modal-mask')
    expect(mask).toBeTruthy()
    fireEvent.mouseDown(mask!)

    expect(onCancel).toHaveBeenCalledOnce()

    fireEvent.mouseUp(document.body)
    fireEvent.click(document.body)
    expect(onCancel).toHaveBeenCalledOnce()
  })
})

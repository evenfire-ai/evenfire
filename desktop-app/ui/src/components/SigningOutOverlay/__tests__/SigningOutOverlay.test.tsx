// @vitest-environment jsdom
import { createPortal } from 'react-dom'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ChatDeleteConfirmation } from '@components/ChatDeleteConfirmation'
import { ConfirmDialog } from '@components/ConfirmDialog'
import { SigningOutOverlay } from '..'

afterEach(cleanup)

const view = (signingOut: boolean) => (
  <>
    <button>Approve</button>
    {signingOut ? <SigningOutOverlay /> : null}
  </>
)

describe('SigningOutOverlay', () => {
  it('takes the focus to what it says, and keeps it there', () => {
    const { rerender } = render(view(false))
    const approve = screen.getByRole('button', { name: 'Approve' })
    approve.focus()
    rerender(view(true))
    const overlay = screen.getByRole('dialog', { name: 'Signing out…' })
    expect(document.activeElement).toBe(overlay)
    expect(fireEvent.keyDown(overlay, { key: 'Tab' })).toBe(false)
    approve.focus()
    expect(document.activeElement).toBe(overlay)
  })

  it('takes the focus from a confirmation that hangs from the body, and gives it back', async () => {
    const pending = { title: 'Plans', returnFocusTo: null, fallbackFocusWithin: null }
    const withConfirmation = (signingOut: boolean) => (
      <>
        <ChatDeleteConfirmation
          pending={pending as never}
          title="Delete conversation"
          onCancel={() => undefined}
          onConfirm={() => undefined}
        />
        {signingOut ? <SigningOutOverlay /> : null}
      </>
    )
    const { container, rerender } = render(withConfirmation(false))
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(container.contains(cancel)).toBe(false)
    expect(document.activeElement).toBe(cancel)

    rerender(withConfirmation(true))
    const overlay = screen.getByRole('dialog', { name: 'Signing out…' })
    expect(document.activeElement).toBe(overlay)
    for (const shiftKey of [false, true]) {
      expect(fireEvent.keyDown(overlay, { key: 'Tab', shiftKey })).toBe(false)
      expect(document.activeElement).toBe(overlay)
    }
    cancel.focus()
    expect(document.activeElement).toBe(overlay)

    rerender(withConfirmation(false))
    await Promise.resolve()
    expect(document.activeElement).toBe(cancel)
    const remove = screen.getByRole('button', { name: 'Delete' })
    remove.focus()
    expect(fireEvent.keyDown(remove, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(cancel)
  })

  const question = (
    <ConfirmDialog
      title="Continue?"
      body={null}
      onCancel={() => undefined}
      onConfirm={() => undefined}
    />
  )
  it.each([
    ['in the app', question],
    ['in the body', createPortal(question, document.body)],
  ])(
    'keeps the focus from a dialog that opens later %s, until the exit is off',
    async (_, later) => {
      const both = (signingOut: boolean, asked: boolean) => (
        <>
          {signingOut ? <SigningOutOverlay /> : null}
          {asked ? later : null}
        </>
      )
      const { rerender } = render(both(true, false))
      rerender(both(true, true))
      const overlay = screen.getByRole('dialog', { name: 'Signing out…' })
      expect(document.activeElement).toBe(overlay)
      const cancel = screen.getByRole('button', { name: 'Cancel' })
      cancel.focus()
      expect(document.activeElement).toBe(overlay)
      expect(fireEvent.keyDown(overlay, { key: 'Tab' })).toBe(false)
      expect(document.activeElement).toBe(overlay)

      rerender(both(false, true))
      await Promise.resolve()
      cancel.focus()
      fireEvent.keyDown(cancel, { key: 'Tab', shiftKey: true })
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Confirm' }))
    }
  )

  it('keeps the focus when the dialog under it closes first', () => {
    const both = (asked: boolean, signingOut: boolean) => (
      <>
        <button>Approve</button>
        {asked ? question : null}
        {signingOut ? <SigningOutOverlay /> : null}
      </>
    )
    const { rerender } = render(both(true, false))
    rerender(both(true, true))
    rerender(both(false, true))
    const overlay = screen.getByRole('dialog', { name: 'Signing out…' })
    expect(document.activeElement).toBe(overlay)
    screen.getByRole('button', { name: 'Approve' }).focus()
    expect(document.activeElement).toBe(overlay)
  })

  it('gives the focus back when the exit does not happen', async () => {
    const { rerender } = render(view(false))
    const approve = screen.getByRole('button', { name: 'Approve' })
    approve.focus()
    rerender(view(true))
    rerender(view(false))
    await Promise.resolve()
    expect(document.activeElement).toBe(approve)
  })
})

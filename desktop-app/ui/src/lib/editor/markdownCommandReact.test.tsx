// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { EditorEntryReadOwner } from './entry'
import { executeMarkdownCommand } from './markdownCommandExecution'

it('delivers fallback command input through a React textarea to the entry exactly once', async () => {
  const owner = new EditorEntryReadOwner({
    read: async () => ({
      kind: 'content',
      text: 'some text',
      version: 1,
      bytes: new TextEncoder().encode('some text'),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  expect(owner.start()).toBe('started')
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  const input = owner.attachInput(
    () => true,
    () => 0
  )!
  const accepted = vi.fn((node: HTMLTextAreaElement) => {
    const view = owner.view()
    return view.kind === 'visible' && input.accept(view.revision, node.value)
  })
  const previous = Object.getOwnPropertyDescriptor(document, 'execCommand')
  const native = vi.fn(() => false)
  try {
    Object.defineProperty(document, 'execCommand', { configurable: true, value: native })
    render(
      <textarea
        aria-label="Source"
        defaultValue="some text"
        onInput={event => {
          accepted(event.currentTarget)
        }}
      />
    )
    const textarea = screen.getByRole('textbox', { name: 'Source' }) as HTMLTextAreaElement
    textarea.setSelectionRange(5, 9)
    let result: Awaited<ReturnType<typeof executeMarkdownCommand>> | undefined
    await act(async () => {
      result = await executeMarkdownCommand({
        textarea,
        command: 'bold',
        current: () => owner.view(),
        canExecute: () => owner.captureComposition() === null,
        interactionRevision: () => 0,
      })
    })
    expect(result).toBe('executed')
    expect(native).toHaveBeenCalledOnce()
    expect(accepted).toHaveBeenCalledOnce()
    expect(accepted).toHaveReturnedWith(true)
    expect(owner.view()).toMatchObject({ text: 'some **text**', revision: 1 })
    expect(textarea.value).toBe('some **text**')
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([7, 11])
  } finally {
    if (previous) Object.defineProperty(document, 'execCommand', previous)
    else Reflect.deleteProperty(document, 'execCommand')
    input.dispose()
    owner.dispose()
    cleanup()
  }
})

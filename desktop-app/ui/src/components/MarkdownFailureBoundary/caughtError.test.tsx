// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { act } from '@testing-library/react'
import { createRoot } from 'react-dom/client'
import { reportCaughtRendererError } from './caughtError'
import { MarkdownFailureBoundary } from './index'

it('suppresses exception text only for the local Markdown boundary', async () => {
  const error = new Error('private filename and source')
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container, { onCaughtError: reportCaughtRendererError })
  function Broken(): never {
    throw error
  }
  await act(async () =>
    root.render(
      <MarkdownFailureBoundary revision="one">
        <Broken />
      </MarkdownFailureBoundary>
    )
  )
  expect(container.textContent).toBe('Could not display Markdown.')
  expect(consoleError).not.toHaveBeenCalled()
  reportCaughtRendererError(error, { componentStack: '', errorBoundary: undefined })
  expect(consoleError).toHaveBeenCalledWith(error)
  await act(async () => root.unmount())
  container.remove()
  consoleError.mockRestore()
})

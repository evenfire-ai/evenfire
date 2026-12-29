// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { GfsMarkdownPreviewBody } from './Body'

const renderMarkdown = vi.hoisted(() => vi.fn())
vi.mock('react-markdown', () => ({
  default: ({ children }: { children: string }) => {
    renderMarkdown(children)
    if (children === 'broken source') throw new Error('private diagnostic text')
    return <p>{children}</p>
  },
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  renderMarkdown.mockReset()
})

it('contains a Markdown failure for the current accepted source and retries only changed source', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let source = 'broken source'
  const downloadPreview = vi.fn(async () => ({ bytes: new TextEncoder().encode(source) }))
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: { gfs: { downloadPreview } },
  })
  const downloadError = vi.fn()
  let name = 'notes.md'
  const body = (version: number) => (
    <GfsMarkdownPreviewBody
      byteLength={20}
      contentVersion={version}
      fileName={name}
      gfsUri="gfs://main/notes"
      onDownloadError={downloadError}
    />
  )
  const view = render(body(1))
  expect((await screen.findByText('Could not display Markdown.')).getAttribute('role')).toBe(
    'status'
  )
  expect(screen.getByText('notes.md')).toBeTruthy()
  expect(document.body.textContent).not.toContain('private diagnostic text')
  expect(downloadError).not.toHaveBeenCalled()
  const initialAttempts = renderMarkdown.mock.calls.length
  name = 'notes.txt'
  view.rerender(body(1))
  expect(screen.getByText('broken source').tagName).toBe('PRE')
  name = 'notes.md'
  view.rerender(body(1))
  expect(screen.getByText('Could not display Markdown.')).toBeTruthy()
  expect(renderMarkdown).toHaveBeenCalledTimes(initialAttempts)
  await act(async () => {
    view.rerender(body(2))
    await Promise.resolve()
    await Promise.resolve()
  })
  await waitFor(() => expect(downloadPreview).toHaveBeenCalledTimes(2))
  await screen.findByText('Could not display Markdown.')
  expect(renderMarkdown).toHaveBeenCalledTimes(initialAttempts)
  source = 'corrected source'
  view.rerender(body(3))
  expect(await screen.findByText('corrected source')).toBeTruthy()
  expect(screen.queryByText('Could not display Markdown.')).toBeNull()
  expect(downloadError).not.toHaveBeenCalled()
})

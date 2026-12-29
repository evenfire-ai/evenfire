// @vitest-environment jsdom
import { type ComponentProps, useReducer } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { EditorEntryReadOwner } from '../lib/editor/entry'
import { EditorMarkdownPreview } from './EditorMarkdownPreview'

const rendererFault = vi.hoisted(() => ({ attempts: 0 }))
const editorMarkdown =
  '# private\n\n| Name | Value |\n| --- | --- |\n| Row | Kept |\n\n```mermaid\nflowchart LR\n  A --> B\n```'
vi.mock('./GfsMarkdownPreview/GfsMarkdownContent', async importOriginal => {
  const original = await importOriginal<typeof import('./GfsMarkdownPreview/GfsMarkdownContent')>()
  return {
    GfsMarkdownContent: (props: ComponentProps<typeof original.GfsMarkdownContent>) => {
      const { source } = props
      if (source === '# controlled failure') {
        rendererFault.attempts += 1
        throw new Error('controlled renderer failure')
      }
      return <original.GfsMarkdownContent {...props} />
    },
  }
})

afterEach(cleanup)

it('renders the current entry Preview, returns to Edit, and removes it on concealment', async () => {
  const owner = new EditorEntryReadOwner({
    read: async () => ({
      kind: 'content',
      text: editorMarkdown,
      version: 1,
      bytes: new TextEncoder().encode(editorMarkdown),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const preview = owner.attachPreview(
      () => true,
      () => 0
    )!
    const Fixture = () => {
      const [, refresh] = useReducer(n => n + 1, 0)
      return (
        <>
          <button
            onClick={() => {
              preview.activate()
              refresh()
            }}
          >
            Preview
          </button>
          <button
            onClick={() => {
              owner.conceal()
              refresh()
            }}
          >
            Conceal
          </button>
          <EditorMarkdownPreview preview={preview} onChange={refresh} />
        </>
      )
    }
    render(<Fixture />)
    expect(screen.queryByRole('heading', { name: 'private' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(screen.getByRole('heading', { name: 'private' })).not.toBeNull()
    const editorPreview = screen.getByRole('region', { name: 'Markdown Preview' })
    expect(editorPreview.querySelector('[aria-label="Scrollable Markdown table"]')).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Open Mermaid diagram preview' })).toBeNull()
    expect(screen.queryByRole('img', { name: 'Mermaid diagram' })).toBeNull()
    expect(editorPreview.querySelector('pre > code.language-mermaid')?.textContent).toContain(
      'flowchart LR'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.queryByRole('heading', { name: 'private' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(screen.getByRole('heading', { name: 'private' })).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Conceal' }))
    expect(screen.queryByRole('heading', { name: 'private' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  } finally {
    owner.dispose()
  }
})

it('records a boundary failure for the current revision and permits recovery after editing', async () => {
  rendererFault.attempts = 0
  const owner = new EditorEntryReadOwner({
    read: async () => ({
      kind: 'content',
      text: '# controlled failure',
      version: 1,
      bytes: new TextEncoder().encode('# controlled failure'),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  const silence = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const preview = owner.attachPreview(
      () => true,
      () => 0
    )!
    const Fixture = () => {
      const [, refresh] = useReducer(n => n + 1, 0)
      return (
        <>
          <button
            onClick={() => {
              preview.activate()
              refresh()
            }}
          >
            Preview
          </button>
          <button
            onClick={() => {
              owner
                .attachInput(
                  () => true,
                  () => 0
                )!
                .accept(0, '# recovered')
              refresh()
            }}
          >
            Change
          </button>
          <EditorMarkdownPreview preview={preview} onChange={refresh} />
        </>
      )
    }
    render(<Fixture />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
    const attempts = rendererFault.attempts
    expect(attempts).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.queryByRole('status')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(screen.getByRole('status').textContent).toBe('Could not display Markdown.')
    expect(rendererFault.attempts).toBe(attempts)
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(screen.queryByRole('status')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(screen.getByRole('heading', { name: 'recovered' })).not.toBeNull()
  } finally {
    silence.mockRestore()
    owner.dispose()
  }
})

it('rejects an Edit callback from an already concealed presentation before rerender', async () => {
  const owner = new EditorEntryReadOwner({
    read: async () => ({
      kind: 'content',
      text: '# private',
      version: 1,
      bytes: new TextEncoder().encode('# private'),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    }),
    isCurrent: () => true,
    canRead: () => true,
    canExpose: () => true,
    accepts: () => true,
    onSessionExpired: () => {},
  })
  try {
    owner.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const preview = owner.attachPreview(
      () => true,
      () => 0
    )!
    expect(preview.activate()).toBe('started')
    const changed = vi.fn()
    render(<EditorMarkdownPreview preview={preview} onChange={changed} />)
    const oldButton = screen.getByRole('button', { name: 'Edit' })
    owner.conceal()
    fireEvent.click(oldButton)
    expect(changed).not.toHaveBeenCalled()
    expect(preview.project()).toEqual({ kind: 'concealed' })
  } finally {
    owner.dispose()
  }
})

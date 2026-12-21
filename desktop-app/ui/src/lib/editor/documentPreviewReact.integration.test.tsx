// @vitest-environment jsdom
import { useCallback, useLayoutEffect, useReducer, useState, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { EditorMarkdownPreview } from '../../components/EditorMarkdownPreview'
import { EditorDocumentOwner } from './documentOwner'

afterEach(cleanup)

it('removes the controlled Preview DOM before an actual document-owner purge returns', async () => {
  const owner = new EditorDocumentOwner()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  const workspace = owner.getWorkspace()!
  const id = workspace.workspace.identity.workspaceIncarnation
  const admitted = owner.admitReadEntry(
    id,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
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
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  try {
    const reader = admitted.entry.value.reader
    reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const preview = reader.attachPreview(
      () => true,
      () => 0
    )!
    const Host = () => {
      const [, refresh] = useReducer(n => n + 1, 0)
      const subscribe = useCallback(
        (notify: () => void) => owner.subscribe(() => flushSync(notify)),
        []
      )
      useSyncExternalStore(subscribe, owner.getSnapshot, owner.getSnapshot)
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
          <EditorMarkdownPreview preview={preview} onChange={refresh} />
        </>
      )
    }
    render(<Host />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(screen.getByRole('heading', { name: 'private' })).not.toBeNull()
    const input = reader.attachInput(
      () => true,
      () => 0
    )!
    expect(input.accept(0, '# changed')).toBe(true)
    expect(screen.queryByRole('heading', { name: 'private' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'changed' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(screen.getByRole('heading', { name: 'changed' })).not.toBeNull()
    const edit = screen.getByRole('button', { name: 'Edit' })
    edit.focus()
    expect(document.activeElement).toBe(edit)
    owner.purgeReadEntries(id)
    expect(screen.queryByRole('heading', { name: 'changed' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(document.activeElement).not.toBe(edit)
    expect(reader.view()).toEqual({ kind: 'concealed' })
  } finally {
    cleanup()
    owner.destroy()
  }
})

it('characterizes a purge inside a React layout effect separately from the external purge', async () => {
  const owner = new EditorDocumentOwner()
  owner.publish(
    {
      authenticated: true,
      me: { id: 'member' },
      sessionGeneration: 1,
      sandboxUiSessionEpoch: 1,
      editorService: {
        environmentKey: 'dev',
        restRouteBase: 'https://service.example.test',
        configuredRpcOrigin: null,
      },
    } as never,
    owner.capture()
  )
  const workspace = owner.getWorkspace()!
  const id = workspace.workspace.identity.workspaceIncarnation
  const admitted = owner.admitReadEntry(
    id,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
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
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected admission')
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const reader = admitted.entry.value.reader
    reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    const preview = reader.attachPreview(
      () => true,
      () => 0
    )!
    let presentWhenPurgeReturned: boolean | null = null
    const Trigger = () => {
      useLayoutEffect(() => {
        owner.purgeReadEntries(id)
        presentWhenPurgeReturned = Boolean(screen.queryByRole('heading', { name: 'private' }))
      }, [])
      return null
    }
    const Host = () => {
      const [trigger, setTrigger] = useState(false)
      const [, refresh] = useReducer(n => n + 1, 0)
      const subscribe = useCallback(
        (notify: () => void) => owner.subscribe(() => flushSync(notify)),
        []
      )
      useSyncExternalStore(subscribe, owner.getSnapshot, owner.getSnapshot)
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
          <button onClick={() => setTrigger(true)}>Purge during commit</button>
          <EditorMarkdownPreview preview={preview} onChange={refresh} />
          {trigger && <Trigger />}
        </>
      )
    }
    render(<Host />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(screen.getByRole('heading', { name: 'private' })).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Purge during commit' }))
    expect(presentWhenPurgeReturned).toBe(true)
    expect(screen.queryByRole('heading', { name: 'private' })).toBeNull()
    expect(errors.mock.calls.some(args => String(args[0]).includes('flushSync'))).toBe(true)
  } finally {
    cleanup()
    owner.destroy()
    errors.mockRestore()
  }
})

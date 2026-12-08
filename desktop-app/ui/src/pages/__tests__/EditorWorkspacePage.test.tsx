// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { installEditorCloseGuard } from '@lib/editor/closeGuard'
import { EditorDocumentOwner } from '@lib/editor/documentOwner'
import type { DocumentEditorEntry } from '@lib/editor/documentOwner'
import { EditorPresentationMount } from '@lib/editor/presentationMount'
import type { EditorEntry } from '@lib/editor/registry.types'
import { EditorWorkspacePage } from '../EditorWorkspacePage'

const commandLoader = vi.hoisted(() => ({ load: null as (() => Promise<unknown>) | null }))
vi.mock('@lib/editor/markdownCommands', () => ({
  loadMarkdownCommands: () =>
    commandLoader.load?.() ?? import('../../lib/editor/markdownCommandsCatalog'),
}))

afterEach(cleanup)

it('keeps native composition as a close obligation after write denial until compositionend', async () => {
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
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'base',
        version: 1,
        bytes: new TextEncoder().encode('base'),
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
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  const reader = entry.value.reader
  let removeGuard: (() => void) | undefined
  try {
    await act(async () => {
      reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    render(
      <EditorWorkspacePage
        entry={entry}
        name="note.md"
        isCurrent={() => true}
        subscribe={owner.subscribe}
        snapshot={owner.getSnapshot}
        eligibilityRevision={() => 0}
        save={vi.fn()}
        retry={vi.fn()}
        resolveConflict={vi.fn()}
      />
    )
    const input = (await screen.findByRole('textbox', {
      name: 'Edit note.md',
    })) as HTMLTextAreaElement
    input.setSelectionRange(1, 3)
    fireEvent.compositionStart(input, { data: 'x' })
    input.value = 'bXse'
    removeGuard = installEditorCloseGuard(window, owner)
    const beforeCommitClose = new Event('beforeunload', { cancelable: true })
    act(() => {
      reader.restrictWrite()
      window.dispatchEvent(beforeCommitClose)
    })
    expect(beforeCommitClose.defaultPrevented).toBe(true)
    await waitFor(() => expect(input.value).toBe('base'))
    expect(reader.hasUnresolvedText()).toBe(true)
    expect(reader.captureComposition()).not.toBeNull()
    const close = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(close)
    expect(close.defaultPrevented).toBe(true)
    fireEvent.compositionEnd(input, { data: 'x' })
    expect(reader.captureComposition()).toBeNull()
    expect(reader.hasUnresolvedText()).toBe(false)
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'base' })
    expect(input.value).toBe('base')
    expect(input.selectionStart).toBe(1)
    expect(input.selectionEnd).toBe(3)
  } finally {
    removeGuard?.()
    cleanup()
    owner.destroy()
  }
})

it('edits source through the Markdown editor, previews the accepted draft, and conceals it on purge', async () => {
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
  const workspaceId = workspace.workspace.identity.workspaceIncarnation
  const admitted = owner.admitReadEntry(
    workspaceId,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: '# original',
        version: 4,
        bytes: new TextEncoder().encode('# original'),
        codec: { bom: false, newline: 'lf' },
        resource: { drive: 'main', resourceId: 'resource', name: 'notes.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  const reader = entry.value.reader
  try {
    await act(async () => {
      reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    const save = vi.fn()
    const retry = vi.fn()
    const resolveConflict = vi.fn()
    render(
      <EditorWorkspacePage
        entry={entry}
        name="notes.md"
        isCurrent={() => true}
        subscribe={owner.subscribe}
        snapshot={owner.getSnapshot}
        eligibilityRevision={() => 0}
        save={save}
        retry={retry}
        resolveConflict={resolveConflict}
      />
    )

    const input = (await screen.findByRole('textbox', {
      name: 'Edit notes.md',
    })) as HTMLTextAreaElement
    fireEvent.compositionStart(input)
    expect(input.disabled).toBe(false)
    input.value = '# composed draft'
    expect(reader.view()).toMatchObject({ kind: 'visible', text: '# original' })
    fireEvent.compositionEnd(input, { data: 'draft' })
    await waitFor(() =>
      expect(reader.view()).toMatchObject({ kind: 'visible', text: '# composed draft' })
    )
    fireEvent.change(input, { target: { value: '# accepted draft' } })
    await waitFor(() =>
      expect(reader.view()).toMatchObject({ kind: 'visible', text: '# accepted draft' })
    )
    input.setSelectionRange(2, 10)
    fireEvent.click(screen.getByRole('button', { name: 'Bold' }))
    await waitFor(() =>
      expect(reader.view()).toMatchObject({ kind: 'visible', text: '# **accepted** draft' })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByRole('heading', { name: 'accepted draft' })).toBeTruthy()
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(
        false
      )
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(save).toHaveBeenCalledOnce()

    fireEvent.keyDown(screen.getByRole('button', { name: 'Save' }), {
      key: 's',
      ...(navigator.platform.toLowerCase().includes('mac') ? { metaKey: true } : { ctrlKey: true }),
    })
    expect(save).toHaveBeenCalledTimes(2)

    act(() => owner.purgeReadEntries(workspaceId))
    expect(screen.queryByRole('heading', { name: 'accepted draft' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'Edit notes.md' })).toBeNull()
    expect(reader.view()).toEqual({ kind: 'concealed' })
  } finally {
    cleanup()
    owner.destroy()
  }
})

it('retains accepted text, disables ordinary editing and exposes an explicit recovery Save after write denial', async () => {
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
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'base',
        version: 1,
        bytes: new TextEncoder().encode('base'),
        codec: { bom: false, newline: 'lf' },
        resource: { drive: 'main', resourceId: 'resource', name: 'note.txt' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  const save = vi.fn()
  try {
    await act(async () => {
      entry.value.reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    render(
      <EditorWorkspacePage
        entry={entry}
        name="note.md"
        isCurrent={() => true}
        subscribe={owner.subscribe}
        snapshot={owner.getSnapshot}
        eligibilityRevision={() => 0}
        save={save}
        retry={vi.fn()}
        resolveConflict={vi.fn()}
      />
    )
    const input = (await screen.findByRole('textbox', {
      name: 'Edit note.md',
    })) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'accepted work' } })
    await waitFor(() =>
      expect(entry.value.reader.view()).toMatchObject({ text: 'accepted work', revision: 1 })
    )
    act(() => {
      expect(entry.value.reader.restrictWrite()).toBe(true)
    })
    await waitFor(() => expect(input.disabled).toBe(true))
    expect(entry.value.reader.view()).toMatchObject({
      kind: 'visible',
      text: 'accepted work',
      revision: 1,
    })
    expect((screen.getByRole('button', { name: 'Bold' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    const recovery = screen.getByRole('button', {
      name: 'Attempt Save (may modify file)',
    }) as HTMLButtonElement
    expect(recovery.disabled).toBe(false)
    fireEvent.keyDown(input, { key: 's', ctrlKey: true })
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(recovery)
    expect(save).toHaveBeenCalledWith('recovery')
  } finally {
    cleanup()
    owner.destroy()
  }
})

it('restores a same-turn rejected textarea mutation before recovery can re-enable input', async () => {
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
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'accepted',
        version: 1,
        bytes: new TextEncoder().encode('accepted'),
        codec: { bom: false, newline: 'lf' },
        resource: { drive: 'main', resourceId: 'resource', name: 'note.txt' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  const reader = entry.value.reader
  try {
    await act(async () => {
      reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    render(
      <EditorWorkspacePage
        entry={entry}
        name="note.txt"
        isCurrent={() => true}
        subscribe={owner.subscribe}
        snapshot={owner.getSnapshot}
        eligibilityRevision={() => 0}
        save={vi.fn()}
        retry={vi.fn()}
        resolveConflict={vi.fn()}
      />
    )
    const input = (await screen.findByRole('textbox', {
      name: 'Edit note.txt',
    })) as HTMLTextAreaElement
    input.setSelectionRange(3, 3)
    fireEvent.select(input)
    act(() => {
      expect(reader.restrictWrite()).toBe(true)
      input.value = 'accepted rejected'
      input.setSelectionRange(17, 17)
      ;(
        input as HTMLTextAreaElement & { _valueTracker?: { setValue(value: string): void } }
      )._valueTracker?.setValue('accepted')
      fireEvent.change(input)
      expect(input.value).toBe('accepted')
      expect([input.selectionStart, input.selectionEnd]).toEqual([3, 3])
      expect(reader.view()).toMatchObject({ kind: 'visible', text: 'accepted', revision: 0 })
    })
    await act(async () => {
      reader.startSave({
        intent: 'recovery',
        budgetMs: 5000,
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        send: async () => ({ kind: 'saved', version: 2, authorityTupleCurrent: true }),
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(input.disabled).toBe(false))
    fireEvent.change(input, { target: { value: 'accepted next' } })
    await waitFor(() =>
      expect(reader.view()).toMatchObject({ kind: 'visible', text: 'accepted next', revision: 1 })
    )
    expect(reader.view()).not.toMatchObject({ text: 'accepted rejected next' })
  } finally {
    cleanup()
    owner.destroy()
  }
})

it('keeps a concealed composition inert after fresh proof until deliberate abandonment', async () => {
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
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'base',
        version: 1,
        bytes: new TextEncoder().encode('base'),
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
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  const reader = entry.value.reader
  try {
    await act(async () => {
      reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    const props = {
      entry,
      name: 'note.md',
      isCurrent: () => true,
      subscribe: owner.subscribe,
      snapshot: owner.getSnapshot,
      eligibilityRevision: () => 0,
      save: vi.fn(),
      retry: vi.fn(),
      resolveConflict: vi.fn(),
    }
    const rendered = render(<EditorWorkspacePage {...props} />)
    const textarea = (await screen.findByRole('textbox', {
      name: 'Edit note.md',
    })) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'accepted draft' } })
    await waitFor(() =>
      expect(reader.view()).toMatchObject({ text: 'accepted draft', revision: 1 })
    )
    textarea.setSelectionRange(3, 8, 'backward')
    fireEvent.select(textarea)
    fireEvent.compositionStart(textarea)
    textarea.value = 'accepted draft 漢'
    act(() => reader.conceal())
    expect(reader.captureComposition()).not.toBeNull()
    expect(reader.view()).toEqual({ kind: 'concealed' })
    await act(async () => {
      reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(reader.view()).toMatchObject({ kind: 'visible', text: 'accepted draft', revision: 1 })
    )
    const recoveredTextarea = (await screen.findByRole('textbox', {
      name: 'Edit note.md',
    })) as HTMLTextAreaElement
    expect(recoveredTextarea.disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Preview' }) as HTMLButtonElement).disabled).toBe(
      true
    )
    expect((screen.getByRole('button', { name: 'Bold' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(recoveredTextarea, { key: 'b', ctrlKey: true })
    fireEvent.change(recoveredTextarea, { target: { value: 'accepted draft stale' } })
    expect(reader.view()).toMatchObject({ text: 'accepted draft', revision: 1 })
    expect(reader.abandonVisibleComposition()).toBe(true)
    await waitFor(() => expect(recoveredTextarea.disabled).toBe(false))
    expect([
      recoveredTextarea.selectionStart,
      recoveredTextarea.selectionEnd,
      recoveredTextarea.selectionDirection,
    ]).toEqual([3, 8, 'backward'])
    fireEvent.change(recoveredTextarea, { target: { value: 'accepted draft after resolution' } })
    await waitFor(() =>
      expect(reader.view()).toMatchObject({ text: 'accepted draft after resolution', revision: 2 })
    )
    rendered.unmount()
  } finally {
    cleanup()
    owner.destroy()
  }
})

it.each([false, true])(
  'preserves the entry-owned composition and selection across presentation-root unmount and remount (write restricted=%s)',
  async writeRestricted => {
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
    const admitted = owner.admitReadEntry(
      workspace.workspace.identity.workspaceIncarnation,
      workspace.registry.begin()!,
      { drive: 'main', resourceId: 'resource' },
      () => true,
      {
        read: async () => ({
          kind: 'content',
          text: 'base',
          version: 1,
          bytes: new TextEncoder().encode('base'),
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
    if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
    const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
    const reader = entry.value.reader
    const mount = new EditorPresentationMount()
    const host = document.createElement('div')
    document.body.append(host)
    let current = false
    const props = {
      entry,
      name: 'note.md',
      isCurrent: () => current,
      subscribe: owner.subscribe,
      snapshot: owner.getSnapshot,
      eligibilityRevision: () => 0,
      save: vi.fn(),
      retry: vi.fn(),
      resolveConflict: vi.fn(),
    }
    const present = () => {
      current = true
      act(() =>
        expect(
          mount.present(host, <EditorWorkspacePage {...props} />, () => current, owner.subscribe)
        ).toBe(true)
      )
    }
    try {
      await act(async () => {
        reader.start()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      present()
      const textarea = (await screen.findByRole('textbox', {
        name: 'Edit note.md',
      })) as HTMLTextAreaElement
      fireEvent.change(textarea, { target: { value: 'accepted draft' } })
      await waitFor(() =>
        expect(reader.view()).toMatchObject({ text: 'accepted draft', revision: 1 })
      )
      textarea.setSelectionRange(3, 8, 'backward')
      fireEvent.select(textarea)
      fireEvent.compositionStart(textarea)
      textarea.value = 'accepted draft 漢'
      if (writeRestricted) act(() => reader.restrictWrite())
      const token = reader.captureComposition()
      expect(token).not.toBeNull()

      const oldMount = mount.currentToken()!
      act(() => {
        current = false
        expect(mount.conceal(oldMount)).toBe(true)
      })
      fireEvent.compositionEnd(textarea, { data: '漢' })
      await act(async () => {
        await Promise.resolve()
      })
      expect(reader.captureComposition()).toBe(token)

      present()
      const recoveredTextarea = (await screen.findByRole('textbox', {
        name: 'Edit note.md',
      })) as HTMLTextAreaElement
      expect(recoveredTextarea.disabled).toBe(true)
      expect(recoveredTextarea.value).toBe('accepted draft')
      expect(reader.abandonVisibleComposition()).toBe(true)
      await waitFor(() => expect(recoveredTextarea.disabled).toBe(writeRestricted))
      expect([
        recoveredTextarea.selectionStart,
        recoveredTextarea.selectionEnd,
        recoveredTextarea.selectionDirection,
      ]).toEqual([3, 8, 'backward'])
      act(() => {
        current = false
        expect(mount.conceal(mount.currentToken()!)).toBe(true)
      })
    } finally {
      const token = mount.currentToken()
      if (token) mount.conceal(token)
      await act(async () => {
        await Promise.resolve()
      })
      cleanup()
      host.remove()
      owner.destroy()
    }
  }
)

it('keeps a composition hold when a callback-capable visibility check changes the active presentation', async () => {
  let current = true
  let switchDuringVisibilityCheck = false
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
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'base',
        version: 1,
        bytes: new TextEncoder().encode('base'),
        codec: { bom: false, newline: 'lf' },
        resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
      }),
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => {
        if (switchDuringVisibilityCheck) {
          switchDuringVisibilityCheck = false
          current = false
        }
        return true
      },
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  const reader = entry.value.reader
  try {
    await act(async () => {
      reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    render(
      <EditorWorkspacePage
        entry={entry}
        name="note.md"
        isCurrent={() => current}
        subscribe={owner.subscribe}
        snapshot={owner.getSnapshot}
        eligibilityRevision={() => 0}
        save={vi.fn()}
        retry={vi.fn()}
        resolveConflict={vi.fn()}
      />
    )
    const textarea = (await screen.findByRole('textbox', {
      name: 'Edit note.md',
    })) as HTMLTextAreaElement
    fireEvent.compositionStart(textarea)
    const token = reader.captureComposition()
    expect(token).not.toBeNull()
    act(() => reader.restrictWrite())
    switchDuringVisibilityCheck = true
    fireEvent.compositionEnd(textarea, { data: 'x' })
    expect(current).toBe(false)
    expect(reader.captureComposition()).toBe(token)
    current = true
    expect(reader.abandonVisibleComposition()).toBe(true)
  } finally {
    cleanup()
    owner.destroy()
  }
})

it('restores accepted native text and selection when write denial fences an active composition', async () => {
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
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'accepted draft',
        version: 1,
        bytes: new TextEncoder().encode('accepted draft'),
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
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  const reader = entry.value.reader
  try {
    await act(async () => {
      reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    render(
      <EditorWorkspacePage
        entry={entry}
        name="note.md"
        isCurrent={() => true}
        subscribe={owner.subscribe}
        snapshot={owner.getSnapshot}
        eligibilityRevision={() => 0}
        save={vi.fn()}
        retry={vi.fn()}
        resolveConflict={vi.fn()}
      />
    )
    const textarea = (await screen.findByRole('textbox', {
      name: 'Edit note.md',
    })) as HTMLTextAreaElement
    textarea.setSelectionRange(2, 8, 'backward')
    fireEvent.compositionStart(textarea)
    textarea.value = 'accepted 漢 draft'
    fireEvent.change(textarea)
    expect(reader.view()).toMatchObject({ text: 'accepted draft', revision: 0 })
    act(() => {
      expect(reader.restrictWrite()).toBe(true)
    })
    await waitFor(() => expect(textarea.value).toBe('accepted draft'))
    expect([textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection]).toEqual([
      2,
      8,
      'backward',
    ])
    fireEvent.compositionEnd(textarea, { data: '漢' })
    await act(async () => {
      reader.startSave({
        intent: 'recovery',
        budgetMs: 5000,
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        send: async () => ({ kind: 'saved', version: 2, authorityTupleCurrent: true }),
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(
        (screen.getByRole('textbox', { name: 'Edit note.md' }) as HTMLTextAreaElement).disabled
      ).toBe(false)
    )
    expect(textarea.value).toBe('accepted draft')
    expect(reader.view()).toMatchObject({ text: 'accepted draft', revision: 0, verifiedFloor: 2 })
    textarea.setSelectionRange(2, 8, 'backward')
    fireEvent.compositionStart(textarea)
    textarea.value = 'accepted 漢 draft'
    act(() => {
      reader.restrictWrite()
      fireEvent.compositionEnd(textarea, { data: '漢' })
      expect(textarea.value).toBe('accepted draft')
      expect([textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection]).toEqual(
        [2, 8, 'backward']
      )
      expect(reader.captureComposition()).toBeNull()
      expect(reader.view()).toMatchObject({ text: 'accepted draft', revision: 0 })
    })
  } finally {
    cleanup()
    owner.destroy()
  }
})

it('restores accepted text when Chromium reports a canceled selected-text composition', async () => {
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
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'base',
        version: 1,
        bytes: new TextEncoder().encode('base'),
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
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  try {
    await act(async () => {
      entry.value.reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    render(
      <EditorWorkspacePage
        entry={entry}
        name="note.md"
        isCurrent={() => true}
        subscribe={owner.subscribe}
        snapshot={owner.getSnapshot}
        eligibilityRevision={() => 0}
        save={vi.fn()}
        retry={vi.fn()}
        resolveConflict={vi.fn()}
      />
    )
    const input = (await screen.findByRole('textbox', {
      name: 'Edit note.md',
    })) as HTMLTextAreaElement
    input.setSelectionRange(1, 3)
    fireEvent.compositionStart(input, { data: 'as' })
    input.value = 'be'
    fireEvent.compositionEnd(input, { data: '' })
    expect(entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'base' })
    expect(input.value).toBe('base')
  } finally {
    cleanup()
    owner.destroy()
  }
})

it('shows the exact current server content before offering Continue or Reload after CAS conflict', async () => {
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
  const read = vi
    .fn()
    .mockResolvedValueOnce({
      kind: 'content',
      text: 'base',
      version: 1,
      bytes: new TextEncoder().encode('base'),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    })
    .mockResolvedValueOnce({
      kind: 'content',
      text: 'new server version',
      version: 2,
      bytes: new TextEncoder().encode('new server version'),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    })
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read,
      isCurrent: () => true,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected entry')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  try {
    await act(async () => {
      entry.value.reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    const resolveConflict = vi.fn(() => {
      const receipt = entry.value.reader.captureConflictDecision(() => 0)
      if (receipt) entry.value.reader.continueObserved(receipt, () => true)
    })
    const save = vi.fn()
    render(
      <EditorWorkspacePage
        entry={entry}
        name="note.md"
        isCurrent={() => true}
        subscribe={owner.subscribe}
        snapshot={owner.getSnapshot}
        eligibilityRevision={() => 0}
        save={save}
        retry={vi.fn()}
        resolveConflict={resolveConflict}
      />
    )
    const input = (await screen.findByRole('textbox', {
      name: 'Edit note.md',
    })) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'my local draft' } })
    await waitFor(() =>
      expect(entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'my local draft' })
    )
    entry.value.reader.startSave({
      budgetMs: 5000,
      canSave: () => true,
      eligibilityRevision: () => 0,
      canAttribute: () => true,
      attributionRevision: () => 0,
      send: async () => ({ kind: 'conflict' }),
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(entry.value.reader.saveResult()).toEqual({ kind: 'conflict' })
    const conflictInput = screen.getByRole('textbox', {
      name: 'Edit note.md',
    }) as HTMLTextAreaElement
    fireEvent.compositionStart(conflictInput)
    conflictInput.value = 'my local draft plus preedit'
    await act(async () => {
      entry.value.reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.queryByRole('dialog', { name: 'Resolve file change' })).toBeNull()
    fireEvent.compositionEnd(conflictInput, { data: ' preedit' })
    await waitFor(() =>
      expect(entry.value.reader.view()).toMatchObject({ text: 'my local draft plus preedit' })
    )
    expect(entry.value.reader.conflictObservation()).toEqual({
      text: 'new server version',
      version: 2,
    })
    expect(await screen.findByRole('dialog', { name: 'Resolve file change' })).toBeTruthy()
    expect(conflictInput.disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByLabelText('Current server content').textContent).toBe('new server version')
    expect(screen.getByRole('button', { name: 'Continue editing' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Continue editing' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Resolve file change' })).toBeNull()
    )
    expect(screen.queryByRole('dialog', { name: 'Resolve file change' })).toBeNull()
    expect(resolveConflict).toHaveBeenCalledOnce()
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(save).toHaveBeenCalledOnce()
  } finally {
    cleanup()
    owner.destroy()
  }
})

it('keeps a clean conflict decision in the document close guard until it is dismissed', async () => {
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
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'base',
        version: 1,
        bytes: new TextEncoder().encode('base'),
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
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  const reader = entry.value.reader
  let removeGuard: (() => void) | undefined
  try {
    await act(async () => {
      reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    render(
      <EditorWorkspacePage
        entry={entry}
        name="note.md"
        isCurrent={() => true}
        subscribe={owner.subscribe}
        snapshot={owner.getSnapshot}
        eligibilityRevision={() => 0}
        save={vi.fn()}
        retry={vi.fn()}
        resolveConflict={vi.fn()}
      />
    )
    expect(reader.restrictWrite()).toBe(true)
    await act(async () => {
      reader.startSave({
        intent: 'recovery',
        budgetMs: 5000,
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        send: async () => ({ kind: 'conflict' }),
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(await screen.findByRole('dialog', { name: 'Resolve file change' })).toBeTruthy()
    expect(reader.discardVisibleDraft()).toBe(true)
    await waitFor(() => expect(reader.view()).toMatchObject({ kind: 'visible', text: 'base' }))
    await waitFor(() => expect(reader.hasUnresolvedText()).toBe(true))
    removeGuard = installEditorCloseGuard(window, owner)
    const whileOpen = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(whileOpen)
    expect(whileOpen.defaultPrevented).toBe(true)
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Resolve file change' }), {
      key: 'Escape',
    })
    await waitFor(() => expect(reader.hasUnresolvedText()).toBe(false))
    expect(screen.queryByRole('dialog', { name: 'Resolve file change' })).toBeNull()
    const afterDismissal = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(afterDismissal)
    expect(afterDismissal.defaultPrevented).toBe(false)
  } finally {
    removeGuard?.()
    cleanup()
    owner.destroy()
  }
})

it('rejects delayed formatting after a canceled composition returns to the same native projection', async () => {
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
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read: async () => ({
        kind: 'content',
        text: 'base',
        version: 1,
        bytes: new TextEncoder().encode('base'),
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
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  let release!: (module: typeof import('../../lib/editor/markdownCommandsCatalog')) => void
  const pendingModule = new Promise<typeof import('../../lib/editor/markdownCommandsCatalog')>(
    resolve => {
      release = resolve
    }
  )
  commandLoader.load = () => pendingModule
  try {
    await act(async () => {
      entry.value.reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    render(
      <EditorWorkspacePage
        entry={entry}
        name="note.md"
        isCurrent={() => true}
        subscribe={owner.subscribe}
        snapshot={owner.getSnapshot}
        eligibilityRevision={() => 0}
        save={vi.fn()}
        retry={vi.fn()}
        resolveConflict={vi.fn()}
      />
    )
    const input = (await screen.findByRole('textbox', {
      name: 'Edit note.md',
    })) as HTMLTextAreaElement
    input.setSelectionRange(0, 4)
    fireEvent.click(screen.getByRole('button', { name: 'Bold' }))
    fireEvent.compositionStart(input)
    input.value = 'be'
    fireEvent.compositionEnd(input, { data: '' })
    expect(input.value).toBe('base')
    expect(entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'base', revision: 0 })
    release(await import('../../lib/editor/markdownCommandsCatalog'))
    await act(async () => {
      await pendingModule
    })
    expect(entry.value.reader.view()).toMatchObject({ kind: 'visible', text: 'base', revision: 0 })
    expect(input.value).toBe('base')
  } finally {
    commandLoader.load = null
    cleanup()
    owner.destroy()
  }
})

// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { installEditorCloseGuard } from '@lib/editor/closeGuard'
import { EditorDocumentOwner } from '@lib/editor/documentOwner'
import type { DocumentEditorEntry } from '@lib/editor/documentOwner'
import { EditorPresentationMount } from '@lib/editor/presentationMount'
import type { EditorEntry } from '@lib/editor/registry.types'
import type { EditorSaveResult } from '../../../../src/gfs/editorOutcome'
import type { EditorReadResult } from '../../../../src/gfs/editorOutcome.js'
import { cleanupNativeCommitTestHarness } from '../../../../testSupport/appService.nativeCommitTestHarness.js'
import { createEditorProducerComposition } from '../../../../testSupport/editorProducerComposition.js'
import { EditorWorkspacePage } from '../EditorWorkspacePage'

const commandLoader = vi.hoisted(() => ({
  load: null as (() => Promise<unknown>) | null,
}))
vi.mock('@lib/editor/markdownCommands', () => ({
  loadMarkdownCommands: () =>
    commandLoader.load?.() ?? import('../../lib/editor/markdownCommandsCatalog'),
}))

afterEach(cleanup)

async function mountConflictPage(answer: EditorSaveResult = { kind: 'conflict' }) {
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
  const entryOwnership = { current: true }
  const read = vi
    .fn()
    .mockResolvedValueOnce({
      kind: 'content',
      text: 'base',
      version: 1,
      bytes: new TextEncoder().encode('base'),
      codec: { bom: false, newline: 'lf' },
      resource: {
        drive: 'main',
        resourceId: 'resource',
        name: 'note.md',
      } as never,
    })
    .mockResolvedValueOnce({
      kind: 'content',
      text: 'server version 2',
      version: 2,
      bytes: new TextEncoder().encode('server version 2'),
      codec: { bom: false, newline: 'lf' },
      resource: {
        drive: 'main',
        resourceId: 'resource',
        name: 'note.md',
      } as never,
    })
    .mockResolvedValueOnce({
      kind: 'content',
      text: 'server version 3',
      version: 3,
      bytes: new TextEncoder().encode('server version 3'),
      codec: { bom: false, newline: 'lf' },
      resource: {
        drive: 'main',
        resourceId: 'resource',
        name: 'note.md',
      } as never,
    })
  const admitted = owner.admitReadEntry(
    workspace.workspace.identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId: 'resource' },
    () => true,
    {
      read,
      isCurrent: () => entryOwnership.current,
      canRead: () => true,
      canExpose: () => true,
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  const reader = entry.value.reader
  let notificationsEnabled = true
  const subscribe = (listener: () => void) =>
    owner.subscribe(() => {
      if (notificationsEnabled) listener()
    })
  const authority = { revision: 0 }
  const eligibilityRevision = () => authority.revision
  const save = vi.fn()
  const retry = vi.fn(() => reader.startReload())
  const resolveConflict = (receipt: object) =>
    reader.continueObserved(receipt, () => entryOwnership.current)
  const captureDecision = vi.spyOn(reader, 'captureConflictDecision')
  const attachInput = vi.spyOn(reader, 'attachInput')
  const props = {
    entry,
    name: 'note.md',
    isCurrent: () => entryOwnership.current,
    subscribe,
    snapshot: owner.getSnapshot,
    hasCloseDecisionHold: owner.hasCloseDecisionHold,
    eligibilityRevision,
    save,
    retry,
    resolveConflict,
  }
  await act(async () => {
    reader.start()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
  const rendered = render(<EditorWorkspacePage {...props} />)
  const input = (await screen.findByRole('textbox', {
    name: 'Edit note.md',
  })) as HTMLTextAreaElement
  fireEvent.change(input, { target: { value: 'local draft' } })
  await waitFor(() => expect(reader.view()).toMatchObject({ text: 'local draft', revision: 1 }))
  await act(async () => {
    reader.startSave({
      budgetMs: 5000,
      canSave: () => true,
      eligibilityRevision,
      canAttribute: () => true,
      attributionRevision: () => 0,
      send: async () => answer,
    })
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(reader.saveResult()).toEqual(answer)
  if (answer.kind === 'conflict') {
    await act(async () => {
      reader.startReload()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(reader.conflictObservation()).toEqual({
        text: 'server version 2',
        version: 2,
      })
    )
  }
  return {
    owner,
    reader,
    entryOwnership,
    inputOwner: attachInput.mock.results.at(-1)?.value ?? null,
    authority,
    captureDecision,
    rendered,
    props,
    save,
    setNotificationsEnabled: (enabled: boolean) => {
      notificationsEnabled = enabled
    },
    dispose: () => {
      cleanup()
      owner.destroy()
    },
  }
}

it.each<[string, EditorSaveResult, RegExp]>([
  [
    'was refused for an unconfirmed session',
    { kind: 'refused', reason: 'session_unconfirmed' },
    /could not confirm your session.*draft is still available.*Try saving again/,
  ],
  [
    'was not sent for one',
    { kind: 'no_launch', reason: 'session_unconfirmed' },
    /could not confirm your session.*draft is still available.*Try saving again/,
  ],
  ['was denied', { kind: 'refused' }, /^The server denied this Save\. Your draft/],
  ['could not start', { kind: 'no_launch' }, /^Save could not be started\.$/],
])('says why a save %s, and keeps the draft', async (_why, answer, message) => {
  const page = await mountConflictPage(answer)
  try {
    expect(await screen.findByText(message)).toBeTruthy()
    const input = screen.getByRole('textbox', { name: 'Edit note.md' }) as HTMLTextAreaElement
    expect(input.value).toBe('local draft')
  } finally {
    page.dispose()
  }
})

it('keeps the receiptless 412 modal visible and waits for explicit Fetch before reading', async () => {
  const resourceId = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
  // The 412 and both reads come from Main through IPC and preload, with GFS
  // producer responses over one controlled storage row.
  const composition = await createEditorProducerComposition({
    resourceId,
    name: 'note.md',
    text: 'base',
  })
  const owner = new EditorDocumentOwner()
  owner.publish((await composition.session()) as never, owner.capture())
  const workspace = owner.getWorkspace()!
  const identity = workspace.workspace.identity
  let entryId = ''
  const read = vi.fn((budget: { remainingMs: number; wallCutoffMs: number }) =>
    composition.bridge.editorRead({
      workspace: identity,
      entryIncarnation: entryId,
      requestId: crypto.randomUUID(),
      drive: 'main',
      resourceId,
      uri: composition.uri,
      ...budget,
    })
  )
  const admitted = owner.admitReadEntry(
    identity.workspaceIncarnation,
    workspace.registry.begin()!,
    { drive: 'main', resourceId },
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
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  entryId = admitted.entry.id
  const reader = admitted.entry.value.reader
  const retry = vi.fn(() => reader.startReload())
  const closeHold = owner.holdCloseDecision(admitted.entry.workspaceId, admitted.entry.id)
  try {
    await act(async () => {
      reader.start()
    })
    await waitFor(() => expect(reader.view()).toMatchObject({ kind: 'visible', text: 'base' }))
    render(
      <EditorWorkspacePage
        entry={admitted.entry as EditorEntry<DocumentEditorEntry>}
        name="note.md"
        isCurrent={() => true}
        subscribe={owner.subscribe}
        snapshot={owner.getSnapshot}
        hasCloseDecisionHold={owner.hasCloseDecisionHold}
        eligibilityRevision={() => 0}
        save={vi.fn()}
        retry={retry}
        resolveConflict={vi.fn()}
      />
    )
    const input = await screen.findByRole('textbox', { name: 'Edit note.md' })
    fireEvent.change(input, { target: { value: 'local draft' } })
    await waitFor(() => expect(reader.hasUnresolvedText()).toBe(true))
    // Another client advances the file, so the stored version refuses this If-Match.
    composition.server.externalWrite('server version 2')
    await act(async () => {
      reader.startSave({
        budgetMs: 5000,
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        send: (snapshot, budget) =>
          composition.bridge.editorSave({
            workspace: identity,
            entryIncarnation: entryId,
            requestId: crypto.randomUUID(),
            drive: 'main',
            resourceId,
            ...budget,
            text: snapshot.text,
            codec: snapshot.codec,
            ifMatch: snapshot.ifMatch,
          }),
      })
    })

    await waitFor(() => expect(reader.saveResult()).toEqual({ kind: 'conflict' }))
    expect(composition.requests.filter(request => request.method === 'PUT')).toEqual([
      expect.objectContaining({ ifMatch: 1 }),
    ])
    expect(screen.queryByRole('dialog', { name: 'Resolve file change' })).toBeNull()
    expect(read).toHaveBeenCalledOnce()
    closeHold.release()
    const dialog = await screen.findByRole('dialog', { name: 'Resolve file change' })
    expect(
      within(dialog).getByText('Loading the current server version before you choose.')
    ).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Fetch current version' })).toBeTruthy()
    expect(read).toHaveBeenCalledOnce()
    expect(reader.conflictObservation()).toBeNull()
    expect(reader.hasConflictChoice()).toBe(false)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Fetch current version' }))
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(reader.conflictObservation()).toEqual({
        text: 'server version 2',
        version: 2,
      })
    )
    expect(reader.hasConflictChoice()).toBe(false)
    expect(retry).toHaveBeenCalledOnce()
  } finally {
    closeHold.release()
    cleanup()
    owner.destroy()
    vi.unstubAllGlobals()
    await cleanupNativeCommitTestHarness()
  }
})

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
        resource: {
          drive: 'main',
          resourceId: 'resource',
          name: 'note.md',
        } as never,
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
    removeGuard = installEditorCloseGuard(window, owner, () => () => undefined)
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
        resource: {
          drive: 'main',
          resourceId: 'resource',
          name: 'notes.md',
        } as never,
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
    const editHeader = screen.getByRole('heading', { name: 'notes.md' }).closest('header')!
    expect(
      within(editHeader)
        .getAllByRole('button')
        .map(button => button.textContent)
    ).toEqual(['Preview', 'Save'])
    const formatting = await screen.findByRole('group', { name: 'Markdown formatting' })
    expect(editHeader.nextElementSibling).toBe(formatting)
    expect(within(formatting).getAllByRole('button')).toHaveLength(20)
    expect(
      within(formatting).getByRole('button', { name: 'Bold' }).querySelector('svg')
    ).not.toBeNull()
    fireEvent.compositionStart(input)
    expect(input.disabled).toBe(false)
    input.value = '# composed draft'
    expect(reader.view()).toMatchObject({
      kind: 'visible',
      text: '# original',
    })
    fireEvent.compositionEnd(input, { data: 'draft' })
    await waitFor(() =>
      expect(reader.view()).toMatchObject({
        kind: 'visible',
        text: '# composed draft',
      })
    )
    fireEvent.change(input, { target: { value: '# accepted draft' } })
    await waitFor(() =>
      expect(reader.view()).toMatchObject({
        kind: 'visible',
        text: '# accepted draft',
      })
    )
    input.setSelectionRange(2, 10)
    fireEvent.click(screen.getByRole('button', { name: 'Bold' }))
    await waitFor(() =>
      expect(reader.view()).toMatchObject({
        kind: 'visible',
        text: '# **accepted** draft',
      })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByRole('heading', { name: 'accepted draft' })).toBeTruthy()
    const previewHeader = screen.getByRole('heading', { name: 'notes.md' }).closest('header')!
    expect(
      within(previewHeader)
        .getAllByRole('button')
        .map(button => button.textContent)
    ).toEqual(['Edit', 'Save'])
    expect(screen.getAllByRole('button', { name: 'Edit' })).toHaveLength(1)
    expect(screen.queryByRole('group', { name: 'Markdown formatting' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull()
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
        resource: {
          drive: 'main',
          resourceId: 'resource',
          name: 'note.txt',
        } as never,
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
      expect(entry.value.reader.view()).toMatchObject({
        text: 'accepted work',
        revision: 1,
      })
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
    expect((await screen.findByRole<HTMLButtonElement>('button', { name: 'Bold' })).disabled).toBe(
      true
    )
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
        resource: {
          drive: 'main',
          resourceId: 'resource',
          name: 'note.txt',
        } as never,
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
    const header = screen.getByRole('heading', { name: 'note.txt' }).closest('header')!
    expect(
      within(header)
        .getAllByRole('button')
        .map(button => button.textContent)
    ).toEqual(['Save'])
    expect(screen.queryByRole('group', { name: 'Markdown formatting' })).toBeNull()
    input.setSelectionRange(3, 3)
    fireEvent.select(input)
    act(() => {
      expect(reader.restrictWrite()).toBe(true)
      input.value = 'accepted rejected'
      input.setSelectionRange(17, 17)
      ;(
        input as HTMLTextAreaElement & {
          _valueTracker?: { setValue(value: string): void }
        }
      )._valueTracker?.setValue('accepted')
      fireEvent.change(input)
      expect(input.value).toBe('accepted')
      expect([input.selectionStart, input.selectionEnd]).toEqual([3, 3])
      expect(reader.view()).toMatchObject({
        kind: 'visible',
        text: 'accepted',
        revision: 0,
      })
    })
    await act(async () => {
      reader.startSave({
        intent: 'recovery',
        budgetMs: 5000,
        canSave: () => true,
        eligibilityRevision: () => 0,
        canAttribute: () => true,
        attributionRevision: () => 0,
        send: async () => ({
          kind: 'saved',
          version: 2,
          authorityTupleCurrent: true,
        }),
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(input.disabled).toBe(false))
    fireEvent.change(input, { target: { value: 'accepted next' } })
    await waitFor(() =>
      expect(reader.view()).toMatchObject({
        kind: 'visible',
        text: 'accepted next',
        revision: 1,
      })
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
        resource: {
          drive: 'main',
          resourceId: 'resource',
          name: 'note.md',
        } as never,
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
      expect(reader.view()).toMatchObject({
        text: 'accepted draft',
        revision: 1,
      })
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
      expect(reader.view()).toMatchObject({
        kind: 'visible',
        text: 'accepted draft',
        revision: 1,
      })
    )
    const recoveredTextarea = (await screen.findByRole('textbox', {
      name: 'Edit note.md',
    })) as HTMLTextAreaElement
    expect(recoveredTextarea.disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Preview' }) as HTMLButtonElement).disabled).toBe(
      true
    )
    expect((await screen.findByRole<HTMLButtonElement>('button', { name: 'Bold' })).disabled).toBe(
      true
    )
    fireEvent.keyDown(recoveredTextarea, { key: 'b', ctrlKey: true })
    fireEvent.change(recoveredTextarea, {
      target: { value: 'accepted draft stale' },
    })
    expect(reader.view()).toMatchObject({
      text: 'accepted draft',
      revision: 1,
    })
    expect(reader.abandonVisibleComposition()).toBe(true)
    await waitFor(() => expect(recoveredTextarea.disabled).toBe(false))
    expect([
      recoveredTextarea.selectionStart,
      recoveredTextarea.selectionEnd,
      recoveredTextarea.selectionDirection,
    ]).toEqual([3, 8, 'backward'])
    fireEvent.change(recoveredTextarea, {
      target: { value: 'accepted draft after resolution' },
    })
    await waitFor(() =>
      expect(reader.view()).toMatchObject({
        text: 'accepted draft after resolution',
        revision: 2,
      })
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
          resource: {
            drive: 'main',
            resourceId: 'resource',
            name: 'note.md',
          } as never,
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
        expect(reader.view()).toMatchObject({
          text: 'accepted draft',
          revision: 1,
        })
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
        resource: {
          drive: 'main',
          resourceId: 'resource',
          name: 'note.md',
        } as never,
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
        resource: {
          drive: 'main',
          resourceId: 'resource',
          name: 'note.md',
        } as never,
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
    expect(reader.view()).toMatchObject({
      text: 'accepted draft',
      revision: 0,
    })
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
        send: async () => ({
          kind: 'saved',
          version: 2,
          authorityTupleCurrent: true,
        }),
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(
        (
          screen.getByRole('textbox', {
            name: 'Edit note.md',
          }) as HTMLTextAreaElement
        ).disabled
      ).toBe(false)
    )
    expect(textarea.value).toBe('accepted draft')
    expect(reader.view()).toMatchObject({
      text: 'accepted draft',
      revision: 0,
      verifiedFloor: 2,
    })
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
      expect(reader.view()).toMatchObject({
        text: 'accepted draft',
        revision: 0,
      })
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
        resource: {
          drive: 'main',
          resourceId: 'resource',
          name: 'note.md',
        } as never,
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
    expect(entry.value.reader.view()).toMatchObject({
      kind: 'visible',
      text: 'base',
    })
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
      resource: {
        drive: 'main',
        resourceId: 'resource',
        name: 'note.md',
      } as never,
    })
    .mockResolvedValueOnce({
      kind: 'content',
      text: 'new server version',
      version: 2,
      bytes: new TextEncoder().encode('new server version'),
      codec: { bom: false, newline: 'lf' },
      resource: {
        drive: 'main',
        resourceId: 'resource',
        name: 'note.md',
      } as never,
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
    const captureDecision = vi.spyOn(entry.value.reader, 'captureConflictDecision')
    const resolveConflict = vi.fn((receipt: object) => {
      entry.value.reader.continueObserved(receipt, () => true)
    })
    const save = vi.fn()
    const retry = vi.fn()
    const { container } = render(
      <EditorWorkspacePage
        entry={entry}
        name="note.md"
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
      name: 'Edit note.md',
    })) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: 'my local draft' } })
    await waitFor(() =>
      expect(entry.value.reader.view()).toMatchObject({
        kind: 'visible',
        text: 'my local draft',
      })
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
    const conflictInput = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Edit note.md"]'
    )!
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
      expect(entry.value.reader.view()).toMatchObject({
        text: 'my local draft plus preedit',
      })
    )
    expect(entry.value.reader.conflictObservation()).toEqual({
      text: 'new server version',
      version: 2,
    })
    const dialog = await screen.findByRole('dialog', {
      name: 'Resolve file change',
    })
    const background = container.querySelector<HTMLElement>('[inert]')!
    expect(background.hasAttribute('inert')).toBe(true)
    expect(background.getAttribute('aria-hidden')).toBe('true')
    const backgroundButtons = Array.from(background.querySelectorAll('button'))
    expect(backgroundButtons.every(button => button.disabled)).toBe(true)
    expect(backgroundButtons.some(button => button.textContent === 'Reload')).toBe(false)
    fireEvent.click(backgroundButtons.find(button => button.textContent === 'Preview')!)
    expect(retry).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Resolve file change' })).toBe(dialog)
    const neutral = within(dialog).getByRole('button', {
      name: 'Keep editing',
    })
    expect(document.activeElement).toBe(neutral)
    const user = userEvent.setup()
    await user.tab()
    expect(dialog.contains(document.activeElement)).toBe(true)
    await user.tab({ shift: true })
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(conflictInput.disabled).toBe(true)
    expect(
      (
        screen.getByRole('button', {
          name: 'Save',
          hidden: true,
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true)
    expect(screen.getByLabelText('Current server content').textContent).toBe('new server version')
    expect(screen.getByRole('button', { name: 'Continue editing' })).toBeTruthy()
    const capturesBeforeActivation = captureDecision.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Continue editing' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Resolve file change' })).toBeNull()
    )
    expect(screen.queryByRole('dialog', { name: 'Resolve file change' })).toBeNull()
    expect(resolveConflict).toHaveBeenCalledOnce()
    expect(captureDecision).toHaveBeenCalledTimes(capturesBeforeActivation)
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(save).toHaveBeenCalledOnce()
  } finally {
    cleanup()
    owner.destroy()
  }
})

it.each(['continue', 'reload'] as const)(
  'rejects an obsolete displayed %s receipt without capturing the replacement observation',
  async action => {
    const fixture = await mountConflictPage()
    const { reader, captureDecision, rendered, props, save, setNotificationsEnabled } = fixture
    try {
      const staleReceipt = captureDecision.mock.results.at(-1)?.value as object | undefined
      expect(staleReceipt).toBeTruthy()
      const button = screen.getByRole('button', {
        name: action === 'continue' ? 'Continue editing' : 'Reload this version',
      })
      const captureCount = captureDecision.mock.calls.length
      setNotificationsEnabled(false)
      await act(async () => {
        reader.startReload()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(reader.conflictObservation()).toEqual({
        text: 'server version 3',
        version: 3,
      })
      expect(screen.getByRole('heading', { name: 'Current server version 2' })).toBeTruthy()
      fireEvent.click(button, { detail: 0 })
      expect(captureDecision).toHaveBeenCalledTimes(captureCount)
      expect(reader.hasConflictChoice()).toBe(false)
      expect(reader.view()).toMatchObject({
        kind: 'visible',
        text: 'local draft',
        revision: 1,
      })
      expect(save).not.toHaveBeenCalled()

      setNotificationsEnabled(true)
      rendered.rerender(<EditorWorkspacePage {...props} />)
      const currentButton = await screen.findByRole('button', {
        name: action === 'continue' ? 'Continue editing' : 'Reload this version',
      })
      expect(screen.getByRole('heading', { name: 'Current server version 3' })).toBeTruthy()
      fireEvent.click(currentButton, { detail: 0 })
      if (action === 'continue') {
        await waitFor(() => expect(reader.hasConflictChoice()).toBe(true))
        expect(reader.view()).toMatchObject({
          kind: 'visible',
          text: 'local draft',
          revision: 1,
        })
      } else {
        await waitFor(() =>
          expect(reader.view()).toMatchObject({
            kind: 'visible',
            text: 'server version 3',
          })
        )
      }
      expect(save).not.toHaveBeenCalled()
    } finally {
      fixture.dispose()
    }
  }
)

it.each(['continue', 'reload'] as const)(
  'rejects an obsolete displayed %s receipt after only the authority revision changes',
  async action => {
    const fixture = await mountConflictPage()
    const { reader, authority, captureDecision, rendered, props, save } = fixture
    try {
      const staleReceipt = captureDecision.mock.results.at(-1)?.value as object | undefined
      expect(staleReceipt).toBeTruthy()
      const buttonName = action === 'continue' ? 'Continue editing' : 'Reload this version'
      const captureCount = captureDecision.mock.calls.length
      authority.revision += 1
      fireEvent.click(screen.getByRole('button', { name: buttonName }), {
        detail: 0,
      })
      expect(captureDecision).toHaveBeenCalledTimes(captureCount)
      expect(reader.hasConflictChoice()).toBe(false)
      expect(reader.view()).toMatchObject({
        kind: 'visible',
        text: 'local draft',
        revision: 1,
      })
      expect(reader.conflictObservation()).toEqual({
        text: 'server version 2',
        version: 2,
      })

      rendered.rerender(<EditorWorkspacePage {...props} />)
      fireEvent.click(await screen.findByRole('button', { name: buttonName }), {
        detail: 0,
      })
      if (action === 'continue') {
        await waitFor(() => expect(reader.hasConflictChoice()).toBe(true))
        expect(reader.view()).toMatchObject({
          kind: 'visible',
          text: 'local draft',
          revision: 1,
        })
      } else {
        await waitFor(() =>
          expect(reader.view()).toMatchObject({
            kind: 'visible',
            text: 'server version 2',
          })
        )
      }
      expect(save).not.toHaveBeenCalled()
    } finally {
      fixture.dispose()
    }
  }
)

it.each(['continue', 'reload'] as const)(
  'rejects a displayed %s receipt after the draft revision changes without a render',
  async action => {
    const fixture = await mountConflictPage()
    const { reader, inputOwner, captureDecision, setNotificationsEnabled, rendered, props, save } =
      fixture
    try {
      const buttonName = action === 'continue' ? 'Continue editing' : 'Reload this version'
      const oldCaptureCount = captureDecision.mock.calls.length
      setNotificationsEnabled(false)
      expect(inputOwner?.accept(1, 'newer local draft')).toBe(true)
      expect(reader.view()).toMatchObject({ text: 'newer local draft', revision: 2 })
      expect(screen.getByRole('heading', { name: 'Current server version 2' })).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: buttonName }), { detail: 0 })
      expect(captureDecision).toHaveBeenCalledTimes(oldCaptureCount)
      expect(reader.hasConflictChoice()).toBe(false)
      expect(reader.view()).toMatchObject({ text: 'newer local draft', revision: 2 })
      expect(save).not.toHaveBeenCalled()

      setNotificationsEnabled(true)
      rendered.rerender(<EditorWorkspacePage {...props} />)
      fireEvent.click(await screen.findByRole('button', { name: buttonName }), { detail: 0 })
      if (action === 'continue') {
        await waitFor(() => expect(reader.hasConflictChoice()).toBe(true))
        expect(reader.view()).toMatchObject({ text: 'newer local draft', revision: 2 })
      } else {
        await waitFor(() => expect(reader.view()).toMatchObject({ text: 'server version 2' }))
      }
      expect(save).not.toHaveBeenCalled()
    } finally {
      fixture.dispose()
    }
  }
)

it.each(['continue', 'reload'] as const)(
  'rejects a displayed %s receipt after its entry is no longer current',
  async action => {
    const fixture = await mountConflictPage()
    const { reader, entryOwnership, captureDecision, save } = fixture
    try {
      const buttonName = action === 'continue' ? 'Continue editing' : 'Reload this version'
      const captureCount = captureDecision.mock.calls.length
      entryOwnership.current = false
      fireEvent.click(screen.getByRole('button', { name: buttonName }), { detail: 0 })
      expect(captureDecision).toHaveBeenCalledTimes(captureCount)
      expect(reader.hasConflictChoice()).toBe(false)
      expect(reader.view()).toEqual({ kind: 'concealed' })
      expect(save).not.toHaveBeenCalled()
    } finally {
      fixture.dispose()
    }
  }
)

it.each(['continue', 'reload'] as const)(
  'rejects identifiable repeated %s activation and accepts the current accessible action',
  async action => {
    const fixture = await mountConflictPage()
    const { reader, save } = fixture
    try {
      const button = screen.getByRole('button', {
        name: action === 'continue' ? 'Continue editing' : 'Reload this version',
      })
      fireEvent.keyDown(button, { key: 'Enter', repeat: true })
      expect(reader.hasConflictChoice()).toBe(false)
      expect(reader.view()).toMatchObject({ text: 'local draft', revision: 1 })
      fireEvent.click(button, { detail: 2 })
      expect(reader.hasConflictChoice()).toBe(false)
      expect(reader.view()).toMatchObject({ text: 'local draft', revision: 1 })

      fireEvent.click(button, { detail: 0 })
      if (action === 'continue') {
        await waitFor(() => expect(reader.hasConflictChoice()).toBe(true))
        expect(reader.view()).toMatchObject({
          text: 'local draft',
          revision: 1,
        })
      } else {
        await waitFor(() => expect(reader.view()).toMatchObject({ text: 'server version 2' }))
      }
      expect(save).not.toHaveBeenCalled()
    } finally {
      fixture.dispose()
    }
  }
)

it('keeps ordinary keyboard activation on the current Reload choice', async () => {
  const fixture = await mountConflictPage()
  const { reader, save } = fixture
  try {
    const dialog = screen.getByRole('dialog', { name: 'Resolve file change' })
    const reload = within(dialog).getByRole('button', {
      name: 'Reload this version',
    })
    const user = userEvent.setup()
    await user.tab()
    expect(document.activeElement).toBe(reload)
    await user.keyboard('{Enter}')
    await waitFor(() => expect(reader.view()).toMatchObject({ text: 'server version 2' }))
    expect(save).not.toHaveBeenCalled()
  } finally {
    fixture.dispose()
  }
})

it('accepts queued keyboard activation on the current Continue choice without saving', async () => {
  const fixture = await mountConflictPage()
  const { reader, save } = fixture
  try {
    const dialog = screen.getByRole('dialog', { name: 'Resolve file change' })
    const continueButton = within(dialog).getByRole('button', {
      name: 'Continue editing',
    })
    const user = userEvent.setup()
    await user.tab({ shift: true })
    expect(document.activeElement).toBe(continueButton)
    await user.keyboard('{Enter}')
    await waitFor(() => expect(reader.hasConflictChoice()).toBe(true))
    expect(reader.view()).toMatchObject({
      kind: 'visible',
      text: 'local draft',
      revision: 1,
    })
    expect(save).not.toHaveBeenCalled()
  } finally {
    fixture.dispose()
  }
})

it('accepts a current pointer activation on Continue without an implicit Save', async () => {
  const fixture = await mountConflictPage()
  const { reader, save } = fixture
  try {
    const button = screen.getByRole('button', { name: 'Continue editing' })
    fireEvent.click(button, { detail: 1 })
    await waitFor(() => expect(reader.hasConflictChoice()).toBe(true))
    expect(reader.view()).toMatchObject({
      kind: 'visible',
      text: 'local draft',
      revision: 1,
    })
    expect(save).not.toHaveBeenCalled()
  } finally {
    fixture.dispose()
  }
})

it('restores focus only to the current editor and reopens after a later accepted edit', async () => {
  const fixture = await mountConflictPage()
  const { reader } = fixture
  try {
    const input = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Edit note.md"]'
    )!
    const dialog = screen.getByRole('dialog', { name: 'Resolve file change' })
    fireEvent.keyDown(dialog, { key: 'Escape', isComposing: true })
    expect(screen.getByRole('dialog', { name: 'Resolve file change' })).toBe(dialog)
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Resolve file change' })).toBeNull()
    )
    expect(document.activeElement).toBe(input)
    expect(reader.view()).toMatchObject({ text: 'local draft', revision: 1 })

    fireEvent.change(input, { target: { value: 'later accepted edit' } })
    await waitFor(() =>
      expect(reader.view()).toMatchObject({
        text: 'later accepted edit',
        revision: 2,
      })
    )
    expect(await screen.findByRole('dialog', { name: 'Resolve file change' })).toBeTruthy()
  } finally {
    fixture.dispose()
  }
})

it('conceals the displayed decision and rejects both captured choices after access loss', async () => {
  const fixture = await mountConflictPage()
  const { reader, captureDecision } = fixture
  try {
    const displayedReceipt = captureDecision.mock.results.at(-1)?.value as object
    const otherReceipt = reader.captureConflictDecision(() => 0)!
    const input = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Edit note.md"]'
    )!
    act(() => reader.conceal())
    expect(reader.view()).toEqual({ kind: 'concealed' })
    expect(screen.queryByRole('dialog', { name: 'Resolve file change' })).toBeNull()
    expect(reader.continueObserved(displayedReceipt, () => true)).toBe(false)
    expect(reader.reloadObservedDecision(otherReceipt, () => true)).toBe(false)
    expect(reader.hasConflictChoice()).toBe(false)
    expect(document.activeElement).not.toBe(input)
  } finally {
    fixture.dispose()
  }
})

it.each([
  ['invalid UTF-8', { kind: 'failure', reason: 'invalid_utf8' }, 'invalid_utf8', 'not valid UTF-8'],
  [
    'mixed newline bytes',
    { kind: 'failure', reason: 'unsupported_newlines' },
    'unsupported_newlines',
    'newline bytes',
  ],
  [
    'oversized source',
    { kind: 'failure', reason: 'content_too_large' },
    'content_too_large',
    'size limit',
  ],
  [
    'codec change',
    {
      kind: 'content',
      text: 'remote\nsource',
      version: 2,
      bytes: new TextEncoder().encode('remote\nsource'),
      codec: { bom: true, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' },
    },
    'incompatible_source',
    'type or encoding changed',
  ],
  [
    'extension change',
    {
      kind: 'content',
      text: 'remote source',
      version: 2,
      bytes: new TextEncoder().encode('remote source'),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.txt' },
    },
    'incompatible_source',
    'type or encoding changed',
  ],
] as const)(
  'keeps accepted text selectable and allows only authorized Discard after %s',
  async (_label, next, reason, message) => {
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
    const baseline = {
      kind: 'content' as const,
      text: 'base\nline',
      version: 1,
      bytes: new TextEncoder().encode('base\nline'),
      codec: { bom: false, newline: 'lf' as const },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    }
    const read = vi
      .fn<() => Promise<EditorReadResult>>()
      .mockResolvedValueOnce(baseline)
      .mockResolvedValueOnce(next as EditorReadResult)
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
    if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
    const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
    const reader = entry.value.reader
    const save = vi.fn()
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
          hasCloseDecisionHold={owner.hasCloseDecisionHold}
          eligibilityRevision={() => 0}
          save={save}
          retry={() => reader.startReload()}
          resolveConflict={vi.fn()}
        />
      )
      const editor = screen.getByRole('textbox', { name: 'Edit note.md' }) as HTMLTextAreaElement
      fireEvent.change(editor, { target: { value: 'accepted draft' } })
      expect(editor.value).toBe('accepted draft')
      act(() => expect(reader.deliver(1)).toBe(true))
      await waitFor(() => expect(reader.sourceRestrictionState()).not.toBeNull())
      const restriction = reader.sourceRestrictionState()!
      expect(reader.view()).toMatchObject({ kind: 'visible', text: 'accepted draft' })
      expect(editor.value).toBe('accepted draft')
      expect(editor.readOnly).toBe(true)
      expect(editor.disabled).toBe(false)
      editor.setSelectionRange(0, editor.value.length)
      expect(editor.selectionEnd).toBe(editor.value.length)
      expect(
        screen.getAllByRole('status').some(status => status.textContent?.includes(message))
      ).toBe(true)
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(
        true
      )
      expect(
        reader.attachInput(
          () => true,
          () => 0
        )
      ).toBeNull()
      const send = vi.fn()
      expect(
        reader.startSave({
          canSave: () => true,
          eligibilityRevision: () => 0,
          canAttribute: () => true,
          attributionRevision: () => 0,
          budgetMs: 5000,
          send,
        })
      ).toBe('unavailable')
      expect(send).not.toHaveBeenCalled()
      reader.detach()
      expect(reader.discardVisibleDraft()).toBe(false)
      expect(reader.hasUnresolvedText()).toBe(true)
      reader.attach()
      expect(reader.discardVisibleDraft()).toBe(true)
      expect(reader.hasUnresolvedText()).toBe(false)
      removeGuard = installEditorCloseGuard(window, owner, () => () => undefined)
      const afterDiscard = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(afterDiscard)
      expect(afterDiscard.defaultPrevented).toBe(false)
      expect(restriction).toBe(reason)
    } finally {
      removeGuard?.()
      cleanup()
      owner.destroy()
    }
  }
)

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
        resource: {
          drive: 'main',
          resourceId: 'resource',
          name: 'note.md',
        } as never,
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
        hasCloseDecisionHold={owner.hasCloseDecisionHold}
        eligibilityRevision={() => 0}
        save={vi.fn()}
        retry={vi.fn()}
        resolveConflict={vi.fn()}
      />
    )
    expect(reader.restrictWrite()).toBe(true)
    const closeHold = owner.holdCloseDecision()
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
    expect(screen.queryByRole('dialog', { name: 'Resolve file change' })).toBeNull()
    act(() => closeHold.release())
    expect(await screen.findByRole('dialog', { name: 'Resolve file change' })).toBeTruthy()
    expect(reader.discardVisibleDraft()).toBe(true)
    await waitFor(() => expect(reader.view()).toMatchObject({ kind: 'visible', text: 'base' }))
    await waitFor(() => expect(reader.hasUnresolvedText()).toBe(true))
    removeGuard = installEditorCloseGuard(window, owner, () => () => undefined)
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
        resource: {
          drive: 'main',
          resourceId: 'resource',
          name: 'note.md',
        } as never,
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
    expect(entry.value.reader.view()).toMatchObject({
      kind: 'visible',
      text: 'base',
      revision: 0,
    })
    release(await import('../../lib/editor/markdownCommandsCatalog'))
    await act(async () => {
      await pendingModule
    })
    expect(entry.value.reader.view()).toMatchObject({
      kind: 'visible',
      text: 'base',
      revision: 0,
    })
    expect(input.value).toBe('base')
  } finally {
    commandLoader.load = null
    cleanup()
    owner.destroy()
  }
})

it('R7 readiness: restriction clearing restores accepted input', async () => {
  const next = { kind: 'failure', reason: 'invalid_utf8' }
  const reason = 'invalid_utf8'
  const message = 'not valid UTF-8'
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
  const baseline = {
    kind: 'content' as const,
    text: 'base\nline',
    version: 1,
    bytes: new TextEncoder().encode('base\nline'),
    codec: { bom: false, newline: 'lf' as const },
    resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
  }
  const read = vi
    .fn<() => Promise<EditorReadResult>>()
    .mockResolvedValueOnce(baseline)
    .mockResolvedValueOnce(next as EditorReadResult)
    .mockResolvedValueOnce({ ...baseline, version: 2 })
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
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  const reader = entry.value.reader
  const save = vi.fn()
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
        hasCloseDecisionHold={owner.hasCloseDecisionHold}
        eligibilityRevision={() => 0}
        save={save}
        retry={() => reader.startReload()}
        resolveConflict={vi.fn()}
      />
    )
    const editor = screen.getByRole('textbox', { name: 'Edit note.md' }) as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: 'accepted draft' } })
    expect(editor.value).toBe('accepted draft')
    act(() => expect(reader.deliver(1)).toBe(true))
    await waitFor(() => expect(reader.sourceRestrictionState()).not.toBeNull())
    const restriction = reader.sourceRestrictionState()!
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'accepted draft' })
    expect(editor.value).toBe('accepted draft')
    expect(editor.readOnly).toBe(true)
    expect(editor.disabled).toBe(false)
    editor.setSelectionRange(0, editor.value.length)
    expect(editor.selectionEnd).toBe(editor.value.length)
    expect(
      screen.getAllByRole('status').some(status => status.textContent?.includes(message))
    ).toBe(true)
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect(
      reader.attachInput(
        () => true,
        () => 0
      )
    ).toBeNull()
    await act(async () => {
      reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(reader.sourceRestrictionState()).toBeNull())
    expect(editor.value).toBe('accepted draft')
    expect(editor.readOnly).toBe(false)
    fireEvent.change(editor, { target: { value: 'accepted draft plus typing' } })
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'accepted draft plus typing' })
  } finally {
    removeGuard?.()
    cleanup()
    owner.destroy()
  }
})

it('R7 readiness: source clearing does not bypass a write restriction', async () => {
  const next = { kind: 'failure', reason: 'invalid_utf8' }
  const reason = 'invalid_utf8'
  const message = 'not valid UTF-8'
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
  const baseline = {
    kind: 'content' as const,
    text: 'base\nline',
    version: 1,
    bytes: new TextEncoder().encode('base\nline'),
    codec: { bom: false, newline: 'lf' as const },
    resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
  }
  const read = vi
    .fn<() => Promise<EditorReadResult>>()
    .mockResolvedValueOnce(baseline)
    .mockResolvedValueOnce(next as EditorReadResult)
    .mockResolvedValueOnce({ ...baseline, version: 2 })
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
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  const reader = entry.value.reader
  const save = vi.fn()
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
        hasCloseDecisionHold={owner.hasCloseDecisionHold}
        eligibilityRevision={() => 0}
        save={save}
        retry={() => reader.startReload()}
        resolveConflict={vi.fn()}
      />
    )
    const editor = screen.getByRole('textbox', { name: 'Edit note.md' }) as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: 'accepted draft' } })
    expect(editor.value).toBe('accepted draft')
    act(() => expect(reader.deliver(1)).toBe(true))
    await waitFor(() => expect(reader.sourceRestrictionState()).not.toBeNull())
    const restriction = reader.sourceRestrictionState()!
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'accepted draft' })
    expect(editor.value).toBe('accepted draft')
    expect(editor.readOnly).toBe(true)
    expect(editor.disabled).toBe(false)
    editor.setSelectionRange(0, editor.value.length)
    expect(editor.selectionEnd).toBe(editor.value.length)
    expect(
      screen.getAllByRole('status').some(status => status.textContent?.includes(message))
    ).toBe(true)
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect(
      reader.attachInput(
        () => true,
        () => 0
      )
    ).toBeNull()
    await act(async () => {
      expect(reader.restrictWrite()).toBe(true)
      reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(reader.sourceRestrictionState()).toBeNull())
    expect(editor.value).toBe('accepted draft')
    expect(editor.disabled).toBe(true)
    fireEvent.change(editor, { target: { value: 'accepted draft plus typing' } })
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'accepted draft' })
  } finally {
    removeGuard?.()
    cleanup()
    owner.destroy()
  }
})

it('R7 readiness: combined restriction disables recovery Save and keeps text copyable', async () => {
  const next = { kind: 'failure', reason: 'invalid_utf8' }
  const reason = 'invalid_utf8'
  const message = 'not valid UTF-8'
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
  const baseline = {
    kind: 'content' as const,
    text: 'base\nline',
    version: 1,
    bytes: new TextEncoder().encode('base\nline'),
    codec: { bom: false, newline: 'lf' as const },
    resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
  }
  const read = vi
    .fn<() => Promise<EditorReadResult>>()
    .mockResolvedValueOnce(baseline)
    .mockResolvedValueOnce(next as EditorReadResult)
    .mockResolvedValueOnce({ ...baseline, version: 2 })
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
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  const reader = entry.value.reader
  const save = vi.fn()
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
        hasCloseDecisionHold={owner.hasCloseDecisionHold}
        eligibilityRevision={() => 0}
        save={save}
        retry={() => reader.startReload()}
        resolveConflict={vi.fn()}
      />
    )
    const editor = screen.getByRole('textbox', { name: 'Edit note.md' }) as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: 'accepted draft' } })
    expect(editor.value).toBe('accepted draft')
    await act(async () => {
      reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(reader.sourceRestrictionState()).toBe('invalid_utf8'))
    act(() => {
      expect(reader.restrictWrite()).toBe(true)
    })
    const recovery = (await screen.findByRole('button', {
      name: 'Attempt Save (may modify file)',
    })) as HTMLButtonElement
    expect(recovery.disabled).toBe(true)
    fireEvent.click(recovery)
    expect(editor.readOnly).toBe(true)
    expect(editor.disabled).toBe(false)
    editor.setSelectionRange(0, editor.value.length)
    expect(editor.selectionEnd).toBe('accepted draft'.length)
    fireEvent.keyDown(editor, { key: 's', ctrlKey: true })
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    const previewSave = screen.getByRole('button', {
      name: 'Attempt Save (may modify file)',
    }) as HTMLButtonElement
    expect(previewSave.disabled).toBe(true)
    fireEvent.click(previewSave)
    fireEvent.keyDown(screen.getByRole('region', { name: 'note.md editor' }), {
      key: 's',
      ctrlKey: true,
    })
    expect(save).not.toHaveBeenCalled()
  } finally {
    removeGuard?.()
    cleanup()
    owner.destroy()
  }
})

it('R7 readiness: combined restriction retains copyable text', async () => {
  const next = { kind: 'failure', reason: 'invalid_utf8' }
  const reason = 'invalid_utf8'
  const message = 'not valid UTF-8'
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
  const baseline = {
    kind: 'content' as const,
    text: 'base\nline',
    version: 1,
    bytes: new TextEncoder().encode('base\nline'),
    codec: { bom: false, newline: 'lf' as const },
    resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
  }
  const read = vi
    .fn<() => Promise<EditorReadResult>>()
    .mockResolvedValueOnce(baseline)
    .mockResolvedValueOnce(next as EditorReadResult)
    .mockResolvedValueOnce({ ...baseline, version: 2 })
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
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  const reader = entry.value.reader
  const save = vi.fn()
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
        hasCloseDecisionHold={owner.hasCloseDecisionHold}
        eligibilityRevision={() => 0}
        save={save}
        retry={() => reader.startReload()}
        resolveConflict={vi.fn()}
      />
    )
    const editor = screen.getByRole('textbox', { name: 'Edit note.md' }) as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: 'accepted draft' } })
    expect(editor.value).toBe('accepted draft')
    await act(async () => {
      reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(reader.sourceRestrictionState()).toBe('invalid_utf8'))
    act(() => {
      expect(reader.restrictWrite()).toBe(true)
    })
    const recovery = (await screen.findByRole('button', {
      name: 'Attempt Save (may modify file)',
    })) as HTMLButtonElement
    expect(editor.readOnly).toBe(true)
    expect(editor.disabled).toBe(false)
    fireEvent.keyDown(editor, { key: 's', ctrlKey: true })
    expect(save).not.toHaveBeenCalled()
  } finally {
    removeGuard?.()
    cleanup()
    owner.destroy()
  }
})

it('returns from restricted Preview to copyable source with status', async () => {
  const next = { kind: 'failure', reason: 'invalid_utf8' }
  const reason = 'invalid_utf8'
  const message = 'not valid UTF-8'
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
  const baseline = {
    kind: 'content' as const,
    text: 'base\nline',
    version: 1,
    bytes: new TextEncoder().encode('base\nline'),
    codec: { bom: false, newline: 'lf' as const },
    resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
  }
  const read = vi
    .fn<() => Promise<EditorReadResult>>()
    .mockResolvedValueOnce(baseline)
    .mockResolvedValueOnce(next as EditorReadResult)
    .mockResolvedValueOnce({ ...baseline, version: 2 })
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
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
  const reader = entry.value.reader
  const save = vi.fn()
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
        hasCloseDecisionHold={owner.hasCloseDecisionHold}
        eligibilityRevision={() => 0}
        save={save}
        retry={() => reader.startReload()}
        resolveConflict={vi.fn()}
      />
    )
    const editor = screen.getByRole('textbox', { name: 'Edit note.md' }) as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: 'accepted draft' } })
    expect(editor.value).toBe('accepted draft')
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await act(async () => {
      reader.start()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(reader.sourceRestrictionState()).toBe('invalid_utf8'))
    expect(
      screen.getAllByRole('status').some(status => status.textContent?.includes('not valid UTF-8'))
    ).toBe(true)
    const restored = screen.getByRole('textbox', { name: 'Edit note.md' }) as HTMLTextAreaElement
    expect(restored.value).toBe('accepted draft')
    expect(restored.readOnly).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Preview' }).disabled).toBe(true)
    expect(restored.disabled).toBe(false)
    restored.setSelectionRange(0, restored.value.length)
    expect(restored.selectionEnd).toBe(restored.value.length)
  } finally {
    removeGuard?.()
    cleanup()
    owner.destroy()
  }
})

it.each([
  ['invalid UTF-8', { kind: 'failure', reason: 'invalid_utf8' }, 'invalid_utf8', 'not valid UTF-8'],
  [
    'mixed newline bytes',
    { kind: 'failure', reason: 'unsupported_newlines' },
    'unsupported_newlines',
    'newline bytes',
  ],
  [
    'oversized source',
    { kind: 'failure', reason: 'content_too_large' },
    'content_too_large',
    'size limit',
  ],
  [
    'codec change',
    {
      kind: 'content',
      text: 'remote\nsource',
      version: 2,
      bytes: new TextEncoder().encode('remote\nsource'),
      codec: { bom: true, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' },
    },
    'incompatible_source',
    'type or encoding changed',
  ],
  [
    'extension change',
    {
      kind: 'content',
      text: 'remote source',
      version: 2,
      bytes: new TextEncoder().encode('remote source'),
      codec: { bom: false, newline: 'lf' },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.txt' },
    },
    'incompatible_source',
    'type or encoding changed',
  ],
] as const)(
  'retains copyable text and rejects Save across restriction surfaces after %s',
  async (_label, next, reason, message) => {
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
    const baseline = {
      kind: 'content' as const,
      text: 'base\nline',
      version: 1,
      bytes: new TextEncoder().encode('base\nline'),
      codec: { bom: false, newline: 'lf' as const },
      resource: { drive: 'main', resourceId: 'resource', name: 'note.md' } as never,
    }
    const read = vi
      .fn<() => Promise<EditorReadResult>>()
      .mockResolvedValueOnce(baseline)
      .mockResolvedValueOnce(next as EditorReadResult)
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
    if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
    const entry = admitted.entry as EditorEntry<DocumentEditorEntry>
    const reader = entry.value.reader
    const save = vi.fn()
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
          hasCloseDecisionHold={owner.hasCloseDecisionHold}
          eligibilityRevision={() => 0}
          save={save}
          retry={() => reader.startReload()}
          resolveConflict={vi.fn()}
        />
      )
      let editor = screen.getByRole('textbox', { name: 'Edit note.md' }) as HTMLTextAreaElement
      fireEvent.change(editor, { target: { value: 'accepted draft' } })
      expect(editor.value).toBe('accepted draft')
      fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
      expect(screen.getAllByRole('button', { name: 'Edit' }).length).toBeGreaterThan(0)
      await act(async () => {
        reader.start()
        await Promise.resolve()
        await Promise.resolve()
      })
      await waitFor(() => expect(reader.sourceRestrictionState()).not.toBeNull())
      expect(
        screen.getAllByRole('status').some(status => status.textContent?.includes(message))
      ).toBe(true)
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(
        true
      )
      fireEvent.keyDown(screen.getByRole('region', { name: 'note.md editor' }), {
        key: 's',
        ctrlKey: true,
      })
      expect(save).not.toHaveBeenCalled()
      editor = screen.getByRole('textbox', { name: 'Edit note.md' }) as HTMLTextAreaElement
      const restriction = reader.sourceRestrictionState()!
      expect(reader.view()).toMatchObject({ kind: 'visible', text: 'accepted draft' })
      expect(editor.value).toBe('accepted draft')
      expect(editor.readOnly).toBe(true)
      expect(editor.disabled).toBe(false)
      editor.setSelectionRange(0, editor.value.length)
      expect(editor.selectionEnd).toBe(editor.value.length)
      expect(
        screen.getAllByRole('status').some(status => status.textContent?.includes(message))
      ).toBe(true)
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(
        true
      )
      fireEvent.keyDown(editor, { key: 's', ctrlKey: true })
      expect(save).not.toHaveBeenCalled()
      act(() => {
        expect(reader.restrictWrite()).toBe(true)
      })
      const recovery = (await screen.findByRole('button', {
        name: 'Attempt Save (may modify file)',
      })) as HTMLButtonElement
      expect(recovery.disabled).toBe(true)
      expect(
        (screen.getByRole('textbox', { name: 'Edit note.md' }) as HTMLTextAreaElement).disabled
      ).toBe(false)
      expect(
        reader.attachInput(
          () => true,
          () => 0
        )
      ).toBeNull()
      const send = vi.fn()
      const risk = reader.captureSaveRisk()
      expect(
        reader.startSave({
          canSave: () => true,
          eligibilityRevision: () => 0,
          canAttribute: () => true,
          attributionRevision: () => 0,
          budgetMs: 5000,
          send,
        })
      ).toBe('unavailable')
      expect(send).not.toHaveBeenCalled()
      reader.detach()
      expect(reader.discardVisibleDraft()).toBe(false)
      expect(reader.hasUnresolvedText()).toBe(true)
      reader.attach()
      expect(
        reader.discardVisibleDraft({ riskRevision: risk.revision, warningAcknowledged: true })
      ).toBe(true)
      expect(reader.hasUnresolvedText()).toBe(false)
      removeGuard = installEditorCloseGuard(window, owner, () => () => undefined)
      const afterDiscard = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(afterDiscard)
      expect(afterDiscard.defaultPrevented).toBe(false)
      expect(restriction).toBe(reason)
    } finally {
      removeGuard?.()
      cleanup()
      owner.destroy()
    }
  }
)

it.each([
  ['invalid UTF-8', 'invalid_utf8', 'not valid UTF-8'],
  ['mixed newlines', 'unsupported_newlines', 'newline bytes'],
  ['oversized', 'content_too_large', 'size limit'],
  ['codec change', 'incompatible_source', 'type or encoding changed'],
  ['extension change', 'incompatible_source', 'type or encoding changed'],
] as const)(
  'projects real producer restriction %s with copy and Save guards',
  async (scenario, reason, message) => {
    const resourceId = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
    const composition = await createEditorProducerComposition({
      resourceId,
      name: 'note.md',
      text: 'base',
    })
    const owner = new EditorDocumentOwner()
    owner.publish((await composition.session()) as never, owner.capture())
    const workspace = owner.getWorkspace()!
    const identity = workspace.workspace.identity
    let entryId = ''
    const read = vi.fn((budget: { remainingMs: number; wallCutoffMs: number }) =>
      composition.bridge.editorRead({
        workspace: identity,
        entryIncarnation: entryId,
        requestId: crypto.randomUUID(),
        drive: 'main',
        resourceId,
        uri: composition.uri,
        ...budget,
      })
    )
    const admitted = owner.admitReadEntry(
      identity.workspaceIncarnation,
      workspace.registry.begin()!,
      { drive: 'main', resourceId },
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
    if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
    entryId = admitted.entry.id
    const reader = admitted.entry.value.reader
    const save = vi.fn()
    try {
      await act(async () => {
        reader.start()
      })
      await waitFor(() => expect(reader.view()).toMatchObject({ kind: 'visible', text: 'base' }))
      render(
        <EditorWorkspacePage
          entry={admitted.entry as EditorEntry<DocumentEditorEntry>}
          name="note.md"
          isCurrent={() => true}
          subscribe={owner.subscribe}
          snapshot={owner.getSnapshot}
          hasCloseDecisionHold={owner.hasCloseDecisionHold}
          eligibilityRevision={() => 0}
          save={save}
          retry={() => reader.startReload()}
          resolveConflict={vi.fn()}
        />
      )
      const editor = screen.getByRole('textbox', { name: 'Edit note.md' }) as HTMLTextAreaElement
      fireEvent.change(editor, { target: { value: 'accepted draft' } })
      expect(reader.view()).toMatchObject({ text: 'accepted draft' })
      fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
      if (scenario === 'invalid UTF-8') {
        composition.server.externalWrite('next')
        vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
          const response = await composition.fetcher(input, init)
          if (String(input).includes('/gfs/resolve')) return response
          const invalid = new Response(new Uint8Array([0xff]), {
            status: 200,
            headers: {
              'content-length': '1',
              'x-gfs-version': String(composition.server.current().version),
            },
          })
          Object.defineProperty(invalid, 'url', { value: String(input) })
          return invalid
        })
      } else if (scenario === 'mixed newlines') composition.server.externalWrite('a\r\nb\nc')
      else if (scenario === 'oversized') composition.server.externalWrite('x'.repeat(2_097_153))
      else if (scenario === 'codec change') composition.server.externalWrite('\uFEFFremote\nsource')
      else composition.server.externalRename('note.txt')
      await act(async () => {
        reader.start()
      })
      await waitFor(() => expect(reader.sourceRestrictionState()).toBe(reason))
      expect(read).toHaveBeenCalledTimes(2)
      const restored = screen.getByRole('textbox', { name: 'Edit note.md' }) as HTMLTextAreaElement
      expect(restored.value).toBe('accepted draft')
      expect(restored.readOnly).toBe(true)
      expect(restored.disabled).toBe(false)
      restored.setSelectionRange(0, restored.value.length)
      expect(restored.selectionEnd).toBe(restored.value.length)
      expect(
        screen.getAllByRole('status').some(status => status.textContent?.includes(message))
      ).toBe(true)
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(
        true
      )
      fireEvent.keyDown(restored, { key: 's', ctrlKey: true })
      expect(save).not.toHaveBeenCalled()
      const risk = reader.captureSaveRisk()
      expect(
        reader.discardVisibleDraft({ riskRevision: risk.revision, warningAcknowledged: true })
      ).toBe(true)
    } finally {
      cleanup()
      owner.destroy()
      await cleanupNativeCommitTestHarness()
      vi.unstubAllGlobals()
    }
  }
)

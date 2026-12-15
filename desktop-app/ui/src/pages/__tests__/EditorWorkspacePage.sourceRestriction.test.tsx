// @vitest-environment jsdom
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { EditorDocumentOwner } from '@lib/editor/documentOwner'
import type { DocumentEditorEntry } from '@lib/editor/documentOwner'
import type { EditorEntry } from '@lib/editor/registry.types'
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

const owners: EditorDocumentOwner[] = []

afterEach(async () => {
  cleanup()
  commandLoader.load = null
  for (const owner of owners.splice(0)) owner.destroy()
  await cleanupNativeCommitTestHarness()
})

async function openEditor(text: string, name = 'note.md') {
  const resourceId = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
  const composition = await createEditorProducerComposition({ resourceId, name, text })
  const owner = new EditorDocumentOwner()
  owners.push(owner)
  owner.publish((await composition.session()) as never, owner.capture())
  const { workspace, registry } = owner.getWorkspace()!
  const identity = workspace.identity
  let entryId = ''
  const read = vi.fn(async (budget: { remainingMs: number; wallCutoffMs: number }) => {
    const result = await composition.bridge.editorRead({
      workspace: identity,
      entryIncarnation: entryId,
      requestId: crypto.randomUUID(),
      drive: 'main',
      resourceId,
      uri: composition.uri,
      ...budget,
    })
    return result
  })
  let nextSequence = 1
  const admitted = owner.admitReadEntry(
    identity.workspaceIncarnation,
    registry.begin()!,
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
  const save = (intent?: 'ordinary' | 'recovery') =>
    reader.startSave({
      intent,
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
          text: snapshot.text,
          codec: snapshot.codec,
          ifMatch: snapshot.ifMatch,
          ...budget,
        }),
    })
  await act(async () => {
    reader.start()
  })
  await waitFor(() => expect(reader.view()).toMatchObject({ kind: 'visible' }))
  render(
    <EditorWorkspacePage
      entry={admitted.entry as EditorEntry<DocumentEditorEntry>}
      name={name}
      isCurrent={() => true}
      subscribe={owner.subscribe}
      snapshot={owner.getSnapshot}
      hasCloseDecisionHold={owner.hasCloseDecisionHold}
      eligibilityRevision={() => 0}
      save={save}
      retry={() => reader.startReload()}
      resolveConflict={receipt => {
        reader.continueObserved(receipt, () => true)
      }}
    />
  )
  const editor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: `Edit ${name}` })
  function startObservation(next: string) {
    const before = read.mock.calls.length
    composition.server.externalWrite(next)
    act(() => {
      expect(reader.deliver(nextSequence++)).toBe(true)
    })
    return before
  }
  async function observe(next: string) {
    const before = startObservation(next)
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(before + 1)
      expect(reader.status()).not.toBe('loading')
    })
  }
  return { reader, editor, observe, composition, read, save }
}

it('Zach R4-L2: restricted formatting never reaches the native replacement API', async () => {
  const { reader, editor, observe } = await openEditor('a\nb')
  const replace = vi.spyOn(editor, 'setRangeText')
  try {
    const bold = await screen.findByRole<HTMLButtonElement>('button', { name: 'Bold' })
    editor.focus()
    editor.setSelectionRange(0, 1)
    fireEvent.click(bold)
    await waitFor(() => expect(editor.value).toBe('**a**\nb'))
    expect(replace).toHaveBeenCalledTimes(1)
    await observe('bad\r\nmix\nfile')
    expect(reader.sourceRestrictionState()).toBe('unsupported_newlines')
    expect(bold.disabled).toBe(true)
    editor.focus()
    editor.setSelectionRange(2, 3)
    replace.mockClear()
    await act(async () => {
      fireEvent.keyDown(editor, {
        key: 'b',
        ...(navigator.platform.toLowerCase().includes('mac')
          ? { metaKey: true }
          : { ctrlKey: true }),
      })
      await new Promise(done => setTimeout(done, 0))
    })
    expect(editor.value).toBe('**a**\nb')
    expect(reader.view()).toMatchObject({ kind: 'visible', text: '**a**\nb' })
    expect(replace).not.toHaveBeenCalled()
  } finally {
    replace.mockRestore()
  }
})

it.each([
  ['retained restriction', false],
  ['cleared restriction', true],
] as const)(
  'Zach R4-L2: a held command expires across %s on the same textarea',
  async (_name, clear) => {
    const { reader, editor, observe } = await openEditor('a\nb')
    const bold = await screen.findByRole<HTMLButtonElement>('button', { name: 'Bold' })
    const catalog = await import('../../lib/editor/markdownCommandsCatalog')
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    commandLoader.load = vi.fn(async () => {
      await held
      return catalog
    })
    const replace = vi.spyOn(editor, 'setRangeText')
    try {
      editor.focus()
      editor.setSelectionRange(0, 1)
      fireEvent.click(bold)
      expect(commandLoader.load).toHaveBeenCalledOnce()
      await observe('bad\r\nmix\nfile')
      expect(reader.sourceRestrictionState()).toBe('unsupported_newlines')
      expect(editor.readOnly).toBe(true)
      if (clear) {
        await observe('a\nb')
        expect(reader.sourceRestrictionState()).toBeNull()
        expect(editor.readOnly).toBe(false)
        expect(bold.disabled).toBe(false)
      }
      expect(screen.getByRole('textbox', { name: 'Edit note.md' })).toBe(editor)
      expect(reader.view()).toMatchObject({ kind: 'visible', text: 'a\nb', revision: 0 })
      await act(async () => release())
      expect.soft(replace).not.toHaveBeenCalled()
      expect(reader.view()).toMatchObject({ kind: 'visible', text: 'a\nb', revision: 0 })
      expect(editor.value).toBe('a\nb')
      replace.mockClear()
      if (!clear) await observe('a\nb')
      editor.setSelectionRange(0, 1)
      fireEvent.click(bold)
      await waitFor(() => expect(editor.value).toBe('**a**\nb'))
      expect(replace).toHaveBeenCalledOnce()
    } finally {
      release()
      replace.mockRestore()
    }
  }
)

it.each(['note.md', 'note.txt'])('removes only the standalone header Reload for %s', async name => {
  await openEditor('accepted source', name)
  const header = within(screen.getByRole('banner'))
  expect(header.getByRole('button', { name: 'Save' })).toBeTruthy()
  if (name.endsWith('.md')) expect(header.getByRole('button', { name: 'Preview' })).toBeTruthy()
  else expect(header.queryByRole('button', { name: 'Preview' })).toBeNull()
  expect(header.queryByRole('button', { name: /^Reload$/ })).toBeNull()
})

it('offers contextual Retry only after a failed retained observation', async () => {
  const { reader, editor, observe, composition, read } = await openEditor('a\nb')
  const fetch = composition.fetcher.getMockImplementation()!
  let failContent = true
  let release!: () => void
  const heldContent = new Promise<void>(resolve => (release = resolve))
  composition.fetcher.mockImplementation(async (input, init) => {
    const url = String(input)
    if (failContent && !new URL(url).pathname.endsWith('/gfs/resolve')) {
      failContent = false
      const response = new Response(null, { status: 503 })
      Object.defineProperty(response, 'url', { value: url })
      return response
    }
    if (!new URL(url).pathname.endsWith('/gfs/resolve')) await heldContent
    return fetch(input, init)
  })
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  fireEvent.change(editor, { target: { value: 'accepted draft' } })
  await observe('a\nb')
  expect(reader.status()).toBe('retryable')
  expect(editor.value).toBe('accepted draft')
  const retry = screen.getByRole<HTMLButtonElement>('button', { name: 'Retry' })
  expect(retry.disabled).toBe(false)
  expect(within(screen.getByRole('banner')).queryByRole('button', { name: 'Retry' })).toBeNull()
  retry.focus()
  try {
    fireEvent.click(retry)
    expect(document.activeElement).toBe(editor)
    expect(screen.getByText('Checking the current file version…')).toBeTruthy()
  } finally {
    release()
  }
  await waitFor(() => expect(reader.status()).toBe('ready'))
  expect(read).toHaveBeenCalledTimes(3)
  expect(editor.value).toBe('accepted draft')
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
})

it.each([
  {
    title: 'unsupported newlines, then Reload',
    next: 'bad\r\nmix\nfile',
    reason: 'unsupported_newlines',
    notice: 'unsupported newline',
    recovery: 'Reload this version',
  },
  {
    title: 'incompatible codec, then Continue',
    next: 'different\r\nfile',
    reason: 'incompatible_source',
    notice: 'type or encoding changed',
    recovery: 'Continue editing',
  },
  {
    title: 'unsupported newlines, then Discard',
    next: 'bad\r\nmix\nfile',
    reason: 'unsupported_newlines',
    notice: 'unsupported newline',
    recovery: 'Discard',
  },
] as const)(
  'Zach R4-L3: a real CAS conflict with $title exits receiptless loading',
  async ({ next, reason, notice, recovery }) => {
    const { reader, editor, composition, read, save } = await openEditor('a\nb')
    fireEvent.change(editor, { target: { value: 'accepted draft' } })
    composition.server.externalWrite(next)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(reader.saveResult()).toMatchObject({ kind: 'conflict' }))
    const fetchCurrent = await screen.findByRole('button', { name: 'Fetch current version' })
    expect(read).toHaveBeenCalledTimes(1)
    fireEvent.click(fetchCurrent)
    await waitFor(() => expect(reader.sourceRestrictionState()).toBe(reason))
    expect(read).toHaveBeenCalledTimes(2)
    expect(reader.saveResult()).toMatchObject({ kind: 'conflict' })
    expect(composition.server.current().text).toBe(next)
    expect(editor.value).toBe('accepted draft')
    expect(save('ordinary')).toBe('unavailable')
    expect(save('recovery')).toBe('unavailable')
    expect(composition.requests.filter(request => request.method === 'PUT')).toEqual([
      expect.objectContaining({ ifMatch: 1 }),
    ])
    expect(screen.queryByText('Loading the current server version before you choose.')).toBeNull()
    const workspace = screen.getByRole('region', { name: 'note.md editor' })
    expect(within(workspace).getByRole<HTMLTextAreaElement>('textbox').readOnly).toBe(true)
    expect(editor.disabled).toBe(false)
    expect(screen.getAllByRole('status').some(status => status.textContent?.includes(notice))).toBe(
      true
    )
    editor.focus()
    editor.setSelectionRange(0, editor.value.length)
    expect(
      fireEvent.keyDown(editor, {
        key: 'c',
        ...(navigator.platform.toLowerCase().includes('mac')
          ? { metaKey: true }
          : { ctrlKey: true }),
      })
    ).toBe(true)
    expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe('accepted draft')
    expect(reader.hasConflictChoice()).toBe(false)

    if (recovery === 'Discard') {
      act(() => {
        expect(reader.discardVisibleDraft()).toBe(true)
      })
      expect(editor.value).toBe('a\nb')
      expect(reader.hasUnresolvedText()).toBe(false)
      expect(composition.server.current().text).toBe(next)
    } else {
      const compatible = 'compatible\nserver version'
      composition.server.externalWrite(compatible)
      fireEvent.click(screen.getByRole('button', { name: 'Fetch current version' }))
      const dialog = await screen.findByRole('dialog', { name: 'Resolve file change' })
      const action = await within(dialog).findByRole<HTMLButtonElement>('button', {
        name: recovery,
      })
      await waitFor(() => expect(action.disabled).toBe(false))
      expect(read).toHaveBeenCalledTimes(3)
      expect(reader.conflictObservation()).toEqual({ text: compatible, version: 3 })
      fireEvent.click(action)
      expect(editor.value).toBe(recovery === 'Continue editing' ? 'accepted draft' : compatible)
      expect(reader.hasConflictChoice()).toBe(recovery === 'Continue editing')
      expect(composition.server.current().text).toBe(compatible)
    }
    expect(composition.requests.filter(request => request.method === 'PUT')).toHaveLength(1)
  }
)

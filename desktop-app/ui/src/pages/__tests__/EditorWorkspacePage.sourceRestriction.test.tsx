// @vitest-environment jsdom
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { EditorDocumentOwner } from '@lib/editor/documentOwner'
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

async function openEditor(text: string, name = 'note.md', isFileWatchRejected?: () => boolean) {
  const resourceId = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
  const composition = await createEditorProducerComposition({ resourceId, name, text })
  const owner = new EditorDocumentOwner()
  owners.push(owner)
  owner.publish((await composition.session()) as never, owner.capture())
  const { workspace, registry } = owner.getWorkspace()!
  const identity = workspace.identity
  let entryId = ''
  const access = { read: true, expose: true }
  let closeRevision = 0
  type Read = Awaited<ReturnType<typeof composition.bridge.editorRead>>
  let nextReadHold: { reached: (result: Read) => void; continue: Promise<void> } | null = null
  const read = vi.fn(async (budget: { remainingMs: number; wallCutoffMs: number }) => {
    const hold = nextReadHold
    nextReadHold = null
    const result = await composition.bridge.editorRead({
      workspace: identity,
      entryIncarnation: entryId,
      requestId: crypto.randomUUID(),
      drive: 'main',
      resourceId,
      uri: composition.uri,
      ...budget,
    })
    if (hold) {
      hold.reached(result)
      await hold.continue
    }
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
      canRead: () => access.read,
      canExpose: () => access.expose,
      sourceReplacementCloseFence: () => (owner.hasCloseDecisionHold() ? null : closeRevision),
      accepts: () => true,
      onSessionExpired: () => {},
    }
  )
  if (admitted.kind !== 'admitted') throw new Error('expected editor admission')
  const { entry } = admitted
  entryId = entry.id
  const { reader } = entry.value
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
  const page = (
    <EditorWorkspacePage
      entry={entry}
      name={name}
      isCurrent={() => true}
      subscribe={owner.subscribe}
      snapshot={owner.getSnapshot}
      hasCloseDecisionHold={owner.hasCloseDecisionHold}
      isFileWatchRejected={isFileWatchRejected}
      eligibilityRevision={() => 0}
      save={save}
      retry={() => reader.startReload()}
      resolveConflict={receipt => {
        reader.continueObserved(receipt, () => true)
      }}
    />
  )
  let mounted = render(page)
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
  function holdNextRead() {
    if (nextReadHold) throw new Error('a read is already held')
    let reached!: (result: Read) => void
    let release!: () => void
    const arrived = new Promise<Read>(resolve => (reached = resolve))
    const continueRead = new Promise<void>(resolve => (release = resolve))
    nextReadHold = { reached, continue: continueRead }
    return { arrived, release }
  }
  function holdCloseDecision() {
    closeRevision += 1
    return owner.holdCloseDecision(entry.workspaceId, entry.id)
  }
  return {
    reader,
    editor,
    observe,
    startObservation,
    holdNextRead,
    holdCloseDecision,
    unmount: () => mounted.unmount(),
    remount: () => {
      mounted = render(page)
    },
    access,
    owner,
    composition,
    read,
    save,
  }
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
  expect(screen.queryByRole('button', { name: 'Check file' })).toBeNull()
  if (name.endsWith('.md')) expect(header.getByRole('button', { name: 'Preview' })).toBeTruthy()
  else expect(header.queryByRole('button', { name: 'Preview' })).toBeNull()
  expect(header.queryByRole('button', { name: /^Reload$/ })).toBeNull()
})

it('Zach R5-M2: healthy Markdown Preview keeps the approved header and layout', async () => {
  await openEditor('accepted source')
  expect(screen.queryByRole('button', { name: 'Check file' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  const header = within(screen.getByRole('banner'))
  expect(header.getByRole('button', { name: 'Edit' })).toBeTruthy()
  expect(header.getByRole('button', { name: 'Save' })).toBeTruthy()
  expect(header.queryByRole('button', { name: 'Reload' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Check file' })).toBeNull()
})

it('Zach R5-M2: Markdown Preview can Check file after lost Save and a failed check', async () => {
  const { reader, editor, composition, read } = await openEditor('a\nb')
  composition.server.setSaveMode('lost')
  fireEvent.change(editor, { target: { value: 'accepted draft' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(reader.saveResult()).toMatchObject({ kind: 'unknown' }))
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  expect(screen.queryByRole('textbox')).toBeNull()
  const fetch = composition.fetcher.getMockImplementation()!
  composition.fetcher.mockImplementation(async (input, init) => {
    const url = String(input)
    if (!new URL(url).pathname.endsWith('/gfs/resolve')) {
      composition.fetcher.mockImplementation(fetch)
      const unavailable = new Response(null, { status: 503 })
      Object.defineProperty(unavailable, 'url', { value: url })
      return unavailable
    }
    return fetch(input, init)
  })
  fireEvent.click(screen.getByRole('button', { name: 'Check file' }))
  await waitFor(() => expect(reader.status()).toBe('retryable'))
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  expect(read).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByRole('button', { name: 'Check file' }))
  await waitFor(() => expect(reader.hasUnresolvedText()).toBe(false))
  expect(read).toHaveBeenCalledTimes(3)
  expect(screen.queryByRole('button', { name: 'Check file' })).toBeNull()
  expect(screen.getByText('The Save result is unknown.')).toBeTruthy()
  expect(reader.hasConflictChoice()).toBe(false)
  expect(composition.requests.filter(request => request.method === 'PUT')).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  expect(screen.getByRole('textbox')).toHaveProperty('value', 'accepted draft')
})

it('Zach R5-M2: a Check file click rechecks its reason after focus moves', async () => {
  let rejected = true
  const { editor, composition, read } = await openEditor('a\nb', 'note.md', () => rejected)
  const action = screen.getByRole('button', { name: 'Check file' })
  action.focus()
  editor.addEventListener(
    'focus',
    () => {
      rejected = false
    },
    { once: true }
  )
  fireEvent.click(action)
  expect(document.activeElement).toBe(editor)
  expect(rejected).toBe(false)
  expect(read).toHaveBeenCalledTimes(1)
  expect(composition.requests.filter(request => request.method === 'PUT')).toHaveLength(0)
})

it.each(['authority loss', 'later explicit Save'] as const)(
  'Zach R5-M2: a held Check file respects %s',
  async transition => {
    const { reader, editor, access, composition, holdNextRead, read } = await openEditor(
      'a\nb',
      'note.md',
      () => true
    )
    fireEvent.change(editor, { target: { value: 'accepted draft' } })
    const held = holdNextRead()
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Check file' }))
      expect(await held.arrived).toMatchObject({ kind: 'content', version: 1 })
      expect(read).toHaveBeenCalledTimes(2)
      expect(editor.value).toBe('accepted draft')
      expect(composition.requests.filter(request => request.method === 'PUT')).toHaveLength(0)
      if (transition === 'authority loss') {
        access.read = false
        access.expose = false
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
        await waitFor(() => expect(reader.saveResult()).toMatchObject({ kind: 'saved' }))
        expect(composition.requests.filter(request => request.method === 'PUT')).toHaveLength(1)
      }
      await act(async () => held.release())
      if (transition === 'authority loss') {
        expect(screen.queryByRole('textbox')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Check file' })).toBeNull()
        expect(composition.requests.filter(request => request.method === 'PUT')).toHaveLength(0)
      } else {
        expect(reader.status()).toBe('inconclusive')
        expect(reader.view()).toMatchObject({ text: 'accepted draft', verifiedFloor: 2 })
        expect(reader.hasConflictChoice()).toBe(false)
      }
    } finally {
      held.release()
    }
  }
)

it.each([false, true])(
  'offers contextual Retry only after a failed retained observation (write restricted=%s)',
  async writeRestricted => {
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
    if (writeRestricted) {
      act(() => expect(reader.restrictWrite()).toBe(true))
      await waitFor(() => expect(editor.disabled).toBe(true))
    }
    await observe('a\nb')
    expect(reader.status()).toBe('retryable')
    expect(editor.value).toBe('accepted draft')
    const retry = screen.getByRole<HTMLButtonElement>('button', { name: 'Retry' })
    expect(retry.disabled).toBe(false)
    expect(within(screen.getByRole('banner')).queryByRole('button', { name: 'Retry' })).toBeNull()
    retry.focus()
    try {
      fireEvent.click(retry)
      const status = screen.getByText('Checking the current file version…')
      expect(document.activeElement).toBe(writeRestricted ? status : editor)
    } finally {
      release()
    }
    await waitFor(() => expect(reader.status()).toBe('ready'))
    expect(read).toHaveBeenCalledTimes(3)
    expect(editor.value).toBe('accepted draft')
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  }
)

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
    expect(screen.queryByRole('button', { name: 'Check file' })).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Fetch current version' })).toHaveLength(1)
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

it.each([
  ['clean LF to CRLF', 'a\nb', 'different\r\ntext', false],
  ['clean CRLF to no-newline', 'a\r\nb', 'one line now', false],
  ['dirty CRLF until Discard and a fresh observation', 'a\r\nb', 'one line now', true],
] as const)(
  'Zach R4-M1: an exact replacement is reachable for %s',
  async (_scenario, text, next, dirty) => {
    const { reader, editor, observe } = await openEditor(text)
    if (dirty) fireEvent.change(editor, { target: { value: 'unsaved work' } })
    await observe(next)
    expect(reader.sourceRestrictionState()).toBe('incompatible_source')
    expect(editor.readOnly).toBe(true)
    expect(editor.disabled).toBe(false)
    expect(editor.value).toBe(dirty ? 'unsaved work' : 'a\nb')
    if (dirty) {
      expect(screen.queryByRole('button', { name: 'Use current version' })).toBeNull()
      act(() => {
        expect(reader.discardVisibleDraft()).toBe(true)
      })
      expect(editor.value).toBe('a\nb')
      expect(reader.hasUnresolvedText()).toBe(false)
      expect(screen.queryByRole('button', { name: 'Use current version' })).toBeNull()
      await observe(next)
    } else await observe(next)
    expect(editor.value).toBe('a\nb')
    expect(reader.sourceRestrictionState()).toBe('incompatible_source')
    const useCurrent = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Use current version',
    })
    expect(useCurrent.disabled).toBe(false)
    fireEvent.click(useCurrent)
    expect(editor.value).toBe(next.replaceAll('\r\n', '\n'))
    expect(reader.sourceRestrictionState()).toBeNull()
    fireEvent.change(editor, { target: { value: 'accepted input' } })
    expect(reader.view()).toMatchObject({ kind: 'visible', text: 'accepted input' })
  }
)

it('Zach R4-M1: a held read that started while dirty cannot become fresh evidence after Discard', async () => {
  const { reader, editor, observe, startObservation, holdNextRead, composition, read } =
    await openEditor('a\nb')
  fireEvent.change(editor, { target: { value: 'accepted dirty draft' } })
  expect(reader.hasUnresolvedText()).toBe(true)
  const held = holdNextRead()
  try {
    expect(startObservation('held\r\nversion')).toBe(1)
    expect(await held.arrived).toMatchObject({ kind: 'content', version: 2 })
    expect(reader.status()).toBe('loading')
    act(() => {
      expect(reader.discardVisibleDraft()).toBe(true)
    })
    expect(editor.value).toBe('a\nb')
    expect(reader.hasUnresolvedText()).toBe(false)
    await act(async () => held.release())
    await waitFor(() => expect(reader.sourceRestrictionState()).toBe('incompatible_source'))
    expect(read).toHaveBeenCalledTimes(2)
    expect(editor.value).toBe('a\nb')
    expect(screen.queryByRole('button', { name: 'Use current version' })).toBeNull()
    await observe('fresh\r\nversion')
    expect(read).toHaveBeenCalledTimes(3)
    const useCurrent = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Use current version',
    })
    expect(useCurrent.disabled).toBe(false)
    fireEvent.click(useCurrent)
    expect(editor.value).toBe('fresh\nversion')
    expect(reader.sourceRestrictionState()).toBeNull()
    expect(reader.hasConflictChoice()).toBe(false)
    expect(composition.requests.filter(request => request.method === 'PUT')).toHaveLength(0)
  } finally {
    held.release()
  }
})

it('does not publish a replacement between settlement and a kept watch, and saves with the freshly accepted codec', async () => {
  const { reader, editor, observe, startObservation, holdNextRead, composition, read, owner } =
    await openEditor('a\nb')
  const offered = () => screen.queryByRole('button', { name: 'Use current version' })
  const first = holdNextRead()
  let followUp: ReturnType<typeof holdNextRead> | undefined
  const intermediateReceipts: object[] = []
  const unsubscribe = owner.subscribe(() => {
    const view = reader.view()
    if (view.kind === 'visible' && view.verifiedFloor === 2) {
      const receipt = reader.captureSourceReplacement(() => 0)
      if (receipt) intermediateReceipts.push(receipt)
    }
  })
  try {
    startObservation('intermediate\r\nversion')
    expect(await first.arrived).toMatchObject({ kind: 'content', version: 2 })
    followUp = holdNextRead()
    startObservation('latest\r\nversion')
    expect(read).toHaveBeenCalledTimes(2)
    await act(async () => first.release())
    expect(await followUp.arrived).toMatchObject({ kind: 'content', version: 3 })
    expect(offered()).toBeNull()
    expect(intermediateReceipts).toEqual([])
    expect(editor.value).toBe('a\nb')
    await act(async () => followUp?.release())
    await waitFor(() => expect(offered()).toBeTruthy())
    expect(read).toHaveBeenCalledTimes(3)
    expect(editor.value).toBe('a\nb')
    fireEvent.click(offered()!)
    expect(editor.value).toBe('latest\nversion')
    expect(reader.hasConflictChoice()).toBe(false)
    expect(composition.requests.filter(request => request.method === 'PUT')).toHaveLength(0)
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(editor, { target: { value: 'edited\nwith accepted codec' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(composition.server.current()).toEqual({
        text: 'edited\r\nwith accepted codec',
        version: 4,
      })
    )
    expect(composition.requests.filter(request => request.method === 'PUT')).toEqual([
      expect.objectContaining({ ifMatch: 3 }),
    ])
    await waitFor(() => expect(reader.hasActiveSave()).toBe(false))
    await observe('compatible\r\nnext')
    expect(reader.sourceRestrictionState()).toBeNull()
  } finally {
    unsubscribe()
    first.release()
    followUp?.release()
  }
})

it.each(['newer watch', 'close hold cycle', 'read authority loss'] as const)(
  'rejects an earlier replacement receipt after %s',
  async cause => {
    const { reader, editor, observe, holdCloseDecision, access, composition } =
      await openEditor('a\nb')
    await observe('candidate\r\nversion')
    const receipt = reader.captureSourceReplacement(() => 0)
    expect(receipt).not.toBeNull()
    expect(editor.value).toBe('a\nb')
    if (cause === 'newer watch') {
      await observe('newer\r\nversion')
    } else if (cause === 'close hold cycle') {
      act(() => {
        const hold = holdCloseDecision()
        hold.release()
      })
      expect(screen.queryByRole('button', { name: 'Use current version' })).toBeNull()
    } else {
      access.read = false
    }
    act(() => expect(reader.useSourceReplacement(receipt!, () => true)).toBe(false))
    expect(editor.value).toBe('a\nb')
    expect(reader.hasConflictChoice()).toBe(false)
    expect(composition.requests.filter(request => request.method === 'PUT')).toHaveLength(0)
    access.read = true
    act(() => expect(reader.useSourceReplacement(receipt!, () => true)).toBe(false))
    await observe('fresh\r\nversion')
    const current = screen.getByRole('button', { name: 'Use current version' })
    fireEvent.click(current)
    expect(editor.value).toBe('fresh\nversion')
    expect(reader.sourceRestrictionState()).toBeNull()
  }
)

it('keeps an adapter change restricted even after a subsequent coherent observation', async () => {
  const { reader, editor, observe, composition } = await openEditor('a\nb')
  await observe('eligible\r\nversion')
  const receipt = reader.captureSourceReplacement(() => 0)
  expect(receipt).not.toBeNull()
  composition.server.externalRename('note.txt')
  await observe('adapter\r\nchanged')
  expect(reader.sourceRestrictionState()).toBe('incompatible_source')
  expect(screen.queryByRole('button', { name: 'Use current version' })).toBeNull()
  act(() => expect(reader.useSourceReplacement(receipt!, () => true)).toBe(false))
  expect(editor.value).toBe('a\nb')
  expect(editor.readOnly).toBe(true)
})

it('requires a fresh observation after retiring unresolved remote Save risk', async () => {
  const { reader, editor, composition, observe } = await openEditor('a\nb')
  fireEvent.change(editor, { target: { value: 'attempted change' } })
  composition.server.setSaveMode('lost')
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(reader.saveResult()).toEqual({ kind: 'unknown' }))
  expect(composition.server.current()).toEqual({ text: 'attempted change', version: 2 })
  const risk = reader.captureSaveRisk()
  expect(risk.requiresWarning).toBe(true)
  act(() => {
    expect(
      reader.discardVisibleDraft({ riskRevision: risk.revision, warningAcknowledged: true })
    ).toBe(true)
  })
  expect(editor.value).toBe('a\nb')
  expect(reader.captureSaveRisk().requiresWarning).toBe(true)
  await observe('verified\r\nnewer')
  expect(reader.captureSaveRisk().requiresWarning).toBe(false)
  expect(reader.sourceRestrictionState()).toBe('incompatible_source')
  expect(screen.queryByRole('button', { name: 'Use current version' })).toBeNull()
  await observe('eligible\r\nnewer')
  fireEvent.click(screen.getByRole('button', { name: 'Use current version' }))
  expect(editor.value).toBe('eligible\nnewer')
  expect(composition.requests.filter(request => request.method === 'PUT')).toHaveLength(1)
})

it('captures a new replacement receipt when returning to a retained restricted entry', async () => {
  const { reader, editor, observe, unmount, remount } = await openEditor('a\nb')
  await observe('earlier\r\nversion')
  const earlier = reader.captureSourceReplacement(() => 0)
  expect(earlier).not.toBeNull()
  unmount()
  await observe('latest\r\nversion')
  expect(reader.sourceRestrictionState()).toBe('incompatible_source')
  expect(reader.view()).toMatchObject({ kind: 'visible', text: 'a\nb' })
  remount()
  const returned = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Edit note.md' })
  expect(returned).not.toBe(editor)
  expect(returned.value).toBe('a\nb')
  act(() => expect(reader.useSourceReplacement(earlier!, () => true)).toBe(false))
  const action = screen.getByRole('button', { name: 'Use current version' })
  expect(fireEvent.keyDown(action, { key: 'Enter', repeat: true })).toBe(false)
  expect(fireEvent.keyDown(action, { key: 'Enter', isComposing: true })).toBe(false)
  expect(returned.value).toBe('a\nb')
  fireEvent.click(action)
  expect(returned.value).toBe('latest\nversion')
  expect(returned.readOnly).toBe(false)
})

it.each(['active Save', 'current overwrite choice'] as const)(
  'requires another authorized observation after a source change read during %s',
  async barrier => {
    const { reader, editor, composition, observe } = await openEditor('a\nb')
    fireEvent.change(editor, { target: { value: 'edited draft' } })
    let release!: () => void
    const heldSave = new Promise<void>(resolve => (release = resolve))
    try {
      if (barrier === 'active Save') {
        composition.server.setSaveGate(() => heldSave)
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
        await waitFor(() =>
          expect(composition.requests.filter(request => request.method === 'PUT')).toHaveLength(1)
        )
        expect(reader.hasActiveSave()).toBe(true)
      } else {
        await observe('current\nversion')
        const dialog = screen.getByRole('dialog', { name: 'Resolve file change' })
        fireEvent.click(within(dialog).getByRole('button', { name: 'Continue editing' }))
        expect(reader.hasConflictChoice()).toBe(true)
      }
      fireEvent.change(editor, { target: { value: 'a\nb' } })
      expect(editor.value).toBe('a\nb')
      expect(reader.hasUnresolvedText()).toBe(true)
      await observe('blocked\r\nversion')
      expect(reader.sourceRestrictionState()).toBe('incompatible_source')
      expect(screen.queryByRole('button', { name: 'Use current version' })).toBeNull()
      await act(async () => release())
      await waitFor(() => expect(reader.hasUnresolvedText()).toBe(false))
      expect(screen.queryByRole('button', { name: 'Use current version' })).toBeNull()
      await observe('eligible\r\nversion')
      fireEvent.click(screen.getByRole('button', { name: 'Use current version' }))
      expect(editor.value).toBe('eligible\nversion')
      expect(reader.hasConflictChoice()).toBe(false)
      expect(composition.requests.filter(request => request.method === 'PUT')).toHaveLength(
        barrier === 'active Save' ? 1 : 0
      )
    } finally {
      release()
    }
  }
)

it('Zach R5-M1: Check file preserves a restricted draft and restores permitted input', async () => {
  const { reader, editor, composition, read, observe } = await openEditor('a\nb')
  fireEvent.change(editor, { target: { value: 'accepted draft' } })
  await observe('bad\r\nmix\nfile')
  expect(editor.readOnly).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Check file' }))
  await waitFor(() => expect(reader.status()).toBe('restricted'))
  expect(read).toHaveBeenCalledTimes(3)
  expect(editor.value).toBe('accepted draft')
  expect(editor.readOnly).toBe(true)
  expect(screen.queryByRole('button', { name: 'Use current version' })).toBeNull()
  composition.server.externalWrite('a\nb')
  fireEvent.click(screen.getByRole('button', { name: 'Check file' }))
  await waitFor(() => expect(editor.readOnly).toBe(false))
  expect(read).toHaveBeenCalledTimes(4)
  expect(editor.value).toBe('accepted draft')
  expect(screen.queryByRole('button', { name: 'Check file' })).toBeNull()
  expect(reader.hasConflictChoice()).toBe(false)
  expect(composition.requests.filter(request => request.method === 'PUT')).toHaveLength(0)
})

it('revokes the candidate when a read offers different bytes at its verified version', async () => {
  const { reader, editor, read, observe } = await openEditor('a\nb')
  const initial = await read.mock.results[0]!.value
  if (initial.kind !== 'content') throw new Error('expected the initial producer result')
  await observe('candidate\r\nversion')
  const version = reader.view()
  if (version.kind !== 'visible') throw new Error('expected visible candidate')
  const receipt = reader.captureSourceReplacement(() => 0)
  expect(receipt).not.toBeNull()
  read.mockResolvedValueOnce({ ...initial, version: version.verifiedFloor })
  await observe('newer\r\nactual version')
  expect(reader.status()).toBe('inconclusive')
  expect(reader.view()).toMatchObject({ text: 'a\nb', verifiedFloor: version.verifiedFloor })
  expect(screen.queryByRole('button', { name: 'Use current version' })).toBeNull()
  act(() => expect(reader.useSourceReplacement(receipt!, () => true)).toBe(false))
  expect(editor.value).toBe('a\nb')
  fireEvent.click(screen.getByRole('button', { name: 'Check file' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Use current version' }))
  expect(editor.value).toBe('newer\nactual version')
})

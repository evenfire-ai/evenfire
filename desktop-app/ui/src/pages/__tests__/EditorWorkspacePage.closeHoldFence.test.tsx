// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { EditorDocumentOwner } from '@lib/editor/documentOwner'
import type { DocumentEditorEntry } from '@lib/editor/documentOwner'
import type { EditorEntry } from '@lib/editor/registry.types'
import { EditorWorkspacePage } from '../EditorWorkspacePage'

afterEach(cleanup)

const editorService = {
  environmentKey: 'dev',
  restRouteBase: 'https://service.example.test',
  configuredRpcOrigin: null,
}
const memberSession = (sessionGeneration: number) =>
  ({
    authenticated: true,
    me: { id: 'member' },
    sessionGeneration,
    sandboxUiSessionEpoch: 1,
    editorService,
  }) as never

const settle = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

const conflictSave = (reader: DocumentEditorEntry['reader']) =>
  reader.startSave({
    budgetMs: 5000,
    canSave: () => true,
    eligibilityRevision: () => 0,
    canAttribute: () => true,
    attributionRevision: () => 0,
    send: async () => ({ kind: 'conflict' }),
  })

it.each([
  [
    'an authenticated publication without its principal',
    { authenticated: true, me: null, sessionGeneration: 2, sandboxUiSessionEpoch: 1 },
  ],
  [
    'a same-lifetime rejected publication',
    {
      authenticated: true,
      me: { id: 'other-member' },
      sessionGeneration: 2,
      sandboxUiSessionEpoch: 1,
      editorService,
    },
  ],
])(
  'keeps a conflict deferred behind the open close decision across %s and restoration',
  async (_event, fence) => {
    const owner = new EditorDocumentOwner()
    owner.publish(memberSession(1), owner.capture())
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
    let closeHold: ReturnType<EditorDocumentOwner['holdCloseDecision']> | undefined
    try {
      await act(async () => {
        reader.start()
        await settle()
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
      fireEvent.change(await screen.findByRole('textbox', { name: 'Edit note.md' }), {
        target: { value: 'local draft' },
      })
      await waitFor(() => expect(reader.hasUnresolvedText()).toBe(true))
      // The App's tab close displays its decision and holds it for this exact entry.
      act(() => {
        closeHold = owner.holdCloseDecision(workspaceId, entry.id)
      })
      const token = closeHold!.token

      await act(async () => {
        owner.publish(fence as never, owner.capture())
        await settle()
      })
      expect(reader.view()).toEqual({ kind: 'concealed' })
      expect(owner.classifyEntry(workspaceId, entry.id)).toBe('live')

      await act(async () => {
        owner.publish(memberSession(2), owner.capture())
        reader.start()
        await settle()
      })
      await waitFor(() =>
        expect(reader.view()).toMatchObject({ kind: 'visible', text: 'local draft' })
      )
      await act(async () => {
        conflictSave(reader)
        await settle()
      })
      expect(reader.saveResult()).toEqual({ kind: 'conflict' })
      // Only the close decision is displayed: the page defers its conflict dialog.
      expect(screen.queryAllByRole('dialog')).toHaveLength(0)
      expect(reader.hasConflictDecisionOpen()).toBe(false)
      expect(owner.canCompleteCloseDecision(token)).toBe(true)

      // Cancel on the close decision then presents exactly one conflict dialog.
      act(() => closeHold!.release())
      expect(await screen.findByRole('dialog', { name: 'Resolve file change' })).toBeTruthy()
      expect(screen.getAllByRole('dialog')).toHaveLength(1)
      expect(reader.hasConflictDecisionOpen()).toBe(true)
    } finally {
      closeHold?.release()
      cleanup()
      owner.destroy()
    }
  }
)

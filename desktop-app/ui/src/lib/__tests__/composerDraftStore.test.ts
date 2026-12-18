import { afterEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import {
  cancelPendingResourceComposerPrefill,
  claimPendingResourceComposerPrefill,
  clearAllComposerDrafts,
  clearComposerDraft,
  clearComposerDraftOwner,
  completeComposerDraftHandoff,
  discardComposerDraft,
  finishComposerDraftSend,
  getComposerDraft,
  getComposerDraftOwnerConflict,
  getComposerDraftOwnerRevision,
  getComposerDraftRevision,
  hasComposerAttachmentOwnerContent,
  isComposerDraftOwnerAttachmentLive,
  isComposerDraftOwnerRetired,
  isSavedComposerDraftRevisionCurrent,
  moveComposerDraftOwnerToSaved,
  releaseComposerDraftForWorkspaceTab,
  releaseMovedComposerDraftReturn,
  resetComposerDraftStore,
  restoreMovedComposerDraft,
  setComposerAttachmentOwnerOccupied,
  setComposerDraft,
  setResourceComposerPrefill,
  subscribeComposerDraft,
  syncComposerDraftOwners,
} from '../composerDraftStore'
import { prefillNewConversationWithGfsResource } from '../gfsConversationPrefill'
import { createWorkspaceTabsState, openFilesTab } from '../workspaceTabs'

afterEach(() => {
  resetComposerDraftStore()
})

describe('composerDraftStore', () => {
  it('counts retained attachments as blank occupancy and clears that occupancy when the owner retires', () => {
    const ownerId = 'attachment-occupied-blank'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))

    setComposerAttachmentOwnerOccupied(ownerId, true)
    expect(hasComposerAttachmentOwnerContent(ownerId)).toBe(true)
    expect(hasComposerAttachmentOwnerContent('other-owner')).toBe(false)

    syncComposerDraftOwners([])
    expect(hasComposerAttachmentOwnerContent(ownerId)).toBe(false)
  })

  it('checks a moved empty saved cell without accepting an absent or discarded binding', () => {
    const ownerId = 'empty-moved-owner'
    expect(isSavedComposerDraftRevisionCurrent('chat-a', 'agent-a', 0)).toBe(false)
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'chat-a', 0)).toBe(true)
    expect(clearComposerDraftOwner(ownerId, 0)).toBe(true)
    expect(isSavedComposerDraftRevisionCurrent('chat-a', 'agent-a', 0)).toBe(true)
    expect(isSavedComposerDraftRevisionCurrent('chat-a', 'agent-b', 0)).toBe(false)
    discardComposerDraft('agent-a', 'chat-a')
    expect(isSavedComposerDraftRevisionCurrent('chat-a', 'agent-a', 0)).toBe(false)
  })

  it('rejects return to an empty moved cell after all drafts are cleared', () => {
    const ownerId = 'moved-owner-before-global-clear'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    expect(setComposerDraft(null, 'accepted', 'agent-a', ownerId)).toBe(true)
    const acceptedRevision = getComposerDraftOwnerRevision(ownerId)
    expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'chat-a', acceptedRevision)).toBe(true)
    expect(clearComposerDraftOwner(ownerId, acceptedRevision)).toBe(true)
    const clearRevision = getComposerDraftRevision('chat-a', 'agent-a')
    expect(isSavedComposerDraftRevisionCurrent('chat-a', 'agent-a', clearRevision)).toBe(true)

    clearAllComposerDrafts()

    expect(restoreMovedComposerDraft('chat-a', 'agent-a', ownerId, clearRevision, 'old')).toBe(
      false
    )
    expect(getComposerDraft('chat-a', 'agent-a')).toBe('')
  })

  it('returns a moved payload only to its unchanged saved pair after the editor detaches', () => {
    const ownerId = 'moved-owner-after-detach'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    expect(setComposerDraft(null, 'accepted', 'agent-a', ownerId)).toBe(true)
    const acceptedRevision = getComposerDraftOwnerRevision(ownerId)
    expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'chat-a', acceptedRevision)).toBe(true)
    expect(clearComposerDraftOwner(ownerId, acceptedRevision)).toBe(true)
    const clearRevision = getComposerDraftRevision('chat-a', 'agent-a')
    syncComposerDraftOwners([])
    expect(restoreMovedComposerDraft('chat-a', 'agent-b', ownerId, clearRevision, 'old')).toBe(
      false
    )
    expect(restoreMovedComposerDraft('chat-b', 'agent-a', ownerId, clearRevision, 'old')).toBe(
      false
    )
    expect(restoreMovedComposerDraft('chat-a', 'agent-a', ownerId, clearRevision, 'accepted')).toBe(
      true
    )
    expect(getComposerDraft('chat-a', 'agent-a')).toBe('accepted')
    expect(restoreMovedComposerDraft('chat-a', 'agent-a', ownerId, clearRevision, 'old')).toBe(
      false
    )
    discardComposerDraft('agent-a', 'chat-a')
    expect(restoreMovedComposerDraft('chat-a', 'agent-a', ownerId, clearRevision, 'old')).toBe(
      false
    )
    expect(getComposerDraft('chat-a', 'agent-a')).toBe('')
  })

  it('does not return a moved empty payload to a foreign saved cell at the same revision', () => {
    const ownerA = 'empty-owner-a'
    const ownerB = 'empty-owner-b'
    syncComposerDraftOwners(
      [ownerA, ownerB],
      [],
      new Map([
        [ownerA, 'agent-a'],
        [ownerB, 'agent-b'],
      ])
    )
    expect(moveComposerDraftOwnerToSaved(ownerA, 'agent-a', 'chat-a', 0)).toBe(true)
    expect(moveComposerDraftOwnerToSaved(ownerB, 'agent-b', 'chat-b', 0)).toBe(true)
    expect(clearComposerDraftOwner(ownerA, 0)).toBe(true)
    expect(clearComposerDraftOwner(ownerB, 0)).toBe(true)
    syncComposerDraftOwners([])

    expect(restoreMovedComposerDraft('chat-b', 'agent-b', ownerA, 0, 'wrong destination')).toBe(
      false
    )
    expect(getComposerDraft('chat-b', 'agent-b')).toBe('')
    expect(restoreMovedComposerDraft('chat-a', 'agent-a', ownerA, 0, 'right destination')).toBe(
      true
    )
  })

  it('releases only the matching moved return authority when an attempt ends', () => {
    const ownerId = 'moved-owner-with-return-authority'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'chat-a', 0)).toBe(true)
    expect(clearComposerDraftOwner(ownerId, 0)).toBe(true)
    releaseMovedComposerDraftReturn(ownerId, 'agent-a', 'chat-b')
    expect(restoreMovedComposerDraft('chat-a', 'agent-a', ownerId, 0, '')).toBe(true)
    releaseMovedComposerDraftReturn(ownerId, 'agent-a', 'chat-a')
    expect(restoreMovedComposerDraft('chat-a', 'agent-a', ownerId, 0, 'late')).toBe(false)
    expect(getComposerDraft('chat-a', 'agent-a')).toBe('')
  })

  it('clears a pending send when reset allows a workspace owner id to be reused', () => {
    const ownerId = 'reused-after-store-reset'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    expect(setComposerDraft(null, 'submitted draft', 'agent-a', ownerId)).toBe(true)
    const revision = getComposerDraftRevision(null, 'agent-a', ownerId)
    expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'chat-a', revision)).toBe(true)

    resetComposerDraftStore()
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    expect(setComposerDraft(null, 'new owner input', 'agent-a', ownerId)).toBe(true)
    expect(getComposerDraft(null, 'agent-a', ownerId)).toBe('new owner input')

    syncComposerDraftOwners([])
    expect(setComposerDraft(null, 'late old owner input', 'agent-a', ownerId)).toBe(false)
    expect(getComposerDraft(null, 'agent-a', ownerId)).toBe('')
  })

  it('terminally discards only the exact saved agent and chat binding', () => {
    setComposerDraft('shared-id', 'agent a text', 'agent-a')
    setComposerDraft('shared-id', 'agent b text', 'agent-b')

    discardComposerDraft('agent-a', 'shared-id')

    expect(getComposerDraft('shared-id', 'agent-a')).toBe('')
    expect(setComposerDraft('shared-id', 'late agent a write', 'agent-a')).toBe(false)
    expect(getComposerDraft('shared-id', 'agent-b')).toBe('agent b text')

    const ownerId = 'deleted-owner'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    setComposerDraft(null, 'owner-bound text', 'agent-a', ownerId)
    expect(
      moveComposerDraftOwnerToSaved(
        ownerId,
        'agent-a',
        'shared-id',
        getComposerDraftRevision(null, 'agent-a', ownerId)
      )
    ).toBe(true)
    discardComposerDraft('agent-a', 'shared-id')
    expect(setComposerDraft(null, 'late owner-bound write', 'agent-a', ownerId)).toBe(false)
    clearAllComposerDrafts()
    expect(setComposerDraft('shared-id', 'late post-clear write', 'agent-a')).toBe(false)
  })

  it('moves one blank cell to its saved binding without changing revision and rejects its retired writer', () => {
    const ownerId = 'blank-birth-a'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    setComposerDraft(null, 'typed before send', 'agent-a', ownerId)
    const capturedRevision = getComposerDraftRevision(null, 'agent-a', ownerId)

    expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'chat-a', capturedRevision)).toBe(true)
    expect(getComposerDraft(null, 'agent-a', ownerId)).toBe('typed before send')
    expect(getComposerDraftRevision(null, 'agent-a', ownerId)).toBe(capturedRevision)

    setComposerDraft(null, 'newer follow-up', 'agent-a', ownerId)
    expect(getComposerDraft('chat-a', 'agent-a')).toBe('newer follow-up')
    expect(getComposerDraftRevision('chat-a', 'agent-a')).toBeGreaterThan(capturedRevision)

    syncComposerDraftOwners([])
    expect(clearComposerDraftOwner(ownerId, capturedRevision)).toBe(false)
    completeComposerDraftHandoff(ownerId, 'chat-a', 'agent-a')
    expect(setComposerDraft(null, 'late stale input', 'agent-a', ownerId)).toBe(false)
    expect(getComposerDraft('chat-a', 'agent-a')).toBe('newer follow-up')
  })

  it('notifies the still-mounted blank editor when its moved saved cell changes', () => {
    const ownerId = 'blank-birth-same-frame'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    setComposerDraft(null, 'submitted text', 'agent-a', ownerId)
    const revision = getComposerDraftRevision(null, 'agent-a', ownerId)
    let notifications = 0
    const unsubscribe = subscribeComposerDraft(null, () => notifications++, 'agent-a', ownerId)

    expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'chat-a', revision)).toBe(true)
    const beforeFollowup = notifications
    expect(setComposerDraft(null, 'typed in the commit gap', 'agent-a', ownerId)).toBe(true)
    expect(notifications).toBeGreaterThan(beforeFollowup)
    expect(getComposerDraft('chat-a', 'agent-a')).toBe('typed in the commit gap')

    unsubscribe()
  })

  it('completes the handoff for the exact saved agent and chat pair', () => {
    const ownerId = 'blank-birth-complete-handoff'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    setComposerDraft(null, 'submitted text', 'agent-a', ownerId)
    const revision = getComposerDraftRevision(null, 'agent-a', ownerId)
    expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'chat-a', revision)).toBe(true)

    syncComposerDraftOwners([], [{ ownerId, chatId: 'chat-a' }])
    completeComposerDraftHandoff(ownerId, 'chat-b', 'agent-a')
    expect(setComposerDraft(null, 'still current', 'agent-a', ownerId)).toBe(true)

    const capturedRevision = getComposerDraftOwnerRevision(ownerId)
    expect(setComposerDraft('chat-a', 'newer current text', 'agent-a')).toBe(true)
    expect(clearComposerDraftOwner(ownerId, capturedRevision)).toBe(false)
    completeComposerDraftHandoff(ownerId, 'chat-a', 'agent-a')
    expect(setComposerDraft(null, 'late stale input', 'agent-a', ownerId)).toBe(false)
    expect(getComposerDraft('chat-a', 'agent-a')).toBe('newer current text')
  })

  it('retires a pending handoff when a saved-chat retry consumes its draft', () => {
    const ownerId = 'blank-birth-retry-after-handoff'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    expect(setComposerDraft(null, 'retry this text', 'agent-a', ownerId)).toBe(true)
    const revision = getComposerDraftOwnerRevision(ownerId)
    expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'chat-retry', revision)).toBe(true)

    // A failure after promotion can leave Navigation between the blank and
    // saved owner publications. The mounted saved composer completes its
    // handoff, then a successful retry clears through the saved chat key.
    syncComposerDraftOwners([])
    completeComposerDraftHandoff(ownerId, 'chat-retry', 'agent-a')
    expect(isComposerDraftOwnerRetired(ownerId)).toBe(false)
    expect(clearComposerDraft('chat-retry', 'agent-a', 'saved-chat-tab')).toBe(true)
    expect(isComposerDraftOwnerRetired(ownerId)).toBe(true)
    expect(setComposerDraft(null, 'late closed-tab edit', 'agent-a', ownerId)).toBe(false)
    expect(getComposerDraft('chat-retry', 'agent-a')).toBe('')
  })

  it('does not clear a pending handoff through a different saved chat target', () => {
    const ownerId = 'blank-birth-chat-scope'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    expect(setComposerDraft(null, 'chat A text', 'agent-a', ownerId)).toBe(true)
    const revision = getComposerDraftOwnerRevision(ownerId)
    expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'chat-a', revision)).toBe(true)
    syncComposerDraftOwners([])

    expect(setComposerDraft('chat-b', 'chat B text', 'agent-a')).toBe(true)
    expect(clearComposerDraft('chat-b', 'agent-a', ownerId)).toBe(true)
    expect(getComposerDraft('chat-a', 'agent-a')).toBe('chat A text')
    expect(getComposerDraft('chat-b', 'agent-a')).toBe('')
    expect(isComposerDraftOwnerRetired(ownerId)).toBe(false)

    expect(clearComposerDraft('chat-a', 'agent-a', 'saved-chat-tab')).toBe(true)
    expect(isComposerDraftOwnerRetired(ownerId)).toBe(true)
  })

  it('preserves a newer saved-chat edit while finalizing the completed handoff', () => {
    const ownerId = 'blank-birth-preserve-edit-after-handoff'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    expect(setComposerDraft(null, 'accepted draft', 'agent-a', ownerId)).toBe(true)
    const acceptedRevision = getComposerDraftOwnerRevision(ownerId)
    expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'chat-edit', acceptedRevision)).toBe(
      true
    )
    syncComposerDraftOwners([])
    completeComposerDraftHandoff(ownerId, 'chat-edit', 'agent-a')
    expect(setComposerDraft('chat-edit', 'newer saved edit', 'agent-a')).toBe(true)

    expect(clearComposerDraft('chat-edit', 'agent-a', 'saved-chat-tab', acceptedRevision)).toBe(
      false
    )
    expect(getComposerDraft('chat-edit', 'agent-a')).toBe('newer saved edit')
    expect(isComposerDraftOwnerRetired(ownerId)).toBe(true)
    expect(setComposerDraft(null, 'late stale edit', 'agent-a', ownerId)).toBe(false)
  })

  it('rejects an old agent writer while retaining the same blank cell across A to B to A', () => {
    const ownerId = 'blank-birth-retarget'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    expect(setComposerDraft(null, 'text and @mention', 'agent-a', ownerId)).toBe(true)
    const revision = getComposerDraftRevision(null, 'agent-a', ownerId)

    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-b']]))
    expect(getComposerDraft(null, 'agent-b', ownerId)).toBe('text and @mention')
    expect(getComposerDraftRevision(null, 'agent-b', ownerId)).toBe(revision)
    expect(setComposerDraft(null, 'stale agent A edit', 'agent-a', ownerId)).toBe(false)

    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    expect(getComposerDraft(null, 'agent-a', ownerId)).toBe('text and @mention')
    expect(getComposerDraftRevision(null, 'agent-a', ownerId)).toBe(revision)
  })

  it('consumes an unchanged live owner revision across retargeting and preserves newer edits', () => {
    const ownerId = 'blank-birth-consume-after-retarget'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    expect(setComposerDraft(null, 'accepted text', 'agent-a', ownerId)).toBe(true)
    const capturedRevision = getComposerDraftOwnerRevision(ownerId)

    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-b']]))
    expect(getComposerDraftOwnerRevision(ownerId)).toBe(capturedRevision)
    expect(clearComposerDraftOwner(ownerId, capturedRevision)).toBe(true)
    expect(getComposerDraft(null, 'agent-b', ownerId)).toBe('')
    expect(getComposerDraftOwnerRevision(ownerId)).toBeGreaterThan(capturedRevision)

    expect(setComposerDraft(null, 'new accepted text', 'agent-b', ownerId)).toBe(true)
    const newerRevision = getComposerDraftOwnerRevision(ownerId)
    expect(clearComposerDraftOwner(ownerId, capturedRevision)).toBe(false)
    expect(getComposerDraft(null, 'agent-b', ownerId)).toBe('new accepted text')
    expect(getComposerDraftOwnerRevision(ownerId)).toBe(newerRevision)

    const promotedOwnerId = 'blank-birth-consume-after-promotion'
    syncComposerDraftOwners([promotedOwnerId], [], new Map([[promotedOwnerId, 'agent-a']]))
    expect(setComposerDraft(null, 'promoted text', 'agent-a', promotedOwnerId)).toBe(true)
    const promotedRevision = getComposerDraftOwnerRevision(promotedOwnerId)
    expect(
      moveComposerDraftOwnerToSaved(promotedOwnerId, 'agent-a', 'chat-a', promotedRevision)
    ).toBe(true)

    syncComposerDraftOwners([])
    completeComposerDraftHandoff(promotedOwnerId, 'chat-a', 'agent-a')
    expect(isComposerDraftOwnerRetired(promotedOwnerId)).toBe(false)
    expect(getComposerDraftOwnerRevision(promotedOwnerId)).toBe(promotedRevision)
    expect(clearComposerDraftOwner(promotedOwnerId, promotedRevision)).toBe(true)
    expect(getComposerDraft('chat-a', 'agent-a')).toBe('')
    expect(isComposerDraftOwnerRetired(promotedOwnerId)).toBe(false)
    finishComposerDraftSend('chat-a', 'agent-a', promotedOwnerId)
    expect(isComposerDraftOwnerRetired(promotedOwnerId)).toBe(true)

    const editedOwnerId = 'blank-birth-preserve-newer-edit-after-promotion'
    syncComposerDraftOwners([editedOwnerId], [], new Map([[editedOwnerId, 'agent-a']]))
    expect(setComposerDraft(null, 'accepted text', 'agent-a', editedOwnerId)).toBe(true)
    const acceptedRevision = getComposerDraftOwnerRevision(editedOwnerId)
    expect(
      moveComposerDraftOwnerToSaved(editedOwnerId, 'agent-a', 'chat-b', acceptedRevision)
    ).toBe(true)
    syncComposerDraftOwners([], [{ ownerId: editedOwnerId, chatId: 'chat-b' }])
    completeComposerDraftHandoff(editedOwnerId, 'chat-b', 'agent-a')
    expect(setComposerDraft('chat-b', 'newer follow-up', 'agent-a')).toBe(true)
    expect(clearComposerDraftOwner(editedOwnerId, acceptedRevision)).toBe(false)
    expect(getComposerDraft('chat-b', 'agent-a')).toBe('newer follow-up')
    finishComposerDraftSend('chat-b', 'agent-a', editedOwnerId)
    expect(isComposerDraftOwnerRetired(editedOwnerId)).toBe(true)
  })

  it('withdraws the blank owner after send without interrupting its saved-chat handoff', () => {
    const ownerId = 'blank-birth-withdraw-after-send'
    syncComposerDraftOwners([ownerId], [], new Map([[ownerId, 'agent-a']]))
    expect(setComposerDraft(null, 'accepted text', 'agent-a', ownerId)).toBe(true)
    const revision = getComposerDraftOwnerRevision(ownerId)
    expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'chat-a', revision)).toBe(true)
    syncComposerDraftOwners([], [{ ownerId, chatId: 'chat-a' }])

    const listener = vi.fn()
    const unsubscribe = subscribeComposerDraft('chat-a', listener, 'agent-a', ownerId)
    finishComposerDraftSend('chat-a', 'agent-a', ownerId)

    expect(listener).toHaveBeenCalledOnce()
    expect(isComposerDraftOwnerRetired(ownerId)).toBe(true)
    expect(getComposerDraft(null, 'agent-a', ownerId)).toBe('')
    expect(setComposerDraft(null, 'late blank edit', 'agent-a', ownerId)).toBe(false)
    expect(getComposerDraft('chat-a', 'agent-a', ownerId)).toBe('accepted text')
    expect(setComposerDraft('chat-a', 'saved follow-up', 'agent-a', ownerId)).toBe(true)
    expect(getComposerDraft('chat-a', 'agent-a', ownerId)).toBe('saved follow-up')

    unsubscribe()
    syncComposerDraftOwners([])
    expect(getComposerDraft('chat-a', 'agent-a')).toBe('saved follow-up')
  })

  it('retires the prior blank birth on an email-only principal navigation reset without a global clear', () => {
    const priorWorkspace = createWorkspaceTabsState('chat-tab-1', 'agent-a')
    const priorOwner = priorWorkspace.tabs[0]!.draftOwnerId!
    syncComposerDraftOwners([priorOwner], [], new Map([[priorOwner, 'agent-a']]))
    setComposerDraft(null, 'principal A private text', 'agent-a', priorOwner)

    // App keys this reset by id plus email while the draft hook's passive clear
    // is keyed by user id. Model the same id with the new email as Navigation's
    // existing reset to a fresh blank birth, without calling clearAllComposerDrafts.
    const nextPrincipalWorkspace = createWorkspaceTabsState('chat-tab-1', 'agent-a')
    const nextOwner = nextPrincipalWorkspace.tabs[0]!.draftOwnerId!
    expect(nextOwner).not.toBe(priorOwner)
    syncComposerDraftOwners([nextOwner], [], new Map([[nextOwner, 'agent-a']]))

    expect(isComposerDraftOwnerRetired(priorOwner)).toBe(true)
    expect(getComposerDraft(null, 'agent-a', priorOwner)).toBe('')
    expect(setComposerDraft(null, 'late prior principal input', 'agent-a', priorOwner)).toBe(false)
    expect(getComposerDraft(null, 'agent-a', nextOwner)).toBe('')
    expect(setComposerDraft(null, 'fresh principal input', 'agent-a', nextOwner)).toBe(true)
    expect(getComposerDraft(null, 'agent-a', nextOwner)).toBe('fresh principal input')
  })

  it('returns an empty string for a chat with no draft', () => {
    expect(getComposerDraft('chat-1')).toBe('')
    expect(getComposerDraft(null)).toBe('')
  })

  it('stores and reads drafts independently per chat', () => {
    setComposerDraft('chat-1', 'hello')
    setComposerDraft('chat-2', 'world')
    expect(getComposerDraft('chat-1')).toBe('hello')
    expect(getComposerDraft('chat-2')).toBe('world')
  })

  it('keys a null chatId under the shared no-chat bucket', () => {
    setComposerDraft(null, 'pending')
    expect(getComposerDraft(null)).toBe('pending')
  })

  it('keeps a pending resource prefill visible and claimable only by its destination tab', () => {
    setResourceComposerPrefill('tab-a', 'gfs://main/resource', null)

    expect(getComposerDraft(null, undefined, 'tab-a')).toBe('gfs://main/resource')
    expect(getComposerDraft(null, 'agent-b', 'tab-b')).toBe('')
    claimPendingResourceComposerPrefill('tab-b', 'agent-b')
    expect(getComposerDraft(null, 'agent-b', 'tab-b')).toBe('')

    claimPendingResourceComposerPrefill('tab-a', 'agent-a')
    expect(getComposerDraft(null, 'agent-a', 'tab-a')).toBe('gfs://main/resource')
    expect(getComposerDraft(null, 'agent-a', 'tab-b')).toBe('')
  })

  it('preserves the first pending resource prefill when requests repeat for one tab', () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 16 }), { minLength: 2, maxLength: 6 }),
        suffixes => {
          resetComposerDraftStore()
          const requests = suffixes.map((suffix, index) => `gfs://main/${index}-${suffix}`)
          const first = requests[0]
          if (first === undefined) throw new Error('the generated request list must be non-empty')
          const retries = requests.slice(1)

          expect(setResourceComposerPrefill('tab-a', first, null)).toBe(true)
          for (const retry of retries) {
            expect(setResourceComposerPrefill('tab-a', retry, null)).toBe(false)
          }

          claimPendingResourceComposerPrefill('tab-a', 'agent-a')
          expect(getComposerDraft(null, 'agent-a', 'tab-a')).toBe(first)
          expect(getComposerDraft(null, 'agent-a', 'tab-b')).toBe('')
        }
      ),
      { numRuns: 100 }
    )
  })

  it('rejects a resource prefill aimed at a retired birth while a fresh birth is live', () => {
    const retiredBirth = 'prefill-retired-birth'
    const freshBirth = 'prefill-fresh-birth'
    const resourceUri = `gfs://main/${'a'.repeat(32)}`
    const sourceTab = openFilesTab(createWorkspaceTabsState('seed-chat'), {
      id: 'prefill-source',
      path: resourceUri,
    }).tabs.find(tab => tab.id === 'prefill-source')!

    syncComposerDraftOwners([retiredBirth], [], new Map([[retiredBirth, 'agent-a']]))
    syncComposerDraftOwners([])
    syncComposerDraftOwners([freshBirth], [], new Map([[freshBirth, 'agent-a']]))

    expect(isComposerDraftOwnerRetired(retiredBirth)).toBe(true)
    expect(prefillNewConversationWithGfsResource(sourceTab, 'agent-a', retiredBirth)).toBe(false)
    expect(getComposerDraft(null, 'agent-a', retiredBirth)).toBe('')
    expect(getComposerDraft(null, 'agent-a', freshBirth)).toBe('')
    expect(prefillNewConversationWithGfsResource(sourceTab, 'agent-a', freshBirth)).toBe(true)
    expect(getComposerDraft(null, 'agent-a', freshBirth)).toBe(resourceUri)
  })

  it('keeps an existing tab draft when a pending resource prefill is claimed', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 24 }), suffix => {
        resetComposerDraftStore()
        const existing = `existing draft:${suffix}`
        const pending = `gfs://main/pending-${suffix}`

        expect(setResourceComposerPrefill('tab-a', existing, 'agent-a')).toBe(true)
        expect(setResourceComposerPrefill('tab-a', pending, null)).toBe(false)
        expect(setResourceComposerPrefill('tab-b', 'gfs://main/sibling', 'agent-a')).toBe(true)

        claimPendingResourceComposerPrefill('tab-a', 'agent-a')

        expect(getComposerDraft(null, 'agent-a', 'tab-a')).toBe(existing)
        expect(getComposerDraft(null, 'agent-a', 'tab-b')).toBe('gfs://main/sibling')
        expect(getComposerDraft(null, undefined, 'tab-a')).toBe(existing)
      }),
      { numRuns: 100 }
    )
  })

  it('preserves a legacy agent draft beside its new tab resource prefill', () => {
    setComposerDraft(null, 'existing draft', 'agent-a')
    expect(setResourceComposerPrefill('tab-a', 'gfs://main/resource', 'agent-a')).toBe(true)

    expect(getComposerDraft(null, 'agent-a')).toBe('existing draft')
    expect(getComposerDraft(null, 'agent-a', 'tab-a')).toBe('gfs://main/resource')
  })

  it('keeps one draft and revision across agent changes within one tab owner', () => {
    expect(setResourceComposerPrefill('reused-tab', 'gfs://main/agent-a', 'agent-a')).toBe(true)
    const revisionA = getComposerDraftRevision(null, 'agent-a', 'reused-tab')

    expect(setComposerDraft(null, 'draft for agent B', 'agent-b', 'reused-tab')).toBe(true)

    expect(getComposerDraft(null, 'agent-a', 'reused-tab')).toBe('draft for agent B')
    expect(getComposerDraft(null, 'agent-b', 'reused-tab')).toBe('draft for agent B')
    expect(getComposerDraftRevision(null, 'agent-a', 'reused-tab')).toBeGreaterThan(revisionA)
    expect(getComposerDraftRevision(null, 'agent-b', 'reused-tab')).toBe(
      getComposerDraftRevision(null, 'agent-a', 'reused-tab')
    )

    expect(clearComposerDraft(null, 'agent-a', 'reused-tab')).toBe(true)
    expect(getComposerDraft(null, 'agent-a', 'reused-tab')).toBe('')
    expect(getComposerDraft(null, 'agent-b', 'reused-tab')).toBe('')
  })

  it('keeps the legacy draft out of a workspace tab until that tab claims the key', () => {
    setComposerDraft(null, 'legacy draft', 'agent-a')

    expect(getComposerDraft(null, 'agent-a', 'tab-a')).toBe('')
    expect(setComposerDraft(null, 'workspace draft', 'agent-a', 'tab-a')).toBe(true)
    expect(getComposerDraft(null, 'agent-a', 'tab-a')).toBe('workspace draft')
    expect(getComposerDraft(null, 'agent-a')).toBe('legacy draft')

    expect(clearComposerDraft(null, 'agent-a', 'tab-a')).toBe(true)
    expect(getComposerDraft(null, 'agent-a', 'tab-a')).toBe('')
    expect(getComposerDraft(null, 'agent-a')).toBe('legacy draft')
  })

  it('isolates resource drafts for two blank tabs using the same agent', () => {
    expect(setResourceComposerPrefill('tab-a', 'gfs://main/a', 'agent-a')).toBe(true)
    expect(setResourceComposerPrefill('tab-b', 'gfs://main/b', 'agent-a')).toBe(true)

    expect(getComposerDraft(null, 'agent-a', 'tab-a')).toBe('gfs://main/a')
    expect(getComposerDraft(null, 'agent-a', 'tab-b')).toBe('gfs://main/b')
    expect(setComposerDraft(null, 'edited A', 'agent-a', 'tab-a')).toBe(true)
    setComposerDraft(null, 'edited B', 'agent-a', 'tab-b')
    expect(getComposerDraft(null, 'agent-a', 'tab-a')).toBe('edited A')
    expect(getComposerDraft(null, 'agent-a', 'tab-b')).toBe('edited B')
    clearComposerDraft(null, 'agent-a', 'tab-b')
    expect(getComposerDraft(null, 'agent-a', 'tab-a')).toBe('edited A')
    expect(getComposerDraft(null, 'agent-a', 'tab-b')).toBe('')
    clearComposerDraft(null, 'agent-a', 'tab-a')
    expect(getComposerDraft(null, 'agent-a', 'tab-a')).toBe('')
  })

  it('keeps a tabless legacy write independent from another tab resource draft', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.string().map(value => `replacement:${value}`),
        (ownerSuffix, replacement) => {
          resetComposerDraftStore()
          const ownerTabId = `owner-${ownerSuffix}`
          const resourceUri = `gfs://main/${'a'.repeat(32)}`
          expect(setResourceComposerPrefill(ownerTabId, resourceUri, 'agent-a')).toBe(true)

          // A caller without a workspace identity reads and writes only the
          // separate legacy slot; it cannot access the tab-owned prefill.
          expect(getComposerDraft(null, 'agent-a')).toBe('')
          const accepted = setComposerDraft(null, replacement, 'agent-a')
          expect(accepted).toBe(true)
          expect(getComposerDraft(null, 'agent-a')).toBe(replacement)
          expect(getComposerDraft(null, 'agent-a', ownerTabId)).toBe(resourceUri)
        }
      )
    )
  })

  it('allows an explicit legacy key beside an unrelated pending prefill', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.string().map(value => `recovered:${value}`),
        (ownerSuffix, recoveryText) => {
          resetComposerDraftStore()
          const ownerTabId = `pending-owner-${ownerSuffix}`
          const resourceUri = `gfs://main/${'b'.repeat(32)}`
          expect(setResourceComposerPrefill(ownerTabId, resourceUri, null)).toBe(true)

          // A pending request has no draft key until its owning tab claims an agent.
          expect(setComposerDraft(null, recoveryText, 'agent-a')).toBe(true)
          expect(getComposerDraft(null, 'agent-a', ownerTabId)).toBe(resourceUri)
          expect(getComposerDraft(null, 'agent-a')).toBe(recoveryText)

          claimPendingResourceComposerPrefill(ownerTabId, 'agent-a')
          expect(getComposerDraft(null, 'agent-a', ownerTabId)).toBe(resourceUri)
          expect(getComposerDraft(null, 'agent-a')).toBe(recoveryText)
        }
      )
    )
  })

  it('clears an explicit legacy key without canceling an unrelated pending prefill', () => {
    setResourceComposerPrefill('pending-owner', `gfs://main/${'c'.repeat(32)}`, null)

    expect(clearComposerDraft(null, 'agent-a')).toBe(true)
    expect(getComposerDraft(null, 'agent-a', 'pending-owner')).toBe(`gfs://main/${'c'.repeat(32)}`)
    claimPendingResourceComposerPrefill('pending-owner', 'agent-a')
    expect(getComposerDraft(null, 'agent-a', 'pending-owner')).toBe(`gfs://main/${'c'.repeat(32)}`)
  })

  it('allows a second workspace tab to edit an independent same-agent draft', () => {
    const resourceUri = `gfs://main/${'d'.repeat(32)}`
    expect(setResourceComposerPrefill('owner-tab', resourceUri, 'agent-a')).toBe(true)

    expect(setComposerDraft(null, 'tab B text', 'agent-a', 'other-tab')).toBe(true)
    expect(getComposerDraft(null, 'agent-a', 'other-tab')).toBe('tab B text')
    expect(clearComposerDraft(null, 'agent-a', 'other-tab')).toBe(true)
    expect(getComposerDraft(null, 'agent-a', 'owner-tab')).toBe(resourceUri)
    expect(getComposerDraft(null, 'agent-a', 'other-tab')).toBe('')
  })

  it('keeps tabless clears confined to the legacy slot', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), ownerSuffix => {
        resetComposerDraftStore()
        const ownerTabId = `owner-${ownerSuffix}`
        const resourceUri = `gfs://main/${'a'.repeat(32)}`
        expect(setResourceComposerPrefill(ownerTabId, resourceUri, 'agent-a')).toBe(true)

        const cleared = clearComposerDraft(null, 'agent-a')
        expect(cleared).toBe(true)
        expect(getComposerDraft(null, 'agent-a', ownerTabId)).toBe(resourceUri)
      })
    )
  })

  it('releases only the closing tab’s claimed and pending resource drafts', () => {
    setResourceComposerPrefill('tab-a', 'gfs://main/a', 'agent-a')
    setComposerDraft(null, 'agent B draft', 'agent-b', 'tab-a')
    setResourceComposerPrefill('tab-b', 'gfs://main/b', 'agent-a')
    setResourceComposerPrefill('tab-pending', 'gfs://main/pending', null)

    releaseComposerDraftForWorkspaceTab('tab-a')

    expect(getComposerDraft(null, 'agent-a', 'tab-a')).toBe('')
    expect(getComposerDraft(null, 'agent-b', 'tab-a')).toBe('')
    expect(getComposerDraft(null, 'agent-a', 'tab-b')).toBe('gfs://main/b')
    expect(getComposerDraft(null, undefined, 'tab-pending')).toBe('gfs://main/pending')

    releaseComposerDraftForWorkspaceTab('tab-pending')
    expect(getComposerDraft(null, undefined, 'tab-pending')).toBe('')
  })

  it('preserves independent slots through generated write, clear, and release sequences', () => {
    const commandArbitrary = fc.record({
      actor: fc.constantFrom('tab-a' as const, 'tab-b' as const, 'legacy' as const),
      action: fc.constantFrom('write' as const, 'clear' as const, 'release' as const),
      value: fc.string({ maxLength: 24 }),
    })

    fc.assert(
      fc.property(fc.array(commandArbitrary, { maxLength: 40 }), commands => {
        resetComposerDraftStore()
        const key = 'agent-a'
        let legacyValue = 'legacy baseline'
        const tabDrafts = new Map<'tab-a' | 'tab-b', string>()

        expect(setComposerDraft(null, legacyValue, key)).toBe(true)
        expect(setResourceComposerPrefill('tab-a', 'gfs://main/a', key)).toBe(true)
        expect(setResourceComposerPrefill('tab-b', 'gfs://main/b', key)).toBe(true)
        tabDrafts.set('tab-a', 'gfs://main/a')
        tabDrafts.set('tab-b', 'gfs://main/b')

        for (const command of commands) {
          if (command.actor === 'legacy') {
            if (command.action === 'release') continue
            const accepted =
              command.action === 'write'
                ? setComposerDraft(null, command.value, key)
                : clearComposerDraft(null, key)
            expect(accepted).toBe(true)
            legacyValue = command.action === 'write' ? command.value : ''
          } else if (command.action === 'release') {
            releaseComposerDraftForWorkspaceTab(command.actor)
            tabDrafts.delete(command.actor)
          } else if (command.action === 'write') {
            const accepted = setComposerDraft(null, command.value, key, command.actor)
            expect(accepted).toBe(true)
            if (command.value) tabDrafts.set(command.actor, command.value)
            else tabDrafts.delete(command.actor)
          } else {
            const accepted = clearComposerDraft(null, key, command.actor)
            expect(accepted).toBe(true)
            tabDrafts.delete(command.actor)
          }

          expect(getComposerDraft(null, key, 'tab-a')).toBe(tabDrafts.get('tab-a') ?? '')
          expect(getComposerDraft(null, key, 'tab-b')).toBe(tabDrafts.get('tab-b') ?? '')
          expect(getComposerDraft(null, key)).toBe(legacyValue)
          expect(getComposerDraftOwnerConflict(null, key)).toBeNull()
        }
      })
    )
  })

  it('notifies only the owning tab when a delayed resource prefill is added or canceled', () => {
    const ownerListener = vi.fn()
    const otherListener = vi.fn()
    subscribeComposerDraft(null, ownerListener, 'agent-a', 'tab-a')
    subscribeComposerDraft(null, otherListener, 'agent-b', 'tab-b')

    setResourceComposerPrefill('tab-a', 'gfs://main/resource', null)
    expect(ownerListener).toHaveBeenCalledOnce()
    expect(otherListener).not.toHaveBeenCalled()
    cancelPendingResourceComposerPrefill('tab-a')
    expect(ownerListener).toHaveBeenCalledTimes(2)
    expect(otherListener).not.toHaveBeenCalled()
  })

  it('clears (deletes) the draft when set to an empty string', () => {
    setComposerDraft('chat-1', 'hello')
    setComposerDraft('chat-1', '')
    expect(getComposerDraft('chat-1')).toBe('')
  })

  it('notifies only the listener subscribed to the changed chat key', () => {
    const listener1 = vi.fn()
    const listener2 = vi.fn()
    subscribeComposerDraft('chat-1', listener1)
    subscribeComposerDraft('chat-2', listener2)

    setComposerDraft('chat-1', 'hi')

    expect(listener1).toHaveBeenCalledTimes(1)
    expect(listener2).not.toHaveBeenCalled()
  })

  it('does not notify when the value is unchanged', () => {
    setComposerDraft('chat-1', 'hi')
    const listener = vi.fn()
    subscribeComposerDraft('chat-1', listener)

    setComposerDraft('chat-1', 'hi')

    expect(listener).not.toHaveBeenCalled()
  })

  it('emits when a non-empty draft is cleared so subscribers update', () => {
    setComposerDraft('chat-1', 'hi')
    const listener = vi.fn()
    subscribeComposerDraft('chat-1', listener)

    setComposerDraft('chat-1', '')

    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('stops notifying after unsubscribe', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeComposerDraft('chat-1', listener)

    setComposerDraft('chat-1', 'a')
    unsubscribe()
    setComposerDraft('chat-1', 'b')

    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('clearComposerDraft removes a chat draft', () => {
    setComposerDraft('chat-1', 'hello')
    clearComposerDraft('chat-1')
    expect(getComposerDraft('chat-1')).toBe('')
  })

  it('isolates no-chat drafts by agent while preserving the legacy unscoped bucket', () => {
    setComposerDraft(null, 'agent-a draft', 'agent-a')
    setComposerDraft(null, 'agent-b draft', 'agent-b')
    setComposerDraft(null, 'legacy draft')

    expect(getComposerDraft(null, 'agent-a')).toBe('agent-a draft')
    expect(getComposerDraft(null, 'agent-b')).toBe('agent-b draft')
    expect(getComposerDraft(null)).toBe('legacy draft')

    clearComposerDraft(null, 'agent-a')
    expect(getComposerDraft(null, 'agent-a')).toBe('')
    expect(getComposerDraft(null, 'agent-b')).toBe('agent-b draft')
    expect(getComposerDraft(null)).toBe('legacy draft')
  })

  it('keeps a finished promoted blank retired and its saved binding while its saved chat stays bound', () => {
    const ownerId = 'promoted-blank'
    const owners = new Map([[ownerId, 'agent-a']])
    syncComposerDraftOwners([ownerId], [], owners)
    expect(setComposerDraft(null, 'first message', 'agent-a', ownerId)).toBe(true)
    const revision = getComposerDraftRevision(null, 'agent-a', ownerId)
    expect(moveComposerDraftOwnerToSaved(ownerId, 'agent-a', 'chat-a', revision)).toBe(true)
    finishComposerDraftSend('chat-a', 'agent-a', ownerId)
    expect(isComposerDraftOwnerRetired(ownerId)).toBe(true)
    // While promoted, the old blank's local attachments are not live.
    expect(isComposerDraftOwnerAttachmentLive(ownerId)).toBe(false)

    // The blank tab is gone from the live owners but the saved chat still carries
    // the binding: the owner must not be released and turn attachment-live again.
    syncComposerDraftOwners([], [{ ownerId, chatId: 'chat-a' }], new Map())

    expect(isComposerDraftOwnerRetired(ownerId)).toBe(true)
    expect(isComposerDraftOwnerAttachmentLive(ownerId)).toBe(false)
  })

  it('resetComposerDraftStore wipes all drafts and listeners', () => {
    const listener = vi.fn()
    subscribeComposerDraft('chat-1', listener)
    setComposerDraft('chat-1', 'hello')

    resetComposerDraftStore()

    expect(getComposerDraft('chat-1')).toBe('')
    setComposerDraft('chat-1', 'again')
    expect(listener).toHaveBeenCalledTimes(1) // only the pre-reset write
  })

  it('clears every agent draft for each workspace tab on principal cleanup', () => {
    setComposerDraft(null, 'agent A draft', 'agent-a', 'tab-shared')
    setComposerDraft(null, 'agent B draft', 'agent-b', 'tab-shared')
    setComposerDraft(null, 'other tab draft', 'agent-a', 'tab-other')
    setResourceComposerPrefill('tab-pending', 'gfs://main/pending', null)

    clearAllComposerDrafts()

    expect(getComposerDraft(null, 'agent-a', 'tab-shared')).toBe('')
    expect(getComposerDraft(null, 'agent-b', 'tab-shared')).toBe('')
    expect(getComposerDraft(null, 'agent-a', 'tab-other')).toBe('')
    expect(getComposerDraft(null, undefined, 'tab-pending')).toBe('')
  })
})

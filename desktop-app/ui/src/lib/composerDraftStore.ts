/**
 * Composer draft store — the single source of truth for unsent composer text,
 * keyed per saved chat and, for owned blank chats, per workspace birth.
 * Resource prefills that begin before agent selection are held by the exact
 * destination workspace tab and can only be claimed there.
 */

type Listener = () => void

type ResourcePrefill = { requestId: number; revision: number; uri: string }
type TabDraft = { key: string; value: string; requestId?: number }

/** Legacy no-chat key retained for callers that do not yet provide an agent. */
const NO_CHAT_DRAFT_KEY = '__no_chat__'
const drafts = new Map<string, string>()
let revision = 0
const revisions = new Map<string, number>()
const listenersByKey = new Map<string, Set<Listener>>()
const scopeListeners = new Set<Listener>()
let scopeGeneration = 0
const pendingResourcePrefillsByTab = new Map<string, ResourcePrefill>()
const tabDrafts = new Map<string, Map<string, TabDraft>>()
const tabRevisions = new Map<string, Map<string, number>>()
const liveWorkspaceDraftOwners = new Set<string>()
const agentByLiveWorkspaceDraftOwner = new Map<string, string | null>()
const retiredWorkspaceDraftOwners = new Set<string>()
const savedBindingByWorkspaceDraftOwner = new Map<string, string>()
const movedReturnBindingByOwner = new Map<string, string>()
const activeComposerHandoffs = new Set<string>()
const sendConsumptionPendingWorkspaceOwners = new Set<string>()
const occupiedComposerAttachmentOwners = new Set<string>()
const discardedSavedDrafts = new Set<string>()
let resourcePrefillRequestSequence = 0

function keyFor(chatId: string | null, agentRef?: string): string {
  if (chatId) {
    const agent = agentRef?.trim()
    return agent ? JSON.stringify([agent, chatId]) : chatId
  }
  const agent = agentRef?.trim()
  return agent ? `${NO_CHAT_DRAFT_KEY}:${agent}` : NO_CHAT_DRAFT_KEY
}

function ownerKeyFor(
  chatId: string | null,
  agentRef: string | undefined,
  workspaceTabId: string | null | undefined
): string {
  return chatId === null && workspaceTabId ? NO_CHAT_DRAFT_KEY : keyFor(chatId, agentRef)
}

function ownerBindingMatchesAgent(ownerId: string, agentRef: string | undefined): boolean {
  if (retiredWorkspaceDraftOwners.has(ownerId)) return false
  const savedBinding = savedBindingByWorkspaceDraftOwner.get(ownerId)
  if (savedBinding) {
    return Boolean(agentRef && savedBinding.startsWith(`[${JSON.stringify(agentRef)},`))
  }
  if (!liveWorkspaceDraftOwners.has(ownerId)) return true
  return agentByLiveWorkspaceDraftOwner.get(ownerId) === (agentRef ?? null)
}

function savedBindingForTarget(
  ownerId: string | null | undefined,
  chatId: string | null,
  agentRef: string | undefined
): string | undefined {
  if (!ownerId) return undefined
  const binding = savedBindingByWorkspaceDraftOwner.get(ownerId)
  if (chatId && binding !== keyFor(chatId, agentRef)) return undefined
  return binding
}

function tabListenerKey(tabId: string): string {
  return `__workspace_tab_draft__:${tabId}`
}

function emit(key: string): void {
  const listeners = listenersByKey.get(key)
  if (!listeners) return
  for (const listener of listeners) listener()
}

function setDraftByKey(key: string, value: string): boolean {
  if ((drafts.get(key) ?? '') === value) return false
  revisions.set(key, ++revision)
  if (value) drafts.set(key, value)
  else drafts.delete(key)
  emit(key)
  return true
}

function getTabDraft(tabId: string, key: string): TabDraft | undefined {
  return tabDrafts.get(tabId)?.get(key)
}

function setTabRevision(tabId: string, key: string): number {
  const nextRevision = ++revision
  let revisionsForTab = tabRevisions.get(tabId)
  if (!revisionsForTab) {
    revisionsForTab = new Map()
    tabRevisions.set(tabId, revisionsForTab)
  }
  revisionsForTab.set(key, nextRevision)
  return nextRevision
}

function setTabDraft(tabId: string, key: string, value: string, requestId?: number): void {
  const current = getTabDraft(tabId, key)
  if ((current?.value ?? '') === value) return
  setTabRevision(tabId, key)
  let draftsForTab = tabDrafts.get(tabId)
  if (value) {
    if (!draftsForTab) {
      draftsForTab = new Map()
      tabDrafts.set(tabId, draftsForTab)
    }
    const ownerRequestId = requestId ?? current?.requestId
    draftsForTab.set(key, {
      key,
      value,
      ...(ownerRequestId === undefined ? {} : { requestId: ownerRequestId }),
    })
  } else if (draftsForTab) {
    draftsForTab.delete(key)
    if (draftsForTab.size === 0) tabDrafts.delete(tabId)
  }
  emit(tabListenerKey(tabId))
  emit(key)
}

function removePendingResourcePrefill(tabId: string): void {
  if (!pendingResourcePrefillsByTab.delete(tabId)) return
  setTabRevision(tabId, NO_CHAT_DRAFT_KEY)
  emit(tabListenerKey(tabId))
}

/** Retire blank owners removed by an accepted Navigation publication. */
export function syncComposerDraftOwners(
  ownerIds: readonly string[],
  savedOwnerBindings: readonly { ownerId: string; chatId: string }[] = [],
  ownerAgents: ReadonlyMap<string, string | null> = new Map()
): void {
  const nextOwners = new Set(ownerIds.filter(Boolean))
  const savedOwners = new Map(savedOwnerBindings.map(binding => [binding.ownerId, binding.chatId]))
  for (const ownerId of liveWorkspaceDraftOwners) {
    if (nextOwners.has(ownerId)) continue
    if (sendConsumptionPendingWorkspaceOwners.has(ownerId)) continue
    const savedBinding = savedBindingByWorkspaceDraftOwner.get(ownerId)
    const savedChatId = savedOwners.get(ownerId)
    const savedAgent = agentByLiveWorkspaceDraftOwner.get(ownerId)
    if (
      savedBinding &&
      savedChatId &&
      savedAgent &&
      keyFor(savedChatId, savedAgent) === savedBinding
    )
      continue
    savedBindingByWorkspaceDraftOwner.delete(ownerId)
    retiredWorkspaceDraftOwners.add(ownerId)
    occupiedComposerAttachmentOwners.delete(ownerId)
    agentByLiveWorkspaceDraftOwner.delete(ownerId)
    releaseComposerDraftForWorkspaceTab(ownerId)
  }
  for (const [ownerId, savedBinding] of savedBindingByWorkspaceDraftOwner) {
    if (sendConsumptionPendingWorkspaceOwners.has(ownerId)) continue
    const chatId = savedOwners.get(ownerId)
    const agentRef = agentByLiveWorkspaceDraftOwner.get(ownerId)
    if (chatId && agentRef && keyFor(chatId, agentRef) === savedBinding) continue
    savedBindingByWorkspaceDraftOwner.delete(ownerId)
    retiredWorkspaceDraftOwners.add(ownerId)
    occupiedComposerAttachmentOwners.delete(ownerId)
    agentByLiveWorkspaceDraftOwner.delete(ownerId)
  }
  liveWorkspaceDraftOwners.clear()
  for (const ownerId of nextOwners) {
    if (retiredWorkspaceDraftOwners.has(ownerId)) movedReturnBindingByOwner.delete(ownerId)
    retiredWorkspaceDraftOwners.delete(ownerId)
    liveWorkspaceDraftOwners.add(ownerId)
    agentByLiveWorkspaceDraftOwner.set(ownerId, ownerAgents.get(ownerId) ?? null)
  }
}

export function isComposerDraftOwnerRetired(ownerId: string): boolean {
  return retiredWorkspaceDraftOwners.has(ownerId)
}

/** Keep an attachment owner live only while its blank editor or send handoff exists. */
export function isComposerDraftOwnerHandoffActive(ownerId: string): boolean {
  return activeComposerHandoffs.has(ownerId)
}

export function beginComposerDraftHandoff(ownerId: string): void {
  if (!savedBindingByWorkspaceDraftOwner.has(ownerId)) return
  activeComposerHandoffs.add(ownerId)
  emit(tabListenerKey(ownerId))
}

/** Ordinary saved-chat drafts keep their local attachment state; promoted blanks do not. */
export function isComposerDraftOwnerAttachmentLive(ownerId: string): boolean {
  return (
    !savedBindingByWorkspaceDraftOwner.has(ownerId) ||
    activeComposerHandoffs.has(ownerId) ||
    sendConsumptionPendingWorkspaceOwners.has(ownerId)
  )
}

export function isComposerDraftOwnerActiveForAgent(ownerId: string, agentRef: string): boolean {
  return (
    liveWorkspaceDraftOwners.has(ownerId) &&
    agentByLiveWorkspaceDraftOwner.get(ownerId) === agentRef
  )
}

/** Return the conflicting workspace owner for this exact draft key, if any. */
export function getComposerDraftOwnerConflict(
  chatId: string | null,
  agentRef?: string,
  workspaceTabId?: string | null
): string | null {
  // Blank Chat drafts are workspace-tab-owned. Matching agent names do not
  // make two tabs share a slot, and tab-less legacy callers use their own
  // independent slot, so neither can conflict with a workspace tab.
  void chatId
  void agentRef
  void workspaceTabId
  return null
}

export function getComposerDraftRevision(
  chatId: string | null,
  agentRef?: string,
  workspaceTabId?: string | null
): number {
  if (chatId === null && workspaceTabId && !ownerBindingMatchesAgent(workspaceTabId, agentRef))
    return 0
  const savedBinding = savedBindingForTarget(workspaceTabId, chatId, agentRef)
  if (savedBinding) return revisions.get(savedBinding) ?? 0
  const key = ownerKeyFor(chatId, agentRef, workspaceTabId)
  if (chatId === null && workspaceTabId) {
    const tabDraft = getTabDraft(workspaceTabId, key)
    if (tabDraft) return tabRevisions.get(workspaceTabId)?.get(key) ?? 0
    const pending = pendingResourcePrefillsByTab.get(workspaceTabId)
    if (pending) return pending.revision
    return tabRevisions.get(workspaceTabId)?.get(key) ?? 0
  }
  return revisions.get(key) ?? 0
}

/** Check the exact saved cell before returning an undelivered moved draft. */
export function isSavedComposerDraftRevisionCurrent(
  chatId: string,
  agentRef: string,
  expectedRevision: number
): boolean {
  const key = keyFor(chatId, agentRef)
  return !discardedSavedDrafts.has(key) && revisions.get(key) === expectedRevision
}

/** Return a moved payload only to its exact, unchanged saved cell. */
export function restoreMovedComposerDraft(
  chatId: string,
  agentRef: string,
  ownerId: string,
  expectedRevision: number,
  value: string
): boolean {
  const key = keyFor(chatId, agentRef)
  if (movedReturnBindingByOwner.get(ownerId) !== key) return false
  if (!isSavedComposerDraftRevisionCurrent(chatId, agentRef, expectedRevision)) return false
  if (value && (drafts.get(key) ?? '') !== '') return false
  if (value && setDraftByKey(key, value) && savedBindingByWorkspaceDraftOwner.get(ownerId) === key)
    emit(tabListenerKey(ownerId))
  return true
}

/** Retire only the return authority created for this attempt. */
export function releaseMovedComposerDraftReturn(
  ownerId: string,
  agentRef: string,
  chatId: string
): void {
  if (movedReturnBindingByOwner.get(ownerId) === keyFor(chatId, agentRef)) {
    movedReturnBindingByOwner.delete(ownerId)
    activeComposerHandoffs.delete(ownerId)
  }
}

/** Read the current revision through a live workspace owner, independent of its agent. */
export function getComposerDraftOwnerRevision(ownerId: string): number {
  if (!ownerId || retiredWorkspaceDraftOwners.has(ownerId)) return 0
  const savedBinding = savedBindingByWorkspaceDraftOwner.get(ownerId)
  if (savedBinding) {
    if (discardedSavedDrafts.has(savedBinding)) return 0
    return revisions.get(savedBinding) ?? 0
  }
  if (!liveWorkspaceDraftOwners.has(ownerId)) return 0
  const pending = pendingResourcePrefillsByTab.get(ownerId)
  return pending?.revision ?? tabRevisions.get(ownerId)?.get(NO_CHAT_DRAFT_KEY) ?? 0
}

export function getComposerDraft(
  chatId: string | null,
  agentRef?: string,
  workspaceTabId?: string | null
): string {
  if (chatId === null && workspaceTabId && !ownerBindingMatchesAgent(workspaceTabId, agentRef))
    return ''
  const savedBinding = savedBindingForTarget(workspaceTabId, chatId, agentRef)
  if (savedBinding) return drafts.get(savedBinding) ?? ''
  const key = ownerKeyFor(chatId, agentRef, workspaceTabId)
  if (workspaceTabId) {
    const tabDraft = getTabDraft(workspaceTabId, key)
    if (tabDraft) return tabDraft.value
    const pending = pendingResourcePrefillsByTab.get(workspaceTabId)
    if (pending && chatId === null) return pending.uri
  }
  if (workspaceTabId && chatId === null) return ''
  return drafts.get(key) ?? ''
}

/** Check a live blank's own text when deciding whether another agent may reuse it. */
export function hasComposerDraftForWorkspaceOwner(ownerId: string | undefined): boolean {
  if (!ownerId || !liveWorkspaceDraftOwners.has(ownerId)) return false
  return Boolean(
    getComposerDraft(null, agentByLiveWorkspaceDraftOwner.get(ownerId) ?? undefined, ownerId)
  )
}

/** Keep a live blank's retained attachment occupancy visible to tab reuse. */
export function setComposerAttachmentOwnerOccupied(ownerId: string, occupied: boolean): void {
  if (!ownerId) return
  if (occupied && liveWorkspaceDraftOwners.has(ownerId))
    occupiedComposerAttachmentOwners.add(ownerId)
  else occupiedComposerAttachmentOwners.delete(ownerId)
}

/** Check attachment occupancy when deciding whether a blank can be reused. */
export function hasComposerAttachmentOwnerContent(ownerId: string | undefined): boolean {
  return Boolean(
    ownerId &&
    liveWorkspaceDraftOwners.has(ownerId) &&
    occupiedComposerAttachmentOwners.has(ownerId)
  )
}

/** Observe global draft resets so callbacks from an earlier scope cannot write. */
export function getComposerDraftScopeGeneration(): number {
  return scopeGeneration
}

export function subscribeComposerDraftScope(listener: Listener): () => void {
  scopeListeners.add(listener)
  return () => scopeListeners.delete(listener)
}

/** Reserve a canonical resource prefill for one exact blank workspace tab. */
export function setResourceComposerPrefill(
  workspaceTabId: string,
  uri: string,
  agentRef: string | null
): boolean {
  if (!workspaceTabId) return false
  if (retiredWorkspaceDraftOwners.has(workspaceTabId)) return false
  const requestId = ++resourcePrefillRequestSequence
  const key = NO_CHAT_DRAFT_KEY
  if (getTabDraft(workspaceTabId, key)) return false
  if (pendingResourcePrefillsByTab.has(workspaceTabId)) return false

  if (agentRef) {
    // A resource prefill belongs to its destination tab. Another tab may own
    // an independent draft for this same agent without blocking this request.
    setTabDraft(workspaceTabId, key, uri, requestId)
    return true
  }

  const pendingRevision = ++revision
  pendingResourcePrefillsByTab.set(workspaceTabId, { requestId, revision: pendingRevision, uri })
  emit(tabListenerKey(workspaceTabId))
  return true
}

/** Claim a pre-agent prefill only from the exact workspace tab that owns it. */
export function claimPendingResourceComposerPrefill(
  workspaceTabId: string,
  agentRef: string
): void {
  const pending = pendingResourcePrefillsByTab.get(workspaceTabId)
  const agent = agentRef.trim()
  if (!pending || !agent || retiredWorkspaceDraftOwners.has(workspaceTabId)) return

  const key = NO_CHAT_DRAFT_KEY
  const current = getTabDraft(workspaceTabId, key)
  if (current?.value) {
    removePendingResourcePrefill(workspaceTabId)
    return
  }
  setTabDraft(workspaceTabId, key, pending.uri, pending.requestId)
  removePendingResourcePrefill(workspaceTabId)
}

export function setComposerDraft(
  chatId: string | null,
  value: string,
  agentRef?: string,
  workspaceTabId?: string | null
): boolean {
  if (chatId && agentRef && discardedSavedDrafts.has(keyFor(chatId, agentRef))) return false
  const savedBinding = savedBindingForTarget(workspaceTabId, chatId, agentRef)
  if (savedBinding) {
    if (
      discardedSavedDrafts.has(savedBinding) ||
      (chatId === null &&
        (!ownerBindingMatchesAgent(workspaceTabId!, agentRef) ||
          !activeComposerHandoffs.has(workspaceTabId!)))
    )
      return false
    if (setDraftByKey(savedBinding, value)) emit(tabListenerKey(workspaceTabId!))
    return true
  }
  const key = ownerKeyFor(chatId, agentRef, workspaceTabId)
  if (chatId === null && workspaceTabId) {
    if (!ownerBindingMatchesAgent(workspaceTabId, agentRef)) return false
    const pending = pendingResourcePrefillsByTab.get(workspaceTabId)
    const currentTabDraft = getTabDraft(workspaceTabId, key)
    if (currentTabDraft) {
      removePendingResourcePrefill(workspaceTabId)
      setTabDraft(workspaceTabId, key, value, currentTabDraft?.requestId)
      return true
    }
    if (pending) {
      removePendingResourcePrefill(workspaceTabId)
      setTabDraft(workspaceTabId, key, value, pending.requestId)
      return true
    }
    setTabDraft(workspaceTabId, key, value)
    return true
  }
  setDraftByKey(key, value)
  return true
}

function finishPendingWorkspaceDraftSend(ownerId: string): void {
  if (!sendConsumptionPendingWorkspaceOwners.delete(ownerId)) return
  retiredWorkspaceDraftOwners.add(ownerId)
  occupiedComposerAttachmentOwners.delete(ownerId)
}

function finishPendingWorkspaceDraftSendsForBinding(bindingKey: string): void {
  for (const [ownerId, binding] of savedBindingByWorkspaceDraftOwner) {
    if (binding === bindingKey) finishPendingWorkspaceDraftSend(ownerId)
  }
}

/** Finish the old blank owner's exact saved-chat send without dropping its saved binding. */
export function finishComposerDraftSend(
  chatId: string | null,
  agentRef: string,
  originOwnerId?: string | null,
  keepHandoffForRecovery = false
): void {
  if (!chatId || !agentRef) return
  const bindingKey = keyFor(chatId, agentRef)
  if (
    !keepHandoffForRecovery &&
    originOwnerId &&
    savedBindingByWorkspaceDraftOwner.get(originOwnerId) === bindingKey
  )
    finishPendingWorkspaceDraftSend(originOwnerId)
  if (!keepHandoffForRecovery) finishPendingWorkspaceDraftSendsForBinding(bindingKey)
  if (originOwnerId && movedReturnBindingByOwner.get(originOwnerId) === bindingKey)
    movedReturnBindingByOwner.delete(originOwnerId)
  if (originOwnerId && !keepHandoffForRecovery && activeComposerHandoffs.delete(originOwnerId))
    emit(tabListenerKey(originOwnerId))
}

/** Discard one promoted blank's empty failed-send handoff without touching siblings. */
export function discardComposerDraftHandoff(
  chatId: string | null,
  agentRef: string,
  ownerId: string
): void {
  if (!chatId || savedBindingByWorkspaceDraftOwner.get(ownerId) !== keyFor(chatId, agentRef)) return
  finishPendingWorkspaceDraftSend(ownerId)
  if (activeComposerHandoffs.delete(ownerId)) emit(tabListenerKey(ownerId))
}

/** End only the old blank editor's temporary permission, not saved-text recovery. */
export function endComposerDraftHandoff(ownerId: string): void {
  if (activeComposerHandoffs.delete(ownerId)) emit(tabListenerKey(ownerId))
}

/** A newer view makes every outstanding old-editor handoff obsolete. */
export function endAllComposerDraftHandoffs(preserveOwnerIds: readonly string[] = []): void {
  const preserve = new Set(preserveOwnerIds)
  const owners = [...activeComposerHandoffs].filter(ownerId => !preserve.has(ownerId))
  for (const ownerId of owners) activeComposerHandoffs.delete(ownerId)
  for (const ownerId of owners) emit(tabListenerKey(ownerId))
}

export function clearComposerDraft(
  chatId: string | null,
  agentRef?: string,
  workspaceTabId?: string | null,
  expectedRevision?: number
): boolean {
  const savedBinding = savedBindingForTarget(workspaceTabId, chatId, agentRef)
  if (savedBinding) {
    if (
      discardedSavedDrafts.has(savedBinding) ||
      (chatId === null && !ownerBindingMatchesAgent(workspaceTabId!, agentRef))
    )
      return false
    const unchanged =
      expectedRevision === undefined || (revisions.get(savedBinding) ?? 0) === expectedRevision
    const changed = unchanged && setDraftByKey(savedBinding, '')
    if (changed) emit(tabListenerKey(workspaceTabId!))
    finishPendingWorkspaceDraftSendsForBinding(savedBinding)
    return unchanged && (changed || !drafts.has(savedBinding))
  }
  const key = ownerKeyFor(chatId, agentRef, workspaceTabId)
  if (chatId === null && workspaceTabId) {
    if (!ownerBindingMatchesAgent(workspaceTabId, agentRef)) return false
    const tabDraft = getTabDraft(workspaceTabId, key)
    if (tabDraft) setTabDraft(workspaceTabId, key, '')
    removePendingResourcePrefill(workspaceTabId)
    return true
  }
  const unchanged = expectedRevision === undefined || (revisions.get(key) ?? 0) === expectedRevision
  const changed = unchanged && setDraftByKey(key, '')
  if (chatId && agentRef) finishPendingWorkspaceDraftSendsForBinding(key)
  return unchanged && (changed || !drafts.has(key))
}

/** Consume an unchanged draft through its live workspace owner after staging. */
export function clearComposerDraftOwner(ownerId: string, expectedRevision: number): boolean {
  if (!ownerId || retiredWorkspaceDraftOwners.has(ownerId)) return false

  const savedBinding = savedBindingByWorkspaceDraftOwner.get(ownerId)
  if (savedBinding) {
    const unchanged =
      !discardedSavedDrafts.has(savedBinding) &&
      getComposerDraftOwnerRevision(ownerId) === expectedRevision
    const cleared = unchanged && setDraftByKey(savedBinding, '')
    if (cleared) emit(tabListenerKey(ownerId))
    return unchanged && (cleared || !drafts.has(savedBinding))
  }
  if (
    !liveWorkspaceDraftOwners.has(ownerId) ||
    getComposerDraftOwnerRevision(ownerId) !== expectedRevision
  )
    return false

  if (getTabDraft(ownerId, NO_CHAT_DRAFT_KEY)) setTabDraft(ownerId, NO_CHAT_DRAFT_KEY, '')
  removePendingResourcePrefill(ownerId)
  return true
}

/** Move a blank's existing cell into its exact saved conversation binding. */
export function moveComposerDraftOwnerToSaved(
  ownerId: string,
  agentRef: string,
  chatId: string,
  expectedRevision: number
): boolean {
  if (
    !ownerId ||
    !agentRef ||
    !chatId ||
    retiredWorkspaceDraftOwners.has(ownerId) ||
    agentByLiveWorkspaceDraftOwner.get(ownerId) !== agentRef
  )
    return false
  const savedKey = keyFor(chatId, agentRef)
  const cell = getTabDraft(ownerId, NO_CHAT_DRAFT_KEY)
  const pending = pendingResourcePrefillsByTab.get(ownerId)
  const currentRevision = cell
    ? (tabRevisions.get(ownerId)?.get(NO_CHAT_DRAFT_KEY) ?? 0)
    : (pending?.revision ?? tabRevisions.get(ownerId)?.get(NO_CHAT_DRAFT_KEY) ?? 0)
  if (currentRevision !== expectedRevision || savedBindingByWorkspaceDraftOwner.has(ownerId)) {
    return false
  }
  const value = cell?.value ?? pending?.uri ?? ''
  if (pending) pendingResourcePrefillsByTab.delete(ownerId)
  tabDrafts.get(ownerId)?.delete(NO_CHAT_DRAFT_KEY)
  if (tabDrafts.get(ownerId)?.size === 0) tabDrafts.delete(ownerId)
  if (value) drafts.set(savedKey, value)
  else drafts.delete(savedKey)
  revisions.set(savedKey, expectedRevision)
  savedBindingByWorkspaceDraftOwner.set(ownerId, savedKey)
  movedReturnBindingByOwner.set(ownerId, savedKey)
  activeComposerHandoffs.add(ownerId)
  sendConsumptionPendingWorkspaceOwners.add(ownerId)
  emit(tabListenerKey(ownerId))
  emit(NO_CHAT_DRAFT_KEY)
  emit(savedKey)
  return true
}

/** End the brief old-editor handoff once its exact saved target has committed. */
export function completeComposerDraftHandoff(
  ownerId: string,
  chatId: string,
  agentRef: string
): void {
  if (savedBindingByWorkspaceDraftOwner.get(ownerId) !== keyFor(chatId, agentRef)) return
  activeComposerHandoffs.delete(ownerId)
  if (sendConsumptionPendingWorkspaceOwners.has(ownerId)) return
  retiredWorkspaceDraftOwners.add(ownerId)
  occupiedComposerAttachmentOwners.delete(ownerId)
  agentByLiveWorkspaceDraftOwner.delete(ownerId)
}

/** Terminally discard one confirmed saved conversation's exact text binding. */
export function discardComposerDraft(agentRef: string, chatId: string): void {
  if (!agentRef || !chatId) return
  const key = keyFor(chatId, agentRef)
  discardedSavedDrafts.add(key)
  for (const [ownerId, binding] of movedReturnBindingByOwner) {
    if (binding === key) {
      movedReturnBindingByOwner.delete(ownerId)
      activeComposerHandoffs.delete(ownerId)
    }
  }
  setDraftByKey(key, '')
  for (const [ownerId, binding] of savedBindingByWorkspaceDraftOwner) {
    if (binding === key) {
      sendConsumptionPendingWorkspaceOwners.delete(ownerId)
      savedBindingByWorkspaceDraftOwner.delete(ownerId)
      retiredWorkspaceDraftOwners.add(ownerId)
      agentByLiveWorkspaceDraftOwner.delete(ownerId)
      emit(tabListenerKey(ownerId))
    }
  }
}

/** Cancel an unclaimed request when its destination workspace tab closes. */
export function cancelPendingResourceComposerPrefill(workspaceTabId: string): void {
  removePendingResourcePrefill(workspaceTabId)
}

/** Release resource-owned draft state when its workspace destination closes. */
export function releaseComposerDraftForWorkspaceTab(workspaceTabId: string): void {
  removePendingResourcePrefill(workspaceTabId)
  for (const key of tabDrafts.get(workspaceTabId)?.keys() ?? []) {
    setTabDraft(workspaceTabId, key, '')
  }
}

/** Drop drafts and pending resource requests on logout or principal/team change. */
export function clearAllComposerDrafts(): void {
  scopeGeneration += 1
  const changedKeys = new Set(drafts.keys())
  const changedTabs = new Set([...pendingResourcePrefillsByTab.keys(), ...tabDrafts.keys()])
  for (const key of drafts.keys()) revisions.set(key, ++revision)
  drafts.clear()
  for (const tabId of pendingResourcePrefillsByTab.keys()) {
    setTabRevision(tabId, NO_CHAT_DRAFT_KEY)
  }
  pendingResourcePrefillsByTab.clear()
  for (const [tabId, draftsForTab] of tabDrafts) {
    for (const key of draftsForTab.keys()) {
      changedKeys.add(key)
      setTabRevision(tabId, key)
    }
  }
  tabDrafts.clear()
  for (const ownerId of savedBindingByWorkspaceDraftOwner.keys()) {
    retiredWorkspaceDraftOwners.add(ownerId)
    agentByLiveWorkspaceDraftOwner.delete(ownerId)
    emit(tabListenerKey(ownerId))
  }
  savedBindingByWorkspaceDraftOwner.clear()
  movedReturnBindingByOwner.clear()
  activeComposerHandoffs.clear()
  sendConsumptionPendingWorkspaceOwners.clear()
  occupiedComposerAttachmentOwners.clear()
  for (const key of changedKeys) emit(key)
  for (const tabId of changedTabs) emit(tabListenerKey(tabId))
  for (const listener of scopeListeners) listener()
}

export function subscribeComposerDraft(
  chatId: string | null,
  listener: Listener,
  agentRef?: string,
  workspaceTabId?: string | null
): () => void {
  const savedBinding = savedBindingForTarget(workspaceTabId, chatId, agentRef)
  const keys = [
    ownerKeyFor(chatId, agentRef, workspaceTabId),
    ...(workspaceTabId ? [tabListenerKey(workspaceTabId)] : []),
    ...(savedBinding ? [savedBinding] : []),
  ]
  for (const key of keys) {
    let listeners = listenersByKey.get(key)
    if (!listeners) {
      listeners = new Set()
      listenersByKey.set(key, listeners)
    }
    listeners.add(listener)
  }
  return () => {
    for (const key of keys) {
      const listeners = listenersByKey.get(key)
      if (!listeners) continue
      listeners.delete(listener)
      if (listeners.size === 0) listenersByKey.delete(key)
    }
  }
}

/** Test helper: wipe all drafts and listeners. */
export function resetComposerDraftStore(): void {
  drafts.clear()
  revisions.clear()
  listenersByKey.clear()
  scopeListeners.clear()
  scopeGeneration += 1
  pendingResourcePrefillsByTab.clear()
  tabDrafts.clear()
  tabRevisions.clear()
  liveWorkspaceDraftOwners.clear()
  agentByLiveWorkspaceDraftOwner.clear()
  retiredWorkspaceDraftOwners.clear()
  savedBindingByWorkspaceDraftOwner.clear()
  movedReturnBindingByOwner.clear()
  activeComposerHandoffs.clear()
  sendConsumptionPendingWorkspaceOwners.clear()
  occupiedComposerAttachmentOwners.clear()
  discardedSavedDrafts.clear()
  revision = 0
  resourcePrefillRequestSequence = 0
}

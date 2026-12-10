import type { QueryClient } from '@tanstack/react-query'
import type { SessionState } from '../../../../src/types'
import { type EditorEntryReadDependencies, EditorEntryReadOwner } from './entry'
import {
  type EditorAffordanceDelivery,
  type EditorReadIngressScope,
  subscribeEditorReadRestrictions,
} from './readRestrictionIngress'
import { EditorRegistry } from './registry'
import type {
  EditorAdmission,
  EditorCandidate,
  EditorEntry,
  EditorResourceKey,
} from './registry.types'
import {
  type EditorSessionPublication,
  type EditorWorkspace,
  acceptWorkspacePublication,
  createWorkspace,
  invalidateWorkspace,
} from './workspace'

export type DocumentEditorEntry = Readonly<{ reader: EditorEntryReadOwner; name: string | null }>
type RegistryView = Pick<
  EditorRegistry<DocumentEditorEntry>,
  'begin' | 'cancel' | 'isPending' | 'resolveCandidate' | 'get' | 'getById' | 'isLive'
>
export type EditorAttachmentClaim = Readonly<{ id: symbol }>
type ProvisionalEntry = {
  claims: Set<EditorAttachmentClaim>
  committed: boolean
  external: boolean
}
type WorkspaceSlot = {
  workspace: EditorWorkspace
  registry: EditorRegistry<DocumentEditorEntry>
  registryView: RegistryView
  current: boolean
  recoveryEligible: boolean
}

/** Captured before an asynchronous session request or team transition. */
export type EditorPublicationReceipt = Readonly<{
  resetFence: number
  bindingFence: number
  readFence: number
  publicationSequence: number
  slot: WorkspaceSlot | null
}>

/**
 * One instance belongs to one DOM Document and survives presentation remounts.
 * It owns no authentication, I/O, native close guard, or display permission.
 */
export class EditorDocumentOwner {
  private readonly documentId = crypto.randomUUID()
  private slot: WorkspaceSlot | null = null
  private resetFence = 0
  private bindingFence = 0
  private readFence = 0
  private publicationSequence = 0
  private generationFloor = -1
  private epochFloor = -1
  private epochAccount: string | null = null
  private invalidatedEpoch = -1
  private lastKnown: { epoch: number; birthGeneration: number } | null = null
  private revision = 0
  private readonly listeners = new Set<() => void>()
  private notificationBatch: { readers: Array<() => void>; revision: number | null } | null = null
  private readonly readOwners = new Map<EditorEntry<DocumentEditorEntry>, () => void>()
  private readonly readOwnerOrder = new WeakMap<EditorEntry<DocumentEditorEntry>, number>()
  private nextReadOwnerOrder = 0
  private hiddenCloseCursor = 0
  private readonly closeDecisions = new Map<symbol, { workspaceId?: string; entryId?: string }>()
  private compositionReceipts = new WeakMap<
    EditorEntry<DocumentEditorEntry>,
    WeakMap<
      object,
      {
        slot: WorkspaceSlot
        entry: EditorEntry<DocumentEditorEntry>
        token: symbol
        proof: number
        binding: number
        reset: number
        publication: number
        input: number
        presentation: number
      }
    >
  >()
  private hiddenAbandonReceipts = new WeakMap<
    EditorEntry<DocumentEditorEntry>,
    WeakMap<
      object,
      {
        slot: WorkspaceSlot
        entry: EditorEntry<DocumentEditorEntry>
        proof: number
        binding: number
        reset: number
        publication: number
        presentation: number
        input: number
        risk: number
        warning: boolean
        interaction: number
        interactionRevision: () => number
      }
    >
  >()
  private compositionReceiptIndex = new WeakMap<object, WeakRef<EditorEntry<DocumentEditorEntry>>>()
  private hiddenAbandonReceiptIndex = new WeakMap<
    object,
    WeakRef<EditorEntry<DocumentEditorEntry>>
  >()
  private readonly provisionalEntries = new Map<
    EditorEntry<DocumentEditorEntry>,
    ProvisionalEntry
  >()
  private readonly attachmentClaims = new Map<
    EditorAttachmentClaim,
    { entry: EditorEntry<DocumentEditorEntry>; readFence: number; committed: boolean }
  >()
  private purgingReads = false
  private unbindInvalidation: (() => void) | null = null
  private readIngressClient: QueryClient | null = null
  private readIngressUsers = 0
  private readIngressReport: (error: unknown) => void = () =>
    globalThis.reportError(new Error('Editor access restriction failed'))
  private readIngressBinding: symbol | null = null
  private unbindReadIngress: (() => void) | null = null
  private scanReadIngress: (() => void) | null = null
  private readIngressScope: EditorReadIngressScope = {
    scope: null,
    generation: null,
    workspaceId: null,
    revision: 0,
  }
  private readonly consumedAffordanceDeliveries = new WeakMap<
    EditorEntry<DocumentEditorEntry>,
    WeakMap<
      object,
      {
        queryKey: string
        dataUpdateCount: number
        dataUpdatedAt: number
      }
    >
  >()
  private presentation: symbol | null = null
  private presentationRevision = 0

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  readonly getSnapshot = (): number => this.revision

  /** Defer outward callbacks during one synchronous cross-owner transition. */
  beginNotificationBatch(): () => () => void {
    if (this.notificationBatch) throw new Error('editor notification batch already active')
    const batch = { readers: [] as Array<() => void>, revision: null as number | null }
    this.notificationBatch = batch
    return () => {
      if (this.notificationBatch !== batch) return () => {}
      this.notificationBatch = null
      return () => {
        const errors: unknown[] = []
        for (const notify of batch.readers) {
          try {
            notify()
          } catch (error) {
            errors.push(error)
          }
        }
        if (batch.revision !== null && batch.revision === this.revision) {
          try {
            this.notifyListeners()
          } catch (error) {
            errors.push(error)
          }
        }
        if (errors.length === 1) throw errors[0]
        if (errors.length > 1) throw new AggregateError(errors, 'editor batch notifications failed')
      }
    }
  }

  /** Presentation owns navigation commits only while it is mounted. */
  attachPresentation(token: symbol): () => void {
    this.presentation = token
    this.presentationRevision += 1
    const revision = this.presentationRevision
    return () => {
      if (this.presentation === token && this.presentationRevision === revision) {
        this.presentation = null
        this.presentationRevision += 1
      }
    }
  }

  isCurrentPresentation(token: symbol): boolean {
    return this.presentation === token
  }

  retirePresentation(token: symbol): void {
    if (this.isCurrentPresentation(token)) this.retire()
  }

  /** Keep the existing Main invalidation ingress live even between React mounts. */
  bindInvalidation(
    subscribe: (callback: (event: { sessionGeneration: number }) => void) => () => void
  ): void {
    if (this.unbindInvalidation) return
    this.unbindInvalidation = subscribe(event => this.invalidate(event.sessionGeneration))
  }

  /** Observe existing query deliveries for this document, without creating a query. */
  bindReadRestrictionIngress(client: QueryClient, report: (error: unknown) => void): () => void {
    if (this.readIngressClient === client) {
      this.readIngressUsers += 1
    } else {
      if (this.readIngressClient) throw new Error('editor read ingress already bound')
      this.readIngressClient = client
      this.readIngressUsers = 1
      this.readIngressReport = report
      this.readIngressBinding = Symbol('editor read ingress binding')
    }
    this.ensureReadRestrictionIngress(report)
    const binding = this.readIngressBinding
    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.readIngressBinding !== binding || this.readIngressClient !== client) return
      this.readIngressUsers = Math.max(0, this.readIngressUsers - 1)
      if (this.readIngressUsers === 0 && this.readOwners.size === 0)
        this.stopReadRestrictionIngress()
    }
  }

  private ensureReadRestrictionIngress(report?: (error: unknown) => void): void {
    const client = this.readIngressClient
    if (!client || this.readOwners.size === 0) return
    if (this.unbindReadIngress) {
      this.scanReadIngress?.()
      return
    }
    const subscription = subscribeEditorReadRestrictions(
      client,
      () => this.readIngressScope,
      (workspaceId, key) => {
        this.restrictReadResource(workspaceId, key, true)
      },
      report ?? this.readIngressReport,
      (workspaceId, key) => {
        this.restrictWriteResource(workspaceId, key)
      },
      (workspaceId, key, delivery) => {
        this.consumeAffordanceDelivery(workspaceId, key, delivery)
      }
    )
    this.unbindReadIngress = subscription
    this.scanReadIngress = subscription.scanHeld
  }

  private stopReadRestrictionIngress(): void {
    this.unbindReadIngress?.()
    this.unbindReadIngress = null
    this.scanReadIngress = null
    if (this.readIngressUsers !== 0) return
    this.readIngressClient = null
    this.readIngressBinding = null
  }

  /** Record the accepted binding's current keys for restrictive delivery. */
  private setReadIngressScope(
    scope: string | null,
    generation: number | null,
    workspaceId: string | null,
    alternateScope: string | null = null,
    familyPrefixes: readonly string[] = []
  ): void {
    const slot = this.slot
    const valid = Boolean(
      scope &&
      Number.isSafeInteger(generation) &&
      generation! >= 0 &&
      workspaceId &&
      slot &&
      (slot.current || slot.recoveryEligible) &&
      slot.workspace.identity.workspaceIncarnation === workspaceId
    )
    const next = valid
      ? { scope, alternateScope, familyPrefixes, generation, workspaceId }
      : {
          scope: null,
          alternateScope: null,
          familyPrefixes: [],
          generation: null,
          workspaceId: null,
        }
    const prior = this.readIngressScope
    if (
      prior.scope === next.scope &&
      (prior.alternateScope ?? null) === next.alternateScope &&
      JSON.stringify(prior.familyPrefixes ?? []) === JSON.stringify(next.familyPrefixes) &&
      prior.generation === next.generation &&
      prior.workspaceId === next.workspaceId
    )
      return
    this.readIngressScope = { ...next, revision: prior.revision + 1 }
    if (this.unbindReadIngress && this.readIngressClient && this.readOwners.size > 0)
      this.scanReadIngress?.()
  }

  private publishReadIngressScope(session: SessionState): void {
    const workspaceId = this.slot?.workspace.identity.workspaceIncarnation ?? null
    const suffix =
      session.authenticated && session.me && session.editorService
        ? `${session.me.id}:${session.me.teamId ?? ''}`
        : null
    const scope = suffix ? `${session.editorService!.environmentKey}:${suffix}` : null
    // Existing queries may use the blank environment while renderer config is
    // pending. A matching key restricts only; it does not establish origin.
    const environment = session.editorService?.environmentKey
    const principal = session.me?.id
    const familyPrefixes =
      suffix && principal
        ? [`${environment ?? ''}:${principal}:`, ...(environment ? [`:${principal}:`] : [])]
        : []
    this.setReadIngressScope(
      scope,
      session.sessionGeneration ?? null,
      workspaceId,
      suffix ? `:${suffix}` : null,
      familyPrefixes
    )
  }

  /** Admit the canonical key and install its one owned reader in the same synchronous turn. */
  admitReadEntry(
    workspaceId: string,
    candidate: EditorCandidate,
    key: EditorResourceKey,
    isCurrent: () => boolean,
    dependencies: EditorEntryReadDependencies,
    provisional = false
  ): EditorAdmission<DocumentEditorEntry> {
    const slot = this.slot
    if (
      !slot ||
      !(slot.current || slot.recoveryEligible) ||
      slot.workspace.identity.workspaceIncarnation !== workspaceId ||
      this.purgingReads
    )
      return { kind: 'obsolete' }
    let createdReader: EditorEntryReadOwner | null = null
    let installedEntry: EditorEntry<DocumentEditorEntry> | null = null
    let installed = false
    try {
      const admitted = slot.registry.admit(
        candidate,
        key,
        () => {
          const callerCurrent = isCurrent()
          return callerCurrent && this.slot === slot && (slot.current || slot.recoveryEligible)
        },
        () => {
          createdReader = new EditorEntryReadOwner({
            ...dependencies,
            onChange: () => {
              const live = () =>
                Boolean(
                  installedEntry &&
                  this.slot === slot &&
                  slot.registry.isLive(installedEntry) &&
                  this.readOwners.has(installedEntry)
                )
              if (!live()) return
              const errors: unknown[] = []
              try {
                this.changed()
              } catch (error) {
                errors.push(error)
              }
              const notify = () => {
                if (live()) dependencies.onChange?.()
              }
              if (this.notificationBatch) this.notificationBatch.readers.push(notify)
              else
                try {
                  notify()
                } catch (error) {
                  errors.push(error)
                }
              if (errors.length === 1) throw errors[0]
              if (errors.length > 1)
                throw new AggregateError(errors, 'editor entry notifications failed')
            },
            captureDisplayFence: () => {
              const readFence = this.readFence
              const external = dependencies.captureDisplayFence?.()
              const ownerCurrent = () =>
                Boolean(
                  this.readFence === readFence &&
                  !this.purgingReads &&
                  installedEntry &&
                  this.slot === slot &&
                  (slot.current || slot.recoveryEligible) &&
                  slot.registry.isLive(installedEntry) &&
                  this.readOwners.has(installedEntry)
                )
              return {
                current: () => ownerCurrent() && (external?.current() ?? true) && ownerCurrent(),
                release: () => {
                  const errors: unknown[] = []
                  let current = false
                  try {
                    current = ownerCurrent() && (external?.current() ?? true) && ownerCurrent()
                  } catch (error) {
                    errors.push(error)
                  }
                  let released: boolean | void = false
                  try {
                    released = external?.release()
                  } catch (error) {
                    errors.push(error)
                  }
                  let ownerRemainsCurrent = false
                  try {
                    ownerRemainsCurrent = ownerCurrent()
                  } catch (error) {
                    errors.push(error)
                  }
                  if (errors.length === 1) throw errors[0]
                  if (errors.length > 1)
                    throw new AggregateError(errors, 'editor display fence release failed')
                  return released !== false && current && ownerRemainsCurrent
                },
              }
            },
            isCurrent: () => {
              const callerCurrent = dependencies.isCurrent()
              return Boolean(
                callerCurrent &&
                installedEntry &&
                this.slot === slot &&
                (slot.current || slot.recoveryEligible) &&
                slot.registry.isLive(installedEntry) &&
                this.readOwners.has(installedEntry)
              )
            },
          })
          if (provisional) createdReader.detach()
          return Object.freeze({ reader: createdReader, name: dependencies.entryName ?? null })
        }
      )
      if (admitted.kind !== 'admitted') return admitted
      if (!admitted.created) {
        const existing = this.provisionalEntries.get(admitted.entry)
        if (existing && !provisional) existing.external = true
        return admitted
      }
      const reader = admitted.entry.value.reader
      let releaseGate: () => void
      try {
        releaseGate = reader.bindAdmissionGate(
          () => !this.purgingReads && this.slot === slot && (slot.current || slot.recoveryEligible)
        )
      } catch (error) {
        slot.registry.retire(admitted.entry)
        throw error
      }
      this.readOwners.set(admitted.entry, releaseGate)
      this.readOwnerOrder.set(admitted.entry, ++this.nextReadOwnerOrder)
      this.ensureReadRestrictionIngress()
      installedEntry = admitted.entry
      installed = true
      return admitted
    } finally {
      // Reentrant admission can win or invalidate this candidate after construction.
      if (!installed && createdReader) (createdReader as EditorEntryReadOwner).dispose()
    }
  }

  /** Atomically associate a provisional gesture with its exact entry. */
  admitProvisionalReadEntry(
    workspaceId: string,
    candidate: EditorCandidate,
    key: EditorResourceKey,
    isCurrent: () => boolean,
    dependencies: EditorEntryReadDependencies
  ): EditorAdmission<DocumentEditorEntry> & { claim?: EditorAttachmentClaim } {
    const admitted = this.admitReadEntry(workspaceId, candidate, key, isCurrent, dependencies, true)
    if (admitted.kind !== 'admitted') return admitted
    let state = this.provisionalEntries.get(admitted.entry)
    if (!state) {
      state = { claims: new Set(), committed: false, external: !admitted.created }
      this.provisionalEntries.set(admitted.entry, state)
    }
    const claim = Object.freeze({ id: Symbol('editor attachment claim') })
    state.claims.add(claim)
    this.attachmentClaims.set(claim, {
      entry: admitted.entry,
      readFence: this.readFence,
      committed: false,
    })
    return { ...admitted, claim }
  }

  /** Text-free exact claim check for the synchronous navigation transaction. */
  isAttachmentClaimCurrent(
    claim: EditorAttachmentClaim,
    entry: EditorEntry<DocumentEditorEntry>
  ): boolean {
    const owned = this.attachmentClaims.get(claim)
    const slot = this.slot
    return Boolean(
      owned &&
      owned.entry === entry &&
      !owned.committed &&
      slot &&
      !this.purgingReads &&
      owned.readFence === this.readFence &&
      (slot.current || slot.recoveryEligible) &&
      slot.registry.isLive(entry) &&
      this.provisionalEntries.get(entry)?.claims.has(claim)
    )
  }

  /** A live committed attachment survives concealment until actual tab retirement. */
  hasCommittedAttachment(entry: EditorEntry<DocumentEditorEntry>): boolean {
    return Boolean(
      this.slot?.registry.isLive(entry) && this.provisionalEntries.get(entry)?.committed
    )
  }

  /** Called synchronously only after the real tab transaction commits this exact entry. */
  commitAttachment(claim: EditorAttachmentClaim, committedTabCurrent: () => boolean): boolean {
    const owned = this.attachmentClaims.get(claim)
    const slot = this.slot
    if (!owned || !slot || !this.isAttachmentClaimCurrent(claim, owned.entry)) return false
    const current = committedTabCurrent()
    if (!current || this.slot !== slot || !this.isAttachmentClaimCurrent(claim, owned.entry))
      return false
    const state = this.provisionalEntries.get(owned.entry)
    if (!state || !state.claims.has(claim)) return false
    state.committed = true
    owned.committed = true
    owned.entry.value.reader.attach()
    if (owned.entry.value.reader.status() !== 'ready') owned.entry.value.reader.start()
    return true
  }

  /** Release only this gesture; another claim or external owner prevents orphan disposal. */
  releaseAttachmentClaim(claim: EditorAttachmentClaim): void {
    const owned = this.attachmentClaims.get(claim)
    if (!owned) return
    this.attachmentClaims.delete(claim)
    const state = this.provisionalEntries.get(owned.entry)
    if (!state) return
    state.claims.delete(claim)
    if (state.claims.size || state.committed || state.external) return
    const slot = this.slot
    if (
      slot?.registry.isLive(owned.entry) &&
      owned.entry.value.reader.canRetireWithoutRetainedWork()
    ) {
      const releaseGate = this.readOwners.get(owned.entry)
      if (releaseGate && slot.registry.retire(owned.entry)) {
        this.clearEntryReceipts(owned.entry)
        this.readOwners.delete(owned.entry)
        owned.entry.value.reader.dispose()
        releaseGate()
      }
    }
    this.provisionalEntries.delete(owned.entry)
  }

  private clearEntryReceipts(entry: EditorEntry<DocumentEditorEntry>): void {
    this.compositionReceipts.delete(entry)
    this.hiddenAbandonReceipts.delete(entry)
  }

  private forgetEntryClaims(entry: EditorEntry<DocumentEditorEntry>): void {
    this.clearEntryReceipts(entry)
    const state = this.provisionalEntries.get(entry)
    if (!state) return
    for (const claim of state.claims) this.attachmentClaims.delete(claim)
    this.provisionalEntries.delete(entry)
  }

  /** Caller invokes only after an actual committed clean removal or eligible detached retirement. */
  retireReadEntry(workspaceId: string, entry: EditorEntry<DocumentEditorEntry>): boolean {
    const slot = this.slot
    if (
      !slot ||
      this.purgingReads ||
      slot.workspace.identity.workspaceIncarnation !== workspaceId ||
      !slot.registry.isLive(entry)
    )
      return false
    const fence = entry.value.reader.captureConcealmentFence()
    const noDraft = entry.value.reader.canRetireWithoutRetainedWork()
    const initiallyEligible = slot.current || slot.recoveryEligible
    const noRetainedWork = noDraft || (slot.current && !entry.value.reader.hasUnresolvedText())
    const visible = entry.value.reader.view().kind === 'visible'
    if (
      (!noRetainedWork && (!initiallyEligible || !visible)) ||
      (!noDraft && !visible && !slot.current) ||
      this.slot !== slot ||
      this.purgingReads ||
      entry.value.reader.captureConcealmentFence() !== fence ||
      !slot.registry.isLive(entry) ||
      entry.value.reader.hasUnresolvedText()
    )
      return false
    const releaseGate = this.readOwners.get(entry)
    if (!releaseGate || !slot.registry.retire(entry)) return false
    this.releaseCloseDecisionHolds(workspaceId, entry.id)
    this.forgetEntryClaims(entry)
    this.readOwners.delete(entry)
    entry.value.reader.dispose()
    releaseGate()
    if (this.readOwners.size === 0) this.stopReadRestrictionIngress()
    return true
  }

  /** Text-free lifetime classification, including a concealed current incarnation. */
  classifyEntry(workspaceId: string, entryId: string): 'live' | 'absent' {
    const slot = this.slot
    if (!slot || slot.workspace.identity.workspaceIncarnation !== workspaceId) return 'absent'
    const entry = slot.registry.getById(workspaceId, entryId)
    return entry && this.readOwners.has(entry) ? 'live' : 'absent'
  }

  /** Text-free snapshot of read-owner work and current choice; displayed decisions are separate. */
  hasReadOwnerObligations(): boolean {
    if (this.closeDecisions.size > 0) return true
    const slot = this.slot
    if (!slot) return false
    for (const entry of this.readOwners.keys()) {
      if (slot.registry.isLive(entry) && entry.value.reader.hasUnresolvedText()) return true
    }
    return false
  }

  /** Select one exact live entry for a document-level close resolution. */
  captureCloseTarget(
    preferredEntryId?: string | null
  ): { workspaceId: string; entryId: string } | null {
    const slot = this.slot
    if (!slot || !(slot.current || slot.recoveryEligible)) return null
    const hidden = [...this.readOwners.keys()].filter(
      entry =>
        slot.registry.isLive(entry) &&
        entry.value.reader.hasUnresolvedText() &&
        entry.value.reader.presentation().kind === 'concealed'
    )
    if (hidden.length > 1) {
      const oldest = hidden[0]!
      return { workspaceId: oldest.workspaceId, entryId: oldest.id }
    }
    if (preferredEntryId) {
      const preferred = slot.registry.getById(
        slot.workspace.identity.workspaceIncarnation,
        preferredEntryId
      )
      if (preferred && this.readOwners.has(preferred) && preferred.value.reader.hasUnresolvedText())
        return { workspaceId: preferred.workspaceId, entryId: preferred.id }
    }
    for (const entry of this.readOwners.keys()) {
      if (slot.registry.isLive(entry) && entry.value.reader.hasUnresolvedText()) {
        return { workspaceId: entry.workspaceId, entryId: entry.id }
      }
    }
    return null
  }

  hasOffscreenUnresolvedWork(
    activeWorkspaceId: string | null,
    activeEntryId: string | null
  ): boolean {
    const slot = this.slot
    if (!slot || !(slot.current || slot.recoveryEligible)) return false
    for (const entry of this.readOwners.keys()) {
      if (
        slot.registry.isLive(entry) &&
        entry.value.reader.hasUnresolvedText() &&
        (entry.workspaceId !== activeWorkspaceId || entry.id !== activeEntryId)
      )
        return true
    }
    return false
  }

  captureNextOffscreenCloseTarget(
    activeWorkspaceId: string | null,
    activeEntryId: string | null
  ): { workspaceId: string; entryId: string } | null {
    const slot = this.slot
    if (!slot || !(slot.current || slot.recoveryEligible)) return null
    const hidden = [...this.readOwners.keys()].filter(
      entry =>
        slot.registry.isLive(entry) &&
        entry.value.reader.hasUnresolvedText() &&
        (entry.workspaceId !== activeWorkspaceId || entry.id !== activeEntryId)
    )
    if (hidden.length === 0) return null
    const ordered = hidden.sort(
      (left, right) => this.readOwnerOrder.get(left)! - this.readOwnerOrder.get(right)!
    )
    const next =
      ordered.find(entry => this.readOwnerOrder.get(entry)! > this.hiddenCloseCursor) ?? ordered[0]!
    this.hiddenCloseCursor = this.readOwnerOrder.get(next)!
    return { workspaceId: next.workspaceId, entryId: next.id }
  }

  /** Keep a displayed editor resolution inside the document-level native close guard. */
  holdCloseDecision(
    workspaceId?: string,
    entryId?: string
  ): { token: symbol; release: () => void } {
    const token = Symbol('editor close decision')
    this.closeDecisions.set(token, { workspaceId, entryId })
    this.changed()
    let active = true
    const release = () => {
      if (!active) return
      active = false
      if (this.closeDecisions.delete(token)) this.changed()
    }
    return { token, release }
  }

  private releaseCloseDecisionHolds(workspaceId?: string, entryId?: string): void {
    let changed = false
    for (const [token, target] of this.closeDecisions) {
      if (
        (workspaceId === undefined || target.workspaceId === workspaceId) &&
        (entryId === undefined || target.entryId === entryId)
      ) {
        this.closeDecisions.delete(token)
        changed = true
      }
    }
    if (changed) this.changed()
  }

  hasEditorCloseInteraction(): boolean {
    if (this.hasCloseDecisionHold()) return true
    const slot = this.slot
    if (!slot) return false
    for (const entry of this.readOwners.keys()) {
      if (slot.registry.isLive(entry) && entry.value.reader.hasConflictDecisionOpen()) return true
    }
    return false
  }

  readonly hasCloseDecisionHold = (): boolean => {
    return this.closeDecisions.size > 0
  }

  canCompleteCloseDecision(token: symbol): boolean {
    if (!this.closeDecisions.has(token) || this.closeDecisions.size !== 1) return false
    const slot = this.slot
    if (!slot) return true
    for (const entry of this.readOwners.keys()) {
      if (slot.registry.isLive(entry) && entry.value.reader.hasConflictDecisionOpen()) return false
    }
    return true
  }

  /** Text-free exact composition obligation, including for a concealed entry. */
  captureEntryComposition(workspaceId: string, entryId: string): object | null {
    const slot = this.slot
    if (!slot || this.purgingReads || slot.workspace.identity.workspaceIncarnation !== workspaceId)
      return null
    const entry = slot.registry.getById(workspaceId, entryId)
    if (!entry || !this.readOwners.has(entry)) return null
    const token = entry.value.reader.captureComposition()
    if (!token) return null
    const receipt = Object.freeze({})
    let receipts = this.compositionReceipts.get(entry)
    if (!receipts) {
      receipts = new WeakMap()
      this.compositionReceipts.set(entry, receipts)
    }
    receipts.set(receipt, {
      slot,
      entry,
      token,
      proof: entry.value.reader.captureConcealmentFence(),
      binding: this.bindingFence,
      reset: this.resetFence,
      publication: this.publicationSequence,
      input: entry.value.reader.captureInputFence(),
      presentation: this.presentationRevision,
    })
    this.compositionReceiptIndex.set(receipt, new WeakRef(entry))
    return receipt
  }

  /** Caller must own the deliberate close decision for this exact entry and obligation. */
  abandonEntryComposition(workspaceId: string, entryId: string, receipt: object): boolean {
    const slot = this.slot
    const origin = this.compositionReceiptIndex.get(receipt)?.deref()
    this.compositionReceiptIndex.delete(receipt)
    const receipts = origin ? this.compositionReceipts.get(origin) : undefined
    const captured = receipts?.get(receipt)
    receipts?.delete(receipt)
    if (!slot || this.purgingReads || slot.workspace.identity.workspaceIncarnation !== workspaceId)
      return false
    const entry = slot.registry.getById(workspaceId, entryId)
    if (
      !entry ||
      !this.readOwners.has(entry) ||
      !captured ||
      captured.slot !== slot ||
      captured.entry !== entry ||
      captured.binding !== this.bindingFence ||
      captured.reset !== this.resetFence ||
      captured.publication !== this.publicationSequence ||
      captured.input !== entry.value.reader.captureInputFence() ||
      captured.presentation !== this.presentationRevision ||
      captured.proof !== entry.value.reader.captureConcealmentFence()
    )
      return false
    return entry.value.reader.abandonComposition(captured.token)
  }

  /** Project protected label and text only for the exact currently authorized entry. */
  projectEntry(
    workspaceId: string,
    entryId: string
  ):
    | { kind: 'unavailable' }
    | { kind: 'visible'; name: string; text: string; revision: number; verifiedFloor: number } {
    const slot = this.slot
    if (
      !slot ||
      !(slot.current || slot.recoveryEligible) ||
      this.purgingReads ||
      slot.workspace.identity.workspaceIncarnation !== workspaceId
    )
      return { kind: 'unavailable' }
    const entry = slot.registry.getById(workspaceId, entryId)
    if (!entry || !this.readOwners.has(entry)) return { kind: 'unavailable' }
    const fence = entry.value.reader.captureConcealmentFence()
    const projection = entry.value.reader.presentation()
    if (
      projection.kind !== 'visible' ||
      this.slot !== slot ||
      this.purgingReads ||
      !(slot.current || slot.recoveryEligible) ||
      !slot.registry.isLive(entry) ||
      !this.readOwners.has(entry) ||
      entry.value.reader.captureConcealmentFence() !== fence
    )
      return { kind: 'unavailable' }
    return projection
  }

  /** A text-free existing trigger may ask for fresh proof for one exact hidden entry. */
  requestConcealedProof(
    workspaceId: string,
    entryId: string
  ): 'started' | 'joined' | 'unavailable' {
    const slot = this.slot
    if (
      !slot ||
      !(slot.current || slot.recoveryEligible) ||
      this.purgingReads ||
      slot.workspace.identity.workspaceIncarnation !== workspaceId
    )
      return 'unavailable'
    const entry = slot.registry.getById(workspaceId, entryId)
    if (!entry || !this.readOwners.has(entry)) return 'unavailable'
    const fence = entry.value.reader.captureConcealmentFence()
    if (
      entry.value.reader.view().kind !== 'concealed' ||
      this.slot !== slot ||
      !(slot.current || slot.recoveryEligible) ||
      this.purgingReads ||
      entry.value.reader.captureConcealmentFence() !== fence ||
      !slot.registry.isLive(entry)
    )
      return 'unavailable'
    // Reader predicates and Main's admitted-read route independently check live authority.
    return entry.value.reader.start()
  }

  /** Admit an existing watch delivery for one exact live editor resource. */
  deliverWatch(
    workspaceId: string,
    entryId: string,
    key: EditorResourceKey,
    sequence: number
  ): boolean {
    const slot = this.slot
    if (
      !slot ||
      this.purgingReads ||
      !(slot.current || slot.recoveryEligible) ||
      slot.workspace.identity.workspaceIncarnation !== workspaceId
    )
      return false
    const entry = slot.registry.getById(workspaceId, entryId)
    if (
      !entry ||
      !this.readOwners.has(entry) ||
      entry.key.drive !== key.drive ||
      entry.key.resourceId !== key.resourceId ||
      !slot.registry.isLive(entry)
    )
      return false
    return entry.value.reader.deliver(sequence)
  }

  /** Caller must supply a current, deliberate text-free resolution for this exact entry. */
  retireConcealedEntry(
    workspaceId: string,
    entryId: string,
    decisionCurrent: () => boolean
  ): boolean {
    const slot = this.slot
    if (!slot || this.purgingReads || slot.workspace.identity.workspaceIncarnation !== workspaceId)
      return false
    const entry = slot.registry.getById(workspaceId, entryId)
    if (!entry || !this.readOwners.has(entry)) return false
    const fence = entry.value.reader.captureConcealmentFence()
    if (
      entry.value.reader.captureComposition() !== null ||
      entry.value.reader.hasActiveSave() ||
      entry.value.reader.mayStillChange() ||
      entry.value.reader.hasUnresolvedText() ||
      entry.value.reader.view().kind !== 'concealed' ||
      this.slot !== slot ||
      this.purgingReads ||
      entry.value.reader.captureConcealmentFence() !== fence ||
      !slot.registry.isLive(entry)
    )
      return false
    const permitted = decisionCurrent()
    const stillConcealed = entry.value.reader.view().kind === 'concealed'
    if (
      !permitted ||
      !stillConcealed ||
      entry.value.reader.captureComposition() !== null ||
      entry.value.reader.hasActiveSave() ||
      entry.value.reader.mayStillChange() ||
      entry.value.reader.hasUnresolvedText() ||
      this.slot !== slot ||
      this.purgingReads ||
      entry.value.reader.captureConcealmentFence() !== fence ||
      !slot.registry.isLive(entry)
    )
      return false
    const releaseGate = this.readOwners.get(entry)
    if (!releaseGate || !slot.registry.retire(entry)) return false
    this.releaseCloseDecisionHolds(workspaceId, entryId)
    this.forgetEntryClaims(entry)
    this.readOwners.delete(entry)
    entry.value.reader.dispose()
    releaseGate()
    if (this.readOwners.size === 0) this.stopReadRestrictionIngress()
    return true
  }

  /** The side-effect-free revision must cover the exact interaction, target entitlement and ordering. */
  captureHiddenAbandonment(
    workspaceId: string,
    entryId: string,
    interactionRevision: () => number
  ): { readonly requiresRemoteRiskWarning: boolean } | null {
    const slot = this.slot
    if (!slot || this.purgingReads || slot.workspace.identity.workspaceIncarnation !== workspaceId)
      return null
    const entry = slot.registry.getById(workspaceId, entryId)
    if (!entry || !this.readOwners.has(entry) || entry.value.reader.captureComposition() !== null)
      return null
    const reader = entry.value.reader
    const proof = reader.captureConcealmentFence()
    const binding = this.bindingFence
    const reset = this.resetFence
    const publication = this.publicationSequence
    const presentation = this.presentationRevision
    const input = reader.captureInputFence()
    const risk = reader.captureSaveRisk()
    const interaction = interactionRevision()
    if (!Number.isSafeInteger(interaction) || interaction < 0) return null
    if (
      reader.view().kind !== 'concealed' ||
      this.slot !== slot ||
      this.purgingReads ||
      !slot.registry.isLive(entry) ||
      !this.readOwners.has(entry) ||
      reader.captureComposition() !== null ||
      reader.captureConcealmentFence() !== proof ||
      reader.captureInputFence() !== input ||
      this.bindingFence !== binding ||
      this.resetFence !== reset ||
      this.publicationSequence !== publication ||
      this.presentationRevision !== presentation ||
      reader.captureSaveRisk().revision !== risk.revision ||
      interactionRevision() !== interaction
    )
      return null
    const receipt = Object.freeze({ requiresRemoteRiskWarning: risk.requiresWarning })
    let receipts = this.hiddenAbandonReceipts.get(entry)
    if (!receipts) {
      receipts = new WeakMap()
      this.hiddenAbandonReceipts.set(entry, receipts)
    }
    receipts.set(receipt, {
      slot,
      entry,
      proof,
      binding,
      reset,
      publication,
      presentation,
      input,
      risk: risk.revision,
      warning: risk.requiresWarning,
      interaction,
      interactionRevision,
    })
    this.hiddenAbandonReceiptIndex.set(receipt, new WeakRef(entry))
    return receipt
  }

  /** Caller must recheck the exact current interaction, target entitlement and ordering. */
  applyHiddenAbandonment(
    workspaceId: string,
    entryId: string,
    receipt: object,
    warningAcknowledged: boolean,
    decisionCurrent: () => boolean
  ): boolean {
    const origin = this.hiddenAbandonReceiptIndex.get(receipt)?.deref()
    this.hiddenAbandonReceiptIndex.delete(receipt)
    const receipts = origin ? this.hiddenAbandonReceipts.get(origin) : undefined
    const captured = receipts?.get(receipt)
    receipts?.delete(receipt)
    if (!captured || (captured.warning && !warningAcknowledged)) return false
    const { slot, entry } = captured
    const reader = entry.value.reader
    const current = () =>
      this.slot === slot &&
      !this.purgingReads &&
      slot.workspace.identity.workspaceIncarnation === workspaceId &&
      entry.id === entryId &&
      this.readOwners.has(entry) &&
      slot.registry.isLive(entry) &&
      reader.captureComposition() === null &&
      reader.captureConcealmentFence() === captured.proof &&
      reader.captureInputFence() === captured.input &&
      this.bindingFence === captured.binding &&
      this.resetFence === captured.reset &&
      this.publicationSequence === captured.publication &&
      this.presentationRevision === captured.presentation &&
      reader.captureSaveRisk().revision === captured.risk &&
      captured.interactionRevision() === captured.interaction
    if (!current() || reader.view().kind !== 'concealed' || !current()) return false
    const permitted = decisionCurrent()
    if (!permitted || !current() || reader.view().kind !== 'concealed' || !current()) return false
    const releaseGate = this.readOwners.get(entry)
    if (!releaseGate || !slot.registry.retire(entry)) return false
    this.forgetEntryClaims(entry)
    this.readOwners.delete(entry)
    reader.dispose()
    releaseGate()
    if (this.readOwners.size === 0) this.stopReadRestrictionIngress()
    return true
  }

  /** Restrict one exact resource after the caller qualifies a delivered read denial. */
  restrictReadResource(workspaceId: string, key: EditorResourceKey, fromIngress = false): boolean {
    const slot = this.slot
    if (
      !slot ||
      this.purgingReads ||
      !(slot.current || slot.recoveryEligible) ||
      slot.workspace.identity.workspaceIncarnation !== workspaceId
    )
      return false
    const entry = slot.registry.get(key)
    if (!entry || !this.readOwners.has(entry)) return false
    if (fromIngress) entry.value.reader.concealFromIngress()
    else entry.value.reader.conceal()
    return true
  }

  private consumeAffordanceDelivery(
    workspaceId: string,
    key: EditorResourceKey,
    delivery: EditorAffordanceDelivery
  ): void {
    const slot = this.slot
    if (
      !slot ||
      this.purgingReads ||
      !(slot.current || slot.recoveryEligible) ||
      slot.workspace.identity.workspaceIncarnation !== workspaceId
    )
      return
    const entry = slot.registry.get(key)
    if (!entry || !this.readOwners.has(entry) || !slot.registry.isLive(entry)) return
    const queryKey = JSON.stringify(delivery.queryKey)
    let queries = this.consumedAffordanceDeliveries.get(entry)
    if (!queries) {
      queries = new WeakMap()
      this.consumedAffordanceDeliveries.set(entry, queries)
    }
    const previous = queries.get(delivery.query)
    if (
      !delivery.event &&
      previous &&
      previous.queryKey === queryKey &&
      previous.dataUpdateCount === delivery.dataUpdateCount &&
      previous.dataUpdatedAt === delivery.dataUpdatedAt
    )
      return
    queries.set(delivery.query, {
      queryKey,
      dataUpdateCount: delivery.dataUpdateCount,
      dataUpdatedAt: delivery.dataUpdatedAt,
    })
    const missingRead = !delivery.held.includes('read')
    const missingWrite = !delivery.held.includes('write')
    if (missingRead) this.restrictReadResource(workspaceId, key, true)
    if (missingWrite) this.restrictWriteResource(workspaceId, key)
  }

  /** Apply one matching missing-write delivery without changing read visibility. */
  restrictWriteResource(workspaceId: string, key: EditorResourceKey): boolean {
    const slot = this.slot
    if (
      !slot ||
      this.purgingReads ||
      !(slot.current || slot.recoveryEligible) ||
      slot.workspace.identity.workspaceIncarnation !== workspaceId
    )
      return false
    const entry = slot.registry.get(key)
    if (!entry || !this.readOwners.has(entry) || !slot.registry.isLive(entry)) return false
    return entry.value.reader.restrictWrite()
  }

  /**
   * Caller has checked the current ingress authority. Fence all entries with
   * admission disabled before any subscriber can observe or act on the purge.
   */
  purgeReadEntries(workspaceId: string): boolean {
    if (
      this.purgingReads ||
      this.slot?.workspace.identity.workspaceIncarnation !== workspaceId ||
      !(this.slot.current || this.slot.recoveryEligible)
    )
      return false
    this.fenceReadEntries(this.slot, { releaseCloseDecisionHolds: false })
    return true
  }

  private fenceReadEntries(
    slot: WorkspaceSlot,
    options: { releaseCloseDecisionHolds?: boolean } = {}
  ): void {
    if (options.releaseCloseDecisionHolds !== false)
      this.releaseCloseDecisionHolds(slot.workspace.identity.workspaceIncarnation)
    this.readFence += 1
    // A nested call occurs only from a notification in the active transaction,
    // after its entire entry snapshot has already been fenced.
    if (this.purgingReads) {
      slot.registry.fenceCandidates()
      return
    }
    this.purgingReads = true
    try {
      const entries = [...this.readOwners.keys()]
      slot.registry.fenceCandidates()
      for (const entry of entries) entry.value.reader.fenceConcealed()
      // Uncommitted claims lose their expiry generation before any notification.
      // A committed attachment, another owner, or retained work preserves the entry.
      for (const [claim, owned] of this.attachmentClaims) {
        if (!owned.committed) this.releaseAttachmentClaim(claim)
      }
      const errors: unknown[] = []
      for (const entry of entries) {
        const fence = entry.value.reader.captureConcealmentFence()
        const notify = () => {
          if (this.readOwners.has(entry) && entry.value.reader.captureConcealmentFence() === fence)
            entry.value.reader.notifyConcealed()
        }
        if (this.notificationBatch) this.notificationBatch.readers.push(notify)
        else
          try {
            notify()
          } catch (error) {
            errors.push(error)
          }
      }
      // Notify every fenced entry before surfacing a subscriber failure.
      if (errors.length === 1) throw errors[0]
      if (errors.length > 1) throw new AggregateError(errors, 'editor purge notifications failed')
    } finally {
      this.purgingReads = false
    }
  }

  /** Fence old read work before notifications, without turning an authority change into a denial. */
  private fenceReadAuthority(slot: WorkspaceSlot): void {
    this.readFence += 1
    if (this.purgingReads) {
      slot.registry.fenceCandidates()
      return
    }
    this.purgingReads = true
    const entries = [...this.readOwners.keys()]
    const revision = this.readFence
    try {
      slot.registry.fenceCandidates()
      for (const entry of entries) entry.value.reader.fenceReadAuthority()
      for (const [claim, owned] of this.attachmentClaims) {
        if (!owned.committed) this.releaseAttachmentClaim(claim)
      }
    } finally {
      this.purgingReads = false
    }
    // Allow restrictive ingress to run synchronously from a subscriber. Every
    // old read has already been fenced before the first notification.
    const errors: unknown[] = []
    for (const entry of entries) {
      const fence = entry.value.reader.captureConcealmentFence()
      const notify = () => {
        if (
          this.readFence === revision &&
          this.readOwners.has(entry) &&
          entry.value.reader.captureConcealmentFence() === fence
        )
          entry.value.reader.notifyConcealed()
      }
      if (this.notificationBatch) this.notificationBatch.readers.push(notify)
      else
        try {
          notify()
        } catch (error) {
          errors.push(error)
        }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'editor authority notifications failed')
  }

  private disposeReadOwners(): void {
    if (this.slot) this.releaseCloseDecisionHolds(this.slot.workspace.identity.workspaceIncarnation)
    this.compositionReceipts = new WeakMap()
    this.hiddenAbandonReceipts = new WeakMap()
    this.compositionReceiptIndex = new WeakMap()
    this.hiddenAbandonReceiptIndex = new WeakMap()
    for (const [entry, releaseGate] of this.readOwners) {
      entry.value.reader.dispose()
      releaseGate()
    }
    this.readOwners.clear()
    this.stopReadRestrictionIngress()
    this.attachmentClaims.clear()
    this.provisionalEntries.clear()
  }

  /** Used only for actual document teardown, never for a React unmount. */
  destroy(): void {
    this.unbindInvalidation?.()
    this.unbindInvalidation = null
    this.unbindReadIngress?.()
    this.unbindReadIngress = null
    this.readIngressClient = null
    this.readIngressUsers = 0
    this.readIngressBinding = null
    this.setReadIngressScope(null, null, null)
    this.retire()
  }

  private changed(): void {
    this.revision += 1
    if (this.notificationBatch) {
      this.notificationBatch.revision = this.revision
      return
    }
    this.notifyListeners()
  }

  private notifyListeners(): void {
    const errors: unknown[] = []
    for (const listener of [...this.listeners]) {
      if (!this.listeners.has(listener)) continue
      try {
        listener()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'editor document notifications failed')
  }

  capture(): EditorPublicationReceipt {
    return {
      resetFence: this.resetFence,
      bindingFence: this.bindingFence,
      readFence: this.readFence,
      publicationSequence: this.publicationSequence,
      slot: this.slot,
    }
  }

  /** A matching owner exists only for trusted lifetime projection, never as display authorization. */
  readonly getWorkspace = (): {
    workspace: EditorWorkspace
    registry: RegistryView
  } | null => {
    const current = this.slot
    return current && (current.current || current.recoveryEligible)
      ? { workspace: current.workspace, registry: current.registryView }
      : null
  }

  /** Resolve only an exact live owner identity; protected text and labels stay reader-gated. */
  getLiveEntryForLifecycle(
    workspaceId: string,
    entryId: string
  ): EditorEntry<DocumentEditorEntry> | null {
    const slot = this.slot
    if (
      !slot ||
      this.purgingReads ||
      !(slot.current || slot.recoveryEligible) ||
      slot.workspace.identity.workspaceIncarnation !== workspaceId
    )
      return null
    const entry = slot.registry.getById(workspaceId, entryId)
    return entry && this.readOwners.has(entry) ? entry : null
  }

  /** Called synchronously immediately before an accepted logout navigation reset. */
  readonly retire = (): void => {
    this.resetFence += 1
    this.releaseCloseDecisionHolds()
    const hadSlot = this.slot !== null
    this.disposeReadOwners()
    if (this.slot) {
      this.generationFloor = Math.max(this.generationFloor, this.slot.workspace.generationFloor)
      this.slot.registry.dispose()
    }
    this.slot = null
    this.setReadIngressScope(null, null, null)
    if (hadSlot) this.changed()
  }

  /** Project only a current Main session publication; a stale signed-out load cannot retire a newer owner. */
  readonly publish = (session: SessionState, receipt: EditorPublicationReceipt): void => {
    if (receipt.resetFence !== this.resetFence) return
    const generationValid =
      Number.isSafeInteger(session.sessionGeneration) && session.sessionGeneration! >= 0
    const epochValid =
      Number.isSafeInteger(session.sandboxUiSessionEpoch) && session.sandboxUiSessionEpoch! >= 0
    if (session.authenticated === false && generationValid) {
      if (session.sessionGeneration! < this.generationFloor) return
      if (
        receipt.slot === this.slot &&
        receipt.publicationSequence === this.publicationSequence &&
        receipt.bindingFence === this.bindingFence
      ) {
        if (this.lastKnown)
          this.invalidatedEpoch = Math.max(this.invalidatedEpoch, this.lastKnown.epoch)
        this.retire()
      }
      return
    }
    if (session.authenticated !== true || !session.me) {
      const current = this.slot
      if (
        (generationValid && session.sessionGeneration! < this.generationFloor) ||
        (epochValid && session.sandboxUiSessionEpoch! < this.epochFloor)
      )
        return
      if (
        current &&
        receipt.slot === current &&
        receipt.publicationSequence === this.publicationSequence &&
        receipt.bindingFence === this.bindingFence
      ) {
        this.bindingFence += 1
        if (current.current || current.recoveryEligible) {
          current.current = false
          current.recoveryEligible = false
          try {
            this.fenceReadEntries(current)
          } finally {
            this.changed()
          }
        }
      } else if (
        !current &&
        receipt.slot === null &&
        receipt.publicationSequence === this.publicationSequence &&
        receipt.bindingFence === this.bindingFence
      ) {
        this.publicationSequence += 1
      }
      return
    }
    const publication: EditorSessionPublication = {
      accountId: session.me.id,
      sandboxUiSessionEpoch: session.sandboxUiSessionEpoch as number,
      sessionGeneration: session.sessionGeneration as number,
      editorService: session.editorService!,
    }
    const current = this.slot
    if (
      !current &&
      (receipt.slot !== null ||
        receipt.publicationSequence !== this.publicationSequence ||
        receipt.bindingFence !== this.bindingFence)
    )
      return
    const validLifetime =
      typeof publication.accountId === 'string' &&
      publication.accountId.length > 0 &&
      Number.isSafeInteger(publication.sessionGeneration) &&
      publication.sessionGeneration >= 0 &&
      Number.isSafeInteger(publication.sandboxUiSessionEpoch) &&
      publication.sandboxUiSessionEpoch >= 0 &&
      publication.sessionGeneration >= this.generationFloor &&
      publication.sandboxUiSessionEpoch > this.invalidatedEpoch &&
      publication.sandboxUiSessionEpoch >= this.epochFloor &&
      (publication.sandboxUiSessionEpoch !== this.epochFloor ||
        publication.accountId === this.epochAccount)
    const newerLifetime = validLifetime && publication.sandboxUiSessionEpoch > this.epochFloor
    if (!current && !validLifetime) {
      const older =
        (generationValid && publication.sessionGeneration < this.generationFloor) ||
        (epochValid && publication.sandboxUiSessionEpoch < this.epochFloor)
      if (!older) this.publicationSequence += 1
      return
    }
    if (newerLifetime || (!current && validLifetime)) {
      if (
        receipt.slot !== current ||
        receipt.publicationSequence !== this.publicationSequence ||
        receipt.bindingFence !== this.bindingFence
      )
        return
      if (newerLifetime) {
        this.epochFloor = publication.sandboxUiSessionEpoch
        this.epochAccount = publication.accountId
        this.lastKnown = {
          epoch: publication.sandboxUiSessionEpoch,
          birthGeneration: publication.sessionGeneration,
        }
      }
      this.generationFloor = Math.max(this.generationFloor, publication.sessionGeneration)
      this.publicationSequence += 1
    }
    let replacing = false
    if (current) {
      const result = acceptWorkspacePublication(current.workspace, publication)
      if (result.kind === 'reject') {
        if (newerLifetime) {
          this.invalidatedEpoch = Math.max(
            this.invalidatedEpoch,
            current.workspace.identity.sandboxUiSessionEpoch
          )
          this.retire()
          return
        }
        if (
          receipt.slot !== current ||
          receipt.publicationSequence !== this.publicationSequence ||
          receipt.bindingFence !== this.bindingFence
        )
          return
        if (
          Number.isSafeInteger(publication.sessionGeneration) &&
          Number.isSafeInteger(publication.sandboxUiSessionEpoch) &&
          (publication.sessionGeneration < current.workspace.generationFloor ||
            publication.sandboxUiSessionEpoch < current.workspace.identity.sandboxUiSessionEpoch)
        )
          return
        if (
          validLifetime &&
          publication.sandboxUiSessionEpoch === current.workspace.identity.sandboxUiSessionEpoch &&
          publication.accountId === current.workspace.identity.accountId
        ) {
          this.generationFloor = Math.max(this.generationFloor, publication.sessionGeneration)
          current.workspace = {
            ...current.workspace,
            generationFloor: Math.max(
              current.workspace.generationFloor,
              publication.sessionGeneration
            ),
          }
          this.publicationSequence += 1
        }
        this.bindingFence += 1
        if (current.current || current.recoveryEligible) {
          current.current = false
          current.recoveryEligible = false
          try {
            this.fenceReadEntries(current)
          } finally {
            this.changed()
          }
        }
        return
      }
      if (result.kind === 'retain') {
        if (receipt.slot !== current) return
        if (!current.current && receipt.bindingFence !== this.bindingFence) return
        const mayUpdateIngress =
          receipt.publicationSequence === this.publicationSequence ||
          publication.sessionGeneration > current.workspace.generationFloor
        const priorIngress = this.readIngressScope
        current.workspace = result.workspace
        if (!current.current) current.recoveryEligible = true
        this.generationFloor = Math.max(this.generationFloor, publication.sessionGeneration)
        this.publicationSequence += 1
        if (mayUpdateIngress) this.publishReadIngressScope(session)
        const nextIngress = this.readIngressScope
        const bindingChanged =
          mayUpdateIngress &&
          priorIngress.workspaceId === current.workspace.identity.workspaceIncarnation &&
          nextIngress.workspaceId === priorIngress.workspaceId &&
          (priorIngress.scope !== nextIngress.scope ||
            priorIngress.generation !== nextIngress.generation)
        try {
          if (bindingChanged) this.fenceReadAuthority(current)
        } finally {
          this.changed()
        }
        return
      }

      if (
        !newerLifetime &&
        (receipt.slot !== current ||
          receipt.publicationSequence !== this.publicationSequence ||
          receipt.bindingFence !== this.bindingFence)
      )
        return
      replacing = true
    }
    if (
      !Number.isSafeInteger(publication.sessionGeneration) ||
      publication.sessionGeneration < this.generationFloor ||
      !Number.isSafeInteger(publication.sandboxUiSessionEpoch) ||
      publication.sandboxUiSessionEpoch < this.epochFloor ||
      publication.sandboxUiSessionEpoch <= this.invalidatedEpoch ||
      (publication.sandboxUiSessionEpoch === this.epochFloor &&
        publication.accountId !== this.epochAccount)
    )
      return
    const failReplacement = (error: unknown): never => {
      if (replacing && current && this.slot === current) {
        this.generationFloor = Math.max(this.generationFloor, publication.sessionGeneration)
        this.invalidatedEpoch = Math.max(
          this.invalidatedEpoch,
          current.workspace.identity.sandboxUiSessionEpoch
        )
        this.epochFloor = publication.sandboxUiSessionEpoch
        this.epochAccount = publication.accountId
        this.lastKnown = {
          epoch: publication.sandboxUiSessionEpoch,
          birthGeneration: publication.sessionGeneration,
        }
        try {
          this.retire()
        } catch (retireError) {
          throw new AggregateError([error, retireError], 'editor replacement retirement failed')
        }
      }
      throw error
    }
    let workspaceIncarnation!: string
    try {
      workspaceIncarnation = crypto.randomUUID()
    } catch (error) {
      failReplacement(error)
    }
    let workspace: EditorWorkspace
    try {
      workspace = createWorkspace({
        rendererDocumentId: this.documentId,
        workspaceIncarnation,
        sandboxUiSessionEpoch: publication.sandboxUiSessionEpoch,
        accountId: publication.accountId,
        editorService: publication.editorService,
        birthSessionGeneration: publication.sessionGeneration,
      })
    } catch (error) {
      if (replacing) failReplacement(error)
      // An incomplete or invalid Main projection cannot authorize an editor workspace.
      return
    }
    {
      this.generationFloor = Math.max(this.generationFloor, publication.sessionGeneration)
      this.publicationSequence += 1
      if (publication.sandboxUiSessionEpoch > this.epochFloor) {
        this.epochFloor = publication.sandboxUiSessionEpoch
        this.epochAccount = publication.accountId
      }
      this.lastKnown = {
        epoch: publication.sandboxUiSessionEpoch,
        birthGeneration: publication.sessionGeneration,
      }
      const registry = new EditorRegistry<DocumentEditorEntry>(
        workspace.identity.workspaceIncarnation
      )
      registry.bindAdmissionGate(
        () =>
          !this.purgingReads &&
          this.slot?.registry === registry &&
          (this.slot.current || this.slot.recoveryEligible)
      )
      const registryView: RegistryView = Object.freeze({
        begin: () => registry.begin(),
        cancel: candidate => registry.cancel(candidate),
        isPending: candidate => registry.isPending(candidate),
        resolveCandidate: (candidate, key) => registry.resolveCandidate(candidate, key),
        get: key => {
          const entry = registry.get(key)
          return entry?.value.reader.view().kind === 'visible' ? entry : undefined
        },
        getById: (workspaceId, entryId) => {
          const entry = registry.getById(workspaceId, entryId)
          return entry?.value.reader.view().kind === 'visible' ? entry : undefined
        },
        isLive: entry => registry.isLive(entry),
      })
      // Install the validated successor in one synchronous transaction before
      // notifying subscribers, so reentrant publications see its full identity.
      if (current) {
        this.disposeReadOwners()
        current.registry.dispose()
      }
      this.slot = { workspace, registry, registryView, current: true, recoveryEligible: false }
      this.publishReadIngressScope(session)
      this.changed()
    }
  }

  readonly invalidate = (generation: number): void => {
    this.prepareInvalidation(generation)?.()
  }

  /** Fence the qualifying old workspace before any outward invalidation notification. */
  readonly prepareInvalidation = (generation: number): (() => void) | null => {
    if (!Number.isSafeInteger(generation) || generation < 0) return null
    this.generationFloor = Math.max(this.generationFloor, generation)
    const current = this.slot
    if (!current) {
      if (this.lastKnown && generation > this.lastKnown.birthGeneration)
        this.invalidatedEpoch = Math.max(this.invalidatedEpoch, this.lastKnown.epoch)
      return null
    }
    const { identity } = current.workspace
    if (
      invalidateWorkspace(
        current.workspace,
        identity.rendererDocumentId,
        identity.workspaceIncarnation,
        generation
      ).kind === 'retire'
    ) {
      this.invalidatedEpoch = Math.max(this.invalidatedEpoch, identity.sandboxUiSessionEpoch)
      this.resetFence += 1
      const fence = this.resetFence
      const publication = this.publicationSequence
      const readers = [...this.readOwners.entries()]
      this.compositionReceipts = new WeakMap()
      this.hiddenAbandonReceipts = new WeakMap()
      this.compositionReceiptIndex = new WeakMap()
      this.hiddenAbandonReceiptIndex = new WeakMap()
      this.readOwners.clear()
      this.stopReadRestrictionIngress()
      this.attachmentClaims.clear()
      this.provisionalEntries.clear()
      this.slot = null
      this.setReadIngressScope(null, null, null)
      current.registry.dispose()
      for (const [entry] of readers) entry.value.reader.fenceConcealed()
      return () => {
        for (const [entry, releaseGate] of readers) {
          entry.value.reader.dispose()
          releaseGate()
        }
        if (!this.slot && this.resetFence === fence && this.publicationSequence === publication)
          this.changed()
      }
    }
    return null
  }
}

const owners = new WeakMap<Document, EditorDocumentOwner>()

/** Idempotent for one Document; creates no cross-document/shared persistent state. */
export function editorDocumentOwner(document: Document): EditorDocumentOwner {
  let owner = owners.get(document)
  if (!owner) {
    owner = new EditorDocumentOwner()
    owners.set(document, owner)
  }
  return owner
}

/** Explicit document teardown, also usable by isolated test documents. */
export function destroyEditorDocumentOwner(document: Document): void {
  const owner = owners.get(document)
  if (owner) owner.destroy()
  owners.delete(document)
}

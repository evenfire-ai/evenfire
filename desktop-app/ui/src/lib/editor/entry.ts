import type { EditorReadResult, EditorSaveResult } from '../../../../src/gfs/editorOutcome'
import { MAX_EDITOR_BYTES } from '../../../../src/gfs/editorPolicy'
import { EditorTextError, encodeEditorText } from '../../../../src/gfs/editorTextCodec'
import { EditorChoiceOwner } from './choice'
import {
  type CoherentDraftContent,
  type Draft,
  createDraft,
  editDraft,
  observeDraft,
  reconcileVerifiedSave,
  recordAttributedSave,
  sameEditorBytes,
} from './draft'
import { createDraftMetrics, updateDraftMetrics } from './draftMetrics'
import {
  type DependentFollowUpToken,
  EditorObservationCoordinator,
  type ObservationOwner,
} from './observation'
import { EditorPreviewActivation } from './previewActivation'

type ContentResult = Extract<EditorReadResult, { kind: 'content' }>

function sourceAdapter(name: unknown): 'markdown' | 'text' | null {
  if (typeof name !== 'string') return null
  if (/\.txt$/i.test(name)) return 'text'
  if (/\.(?:md|markdown)$/i.test(name)) return 'markdown'
  return null
}
export type EditorEntryReadDependencies = {
  /** The canonical resolve's label, retained with this document-owned entry. */
  entryName?: string
  /** Invokes the real admitted read; Main independently checks authority. */
  read: (budget: { remainingMs: number; wallCutoffMs: number }) => Promise<EditorReadResult>
  isCurrent: () => boolean
  canRead: () => boolean
  canExpose: () => boolean
  /** Optional additional producer-backed change fence; it supplies no access grant.
   * Cleanup returns false if it observes an invalidating change of its own source. */
  captureDisplayFence?: () => {
    current: () => boolean
    release: () => boolean | void
  }
  /** Current close-decision revision, or null while the document holds a decision. */
  sourceReplacementCloseFence?: () => number | null
  /** Check exact entry/resource and applicable content before accepting any bytes. */
  accepts: (result: ContentResult) => boolean
  onSessionExpired: () => void
  onChange?: () => void
}

export type EditorCompositionSelection = Readonly<{
  start: number
  end: number
  direction: 'forward' | 'backward' | 'none'
}>
type SaveSnapshot = Readonly<{
  text: string
  codec: Draft['base']['codec']
  ifMatch: number
  revision: number
}>
type SaveOptions = {
  /** Current configured budget supplied by a trusted renderer configuration path. */
  budgetMs: number
  canSave: () => boolean
  eligibilityRevision: () => number
  /** Exact live workspace, entry and originating service/lifetime, independent of read permission. */
  canAttribute: () => boolean
  /** Stable for the exact live entry/document/lifetime/service; excludes team and read permission. */
  attributionRevision: () => number
  /** A separate, deliberate conditional attempt admitted only under a held write restriction. */
  intent?: 'ordinary' | 'recovery'
  send: (
    snapshot: SaveSnapshot,
    budget: { remainingMs: number; wallCutoffMs: number }
  ) => Promise<EditorSaveResult>
}
type SaveDelivery = { finish: ((result: EditorSaveResult) => void) | null }
type SaveAttempt = {
  token: symbol
  timer: ReturnType<typeof setTimeout> | null
  snapshot: SaveSnapshot | null
  delivery: SaveDelivery
  invoked: boolean
  acknowledged: boolean
}
type UnknownSaveSettlement = Readonly<{
  attempt: symbol
  revision: number
  ifMatch: number
}>
type SaveVerification = {
  attempt: SaveAttempt
  deadline: number
  wallCutoffMs: number
  checkAttribution: () => boolean
  owner: ObservationOwner | null
  dependent: DependentFollowUpToken | null
}

// Pending promises retain only this small relay after an attempt ends.
function watchSaveResult(request: Promise<EditorSaveResult>, delivery: SaveDelivery): void {
  void Promise.resolve(request).then(
    result => delivery.finish?.(result),
    () => delivery.finish?.({ kind: 'unknown' })
  )
}
type View =
  | { kind: 'concealed' }
  | { kind: 'visible'; text: string; revision: number; verifiedFloor: number }
type Status = 'idle' | 'loading' | 'ready' | 'inconclusive' | 'retryable' | 'restricted'
type SourceReplacementBasis = Readonly<{
  revision: number
  riskRevision: number
  closeFence: number
}>
export type EditorSourceRestriction =
  | 'content_too_large'
  | 'invalid_utf8'
  | 'unsupported_newlines'
  | 'unsupported_type'
  | 'incompatible_source'
const RETRY_MS = [5000, 10000, 20000, 40000, 60000] as const

/**
 * Synchronous read slot for one live entry. No method grants authority; caller predicates
 * must reflect the current document, entry and delivered access. A cached observation
 * alone never re-exposes a concealed entry; Save attribution is owned separately.
 */
export class EditorEntryReadOwner {
  private readonly coordinator = new EditorObservationCoordinator()
  private readonly choices = new EditorChoiceOwner(this)
  private conflictReceipts = new WeakMap<
    object,
    {
      base: CoherentDraftContent
      observation: CoherentDraftContent
      draftText: string
      observationVersion: number
      observationRevision: number
      revision: number
      proof: number
      input: number
      interaction: number
      interactionRevision: () => number
    }
  >()
  private replacementReceipts = new WeakMap<
    object,
    {
      candidate: SourceReplacementBasis
      observationRevision: number
      input: number
      interaction: number
      interactionRevision: () => number
    }
  >()
  private replacementRead: SourceReplacementBasis | null = null
  private replacementCandidate: SourceReplacementBasis | null = null
  private observationRevision = 0
  private observationCurrent = false
  private draft: Draft | null = null
  private draftMetrics: ReturnType<typeof createDraftMetrics> | null = null
  private coherentName: string | null = null
  private draftAdapter: 'markdown' | 'text' | null = null
  private concealed = true
  private attached = true
  private disposed = false
  private proof = 0
  private inputToken: symbol | null = null
  private inputSequence = 0
  private composition: {
    readonly token: symbol
    readonly input: symbol
  } | null = null
  private compositionSelection: {
    readonly token: symbol
    readonly selection: EditorCompositionSelection
  } | null = null
  private activeSaveValue: SaveAttempt | null = null
  private saveRiskRevision = 0
  private latestUnknownSave: UnknownSaveSettlement | null = null
  private get activeSave(): SaveAttempt | null {
    return this.activeSaveValue
  }
  private set activeSave(value: SaveAttempt | null) {
    if (this.activeSaveValue !== value) this.saveRiskRevision += 1
    this.activeSaveValue = value
  }
  private verification: SaveVerification | null = null
  private readonly verificationOnlyOwners = new WeakSet<ObservationOwner>()
  private readonly independentJoinOwners = new WeakMap<ObservationOwner, number>()
  private readonly supersededReloadOwners = new WeakSet<ObservationOwner>()
  private pendingReloadOwner: ObservationOwner | null = null
  private lastSaveResult: EditorSaveResult | { kind: 'success_current' } | null = null
  private rejectedSaveBasis: number | null = null
  private highestUncertainIfMatch: number | null = null
  private writeRestrictionActive = false
  private writeRestrictionSequence = 0
  private conflictDecisionOpen = false
  private interest = 0
  private launchSequence = 0
  private admissionGate: (() => boolean) | null = null
  private readStatus: Status = 'idle'
  private sourceRestriction: EditorSourceRestriction | null = null
  private retryCount = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null
  private previewBinding: {
    canActivate: () => boolean
    interactionRevision: () => number
  } | null = null
  private readonly preview = new EditorPreviewActivation(
    () => this.view(),
    () =>
      Boolean(
        this.previewBinding &&
        this.attached &&
        !this.disposed &&
        !this.composition &&
        !this.sourceRestriction &&
        this.draftAdapter === 'markdown' &&
        this.draftMetrics &&
        this.draftMetrics.invalidSurrogates === 0 &&
        this.draftMetrics.encodedBytes <= MAX_EDITOR_BYTES &&
        this.previewBinding.canActivate()
      ),
    () => this.previewBinding?.interactionRevision() ?? -1
  )

  constructor(private readonly deps: EditorEntryReadDependencies) {}

  private setDraft(draft: Draft | null): void {
    if (draft && this.draft && draft.revision !== this.draft.revision) {
      this.clearSourceReplacement()
      this.preview.acceptedRevision(draft.revision)
      this.latestUnknownSave = null
    }
    const previous = this.draftMetrics
    this.draftMetrics = !draft
      ? null
      : previous &&
          previous.codec.bom === draft.base.codec.bom &&
          previous.codec.newline === draft.base.codec.newline
        ? updateDraftMetrics(previous, draft.text)
        : createDraftMetrics(draft.text, draft.base.codec)
    this.draft = draft
  }

  /** A presentation-local capability; entry state survives a presentation remount. */
  attachPreview(
    canActivate: () => boolean,
    interactionRevision: () => number
  ): {
    activate: () => ReturnType<EditorPreviewActivation['activate']>
    project: () => ReturnType<EditorPreviewActivation['project']>
    fail: (receipt: object) => boolean
    edit: () => void
    dispose: () => void
  } | null {
    if (this.disposed || !this.attached) return null
    this.preview.presentationLost()
    const binding = { canActivate, interactionRevision }
    this.previewBinding = binding
    const current = () => this.previewBinding === binding && this.attached && !this.disposed
    return {
      activate: () => {
        if (!current()) return 'unavailable'
        const result = this.preview.activate()
        return current() ? result : 'unavailable'
      },
      project: () => {
        if (!current()) return { kind: 'concealed' }
        const result = this.preview.project()
        return current() ? result : { kind: 'concealed' }
      },
      fail: receipt => current() && this.preview.fail(receipt) && current(),
      edit: () => {
        if (current()) this.preview.edit()
      },
      dispose: () => {
        if (!current()) return
        this.previewBinding = null
        this.preview.presentationLost()
      },
    }
  }

  view(): View {
    const proof = this.proof
    const draft = this.draft
    if (this.disposed || this.concealed || !draft) return { kind: 'concealed' }
    const fence = this.deps.captureDisplayFence?.()
    let valid = false
    let releasedCurrent = true
    let fenceReleased = false
    const releaseFence = () => {
      if (fenceReleased) return
      fenceReleased = true
      releasedCurrent = fence?.release() !== false
    }
    try {
      const current = this.deps.isCurrent()
      const permitted = this.deps.canExpose()
      const unchanged = fence?.current() ?? true
      // Latch observed loss without notifying from a selector/render.
      if (
        (!current || !permitted) &&
        !this.disposed &&
        !this.concealed &&
        proof === this.proof &&
        draft === this.draft
      )
        this.fenceConcealed()
      const currentAfter = this.deps.isCurrent()
      const permittedAfter = this.deps.canExpose()
      const unchangedAfter = fence?.current() ?? true
      if (
        (!current || !permitted || !currentAfter || !permittedAfter) &&
        !this.disposed &&
        !this.concealed &&
        proof === this.proof &&
        draft === this.draft
      )
        this.fenceConcealed()
      valid =
        current &&
        permitted &&
        unchanged &&
        currentAfter &&
        permittedAfter &&
        unchangedAfter &&
        !this.disposed &&
        !this.concealed &&
        proof === this.proof &&
        draft === this.draft
      releaseFence()
    } finally {
      releaseFence()
    }
    if (
      !valid ||
      !releasedCurrent ||
      this.disposed ||
      this.concealed ||
      proof !== this.proof ||
      draft !== this.draft
    )
      return { kind: 'concealed' }
    return {
      kind: 'visible',
      text: draft.text,
      revision: draft.revision,
      verifiedFloor: draft.verifiedFloor,
    }
  }

  /** Current coherent bytes shown by the conflict decision; text remains access-gated. */
  conflictObservation(): { text: string; version: number } | null {
    const draft = this.draft
    const observation = draft?.observation
    if (
      this.view().kind !== 'visible' ||
      !this.observationCurrent ||
      !draft ||
      !observation ||
      observation.version !== draft.verifiedFloor ||
      observation.version < draft.base.version ||
      sameEditorBytes(draft.base, observation) ||
      this.choices.peek(draft) ||
      this.composition ||
      this.activeSave ||
      this.sourceRestriction ||
      !this.attached ||
      this.disposed
    )
      return null
    return { text: observation.text, version: observation.version }
  }

  hasConflictChoice(): boolean {
    return Boolean(this.draft && this.choices.peek(this.draft))
  }

  setConflictDecisionOpen(open: boolean): void {
    if (this.disposed || this.conflictDecisionOpen === open) return
    this.conflictDecisionOpen = open
    if (open) this.clearSourceReplacement()
    this.changed()
  }

  hasConflictDecisionOpen(): boolean {
    return !this.disposed && this.conflictDecisionOpen
  }

  /** Replace local text only for the exact still-current displayed conflict decision. */
  reloadObservedDecision(receipt: object, decisionCurrent: () => boolean): boolean {
    const accepted = this.consumeConflictDecision(receipt, decisionCurrent)
    return accepted ? this.replaceObservedDraft(accepted.draft, accepted.observation) : false
  }

  private replaceObservedDraft(draft: Draft, observation: CoherentDraftContent): boolean {
    if (!Number.isSafeInteger(draft.revision + 1)) return false
    this.setDraft({
      text: observation.text,
      revision: draft.revision + 1,
      base: { ...observation, codec: { ...observation.codec } },
      observation: null,
      verifiedFloor: observation.version,
    })
    this.sourceRestriction = null
    this.rejectedSaveBasis = null
    this.lastSaveResult = null
    this.changed()
    return true
  }

  private replacementBasis(): SourceReplacementBasis | null {
    const closeFence = this.deps.sourceReplacementCloseFence
      ? this.deps.sourceReplacementCloseFence()
      : 0
    const draft = this.draft
    if (
      closeFence === null ||
      !draft ||
      this.disposed ||
      !this.attached ||
      this.concealed ||
      this.writeRestrictionActive ||
      this.hasUnresolvedText() ||
      this.captureSaveRisk().requiresWarning
    )
      return null
    return { revision: draft.revision, riskRevision: this.saveRiskRevision, closeFence }
  }

  private replacementBasisCurrent(basis: SourceReplacementBasis): boolean {
    const current = this.replacementBasis()
    return (
      current !== null &&
      current.revision === basis.revision &&
      current.riskRevision === basis.riskRevision &&
      current.closeFence === basis.closeFence
    )
  }

  private clearSourceReplacement(): void {
    this.replacementRead = null
    this.replacementCandidate = null
  }

  private currentReplacement() {
    const candidate = this.replacementCandidate
    const draft = this.draft
    const observation = draft?.observation
    if (
      !candidate ||
      !draft ||
      !observation ||
      this.sourceRestriction !== 'incompatible_source' ||
      this.readStatus !== 'ready' ||
      !this.observationCurrent ||
      observation.version !== draft.verifiedFloor ||
      observation.version <= draft.base.version ||
      !this.replacementBasisCurrent(candidate)
    )
      return null
    return { candidate, draft, observation }
  }

  /** A replacement receipt has no Continue or Save authority. */
  captureSourceReplacement(interactionRevision: () => number): object | null {
    const replacement = this.currentReplacement()
    if (!replacement) return null
    const interaction = interactionRevision()
    const observationRevision = this.observationRevision
    const input = this.inputSequence
    if (
      !Number.isSafeInteger(interaction) ||
      interaction < 0 ||
      !this.eligible() ||
      this.view().kind !== 'visible' ||
      interactionRevision() !== interaction ||
      this.inputSequence !== input ||
      this.observationRevision !== observationRevision ||
      this.currentReplacement()?.candidate !== replacement.candidate
    )
      return null
    const receipt = Object.freeze({})
    this.replacementReceipts.set(receipt, {
      candidate: replacement.candidate,
      observationRevision,
      input,
      interaction,
      interactionRevision,
    })
    return receipt
  }

  useSourceReplacement(receipt: object, decisionCurrent: () => boolean): boolean {
    const captured = this.replacementReceipts.get(receipt)
    this.replacementReceipts.delete(receipt)
    if (!captured) return false
    const current = () => {
      const interaction = captured.interactionRevision()
      const replacement = this.currentReplacement()
      return replacement?.candidate === captured.candidate &&
        this.observationRevision === captured.observationRevision &&
        this.inputSequence === captured.input &&
        interaction === captured.interaction
        ? replacement
        : null
    }
    if (
      !current() ||
      !decisionCurrent() ||
      !current() ||
      !this.eligible() ||
      !current() ||
      this.view().kind !== 'visible'
    )
      return false
    const replacement = current()
    return replacement
      ? this.replaceObservedDraft(replacement.draft, replacement.observation)
      : false
  }

  /** Apply a deliberate visible Discard to this entry's permitted saved base. */
  discardVisibleDraft(risk?: { riskRevision: number; warningAcknowledged: boolean }): boolean {
    const draft = this.draft
    const saveRisk = this.captureSaveRisk()
    if (
      (saveRisk.requiresWarning &&
        (!risk?.warningAcknowledged || risk.riskRevision !== saveRisk.revision)) ||
      (risk && risk.riskRevision !== saveRisk.revision) ||
      !draft ||
      this.view().kind !== 'visible' ||
      this.composition ||
      this.disposed ||
      !this.attached ||
      !this.deps.isCurrent() ||
      this.view().kind !== 'visible' ||
      this.draft !== draft ||
      this.composition
    )
      return false
    if (this.activeSave) {
      if (!risk?.warningAcknowledged || risk.riskRevision !== this.captureSaveRisk().revision)
        return false
      const attempt = this.activeSave
      if (attempt.timer !== null) clearTimeout(attempt.timer)
      if (this.verification?.attempt === attempt) this.clearVerification(this.verification)
      if (attempt.invoked && !attempt.acknowledged && attempt.snapshot)
        this.noteUncertain(attempt.snapshot.ifMatch)
      attempt.snapshot = null
      attempt.delivery.finish = null
      this.activeSave = null
      this.lastSaveResult = attempt.acknowledged
        ? { kind: 'success_unverified' }
        : attempt.invoked
          ? { kind: 'unknown' }
          : { kind: 'no_launch' }
    }
    if (
      !this.deps.isCurrent() ||
      this.view().kind !== 'visible' ||
      this.draft !== draft ||
      this.composition
    )
      return false
    const choice = this.choices.peek(draft)
    if (choice && !this.choices.revoke(choice)) return false
    if (!Number.isSafeInteger(draft.revision + 1)) return false
    this.setDraft({
      ...draft,
      text: draft.base.text,
      revision: draft.revision + 1,
    })
    this.changed()
    return true
  }

  /** Protected projection: the label belongs to the same current coherent read. */
  presentation():
    | { kind: 'concealed' }
    | {
        kind: 'visible'
        name: string
        text: string
        revision: number
        verifiedFloor: number
      } {
    const name = this.coherentName
    const draft = this.draft
    const proof = this.proof
    if (!name || !draft) return { kind: 'concealed' }
    const view = this.view()
    if (
      view.kind !== 'visible' ||
      this.disposed ||
      this.concealed ||
      this.proof !== proof ||
      this.draft !== draft ||
      this.coherentName !== name
    )
      return { kind: 'concealed' }
    return { ...view, name }
  }

  /** Current protected snapshot diagnosis; never grants access or Save authority. */
  draftDiagnosis(): {
    revision: number
    kind: 'valid' | 'invalid_text' | 'content_too_large'
  } | null {
    const draft = this.draft
    const metrics = this.draftMetrics
    const proof = this.proof
    if (
      !draft ||
      !metrics ||
      this.view().kind !== 'visible' ||
      this.draft !== draft ||
      this.draftMetrics !== metrics ||
      this.proof !== proof ||
      this.disposed ||
      this.concealed
    )
      return null
    return {
      revision: draft.revision,
      kind:
        draft.text.length > MAX_EDITOR_BYTES
          ? 'content_too_large'
          : metrics.invalidSurrogates
            ? 'invalid_text'
            : metrics.encodedBytes > MAX_EDITOR_BYTES
              ? 'content_too_large'
              : 'valid',
    }
  }

  writeRestrictionState(): Readonly<{ active: boolean; sequence: number }> {
    return {
      active: this.writeRestrictionActive,
      sequence: this.writeRestrictionSequence,
    }
  }

  sourceRestrictionState(): EditorSourceRestriction | null {
    return this.sourceRestriction
  }

  /** Consume one current applicable denial before any React notification can run. */
  restrictWrite(): boolean {
    if (this.disposed || this.writeRestrictionSequence >= Number.MAX_SAFE_INTEGER) return false
    this.clearSourceReplacement()
    this.writeRestrictionSequence += 1
    this.writeRestrictionActive = true
    this.revokeInput()
    this.preview.presentationLost()
    queueMicrotask(() => {
      if (this.disposed) return
      try {
        this.changed()
      } catch (error) {
        globalThis.reportError(error)
      }
    })
    return true
  }

  /**
   * Mount-local input capability. The host supplies current input/mount/hold
   * eligibility check and a side-effect-free monotonic revision that advances
   * synchronously for every external mount, input-eligibility or input-hold transition.
   * The entry-owned composition hold has its own exact identity and is excluded
   * from that host revision and from the host predicate's external holds.
   * An applicable write denial revokes local mutation eligibility synchronously.
   * Concealment, replacement or unmount also revokes this token.
   * A proposal never supplies read or write authority itself.
   */
  attachInput(
    canAccept: () => boolean,
    eligibilityRevision: () => number
  ): {
    isCurrent: () => boolean
    accept: (revision: number, text: string) => boolean
    beginComposition: () => {
      commit: (revision: number, text: string) => boolean
      abandon: () => boolean
    } | null
    dispose: () => void
  } | null {
    const sequence = ++this.inputSequence
    const eligibility = eligibilityRevision()
    const draft = this.draft
    const proof = this.proof
    if (
      !Number.isSafeInteger(eligibility) ||
      eligibility < 0 ||
      !draft ||
      this.sourceRestriction ||
      this.writeRestrictionActive ||
      !this.attached ||
      this.view().kind !== 'visible' ||
      !canAccept() ||
      this.view().kind !== 'visible' ||
      !this.attached ||
      this.disposed ||
      this.concealed ||
      this.sourceRestriction ||
      this.writeRestrictionActive ||
      this.inputSequence !== sequence ||
      this.draft !== draft ||
      this.proof !== proof ||
      eligibilityRevision() !== eligibility
    )
      return null
    const token = Symbol('editor input mount')
    this.inputToken = token
    const accept = (
      revision: number,
      text: string,
      composition: typeof this.composition
    ): boolean => {
      const currentEligibility = eligibilityRevision()
      const current = this.draft
      const currentProof = this.proof
      if (
        !Number.isSafeInteger(currentEligibility) ||
        currentEligibility < 0 ||
        currentEligibility !== eligibility ||
        !current ||
        !this.attached ||
        current.revision !== revision ||
        this.inputToken !== token ||
        this.composition !== composition ||
        this.view().kind !== 'visible' ||
        !canAccept() ||
        this.view().kind !== 'visible' ||
        !this.attached ||
        this.sourceRestriction ||
        this.writeRestrictionActive ||
        this.disposed ||
        this.concealed ||
        this.inputToken !== token ||
        this.composition !== composition ||
        this.draft !== current ||
        this.proof !== currentProof ||
        eligibilityRevision() !== currentEligibility ||
        this.inputToken !== token ||
        this.composition !== composition ||
        this.disposed ||
        !this.attached ||
        this.concealed ||
        this.draft !== current ||
        this.proof !== currentProof
      )
        return false
      if (typeof text !== 'string' || text.includes('\r')) return false
      const next = editDraft(current, text)
      if (composition) {
        this.composition = null
        if (this.compositionSelection?.token === composition.token) this.compositionSelection = null
      }
      if (next !== current) this.setDraft(next)
      if (next !== current || composition) this.changed()
      return true
    }
    return {
      isCurrent: () => this.inputToken === token,
      accept: (revision, text) => accept(revision, text, null),
      beginComposition: () => {
        const current = this.draft
        const currentProof = this.proof
        if (
          !current ||
          this.composition ||
          this.inputToken !== token ||
          this.disposed ||
          !this.attached ||
          this.sourceRestriction ||
          this.writeRestrictionActive ||
          eligibilityRevision() !== eligibility ||
          this.view().kind !== 'visible' ||
          !canAccept() ||
          this.view().kind !== 'visible' ||
          this.inputToken !== token ||
          this.composition ||
          this.disposed ||
          !this.attached ||
          this.sourceRestriction ||
          this.writeRestrictionActive ||
          this.draft !== current ||
          this.proof !== currentProof ||
          eligibilityRevision() !== eligibility ||
          this.inputToken !== token ||
          this.composition ||
          this.disposed ||
          !this.attached ||
          this.concealed ||
          this.draft !== current ||
          this.proof !== currentProof
        )
          return null
        const hold = { token: Symbol('composition'), input: token }
        this.clearSourceReplacement()
        this.compositionSelection = null
        this.composition = hold
        this.preview.presentationLost()
        this.changed()
        return {
          commit: (revision, text) => accept(revision, text, hold),
          abandon: () => {
            if (
              this.inputToken !== token ||
              !this.attached ||
              this.disposed ||
              this.proof !== currentProof ||
              eligibilityRevision() !== eligibility ||
              this.inputToken !== token ||
              !this.attached ||
              this.disposed ||
              this.proof !== currentProof
            )
              return false
            return this.abandonComposition(hold.token)
          },
        }
      },
      dispose: () => {
        if (this.inputToken === token) this.revokeInput()
      },
    }
  }

  /** Opaque text-free obligation for exact close-resolution ownership. */
  captureComposition(): symbol | null {
    return this.disposed ? null : (this.composition?.token ?? null)
  }

  /** Keep only selection offsets with the entry-owned hold across presentation remounts. */
  recordCompositionSelection(token: symbol, selection: EditorCompositionSelection): boolean {
    if (
      this.disposed ||
      this.composition?.token !== token ||
      !Number.isSafeInteger(selection.start) ||
      !Number.isSafeInteger(selection.end) ||
      selection.start < 0 ||
      selection.end < selection.start ||
      !['forward', 'backward', 'none'].includes(selection.direction)
    )
      return false
    this.compositionSelection = { token, selection: { ...selection } }
    return true
  }

  hasResolvedCompositionSelection(): boolean {
    return Boolean(
      !this.disposed &&
      this.compositionSelection &&
      this.compositionSelection.token !== this.composition?.token &&
      !this.composition
    )
  }

  /** Consume only after the exact composition hold has resolved. */
  takeResolvedCompositionSelection(): EditorCompositionSelection | null {
    if (this.disposed || this.composition || !this.compositionSelection) return null
    const selection = this.compositionSelection.selection
    this.compositionSelection = null
    return { ...selection }
  }

  captureInputFence(): number {
    return this.inputSequence
  }

  /** Call only for a deliberate current resolution of this exact obligation. */
  abandonComposition(token: symbol): boolean {
    const hold = this.composition
    if (!hold || hold.token !== token || this.disposed) return false
    this.composition = null
    if (this.inputToken === hold.input) this.revokeInput()
    this.changed()
    return true
  }

  /** Deliberate visible abandonment of only the current native preedit hold. */
  abandonVisibleComposition(): boolean {
    const token = this.composition?.token
    if (
      !token ||
      this.view().kind !== 'visible' ||
      this.disposed ||
      !this.attached ||
      this.view().kind !== 'visible'
    )
      return false
    return this.abandonComposition(token)
  }

  /** Capture only an exact current conflict; the caller owns the active decision. */
  captureConflictDecision(interactionRevision: () => number): object | null {
    const draft = this.draft
    const proof = this.proof
    const input = this.inputSequence
    const interaction = interactionRevision()
    if (
      !this.observationCurrent ||
      !draft?.observation ||
      draft.observation.version !== draft.verifiedFloor ||
      draft.observation.version < draft.base.version ||
      this.choices.peek(draft) ||
      !Number.isSafeInteger(interaction) ||
      interaction < 0 ||
      this.composition ||
      this.activeSave ||
      this.sourceRestriction ||
      !this.attached ||
      this.disposed ||
      !this.conflictDecisionOpen ||
      sameEditorBytes(draft.base, draft.observation) ||
      this.view().kind !== 'visible' ||
      this.draft !== draft ||
      this.proof !== proof ||
      this.inputSequence !== input ||
      !this.deps.isCurrent() ||
      this.composition ||
      !this.observationCurrent ||
      this.activeSave ||
      this.sourceRestriction ||
      !this.attached ||
      this.disposed ||
      this.choices.peek(draft) ||
      interactionRevision() !== interaction
    )
      return null
    const receipt = Object.freeze({})
    this.conflictReceipts.set(receipt, {
      base: { ...draft.base, codec: { ...draft.base.codec } },
      observation: {
        ...draft.observation,
        codec: { ...draft.observation.codec },
      },
      draftText: draft.text,
      observationVersion: draft.observation.version,
      observationRevision: this.observationRevision,
      revision: draft.revision,
      proof,
      input,
      interaction,
      interactionRevision,
    })
    return receipt
  }

  /** Record consent only for the exact still-current observation and deliberate interaction. */
  continueObserved(receipt: object, decisionCurrent: () => boolean): boolean {
    const accepted = this.consumeConflictDecision(receipt, decisionCurrent)
    if (!accepted) return false
    const { draft, observation } = accepted
    if (!this.choices.choose(draft, observation)) return false
    this.changed()
    return true
  }

  private consumeConflictDecision(
    receipt: object,
    decisionCurrent: () => boolean
  ): { draft: Draft; observation: NonNullable<Draft['observation']> } | null {
    const captured = this.conflictReceipts.get(receipt)
    this.conflictReceipts.delete(receipt)
    if (!captured) return null
    const valid = () => {
      const draft = this.draft
      const observation = draft?.observation
      return Boolean(
        draft &&
        observation &&
        draft.text === captured.draftText &&
        sameEditorBytes(draft.base, captured.base) &&
        draft.base.version === captured.base.version &&
        sameEditorBytes(observation, captured.observation) &&
        this.observationCurrent &&
        this.deps.isCurrent() &&
        !this.disposed &&
        this.attached &&
        !this.composition &&
        !this.activeSave &&
        !this.sourceRestriction &&
        this.proof === captured.proof &&
        this.inputSequence === captured.input &&
        draft.revision === captured.revision &&
        !this.choices.peek(draft) &&
        observation.version === captured.observationVersion &&
        this.observationRevision === captured.observationRevision &&
        this.conflictDecisionOpen &&
        draft.verifiedFloor === observation.version &&
        observation.version >= draft.base.version &&
        !sameEditorBytes(draft.base, observation) &&
        captured.interactionRevision() === captured.interaction
      )
    }
    if (
      !valid() ||
      this.view().kind !== 'visible' ||
      !valid() ||
      !decisionCurrent() ||
      !valid() ||
      this.view().kind !== 'visible' ||
      !valid()
    )
      return null
    return { draft: this.draft!, observation: this.draft!.observation! }
  }

  /** Text-free prospective-risk flag; an uncertain earlier PUT may still commit. */
  mayStillChange(): boolean {
    return this.highestUncertainIfMatch !== null
  }

  /** Text-free, monotone fence for a local warning; it grants no decision authority. */
  captureSaveRisk(): { revision: number; requiresWarning: boolean } {
    return {
      revision: this.saveRiskRevision,
      requiresWarning: this.activeSave !== null || this.mayStillChange(),
    }
  }

  private noteUncertain(ifMatch: number): void {
    if (this.draft && this.draft.verifiedFloor > ifMatch) return
    const next = Math.max(this.highestUncertainIfMatch ?? -1, ifMatch)
    if (next !== this.highestUncertainIfMatch) this.saveRiskRevision += 1
    this.highestUncertainIfMatch = next
  }

  private recordUnknownSaveSettlement(attempt: SaveAttempt, snapshot: SaveSnapshot): void {
    const draft = this.draft
    this.latestUnknownSave =
      draft && draft.revision === snapshot.revision
        ? { attempt: attempt.token, revision: snapshot.revision, ifMatch: snapshot.ifMatch }
        : null
    const unknownSave = this.latestUnknownSave
    const observation = draft?.observation
    if (
      !unknownSave ||
      unknownSave.attempt !== attempt.token ||
      unknownSave.revision !== snapshot.revision ||
      unknownSave.ifMatch !== snapshot.ifMatch ||
      !draft ||
      !observation ||
      !this.observationCurrent ||
      this.activeSave ||
      this.choices.peek(draft) ||
      this.sourceRestriction
    )
      return
    const proof = this.proof
    const observationRevision = this.observationRevision
    const stateCurrent = () =>
      this.latestUnknownSave === unknownSave &&
      this.draft === draft &&
      this.proof === proof &&
      this.observationCurrent &&
      this.observationRevision === observationRevision &&
      draft.observation === observation &&
      !this.activeSave &&
      !this.choices.peek(draft) &&
      !this.sourceRestriction
    try {
      if (!this.eligible() || this.view().kind !== 'visible' || !this.deps.canExpose()) return
      if (!stateCurrent() || this.view().kind !== 'visible') return
      const reconciled = reconcileVerifiedSave(
        draft,
        {
          text: snapshot.text,
          codec: snapshot.codec,
          ifMatch: snapshot.ifMatch,
        },
        observation
      )
      if (reconciled.kind !== 'reconciled' || !stateCurrent()) return
      this.setDraft(reconciled.draft)
      this.latestUnknownSave = null
      this.retireUncertainWarning(reconciled.draft.verifiedFloor)
    } catch (error) {
      globalThis.reportError(error)
    }
  }

  private retireUncertainWarning(version: number): void {
    if (this.highestUncertainIfMatch !== null && version > this.highestUncertainIfMatch) {
      this.highestUncertainIfMatch = null
      this.saveRiskRevision += 1
    }
  }

  private clearVerification(verification: SaveVerification): void {
    if (this.verification !== verification) return
    if (verification.dependent) this.coordinator.cancelDependentFollowUp(verification.dependent)
    this.verification = null
  }

  private finishVerification(verification: SaveVerification, mayReconcile: boolean): void {
    const attempt = verification.attempt
    if (this.verification !== verification || this.activeSave !== attempt || this.disposed) return
    let attributable = false
    try {
      attributable = verification.checkAttribution()
    } catch (error) {
      globalThis.reportError(error)
    }
    if (this.verification !== verification || this.activeSave !== attempt || this.disposed) return
    const proof = this.proof
    const owner = verification.owner
    let currentRead = false
    let displayFenceReleased = false
    if (attributable && mayReconcile && owner && this.coordinator.isCurrent(owner)) {
      let displayFence:
        | ReturnType<NonNullable<EditorEntryReadDependencies['captureDisplayFence']>>
        | undefined
      try {
        displayFence = this.deps.captureDisplayFence?.()
        const current = this.deps.isCurrent()
        const readable = this.deps.canRead()
        const attributedAfter = verification.checkAttribution()
        const currentAfter = this.deps.isCurrent()
        const readableAfter = this.deps.canRead()
        const attributedFinal = verification.checkAttribution()
        const displayCurrent = displayFence?.current() ?? true
        attributable = attributable && attributedAfter && attributedFinal
        currentRead =
          current && readable && currentAfter && readableAfter && displayCurrent && attributable
      } catch (error) {
        attributable = false
        globalThis.reportError(error)
      } finally {
        try {
          if (displayFence) {
            displayFenceReleased = true
            if (displayFence.release() === false) currentRead = false
          }
        } catch (error) {
          currentRead = false
          globalThis.reportError(error)
        }
      }
    }
    if (attributable && displayFenceReleased) {
      try {
        const attributedAfterFenceRelease = verification.checkAttribution()
        attributable = attributable && attributedAfterFenceRelease
        const currentAfterFenceRelease = this.deps.isCurrent()
        const readableAfterFenceRelease = this.deps.canRead()
        currentRead =
          currentRead &&
          attributedAfterFenceRelease &&
          currentAfterFenceRelease &&
          readableAfterFenceRelease
        if (
          (!currentAfterFenceRelease || !readableAfterFenceRelease) &&
          this.verification === verification &&
          this.coordinator.isCurrent(owner!)
        )
          this.conceal()
      } catch (error) {
        attributable = false
        currentRead = false
        globalThis.reportError(error)
      }
    }
    if (this.verification !== verification || this.activeSave !== attempt || this.disposed) return
    let matched = false
    const draft = this.draft
    const snapshot = attempt.snapshot
    if (
      attributable &&
      currentRead &&
      owner &&
      this.coordinator.isCurrent(owner) &&
      proof === this.proof &&
      performance.now() < verification.deadline &&
      draft &&
      snapshot &&
      draft.observation
    ) {
      const result = reconcileVerifiedSave(draft, snapshot, draft.observation)
      if (result.kind === 'reconciled') {
        this.setDraft(result.draft)
        this.retireUncertainWarning(result.draft.verifiedFloor)
        matched = true
      }
    }
    this.clearVerification(verification)
    if (attempt.timer !== null) clearTimeout(attempt.timer)
    attempt.snapshot = null
    attempt.delivery.finish = null
    this.activeSave = null
    if (attributable)
      this.lastSaveResult = matched ? { kind: 'success_current' } : { kind: 'success_unverified' }
    this.changed()
  }

  private startVerification(verification: SaveVerification): void {
    if (
      this.verification !== verification ||
      this.activeSave !== verification.attempt ||
      this.disposed
    )
      return
    if (performance.now() >= verification.deadline) {
      this.finishVerification(verification, false)
      return
    }
    if (verification.owner && this.coordinator.isCurrent(verification.owner)) return
    const admission = this.coordinator.begin()
    if (admission.kind === 'joined') {
      verification.dependent = this.coordinator.requestDependentFollowUp()
      if (!verification.dependent) this.finishVerification(verification, false)
    } else if (admission.kind === 'started') {
      verification.owner = admission.owner
      if (!admission.coversWatchDemand) this.verificationOnlyOwners.add(admission.owner)
      const deadline = admission.coversWatchDemand
        ? performance.now() + 300000
        : Math.min(performance.now() + 300000, verification.deadline)
      const wallCutoff = admission.coversWatchDemand
        ? Date.now() + 300000
        : Math.min(Date.now() + 300000, verification.wallCutoffMs)
      this.launch(admission.owner, deadline, wallCutoff)
    } else this.finishVerification(verification, false)
  }

  /** Entry-owned conditional Save; current authority and result attribution stay caller supplied. */
  startSave(options: SaveOptions): 'started' | 'busy' | 'unavailable' {
    if (this.activeSave) return 'busy'
    if (this.sourceRestriction) return 'unavailable'
    const intent = options.intent ?? 'ordinary'
    const admittedRestrictionSequence = this.writeRestrictionSequence
    const admittedRestricted = this.writeRestrictionActive
    if (intent === 'ordinary' && admittedRestricted) return 'unavailable'
    // A stale recovery control has only ordinary dirty/Continue eligibility.
    const recoveryAttempt = intent === 'recovery' && admittedRestricted
    const attempt: SaveAttempt = {
      token: Symbol('editor save'),
      timer: null,
      snapshot: null,
      delivery: { finish: null },
      invoked: false,
      acknowledged: false,
    }
    this.activeSave = attempt
    const admittedAt = performance.now()
    const admittedWall = Date.now()
    let budgetMs: number
    try {
      budgetMs = options.budgetMs
    } catch (error) {
      if (this.activeSave === attempt) this.activeSave = null
      throw error
    }
    const deadline = admittedAt + budgetMs
    const wallCutoffMs = admittedWall + budgetMs
    if (
      !Number.isFinite(budgetMs) ||
      budgetMs <= 0 ||
      !Number.isFinite(deadline) ||
      !Number.isFinite(wallCutoffMs)
    ) {
      if (this.activeSave === attempt) this.activeSave = null
      return 'unavailable'
    }
    const draft = this.draft
    const proof = this.proof
    const choice = draft ? this.choices.current(draft) : null
    const basis = choice?.version ?? draft?.base.version
    const reject = () => {
      if (this.activeSave === attempt) this.activeSave = null
      return 'unavailable' as const
    }
    let eligibility: number
    let attribution: number
    try {
      eligibility = options.eligibilityRevision()
      attribution = options.attributionRevision()
      if (
        !draft ||
        basis === undefined ||
        this.composition ||
        this.sourceRestriction ||
        (intent === 'ordinary' && this.writeRestrictionActive) ||
        (draft.text === draft.base.text && !choice && !recoveryAttempt) ||
        draft.verifiedFloor > basis ||
        this.rejectedSaveBasis === basis ||
        !Number.isSafeInteger(eligibility) ||
        eligibility < 0 ||
        !Number.isSafeInteger(attribution) ||
        attribution < 0 ||
        this.view().kind !== 'visible' ||
        !options.canSave() ||
        this.view().kind !== 'visible' ||
        this.disposed ||
        this.activeSave !== attempt ||
        this.sourceRestriction ||
        this.writeRestrictionActive !== admittedRestricted ||
        this.writeRestrictionSequence !== admittedRestrictionSequence ||
        this.draft !== draft ||
        this.proof !== proof ||
        options.eligibilityRevision() !== eligibility ||
        options.attributionRevision() !== attribution ||
        this.composition ||
        this.choices.peek(draft) !== choice
      )
        return reject()
    } catch (error) {
      reject()
      throw error
    }
    try {
      encodeEditorText(draft.text, draft.base.codec)
    } catch (error) {
      if (error instanceof EditorTextError) return reject()
      reject()
      throw error
    }
    attempt.snapshot = Object.freeze({
      text: draft.text,
      codec: Object.freeze({ ...draft.base.codec }),
      ifMatch: basis,
      revision: draft.revision,
    })
    this.latestUnknownSave = null
    if (this.pendingReloadOwner && this.coordinator.isCurrent(this.pendingReloadOwner)) {
      this.supersededReloadOwners.add(this.pendingReloadOwner)
      this.pendingReloadOwner = null
    }
    const stillAttributable = () =>
      options.attributionRevision() === attribution &&
      options.canAttribute() &&
      options.attributionRevision() === attribution
    const releaseObsolete = (possiblyDispatched = false) => {
      if (this.activeSave !== attempt) return
      if (this.verification?.attempt === attempt) this.clearVerification(this.verification)
      if (
        possiblyDispatched &&
        attempt.invoked &&
        !attempt.acknowledged &&
        attempt.snapshot &&
        !this.disposed
      )
        this.noteUncertain(attempt.snapshot.ifMatch)
      if (attempt.timer !== null) clearTimeout(attempt.timer)
      attempt.snapshot = null
      attempt.delivery.finish = null
      this.activeSave = null
    }
    const onDeadline = () => {
      if (this.activeSave !== attempt) return
      const remaining = deadline - performance.now()
      if (remaining > 0) {
        attempt.timer = setTimeout(onDeadline, Math.min(remaining, 2_147_483_647))
        return
      }
      let current = false
      try {
        current = stillAttributable()
      } catch (error) {
        releaseObsolete(true)
        globalThis.reportError(error)
        return
      }
      if (this.activeSave !== attempt || this.disposed) return
      if (!current) {
        releaseObsolete(true)
        return
      }
      if (attempt.invoked && !attempt.acknowledged && attempt.snapshot)
        this.noteUncertain(attempt.snapshot.ifMatch)
      const deadlineSnapshot = attempt.snapshot
      if (this.verification?.attempt === attempt) this.clearVerification(this.verification)
      attempt.snapshot = null
      attempt.delivery.finish = null
      this.activeSave = null
      this.lastSaveResult = attempt.acknowledged
        ? { kind: 'success_unverified' }
        : attempt.invoked
          ? { kind: 'unknown' }
          : { kind: 'no_launch' }
      if (this.lastSaveResult.kind === 'unknown' && deadlineSnapshot)
        this.recordUnknownSaveSettlement(attempt, deadlineSnapshot)
      this.changed()
    }
    attempt.timer = setTimeout(
      onDeadline,
      Math.min(Math.max(0, deadline - performance.now()), 2_147_483_647)
    )
    try {
      this.changed()
    } catch (error) {
      if (this.activeSave === attempt) {
        if (attempt.timer !== null) clearTimeout(attempt.timer)
        attempt.snapshot = null
        attempt.delivery.finish = null
        this.activeSave = null
      }
      throw error
    }
    const cancelAdmission = () => {
      if (this.activeSave !== attempt) return
      if (attempt.timer !== null) clearTimeout(attempt.timer)
      attempt.snapshot = null
      attempt.delivery.finish = null
      this.activeSave = null
      this.lastSaveResult = { kind: 'no_launch' }
      this.changed()
    }
    try {
      const attributable = stillAttributable()
      if (!attributable) {
        releaseObsolete()
        return 'unavailable'
      }
      if (
        this.activeSave !== attempt ||
        this.disposed ||
        this.sourceRestriction ||
        this.draft !== draft ||
        this.proof !== proof ||
        options.eligibilityRevision() !== eligibility ||
        this.composition ||
        this.choices.peek(draft) !== choice ||
        performance.now() >= deadline
      ) {
        cancelAdmission()
        return 'unavailable'
      }
    } catch (error) {
      cancelAdmission()
      throw error
    }
    const finish = (result: EditorSaveResult) => {
      if (this.activeSave !== attempt || this.disposed) return
      let attributable = false
      try {
        attributable = stillAttributable()
      } catch (error) {
        releaseObsolete(result.kind !== 'success_unverified' || performance.now() >= deadline)
        globalThis.reportError(error)
        return
      }
      if (this.activeSave !== attempt || this.disposed) return
      if (performance.now() >= deadline || result.kind === 'stale') result = { kind: 'unknown' }
      if (!attributable) {
        releaseObsolete(result.kind === 'unknown')
        return
      }
      const snapshot = attempt.snapshot
      if (!snapshot) {
        releaseObsolete()
        return
      }
      if (result.kind === 'success_unverified') {
        // Remain owned until the response-relative verification is terminal.
        attempt.acknowledged = true
        this.saveRiskRevision += 1
        attempt.delivery.finish = null
        const verification: SaveVerification = {
          attempt,
          deadline,
          wallCutoffMs,
          checkAttribution: stillAttributable,
          owner: null,
          dependent: null,
        }
        this.verification = verification
        let readable = false
        try {
          readable = this.eligible()
        } catch (error) {
          globalThis.reportError(error)
        }
        if (this.activeSave !== attempt || this.disposed) return
        if (!readable && verification.owner && this.coordinator.isCurrent(verification.owner)) {
          try {
            readable = this.eligible()
          } catch (error) {
            globalThis.reportError(error)
          }
        }
        if (this.verification !== verification || this.activeSave !== attempt || this.disposed)
          return
        let stillOwned = false
        try {
          stillOwned = stillAttributable()
        } catch (error) {
          globalThis.reportError(error)
        }
        if (this.activeSave !== attempt || this.disposed) return
        if (!stillOwned) {
          releaseObsolete()
          return
        }
        if (!readable || performance.now() >= deadline) {
          this.clearVerification(verification)
          if (attempt.timer !== null) clearTimeout(attempt.timer)
          attempt.snapshot = null
          this.activeSave = null
          this.lastSaveResult = { kind: 'success_unverified' }
        } else {
          this.startVerification(verification)
        }
        this.changed()
        return
      }
      if (attempt.timer !== null) clearTimeout(attempt.timer)
      attempt.snapshot = null
      attempt.delivery.finish = null
      this.activeSave = null
      if (result.kind === 'saved' && this.draft) {
        const saved = recordAttributedSave(this.draft, snapshot, result.version)
        if (saved.kind === 'recorded') {
          this.setDraft(saved.draft)
          this.retireUncertainWarning(saved.draft.verifiedFloor)
          if (
            recoveryAttempt &&
            result.authorityTupleCurrent === true &&
            this.writeRestrictionActive &&
            this.writeRestrictionSequence === admittedRestrictionSequence
          )
            this.writeRestrictionActive = false
        }
        if (saved.kind === 'invalid' || saved.kind === 'contradictory') {
          this.noteUncertain(snapshot.ifMatch)
          this.lastSaveResult = { kind: 'unknown' }
        } else this.lastSaveResult = result
      } else {
        if (result.kind === 'unknown') {
          this.noteUncertain(snapshot.ifMatch)
          this.recordUnknownSaveSettlement(attempt, snapshot)
        }
        if (result.kind === 'conflict') this.rejectedSaveBasis = snapshot.ifMatch
        this.lastSaveResult = result
      }
      this.changed()
    }
    attempt.delivery.finish = finish
    let request: Promise<EditorSaveResult>
    try {
      attempt.invoked = true
      this.saveRiskRevision += 1
      request = options.send(attempt.snapshot!, {
        remainingMs: Math.max(0, deadline - performance.now()),
        wallCutoffMs,
      })
    } catch {
      // A synchronous transport failure cannot prove that remote dispatch did not occur.
      finish({ kind: 'unknown' })
      return 'started'
    }
    watchSaveResult(request, attempt.delivery)
    return 'started'
  }

  saveResult(): EditorSaveResult | { kind: 'success_current' } | 'saving' | null {
    if (this.view().kind !== 'visible') return null
    return this.activeSave ? 'saving' : this.lastSaveResult
  }

  /** Text-free check: ordinary retirement cannot abandon accepted edits. */
  hasUnresolvedText(): boolean {
    return (
      this.conflictDecisionOpen ||
      this.composition !== null ||
      this.activeSave !== null ||
      (this.draft !== null &&
        (this.draft.text !== this.draft.base.text || this.choices.peek(this.draft) !== null))
    )
  }

  /** Text-free in-flight obligation; an unknown outcome alone is not active. */
  hasActiveSave(): boolean {
    return this.activeSave !== null
  }

  /** Internal clean-removal eligibility; no retained draft exists to abandon. */
  canRetireWithoutRetainedWork(): boolean {
    return !this.disposed && this.draft === null
  }

  /** Opaque revision for fencing a text-free local resolution. */
  captureConcealmentFence(): number {
    return this.proof
  }

  status(): Status {
    return this.readStatus
  }

  private changed(): void {
    this.deps.onChange?.()
  }
  private cancelRetry(reset: boolean): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.retryTimer = null
    if (reset) this.retryCount = 0
  }
  private eligible(): boolean {
    const proof = this.proof
    const interest = this.interest
    const sequence = this.launchSequence
    if (this.disposed || !this.attached || (this.admissionGate && !this.admissionGate()))
      return false
    const current = this.deps.isCurrent()
    const readable = this.deps.canRead()
    return (
      current &&
      readable &&
      !this.disposed &&
      this.attached &&
      proof === this.proof &&
      interest === this.interest &&
      sequence === this.launchSequence &&
      (!this.admissionGate || this.admissionGate())
    )
  }

  /** A fresh eligible action starts one read or joins its existing owner. */
  start(): 'started' | 'joined' | 'unavailable' {
    return this.startObservation(false)
  }

  /** A deliberate visible Reload is not admitted during a Save and is superseded by Save admission. */
  startReload(): 'started' | 'joined' | 'unavailable' {
    if (this.activeSave) return 'unavailable'
    return this.startObservation(true)
  }

  private startObservation(reload: boolean): 'started' | 'joined' | 'unavailable' {
    if (!this.eligible()) return 'unavailable'
    this.cancelRetry(false)
    const deadline = performance.now() + 300000
    const wallCutoffMs = Date.now() + 300000
    const admitted = this.coordinator.begin()
    if (reload && admitted.kind === 'joined' && this.supersededReloadOwners.has(admitted.owner))
      return 'unavailable'
    if (reload && admitted.kind === 'joined') this.pendingReloadOwner = admitted.owner
    if (admitted.kind === 'joined' && this.verificationOnlyOwners.has(admitted.owner))
      this.independentJoinOwners.set(admitted.owner, this.interest)
    if (admitted.kind !== 'started') return admitted.kind
    if (reload) this.pendingReloadOwner = admitted.owner
    this.launch(admitted.owner, deadline, wallCutoffMs)
    return 'started'
  }

  /** Synchronously record an exact applicable watch delivery before ordinary reactions. */
  deliver(sequence: number): boolean {
    if (!this.eligible() || !this.coordinator.noteTrigger(sequence)) return false
    this.replacementCandidate = null
    this.cancelRetry(true)
    this.start()
    return true
  }

  private launch(owner: ObservationOwner, deadline: number, wallCutoffMs: number): void {
    const proof = this.proof
    this.launchSequence += 1
    this.clearSourceReplacement()
    this.replacementRead = this.replacementBasis()
    if (this.verification && !this.verification.owner) {
      this.verification.owner = owner
      this.verification.dependent = null
    }
    this.readStatus = 'loading'
    this.changed()
    if (!this.coordinator.isCurrent(owner) || proof !== this.proof) return
    const eligible = this.eligible()
    if (!this.coordinator.isCurrent(owner) || proof !== this.proof) return
    if (!eligible) {
      this.conceal()
      return
    }
    const remainingMs = Math.max(0, deadline - performance.now())
    if (remainingMs === 0) {
      this.finish(owner, proof, deadline, { kind: 'expired' })
      return
    }
    this.deadlineTimer = setTimeout(
      () => this.finish(owner, proof, deadline, { kind: 'expired' }),
      remainingMs
    )
    let request: Promise<EditorReadResult>
    try {
      request = this.deps.read({ remainingMs, wallCutoffMs })
    } catch {
      this.finish(owner, proof, deadline, {
        kind: 'failure',
        reason: 'inconclusive',
      })
      return
    }
    void request.then(
      result => this.finish(owner, proof, deadline, result),
      () =>
        this.finish(owner, proof, deadline, {
          kind: 'failure',
          reason: 'inconclusive',
        })
    )
  }

  private finish(
    owner: ObservationOwner,
    proof: number,
    deadline: number,
    result: EditorReadResult
  ): void {
    if (!this.coordinator.isCurrent(owner)) return
    const supersededReload = this.supersededReloadOwners.has(owner)
    if (this.deadlineTimer !== null) clearTimeout(this.deadlineTimer)
    this.deadlineTimer = null
    const current = this.deps.isCurrent()
    const readable = this.deps.canRead()
    if (!this.coordinator.isCurrent(owner) || proof !== this.proof || this.disposed) return
    if (!current || !readable) {
      this.conceal()
      return
    }
    if (performance.now() >= deadline) result = { kind: 'expired' }
    if (result.kind === 'failure' && result.reason === 'session_expired') {
      // The document owner must fence every applicable entry before notifying listeners.
      // If the injected transaction does not fence this entry, retain local concealment.
      try {
        this.deps.onSessionExpired()
      } finally {
        if (this.coordinator.isCurrent(owner) && proof === this.proof) this.conceal()
      }
      return
    }
    if (
      supersededReload &&
      !(result.kind === 'failure' && ['not_found', 'deleted', 'denied'].includes(result.reason))
    ) {
      this.readStatus = 'inconclusive'
      this.settle(owner)
      return
    }

    let accepted = false
    let replacement: SourceReplacementBasis | null = null
    if (result.kind === 'content') {
      try {
        accepted = this.deps.accepts(result)
      } catch {
        // A failed applicability check supplies no publishable proof.
        accepted = false
      }
    }
    if (!this.coordinator.isCurrent(owner) || proof !== this.proof || this.disposed) return
    if (result.kind === 'content' && accepted) {
      let displayFence:
        | ReturnType<NonNullable<EditorEntryReadDependencies['captureDisplayFence']>>
        | undefined
      let current = false
      let canRead = false
      let canExpose = false
      let currentAfter = false
      let canReadAfter = false
      let canExposeAfter = false
      let displayCurrent = true
      let releasedCurrent = true
      try {
        displayFence = this.deps.captureDisplayFence?.()
        current = this.deps.isCurrent()
        canRead = this.deps.canRead()
        canExpose = this.deps.canExpose()
        canExposeAfter = this.deps.canExpose()
        currentAfter = this.deps.isCurrent()
        canReadAfter = this.deps.canRead()
        displayCurrent = displayFence?.current() ?? true
      } catch (error) {
        if (displayFence) {
          try {
            releasedCurrent = displayFence.release() !== false
          } catch (releaseError) {
            globalThis.reportError(releaseError)
            releasedCurrent = false
          }
        }
        globalThis.reportError(error)
        this.readStatus = 'inconclusive'
        this.settle(owner)
        return
      }
      try {
        releasedCurrent = displayFence?.release() !== false
      } catch (error) {
        globalThis.reportError(error)
        releasedCurrent = false
      }
      if (!this.coordinator.isCurrent(owner) || proof !== this.proof || this.disposed) return
      if (!displayCurrent || !releasedCurrent) {
        this.readStatus = 'inconclusive'
        this.settle(owner)
        return
      }
      if (!current || !canRead || !currentAfter || !canReadAfter) {
        this.conceal()
        return
      }
      if (performance.now() >= deadline) {
        this.readStatus = 'retryable'
        this.settle(owner)
        return
      }
      const observation = {
        text: result.text,
        codec: result.codec,
        version: result.version,
      }
      const previousDraft = this.draft
      let next: Draft
      try {
        if (!previousDraft) next = createDraft(observation)
        else {
          const observed = observeDraft(previousDraft, observation)
          if (observed.kind !== 'observed') {
            this.readStatus = 'inconclusive'
            this.settle(owner)
            return
          }
          next = observed.draft
          if (
            !this.choices.peek(previousDraft) &&
            observation.version > previousDraft.base.version &&
            sameEditorBytes(previousDraft.base, observation)
          ) {
            next = {
              ...next,
              base: { ...observation, codec: { ...previousDraft.base.codec } },
            }
          }
        }
      } catch {
        this.readStatus = 'inconclusive'
        this.settle(owner)
        return
      }
      const observedAdapter = sourceAdapter(result.resource.name)
      if (!this.draft) {
        this.draftAdapter = observedAdapter
        this.sourceRestriction = null
      } else if (
        this.draftAdapter &&
        observedAdapter &&
        this.draftAdapter === observedAdapter &&
        this.draft.base.codec.bom === result.codec.bom &&
        (this.draft.base.codec.newline === result.codec.newline ||
          sameEditorBytes(this.draft.base, observation))
      ) {
        this.sourceRestriction = null
      } else if (this.draftAdapter && observedAdapter) {
        this.sourceRestriction = 'incompatible_source'
        if (
          this.draftAdapter === observedAdapter &&
          observation.version > this.draft.base.version &&
          canExpose &&
          canExposeAfter &&
          this.replacementRead &&
          this.replacementBasisCurrent(this.replacementRead)
        )
          replacement = this.replacementRead
        this.revokeInput()
        this.preview.presentationLost()
      }
      const unknownSave = this.latestUnknownSave
      if (
        unknownSave &&
        previousDraft &&
        unknownSave.revision === previousDraft.revision &&
        !this.activeSave &&
        !this.choices.peek(previousDraft) &&
        !this.sourceRestriction &&
        canExpose &&
        canExposeAfter
      ) {
        const reconciled = reconcileVerifiedSave(
          next,
          {
            text: previousDraft.text,
            codec: previousDraft.base.codec,
            ifMatch: unknownSave.ifMatch,
          },
          observation
        )
        if (reconciled.kind === 'reconciled') {
          next = reconciled.draft
          this.latestUnknownSave = null
        }
      }
      const previousObservation = this.draft?.observation
      if (
        next.observation &&
        (!previousObservation ||
          previousObservation.version !== next.observation.version ||
          !sameEditorBytes(previousObservation, next.observation))
      )
        this.observationRevision += 1
      this.setDraft(next)
      this.observationCurrent = true
      this.retireUncertainWarning(next.verifiedFloor)
      this.coherentName =
        typeof result.resource.name === 'string' && result.resource.name
          ? result.resource.name
          : null
      this.readStatus = 'ready'
      this.cancelRetry(true)
      if (!canExpose || !canExposeAfter) {
        this.revokeInput()
        this.preview.presentationLost()
      }
      this.concealed = !canExpose || !canExposeAfter
    } else if (
      result.kind === 'failure' &&
      (result.reason === 'content_too_large' ||
        result.reason === 'invalid_utf8' ||
        result.reason === 'unsupported_newlines' ||
        result.reason === 'unsupported_type')
    ) {
      this.sourceRestriction = result.reason
      this.revokeInput()
      this.preview.presentationLost()
      this.readStatus = 'restricted'
      this.cancelRetry(true)
    } else if (
      result.kind === 'expired' ||
      (result.kind === 'failure' && result.reason === 'retryable')
    ) {
      this.readStatus = 'retryable'
    } else if (
      result.kind === 'failure' &&
      ['not_found', 'deleted', 'denied'].includes(result.reason)
    ) {
      this.revokeInput()
      this.preview.presentationLost()
      this.concealed = true
      this.readStatus = 'restricted'
      this.cancelRetry(true)
      this.coordinator.fence()
      if (this.verification) this.finishVerification(this.verification, false)
      this.changed()
      return
    } else {
      this.readStatus = 'inconclusive'
    }
    this.settle(owner, replacement)
  }

  private settle(owner: ObservationOwner, replacement: SourceReplacementBasis | null = null): void {
    this.supersededReloadOwners.delete(owner)
    if (this.pendingReloadOwner === owner) this.pendingReloadOwner = null
    const verification = this.verification
    if (verification?.owner === owner)
      this.finishVerification(verification, this.readStatus === 'ready')
    const verificationOnly =
      this.verificationOnlyOwners.has(owner) &&
      this.independentJoinOwners.get(owner) !== this.interest
    this.verificationOnlyOwners.delete(owner)
    this.independentJoinOwners.delete(owner)
    const settled = this.coordinator.settle(owner)
    if (!settled.released) return
    // A kept delivery may start another read reentrantly after the notification.
    if (
      !settled.followUp &&
      replacement &&
      this.replacementRead === replacement &&
      this.replacementBasisCurrent(replacement)
    )
      this.replacementCandidate = replacement
    this.replacementRead = null
    const proof = this.proof
    const interest = this.interest
    const sequence = this.launchSequence
    this.changed()
    if (proof !== this.proof || interest !== this.interest || sequence !== this.launchSequence)
      return
    if (settled.followUp && this.eligible()) {
      const independent = this.coordinator.hasWatchFollowUp(settled.followUp)
      const next = this.coordinator.claimFollowUp(settled.followUp)
      if (next.kind === 'started') {
        const waiting = this.verification
        const solelyVerification = Boolean(waiting && !independent)
        if (solelyVerification) this.verificationOnlyOwners.add(next.owner)
        const deadline = solelyVerification
          ? Math.min(performance.now() + 300000, waiting!.deadline)
          : performance.now() + 300000
        const wallCutoffMs = solelyVerification
          ? Math.min(Date.now() + 300000, waiting!.wallCutoffMs)
          : Date.now() + 300000
        this.launch(next.owner, deadline, wallCutoffMs)
        return
      }
    }
    if (
      !verificationOnly &&
      this.readStatus === 'retryable' &&
      this.eligible() &&
      this.retryTimer === null
    ) {
      const delay = RETRY_MS[Math.min(this.retryCount, RETRY_MS.length - 1)]
      this.retryCount += 1
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null
        if (
          proof === this.proof &&
          interest === this.interest &&
          sequence === this.launchSequence &&
          this.eligible() &&
          proof === this.proof &&
          interest === this.interest &&
          sequence === this.launchSequence
        )
          this.start()
      }, delay)
    }
  }

  /** Bind only a restrictive document-level admission gate. */
  bindAdmissionGate(gate: () => boolean): () => void {
    if (this.admissionGate) throw new Error('entry already bound to a document')
    this.admissionGate = gate
    return () => {
      if (this.admissionGate === gate) this.admissionGate = null
    }
  }

  private revokeInput(): void {
    this.inputSequence += 1
    this.inputToken = null
  }

  /** Retire read work from a delivered old binding without inventing a read denial. */
  fenceReadAuthority(): void {
    if (this.disposed) return
    this.clearSourceReplacement()
    const verification = this.verification
    if (verification && this.activeSave === verification.attempt) {
      const attempt = verification.attempt
      this.clearVerification(verification)
      if (attempt.timer !== null) clearTimeout(attempt.timer)
      attempt.snapshot = null
      attempt.delivery.finish = null
      this.activeSave = null
      this.lastSaveResult = { kind: 'success_unverified' }
    }
    this.observationCurrent = false
    this.observationRevision += 1
    this.launchSequence += 1
    this.coordinator.fence()
    if (this.deadlineTimer !== null) clearTimeout(this.deadlineTimer)
    this.deadlineTimer = null
    this.cancelRetry(true)
    if (this.readStatus === 'loading') this.readStatus = 'inconclusive'
  }

  /** First phase of document expiry: no outward callback or publication. */
  fenceConcealed(): void {
    if (this.disposed) return
    this.clearSourceReplacement()
    this.observationCurrent = false
    const verification = this.verification
    if (verification && this.activeSave === verification.attempt) {
      const attempt = verification.attempt
      this.clearVerification(verification)
      if (attempt.timer !== null) clearTimeout(attempt.timer)
      attempt.snapshot = null
      attempt.delivery.finish = null
      this.activeSave = null
      this.lastSaveResult = { kind: 'success_unverified' }
    }
    this.proof += 1
    this.revokeInput()
    this.preview.presentationLost()
    this.concealed = true
    if (this.pendingReloadOwner) this.supersededReloadOwners.delete(this.pendingReloadOwner)
    this.pendingReloadOwner = null
    this.coordinator.fence()
    if (this.deadlineTimer !== null) clearTimeout(this.deadlineTimer)
    this.deadlineTimer = null
    this.cancelRetry(true)
    this.readStatus = 'restricted'
  }

  /** Called only after every affected entry has been fenced. */
  notifyConcealed(): void {
    if (!this.disposed) this.changed()
  }

  /** Repeated expiry invalidates pending proof, but keeps the accepted private draft. */
  conceal(): void {
    if (this.disposed) return
    this.fenceConcealed()
    this.notifyConcealed()
  }
  concealFromIngress(): void {
    if (this.disposed) return
    this.fenceConcealed()
    queueMicrotask(() => {
      if (this.disposed) return
      try {
        this.notifyConcealed()
      } catch (error) {
        globalThis.reportError(error)
      }
    })
  }
  detach(): void {
    this.clearSourceReplacement()
    this.revokeInput()
    this.previewBinding = null
    this.preview.presentationLost()
    this.attached = false
    this.interest += 1
    this.coordinator.detach()
    this.cancelRetry(true)
    if (this.verification && !this.verification.owner)
      this.finishVerification(this.verification, false)
  }
  attach(): void {
    if (!this.disposed) {
      this.attached = true
      this.interest += 1
      this.coordinator.attach()
      this.cancelRetry(true)
    }
  }
  dispose(): void {
    this.previewBinding = null
    this.preview.retire()
    this.clearSourceReplacement()
    this.replacementReceipts = new WeakMap()
    this.conflictReceipts = new WeakMap()
    this.choices.dispose()
    this.composition = null
    this.compositionSelection = null
    this.highestUncertainIfMatch = null
    if (this.verification) this.clearVerification(this.verification)
    if (this.activeSave) {
      if (this.activeSave.timer !== null) clearTimeout(this.activeSave.timer)
      this.activeSave.snapshot = null
      this.activeSave.delivery.finish = null
    }
    this.activeSave = null
    this.revokeInput()
    this.disposed = true
    this.proof += 1
    this.interest += 1
    this.coordinator.dispose()
    if (this.deadlineTimer !== null) clearTimeout(this.deadlineTimer)
    this.deadlineTimer = null
    this.cancelRetry(true)
    this.setDraft(null)
    this.coherentName = null
  }
}

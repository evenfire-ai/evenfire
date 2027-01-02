import React, {
  Suspense,
  lazy,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { Button } from '@components/Common/Button'
import { useDialogFocusBoundary } from '@components/DialogFocus/useDialogFocusBoundary'
import { EditorMarkdownToolbarPlaceholder } from '@components/EditorLoadingSkeleton'
import { EditorMarkdownPreview } from '@components/EditorMarkdownPreview'
import type { DocumentEditorEntry } from '@lib/editor/documentOwner'
import type { EditorSourceRestriction } from '@lib/editor/entry'
import { executeMarkdownCommand } from '@lib/editor/markdownCommandExecution'
import type { commands } from '@lib/editor/markdownCommandsCatalog'
import type { EditorEntry } from '@lib/editor/registry.types'
import { SESSION_UNCONFIRMED_REASON } from '../../../src/sessionUnconfirmed'

type InputMount = NonNullable<ReturnType<DocumentEditorEntry['reader']['attachInput']>>
type PreviewMount = NonNullable<ReturnType<DocumentEditorEntry['reader']['attachPreview']>>
type CompositionBase = {
  text: string
  start: number
  end: number
  direction: 'forward' | 'backward' | 'none'
}
type MarkdownCommand = keyof typeof commands

const EditorMarkdownToolbar = lazy(() =>
  import('@components/EditorMarkdownToolbar').catch(() => ({
    // A missing toolbar chunk must leave the source and header actions usable.
    default: () => <p role="status">Markdown formatting controls could not be loaded.</p>,
  }))
)

function sourceRestrictionMessage(reason: EditorSourceRestriction): string {
  switch (reason) {
    case 'content_too_large':
      return 'The source exceeds the editor size limit. The retained text is read-only; select and copy it, or discard it to close.'
    case 'invalid_utf8':
      return 'The source is not valid UTF-8. The retained text is read-only; select and copy it, or discard it to close.'
    case 'unsupported_newlines':
      return 'The source uses unsupported newline bytes. The retained text is read-only; select and copy it, or discard it to close.'
    case 'unsupported_type':
      return 'The source type is not supported. The retained text is read-only; select and copy it, or discard it to close.'
    case 'incompatible_source':
      return 'The source type or encoding changed. The retained text is read-only; select and copy it, or discard it to close.'
  }
}

type EditorWorkspacePageProps = {
  entry: EditorEntry<DocumentEditorEntry>
  name: string
  isCurrent(): boolean
  subscribe(listener: () => void): () => void
  snapshot(): number
  hasCloseDecisionHold?(): boolean
  isFileWatchRejected?(): boolean
  eligibilityRevision(): number
  save(intent?: 'ordinary' | 'recovery'): void
  retry(): void
  resolveConflict(receipt: object): void
}

function saveMessage(
  result: ReturnType<DocumentEditorEntry['reader']['saveResult']>,
  needsCheckAfterUnknownSave: boolean
): string {
  if (result === 'saving') return 'Saving…'
  if (!result) return ''
  if ('reason' in result && result.reason === SESSION_UNCONFIRMED_REASON)
    return 'Evenfire could not confirm your session, so nothing was saved. Your draft is still available. Try saving again in a moment.'
  switch (result.kind) {
    case 'saved':
      return 'Saved.'
    case 'success_current':
      return 'Saved and verified.'
    case 'success_unverified':
      return 'Save accepted. The current version could not be verified.'
    case 'conflict':
      return 'The file changed on the server. Review the current version before saving again.'
    case 'refused':
      return 'The server denied this Save. Your draft is still available.'
    case 'unknown':
      return needsCheckAfterUnknownSave
        ? 'The Save result is unknown. Check the file before trying again.'
        : 'The Save result is unknown.'
    case 'no_launch':
      return 'Save could not be started.'
    case 'stale':
      return 'The Save belongs to an earlier editor session.'
    case 'not_found':
      return 'The file is no longer available.'
    case 'deleted':
      return 'The file was deleted.'
    case 'unsupported_type':
      return 'This resource cannot be edited as a text file.'
    case 'invalid':
      return 'The Save request was rejected because its path was invalid.'
    case 'too_large':
      return 'The file is too large to save from the editor.'
  }
}

/** Native text input stays in the renderer DOM; the parent owns the isolated, fail-closed root. */
export function EditorWorkspacePage({
  entry,
  name,
  isCurrent,
  subscribe,
  snapshot,
  hasCloseDecisionHold,
  isFileWatchRejected,
  eligibilityRevision,
  save,
  retry,
  resolveConflict,
}: EditorWorkspacePageProps) {
  const reader = entry.value.reader
  const ownerSignal = useSyncExternalStore(subscribe, snapshot, snapshot)
  const projection = reader.presentation()
  const view = reader.view()
  const visible = projection.kind === 'visible' && view.kind === 'visible'
  const writeRestriction = reader.writeRestrictionState()
  const sourceRestriction = reader.sourceRestrictionState()
  const markdown = /\.(?:md|markdown)$/i.test(name)
  const [previewing, setPreviewing] = useState(false)
  const [requestedObservation, setRequestedObservation] = useState(false)
  const [commandIssue, setCommandIssue] = useState(false)
  const [capabilitiesReady, setCapabilitiesReady] = useState(false)
  const [dismissedConflict, setDismissedConflict] = useState<{
    version: number
    revision: number
  } | null>(null)
  const [compositionRejected, setCompositionRejected] = useState(false)
  const previousWriteRestriction = useRef(writeRestriction.active)
  const previousSourceRestriction = useRef(sourceRestriction)
  const inputFence = reader.captureInputFence()
  const interactionRevision = useRef(0)
  const advanceInteraction = () => {
    interactionRevision.current += 1
  }
  const textarea = useRef<HTMLTextAreaElement | null>(null)
  const previewEditButton = useRef<HTMLButtonElement | null>(null)
  const observationStatus = useRef<HTMLParagraphElement | null>(null)
  const conflictDialog = useRef<HTMLElement | null>(null)
  const acceptedNativeInput = useRef<{
    text: string
    start: number
    end: number
    direction: 'forward' | 'backward' | 'none'
  } | null>(null)
  const compositionBase = useRef<CompositionBase | null>(null)
  const compositionToken = useRef<symbol | null>(null)
  const rejectedComposition = useRef<typeof compositionBase.current>(null)
  const conflictCancel = useRef<HTMLButtonElement | null>(null)
  const input = useRef<InputMount | null>(null)
  const awaitingCompositionResolution = useRef(false)
  const composition = useRef<ReturnType<InputMount['beginComposition']>>(null)
  const compositionOutstanding =
    reader.captureComposition() !== null && composition.current === null
  const preview = useRef<PreviewMount | null>(null)
  useLayoutEffect(() => {
    if (!visible) return
    advanceInteraction()
    input.current = reader.attachInput(isCurrent, eligibilityRevision)
    awaitingCompositionResolution.current = !input.current && reader.captureComposition() !== null
    if (markdown) preview.current = reader.attachPreview(isCurrent, eligibilityRevision)
    setCapabilitiesReady(true)
    return () => {
      advanceInteraction()
      if (reader.writeRestrictionState().active && compositionBase.current) {
        rejectedComposition.current = compositionBase.current
        setCompositionRejected(true)
        const element = textarea.current
        if (element) {
          const base = compositionBase.current
          element.value = base.text
          element.setSelectionRange(base.start, base.end, base.direction)
        }
      }
      // An unmount fences this native input mount; it is not consent to abandon
      // the entry-owned composition obligation.
      composition.current = null
      compositionBase.current = null
      input.current?.dispose()
      input.current = null
      preview.current?.dispose()
      preview.current = null
      setCapabilitiesReady(false)
    }
  }, [reader, markdown, isCurrent, eligibilityRevision, visible])

  useLayoutEffect(() => {
    const writeCleared = previousWriteRestriction.current && !writeRestriction.active
    const sourceCleared = previousSourceRestriction.current !== null && sourceRestriction === null
    const mountRevoked = input.current?.isCurrent() === false
    previousWriteRestriction.current = writeRestriction.active
    previousSourceRestriction.current = sourceRestriction
    if (
      (!writeCleared && !sourceCleared && !mountRevoked) ||
      writeRestriction.active ||
      sourceRestriction !== null ||
      reader.captureComposition() !== null ||
      !visible ||
      !isCurrent()
    )
      return
    input.current?.dispose()
    input.current = reader.attachInput(isCurrent, eligibilityRevision)
    setCapabilitiesReady(Boolean(input.current))
  }, [
    reader,
    isCurrent,
    eligibilityRevision,
    visible,
    writeRestriction.active,
    sourceRestriction,
    inputFence,
  ])

  useLayoutEffect(() => {
    if (!writeRestriction.active || !composition.current || !compositionBase.current) return
    const base = compositionBase.current
    rejectedComposition.current = base
    setCompositionRejected(true)
    if (textarea.current) {
      textarea.current.value = base.text
      textarea.current.setSelectionRange(base.start, base.end, base.direction)
    }
  }, [writeRestriction.active])

  useLayoutEffect(() => {
    const element = textarea.current
    if (!visible || !element || composition.current || element.value === view.text) return
    const start = Math.min(element.selectionStart, view.text.length)
    const end = Math.min(element.selectionEnd, view.text.length)
    const direction = element.selectionDirection
    element.value = view.text
    element.setSelectionRange(start, end, direction)
    acceptedNativeInput.current = { text: view.text, start, end, direction }
  }, [
    visible,
    view.kind === 'visible' ? view.revision : -1,
    view.kind === 'visible' ? view.text : '',
  ])

  useLayoutEffect(() => {
    const element = textarea.current
    if (
      !visible ||
      !element ||
      composition.current ||
      view.kind !== 'visible' ||
      element.value !== view.text
    )
      return
    acceptedNativeInput.current = {
      text: view.text,
      start: element.selectionStart,
      end: element.selectionEnd,
      direction: element.selectionDirection,
    }
  }, [
    visible,
    view.kind === 'visible' ? view.revision : -1,
    view.kind === 'visible' ? view.text : '',
  ])

  useLayoutEffect(() => {
    if (!visible) return
    if (reader.captureComposition() !== null) return
    const hadLocalComposition = Boolean(composition.current || compositionToken.current)
    const needsReattach = awaitingCompositionResolution.current || hadLocalComposition
    const retained = reader.hasResolvedCompositionSelection()
      ? reader.takeResolvedCompositionSelection()
      : null
    if (!hadLocalComposition && !needsReattach && !retained) return
    composition.current = null
    compositionToken.current = null
    compositionBase.current = null
    if (textarea.current && view.kind === 'visible') {
      textarea.current.value = view.text
      if (retained)
        textarea.current.setSelectionRange(
          Math.min(retained.start, view.text.length),
          Math.min(retained.end, view.text.length),
          retained.direction
        )
    }
    if (needsReattach && visible && !writeRestriction.active && isCurrent()) {
      input.current?.dispose()
      input.current = reader.attachInput(isCurrent, eligibilityRevision)
      if (input.current) awaitingCompositionResolution.current = false
      setCapabilitiesReady(Boolean(input.current))
    }
    advanceInteraction()
  }, [
    ownerSignal,
    reader,
    isCurrent,
    eligibilityRevision,
    visible,
    writeRestriction.active,
    view.kind === 'visible' ? view.revision : -1,
    view.kind === 'visible' ? view.text : '',
  ])

  const conflictObservation = reader.conflictObservation()
  const saveResult = reader.saveResult()
  const needsCheckAfterUnknownSave = () => reader.hasUnresolvedText() || reader.mayStillChange()
  const conflictVersion =
    conflictObservation?.version ??
    (saveResult &&
    typeof saveResult === 'object' &&
    saveResult.kind === 'conflict' &&
    view.kind === 'visible' &&
    !reader.hasConflictChoice()
      ? view.verifiedFloor
      : null)
  const conflictDecisionOpen =
    conflictVersion !== null &&
    sourceRestriction === null &&
    !(hasCloseDecisionHold?.() ?? false) &&
    !composition.current &&
    reader.captureComposition() === null &&
    !rejectedComposition.current &&
    !(
      view.kind === 'visible' &&
      dismissedConflict?.version === conflictVersion &&
      dismissedConflict.revision === view.revision
    )
  const displayedDraftRevision = view.kind === 'visible' ? view.revision : null
  const currentEligibilityRevision = eligibilityRevision()
  const conflictDecisionReceipt = useMemo(
    () => (conflictDecisionOpen ? reader.captureConflictDecision(eligibilityRevision) : null),
    [
      reader,
      hasCloseDecisionHold,
      conflictDecisionOpen,
      conflictObservation?.version,
      conflictObservation?.text,
      displayedDraftRevision,
      ownerSignal,
      currentEligibilityRevision,
      eligibilityRevision,
    ]
  )
  const sourceReplacementReceipt = useMemo(
    () =>
      sourceRestriction === 'incompatible_source' && !hasCloseDecisionHold?.()
        ? reader.captureSourceReplacement(eligibilityRevision)
        : null,
    [
      reader,
      sourceRestriction,
      inputFence,
      ownerSignal,
      currentEligibilityRevision,
      eligibilityRevision,
      hasCloseDecisionHold,
    ]
  )
  useLayoutEffect(() => {
    reader.setConflictDecisionOpen(conflictDecisionOpen)
    return () => reader.setConflictDecisionOpen(false)
  }, [reader, conflictDecisionOpen])
  useDialogFocusBoundary({
    open: conflictDecisionOpen,
    dialogRef: conflictDialog,
    initialFocusRef: conflictCancel,
    focusableSelector:
      'button:not(:disabled), [href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])',
    restoreFocus: () => {
      const currentView = reader.view()
      const currentPresentation = reader.presentation()
      return textarea.current?.isConnected &&
        !textarea.current.disabled &&
        isCurrent() &&
        currentView.kind === 'visible' &&
        currentPresentation.kind === 'visible' &&
        !reader.captureComposition() &&
        !composition.current &&
        !compositionOutstanding &&
        !compositionRejected &&
        !rejectedComposition.current &&
        (!reader.writeRestrictionState().active || reader.sourceRestrictionState() !== null)
        ? textarea.current
        : null
    },
  })
  useLayoutEffect(() => {
    if (conflictDecisionOpen || sourceRestriction !== null) setPreviewing(false)
  }, [conflictDecisionOpen, sourceRestriction])

  const readStatus = reader.status()
  useLayoutEffect(() => {
    if (requestedObservation && readStatus !== 'loading') setRequestedObservation(false)
  }, [requestedObservation, readStatus])

  if (!visible || projection.kind !== 'visible' || view.kind !== 'visible') {
    return (
      <section
        className="page editor-workspace-page"
        aria-label="Editor"
        onPointerDownCapture={advanceInteraction}
      >
        <h2>Editor</h2>
        <p role="status">The file is unavailable until current access can be confirmed.</p>
        <Button onClick={retry} disabled={!isCurrent()}>
          Retry
        </Button>
      </section>
    )
  }

  const diagnosis = reader.draftDiagnosis()
  const saveDisabled =
    !isCurrent() ||
    !capabilitiesReady ||
    !input.current ||
    Boolean(composition.current) ||
    compositionOutstanding ||
    compositionRejected ||
    Boolean(rejectedComposition.current) ||
    conflictDecisionOpen ||
    writeRestriction.active ||
    sourceRestriction !== null ||
    !reader.hasUnresolvedText() ||
    saveResult === 'saving' ||
    diagnosis?.kind !== 'valid'
  const recoverySaveDisabled =
    !isCurrent() ||
    !capabilitiesReady ||
    Boolean(composition.current) ||
    compositionOutstanding ||
    compositionRejected ||
    Boolean(rejectedComposition.current) ||
    conflictDecisionOpen ||
    !writeRestriction.active ||
    sourceRestriction !== null ||
    saveResult === 'saving' ||
    diagnosis?.kind !== 'valid'
  const editingDisabled =
    !isCurrent() ||
    !capabilitiesReady ||
    writeRestriction.active ||
    sourceRestriction !== null ||
    !input.current ||
    Boolean(composition.current) ||
    compositionOutstanding ||
    compositionRejected ||
    Boolean(rejectedComposition.current) ||
    conflictDecisionOpen
  const onTextChange = (text: string) => {
    if (composition.current) return
    const element = textarea.current
    if (!isCurrent() || rejectedComposition.current) {
      const lastAccepted = acceptedNativeInput.current
      if (element && lastAccepted) {
        element.value = lastAccepted.text
        element.setSelectionRange(lastAccepted.start, lastAccepted.end, lastAccepted.direction)
      }
      return
    }
    const accepted = input.current?.accept(view.revision, text) ?? false
    if (accepted && element) {
      acceptedNativeInput.current = {
        text,
        start: element.selectionStart,
        end: element.selectionEnd,
        direction: element.selectionDirection,
      }
      return
    }
    const lastAccepted = acceptedNativeInput.current
    if (element && lastAccepted) {
      element.value = lastAccepted.text
      element.setSelectionRange(lastAccepted.start, lastAccepted.end, lastAccepted.direction)
    }
  }
  const onCompositionStart = () => {
    if (!isCurrent() || rejectedComposition.current) return
    advanceInteraction()
    composition.current = input.current?.beginComposition() ?? null
    compositionToken.current = composition.current ? reader.captureComposition() : null
    if (composition.current && compositionToken.current && textarea.current) {
      const base = {
        text: view.text,
        start: textarea.current.selectionStart,
        end: textarea.current.selectionEnd,
        direction: textarea.current.selectionDirection,
      }
      compositionBase.current = base
      reader.recordCompositionSelection(compositionToken.current, {
        start: base.start,
        end: base.end,
        direction: base.direction,
      })
    }
  }
  const hasCurrentVisiblePresentation = () => {
    if (!isCurrent()) return false
    const currentView = reader.view()
    return currentView.kind === 'visible' && isCurrent()
  }
  const onCompositionEnd = (text: string, data: string) => {
    advanceInteraction()
    const rejected = rejectedComposition.current
    if (rejected) {
      const token = compositionToken.current
      if (!token || reader.captureComposition() !== token || !hasCurrentVisiblePresentation())
        return
      compositionToken.current = null
      composition.current = null
      rejectedComposition.current = null
      setCompositionRejected(false)
      if (reader.abandonComposition(token)) awaitingCompositionResolution.current = true
      if (textarea.current) {
        textarea.current.value = view.text
        textarea.current.setSelectionRange(
          Math.min(rejected.start, view.text.length),
          Math.min(rejected.end, view.text.length),
          rejected.direction
        )
      }
      compositionBase.current = null
      return
    }
    const hold = composition.current
    const token = compositionToken.current
    composition.current = null
    compositionToken.current = null
    const base = compositionBase.current
    compositionBase.current = null
    if (hold && token && reader.captureComposition() === token && isCurrent()) {
      if (data === '' && base !== null) {
        if (hasCurrentVisiblePresentation() && reader.abandonComposition(token)) {
          if (textarea.current) {
            textarea.current.value = base.text
            textarea.current.setSelectionRange(base.start, base.end, base.direction)
          }
          awaitingCompositionResolution.current = true
        }
      } else {
        const committed = hold.commit(view.revision, text)
        if (committed) reader.takeResolvedCompositionSelection()
        if (
          !committed &&
          hasCurrentVisiblePresentation() &&
          reader.captureComposition() === token &&
          reader.abandonComposition(token)
        ) {
          awaitingCompositionResolution.current = true
          if (base && textarea.current) {
            textarea.current.value = base.text
            textarea.current.setSelectionRange(base.start, base.end, base.direction)
          }
        }
      }
    }
  }
  const applyCommand = async (command: MarkdownCommand) => {
    const element = textarea.current
    const mount = input.current
    if (!element || !mount) return
    const canExecute = () =>
      textarea.current === element &&
      input.current === mount &&
      !composition.current &&
      !compositionOutstanding &&
      !rejectedComposition.current &&
      !reader.writeRestrictionState().active &&
      !reader.sourceRestrictionState() &&
      !conflictDecisionOpen &&
      isCurrent() &&
      mount.isCurrent()
    if (!canExecute()) return
    setCommandIssue(false)
    try {
      await executeMarkdownCommand({
        textarea: element,
        command,
        current: () => reader.view(),
        canExecute,
        interactionRevision: () => interactionRevision.current,
      })
    } catch {
      setCommandIssue(true)
    }
  }
  const showPreview = () => {
    if (
      !isCurrent() ||
      reader.sourceRestrictionState() ||
      compositionOutstanding ||
      conflictDecisionOpen ||
      !preview.current
    )
      return
    const result = preview.current.activate()
    if (result !== 'started' && result !== 'already_active' && result !== 'failed_revision') return
    advanceInteraction()
    setPreviewing(true)
  }
  const editSource = () => {
    advanceInteraction()
    setPreviewing(false)
  }
  const canRequestObservation = () =>
    isCurrent() &&
    !hasCloseDecisionHold?.() &&
    !reader.hasActiveSave() &&
    !reader.captureComposition() &&
    reader.status() !== 'loading'
  const contextualObservationLabel = () => {
    const result = reader.saveResult()
    const restricted = reader.sourceRestrictionState() !== null
    if (restricted && result && result !== 'saving' && result.kind === 'conflict')
      return 'Fetch current version'
    if (
      restricted ||
      (result &&
        result !== 'saving' &&
        (result.kind === 'success_unverified' ||
          (result.kind === 'unknown' && needsCheckAfterUnknownSave()))) ||
      isFileWatchRejected?.()
    )
      return 'Check file'
    const status = reader.status()
    return status === 'retryable' || status === 'inconclusive' ? 'Retry' : null
  }
  const requestContextualObservation = (
    label: NonNullable<ReturnType<typeof contextualObservationLabel>>
  ) => {
    const eligible = () =>
      canRequestObservation() &&
      !reader.hasConflictDecisionOpen() &&
      contextualObservationLabel() === label
    if (!eligible()) return
    const source = textarea.current
    const focusTarget =
      source && !source.disabled ? source : (previewEditButton.current ?? observationStatus.current)
    focusTarget?.focus()
    if (!eligible()) return
    setRequestedObservation(true)
    retry()
  }
  const observationAnnouncement = (
    <p
      className="visually-hidden"
      role="status"
      aria-label="File observation status"
      ref={observationStatus}
      tabIndex={-1}
    >
      {requestedObservation && readStatus === 'loading' ? 'Checking the current file version…' : ''}
    </p>
  )
  const observationLabel = contextualObservationLabel()
  const observationAction = !conflictDecisionOpen &&
    !sourceReplacementReceipt &&
    observationLabel && (
      <div>
        <Button
          color="neutral"
          variant="outline"
          size="sm"
          onClick={() => requestContextualObservation(observationLabel)}
          disabled={!canRequestObservation()}
        >
          {observationLabel}
        </Button>
      </div>
    )
  const handleEditorKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    const inConflictDialog = Boolean(
      event.target instanceof Element && event.target.closest('[data-conflict-decision]')
    )
    if (!inConflictDialog) advanceInteraction()
    if (inConflictDialog && event.repeat) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      composition.current ||
      compositionOutstanding ||
      !isCurrent()
    )
      return
    const key = event.key.toLowerCase()
    if (key === 'escape' && conflictDecisionOpen) {
      event.preventDefault()
      setDismissedConflict({
        version: conflictVersion!,
        revision: view.revision,
      })
      return
    }
    const mac = navigator.platform.toLowerCase().includes('mac')
    const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
    if (!mod || event.altKey) return
    if (key === 's' && !event.shiftKey) {
      event.preventDefault()
      if (!saveDisabled) save()
      return
    }
    if (markdown && !event.shiftKey && (key === 'b' || key === 'i' || key === 'j')) {
      event.preventDefault()
      void applyCommand(key === 'b' ? 'bold' : key === 'i' ? 'italic' : 'strikethrough')
    }
  }

  const saveAction = writeRestriction.active ? (
    <Button onClick={() => save('recovery')} disabled={recoverySaveDisabled} size="sm">
      Attempt Save (may modify file)
    </Button>
  ) : (
    <Button onClick={() => save('ordinary')} disabled={saveDisabled} size="sm">
      Save
    </Button>
  )

  if (previewing && preview.current && markdown && !conflictDecisionOpen && !sourceRestriction) {
    return (
      <section
        className="page editor-workspace-page"
        aria-label={`${name} editor`}
        onKeyDownCapture={handleEditorKeyDown}
        onPointerDownCapture={advanceInteraction}
      >
        <header className="editor-header">
          <h2 title={name}>{name}</h2>
          <div className="editor-header-actions">
            <Button
              ref={previewEditButton}
              onClick={editSource}
              color="neutral"
              variant="outline"
              size="sm"
            >
              Edit
            </Button>
            {saveAction}
          </div>
        </header>
        <EditorMarkdownPreview
          preview={preview.current}
          onChange={() => setPreviewing(false)}
          showEditButton={false}
        />
        {writeRestriction.active && (
          <p role="status">
            Editing is paused because write access could not be confirmed. Attempt Save may modify
            the file.
          </p>
        )}
        {compositionOutstanding && !composition.current && (
          <p role="status">
            An earlier text composition is still being retained. Use Close Editor to abandon it
            before editing.
          </p>
        )}
        {saveResult && <p role="status">{saveMessage(saveResult, needsCheckAfterUnknownSave())}</p>}
        {observationAction}
        {observationAnnouncement}
      </section>
    )
  }

  return (
    <section
      className="page editor-workspace-page"
      aria-label={`${name} editor`}
      onKeyDownCapture={handleEditorKeyDown}
      onPointerDownCapture={() => {
        if (!conflictDecisionOpen) advanceInteraction()
      }}
    >
      <div
        className="editor-edit-layout"
        inert={conflictDecisionOpen}
        aria-hidden={conflictDecisionOpen || undefined}
      >
        <header className="editor-header">
          <h2 title={name}>{name}</h2>
          <div className="editor-header-actions">
            {markdown && capabilitiesReady && preview.current && (
              <Button
                onClick={showPreview}
                color="neutral"
                variant="outline"
                size="sm"
                disabled={
                  !isCurrent() ||
                  sourceRestriction !== null ||
                  Boolean(composition.current) ||
                  compositionOutstanding ||
                  conflictDecisionOpen
                }
              >
                Preview
              </Button>
            )}
            {saveAction}
          </div>
        </header>
        {markdown && (
          <Suspense fallback={<EditorMarkdownToolbarPlaceholder />}>
            <EditorMarkdownToolbar
              disabled={editingDisabled}
              onCommand={command => void applyCommand(command)}
            />
          </Suspense>
        )}
        <div className="editor-markdown-source">
          <textarea
            ref={textarea}
            aria-label={`Edit ${name}`}
            defaultValue={view.text}
            readOnly={sourceRestriction !== null}
            disabled={
              !isCurrent() ||
              (writeRestriction.active && sourceRestriction === null) ||
              compositionOutstanding ||
              compositionRejected ||
              Boolean(rejectedComposition.current) ||
              conflictDecisionOpen
            }
            spellCheck={markdown}
            onSelect={event => {
              const element = event.currentTarget
              const current = reader.view()
              if (
                composition.current ||
                current.kind !== 'visible' ||
                element.value !== current.text
              )
                return
              acceptedNativeInput.current = {
                text: element.value,
                start: element.selectionStart,
                end: element.selectionEnd,
                direction: element.selectionDirection,
              }
            }}
            onChange={event => onTextChange(event.currentTarget.value)}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={event => onCompositionEnd(event.currentTarget.value, event.data)}
          />
        </div>
        {saveResult && <p role="status">{saveMessage(saveResult, needsCheckAfterUnknownSave())}</p>}
        {writeRestriction.active && (
          <p role="status">
            Editing is paused because write access could not be confirmed. Attempt Save may modify
            the file.
          </p>
        )}
        {sourceRestriction && <p role="status">{sourceRestrictionMessage(sourceRestriction)}</p>}
        {sourceReplacementReceipt && (
          <div>
            <Button
              color="neutral"
              variant="outline"
              size="sm"
              onKeyDown={event => {
                if (event.repeat || event.nativeEvent.isComposing || reader.captureComposition()) {
                  event.preventDefault()
                  if (event.repeat) event.stopPropagation()
                }
              }}
              onClick={event => {
                if (event.detail > 1) return
                const element = textarea.current
                const current = () =>
                  Boolean(
                    element?.isConnected &&
                    textarea.current === element &&
                    isCurrent() &&
                    !hasCloseDecisionHold?.()
                  )
                if (reader.useSourceReplacement(sourceReplacementReceipt, current)) element?.focus()
              }}
            >
              Use current version
            </Button>
          </div>
        )}
        {observationAction}
        {observationAnnouncement}
        {compositionOutstanding && !composition.current && (
          <p role="status">
            An earlier text composition is still being retained. Use Close Editor to abandon it
            before editing.
          </p>
        )}
        {diagnosis?.kind === 'invalid_text' && (
          <p role="alert">The draft contains invalid Unicode text and cannot be saved.</p>
        )}
        {diagnosis?.kind === 'content_too_large' && (
          <p role="alert">The draft exceeds the 2 MiB file limit and cannot be saved.</p>
        )}
        {commandIssue && <p role="status">Formatting could not be applied to the current draft.</p>}
      </div>
      {conflictDecisionOpen && (
        <div className="confirm-dialog-backdrop" role="presentation">
          <section
            ref={conflictDialog}
            className="confirm-dialog editor-conflict-decision"
            role="dialog"
            aria-modal="true"
            aria-label="Resolve file change"
            tabIndex={-1}
            data-conflict-decision
          >
            <h3>Current server version {conflictObservation?.version ?? 'unavailable'}</h3>
            {conflictObservation ? (
              <pre aria-label="Current server content">{conflictObservation.text}</pre>
            ) : (
              <p role="status">Loading the current server version before you choose.</p>
            )}
            <div className="confirm-dialog-actions">
              <Button
                onKeyDown={event => {
                  if (
                    event.repeat ||
                    event.nativeEvent.isComposing ||
                    reader.captureComposition()
                  ) {
                    event.preventDefault()
                    if (event.repeat) event.stopPropagation()
                  }
                }}
                onClick={event => {
                  if (event.detail > 1 || reader.captureComposition()) return
                  if (conflictDecisionReceipt) {
                    reader.reloadObservedDecision(conflictDecisionReceipt, isCurrent)
                  } else if (!conflictObservation && isCurrent()) retry()
                }}
                disabled={
                  !isCurrent() || (Boolean(conflictObservation) && !conflictDecisionReceipt)
                }
              >
                {conflictObservation ? 'Reload this version' : 'Fetch current version'}
              </Button>
              <Button
                onKeyDown={event => {
                  if (
                    event.repeat ||
                    event.nativeEvent.isComposing ||
                    reader.captureComposition()
                  ) {
                    event.preventDefault()
                    if (event.repeat) event.stopPropagation()
                  }
                }}
                onClick={event => {
                  if (event.detail > 1 || reader.captureComposition() || !conflictDecisionReceipt)
                    return
                  resolveConflict(conflictDecisionReceipt)
                }}
                disabled={!isCurrent() || !conflictObservation || !conflictDecisionReceipt}
              >
                Continue editing
              </Button>
              <Button
                ref={conflictCancel}
                onKeyDown={event => {
                  if (
                    event.repeat ||
                    event.nativeEvent.isComposing ||
                    reader.captureComposition()
                  ) {
                    event.preventDefault()
                    if (event.repeat) event.stopPropagation()
                  }
                }}
                onClick={event => {
                  if (event.detail > 1 || reader.captureComposition()) return
                  setDismissedConflict({
                    version: conflictVersion!,
                    revision: view.revision,
                  })
                }}
              >
                Keep editing
              </Button>
            </div>
          </section>
        </div>
      )}
    </section>
  )
}

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  FILE_REFERENCE_MAX_COUNT,
  LOCATION_REFERENCE_MAX_COUNT,
} from '@clerum/gfs-interaction-policy'
import { COMPOSER_MAX_ATTACHMENTS } from '@constants/attachments'
import { clearComposerDraft } from '@lib/composerDraftStore'
import {
  composerFileAdmissionError,
  composerFileName,
  readComposerFile,
} from '@lib/composerFileAdmission'
import { buildComposerFileReferences } from '@lib/composerFileReferences'
import { composerRequestBaseContent } from '@lib/composerHostRequest'
import { buildComposerLocationReferences } from '@lib/composerLocationReferences'
import { buildComposerRequestContent } from '@lib/composerReferencesPrompt'
import {
  countGlobalFileReferences,
  countGlobalFolderReferences,
  isGlobalFileReferenced,
  isGlobalFolderReferenced,
} from '@lib/tabReferenceSuggestion'
import type {
  ComposerFileAttachment,
  ComposerFileRefusal,
  ComposerGlobalFileReference,
  ComposerGlobalFolderReference,
  ComposerImageAttachment,
  ComposerReferenceAttachment,
} from '../../uiTypes'

/** What accepting a suggested reference did to the composer. */
export type SuggestedReferenceOutcome = 'added' | 'duplicate' | 'full'

/** What accepting a suggested file reference did to the composer. */
export type SuggestedFileReferenceOutcome = SuggestedReferenceOutcome

export interface ComposerImageMergeOutcome {
  /** The reconciled composer set (existing + accepted incoming, in order). */
  next: ComposerImageAttachment[]
  /** Incoming attachments that took a slot in the composer. */
  kept: number
  /** Incoming byte-identical copies of attachments already held (not added). */
  duplicates: number
  /** Incoming attachments the 20-image cap leaves no room for (lost). */
  dropped: number
}

/**
 * Reconciles incoming images into the composer's image set with the same
 * dedupe/cap rules as the add handler, returning the merged set AND the
 * counts. The restore path calls this against the live composer snapshot and
 * commits the returned `next` directly, so the reported counts can never
 * disagree with the state the user sees (spec: restore semantics).
 */
export function mergeComposerImageAttachments(
  existing: ComposerImageAttachment[],
  incoming: ComposerImageAttachment[],
  nextOrder: () => number = () => 0,
  /**
   * Slots already taken by the OTHER attachment kinds. Images and documents
   * share one per-message count, so the documents already attached occupy
   * slots this restore must not take.
   */
  occupiedByFiles = 0
): ComposerImageMergeOutcome {
  const accepted = [...existing]
  let kept = 0
  let duplicates = 0
  let dropped = 0
  for (const attachment of incoming) {
    // Dedupe BEFORE capacity (R2-L1): a byte-identical copy of an attachment
    // the composer already holds is not "dropped at the cap" — nothing is
    // lost, it is already there — so it must never consume the drop count (or
    // a slot) even when the composer is full.
    const duplicate = accepted.some(
      candidate =>
        candidate.mimeType === attachment.mimeType &&
        candidate.sizeBytes === attachment.sizeBytes &&
        candidate.dataBase64 === attachment.dataBase64
    )
    if (duplicate) {
      duplicates += 1
      continue
    }
    if (accepted.length + occupiedByFiles >= COMPOSER_MAX_ATTACHMENTS) {
      // The cap leaves no room: this attachment is dropped, but the loop
      // CONTINUES (R4-L1). Stopping here would classify every LATER item as a
      // drop without looking at it, so a duplicate that arrives after the cap
      // was reached would be reported as a lost attachment when nothing was
      // lost at all.
      dropped += 1
      continue
    }
    accepted.push(
      attachment.addedOrder != null ? attachment : { ...attachment, addedOrder: nextOrder() }
    )
    kept += 1
  }
  return { next: accepted, kept, duplicates, dropped }
}

export interface ComposerReferenceMergeOutcome {
  /** The reconciled composer set (existing + accepted incoming, in order). */
  next: ComposerReferenceAttachment[]
  /** Incoming references that took a slot in the composer. */
  kept: number
  /** Incoming references already held by id (not added). */
  duplicates: number
  /** Incoming references a send-time limit leaves no room for (lost), folders included. */
  dropped: number
  /** Of `dropped`, the folders the one-folder limit left no room for. */
  droppedFolders: number
}

/**
 * Reconciles incoming references into the composer's reference set with the
 * add handler's id-dedupe PLUS the send-time caps: a restore that produces an
 * unsendable composer is not a restore (spec: restore semantics), so the caps
 * are enforced while restoring, not first at send. Folders have their own cap,
 * `LOCATION_REFERENCE_MAX_COUNT`, and take no slot of `FILE_REFERENCE_MAX_COUNT`.
 */
export function mergeComposerReferenceAttachments(
  existing: ComposerReferenceAttachment[],
  incoming: ComposerReferenceAttachment[],
  nextOrder: () => number = () => 0
): ComposerReferenceMergeOutcome {
  const accepted = [...existing]
  let kept = 0
  let duplicates = 0
  let dropped = 0
  let droppedFolders = 0
  for (const attachment of incoming) {
    const isFolder = attachment.type === 'global_folder'
    // A folder comes back under another id after a resend; the same URI is the
    // same folder, so it is already there rather than lost at the cap.
    if (
      accepted.some(candidate => candidate.id === attachment.id) ||
      (attachment.type === 'global_folder' && isGlobalFolderReferenced(accepted, attachment.gfsUri))
    ) {
      duplicates += 1
      continue
    }
    const full = isFolder
      ? countGlobalFolderReferences(accepted) >= LOCATION_REFERENCE_MAX_COUNT
      : accepted.length - countGlobalFolderReferences(accepted) >= FILE_REFERENCE_MAX_COUNT
    if (full) {
      // The cap leaves no room: dropped, but the loop CONTINUES (R4-L1), so a
      // duplicate arriving after the cap was reached is still classified as a
      // duplicate rather than as a lost attachment.
      dropped += 1
      if (isFolder) droppedFolders += 1
      continue
    }
    accepted.push(
      attachment.addedOrder != null ? attachment : { ...attachment, addedOrder: nextOrder() }
    )
    kept += 1
  }
  return { next: accepted, kept, duplicates, dropped, droppedFolders }
}

interface UseComposerAttachmentsParams {
  /** Attachments are per-agent; switching agents clears the pending composer. */
  selectedAgent: string | null
  /**
   * Called when the user ADDS or UPDATES an attachment so the parent can clear a
   * stale send-error/resend banner (mirrors the pre-extraction behavior where the
   * add/update handlers cleared `agentError`/`failedAgentSend`). Removals do NOT
   * call this (parity with the original handlers).
   */
  clearSendError: () => void
}

/**
 * Owns the composer's pending image + reference attachments (cap/dedupe/order via
 * `composerAttachmentOrderRef`), blob-preview-URL revocation, per-agent cleanup,
 * and the composer-draft-store integration. Extracted from `useAgentChatController`
 * (Fase 1) with NO observable behavior change — the parent composes this and
 * re-exposes the same public handlers to consumers.
 *
 * The ref mirrors (`composerImagesRef` / `composerReferencesRef`) are written
 * inside every state updater, so they always reflect the committed transitions
 * — never a stale render closure. The cancel-restore path reads and writes
 * through them so its reconciliation and its drop reporting use ONE snapshot
 * (R1-M4).
 */
export function useComposerAttachments({
  selectedAgent,
  clearSendError,
}: UseComposerAttachmentsParams) {
  const [composerImageAttachments, setComposerImageAttachments] = useState<
    ComposerImageAttachment[]
  >([])
  const [composerReferenceAttachments, setComposerReferenceAttachments] = useState<
    ComposerReferenceAttachment[]
  >([])
  const [composerFileAttachments, setComposerFileAttachments] = useState<ComposerFileAttachment[]>(
    []
  )
  const [composerFileRefusals, setComposerFileRefusals] = useState<ComposerFileRefusal[]>([])
  const composerAttachmentOrderRef = useRef(0)
  const composerAttachmentRevisionRef = useRef(0)
  const selectedAgentTransitionRef = useRef(0)
  const committedSelectedAgentRef = useRef(selectedAgent)
  const composerAttachmentResetReadyRef = useRef(false)
  const [selectedAgentTransition, setSelectedAgentTransition] = useState(0)
  const [resetReadyTransition, setResetReadyTransition] = useState<number | null>(null)
  // Mirrors of the state above. Admission of a file and the completion of its
  // asynchronous read decide from the latest attachments, not from the render
  // that started them.
  const composerFilesRef = useRef<ComposerFileAttachment[]>([])
  const composerImagesRef = useRef<ComposerImageAttachment[]>([])
  const composerReferencesRef = useRef<ComposerReferenceAttachment[]>([])
  composerReferencesRef.current = composerReferenceAttachments

  // Invalidate the previous reset certificate at the selected-agent commit,
  // before another layout observer can submit using the old attachment view.
  // The monotonically increasing value distinguishes A→B→A from the first A.
  useLayoutEffect(() => {
    const transition = selectedAgentTransitionRef.current + 1
    selectedAgentTransitionRef.current = transition
    committedSelectedAgentRef.current = selectedAgent
    setSelectedAgentTransition(transition)
  }, [selectedAgent])

  useLayoutEffect(() => {
    composerAttachmentResetReadyRef.current =
      committedSelectedAgentRef.current === selectedAgent &&
      selectedAgentTransitionRef.current === selectedAgentTransition &&
      resetReadyTransition === selectedAgentTransition
  }, [
    selectedAgent,
    selectedAgentTransition,
    resetReadyTransition,
    composerImageAttachments,
    composerFileAttachments,
    composerFileRefusals,
    composerReferenceAttachments,
  ])

  const commitComposerFiles = useCallback(
    (update: (previous: ComposerFileAttachment[]) => ComposerFileAttachment[]) => {
      const next = update(composerFilesRef.current)
      composerFilesRef.current = next
      setComposerFileAttachments(next)
    },
    []
  )

  // Images and files share one per-message count, so both mirrors must hold
  // what a gesture has already added before its next attach is decided.
  const commitComposerImages = useCallback(
    (update: (previous: ComposerImageAttachment[]) => ComposerImageAttachment[]) => {
      const next = update(composerImagesRef.current)
      composerImagesRef.current = next
      setComposerImageAttachments(next)
    },
    []
  )

  // The same pattern for the references: the mirror is written inside the
  // updater, so it always reflects the committed transitions — never a stale
  // render closure. The cancel-restore path reads and writes through it, so
  // its reconciliation and its drop reporting use ONE snapshot (R1-M4).
  const commitComposerReferences = useCallback(
    (update: (previous: ComposerReferenceAttachment[]) => ComposerReferenceAttachment[]) => {
      const next = update(composerReferencesRef.current)
      composerReferencesRef.current = next
      setComposerReferenceAttachments(next)
    },
    []
  )

  const revokeComposerPreviewUrls = useCallback((attachments: ComposerImageAttachment[]) => {
    composerAttachmentRevisionRef.current += 1
    const canRevokeObjectUrl =
      typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function'
    if (!canRevokeObjectUrl) return
    for (const attachment of attachments) {
      if (
        typeof attachment.previewDataUrl === 'string' &&
        attachment.previewDataUrl.startsWith('blob:')
      ) {
        URL.revokeObjectURL(attachment.previewDataUrl)
      }
    }
  }, [])

  const clearComposerImageAttachments = useCallback(() => {
    composerAttachmentRevisionRef.current += 1
    commitComposerImages(previous => {
      revokeComposerPreviewUrls(previous)
      return []
    })
  }, [commitComposerImages, revokeComposerPreviewUrls])

  const clearComposerFileAttachments = useCallback(() => {
    composerAttachmentRevisionRef.current += 1
    // A read still in flight finds no entry for its id and is dropped.
    commitComposerFiles(() => [])
  }, [commitComposerFiles])

  /** Clear every pending attachment kind (revoking image blob URLs). */
  const resetComposerAttachments = useCallback(() => {
    clearComposerImageAttachments()
    clearComposerFileAttachments()
    setComposerFileRefusals([])
    commitComposerReferences(() => [])
  }, [clearComposerFileAttachments, clearComposerImageAttachments, commitComposerReferences])

  // Clear pending attachments when the selected agent changes (attachments are
  // per-agent). The parent clears its own error/resend banner on the same change.
  useEffect(() => {
    resetComposerAttachments()
    setResetReadyTransition(selectedAgentTransition)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- match the agent-change
    // reset semantics of the original single effect (fires on selectedAgent only).
  }, [selectedAgent, selectedAgentTransition])

  const handleAddComposerImageAttachments = useCallback(
    (attachments: ComposerImageAttachment[]) => {
      composerAttachmentRevisionRef.current += 1
      if (!attachments.length) return
      // The documents of the same gesture were routed first and replaced the
      // notices; an image refused here is added to them, never replaces them.
      const refusals: ComposerFileRefusal[] = []
      commitComposerImages(previous => {
        const next = [...previous]
        for (const attachment of attachments) {
          // Images and files share one per-message count.
          if (next.length + composerFilesRef.current.length >= COMPOSER_MAX_ATTACHMENTS) {
            revokeComposerPreviewUrls([attachment])
            refusals.push({
              id: attachment.id,
              text: `"${attachment.name}" was not attached: a message can carry at most ${COMPOSER_MAX_ATTACHMENTS} attachments.`,
            })
            continue
          }
          const duplicate = next.some(
            existing =>
              existing.mimeType === attachment.mimeType &&
              existing.sizeBytes === attachment.sizeBytes &&
              existing.dataBase64 === attachment.dataBase64
          )
          if (duplicate) {
            revokeComposerPreviewUrls([attachment])
            continue
          }
          composerAttachmentOrderRef.current += 1
          next.push({
            ...attachment,
            addedOrder: attachment.addedOrder ?? composerAttachmentOrderRef.current,
          })
        }
        return next
      })
      if (refusals.length) setComposerFileRefusals(previous => [...previous, ...refusals])
      clearSendError()
    },
    [clearSendError, commitComposerImages, revokeComposerPreviewUrls]
  )

  const handleUpdateComposerImageAttachment = useCallback(
    (attachment: ComposerImageAttachment) => {
      composerAttachmentRevisionRef.current += 1
      commitComposerImages(previous => {
        const index = previous.findIndex(item => item.id === attachment.id)
        if (index === -1) {
          revokeComposerPreviewUrls([attachment])
          return previous
        }
        const current = previous[index]!
        if (current.previewDataUrl !== attachment.previewDataUrl) {
          revokeComposerPreviewUrls([current])
        }
        const next = [...previous]
        next[index] = attachment
        return next
      })
      clearSendError()
    },
    [clearSendError, commitComposerImages, revokeComposerPreviewUrls]
  )

  const handleRemoveComposerImageAttachment = useCallback(
    (attachmentId: string) => {
      composerAttachmentRevisionRef.current += 1
      commitComposerImages(previous => {
        const removed = previous.filter(att => att.id === attachmentId)
        if (removed.length) {
          revokeComposerPreviewUrls(removed)
        }
        const next = previous.filter(att => att.id !== attachmentId)
        return next
      })
      // Images and files share one per-message count, so removing an image
      // frees a slot and a refusal such as the attachment count is stale.
      setComposerFileRefusals([])
    },
    [commitComposerImages, revokeComposerPreviewUrls]
  )

  /**
   * Adds picked documents (#678). Each accepted file appears at once as
   * `reading` and becomes `ready` when its bytes are read and hashed. A file
   * that breaks a limit, or cannot be read, gets no chip: its reason is shown
   * as a refusal notice instead, so a refusal is never silent. The composer
   * calls this once per gesture, with `[]` when the gesture carried only
   * images, so each gesture replaces the refusals of the previous one; images
   * of the same gesture refused later add to them.
   */
  const handleAddComposerFiles = useCallback(
    (files: File[], draft: string) => {
      composerAttachmentRevisionRef.current += 1
      const refusals: ComposerFileRefusal[] = []
      if (!files.length) {
        setComposerFileRefusals(refusals)
        return
      }
      // Admission measures the request the files would be sent with: the
      // content with its references section, the structured references and the
      // agent it is posted to. Without an agent, or with references the send
      // itself would refuse, no file can be admitted.
      const images = composerImagesRef.current
      const references = composerReferencesRef.current
      let referencesProblem: string | null = null
      let fileReferences: ReturnType<typeof buildComposerFileReferences> = []
      let locationReferences: ReturnType<typeof buildComposerLocationReferences> = []
      try {
        fileReferences = buildComposerFileReferences(references)
        locationReferences = buildComposerLocationReferences(references)
      } catch (error) {
        referencesProblem = error instanceof Error ? error.message : String(error)
      }
      for (const file of files) {
        const id = crypto.randomUUID()
        const current = composerFilesRef.current
        const error =
          selectedAgent === null
            ? 'Select an agent before attaching files.'
            : (referencesProblem ??
              composerFileAdmissionError(file, {
                attachedCount: images.length + current.length,
                files: current,
                request: {
                  content: buildComposerRequestContent(
                    composerRequestBaseContent(draft.trim(), images.length, current.length + 1),
                    references
                  ),
                  fileReferences,
                  locationReferences,
                  hostRef: selectedAgent,
                  images,
                },
              }))
        composerAttachmentOrderRef.current += 1
        const base = {
          id,
          addedOrder: composerAttachmentOrderRef.current,
          type: 'file' as const,
          filename: composerFileName(file),
          sizeBytes: file.size,
          declaredMediaType: file.type,
        }
        if (error) {
          refusals.push({ id, text: error })
          continue
        }
        commitComposerFiles(previous => [...previous, { ...base, status: 'reading' }])
        void readComposerFile(file, id).then(result => {
          // A file removed while it was read (by the user, a send or an agent
          // change) leaves neither a chip nor a notice.
          if (!composerFilesRef.current.some(item => item.id === id)) return
          if (result.status === 'failed') {
            commitComposerFiles(previous => previous.filter(item => item.id !== id))
            setComposerFileRefusals(previous => [...previous, { id, text: result.error }])
            return
          }
          // The same bytes under the same name are one document: the second copy
          // leaves no chip, and the user is told why it did not appear.
          const duplicate = composerFilesRef.current.some(
            item =>
              item.id !== id &&
              item.status === 'ready' &&
              item.filename === result.filename &&
              item.digestHex === result.digestHex
          )
          if (duplicate) {
            commitComposerFiles(previous => previous.filter(item => item.id !== id))
            setComposerFileRefusals(previous => [
              ...previous,
              { id, text: `"${result.filename}" is already attached.` },
            ])
            return
          }
          commitComposerFiles(previous =>
            previous.map(item =>
              item.id === id ? { ...result, addedOrder: item.addedOrder } : item
            )
          )
        })
      }
      setComposerFileRefusals(refusals)
      clearSendError()
    },
    [clearSendError, commitComposerFiles, selectedAgent]
  )

  const handleRemoveComposerFileAttachment = useCallback(
    (attachmentId: string) => {
      composerAttachmentRevisionRef.current += 1
      commitComposerFiles(previous => previous.filter(item => item.id !== attachmentId))
      // Removing a file is how the user answers a refusal such as the
      // attachment count or the file quota, so it must not stay on screen.
      setComposerFileRefusals([])
      clearSendError()
    },
    [clearSendError, commitComposerFiles]
  )

  /** Puts back files that were attached to a send that failed. */
  const handleRestoreComposerFiles = useCallback(
    (files: ComposerFileAttachment[]) => {
      composerAttachmentRevisionRef.current += 1
      commitComposerFiles(() => files)
    },
    [commitComposerFiles]
  )

  /**
   * Restore-path reconciliation for images (R1-M4): one merge against the live
   * snapshot (the ref mirror written by every committed transition), committed
   * directly, returning the counts that describe exactly that snapshot.
   */
  const restoreComposerImageAttachments = useCallback(
    (incoming: ComposerImageAttachment[]): ComposerImageMergeOutcome => {
      composerAttachmentRevisionRef.current += 1
      const outcome = mergeComposerImageAttachments(
        composerImagesRef.current,
        incoming,
        () => {
          composerAttachmentOrderRef.current += 1
          return composerAttachmentOrderRef.current
        },
        // Documents share the per-message count with images, so the ones
        // already attached occupy slots this restore must not take.
        composerFilesRef.current.length
      )
      for (const attachment of incoming) {
        if (!outcome.next.includes(attachment)) revokeComposerPreviewUrls([attachment])
      }
      commitComposerImages(() => outcome.next)
      clearSendError()
      return outcome
    },
    [clearSendError, commitComposerImages, revokeComposerPreviewUrls]
  )

  const handleAddComposerReferenceAttachments = useCallback(
    (attachments: ComposerReferenceAttachment[]) => {
      composerAttachmentRevisionRef.current += 1
      if (!attachments.length) return
      commitComposerReferences(previous => {
        const next = [...previous]
        for (const attachment of attachments) {
          if (!next.some(existing => existing.id === attachment.id)) {
            composerAttachmentOrderRef.current += 1
            next.push({
              ...attachment,
              addedOrder: attachment.addedOrder ?? composerAttachmentOrderRef.current,
            })
          }
        }
        return next
      })
      clearSendError()
    },
    [clearSendError, commitComposerReferences]
  )

  const handleRemoveComposerReferenceAttachment = useCallback(
    (attachmentId: string) => {
      composerAttachmentRevisionRef.current += 1
      commitComposerReferences(previous => previous.filter(att => att.id !== attachmentId))
      // Removing a file is how the user answers the "at most 10 files" refusal,
      // so the refusal must not stay on screen afterwards.
      clearSendError()
    },
    [clearSendError, commitComposerReferences]
  )

  /**
   * Adds the file the active tab suggests. Unlike the other add paths it leaves
   * a visible send error alone: accepting a suggestion is not an answer to it.
   * Both checks and the add run inside one commit against the live mirror, so
   * a reference added earlier in the same tick is seen.
   */
  const addSuggestedFileReference = useCallback(
    (candidate: ComposerGlobalFileReference): SuggestedFileReferenceOutcome => {
      let outcome: SuggestedFileReferenceOutcome = 'added'
      commitComposerReferences(previous => {
        if (isGlobalFileReferenced(previous, candidate.gfsUri)) {
          outcome = 'duplicate'
          return previous
        }
        if (countGlobalFileReferences(previous) >= FILE_REFERENCE_MAX_COUNT) {
          outcome = 'full'
          return previous
        }
        composerAttachmentOrderRef.current += 1
        return [...previous, { ...candidate, addedOrder: composerAttachmentOrderRef.current }]
      })
      if (outcome === 'added') composerAttachmentRevisionRef.current += 1
      return outcome
    },
    [commitComposerReferences]
  )

  /**
   * Adds the folder the active tab suggests, under the same rules as
   * `addSuggestedFileReference`. Only folders count against the folder cap.
   */
  const addSuggestedLocationReference = useCallback(
    (candidate: ComposerGlobalFolderReference): SuggestedReferenceOutcome => {
      let outcome: SuggestedReferenceOutcome = 'added'
      commitComposerReferences(previous => {
        if (isGlobalFolderReferenced(previous, candidate.gfsUri)) {
          outcome = 'duplicate'
          return previous
        }
        if (countGlobalFolderReferences(previous) >= LOCATION_REFERENCE_MAX_COUNT) {
          outcome = 'full'
          return previous
        }
        composerAttachmentOrderRef.current += 1
        return [...previous, { ...candidate, addedOrder: composerAttachmentOrderRef.current }]
      })
      if (outcome === 'added') composerAttachmentRevisionRef.current += 1
      return outcome
    },
    [commitComposerReferences]
  )

  /**
   * Restore-path reconciliation for references (R1-M5): id-dedupe plus the
   * send-time caps, applied against the live snapshot, with counts that
   * describe exactly that reconciliation.
   */
  const restoreComposerReferenceAttachments = useCallback(
    (incoming: ComposerReferenceAttachment[]): ComposerReferenceMergeOutcome => {
      composerAttachmentRevisionRef.current += 1
      const outcome = mergeComposerReferenceAttachments(
        composerReferencesRef.current,
        incoming,
        () => {
          composerAttachmentOrderRef.current += 1
          return composerAttachmentOrderRef.current
        }
      )
      commitComposerReferences(() => outcome.next)
      clearSendError()
      return outcome
    },
    [clearSendError, commitComposerReferences]
  )

  return {
    composerImageAttachments,
    composerFileAttachments,
    composerFileRefusals,
    composerAttachmentRevisionRef,
    composerAttachmentResetReady:
      committedSelectedAgentRef.current === selectedAgent &&
      selectedAgentTransitionRef.current === selectedAgentTransition &&
      resetReadyTransition === selectedAgentTransition,
    composerAttachmentResetReadyRef,
    composerReferenceAttachments,
    resetComposerAttachments,
    clearComposerDraft,
    handleAddComposerImageAttachments,
    handleUpdateComposerImageAttachment,
    handleRemoveComposerImageAttachment,
    handleAddComposerFiles,
    handleRemoveComposerFileAttachment,
    handleRestoreComposerFiles,
    handleAddComposerReferenceAttachments,
    handleRemoveComposerReferenceAttachment,
    addSuggestedFileReference,
    addSuggestedLocationReference,
    restoreComposerImageAttachments,
    restoreComposerReferenceAttachments,
  }
}

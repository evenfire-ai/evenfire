import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  FILE_REFERENCE_MAX_COUNT,
  LOCATION_REFERENCE_MAX_COUNT,
} from '@clerum/gfs-interaction-policy'
import { COMPOSER_MAX_ATTACHMENTS } from '@constants/attachments'
import { clearComposerDraft, setComposerAttachmentOwnerOccupied } from '@lib/composerDraftStore'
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
  ComposerImageReadOwner,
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
  /** Current accepted feature-composer birth; absent uses the legacy saved lane. */
  ownerId?: string | null
  /** Reads Navigation's synchronous live-tab registry for late callback fencing. */
  isComposerOwnerLive?: (ownerId: string) => boolean
  /** Rendered owner set; changes whenever Navigation publishes a tab update. */
  liveComposerOwnerIds?: readonly string[]
  /** Accepted destination for the exact blank birth, if it has one. */
  acceptedDestinationAgent?: string | null
  /** Current destination used by attachment admission and readiness checks. */
  selectedAgent: string | null
  /**
   * Called when the user ADDS or UPDATES an attachment so the parent can clear a
   * stale send-error/resend banner (mirrors the pre-extraction behavior where the
   * add/update handlers cleared `agentError`/`failedAgentSend`). Removals do NOT
   * call this (parity with the original handlers).
   */
  clearSendError: () => void
}

interface ComposerAttachmentOwnerState {
  images: ComposerImageAttachment[]
  imageOriginAgentById: Record<string, string | null>
  references: ComposerReferenceAttachment[]
  files: ComposerFileAttachment[]
  refusals: ComposerFileRefusal[]
  revision: number
  imageClearGeneration: number
}

const EMPTY_COMPOSER_ATTACHMENT_OWNER_STATE: ComposerAttachmentOwnerState = {
  images: [],
  imageOriginAgentById: {},
  references: [],
  files: [],
  refusals: [],
  revision: 0,
  imageClearGeneration: 0,
}

function attachmentOwnerKey(ownerId: string | null | undefined): string {
  return ownerId
    ? JSON.stringify(['workspace-composer', ownerId])
    : JSON.stringify(['ordinary-saved-composer'])
}

/**
 * Owns pending composer attachments in independent maps keyed by blank birth or
 * by the legacy saved-composer lane. State commits update the live owner record
 * synchronously so file-read callbacks and send leases observe one snapshot.
 */
export function useComposerAttachments({
  ownerId = null,
  isComposerOwnerLive,
  liveComposerOwnerIds,
  acceptedDestinationAgent = null,
  selectedAgent,
  clearSendError,
}: UseComposerAttachmentsParams) {
  const [, setAttachmentStateVersion] = useState(0)
  const attachmentStatesRef = useRef(new Map<string, ComposerAttachmentOwnerState>())
  const attachmentOrderByOwnerRef = useRef(new Map<string, number>())
  const pendingFileReadOwnerByIdRef = useRef(new Map<string, string>())
  const activeOwnerKey = attachmentOwnerKey(ownerId)
  const activeOwnerKeyRef = useRef(activeOwnerKey)
  activeOwnerKeyRef.current = activeOwnerKey
  const composerAttachmentRevisionRef = useRef(0)
  const imageAdmissionAgent = acceptedDestinationAgent ?? selectedAgent
  const selectedAgentTransitionRef = useRef(0)
  const committedSelectedAgentRef = useRef(selectedAgent)
  const ordinaryAttachmentAgentRef = useRef(selectedAgent)
  const composerAttachmentResetReadyRef = useRef(false)
  const [selectedAgentTransition, setSelectedAgentTransition] = useState(0)
  const [resetReadyTransition, setResetReadyTransition] = useState<number | null>(null)
  const isOwnerKeyLive = useCallback(
    (key: string) => {
      if (!ownerId || !isComposerOwnerLive) return true
      let identity: unknown
      try {
        identity = JSON.parse(key)
      } catch {
        // Only canonical internal owner tuples can authorize retained state.
        return false
      }
      if (
        !Array.isArray(identity) ||
        (identity[0] !== 'workspace-composer' && identity[0] !== 'ordinary-saved-composer')
      ) {
        return false
      }
      if (identity[0] === 'ordinary-saved-composer') return identity.length === 1
      if (typeof identity[1] !== 'string') return false
      return isComposerOwnerLive(identity[1])
    },
    [isComposerOwnerLive, ownerId]
  )
  // Mirrors of the state above. Admission of a file and the completion of its
  // asynchronous read decide from the latest attachments, not from the render
  // that started them.
  const readOwnerState = useCallback((key: string) => {
    return attachmentStatesRef.current.get(key) ?? EMPTY_COMPOSER_ATTACHMENT_OWNER_STATE
  }, [])
  const hasPendingComposerAttachments = useCallback(
    (key: string) => {
      const state = readOwnerState(key)
      return Boolean(
        state.images.length ||
        state.files.length ||
        state.references.length ||
        state.refusals.length
      )
    },
    [readOwnerState]
  )

  const updateOwnerState = useCallback(
    (
      key: string,
      update: (previous: ComposerAttachmentOwnerState) => ComposerAttachmentOwnerState
    ) => {
      if (!isOwnerKeyLive(key)) return readOwnerState(key)
      const previous = readOwnerState(key)
      const next = update(previous)
      if (next === previous) return previous
      attachmentStatesRef.current.set(key, next)
      let identity: unknown
      try {
        identity = JSON.parse(key)
      } catch {
        // Non-canonical legacy attachment keys cannot represent blank births.
        identity = null
      }
      if (
        Array.isArray(identity) &&
        identity[0] === 'workspace-composer' &&
        typeof identity[1] === 'string'
      ) {
        setComposerAttachmentOwnerOccupied(
          identity[1],
          Boolean(
            next.images.length ||
            next.files.length ||
            next.references.length ||
            next.refusals.length
          )
        )
      }
      if (key === activeOwnerKeyRef.current) composerAttachmentRevisionRef.current = next.revision
      setAttachmentStateVersion(version => version + 1)
      return next
    },
    [isOwnerKeyLive, readOwnerState]
  )

  const bumpOwnerRevision = useCallback(
    (key: string) => {
      updateOwnerState(key, previous => ({ ...previous, revision: previous.revision + 1 }))
    },
    [updateOwnerState]
  )

  const nextAttachmentOrder = useCallback((key: string) => {
    const next = (attachmentOrderByOwnerRef.current.get(key) ?? 0) + 1
    attachmentOrderByOwnerRef.current.set(key, next)
    return next
  }, [])

  const updateOwnerRefusals = useCallback(
    (key: string, update: (previous: ComposerFileRefusal[]) => ComposerFileRefusal[]) => {
      updateOwnerState(key, previous => {
        const refusals = update(previous.refusals)
        return refusals === previous.refusals ? previous : { ...previous, refusals }
      })
    },
    [updateOwnerState]
  )

  const activeOwnerState =
    attachmentStatesRef.current.get(activeOwnerKey) ?? EMPTY_COMPOSER_ATTACHMENT_OWNER_STATE
  const composerImageAttachments = activeOwnerState.images
  const composerReferenceAttachments = activeOwnerState.references
  const composerFileAttachments = activeOwnerState.files
  const composerFileRefusals = activeOwnerState.refusals
  composerAttachmentRevisionRef.current = activeOwnerState.revision
  const composerDestinationAccepted =
    !ownerId ||
    (acceptedDestinationAgent !== null &&
      (selectedAgent === null || selectedAgent === acceptedDestinationAgent))
  const projectedImages = composerDestinationAccepted ? composerImageAttachments : []
  const projectedReferences = composerDestinationAccepted ? composerReferenceAttachments : []
  const projectedFiles = composerDestinationAccepted ? composerFileAttachments : []
  const projectedRefusals = composerDestinationAccepted ? composerFileRefusals : []
  const captureComposerImageReadOwner = useCallback(
    (): ComposerImageReadOwner => ({
      ownerKey: activeOwnerKey,
      clearGeneration: readOwnerState(activeOwnerKey).imageClearGeneration,
      acceptedAgentRef: imageAdmissionAgent,
    }),
    [activeOwnerKey, imageAdmissionAgent, readOwnerState]
  )
  const captureComposerAttachmentSnapshot = useCallback(
    (key: string) => {
      if (!isOwnerKeyLive(key)) return null
      const state = readOwnerState(key)
      return {
        images: [...state.images],
        carriedImageIds: state.images
          .filter(image => state.imageOriginAgentById[image.id] !== imageAdmissionAgent)
          .map(image => image.id),
        files: [...state.files],
        references: [...state.references],
        revision: state.revision,
      }
    },
    [imageAdmissionAgent, isOwnerKeyLive, readOwnerState]
  )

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
    projectedImages,
    projectedFiles,
    projectedRefusals,
    projectedReferences,
  ])

  const commitComposerFiles = useCallback(
    (key: string, update: (previous: ComposerFileAttachment[]) => ComposerFileAttachment[]) => {
      updateOwnerState(key, previous => {
        const files = update(previous.files)
        return files === previous.files ? previous : { ...previous, files }
      })
    },
    [updateOwnerState]
  )

  // Images and files share one per-message count, so both mirrors must hold
  // what a gesture has already added before its next attach is decided.
  const commitComposerImages = useCallback(
    (key: string, update: (previous: ComposerImageAttachment[]) => ComposerImageAttachment[]) => {
      updateOwnerState(key, previous => {
        const images = update(previous.images)
        return images === previous.images ? previous : { ...previous, images }
      })
    },
    [updateOwnerState]
  )

  // The same pattern for the references: the mirror is written inside the
  // updater, so it always reflects the committed transitions — never a stale
  // render closure. The cancel-restore path reads and writes through it, so
  // its reconciliation and its drop reporting use ONE snapshot (R1-M4).
  const commitComposerReferences = useCallback(
    (
      key: string,
      update: (previous: ComposerReferenceAttachment[]) => ComposerReferenceAttachment[]
    ) => {
      updateOwnerState(key, previous => {
        const references = update(previous.references)
        return references === previous.references ? previous : { ...previous, references }
      })
    },
    [updateOwnerState]
  )

  const referenceAgentByOwnerRef = useRef(new Map<string, string>())
  useEffect(() => {
    if (!ownerId || !acceptedDestinationAgent) return
    const previousAgent = referenceAgentByOwnerRef.current.get(activeOwnerKey)
    if (previousAgent && previousAgent !== acceptedDestinationAgent) {
      bumpOwnerRevision(activeOwnerKey)
      commitComposerReferences(activeOwnerKey, () => [])
    }
    referenceAgentByOwnerRef.current.set(activeOwnerKey, acceptedDestinationAgent)
  }, [
    activeOwnerKey,
    acceptedDestinationAgent,
    bumpOwnerRevision,
    commitComposerReferences,
    ownerId,
  ])

  const revokeComposerPreviewUrls = useCallback((attachments: ComposerImageAttachment[]) => {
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

  const clearComposerImageAttachments = useCallback(
    (key: string) => {
      if (!isOwnerKeyLive(key)) return
      commitComposerImages(key, previous => {
        revokeComposerPreviewUrls(previous)
        return []
      })
      updateOwnerState(key, previous => ({
        ...previous,
        imageOriginAgentById: {},
        revision: previous.revision + 1,
        imageClearGeneration: previous.imageClearGeneration + 1,
      }))
    },
    [commitComposerImages, isOwnerKeyLive, revokeComposerPreviewUrls, updateOwnerState]
  )

  const clearComposerFileAttachments = useCallback(
    (key: string) => {
      if (!isOwnerKeyLive(key)) return
      bumpOwnerRevision(key)
      // A read still in flight finds no entry for its id and is dropped.
      commitComposerFiles(key, () => [])
    },
    [bumpOwnerRevision, commitComposerFiles, isOwnerKeyLive]
  )

  /** Clear every pending attachment kind (revoking image blob URLs). */
  const resetComposerAttachments = useCallback(
    (key = activeOwnerKey) => {
      if (!isOwnerKeyLive(key)) return
      clearComposerImageAttachments(key)
      clearComposerFileAttachments(key)
      commitComposerReferences(key, () => [])
      updateOwnerState(key, previous =>
        previous.refusals.length ? { ...previous, refusals: [] } : previous
      )
    },
    [
      activeOwnerKey,
      clearComposerFileAttachments,
      clearComposerImageAttachments,
      isOwnerKeyLive,
      commitComposerReferences,
      updateOwnerState,
    ]
  )

  const consumeComposerAttachments = useCallback(
    (
      key: string,
      capturedImages: ComposerImageAttachment[],
      capturedFiles: ComposerFileAttachment[],
      capturedReferences: ComposerReferenceAttachment[]
    ) => {
      const current = readOwnerState(key)
      const images = current.images.filter(item => !capturedImages.includes(item))
      const files = current.files.filter(item => !capturedFiles.includes(item))
      const references = current.references.filter(item => !capturedReferences.includes(item))
      if (
        images.length === current.images.length &&
        files.length === current.files.length &&
        references.length === current.references.length
      ) {
        return
      }
      bumpOwnerRevision(key)
      const consumedImages = current.images.filter(item => capturedImages.includes(item))
      if (consumedImages.length) revokeComposerPreviewUrls(consumedImages)
      if (consumedImages.length) {
        updateOwnerState(key, previous => {
          const imageOriginAgentById = { ...previous.imageOriginAgentById }
          for (const image of consumedImages) delete imageOriginAgentById[image.id]
          return { ...previous, imageOriginAgentById }
        })
      }
      if (images.length !== current.images.length) commitComposerImages(key, () => images)
      if (files.length !== current.files.length) commitComposerFiles(key, () => files)
      if (references.length !== current.references.length)
        commitComposerReferences(key, () => references)
    },
    [
      bumpOwnerRevision,
      commitComposerFiles,
      commitComposerImages,
      commitComposerReferences,
      readOwnerState,
      revokeComposerPreviewUrls,
      updateOwnerState,
    ]
  )

  // Preserve each owner when the composer moves between a blank and a saved
  // chat for the same agent. The ordinary saved-composer lane still resets on
  // an agent change, as it did before blank owners were introduced.
  useEffect(() => {
    const changedAgent = ordinaryAttachmentAgentRef.current !== selectedAgent
    ordinaryAttachmentAgentRef.current = selectedAgent
    if (changedAgent) resetComposerAttachments(attachmentOwnerKey(null))
    setResetReadyTransition(selectedAgentTransition)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- match the agent-change
    // reset semantics of the original single effect (fires on selectedAgent only).
  }, [activeOwnerKey, ownerId, resetComposerAttachments, selectedAgent, selectedAgentTransition])

  const appendComposerImageAttachments = useCallback(
    (key: string, attachments: ComposerImageAttachment[], originAgentRef = imageAdmissionAgent) => {
      if (!isOwnerKeyLive(key)) return
      bumpOwnerRevision(key)
      if (!attachments.length) return
      // The documents of the same gesture were routed first and replaced the
      // notices; an image refused here is added to them, never replaces them.
      const refusals: ComposerFileRefusal[] = []
      const addedImageIds: string[] = []
      commitComposerImages(key, previous => {
        const next = [...previous]
        for (const attachment of attachments) {
          // Images and files share one per-message count.
          if (next.length + readOwnerState(key).files.length >= COMPOSER_MAX_ATTACHMENTS) {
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
          const addedOrder = nextAttachmentOrder(key)
          next.push({
            ...attachment,
            addedOrder: attachment.addedOrder ?? addedOrder,
          })
          addedImageIds.push(attachment.id)
        }
        return next
      })
      if (addedImageIds.length) {
        updateOwnerState(key, previous => {
          const imageOriginAgentById = { ...previous.imageOriginAgentById }
          for (const id of addedImageIds) imageOriginAgentById[id] = originAgentRef
          return { ...previous, imageOriginAgentById }
        })
      }
      if (refusals.length) updateOwnerRefusals(key, previous => [...previous, ...refusals])
      clearSendError()
    },
    [
      activeOwnerKey,
      bumpOwnerRevision,
      clearSendError,
      commitComposerImages,
      nextAttachmentOrder,
      readOwnerState,
      revokeComposerPreviewUrls,
      updateOwnerRefusals,
      imageAdmissionAgent,
      updateOwnerState,
    ]
  )

  const handleAddComposerImageAttachments = useCallback(
    (attachments: ComposerImageAttachment[], capturedOwner?: ComposerImageReadOwner) => {
      const owner = capturedOwner ?? {
        ownerKey: activeOwnerKey,
        clearGeneration: readOwnerState(activeOwnerKey).imageClearGeneration,
        acceptedAgentRef: imageAdmissionAgent,
      }
      const current = readOwnerState(owner.ownerKey)
      if (
        !isOwnerKeyLive(owner.ownerKey) ||
        current.imageClearGeneration !== owner.clearGeneration
      ) {
        revokeComposerPreviewUrls(attachments)
        return
      }
      appendComposerImageAttachments(owner.ownerKey, attachments, owner.acceptedAgentRef)
    },
    [
      activeOwnerKey,
      appendComposerImageAttachments,
      isOwnerKeyLive,
      readOwnerState,
      revokeComposerPreviewUrls,
    ]
  )

  const handleUpdateComposerImageAttachment = useCallback(
    (attachment: ComposerImageAttachment) => {
      const key = activeOwnerKey
      if (!isOwnerKeyLive(key) || (ownerId && !composerDestinationAccepted)) {
        revokeComposerPreviewUrls([attachment])
        return
      }
      bumpOwnerRevision(key)
      commitComposerImages(key, previous => {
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
    [
      activeOwnerKey,
      bumpOwnerRevision,
      clearSendError,
      commitComposerImages,
      composerDestinationAccepted,
      isOwnerKeyLive,
      ownerId,
      revokeComposerPreviewUrls,
    ]
  )

  const handleRemoveComposerImageAttachment = useCallback(
    (attachmentId: string) => {
      const key = activeOwnerKey
      bumpOwnerRevision(key)
      commitComposerImages(key, previous => {
        const removed = previous.filter(att => att.id === attachmentId)
        if (removed.length) {
          revokeComposerPreviewUrls(removed)
        }
        const next = previous.filter(att => att.id !== attachmentId)
        return next
      })
      updateOwnerState(key, previous => {
        if (!previous.imageOriginAgentById[attachmentId]) return previous
        const imageOriginAgentById = { ...previous.imageOriginAgentById }
        delete imageOriginAgentById[attachmentId]
        return { ...previous, imageOriginAgentById }
      })
      // Images and files share one per-message count, so removing an image
      // frees a slot and a refusal such as the attachment count is stale.
      updateOwnerRefusals(key, () => [])
    },
    [
      activeOwnerKey,
      bumpOwnerRevision,
      commitComposerImages,
      revokeComposerPreviewUrls,
      updateOwnerRefusals,
      updateOwnerState,
    ]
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
      const key = activeOwnerKey
      if (!isOwnerKeyLive(key)) return
      bumpOwnerRevision(key)
      const refusals: ComposerFileRefusal[] = []
      if (ownerId && !composerDestinationAccepted) {
        updateOwnerRefusals(key, () => [
          {
            id: crypto.randomUUID(),
            text: 'Select an agent for this draft before attaching files.',
          },
        ])
        return
      }
      if (!files.length) {
        updateOwnerRefusals(key, () => refusals)
        return
      }
      // Admission measures the request the files would be sent with: the
      // content with its references section, the structured references and the
      // agent it is posted to. Without an agent, or with references the send
      // itself would refuse, no file can be admitted.
      const ownerState = readOwnerState(key)
      const destinationAgent = ownerId ? acceptedDestinationAgent : selectedAgent
      const images = ownerState.images
      const references = ownerState.references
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
        const current = readOwnerState(key).files
        const error =
          destinationAgent === null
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
                  hostRef: destinationAgent,
                  images,
                },
              }))
        const addedOrder = nextAttachmentOrder(key)
        const base = {
          id,
          addedOrder,
          type: 'file' as const,
          filename: composerFileName(file),
          sizeBytes: file.size,
          declaredMediaType: file.type,
        }
        if (error) {
          refusals.push({ id, text: error })
          continue
        }
        commitComposerFiles(key, previous => [...previous, { ...base, status: 'reading' }])
        void readComposerFile(file, id).then(result => {
          const resultOwnerKey = pendingFileReadOwnerByIdRef.current.get(id) ?? key
          pendingFileReadOwnerByIdRef.current.delete(id)
          if (!isOwnerKeyLive(resultOwnerKey)) return
          // A file removed while it was read leaves neither a chip nor a notice.
          if (!readOwnerState(resultOwnerKey).files.some(item => item.id === id)) return
          if (result.status === 'failed') {
            commitComposerFiles(resultOwnerKey, previous => previous.filter(item => item.id !== id))
            updateOwnerRefusals(resultOwnerKey, previous => [
              ...previous,
              { id, text: result.error },
            ])
            return
          }
          // The same bytes under the same name are one document: the second copy
          // leaves no chip, and the user is told why it did not appear.
          const duplicate = readOwnerState(resultOwnerKey).files.some(
            item =>
              item.id !== id &&
              item.status === 'ready' &&
              item.filename === result.filename &&
              item.digestHex === result.digestHex
          )
          if (duplicate) {
            commitComposerFiles(resultOwnerKey, previous => previous.filter(item => item.id !== id))
            updateOwnerRefusals(resultOwnerKey, previous => [
              ...previous,
              { id, text: `"${result.filename}" is already attached.` },
            ])
            return
          }
          commitComposerFiles(resultOwnerKey, previous =>
            previous.map(item =>
              item.id === id ? { ...result, addedOrder: item.addedOrder } : item
            )
          )
        })
      }
      updateOwnerRefusals(key, () => refusals)
      clearSendError()
    },
    [
      activeOwnerKey,
      bumpOwnerRevision,
      clearSendError,
      commitComposerFiles,
      nextAttachmentOrder,
      readOwnerState,
      acceptedDestinationAgent,
      composerDestinationAccepted,
      ownerId,
      selectedAgent,
      updateOwnerRefusals,
      isOwnerKeyLive,
    ]
  )

  const handleRemoveComposerFileAttachment = useCallback(
    (attachmentId: string) => {
      const key = activeOwnerKey
      bumpOwnerRevision(key)
      commitComposerFiles(key, previous => previous.filter(item => item.id !== attachmentId))
      // Removing a file is how the user answers a refusal such as the
      // attachment count or the file quota, so it must not stay on screen.
      updateOwnerRefusals(key, () => [])
      clearSendError()
    },
    [activeOwnerKey, bumpOwnerRevision, clearSendError, commitComposerFiles, updateOwnerRefusals]
  )

  /** Puts back files that were attached to a send that failed. */
  const handleRestoreComposerFiles = useCallback(
    (files: ComposerFileAttachment[]) => {
      const key = activeOwnerKey
      if (ownerId && !composerDestinationAccepted) return
      bumpOwnerRevision(key)
      commitComposerFiles(key, () => files)
    },
    [activeOwnerKey, bumpOwnerRevision, commitComposerFiles, composerDestinationAccepted, ownerId]
  )

  /**
   * Restore-path reconciliation for images (R1-M4): one merge against the live
   * snapshot (the ref mirror written by every committed transition), committed
   * directly, returning the counts that describe exactly that snapshot.
   */
  const restoreComposerImageAttachments = useCallback(
    (incoming: ComposerImageAttachment[]): ComposerImageMergeOutcome => {
      const key = activeOwnerKey
      if (ownerId && !composerDestinationAccepted) {
        for (const attachment of incoming) revokeComposerPreviewUrls([attachment])
        return { next: [], kept: 0, duplicates: 0, dropped: incoming.length }
      }
      bumpOwnerRevision(key)
      const outcome = mergeComposerImageAttachments(
        readOwnerState(key).images,
        incoming,
        () => {
          return nextAttachmentOrder(key)
        },
        // Documents share the per-message count with images, so the ones
        // already attached occupy slots this restore must not take.
        readOwnerState(key).files.length
      )
      for (const attachment of incoming) {
        if (!outcome.next.includes(attachment)) revokeComposerPreviewUrls([attachment])
      }
      commitComposerImages(key, () => outcome.next)
      if (imageAdmissionAgent) {
        updateOwnerState(key, previous => {
          const imageOriginAgentById = { ...previous.imageOriginAgentById }
          for (const attachment of incoming) {
            if (outcome.next.includes(attachment))
              imageOriginAgentById[attachment.id] = imageAdmissionAgent
          }
          return { ...previous, imageOriginAgentById }
        })
      }
      clearSendError()
      return outcome
    },
    [
      activeOwnerKey,
      bumpOwnerRevision,
      clearSendError,
      commitComposerImages,
      composerDestinationAccepted,
      nextAttachmentOrder,
      ownerId,
      readOwnerState,
      revokeComposerPreviewUrls,
      imageAdmissionAgent,
      updateOwnerState,
    ]
  )

  const handleAddComposerReferenceAttachments = useCallback(
    (attachments: ComposerReferenceAttachment[]) => {
      const key = activeOwnerKey
      if (ownerId && !composerDestinationAccepted) return
      bumpOwnerRevision(key)
      if (!attachments.length) return
      commitComposerReferences(key, previous => {
        const next = [...previous]
        for (const incoming of attachments) {
          if (!next.some(existing => existing.id === incoming.id)) {
            const addedOrder = nextAttachmentOrder(key)
            next.push({
              ...incoming,
              addedOrder: incoming.addedOrder ?? addedOrder,
            })
          }
        }
        return next
      })
      clearSendError()
    },
    [
      activeOwnerKey,
      bumpOwnerRevision,
      clearSendError,
      commitComposerReferences,
      composerDestinationAccepted,
      nextAttachmentOrder,
      ownerId,
    ]
  )

  const handleRemoveComposerReferenceAttachment = useCallback(
    (attachmentId: string) => {
      const key = activeOwnerKey
      bumpOwnerRevision(key)
      commitComposerReferences(key, previous => previous.filter(att => att.id !== attachmentId))
      // Removing a file is how the user answers the "at most 10 files" refusal,
      // so the refusal must not stay on screen afterwards.
      clearSendError()
    },
    [activeOwnerKey, bumpOwnerRevision, clearSendError, commitComposerReferences]
  )

  /**
   * Adds the file the active tab suggests. Unlike the other add paths it leaves
   * a visible send error alone: accepting a suggestion is not an answer to it.
   * Both checks and the add run inside one commit against the live mirror, so
   * a reference added earlier in the same tick is seen.
   */
  const addSuggestedFileReference = useCallback(
    (candidate: ComposerGlobalFileReference): SuggestedFileReferenceOutcome => {
      const key = activeOwnerKey
      if (ownerId && !composerDestinationAccepted) return 'full'
      const admittedCandidate = candidate
      let outcome: SuggestedFileReferenceOutcome = 'added'
      commitComposerReferences(key, previous => {
        if (isGlobalFileReferenced(previous, admittedCandidate.gfsUri)) {
          outcome = 'duplicate'
          return previous
        }
        if (countGlobalFileReferences(previous) >= FILE_REFERENCE_MAX_COUNT) {
          outcome = 'full'
          return previous
        }
        const addedOrder = nextAttachmentOrder(key)
        return [...previous, { ...admittedCandidate, addedOrder }]
      })
      if (outcome === 'added') bumpOwnerRevision(key)
      return outcome
    },
    [
      activeOwnerKey,
      bumpOwnerRevision,
      commitComposerReferences,
      composerDestinationAccepted,
      nextAttachmentOrder,
      ownerId,
    ]
  )

  /**
   * Adds the folder the active tab suggests, under the same rules as
   * `addSuggestedFileReference`. Only folders count against the folder cap.
   */
  const addSuggestedLocationReference = useCallback(
    (candidate: ComposerGlobalFolderReference): SuggestedReferenceOutcome => {
      const key = activeOwnerKey
      if (ownerId && !composerDestinationAccepted) return 'full'
      const admittedCandidate = candidate
      let outcome: SuggestedReferenceOutcome = 'added'
      commitComposerReferences(key, previous => {
        if (isGlobalFolderReferenced(previous, admittedCandidate.gfsUri)) {
          outcome = 'duplicate'
          return previous
        }
        if (countGlobalFolderReferences(previous) >= LOCATION_REFERENCE_MAX_COUNT) {
          outcome = 'full'
          return previous
        }
        const addedOrder = nextAttachmentOrder(key)
        return [...previous, { ...admittedCandidate, addedOrder }]
      })
      if (outcome === 'added') bumpOwnerRevision(key)
      return outcome
    },
    [
      activeOwnerKey,
      bumpOwnerRevision,
      commitComposerReferences,
      composerDestinationAccepted,
      nextAttachmentOrder,
      ownerId,
    ]
  )

  /**
   * Restore-path reconciliation for references (R1-M5): id-dedupe plus the
   * send-time caps, applied against the live snapshot, with counts that
   * describe exactly that reconciliation.
   */
  const restoreComposerReferenceAttachments = useCallback(
    (incoming: ComposerReferenceAttachment[]): ComposerReferenceMergeOutcome => {
      const key = activeOwnerKey
      if (ownerId && !composerDestinationAccepted) {
        return {
          next: [],
          kept: 0,
          duplicates: 0,
          dropped: incoming.length,
          droppedFolders: countGlobalFolderReferences(incoming),
        }
      }
      bumpOwnerRevision(key)
      const outcome = mergeComposerReferenceAttachments(
        readOwnerState(key).references,
        incoming,
        () => {
          return nextAttachmentOrder(key)
        }
      )
      commitComposerReferences(key, () => outcome.next)
      clearSendError()
      return outcome
    },
    [
      activeOwnerKey,
      bumpOwnerRevision,
      clearSendError,
      commitComposerReferences,
      composerDestinationAccepted,
      nextAttachmentOrder,
      ownerId,
      readOwnerState,
    ]
  )

  useLayoutEffect(() => {
    let retiredAnyOwner = false
    for (const [key, state] of attachmentStatesRef.current) {
      if (isOwnerKeyLive(key)) continue
      revokeComposerPreviewUrls(state.images)
      let identity: unknown
      try {
        identity = JSON.parse(key)
      } catch {
        // Non-canonical legacy attachment keys cannot represent blank births.
        identity = null
      }
      if (
        Array.isArray(identity) &&
        identity[0] === 'workspace-composer' &&
        typeof identity[1] === 'string'
      )
        setComposerAttachmentOwnerOccupied(identity[1], false)
      attachmentStatesRef.current.delete(key)
      attachmentOrderByOwnerRef.current.delete(key)
      referenceAgentByOwnerRef.current.delete(key)
      retiredAnyOwner = true
    }
    if (retiredAnyOwner) setAttachmentStateVersion(version => version + 1)
  }, [isOwnerKeyLive, liveComposerOwnerIds, revokeComposerPreviewUrls])

  return {
    composerAttachmentOwnerKey: activeOwnerKey,
    composerImageAttachments: projectedImages,
    composerFileAttachments: projectedFiles,
    composerFileRefusals: projectedRefusals,
    composerAttachmentRevisionRef,
    getComposerAttachmentRevision: (key: string) => readOwnerState(key).revision,
    captureComposerAttachmentSnapshot,
    composerAttachmentResetReady:
      committedSelectedAgentRef.current === selectedAgent &&
      selectedAgentTransitionRef.current === selectedAgentTransition &&
      resetReadyTransition === selectedAgentTransition,
    composerAttachmentResetReadyRef,
    composerReferenceAttachments: projectedReferences,
    composerDestinationAccepted,
    hasPendingComposerAttachments,
    resetComposerAttachments,
    consumeComposerAttachments,
    captureComposerImageReadOwner,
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

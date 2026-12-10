import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useAgentChatActionsContext } from '@contexts/AgentChatActionsContext'
import { useChatComposerStateContext } from '@contexts/ChatComposerStateContext'
import { useMcpRuntimeContext } from '@contexts/McpRuntimeContext'
import { useNavigationContext } from '@contexts/NavigationContext'
import { useTabReferenceSuggestionContext } from '@contexts/TabReferenceSuggestionContext'
import { Button as AntButton, Input as AntInput, Flex, Menu, Tag, theme as antdTheme } from 'antd'
import {
  FILE_REFERENCE_MAX_COUNT,
  LOCATION_REFERENCE_MAX_COUNT,
} from '@clerum/gfs-interaction-policy'
import { GfsFileIcon } from '@components/GfsFileIcon'
import {
  IconAttachFile,
  IconChevronRight,
  IconClose,
  IconConnectors,
  IconContexts,
  IconPlus,
  IconUpload,
  IconWorkflows,
} from '@components/SidebarNav/icons'
import {
  SHOW_AGENT_FILES_UI,
  SHOW_GLOBAL_FILE_SYSTEM_COMPOSER_ITEM,
} from '@constants/agentFeatures'
import {
  COMPOSER_ACCEPT_IMAGE_MIME_TYPES,
  COMPOSER_MAX_ATTACHMENTS,
  type ComposerImageBudget,
  type ComposerImageTotalBudget,
  composerImageBudget,
  composerImageCountedBytes,
} from '@constants/attachments'
import { LOCATION_REFERENCE_LIMIT_REASON } from '@constants/tabReferenceSuggestion'
import { useContextsDataController } from '@hooks/domain/useContextsDataController'
import { useMcpServersDataController } from '@hooks/domain/useMcpServersDataController'
import { useClickOutside } from '@hooks/useClickOutside'
import { useComposerDraft } from '@hooks/useComposerDraft'
import { useFlyoutPosition } from '@hooks/useFlyoutPosition'
import { useHostModels } from '@hooks/useHostModels'
import { formatFileSize } from '@lib/composerFileAdmission'
import { readImageHeaderDimensions } from '@lib/imageHeaderDimensions'
import {
  countGlobalFileReferences,
  countGlobalFolderReferences,
  isGlobalFileReferenced,
  isGlobalFolderReferenced,
} from '@lib/tabReferenceSuggestion'
import type { WorkflowRecipeListResult } from '../../../../src/types'
import type {
  ComposerFileAttachment,
  ComposerImageAttachment,
  ComposerReferenceAttachment,
  ReadyComposerFileAttachment,
} from '../../uiTypes'
import { AnnotationCanvas } from './AnnotationCanvas'
import { ApprovalModePicker } from './ApprovalModePicker'
import { ComposerAgentFilesModal } from './ComposerAgentFilesModal'
import { ComposerGlobalFilesModal } from './ComposerGlobalFilesModal'
import { ModelSelector } from './ModelSelector'

type ComposerPanelProps = {
  inline?: boolean
  agentSelector?: React.ReactNode
}

const COMPOSER_MAX_TEXT_HEIGHT = 240
const COMPOSER_MIN_TEXT_HEIGHT = 56
const COMPOSER_INLINE_MIN_TEXT_HEIGHT = 48

function getComposerReferenceTypeLabel(type: ComposerReferenceAttachment['type']): string {
  if (type === 'plugin') return 'Plugin'
  if (type === 'connector') return 'Connector'
  if (type === 'global_file') return 'Global File'
  if (type === 'global_folder') return 'Global Folder'
  return 'Agent File'
}

function getComposerImageTooltip(attachment: ComposerImageAttachment): string {
  return `Uploaded File - ${Math.max(1, Math.round(attachment.sizeBytes / 1024))} KB`
}

function formatComposerMebibytes(bytes: number): number {
  return Math.round(bytes / (1024 * 1024))
}

/** The label bytes travel with the total, so the impossible state is not representable. */
function composerTotalLimitLabel(
  total: ComposerImageTotalBudget,
  sizeUnit: ComposerImageBudget['sizeUnit']
): string {
  return `${formatComposerMebibytes(total.labelBytes)} ${sizeUnit}`
}

function bytesFromBase64(data: string): Uint8Array | null {
  try {
    const binary = atob(data)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    return bytes
  } catch {
    return null
  }
}

function composerImageDimensionRejection(
  name: string,
  mimeType: ComposerImageAttachment['mimeType'],
  dataBase64: string,
  maxDimension: number | null
): string | null {
  if (maxDimension == null) return null
  const bytes = bytesFromBase64(dataBase64)
  const dimensions = bytes ? readImageHeaderDimensions(mimeType, bytes) : null
  if (!dimensions) return null
  if (dimensions.width > maxDimension || dimensions.height > maxDimension) {
    return `${name || 'Image'} is too large. Max resolution is ${maxDimension} px.`
  }
  return null
}

function composerImageExceedsPerImageBudget(sizeBytes: number, maxImageBytes: number): boolean {
  return sizeBytes > maxImageBytes
}

function composerPerImageLimitMessage(
  name: string,
  maxImageBytes: number,
  sizeUnit: 'MB' | 'MiB'
): string {
  return `${name || 'Image'} is too large. Max size is ${formatComposerMebibytes(maxImageBytes)} ${sizeUnit}.`
}

function composerReaderIsSupported(
  reader: ReadyComposerFileAttachment['classification']['reader']
): boolean {
  // An unknown value from an incompatible producer fails closed instead of
  // silently presenting a document as readable.
  return reader === 'text' || reader === 'pdf' || reader === 'xlsx'
}

function getComposerReferenceIcon(attachment: ComposerReferenceAttachment) {
  if (attachment.type === 'plugin') return <IconWorkflows />
  if (attachment.type === 'connector') return <IconConnectors />
  if (attachment.type === 'global_file') return <GfsFileIcon name={attachment.label} />
  // Folders and agent files share the icon the file browsers give a folder.
  return <IconContexts />
}

/** Status line of a document chip: what the user needs to know before sending. */
function getComposerFileMeta(file: ComposerFileAttachment): string {
  if (file.status !== 'ready') return 'Reading...'
  const size = formatFileSize(file.sizeBytes)
  if (!composerReaderIsSupported(file.classification.reader)) return `${size} · No reader available`
  return `${size} · ${file.classification.class}`
}

/** Notice shown under the chips for a document that needs attention. */
function getComposerFileNotice(file: ComposerFileAttachment): string | null {
  if (file.status !== 'ready') return null
  if (file.classification.mismatch) {
    return `${file.filename} looks like a ${file.classification.class} file, not what its name or type says. It is attached as it is.`
  }
  if (!composerReaderIsSupported(file.classification.reader)) {
    return `${file.filename} is attached, but the agent has no reader for this kind of file.`
  }
  return null
}

export function ComposerPanel({ inline = false, agentSelector }: ComposerPanelProps) {
  const { token } = antdTheme.useToken()
  const { selectedAgent } = useNavigationContext()
  const {
    composerImageAttachments,
    composerFileAttachments,
    composerFileRefusals,
    composerReferenceAttachments,
    agentSending,
    agentError,
    failedAgentSend,
    activeChatId,
    workspaceChatTabId,
    activeMessageCount,
    composerFocusRequestId,
  } = useChatComposerStateContext()
  const {
    clearComposerSendError,
    handleAddComposerImageAttachments: onAddComposerImageAttachments,
    handleUpdateComposerImageAttachment: onUpdateComposerImageAttachment,
    handleRemoveComposerImageAttachment: onRemoveComposerImageAttachment,
    handleAddComposerFiles: onAddComposerFiles,
    handleRemoveComposerFileAttachment: onRemoveComposerFileAttachment,
    handleAddComposerReferenceAttachments: onAddComposerReferenceAttachments,
    handleRemoveComposerReferenceAttachment: onRemoveComposerReferenceAttachment,
    handleClearComposerAttachments: onClearComposerAttachments,
    handleSendAgentMessage: onSend,
    handleRetryFailedAgentSend: onRetryFailedSend,
    handleRecoverFailedAgentSend: onRecoverFailedSend,
    handleDiscardFailedAgentSend: onDiscardFailedSend,
  } = useAgentChatActionsContext()
  const { hostRuntimeStatus } = useMcpRuntimeContext()
  const { candidate: suggestedReference, accept: acceptSuggestedReference } =
    useTabReferenceSuggestionContext()
  const {
    selectedAgentMcpServers,
    agentContextByName,
    refresh: refreshConnectors,
  } = useMcpServersDataController({
    selectedAgent,
  })
  const { sharedFilesByContext, refreshSharedFiles } = useContextsDataController()

  const [composerAttachmentError, setComposerAttachmentError] = useState<string | null>(null)
  const [composerMenuOpen, setComposerMenuOpen] = useState(false)
  const [composerSubmenu, setComposerSubmenu] = useState<
    'plugins' | 'connectors' | 'agent-files' | null
  >(null)
  const [pluginOptions, setPluginOptions] = useState<
    Array<{ id: string; label: string; namespace: string; name: string }>
  >([])
  const [pluginsLoading, setPluginsLoading] = useState(false)
  const [pluginsLoaded, setPluginsLoaded] = useState(false)
  const [pluginsError, setPluginsError] = useState<string | null>(null)
  const [agentFilesModalOpen, setAgentFilesModalOpen] = useState(false)
  const [globalFilesModalOpen, setGlobalFilesModalOpen] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const [previewAttachmentId, setPreviewAttachmentId] = useState<string | null>(null)
  // Per-chat draft from the module-scoped store. Typing only re-renders this
  // component (it's the sole subscriber); the value is restored automatically when
  // activeChatId changes and survives the inline→docked composer swap.
  const [draft, setDraft] = useComposerDraft(
    activeChatId,
    selectedAgent ?? undefined,
    workspaceChatTabId
  )
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null)
  const autoFocusFrameRef = useRef<number | null>(null)
  const composerInputWidthRef = useRef<number | null>(null)
  const composerFileInputRef = useRef<HTMLInputElement | null>(null)
  const composerMenuRef = useRef<HTMLSpanElement | null>(null)
  // The reference submenu is portaled out of the composer (the drawer's
  // overflow-clipping ancestors would otherwise crop it), so it needs an anchor
  // ref per primary item and its own ref for click-outside + positioning.
  const composerSubmenuRef = useRef<HTMLSpanElement | null>(null)
  const pluginsItemRef = useRef<HTMLLIElement | null>(null)
  const connectorsItemRef = useRef<HTMLLIElement | null>(null)
  const agentFilesItemRef = useRef<HTMLLIElement | null>(null)
  const composerSubmenuAnchorRef =
    composerSubmenu === 'connectors'
      ? connectorsItemRef
      : composerSubmenu === 'agent-files'
        ? agentFilesItemRef
        : pluginsItemRef

  const openComposerSubmenu = useCallback((submenu: 'plugins' | 'connectors' | 'agent-files') => {
    setComposerSubmenu(submenu)
  }, [])
  const closeComposerSubmenu = useCallback(() => {
    setComposerSubmenu(null)
  }, [])
  const submenuFlyoutPosition = useFlyoutPosition({
    anchorRef: composerSubmenuAnchorRef,
    flyoutRef: composerSubmenuRef,
    open: composerMenuOpen && composerSubmenu !== null,
    placement: 'right-of',
  })

  // Issue #654: image capability comes from the host-projected per-model
  // decision shared with the selector and the send path — never from the
  // provider id. `visualSendBlocked` covers all three blocking shapes:
  // `unsupported` (known text-only), `unknown` (no/stale evidence) and an
  // unsettled selection write (the model may still be changing under us).
  // It gates SENDING images, never selecting them (#678): the picker, paste and
  // drop always attach, and the notice below explains a blocked send, so the
  // user can still switch to a capable model with the images kept.
  const hostModelSelection = useHostModels(selectedAgent ?? '', activeChatId ?? '')
  const imageAttachmentBlockMessage = hostModelSelection.imageBlockMessage
  // Size ceilings follow the host provider: Codex keeps #650 (16 MiB / 2048 /
  // hop-owned aggregate). Grok is 16 MiB per image and 16 MiB decoded in total
  // (#784). Every other image-capable host keeps #669 (3 MiB + 8 MB combined).
  // Capability still comes from the host projection, not this.
  const imageBudget = composerImageBudget(hostModelSelection.data?.provider)
  const selectedAgentContext = selectedAgent
    ? String(agentContextByName[selectedAgent] || '').trim()
    : ''
  const agentFilesState = selectedAgentContext ? sharedFilesByContext[selectedAgentContext] : null
  const agentFilesLoading = Boolean(
    selectedAgentContext && (!agentFilesState?.loaded || agentFilesState.loading)
  )
  const agentFilesAvailable = Boolean(agentFilesState?.items?.length)
  const agentFilesDisabled = agentFilesLoading || !agentFilesAvailable

  // Both refs: the submenu is portaled to document.body, so a mousedown on a
  // submenu item is outside `composerMenuRef` and would close the menu before
  // the item's click fires.
  useClickOutside([composerMenuRef, composerSubmenuRef], composerMenuOpen, () => {
    setComposerMenuOpen(false)
    closeComposerSubmenu()
  })

  const resizeComposerInput = useCallback(() => {
    const textarea = composerInputRef.current
    if (!textarea) return

    const minimumHeight = inline ? COMPOSER_INLINE_MIN_TEXT_HEIGHT : COMPOSER_MIN_TEXT_HEIGHT
    textarea.style.height = 'auto'
    const height = Math.min(
      Math.max(textarea.scrollHeight, minimumHeight),
      COMPOSER_MAX_TEXT_HEIGHT
    )
    textarea.style.height = `${height}px`
    textarea.style.overflowY = textarea.scrollHeight > COMPOSER_MAX_TEXT_HEIGHT ? 'auto' : 'hidden'
  }, [inline])

  useEffect(() => {
    resizeComposerInput()
  }, [activeChatId, draft, resizeComposerInput])

  useEffect(() => {
    const textarea = composerInputRef.current
    if (!textarea || typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width
      if (width === undefined || width === composerInputWidthRef.current) return
      composerInputWidthRef.current = width
      resizeComposerInput()
    })
    observer.observe(textarea)
    return () => observer.disconnect()
  }, [activeChatId, resizeComposerInput])

  // Clear attachment error when agent changes
  useEffect(() => {
    setComposerAttachmentError(null)
    setComposerMenuOpen(false)
    closeComposerSubmenu()
    setPluginsLoaded(false)
    setPluginsLoading(false)
    setPluginOptions([])
    setPluginsError(null)
  }, [closeComposerSubmenu, selectedAgent])

  useEffect(() => {
    if (!selectedAgent || pluginsLoaded) {
      return
    }
    let cancelled = false
    setPluginsLoading(true)
    setPluginsError(null)
    window.clerum.workflows
      .list()
      .then((result: WorkflowRecipeListResult) => {
        if (cancelled) return
        const options = (result.items || [])
          .map(item => {
            const namespace = String(item.metadata?.namespace || '').trim()
            const name = String(item.metadata?.name || '').trim()
            if (!namespace || !name) return null
            return {
              id: `plugin:${namespace}:${name}`,
              label: name,
              namespace,
              name,
            }
          })
          .filter((item): item is NonNullable<typeof item> => Boolean(item))
          .sort((a, b) => a.label.localeCompare(b.label))
        setPluginOptions(options)
        setPluginsLoaded(true)
      })
      .catch(error => {
        if (cancelled) return
        setPluginsError(error instanceof Error ? error.message : String(error))
        setPluginsLoaded(true)
      })
      .finally(() => {
        if (!cancelled) setPluginsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedAgent, pluginsLoaded])

  useEffect(() => {
    if (!selectedAgent) return
    void refreshConnectors()
  }, [refreshConnectors, selectedAgent])

  useEffect(() => {
    if (!selectedAgentContext) return
    void refreshSharedFiles(selectedAgentContext)
  }, [refreshSharedFiles, selectedAgentContext])

  // Close preview when attachment is removed from list
  useEffect(() => {
    if (!previewAttachmentId) return
    const active = composerImageAttachments.some(
      attachment => attachment.id === previewAttachmentId
    )
    if (!active) {
      setPreviewAttachmentId(null)
    }
  }, [composerImageAttachments, previewAttachmentId])

  // ESC key closes preview
  useEffect(() => {
    if (!previewAttachmentId) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPreviewAttachmentId(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [previewAttachmentId])

  // Auto-focus composer after sending
  useEffect(() => {
    if (!activeChatId || activeMessageCount > 0 || agentSending) return
    autoFocusFrameRef.current = window.requestAnimationFrame(() => {
      autoFocusFrameRef.current = null
      const activeElement = document.activeElement
      if (
        activeElement instanceof HTMLElement &&
        activeElement.matches(
          '.compact-navigation-toggle, .sidebar-compact-close, [data-compact-navigation-focus-owner="true"]'
        )
      ) {
        return
      }
      composerInputRef.current?.focus()
    })
    return () => {
      if (autoFocusFrameRef.current !== null) {
        window.cancelAnimationFrame(autoFocusFrameRef.current)
        autoFocusFrameRef.current = null
      }
    }
  }, [activeChatId, activeMessageCount, agentSending])

  useEffect(() => {
    if (composerFocusRequestId === 0) return
    const textarea = composerInputRef.current
    if (!textarea || textarea.disabled || document.activeElement === textarea) return
    textarea.focus()
  }, [composerFocusRequestId])

  const handleDraftChange = useCallback(
    (value: string) => {
      const result = setDraft(value)
      // Clear any pending send error as the user resumes typing. No re-render up-tree
      // unless an error is actually present.
      if (result.accepted) clearComposerSendError()
    },
    [clearComposerSendError, setDraft]
  )

  // The controller clears the draft store only when the send is actually accepted
  // (it bails out early if the chat already has an in-flight task), so a no-op send
  // naturally keeps the text — no optimistic clear needed here.
  // Issue #654: with pending images and an unsettled/incompatible effective
  // model, Enter must not reach the controller. The chips and the draft stay
  // exactly as they are, and the notice below explains the block.
  const imagesBlockedForSend =
    composerImageAttachments.length > 0 && hostModelSelection.visualSendBlocked
  // Per-instance id: the main panel and the chat drawer can both be mounted.
  const imageNoticeId = useId()
  // #678 — a document that is still being read is not part of the message yet.
  // Sending now would leave it out without saying so, so send stays disabled
  // until each chip is ready or removed.
  const filesBlockedForSend = composerFileAttachments.some(file => file.status !== 'ready')
  const handleSend = useCallback(() => {
    if (imagesBlockedForSend || filesBlockedForSend) {
      return
    }
    if (workspaceChatTabId) void onSend(draft, workspaceChatTabId)
    else void onSend(draft)
  }, [onSend, draft, imagesBlockedForSend, filesBlockedForSend, workspaceChatTabId])

  const handleComposerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.nativeEvent.isComposing) return
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault()
        handleSend()
      }
    },
    [handleSend]
  )

  const previewAttachment = useMemo(
    () =>
      previewAttachmentId
        ? composerImageAttachments.find(attachment => attachment.id === previewAttachmentId) || null
        : null,
    [composerImageAttachments, previewAttachmentId]
  )

  const connectorOptions = useMemo(
    () =>
      selectedAgentMcpServers
        .map(server => ({ id: `connector:${server.name}`, label: server.name, name: server.name }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [selectedAgentMcpServers]
  )

  const addComposerReference = useCallback(
    (attachment: ComposerReferenceAttachment) => {
      onAddComposerReferenceAttachments([attachment])
      setComposerMenuOpen(false)
      closeComposerSubmenu()
      setComposerAttachmentError(null)
    },
    [closeComposerSubmenu, onAddComposerReferenceAttachments]
  )

  const openUploadPicker = useCallback(() => {
    setComposerMenuOpen(false)
    closeComposerSubmenu()
    composerFileInputRef.current?.click()
  }, [closeComposerSubmenu])

  const openAgentFilesModal = useCallback(() => {
    if (agentFilesLoading) {
      setComposerAttachmentError('Loading Agent Files...')
      return
    }
    if (!selectedAgentContext || !agentFilesAvailable) {
      setComposerAttachmentError('No Agent Files Available')
      setComposerMenuOpen(false)
      closeComposerSubmenu()
      return
    }
    setComposerMenuOpen(false)
    closeComposerSubmenu()
    setAgentFilesModalOpen(true)
  }, [agentFilesAvailable, agentFilesLoading, selectedAgentContext, closeComposerSubmenu])

  const openGlobalFilesModal = useCallback(() => {
    setComposerMenuOpen(false)
    closeComposerSubmenu()
    setComposerAttachmentError(null)
    setGlobalFilesModalOpen(true)
  }, [closeComposerSubmenu])

  const readFileAsDataUrl = useCallback(
    (file: File) =>
      new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result || ''))
        reader.onerror = () =>
          reject(reader.error || new Error(`Failed to read image file: ${file.name}`))
        reader.readAsDataURL(file)
      }),
    []
  )

  const inferComposerImageMimeType = useCallback(
    (file: File): ComposerImageAttachment['mimeType'] | null => {
      const declared = file.type?.trim().toLowerCase()
      if (declared === 'image/png' || declared === 'image/jpeg') {
        return declared
      }
      const loweredName = (file.name || '').toLowerCase()
      if (loweredName.endsWith('.png')) return 'image/png'
      if (loweredName.endsWith('.jpg') || loweredName.endsWith('.jpeg')) return 'image/jpeg'
      return null
    },
    []
  )

  const createPreviewUrl = useCallback((file: File): string | null => {
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      return URL.createObjectURL(file)
    }
    return null
  }, [])

  const revokePreviewUrl = useCallback((previewUrl: string | null) => {
    if (!previewUrl) return
    if (
      previewUrl.startsWith('blob:') &&
      typeof URL !== 'undefined' &&
      typeof URL.revokeObjectURL === 'function'
    ) {
      URL.revokeObjectURL(previewUrl)
    }
  }, [])

  const buildAttachmentName = useCallback(
    (
      file: File,
      source: 'picker' | 'clipboard',
      mimeType: ComposerImageAttachment['mimeType'],
      index: number
    ): string => {
      const extension = mimeType === 'image/png' ? 'png' : 'jpg'
      const rawName = String(file.name || '').trim()
      const looksGeneric = /^image(\.[a-z0-9]+)?$/i.test(rawName)
      if (source === 'clipboard' && (!rawName || looksGeneric)) {
        return `pasted-image-${Date.now()}-${index + 1}.${extension}`
      }
      return rawName || `image-${Date.now()}-${index + 1}.${extension}`
    },
    []
  )

  const prepareComposerImageAttachments = useCallback(
    async (files: File[] | FileList, source: 'picker' | 'clipboard' = 'picker') => {
      const candidates = Array.from(files || [])
      if (!candidates.length) return

      // `routeComposerFiles` sends only PNG/JPEG here; documents take the file
      // path. Images and files share one per-message count.
      const validationErrors: string[] = []
      const imageCandidates: Array<{
        file: File
        mimeType: ComposerImageAttachment['mimeType']
      }> = []
      for (const file of candidates) {
        const mimeType = inferComposerImageMimeType(file)
        if (mimeType && COMPOSER_ACCEPT_IMAGE_MIME_TYPES.includes(mimeType)) {
          imageCandidates.push({ file, mimeType })
        }
      }
      if (!imageCandidates.length) return

      const availableSlots =
        COMPOSER_MAX_ATTACHMENTS - composerImageAttachments.length - composerFileAttachments.length
      if (availableSlots <= 0) {
        setComposerAttachmentError(
          `A message can carry at most ${COMPOSER_MAX_ATTACHMENTS} attachments.`
        )
        return
      }

      const accepted: ComposerImageAttachment[] = []
      const selected = imageCandidates.slice(0, availableSlots)
      if (imageCandidates.length > availableSlots) {
        const skipped = imageCandidates.length - availableSlots
        validationErrors.push(
          `A message can carry at most ${COMPOSER_MAX_ATTACHMENTS} attachments; ${skipped} ${
            skipped === 1 ? 'image was' : 'images were'
          } not added.`
        )
      }
      // General images are counted in base64 characters (#669). Codex and Grok
      // count decoded bytes against the 16 MiB ingress total (#650, #784).
      const totalBudget = imageBudget.total
      let totalCountedBytes = totalBudget
        ? composerImageAttachments.reduce(
            (total, attachment) => total + composerImageCountedBytes(totalBudget, attachment),
            0
          )
        : 0

      for (const [index, { file, mimeType }] of selected.entries()) {
        if (composerImageExceedsPerImageBudget(file.size, imageBudget.maxImageBytes)) {
          validationErrors.push(
            composerPerImageLimitMessage(file.name, imageBudget.maxImageBytes, imageBudget.sizeUnit)
          )
          continue
        }

        const previewUrl = createPreviewUrl(file)
        try {
          const dataUrl = await readFileAsDataUrl(file)
          const base64Index = dataUrl.indexOf('base64,')
          if (base64Index === -1) {
            validationErrors.push(`${file.name || 'Image'} could not be encoded.`)
            revokePreviewUrl(previewUrl)
            continue
          }
          const dataBase64 = dataUrl.slice(base64Index + 'base64,'.length).trim()
          if (!dataBase64) {
            validationErrors.push(`${file.name || 'Image'} could not be encoded.`)
            revokePreviewUrl(previewUrl)
            continue
          }
          const dimensionError = composerImageDimensionRejection(
            file.name || 'Image',
            mimeType,
            dataBase64,
            imageBudget.maxDimension
          )
          if (dimensionError) {
            validationErrors.push(dimensionError)
            revokePreviewUrl(previewUrl)
            continue
          }
          const candidate = { dataBase64, sizeBytes: file.size }
          if (
            totalBudget != null &&
            totalCountedBytes + composerImageCountedBytes(totalBudget, candidate) >
              totalBudget.maxBytes
          ) {
            validationErrors.push(
              `${file.name || 'Image'} does not fit in this message: the images in one message are limited to ${composerTotalLimitLabel(
                totalBudget,
                imageBudget.sizeUnit
              )} in total. Send the attached images first or remove one.`
            )
            revokePreviewUrl(previewUrl)
            continue
          }
          if (totalBudget != null) {
            totalCountedBytes += composerImageCountedBytes(totalBudget, candidate)
          }
          accepted.push({
            id: crypto.randomUUID(),
            name: buildAttachmentName(file, source, mimeType, index),
            mimeType,
            dataBase64,
            sizeBytes: file.size,
            previewDataUrl: previewUrl || dataUrl,
          })
        } catch (error) {
          revokePreviewUrl(previewUrl)
          validationErrors.push(
            `${file.name || 'Image'} failed to load (${error instanceof Error ? error.message : String(error)}).`
          )
        }
      }

      if (accepted.length > 0) {
        onAddComposerImageAttachments(accepted)
      }
      setComposerAttachmentError(validationErrors.length ? (validationErrors[0] ?? null) : null)
    },
    [
      buildAttachmentName,
      composerFileAttachments,
      composerImageAttachments,
      imageBudget,
      inferComposerImageMimeType,
      onAddComposerImageAttachments,
      readFileAsDataUrl,
      createPreviewUrl,
      revokePreviewUrl,
    ]
  )

  /**
   * One entry point for the picker, paste and drop (#678): PNG and JPEG keep the
   * image path with its previews and image budget; every other file is read as
   * an inline document attachment.
   */
  const routeComposerFiles = useCallback(
    (files: File[] | FileList, source: 'picker' | 'clipboard') => {
      const images: File[] = []
      const documents: File[] = []
      for (const file of Array.from(files || [])) {
        const mimeType = inferComposerImageMimeType(file)
        if (mimeType && COMPOSER_ACCEPT_IMAGE_MIME_TYPES.includes(mimeType)) images.push(file)
        else documents.push(file)
      }
      setComposerAttachmentError(null)
      // Called for every gesture, with `[]` when it carried only images: this
      // is what replaces the document notices of the previous gesture.
      onAddComposerFiles(documents, draft)
      if (images.length > 0) void prepareComposerImageAttachments(images, source)
    },
    [draft, inferComposerImageMimeType, onAddComposerFiles, prepareComposerImageAttachments]
  )

  /**
   * An annotation save re-encodes the image, so the result can be larger than the
   * file the picker accepted. Apply the same budget before the attachment is
   * replaced; a refusal never calls through, so the original attachment, its
   * preview URL and its bytes stay exactly as they were.
   *
   * The refusal is thrown rather than returned: AnnotationCanvas runs `onSave`
   * inside its own try/catch and renders the thrown message in
   * `.composer-image-preview-error` within its dialog. That is the only error
   * surface above the full-screen annotation overlay — the composer's own banner
   * sits behind that overlay's 86%-opaque backdrop — and throwing also skips the
   * canvas's `setPreviewIsAnnotating(false)`, so the user keeps their strokes.
   */
  const handleAnnotatedImageSave = useCallback(
    (updated: ComposerImageAttachment) => {
      const dimensionError = composerImageDimensionRejection(
        updated.name || 'Image',
        updated.mimeType,
        updated.dataBase64,
        imageBudget.maxDimension
      )
      const totalBudget = imageBudget.total
      const otherCountedBytes = totalBudget
        ? composerImageAttachments.reduce(
            (total, attachment) =>
              attachment.id === updated.id
                ? total
                : total + composerImageCountedBytes(totalBudget, attachment),
            0
          )
        : 0
      if (composerImageExceedsPerImageBudget(updated.sizeBytes, imageBudget.maxImageBytes)) {
        throw new Error(
          `${updated.name || 'Image'} was kept unchanged. Max size is ${formatComposerMebibytes(
            imageBudget.maxImageBytes
          )} ${imageBudget.sizeUnit} per image.`
        )
      }
      if (dimensionError) {
        throw new Error(
          `${updated.name || 'Image'} was kept unchanged. Max resolution is ${imageBudget.maxDimension} px.`
        )
      }
      if (
        totalBudget != null &&
        otherCountedBytes + composerImageCountedBytes(totalBudget, updated) > totalBudget.maxBytes
      ) {
        throw new Error(
          `${updated.name || 'Image'} was kept unchanged. The images in one message are limited to ${composerTotalLimitLabel(
            totalBudget,
            imageBudget.sizeUnit
          )} in total.`
        )
      }
      onUpdateComposerImageAttachment(updated)
    },
    [composerImageAttachments, imageBudget, onUpdateComposerImageAttachment]
  )

  const handleComposerPaste = useCallback(
    (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const filesFromClipboard = Array.from(event.clipboardData.files || [])
      const filesFromItems = Array.from(event.clipboardData.items)
        .filter(item => item.kind === 'file')
        .map(item => item.getAsFile())
        .filter((file): file is File => Boolean(file))
      const allFiles = [...filesFromClipboard, ...filesFromItems]
      const dedupedBySignature = new Map<string, File>()
      for (const file of allFiles) {
        const signature = `${file.name}:${file.size}:${file.lastModified}:${file.type}`
        if (!dedupedBySignature.has(signature)) {
          dedupedBySignature.set(signature, file)
        }
      }
      const pastedFiles = [...dedupedBySignature.values()]
      if (!pastedFiles.length) return
      event.preventDefault()
      routeComposerFiles(pastedFiles, 'clipboard')
    },
    [routeComposerFiles]
  )

  const hasDragFiles = useCallback((event: React.DragEvent<HTMLElement>) => {
    return Array.from(event.dataTransfer.types || []).includes('Files')
  }, [])

  const handleComposerDragEnter = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!hasDragFiles(event)) return
      event.preventDefault()
      setDragActive(true)
      setComposerAttachmentError(null)
    },
    [hasDragFiles]
  )

  const handleComposerDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!hasDragFiles(event)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
      setDragActive(true)
    },
    [hasDragFiles]
  )

  const handleComposerDragLeave = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setDragActive(false)
  }, [])

  const handleComposerDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!hasDragFiles(event)) return
      event.preventDefault()
      setDragActive(false)
      const files = Array.from(event.dataTransfer.files || [])
      if (!files.length) return
      routeComposerFiles(files, 'picker')
    },
    [hasDragFiles, routeComposerFiles]
  )

  const composerAttachmentItems = useMemo(() => {
    const referenceItems = composerReferenceAttachments.map((attachment, index) => ({
      id: `reference:${attachment.id}`,
      kind: 'reference' as const,
      attachment,
      order: attachment.addedOrder ?? index,
      fallbackIndex: index,
    }))
    const imageItems = composerImageAttachments.map((attachment, index) => ({
      id: `image:${attachment.id}`,
      kind: 'image' as const,
      attachment,
      order: attachment.addedOrder ?? referenceItems.length + index,
      fallbackIndex: referenceItems.length + index,
    }))
    const fileItems = composerFileAttachments.map((attachment, index) => ({
      id: `file:${attachment.id}`,
      kind: 'file' as const,
      attachment,
      order: attachment.addedOrder ?? referenceItems.length + imageItems.length + index,
      fallbackIndex: referenceItems.length + imageItems.length + index,
    }))
    return [...referenceItems, ...imageItems, ...fileItems].sort(
      (a, b) => a.order - b.order || a.fallbackIndex - b.fallbackIndex
    )
  }, [composerFileAttachments, composerImageAttachments, composerReferenceAttachments])
  // Refusals come first: they name documents that were not attached at all.
  const composerFileNotices = useMemo(
    () => [
      ...composerFileRefusals.map(refusal => ({ ...refusal, refused: true })),
      ...composerFileAttachments.flatMap(file => {
        const notice = getComposerFileNotice(file)
        return notice ? [{ id: file.id, refused: false, text: notice }] : []
      }),
    ],
    [composerFileAttachments, composerFileRefusals]
  )

  const isDegraded = hostRuntimeStatus?.degraded?.reason === 'llm_key_missing'
  const hasComposerAttachments = composerAttachmentItems.length > 0

  // A modal of the composer covers the chip, and a file or folder already
  // attached needs no suggestion. The chip is not an attachment: it stays out of
  // the count and of "Clear all".
  const suggestionIsFolder = suggestedReference?.type === 'global_folder'
  const suggestionAlreadyAttached =
    suggestedReference !== null &&
    (suggestionIsFolder
      ? isGlobalFolderReferenced(composerReferenceAttachments, suggestedReference.gfsUri)
      : isGlobalFileReferenced(composerReferenceAttachments, suggestedReference.gfsUri))
  const shownSuggestion =
    suggestedReference &&
    selectedAgent &&
    !globalFilesModalOpen &&
    !agentFilesModalOpen &&
    !suggestionAlreadyAttached
      ? suggestedReference
      : null
  // Each kind has its own cap: a folder never takes a file's slot. Another
  // folder is not replaced on click; the user removes it first.
  const suggestionLimitReason = suggestionIsFolder
    ? countGlobalFolderReferences(composerReferenceAttachments) >= LOCATION_REFERENCE_MAX_COUNT
      ? LOCATION_REFERENCE_LIMIT_REASON
      : null
    : countGlobalFileReferences(composerReferenceAttachments) >= FILE_REFERENCE_MAX_COUNT
      ? `A message can reference at most ${FILE_REFERENCE_MAX_COUNT} files`
      : null
  const suggestionBlockedReason = !shownSuggestion
    ? null
    : agentSending
      ? 'Available once the message is sent'
      : isDegraded
        ? 'Unavailable while the agent is degraded'
        : suggestionLimitReason
  // The cap is the one state the user must act on, so its reason is shown; a
  // send in progress or a degraded host already explain themselves elsewhere.
  const suggestionReasonVisible = suggestionBlockedReason !== null && !agentSending && !isDegraded
  const suggestionReasonId = useId()
  const shownSuggestionId = shownSuggestion?.id ?? null
  const shownSuggestionLabel = shownSuggestion?.label ?? null
  const [suggestionAnnouncement, setSuggestionAnnouncement] = useState<{
    id: string
    text: string
  } | null>(null)
  // Announced once per file: a revalidation keeps the id, so the same node
  // stays in the live region and nothing is read again.
  useEffect(() => {
    setSuggestionAnnouncement(current => {
      if (shownSuggestionId === null || shownSuggestionLabel === null) return null
      if (current?.id === shownSuggestionId) return current
      return { id: shownSuggestionId, text: `Suggested reference: ${shownSuggestionLabel}` }
    })
  }, [shownSuggestionId, shownSuggestionLabel])

  return (
    <div className={`composer ${inline ? 'composer-inline' : 'composer-shell-footer'}`}>
      <input
        ref={composerFileInputRef}
        type="file"
        multiple
        className="composer-file-input"
        onChange={event => {
          const selectedFiles = event.target.files
          if (selectedFiles && selectedFiles.length > 0) {
            routeComposerFiles(selectedFiles, 'picker')
          }
          event.currentTarget.value = ''
        }}
      />
      <div
        className={`composer-input-shell${dragActive ? ' composer-input-shell--drag-active' : ''}`}
        onDragEnter={handleComposerDragEnter}
        onDragLeave={handleComposerDragLeave}
        onDragOver={handleComposerDragOver}
        onDrop={handleComposerDrop}
      >
        <div className="composer-textarea-viewport">
          <AntInput.TextArea
            key={activeChatId ?? 'no-chat'}
            ref={input => {
              composerInputRef.current = input?.resizableTextArea?.textArea ?? null
            }}
            data-testid="chat-input"
            aria-label="Agent message composer"
            value={draft}
            onChange={event => {
              handleDraftChange(event.target.value)
              resizeComposerInput()
            }}
            onPaste={handleComposerPaste}
            onKeyDown={handleComposerKeyDown}
            rows={3}
            disabled={isDegraded}
            placeholder={
              isDegraded
                ? 'Agent degraded — fix the LLM Secret to resume.'
                : `Message ${selectedAgent}... (Enter to send, Shift+Enter for newline)`
            }
          />
        </div>
        {dragActive ? <div className="composer-drop-overlay">Drop files here</div> : null}
        <div className="composer-input-actions">
          {agentSelector && <span className="composer-agent-selector-slot">{agentSelector}</span>}
          <span className="composer-reference-toolbar">
            <span className="composer-reference-menu" ref={composerMenuRef}>
              <AntButton
                className="composer-reference-trigger"
                disabled={agentSending}
                aria-label="Add context"
                icon={<IconPlus />}
                size="small"
                type="default"
                aria-haspopup="menu"
                aria-expanded={composerMenuOpen}
                onClick={() => {
                  setComposerMenuOpen(open => !open)
                  closeComposerSubmenu()
                }}
              />
              {composerMenuOpen ? (
                <Menu className="composer-reference-menu-panel" selectable={false} mode="vertical">
                  <Menu.Item
                    key="plugins"
                    aria-haspopup="menu"
                    aria-expanded={composerSubmenu === 'plugins'}
                    icon={<IconWorkflows />}
                    onMouseEnter={event => {
                      pluginsItemRef.current = event.domEvent.currentTarget as HTMLLIElement
                      openComposerSubmenu('plugins')
                    }}
                    onFocus={event => {
                      pluginsItemRef.current = event.currentTarget
                      openComposerSubmenu('plugins')
                    }}
                  >
                    <span className="da-gfs-resource-menu__action-label composer-reference-menu-label">
                      Plugins
                    </span>
                    <span
                      className="da-gfs-resource-menu__action-trailing composer-reference-menu-chevron"
                      aria-hidden="true"
                    >
                      <IconChevronRight />
                    </span>
                  </Menu.Item>
                  <Menu.Item
                    key="connectors"
                    aria-haspopup="menu"
                    aria-expanded={composerSubmenu === 'connectors'}
                    icon={<IconConnectors />}
                    onMouseEnter={event => {
                      connectorsItemRef.current = event.domEvent.currentTarget as HTMLLIElement
                      openComposerSubmenu('connectors')
                    }}
                    onFocus={event => {
                      connectorsItemRef.current = event.currentTarget
                      openComposerSubmenu('connectors')
                    }}
                  >
                    <span className="da-gfs-resource-menu__action-label composer-reference-menu-label">
                      Connectors
                    </span>
                    <span
                      className="da-gfs-resource-menu__action-trailing composer-reference-menu-chevron"
                      aria-hidden="true"
                    >
                      <IconChevronRight />
                    </span>
                  </Menu.Item>
                  {SHOW_AGENT_FILES_UI ? (
                    <Menu.Item
                      key="agent-files"
                      aria-disabled={agentFilesDisabled}
                      aria-haspopup={agentFilesDisabled ? 'menu' : undefined}
                      aria-expanded={
                        agentFilesDisabled ? composerSubmenu === 'agent-files' : undefined
                      }
                      icon={<IconContexts />}
                      style={
                        agentFilesDisabled
                          ? { color: token.colorTextDisabled, cursor: 'not-allowed' }
                          : undefined
                      }
                      onClick={agentFilesDisabled ? undefined : openAgentFilesModal}
                      onFocus={event => {
                        if (agentFilesDisabled) {
                          agentFilesItemRef.current = event.currentTarget
                          openComposerSubmenu('agent-files')
                        } else closeComposerSubmenu()
                      }}
                      onMouseEnter={event => {
                        if (agentFilesDisabled) {
                          agentFilesItemRef.current = event.domEvent.currentTarget as HTMLLIElement
                          openComposerSubmenu('agent-files')
                        } else closeComposerSubmenu()
                      }}
                    >
                      <span className="da-gfs-resource-menu__action-label composer-reference-menu-label">
                        Agent Files
                      </span>
                      {agentFilesDisabled ? (
                        <span
                          className="da-gfs-resource-menu__action-trailing composer-reference-menu-chevron"
                          aria-hidden="true"
                        >
                          <IconChevronRight />
                        </span>
                      ) : null}
                    </Menu.Item>
                  ) : null}
                  {SHOW_GLOBAL_FILE_SYSTEM_COMPOSER_ITEM ? (
                    <Menu.Item
                      key="evendrive"
                      icon={<IconAttachFile />}
                      onClick={openGlobalFilesModal}
                      onMouseEnter={closeComposerSubmenu}
                    >
                      EvenDrive
                    </Menu.Item>
                  ) : null}
                  <Menu.Item
                    key="upload-files"
                    icon={<IconUpload />}
                    onClick={openUploadPicker}
                    onMouseEnter={closeComposerSubmenu}
                  >
                    Upload Files
                  </Menu.Item>
                </Menu>
              ) : null}
              {/* The submenu is portaled to document.body and positioned with a
                  fixed rect confined to the chat drawer. In-flow it was cropped
                  by the drawer's overflow-clipping ancestors and the native
                  embed painting over it; see useFlyoutPosition. */}
              {composerMenuOpen && composerSubmenu !== null
                ? createPortal(
                    <span
                      className="composer-reference-submenu"
                      ref={composerSubmenuRef}
                      style={{
                        position: 'fixed',
                        left: submenuFlyoutPosition?.left ?? 0,
                        top: submenuFlyoutPosition?.top ?? 0,
                        zIndex: 1101,
                        width: 'min(210px, calc(100vw - 32px))',
                        maxHeight: 'min(420px, 65vh)',
                        overflowY: 'auto',
                        // Hidden at the origin until the first layout pass sets a
                        // real rect, so it never flashes in the top-left corner.
                        visibility: submenuFlyoutPosition ? undefined : 'hidden',
                      }}
                      onMouseLeave={closeComposerSubmenu}
                    >
                      <Menu selectable={false} mode="vertical">
                        {composerSubmenu === 'plugins' ? (
                          pluginsLoading ? (
                            <Menu.Item key="loading" disabled>
                              Loading plugins...
                            </Menu.Item>
                          ) : pluginsError ? (
                            <Menu.Item key="error" disabled>
                              {pluginsError}
                            </Menu.Item>
                          ) : pluginOptions.length ? (
                            pluginOptions.map(plugin => (
                              <Menu.Item
                                key={plugin.id}
                                onClick={() =>
                                  addComposerReference({
                                    id: plugin.id,
                                    type: 'plugin',
                                    namespace: plugin.namespace,
                                    name: plugin.name,
                                    label: plugin.label,
                                  })
                                }
                              >
                                {plugin.label}
                              </Menu.Item>
                            ))
                          ) : (
                            <Menu.Item key="empty" disabled>
                              No plugins available
                            </Menu.Item>
                          )
                        ) : composerSubmenu === 'connectors' ? (
                          connectorOptions.length ? (
                            connectorOptions.map(connector => (
                              <Menu.Item
                                key={connector.id}
                                onClick={() =>
                                  addComposerReference({
                                    id: connector.id,
                                    type: 'connector',
                                    name: connector.name,
                                    label: connector.label,
                                  })
                                }
                              >
                                {connector.label}
                              </Menu.Item>
                            ))
                          ) : (
                            <Menu.Item key="empty" disabled>
                              No connectors available
                            </Menu.Item>
                          )
                        ) : SHOW_AGENT_FILES_UI && composerSubmenu === 'agent-files' ? (
                          <Menu.Item key="empty" disabled>
                            {agentFilesLoading
                              ? 'Loading Agent Files...'
                              : 'No Agent Files Available'}
                          </Menu.Item>
                        ) : null}
                      </Menu>
                    </span>,
                    document.body
                  )
                : null}
            </span>
            {hasComposerAttachments ? (
              <span
                className="composer-attachments-list composer-attachments-list--inline"
                data-testid="composer-attachments-list"
              >
                <span
                  className="composer-attachments-count"
                  data-testid="composer-attachments-count"
                >
                  {composerAttachmentItems.length}{' '}
                  {composerAttachmentItems.length === 1 ? 'attachment' : 'attachments'}
                </span>
                {composerAttachmentItems.map(item => {
                  if (item.kind === 'reference') {
                    const attachment = item.attachment
                    const typeLabel = getComposerReferenceTypeLabel(attachment.type)
                    return (
                      <span key={item.id} className="composer-attachment-chip" title={typeLabel}>
                        <span
                          className={`composer-reference-icon composer-reference-icon--${attachment.type}`}
                          aria-hidden="true"
                        >
                          {getComposerReferenceIcon(attachment)}
                        </span>
                        <span className="composer-attachment-chip-body">
                          <strong>{attachment.label}</strong>
                        </span>
                        <AntButton
                          className="composer-attachment-remove"
                          onClick={() => onRemoveComposerReferenceAttachment(attachment.id)}
                          aria-label={`Remove ${attachment.label}`}
                          size="small"
                          type="text"
                          shape="circle"
                        >
                          <IconClose />
                        </AntButton>
                      </span>
                    )
                  }
                  if (item.kind === 'file') {
                    const attachment = item.attachment
                    const meta = getComposerFileMeta(attachment)
                    return (
                      <Tag
                        key={item.id}
                        className="composer-attachment-chip"
                        title={`${attachment.filename} - ${meta}`}
                        data-testid="composer-file-chip"
                        data-file-status={attachment.status}
                      >
                        <Flex
                          align="center"
                          className="composer-attachment-tag-content"
                          gap="small"
                        >
                          <span aria-hidden="true">
                            <IconAttachFile />
                          </span>
                          <span className="composer-attachment-chip-body">
                            <strong>{attachment.filename}</strong>
                            <span className="composer-attachment-chip-meta">{meta}</span>
                          </span>
                          <AntButton
                            className="composer-attachment-remove"
                            onClick={() => onRemoveComposerFileAttachment(attachment.id)}
                            aria-label={`Remove ${attachment.filename}`}
                            size="small"
                            type="text"
                            shape="circle"
                          >
                            <IconClose />
                          </AntButton>
                        </Flex>
                      </Tag>
                    )
                  }
                  const attachment = item.attachment
                  const tooltip = getComposerImageTooltip(attachment)
                  return (
                    <span key={item.id} className="composer-attachment-chip" title={tooltip}>
                      <AntButton
                        htmlType="button"
                        className="composer-attachment-preview-trigger"
                        onClick={() => setPreviewAttachmentId(attachment.id)}
                        title={tooltip}
                        type="text"
                      >
                        <span
                          className="composer-reference-icon composer-reference-icon--uploaded-image"
                          aria-hidden="true"
                        >
                          <IconAttachFile />
                        </span>
                        <span className="composer-attachment-chip-body">
                          <strong>{attachment.name}</strong>
                        </span>
                      </AntButton>
                      <AntButton
                        className="composer-attachment-remove"
                        onClick={() => onRemoveComposerImageAttachment(attachment.id)}
                        aria-label={`Remove ${attachment.name}`}
                        size="small"
                        type="text"
                        shape="circle"
                      >
                        <IconClose />
                      </AntButton>
                    </span>
                  )
                })}
                <AntButton
                  htmlType="button"
                  className="composer-attachments-clear"
                  onClick={onClearComposerAttachments}
                  aria-label="Clear all attachments"
                  type="text"
                >
                  Clear all
                </AntButton>
              </span>
            ) : null}
            {shownSuggestion ? (
              <span className="composer-suggested-reference">
                <AntButton
                  htmlType="button"
                  className="composer-suggested-reference-chip"
                  aria-label={`Reference ${shownSuggestion.label} in this message`}
                  aria-describedby={suggestionBlockedReason ? suggestionReasonId : undefined}
                  title={suggestionBlockedReason ?? shownSuggestion.label}
                  disabled={suggestionBlockedReason !== null}
                  type="text"
                  onClick={() => {
                    // The chip unmounts once the file is attached; focus moves
                    // first so it does not fall back to the document body.
                    if (acceptSuggestedReference(shownSuggestion) === 'added') {
                      composerInputRef.current?.focus()
                    }
                  }}
                >
                  <span className="composer-suggested-reference-icon" aria-hidden="true">
                    <IconPlus />
                  </span>
                  <span className="composer-suggested-reference-label">
                    {shownSuggestion.label}
                  </span>
                </AntButton>
                {suggestionBlockedReason ? (
                  <span
                    id={suggestionReasonId}
                    className={
                      suggestionReasonVisible
                        ? 'composer-suggested-reference-reason'
                        : 'visually-hidden'
                    }
                  >
                    {suggestionBlockedReason}
                  </span>
                ) : null}
              </span>
            ) : null}
          </span>
          <span className="composer-actions-right">
            {selectedAgent && (
              // Rendered even before a chat exists (new-chat composer): with an
              // empty chatId the selector shows the host default and holds the pick
              // locally, and the first send piggybacks it onto message 1 (R2).
              <>
                <ModelSelector
                  agentRef={selectedAgent}
                  chatId={activeChatId ?? ''}
                  placement="up"
                />
                <ApprovalModePicker agentRef={selectedAgent} chatId={activeChatId ?? ''} />
              </>
            )}
            <AntButton
              data-testid="send-button"
              className="composer-send-button composer-send-button-compact composer-send-icon-btn"
              onClick={handleSend}
              disabled={
                isDegraded ||
                agentSending ||
                imagesBlockedForSend ||
                filesBlockedForSend ||
                (!draft.trim() &&
                  composerImageAttachments.length === 0 &&
                  composerFileAttachments.length === 0 &&
                  composerReferenceAttachments.length === 0)
              }
              aria-label={agentSending ? 'Sending message' : 'Send message'}
              aria-describedby={imagesBlockedForSend ? imageNoticeId : undefined}
              type="primary"
              size="small"
              shape="circle"
              title={agentSending ? 'Sending...' : 'Send message'}
            >
              {agentSending ? (
                <span className="composer-send-spinner" aria-hidden="true" />
              ) : (
                <svg viewBox="0 0 20 20" aria-hidden="true">
                  <path d="M10 5v9.1" />
                  <path d="M6.7 8.3 10 5l3.3 3.3" />
                </svg>
              )}
            </AntButton>
          </span>
        </div>
      </div>
      {imagesBlockedForSend || composerAttachmentError ? (
        <div className="composer-attachments">
          <p
            className="composer-attachment-error"
            role="alert"
            id={imagesBlockedForSend ? imageNoticeId : undefined}
            data-testid={imagesBlockedForSend ? 'composer-image-capability-notice' : undefined}
          >
            {imagesBlockedForSend
              ? (imageAttachmentBlockMessage ??
                'Image attachments are not available for this model yet.')
              : composerAttachmentError}
          </p>
        </div>
      ) : null}
      {composerFileNotices.length > 0 ? (
        <div className="composer-attachments" data-testid="composer-file-notices">
          {composerFileNotices.map(notice => (
            <p
              key={notice.id}
              className={
                notice.refused ? 'composer-attachment-error' : 'composer-attachment-notice'
              }
              role={notice.refused ? 'alert' : 'status'}
            >
              {notice.text}
            </p>
          ))}
        </div>
      ) : null}
      {agentError ? (
        <div className="composer-footer">
          {failedAgentSend?.kind === 'waking' ? (
            <div className="composer-error" role="status" data-testid="waking-state">
              <p className="error-text">
                Agent is waking up — this usually takes under a minute. Your message was not
                delivered yet.
              </p>
              <div className="action-row">
                <AntButton
                  onClick={onRetryFailedSend}
                  disabled={agentSending}
                  size="small"
                  type="text"
                >
                  Retry last send
                </AntButton>
              </div>
            </div>
          ) : (
            <div className="composer-error" role="alert">
              <p className="error-text">{agentError}</p>
              {failedAgentSend?.message ? (
                <details className="error-details">
                  <summary>Technical details</summary>
                  <pre>{failedAgentSend.message}</pre>
                </details>
              ) : null}
              <div className="action-row">
                {/* A message answered without its documents is never resent. */}
                {failedAgentSend && !failedAgentSend.answeredWithoutFiles && (
                  <AntButton
                    onClick={onRetryFailedSend}
                    disabled={agentSending}
                    size="small"
                    type="text"
                  >
                    Retry last send
                  </AntButton>
                )}
              </div>
            </div>
          )}
        </div>
      ) : null}
      {failedAgentSend ? (
        <div className="composer-footer">
          <div className="action-row">
            <AntButton
              onClick={() => onRecoverFailedSend(workspaceChatTabId)}
              disabled={agentSending}
              size="small"
              type="text"
            >
              {failedAgentSend.answeredWithoutFiles ? 'Recover files' : 'Recover input'}
            </AntButton>
            <AntButton
              onClick={onDiscardFailedSend}
              disabled={agentSending}
              size="small"
              type="text"
            >
              Discard failed input
            </AntButton>
          </div>
        </div>
      ) : null}

      {previewAttachment && (
        <AnnotationCanvas
          attachment={previewAttachment}
          onSave={handleAnnotatedImageSave}
          onClose={() => setPreviewAttachmentId(null)}
        />
      )}
      {agentFilesModalOpen && selectedAgentContext ? (
        <ComposerAgentFilesModal
          contextId={selectedAgentContext}
          onAdd={onAddComposerReferenceAttachments}
          onClose={() => setAgentFilesModalOpen(false)}
        />
      ) : null}
      <span
        className="visually-hidden"
        aria-live="polite"
        data-testid="composer-suggestion-announcement"
      >
        {suggestionAnnouncement ? (
          <span key={suggestionAnnouncement.id}>{suggestionAnnouncement.text}</span>
        ) : null}
      </span>
      {globalFilesModalOpen ? (
        <ComposerGlobalFilesModal
          attachedIds={composerReferenceAttachments
            .filter(attachment => attachment.type === 'global_file')
            .map(attachment => attachment.id)}
          onAdd={onAddComposerReferenceAttachments}
          onClose={() => setGlobalFilesModalOpen(false)}
        />
      ) : null}
    </div>
  )
}

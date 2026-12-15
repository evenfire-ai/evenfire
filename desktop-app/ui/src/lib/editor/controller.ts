import type { EditorCandidateInput, EditorReadInput } from '../../../../src/gfs/editorAuthority'
import type { EditorReadResult, EditorResolveResult } from '../../../../src/gfs/editorOutcome'
import { MAX_EDITOR_BYTES, isEditorSupportedName } from '../../../../src/gfs/editorPolicy'
import type {
  DocumentEditorEntry,
  EditorAttachmentClaim,
  EditorDocumentOwner,
} from './documentOwner'
import type { EditorEntry } from './registry.types'

/** Typed preload boundary; Main independently checks the captured workspace and authority. */
type EditorBridge = {
  editorResolve(input: EditorCandidateInput): Promise<EditorResolveResult>
  editorRead(input: EditorReadInput): Promise<EditorReadResult>
}
type EditRequest = {
  uri: string
  /** Current only for this provisional navigation; not retained as read authority. */
  isIntentCurrent(): boolean
  /** Supplied by the actual access owner, never inferred from a candidate response. */
  canRead(): boolean
  canExpose(): boolean
  captureDisplayFence?: () => { current: () => boolean; release: () => boolean | void }
  sourceReplacementCloseFence?: () => number | null
  onChange?(): void
}
type EditResult =
  | {
      kind: 'admitted'
      entry: EditorEntry<DocumentEditorEntry>
      created: boolean
      claim: EditorAttachmentClaim
      resource: Extract<EditorResolveResult, { kind: 'resolved' }>['resource']
    }
  | { kind: 'obsolete' | 'expired' | 'ineligible' }
  | { kind: 'failure'; reason: string }

function canonicalResourceId(value: string): string | null {
  if (
    !/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(value)
  )
    return null
  const hex = value.replace(/-/g, '').toLowerCase()
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Unwired document-owned orchestration; it does not implement navigation or access authority. */
export class EditorCandidateController {
  constructor(
    private readonly owner: EditorDocumentOwner,
    private readonly bridge: EditorBridge = window.clerum.gfs
  ) {}

  async edit(request: EditRequest): Promise<EditResult> {
    const captured = this.owner.getWorkspace()
    if (!captured) return { kind: 'obsolete' }
    const readFence = this.owner.capture().readFence
    const candidate = captured.registry.begin()
    if (!candidate) return { kind: 'obsolete' }
    const workspace = captured.workspace.identity
    const deadline = performance.now() + 60_000
    const wallCutoffMs = Date.now() + 60_000
    const currentBase = () => {
      const readable = request.canRead()
      // Recheck intent after the access callback, which can synchronously change navigation.
      const intent = request.isIntentCurrent()
      const live = this.owner.getWorkspace()
      return (
        intent &&
        readable &&
        live?.registry === captured.registry &&
        this.owner.capture().readFence === readFence &&
        performance.now() < deadline
      )
    }
    const current = () => currentBase() && captured.registry.isPending(candidate)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (!current()) return { kind: 'obsolete' }
      const remainingMs = Math.max(0, deadline - performance.now())
      let resolve: Promise<EditorResolveResult>
      try {
        resolve = this.bridge.editorResolve({
          workspace,
          requestId: crypto.randomUUID(),
          uri: request.uri,
          remainingMs,
          wallCutoffMs,
        })
      } catch {
        // A rejected local IPC invocation supplies no authoritative outcome.
        return { kind: 'failure', reason: 'inconclusive' }
      }
      const result = await Promise.race([
        resolve.catch((): EditorResolveResult => ({ kind: 'failure', reason: 'inconclusive' })),
        new Promise<EditorResolveResult>(done => {
          timer = setTimeout(
            () => done({ kind: 'expired' }),
            Math.max(0, deadline - performance.now())
          )
        }),
      ])
      if (performance.now() >= deadline || result.kind === 'expired') return { kind: 'expired' }
      if (!current()) return { kind: 'obsolete' }
      if (result.kind === 'failure') {
        if (result.reason === 'session_expired')
          this.owner.purgeReadEntries(workspace.workspaceIncarnation)
        return { kind: 'failure', reason: result.reason }
      }
      if (result.kind !== 'resolved') return { kind: 'obsolete' }
      const resource = result.resource
      const resourceId = canonicalResourceId(resource.resourceId)
      if (
        resource.kind !== 'file' ||
        !isEditorSupportedName(resource.name) ||
        (resource.bytes !== undefined &&
          (!Number.isSafeInteger(resource.bytes) ||
            resource.bytes < 0 ||
            resource.bytes > MAX_EDITOR_BYTES)) ||
        !resource.drive ||
        resource.drive !== resource.drive.trim() ||
        resource.drive.includes('/') ||
        !resourceId
      )
        return { kind: 'ineligible' }
      const key = { drive: resource.drive, resourceId }
      if (!captured.registry.resolveCandidate(candidate, key) || !current())
        return { kind: 'obsolete' }
      const uri = `gfs://${key.drive}/${key.resourceId.replace(/-/g, '')}`
      let entry: EditorEntry<DocumentEditorEntry> | null = null
      const admitted = this.owner.admitProvisionalReadEntry(
        workspace.workspaceIncarnation,
        candidate,
        key,
        current,
        {
          entryName: resource.name,
          isCurrent: () => this.owner.getWorkspace()?.registry === captured.registry,
          canRead: request.canRead,
          canExpose: request.canExpose,
          captureDisplayFence: request.captureDisplayFence,
          sourceReplacementCloseFence: request.sourceReplacementCloseFence,
          accepts: value =>
            value.resource.drive === key.drive &&
            canonicalResourceId(value.resource.resourceId) === key.resourceId,
          onSessionExpired: () => {
            this.owner.purgeReadEntries(workspace.workspaceIncarnation)
          },
          onChange: request.onChange,
          read: budget => {
            if (!entry) return Promise.resolve({ kind: 'no_launch' })
            return this.bridge.editorRead({
              workspace,
              entryIncarnation: entry.id,
              requestId: crypto.randomUUID(),
              drive: key.drive,
              resourceId: key.resourceId,
              uri,
              ...budget,
            })
          },
        }
      )
      if (admitted.kind !== 'admitted') return admitted
      if (!admitted.claim) throw new Error('missing editor attachment claim')
      entry = admitted.entry
      if (!currentBase() || !captured.registry.isLive(entry)) {
        this.owner.releaseAttachmentClaim(admitted.claim)
        return { kind: 'obsolete' }
      }
      return { ...admitted, claim: admitted.claim, resource }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      captured.registry.cancel(candidate)
    }
  }
}

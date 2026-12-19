import type { FileReferenceV1 } from '@clerum/gfs-interaction-policy'
import type { FileReferenceResolution } from '../agent/fileReferenceResolver'
import type { ArtifactSecretEntry } from '../artifacts/artifactRedaction'
import { attachmentSaveName } from '../core/attachments/attachmentSave'
import type { Attachment } from '../core/types'
import { logger } from '../logger'
import { inspectImage, validateImage } from '../visualInput/imageValidation'
import { VisualInputError } from '../visualInput/policy'
import type { MemoryReservation } from '../visualInput/policy'
import type {
  InternalToolCallContext,
  InternalToolDefinition,
  InternalToolExecutionOptions,
  InternalToolResult,
} from '../workflow/types'
import { GfscHttpError } from './gfsClient'
import { GfsDownloadError } from './gfsContentDownload'
import type { GfsDownloadOptions, GfsDownloadResult } from './gfsContentDownload'
import { type GfsMetadataSnapshot, normalizeRid } from './gfsContentRead'
import {
  enterGfsDownloadTransfer,
  exitGfsDownloadTransfer,
  recordGfsDownloadAdmission,
  recordGfsDownloadTransfer,
} from './gfsDownloadMetrics'
import { GfsDownloadStore, GfsDownloadStoreError } from './gfsDownloadStore'
import { GFS_FILE_LIMITS } from './gfsFilePolicy'
import {
  GFS_LOCAL_PROCESSING_GUIDANCE,
  type GfsFileContent,
  type GfsReadOptions,
} from './gfsReadTypes'
import { gfsStoreSpaceGuidance } from './gfsSpaceGuidance'
import { withGfsWebLinks } from './gfsWebLinks'
import { decodeTextContent } from './textContent'
import { readWorkspaceFileForUpload } from './workspaceUpload'

/**
 * Agent gfs READ tools (spec community.md §Operator surfaces, plan P3-S04).
 * clerum__gfs_list/read/stat/resolve let an agent browse and read the Global
 * File System through gfsc, using its dedicated aud=gfs-controller token. P3 is
 * READ-ONLY — write (clerum__gfs_write) lands in P4. Every result carries the
 * stable `gfsUri` so links survive rename/move.
 */

/**
 * Per-call bounds from the tool call that issues the request. `signal` cancels
 * the request and any 429 retry sleep; `deadlineMs` (epoch ms) is when the
 * calling tool's budget ends, so a retry never sleeps past it.
 */
export interface GfscCallOptions {
  signal?: AbortSignal
  deadlineMs?: number
}

/** The gfsc read surface, injected so the tools are unit-tested without gfsc. */
export interface GfscReadClient {
  accessible(args: { drive: string; cursor?: string }, call?: GfscCallOptions): Promise<unknown>
  list(
    args: { drive: string; resourceId: string; cursor?: string },
    call?: GfscCallOptions
  ): Promise<unknown>
  read(
    args: { drive: string; resourceId: string },
    options?: GfsReadOptions
  ): Promise<GfsFileContent>
  readMetadata?(
    args: { drive: string; resourceId: string },
    options: {
      signal?: AbortSignal
      timeoutMs?: number
      deadlineMs?: number
      expectedVersion?: number
    }
  ): Promise<GfsMetadataSnapshot>
  download?(
    args: { drive: string; resourceId: string },
    options: GfsDownloadOptions
  ): Promise<GfsDownloadResult>
  stat(args: { drive: string; resourceId: string }, call?: GfscCallOptions): Promise<unknown>
  resolve(args: { uri: string }, call?: GfscCallOptions): Promise<unknown>
}

/** Turns a tool call's execution context into the client's per-call bounds. */
function callOptions(context?: InternalToolCallContext): GfscCallOptions {
  return {
    signal: context?.signal,
    deadlineMs: context?.timeoutMs === undefined ? undefined : Date.now() + context.timeoutMs,
  }
}

function ok(content: unknown): InternalToolResult {
  return { success: true, content: typeof content === 'string' ? content : JSON.stringify(content) }
}

/**
 * Tools whose results carry no `webLink`. A listing returns up to a thousand
 * entries and each link adds about 80 bytes against the tool-output budget;
 * when the model needs one entry's link, clerum__gfs_stat gives it. The
 * EvenDrive link instruction (gfsLinkInstruction in turnContext.ts) names
 * these tools in its own text, so a change here must change that sentence too.
 */
export const GFS_TOOLS_WITHOUT_WEB_LINKS: ReadonlySet<string> = new Set([
  'clerum__gfs_accessible',
  'clerum__gfs_list',
])

/**
 * Every GFS tool a registry can hold, so a caller can ask whether a turn has
 * any of them with cheap lookups instead of listing every tool's schema.
 */
export const GFS_TOOL_NAMES: readonly string[] = [
  'clerum__gfs_accessible',
  'clerum__gfs_list',
  'clerum__gfs_read',
  'clerum__gfs_stat',
  'clerum__gfs_resolve',
  'clerum__gfs_download',
  'clerum__gfs_write',
  'clerum__gfs_create_file',
  'clerum__gfs_create_folder',
  'clerum__gfs_rename',
  'clerum__gfs_save_attachment',
  'clerum__gfs_copy',
  'clerum__gfs_create_file_from_workspace',
  'clerum__gfs_write_from_workspace',
]

/** Where EvenDrive web links point; absent or null means no links. */
export interface GfsWebLinkOptions {
  webLinkBase?: string | null
}

type LinkViews = (content: unknown) => unknown

function webLinksFor(toolName: string, base: string | null | undefined): LinkViews {
  if (GFS_TOOLS_WITHOUT_WEB_LINKS.has(toolName)) return content => content
  return content => withGfsWebLinks(content, base)
}

// Read failures get the same redaction floor as mutations (see mutationFail):
// only gfsc's HTTP status and a coarse public category may reach the model —
// never the response body, which could carry paths or server internals.
// A store space refusal keeps its fixed envelope as the first line and adds the
// fixed guidance for its code as a second line; gfsFilePreparation accepts that
// exact second line and nothing else. Every other store code, including
// `volume_unmeasurable`, is the bare envelope.
function fail(error: unknown): InternalToolResult {
  if (error instanceof VisualInputError) return { success: false, error: error.message }
  if (error instanceof GfsDownloadStoreError) {
    const guidance = gfsStoreSpaceGuidance(error.code)
    return {
      success: false,
      error: guidance === undefined ? error.message : `${error.message}\n${guidance}`,
    }
  }
  if (error instanceof GfsDownloadError) return { success: false, error: error.message }
  return redactedFail('GFS read failed', error)
}

function versionConflict(error: unknown): boolean {
  return (
    (error instanceof VisualInputError && error.code === 'version_conflict') ||
    (error instanceof GfsDownloadError && error.code === 'version_conflict')
  )
}

function fileReference(file: GfsFileContent, reason: string, link: LinkViews): InternalToolResult {
  return ok(
    link({
      resource: file.source,
      sizeBytes: file.bytes.byteLength,
      delivery: 'reference_only',
      reason,
    })
  )
}

function isSvgText(text: string): boolean {
  let remaining = text.trimStart()
  // Scan each prefix once; do not use a repeated, backtracking XML regex on
  // untrusted file content. This is format recognition, never XML execution.
  for (;;) {
    const end = remaining.startsWith('<?')
      ? remaining.indexOf('?>', 2)
      : remaining.startsWith('<!--')
        ? remaining.indexOf('-->', 4)
        : -1
    if (end < 0) break
    const suffixLength = remaining.startsWith('<?') ? 2 : 3
    remaining = remaining.slice(end + suffixLength).trimStart()
  }
  return /^<svg[\s>/]/i.test(remaining) || /^<!DOCTYPE\s+svg[\s>]/i.test(remaining)
}
// Locally-authored argument-validation messages carry no server data and must
// reach the model verbatim so the agent can correct its call.
function invalidArgs(message: string): InternalToolResult {
  return { success: false, error: message }
}

function workspaceFileUsage(visualDelivery: 'included' | 'not_included', visualReason?: string) {
  return {
    pathSemantics: 'relative-to-caller-workspace',
    nextTool: 'shell_exec_when_local_processing_is_needed',
    visualDelivery,
    ...(visualReason === undefined ? {} : { visualReason }),
    approval: 'user-approval-required',
    writeOutputsTo: 'outputs/',
    processLocally: true,
    boundedOutputOnly: true,
    wholeFileToContextAllowed: false,
    processingInstructions: GFS_LOCAL_PROCESSING_GUIDANCE,
  }
}

function workspaceFileWithoutImage(
  receipt: GfsDownloadResult,
  reason: string,
  link: LinkViews
): InternalToolResult {
  return ok(
    link({
      delivery: 'workspace_file',
      ...receipt,
      visualDelivery: 'not_included',
      visualReason: reason,
      usage: workspaceFileUsage('not_included', reason),
    })
  )
}

async function projectManagedImage(
  receipt: GfsDownloadResult,
  downloadStore: GfsDownloadStore,
  callerIdentity: string,
  options: InternalToolExecutionOptions | undefined,
  link: LinkViews,
  knownBytes?: Buffer
): Promise<InternalToolResult> {
  let readReservation: MemoryReservation | undefined
  try {
    let bytes = knownBytes
    const prefix =
      bytes?.subarray(0, 16) ??
      (await downloadStore.readManagedFilePrefix(receipt.path, callerIdentity))
    const hasImageMagic =
      prefix.length >= 3 &&
      ((prefix[0] === 0x89 && prefix[1] === 0x50 && prefix[2] === 0x4e) ||
        (prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff))
    if (!hasImageMagic) return workspaceFileWithoutImage(receipt, 'not_image', link)
    const visualInput = options?.visualInput
    if (!visualInput)
      return workspaceFileWithoutImage(receipt, 'image_input_unavailable_in_this_execution', link)
    const capability = await visualInput.resolveCapability(options?.signal)
    if (options?.signal?.aborted) throw new VisualInputError('cancelled')
    if (capability.status !== 'supported')
      return workspaceFileWithoutImage(receipt, `model_image_input_${capability.status}`, link)
    const profile = capability.deliveryLimits
    if (!profile)
      return workspaceFileWithoutImage(receipt, 'provider_visual_profile_unavailable', link)
    if (
      (profile.maxImageBytes !== undefined && receipt.sizeBytes > profile.maxImageBytes) ||
      (profile.maxImageEncodedBytes !== undefined &&
        4 * Math.ceil(receipt.sizeBytes / 3) > profile.maxImageEncodedBytes)
    )
      return workspaceFileWithoutImage(receipt, 'provider_visual_limit_exceeded', link)
    if (bytes === undefined) {
      if (receipt.sizeBytes > visualInput.budget.remainingReadBytes)
        throw new VisualInputError('limit_exceeded')
      // Reserve before the physical read. Inline classification bytes already
      // carry their read reservation and are not charged twice.
      readReservation = visualInput.budget.reserve(receipt.sizeBytes)
      visualInput.budget.consumeRead(receipt.sizeBytes)
      bytes = await downloadStore.readManagedFile(receipt.path, callerIdentity)
    }
    if (options?.signal?.aborted) throw new VisualInputError('cancelled')
    const limits = {
      maxFileBytes: profile.maxImageBytes ?? GFS_FILE_LIMITS.maxFileBytes,
      maxDimension: profile.maxDimension,
      maxPixels: profile.maxPixels,
    }
    const image = inspectImage(bytes, limits)
    if (!image) return workspaceFileWithoutImage(receipt, 'not_image', link)
    if (
      (profile.maxDimension !== undefined &&
        (image.width > profile.maxDimension || image.height > profile.maxDimension)) ||
      (profile.maxPixels !== undefined && image.width * image.height > profile.maxPixels)
    )
      return workspaceFileWithoutImage(receipt, 'provider_visual_limit_exceeded', link)
    await validateImage(bytes, image, {
      signal: options?.signal,
      budget: visualInput.budget,
      limits,
    })
    if (options?.signal?.aborted) throw new VisualInputError('cancelled')
    const dataBase64 = visualInput.budget.encodeImage(bytes)
    return {
      success: true,
      content: JSON.stringify(
        link({
          delivery: 'workspace_file',
          ...receipt,
          visualDelivery: 'included',
          usage: workspaceFileUsage('included'),
        })
      ),
      images: [{ ...image, source: receipt.source, sizeBytes: receipt.sizeBytes, dataBase64 }],
    }
  } catch (error) {
    if (error instanceof VisualInputError && error.code !== 'cancelled')
      return workspaceFileWithoutImage(
        receipt,
        error.code === 'limit_exceeded' ? 'local_visual_resources_exceeded' : error.code,
        link
      )
    throw error
  } finally {
    readReservation?.release()
  }
}

const driveResourceParams = {
  type: 'object',
  required: ['drive', 'resourceId'],
  properties: {
    drive: { type: 'string', description: 'gfs drive name (e.g. "main").' },
    resourceId: {
      type: 'string',
      description:
        'The resourceId returned by GFS discovery (32-hex rid or UUID). A filename, path, or UUID embedded in a filename is not the resourceId. For a human path, find the accessible folder and list its children first.',
    },
  },
} as const

const DOWNLOAD_RESOURCE_ID_PATTERN =
  '^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$'
const DOWNLOAD_RESOURCE_ID = new RegExp(DOWNLOAD_RESOURCE_ID_PATTERN)
const downloadDriveResourceParams = {
  ...driveResourceParams,
  properties: {
    ...driveResourceParams.properties,
    resourceId: {
      ...driveResourceParams.properties.resourceId,
      pattern: DOWNLOAD_RESOURCE_ID_PATTERN,
    },
  },
} as const

function downloadTargetError(args: Record<string, unknown>): string | null {
  if (typeof args.drive !== 'string' || args.drive.length === 0)
    return 'drive must be the non-empty GFS drive name returned by discovery.'
  if (typeof args.resourceId !== 'string' || !DOWNLOAD_RESOURCE_ID.test(args.resourceId))
    return 'resourceId must be the observed 32-hex or dashed UUID from clerum__gfs_accessible/clerum__gfs_list; filenames, paths, and gfs:// URIs are not resource IDs.'
  return null
}

/**
 * #666 — the version a file reference of the turn's message pins, and the
 * version gfsc reported instead when the reference was stale.
 */
export interface ReferencedFilePin {
  version: number
  currentVersion?: number
  /** Producer-classified payload size; retained without filename inference. */
  byteLength?: FileReferenceV1['byteLength']
  /** Producer byte classification: text, image, or binary. */
  reader?: FileReferenceV1['reader']
  /** Producer-declared visual candidacy, not a provider-capability claim. */
  modelImageInput?: FileReferenceV1['modelImageInput']
}

/** Pins keyed by `${drive}/${rid}`, with the rid normalized as gfsc names it. */
export type ReferencedFilePins = ReadonlyMap<string, ReferencedFilePin>

function referencedFileKey(drive: unknown, resourceId: unknown): string | null {
  const rid = normalizeRid(resourceId)
  return typeof drive === 'string' && rid ? `${drive}/${rid}` : null
}

/** The pins of every GFS reference the message carried, whatever its availability. */
export function referencedFilePins(
  resolutions: readonly FileReferenceResolution[] | undefined
): ReferencedFilePins {
  const pins = new Map<string, ReferencedFilePin>()
  for (const { availability, reference, resolvedVersion } of resolutions ?? []) {
    const source = reference.source
    if (source.kind !== 'gfs') continue
    const key = referencedFileKey(source.drive, source.resourceId)
    if (!key) throw new Error('A resolved GFS file reference must carry a 32-hex resourceId')
    pins.set(key, {
      version: source.version,
      byteLength: reference.byteLength,
      reader: reference.reader,
      modelImageInput: reference.modelImageInput,
      ...(availability === 'stale' && resolvedVersion !== undefined
        ? { currentVersion: resolvedVersion }
        : {}),
    })
  }
  return pins
}

function pinnedVersionMessage(pin: ReferencedFilePin): string {
  const base = `This file is referenced in the current message at version ${pin.version}. Omit expectedVersion or pass ${pin.version}`
  return pin.currentVersion === undefined
    ? `${base}.`
    : `${base}, or pass its current_version ${pin.currentVersion} to read the current file.`
}

/**
 * #666 — stat, resolve and list report the live resource, which can be newer
 * than the version a referenced file is pinned to for clerum__gfs_read.
 */
const LIVE_RESOURCE_NOTE =
  'Reports the live resource; a file referenced in the current message is read at its listed version, or at its current_version once the reference is stale.'

export interface GfsReadToolOptions {
  /** Files the turn's message referenced; an empty map when there is no message. */
  referencedFiles: ReferencedFilePins
  /** Host-owned durable store; task registries receive a caller-bound handle. */
  downloadStore?: GfsDownloadStore
  /** Trusted identity derived by the Host, never tool arguments. */
  callerIdentity?: string
  /** Caller workspace root derived by the Host, never tool arguments. */
  callerWorkspacePath?: string
  /** Trusted task lifetime identity; never accepted from model arguments. */
  retentionOwnerId?: string
  /** Where EvenDrive web links point; absent or null means no links. */
  webLinkBase?: string | null
}

/** The five read tools, bound to a gfsc client. */
export function buildGfsReadTools(
  client: GfscReadClient,
  {
    referencedFiles,
    downloadStore,
    callerIdentity,
    callerWorkspacePath,
    retentionOwnerId,
    webLinkBase,
  }: GfsReadToolOptions
): InternalToolDefinition[] {
  const linkAccessible = webLinksFor('clerum__gfs_accessible', webLinkBase)
  const linkList = webLinksFor('clerum__gfs_list', webLinkBase)
  const linkRead = webLinksFor('clerum__gfs_read', webLinkBase)
  const linkStat = webLinksFor('clerum__gfs_stat', webLinkBase)
  const linkResolve = webLinksFor('clerum__gfs_resolve', webLinkBase)
  const linkDownload = webLinksFor('clerum__gfs_download', webLinkBase)
  const canDownload = Boolean(
    downloadStore && client.download && callerIdentity && callerWorkspacePath && retentionOwnerId
  )
  const transferToWorkspace = async (
    target: { drive: string; resourceId: string },
    expectedVersion: number | undefined,
    context?: InternalToolExecutionOptions
  ): Promise<GfsDownloadResult> => {
    if (
      !downloadStore ||
      !client.download ||
      !callerIdentity ||
      !callerWorkspacePath ||
      !retentionOwnerId
    )
      throw new GfsDownloadStoreError('workspace_unavailable')
    const transferStartedAt = Date.now()
    enterGfsDownloadTransfer()
    try {
      const receipt = await client.download(target, {
        store: downloadStore,
        callerIdentity,
        callerWorkspacePath,
        retentionOwnerId,
        ...callOptions(context),
        timeoutMs: context?.timeoutMs,
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
      })
      recordGfsDownloadTransfer('success', (Date.now() - transferStartedAt) / 1000)
      return receipt
    } catch (error) {
      recordGfsDownloadTransfer('failure', (Date.now() - transferStartedAt) / 1000)
      throw error
    } finally {
      exitGfsDownloadTransfer()
    }
  }
  const downloadToWorkspace = async (
    target: { drive: string; resourceId: string },
    expectedVersion: number | undefined,
    link: LinkViews,
    context?: InternalToolExecutionOptions
  ): Promise<InternalToolResult> => {
    const receipt = await transferToWorkspace(target, expectedVersion, context)
    return ok(
      link({
        delivery: 'workspace_file',
        ...receipt,
        usage: workspaceFileUsage('not_included'),
      })
    )
  }
  const tools: InternalToolDefinition[] = [
    {
      name: 'clerum__gfs_accessible',
      description:
        'List directly accessible GFS resources, including effective permissions and stable gfsUri links. A directory with coversDescendants grants access to its children; discover those children with clerum__gfs_list before reading or downloading a named file.',
      parameters: {
        type: 'object',
        required: ['drive'],
        properties: {
          drive: { type: 'string', description: 'gfs drive name (e.g. "main").' },
          cursor: { type: 'string', description: 'Opaque pagination cursor.' },
        },
      },
      execute: async (
        args: Record<string, unknown>,
        _outputDir: string,
        context?: InternalToolCallContext
      ): Promise<InternalToolResult> => {
        try {
          return ok(
            linkAccessible(
              await client.accessible(
                args as { drive: string; cursor?: string },
                callOptions(context)
              )
            )
          )
        } catch (err) {
          return fail(err)
        }
      },
    },
    {
      name: 'clerum__gfs_list',
      description: `List the children of a gfs directory. Returns entries with their gfsUri. ${LIVE_RESOURCE_NOTE}`,
      parameters: {
        type: 'object',
        required: ['drive', 'resourceId'],
        properties: {
          ...driveResourceParams.properties,
          cursor: { type: 'string', description: 'Opaque pagination cursor.' },
        },
      },
      execute: async (
        args: Record<string, unknown>,
        _outputDir: string,
        context?: InternalToolCallContext
      ): Promise<InternalToolResult> => {
        try {
          return ok(
            linkList(
              await client.list(
                args as { drive: string; resourceId: string; cursor?: string },
                callOptions(context)
              )
            )
          )
        } catch (err) {
          return fail(err)
        }
      },
    },
    {
      name: 'clerum__gfs_read',
      description:
        'Read a GFS file by drive + resourceId. Returns bounded UTF-8 text inline; larger admitted sources are delivered as governed workspace files, and a valid JPEG/PNG may additionally become visual input after its workspace receipt is preserved. ' +
        'The Host reads a referenced_file from the turn context at the version the reference names; pass expectedVersion only to read the current_version of a stale reference. If the file changed since it was referenced, the result has availability "stale" and no content.',
      parameters: {
        ...driveResourceParams,
        properties: {
          ...driveResourceParams.properties,
          expectedVersion: {
            type: 'integer',
            minimum: 0,
            description:
              'Read only this version of the file. For a referenced_file, only its version or, when stale, its current_version is accepted.',
          },
        },
      },
      execute: async (
        args: Record<string, unknown>,
        _outputDir: string,
        options?: InternalToolExecutionOptions
      ): Promise<InternalToolResult> => {
        const { expectedVersion: requestedVersion, ...target } = args
        if (requestedVersion !== undefined && !isValidIfMatch(requestedVersion))
          return invalidArgs('expectedVersion must be a non-negative integer.')
        // #666 — a file the message referenced is read at the referenced
        // version, or at the current version gfsc reported for a stale one.
        const key = referencedFileKey(target.drive, target.resourceId)
        const pin = key === null ? undefined : referencedFiles.get(key)
        let expectedVersion = requestedVersion
        if (pin) {
          if (requestedVersion === undefined) expectedVersion = pin.version
          else if (requestedVersion !== pin.version && requestedVersion !== pin.currentVersion)
            return invalidArgs(pinnedVersionMessage(pin))
        }
        let file: GfsFileContent | undefined
        let snapshot: GfsMetadataSnapshot | undefined
        try {
          if (client.readMetadata) {
            const metadata = await client.readMetadata(
              target as { drive: string; resourceId: string },
              {
                ...callOptions(options),
                timeoutMs: options?.timeoutMs,
                ...(expectedVersion === undefined ? {} : { expectedVersion }),
              }
            )
            snapshot = metadata
            if (metadata.size > GFS_FILE_LIMITS.inlineTextBytes) {
              if (canDownload) {
                recordGfsDownloadAdmission('workspace_attempt')
                const receipt = await transferToWorkspace(
                  target as { drive: string; resourceId: string },
                  metadata.source.version,
                  options
                )
                return await projectManagedImage(
                  receipt,
                  downloadStore!,
                  callerIdentity!,
                  options,
                  linkRead
                )
              } else {
                recordGfsDownloadAdmission('workspace_unavailable')
                expectedVersion ??= metadata.source.version
                return ok(
                  linkRead({
                    availability: 'workspace_delivery_unavailable',
                    resource: metadata.source,
                    sizeBytes: metadata.size,
                    inlineTextBytes: GFS_FILE_LIMITS.inlineTextBytes,
                    reason: 'workspace_delivery_is_required_for_this_file_size',
                  })
                )
              }
            }
          }
          recordGfsDownloadAdmission('inline_attempt')
          if (expectedVersion === undefined && snapshot?.source.version !== undefined)
            expectedVersion = snapshot.source.version
          file = await client.read(target as { drive: string; resourceId: string }, {
            ...callOptions(options),
            timeoutMs: options?.timeoutMs,
            budget: options?.readBudget ?? options?.visualInput?.budget,
            ...(snapshot === undefined ? {} : { metadataSnapshot: snapshot }),
            ...((snapshot?.source.version ?? expectedVersion) === undefined
              ? {}
              : { expectedVersion: snapshot?.source.version ?? expectedVersion }),
          })
          if (options?.signal?.aborted) throw new VisualInputError('cancelled')
          const image = inspectImage(file.bytes, { maxFileBytes: GFS_FILE_LIMITS.maxFileBytes })
          if (image) {
            if (canDownload) {
              recordGfsDownloadAdmission('workspace_attempt')
              const receipt = await transferToWorkspace(
                target as { drive: string; resourceId: string },
                file.source.version,
                options
              )
              return await projectManagedImage(
                receipt,
                downloadStore!,
                callerIdentity!,
                options,
                linkRead,
                file.bytes
              )
            }
            const visualInput = options?.visualInput
            if (!visualInput)
              return fileReference(file, 'image_input_unavailable_in_this_execution', linkRead)
            const capability = await visualInput.resolveCapability(options?.signal)
            if (options?.signal?.aborted) throw new VisualInputError('cancelled')
            if (capability.status !== 'supported')
              return fileReference(file, `model_image_input_${capability.status}`, linkRead)
            const profile = capability.deliveryLimits
            if (!profile)
              return fileReference(file, 'provider_visual_profile_unavailable', linkRead)
            if (
              profile.maxImageEncodedBytes !== undefined &&
              4 * Math.ceil(file.bytes.byteLength / 3) > profile.maxImageEncodedBytes
            )
              return fileReference(file, 'provider_visual_limit_exceeded', linkRead)
            await validateImage(file.bytes, image, {
              signal: options?.signal,
              budget: visualInput.budget,
              limits: {
                maxFileBytes: profile.maxImageBytes ?? GFS_FILE_LIMITS.maxFileBytes,
                maxDimension: profile.maxDimension,
                maxPixels: profile.maxPixels,
              },
            })
            if (options?.signal?.aborted) throw new VisualInputError('cancelled')
            const dataBase64 = visualInput.budget.encodeImage(file.bytes)
            return {
              success: true,
              content: JSON.stringify(
                linkRead({
                  resource: file.source,
                  mimeType: image.mimeType,
                  width: image.width,
                  height: image.height,
                  sizeBytes: file.bytes.byteLength,
                  delivery: 'image_input',
                })
              ),
              images: [
                { ...image, source: file.source, sizeBytes: file.bytes.byteLength, dataBase64 },
              ],
            }
          }
          // Inline text is bounded by the generic GFS policy; larger sources were
          // routed to the workspace before this in-memory read.
          const text = decodeTextContent(file.bytes)
          if (text === null || isSvgText(text)) {
            if (canDownload) {
              recordGfsDownloadAdmission('workspace_attempt')
              return await downloadToWorkspace(
                target as { drive: string; resourceId: string },
                file.source.version,
                linkRead,
                options
              )
            }
            return fileReference(
              file,
              text === null ? 'unsupported_binary_format' : 'svg_visual_input_not_supported',
              linkRead
            )
          }
          // The file's own bytes go back verbatim: a gfsUri written inside the
          // user's file is content, not a gfsc view to annotate.
          return ok(text)
        } catch (err) {
          if (
            snapshot === undefined &&
            err instanceof VisualInputError &&
            err.code === 'limit_exceeded'
          )
            recordGfsDownloadAdmission('limit_exceeded')
          // #666 — with an expected version, a version conflict is an answer about
          // the reference, not a read failure.
          if (expectedVersion !== undefined && versionConflict(err))
            return ok({
              availability: 'stale',
              drive: target.drive,
              resourceId: target.resourceId,
              expectedVersion,
            })
          return fail(err)
        } finally {
          file?.reservation.release()
        }
      },
    },
    {
      name: 'clerum__gfs_stat',
      description: `Stat a gfs resource (name, kind, version, bytes, gfsUri). ${LIVE_RESOURCE_NOTE}`,
      parameters: driveResourceParams,
      execute: async (
        args: Record<string, unknown>,
        _outputDir: string,
        context?: InternalToolCallContext
      ): Promise<InternalToolResult> => {
        try {
          return ok(
            linkStat(
              await client.stat(args as { drive: string; resourceId: string }, callOptions(context))
            )
          )
        } catch (err) {
          return fail(err)
        }
      },
    },
    {
      name: 'clerum__gfs_resolve',
      description: `Resolve a gfs:// URI to its current resource + canonical path. ${LIVE_RESOURCE_NOTE}`,
      parameters: {
        type: 'object',
        required: ['uri'],
        properties: { uri: { type: 'string', description: 'A gfs:// URI.' } },
      },
      execute: async (
        args: Record<string, unknown>,
        _outputDir: string,
        context?: InternalToolCallContext
      ): Promise<InternalToolResult> => {
        try {
          return ok(
            linkResolve(await client.resolve(args as { uri: string }, callOptions(context)))
          )
        } catch (err) {
          return fail(err)
        }
      },
    },
  ]
  if (canDownload) {
    tools.push({
      name: 'clerum__gfs_download',
      description:
        'Download a GFS file to this caller workspace without putting its contents in model context. Returns source metadata, SHA-256, exact size, version, expiry, and a relative workspace path for approved local processing.',
      parameters: {
        ...downloadDriveResourceParams,
        properties: {
          ...downloadDriveResourceParams.properties,
          expectedVersion: {
            type: 'integer',
            minimum: 0,
            description: 'Download only this version of the file.',
          },
        },
      },
      execute: async (args, _outputDir, options): Promise<InternalToolResult> => {
        const inputError = downloadTargetError(args)
        if (inputError) return invalidArgs(inputError)
        const { expectedVersion: requestedVersion, ...target } = args
        if (requestedVersion !== undefined && !isValidIfMatch(requestedVersion))
          return invalidArgs('expectedVersion must be a non-negative integer.')
        const key = referencedFileKey(target.drive, target.resourceId)
        const pin = key === null ? undefined : referencedFiles.get(key)
        let expectedVersion = requestedVersion
        if (pin) {
          if (requestedVersion === undefined) expectedVersion = pin.version
          else if (requestedVersion !== pin.version && requestedVersion !== pin.currentVersion)
            return invalidArgs(pinnedVersionMessage(pin))
        }
        try {
          return await downloadToWorkspace(
            target as { drive: string; resourceId: string },
            expectedVersion as number | undefined,
            linkDownload,
            options
          )
        } catch (error) {
          // Traces omit tool arguments; retain only public target identifiers
          // and a bounded failure category, never GFSC bodies or raw errors.
          const drive =
            typeof target.drive === 'string' &&
            target.drive.length > 0 &&
            target.drive.length <= 64 &&
            !/[^a-z0-9_-]/.test(target.drive)
              ? target.drive
              : undefined
          const resourceId = normalizeRid(target.resourceId)
          const status =
            error instanceof GfscHttpError
              ? error.status
              : error instanceof Error
                ? Number(/^gfsc (\d{3}):/.exec(error.message)?.[1])
                : Number.NaN
          logger.warn(
            {
              component: 'GfsDownload',
              ...(drive === undefined ? {} : { drive }),
              ...(resourceId?.length === 32 ? { resourceId } : {}),
              ...(Number.isInteger(status) && status >= 100 && status <= 599
                ? { httpStatus: status }
                : {}),
              errorClass:
                error instanceof GfscHttpError
                  ? 'GfscHttpError'
                  : error instanceof GfsDownloadError
                    ? 'GfsDownloadError'
                    : error instanceof GfsDownloadStoreError
                      ? 'GfsDownloadStoreError'
                      : error instanceof VisualInputError
                        ? 'VisualInputError'
                        : error instanceof Error
                          ? 'Error'
                          : 'unknown',
            },
            'GFS workspace download failed'
          )
          if (expectedVersion !== undefined && versionConflict(error))
            return ok({ availability: 'stale', ...target, expectedVersion })
          return fail(error)
        }
      },
    })
  }
  return tools
}

/** The gfsc write surface (P4) — read + write. */
export interface GfscWriteClient extends GfscReadClient {
  write(
    args: {
      drive: string
      resourceId: string
      content: string
      ifMatch: number
    },
    call?: GfscCallOptions
  ): Promise<unknown>
  replaceFromBytes(
    args: { drive: string; resourceId: string; contentBase64: string; ifMatch: number },
    call?: GfscCallOptions
  ): Promise<unknown>
  createFile(
    args: {
      drive: string
      parentResourceId: string
      name: string
      content: string
    },
    call?: GfscCallOptions
  ): Promise<unknown>
  createFileFromBytes(
    args: { drive: string; parentResourceId: string; name: string; contentBase64: string },
    call?: GfscCallOptions
  ): Promise<unknown>
  createFolder(
    args: { drive: string; parentResourceId: string; name: string },
    call?: GfscCallOptions
  ): Promise<unknown>
  rename(
    args: {
      drive: string
      resourceId: string
      newName: string
      ifMatch: number
    },
    call?: GfscCallOptions
  ): Promise<unknown>
  copy(
    args: {
      drive: string
      sourceResourceId: string
      destinationParentId: string
      newName?: string
      ifMatch: number
    },
    call?: GfscCallOptions
  ): Promise<unknown>
}

// Preserve only GFSC's HTTP status and a coarse public category. The server
// keeps the detailed correlated evidence; paths, blob keys, SQL details and
// response bodies must not cross into the model-visible tool result. Keeping
// 403 distinguishable is required for immediate-revocation and isolation
// journeys, while still making every failure safe to display.
function redactedFail(label: string, error: unknown): InternalToolResult {
  const message = error instanceof Error ? error.message : String(error)
  const match = /\bgfsc\s+(\d{3})\b/i.exec(message)
  if (!match) return { success: false, error: label }
  const status = Number(match[1])
  const category =
    status === 400
      ? 'invalid_request'
      : status === 401
        ? 'unauthenticated'
        : status === 403
          ? 'forbidden'
          : status === 404
            ? 'not_found'
            : status === 409
              ? 'conflict'
              : status === 412
                ? 'precondition_failed'
                : status === 413
                  ? 'limit_exceeded'
                  : status === 429
                    ? 'rate_limited'
                    : status >= 500
                      ? 'unavailable'
                      : 'failed'
  // The retry hint comes from the typed error's parsed Retry-After header, an
  // integer, never from the response body.
  const hint =
    error instanceof GfscHttpError && error.status === 429 && error.retryAfterSeconds !== undefined
      ? `, retry after ${error.retryAfterSeconds}s`
      : ''
  return { success: false, error: `${label} (gfsc ${status}: ${category}${hint})` }
}

function mutationFail(error: unknown): InternalToolResult {
  return redactedFail('GFS mutation failed', error)
}

function isValidIfMatch(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

export const GFS_CREATE_FILE_FROM_WORKSPACE_TOOL = 'clerum__gfs_create_file_from_workspace'
export const GFS_WRITE_FROM_WORKSPACE_TOOL = 'clerum__gfs_write_from_workspace'

/**
 * What the upload tools need, all derived by the Host and never from tool
 * arguments. Without it they are not built: a workflow step, which has no
 * caller root, never gets them even when its recipe names them.
 */
export interface GfsWorkspaceUploadOptions {
  /** The caller root file_read and file_write use. */
  workspaceRoot: string
  /** The caller root its generated documents live under. */
  outputRoot: string
  /** The ConfigStore secrets text is redacted of before it leaves the Host. */
  secretEntriesProvider: () => ArtifactSecretEntry[]
}

export interface GfsWriteToolOptions extends GfsWebLinkOptions {
  upload?: GfsWorkspaceUploadOptions
}

function inlineWriteGuidance(uploadTool: string): string {
  return (
    ' For more than a few KB of text, write it to the workspace (file_write, in parts with append, one call per response) ' +
    `and publish it with ${uploadTool}; files that already exist in the workspace (generated documents, shell output) ` +
    `can be published directly with ${uploadTool}.`
  )
}

const UPLOAD_PATH_PARAM = {
  type: 'string',
  description:
    'Workspace-relative path of the file to upload, as file_write takes it. A generated document is `.clerum-outputs/<name>`, with the name its "File generated:" result shows.',
} as const

const UPLOAD_NOTE =
  'The content never passes through the model. Text is redacted of configured secrets before it is sent, and a binary file that holds one uncompressed is refused; the result reports the bytes and sha256 of what was sent and `redaction` (applied, scanned or skipped:binary). Admin-managed identity files and platform state cannot be uploaded.'

/**
 * Agent gfs WRITE tool (plan P4-S04). clerum__gfs_write replaces a file and
 * REQUIRES If-Match (the resource version) — agent writes are writer-routed
 * conditional writes (P4-S01); the mutation is audited server-side. Destructive
 * bits (delete) stay default-denied for agents.
 */
export function buildGfsWriteTools(
  client: GfscWriteClient,
  { webLinkBase, upload }: GfsWriteToolOptions = {}
): InternalToolDefinition[] {
  const linkWrite = webLinksFor('clerum__gfs_write', webLinkBase)
  const linkCreateFile = webLinksFor('clerum__gfs_create_file', webLinkBase)
  const linkCreateFolder = webLinksFor('clerum__gfs_create_folder', webLinkBase)
  const linkRename = webLinksFor('clerum__gfs_rename', webLinkBase)
  const tools: InternalToolDefinition[] = [
    {
      name: 'clerum__gfs_write',
      description:
        'Conditionally replace the complete content of an existing gfs file. Requires If-Match (the current version).' +
        (upload ? inlineWriteGuidance(GFS_WRITE_FROM_WORKSPACE_TOOL) : ''),
      parameters: {
        type: 'object',
        required: ['drive', 'resourceId', 'content', 'ifMatch'],
        properties: {
          drive: { type: 'string', description: 'gfs drive name.' },
          resourceId: { type: 'string', description: 'Resource id (32-hex rid).' },
          content: { type: 'string', description: 'New file content.' },
          ifMatch: { type: 'number', description: 'The resource version being replaced.' },
        },
      },
      execute: async (
        args: Record<string, unknown>,
        _outputDir: string,
        context?: InternalToolCallContext
      ): Promise<InternalToolResult> => {
        if (!isValidIfMatch(args.ifMatch)) {
          return invalidArgs('clerum__gfs_write requires a non-negative safe-integer If-Match')
        }
        try {
          return ok(
            linkWrite(
              await client.write(
                args as { drive: string; resourceId: string; content: string; ifMatch: number },
                callOptions(context)
              )
            )
          )
        } catch (err) {
          return mutationFail(err)
        }
      },
    },
    {
      name: 'clerum__gfs_create_file',
      description:
        'Create one file under an existing gfs folder.' +
        (upload ? inlineWriteGuidance(GFS_CREATE_FILE_FROM_WORKSPACE_TOOL) : ''),
      parameters: {
        type: 'object',
        required: ['drive', 'parentResourceId', 'name', 'content'],
        properties: {
          drive: { type: 'string', description: 'gfs drive name.' },
          parentResourceId: { type: 'string', description: 'Destination folder resource id.' },
          name: {
            type: 'string',
            description:
              'New file name including its file extension, e.g. "report.txt" or "notes.md". Always match the content format.',
          },
          content: { type: 'string', description: 'Initial file content.' },
        },
      },
      execute: async (
        args: Record<string, unknown>,
        _outputDir: string,
        context?: InternalToolCallContext
      ): Promise<InternalToolResult> => {
        try {
          return ok(
            linkCreateFile(
              await client.createFile(
                args as { drive: string; parentResourceId: string; name: string; content: string },
                callOptions(context)
              )
            )
          )
        } catch (err) {
          return mutationFail(err)
        }
      },
    },
    {
      name: 'clerum__gfs_create_folder',
      description: 'Create one folder under an existing gfs folder.',
      parameters: {
        type: 'object',
        required: ['drive', 'parentResourceId', 'name'],
        properties: {
          drive: { type: 'string', description: 'gfs drive name.' },
          parentResourceId: { type: 'string', description: 'Destination folder resource id.' },
          name: { type: 'string', description: 'New folder name.' },
        },
      },
      execute: async (
        args: Record<string, unknown>,
        _outputDir: string,
        context?: InternalToolCallContext
      ): Promise<InternalToolResult> => {
        try {
          return ok(
            linkCreateFolder(
              await client.createFolder(
                args as { drive: string; parentResourceId: string; name: string },
                callOptions(context)
              )
            )
          )
        } catch (err) {
          return mutationFail(err)
        }
      },
    },
    {
      name: 'clerum__gfs_rename',
      description:
        'Rename one gfs resource without moving it. Requires If-Match (the current resource version).',
      parameters: {
        type: 'object',
        required: ['drive', 'resourceId', 'newName', 'ifMatch'],
        properties: {
          drive: { type: 'string', description: 'gfs drive name.' },
          resourceId: { type: 'string', description: 'Resource id to rename.' },
          newName: { type: 'string', description: 'New file or folder name.' },
          ifMatch: { type: 'number', description: 'The observed resource version.' },
        },
      },
      execute: async (
        args: Record<string, unknown>,
        _outputDir: string,
        context?: InternalToolCallContext
      ): Promise<InternalToolResult> => {
        if (!isValidIfMatch(args.ifMatch)) {
          return invalidArgs('clerum__gfs_rename requires a non-negative safe-integer If-Match')
        }
        try {
          return ok(
            linkRename(
              await client.rename(
                args as { drive: string; resourceId: string; newName: string; ifMatch: number },
                callOptions(context)
              )
            )
          )
        } catch (err) {
          return mutationFail(err)
        }
      },
    },
  ]
  if (upload) tools.push(...buildGfsUploadTools(client, upload, webLinkBase))
  return tools
}

/**
 * Upload a caller workspace file to GFS: create a file, or replace one under
 * If-Match. Both declare the file they read, so the Host's file_read rules
 * and a `file_read` approval override apply to it as they do to file_read.
 * Each also inherits a `true` approval override on the inline tool whose
 * effect it has, so forcing a card on clerum__gfs_write (or
 * clerum__gfs_create_file) can't be bypassed by writing the file in the
 * workspace first and publishing it from there.
 */
function buildGfsUploadTools(
  client: GfscWriteClient,
  { workspaceRoot, outputRoot, secretEntriesProvider }: GfsWorkspaceUploadOptions,
  webLinkBase: string | null | undefined
): InternalToolDefinition[] {
  const linkCreate = webLinksFor(GFS_CREATE_FILE_FROM_WORKSPACE_TOOL, webLinkBase)
  const linkReplace = webLinksFor(GFS_WRITE_FROM_WORKSPACE_TOOL, webLinkBase)
  const fileReads = (params: Record<string, unknown>) =>
    typeof params.path === 'string' ? { paths: [params.path] } : undefined
  // Reads the file, sends it with `send`, and reports what was sent.
  const upload = async (
    args: Record<string, unknown>,
    link: LinkViews,
    send: (contentBase64: string) => Promise<unknown>
  ): Promise<InternalToolResult> => {
    const read = await readWorkspaceFileForUpload(
      args.path as string,
      { workspaceRoot, outputRoot },
      secretEntriesProvider()
    )
    if (!read.ok) return invalidArgs(`Upload refused: ${read.error}`)
    try {
      const resource = await send(read.bytes.toString('base64'))
      return ok(
        link({
          path: args.path,
          bytes: read.bytes.length,
          sha256: read.sha256,
          redaction: read.redaction,
          resource,
        })
      )
    } catch (err) {
      return mutationFail(err)
    }
  }
  return [
    {
      name: GFS_CREATE_FILE_FROM_WORKSPACE_TOOL,
      description: `Create one file under an existing gfs folder from a file in this caller workspace. ${UPLOAD_NOTE}`,
      parameters: {
        type: 'object',
        required: ['drive', 'path', 'parentResourceId', 'name'],
        properties: {
          drive: { type: 'string', description: 'gfs drive name.' },
          path: UPLOAD_PATH_PARAM,
          parentResourceId: { type: 'string', description: 'Destination folder resource id.' },
          name: {
            type: 'string',
            description: 'New file name including its file extension, e.g. "report.md".',
          },
        },
      },
      fileReads,
      approvalAlso: () => ['file_read', 'clerum__gfs_create_file'],
      execute: (args, _outputDir, context) =>
        upload(args, linkCreate, contentBase64 =>
          client.createFileFromBytes(
            {
              drive: args.drive as string,
              parentResourceId: args.parentResourceId as string,
              name: args.name as string,
              contentBase64,
            },
            callOptions(context)
          )
        ),
    },
    {
      name: GFS_WRITE_FROM_WORKSPACE_TOOL,
      description: `Conditionally replace the complete content of an existing gfs file with a file from this caller workspace. Requires If-Match (the current version). ${UPLOAD_NOTE}`,
      parameters: {
        type: 'object',
        required: ['drive', 'path', 'resourceId', 'ifMatch'],
        properties: {
          drive: { type: 'string', description: 'gfs drive name.' },
          path: UPLOAD_PATH_PARAM,
          resourceId: { type: 'string', description: 'Resource id (32-hex rid).' },
          ifMatch: {
            type: 'integer',
            minimum: 0,
            description: 'The resource version being replaced.',
          },
        },
      },
      fileReads,
      approvalAlso: () => ['file_read', 'clerum__gfs_write'],
      execute: async (args, _outputDir, context): Promise<InternalToolResult> => {
        if (!isValidIfMatch(args.ifMatch)) {
          return invalidArgs(
            `${GFS_WRITE_FROM_WORKSPACE_TOOL} requires a non-negative safe-integer If-Match`
          )
        }
        return upload(args, linkReplace, contentBase64 =>
          client.replaceFromBytes(
            {
              drive: args.drive as string,
              resourceId: args.resourceId as string,
              contentBase64,
              ifMatch: args.ifMatch as number,
            },
            callOptions(context)
          )
        )
      },
    },
  ]
}

export const GFS_SAVE_ATTACHMENT_TOOL = 'clerum__gfs_save_attachment'

/**
 * Saves an attachment of the turn's own message into a gfs folder. The Host
 * resolves the id against that message only and forwards the admitted base64
 * unchanged, so the model never carries the bytes and cannot write bytes it
 * was not given. The file is named by attachmentSaveName, the name its
 * turn-context line shows; rename afterwards with clerum__gfs_rename.
 */
export function buildGfsAttachmentSaveTools(
  client: GfscWriteClient,
  attachments: readonly Attachment[],
  retained?: {
    attachments: readonly Attachment[]
    loadBytes: (
      attachmentId: string
    ) => Promise<
      { ok: true; bytes: Buffer; fileReference: { name: string } } | { ok: false; code: string }
    >
  },
  { webLinkBase }: GfsWebLinkOptions = {}
): InternalToolDefinition[] {
  const link = webLinksFor(GFS_SAVE_ATTACHMENT_TOOL, webLinkBase)
  return [
    {
      name: GFS_SAVE_ATTACHMENT_TOOL,
      description:
        'Save a file or image attached to or retained in the current conversation into an existing gfs folder, byte for byte. ' +
        'Pass the id of its attached_file, retained_file, attached_image, or retained_image line. The new file is named as that line shows. ' +
        'If a file with that name already ' +
        'exists in the folder the save fails with conflict: tell the user and do not rename or replace ' +
        'their files unless they ask.',
      parameters: {
        type: 'object',
        required: ['drive', 'parentResourceId', 'attachmentId'],
        properties: {
          drive: { type: 'string', description: 'gfs drive name.' },
          parentResourceId: { type: 'string', description: 'Destination folder resource id.' },
          attachmentId: {
            type: 'string',
            description:
              'The id of an attached_file, retained_file, attached_image, or retained_image line in the turn context.',
          },
        },
      },
      execute: async (
        args: Record<string, unknown>,
        _outputDir: string,
        context?: InternalToolCallContext
      ): Promise<InternalToolResult> => {
        const { drive, parentResourceId, attachmentId } = args
        if (typeof drive !== 'string' || typeof parentResourceId !== 'string') {
          return invalidArgs(
            'clerum__gfs_save_attachment requires string drive and parentResourceId'
          )
        }
        const inlineAttachment = attachments.find(candidate => candidate.id === attachmentId)
        const retainedAttachment =
          !inlineAttachment && typeof attachmentId === 'string'
            ? retained?.attachments.find(candidate => candidate.id === attachmentId)
            : undefined
        const attachment = inlineAttachment ?? retainedAttachment
        if (!attachment) {
          return invalidArgs(
            'attachment_not_found: no attachment with this id is part of the current conversation'
          )
        }
        let contentBase64: string
        let bytes: number
        let name: string | null = attachmentSaveName(attachment)
        if (typeof attachment.dataBase64 === 'string') {
          contentBase64 = attachment.dataBase64
          bytes = Buffer.byteLength(attachment.dataBase64, 'base64')
        } else if (retained?.loadBytes) {
          const loaded = await retained.loadBytes(attachment.id)
          if (!loaded.ok) {
            return invalidArgs(
              `${loaded.code}: retained attachment bytes could not be verified or are unavailable`
            )
          }
          contentBase64 = loaded.bytes.toString('base64')
          bytes = loaded.bytes.length
          name = name ?? loaded.fileReference.name
        } else {
          return invalidArgs(
            'bytes_unavailable_after_restart: ask the user to attach the file again in a new message'
          )
        }
        if (name === null) {
          return invalidArgs(
            'attachment_name_missing: this attachment has no name to save it under'
          )
        }
        // No local size check: gfsc bounds the write body with a per-deployment
        // GFS_MAX_WRITE_BODY_BYTES the Host cannot see, and answers 413, which
        // mutationFail reports as limit_exceeded.
        try {
          const resource = await client.createFileFromBytes(
            { drive, parentResourceId, name, contentBase64 },
            callOptions(context)
          )
          return ok(link({ attachmentId: attachment.id, name, bytes, resource }))
        } catch (err) {
          return mutationFail(err)
        }
      },
    },
  ]
}

/** Recursive copy is advertised only when both read and write scopes exist. */
export function buildGfsCopyTools(
  client: GfscWriteClient,
  { webLinkBase }: GfsWebLinkOptions = {}
): InternalToolDefinition[] {
  const link = webLinksFor('clerum__gfs_copy', webLinkBase)
  return [
    {
      name: 'clerum__gfs_copy',
      description:
        'Copy one gfs file or folder tree into a destination folder. The original remains at the source; Copy never deletes it. Requires the observed source-root If-Match; file content remains server-side.',
      parameters: {
        type: 'object',
        required: ['drive', 'sourceResourceId', 'destinationParentId', 'ifMatch'],
        properties: {
          drive: { type: 'string', description: 'gfs drive name.' },
          sourceResourceId: { type: 'string', description: 'Source file or folder resource id.' },
          destinationParentId: { type: 'string', description: 'Destination folder resource id.' },
          newName: { type: 'string', description: 'Optional explicit name for the copied root.' },
          ifMatch: { type: 'number', description: 'The observed source-root version.' },
        },
      },
      execute: async (
        args: Record<string, unknown>,
        _outputDir: string,
        context?: InternalToolCallContext
      ): Promise<InternalToolResult> => {
        if (!isValidIfMatch(args.ifMatch)) {
          return invalidArgs('clerum__gfs_copy requires a non-negative safe-integer If-Match')
        }
        try {
          return ok(
            link(
              await client.copy(
                args as {
                  drive: string
                  sourceResourceId: string
                  destinationParentId: string
                  newName?: string
                  ifMatch: number
                },
                callOptions(context)
              )
            )
          )
        } catch (err) {
          return mutationFail(err)
        }
      },
    },
  ]
}

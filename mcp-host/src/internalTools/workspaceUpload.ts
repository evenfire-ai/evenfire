import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  type ArtifactRedactionState,
  isBinaryArtifactFormat,
  redactArtifactForDelivery,
} from '../artifacts/artifactBytes'
import { type ArtifactSecretEntry, redactArtifactBuffer } from '../artifacts/artifactRedaction'
import { isWithinDirectory, validatePath } from '../core/tools/pathValidation'
import { logger } from '../logger'
import {
  CALLER_OUTPUTS_DIR,
  directlyInside,
  resolveCallerOutputDir,
} from '../workspace/callerOutputs'
import { isProtectedRealPath } from '../workspace/protectedPaths'
import { isLockedPath } from '../workspace/service'
import { GFS_FILE_LIMITS } from './gfsFilePolicy'

/**
 * The largest file the upload sends. The bytes travel as base64 (4/3) in a
 * JSON body, with 64 KiB left for the rest of it; a larger file would only be
 * read into memory to be refused with a 413.
 *
 * The writer's body limit (GFS_MAX_WRITE_BODY_BYTES) is not visible from here.
 * This assumes the 24 MiB the deploy sets on gfs-controller pods, not
 * gfs-controller's own 16 MiB default: a writer left on that default refuses
 * files above about 12 MiB with a 413, which the tool reports as
 * limit_exceeded. Lowering the deployed value means lowering this too.
 */
export const UPLOAD_MAX_BYTES = Math.floor(((24 * 1024 * 1024 - 64 * 1024) * 3) / 4)

export interface WorkspaceUploadRoots {
  /** The caller root file_read and file_write use. */
  workspaceRoot: string
  /** The caller root its generated documents live under; without it `.clerum-outputs/` is refused. */
  outputRoot?: string
}

export type WorkspaceUploadRead =
  | { ok: true; bytes: Buffer; sha256: string; redaction: ArtifactRedactionState }
  | { ok: false; error: string }

/** Test seam: runs between path validation and the open. */
export interface WorkspaceUploadHooks {
  beforeOpen?(realPath: string): void
}

const NOT_FOUND = 'file not found in the workspace.'
const RESERVED = 'this workspace path is reserved and cannot be uploaded.'
const UNREADABLE = 'the file could not be read.'
const CHANGED = 'the file changed while it was being read.'
const OUTPUTS_UNAVAILABLE =
  'generated documents are unavailable: this Host could not verify your private output folder.'

function refused(error: string): WorkspaceUploadRead {
  return { ok: false, error }
}

function outputsTarget(
  segments: string[],
  outputRoot: string | undefined
): { file: string } | { error: string } {
  // Only `<name>` directly inside, the name a generator reports.
  if (segments.length !== 2 || segments[0] !== CALLER_OUTPUTS_DIR) return { error: RESERVED }
  if (!outputRoot) return { error: 'generated documents are not available in this execution.' }
  const resolved = resolveCallerOutputDir(outputRoot, { create: false })
  if ('missing' in resolved) return { error: NOT_FOUND }
  // A folder that is a link, or was replaced, is not the caller's: nothing in
  // it is read, as the generators write nothing into it.
  if (!('dir' in resolved)) return { error: OUTPUTS_UNAVAILABLE }
  const file = path.join(resolved.dir, segments[1]!)
  try {
    fs.lstatSync(file)
  } catch {
    return { error: NOT_FOUND }
  }
  if (!directlyInside(file, resolved.dir)) return { error: RESERVED }
  return { file }
}

function workspaceTarget(
  requested: string,
  workspaceRoot: string
): { file: string; realRoot: string } | { error: string } {
  const validation = validatePath(requested, workspaceRoot)
  if (!validation.valid) return { error: validation.error ?? RESERVED }
  const realRoot = fs.realpathSync.native(workspaceRoot)
  let real: string
  try {
    real = fs.realpathSync.native(validation.resolved)
  } catch {
    return { error: NOT_FOUND }
  }
  if (!isWithinDirectory(real, realRoot)) return { error: 'Path resolves outside workspace' }
  if (isProtectedRealPath(real, realRoot)) return { error: RESERVED }
  return { file: real, realRoot }
}

/**
 * Reads a caller workspace file for an upload to GFS and redacts it as the
 * artifact download does, except that a binary file holding a secret is
 * refused instead of sent. Every refusal is fixed text: no host path reaches
 * the model.
 *
 * The file is opened by its resolved path with O_NOFOLLOW, so a link swapped
 * in after validation is refused instead of followed, and read from the same
 * descriptor its type and size were checked on. O_NOFOLLOW covers only the
 * last component: a parent folder swapped for a link would still be followed,
 * so the opened file must also be the one validation resolved (same dev/ino).
 * O_NONBLOCK makes a FIFO open at once, to be refused as not a regular file,
 * instead of waiting for a writer.
 */
export async function readWorkspaceFileForUpload(
  requested: string,
  roots: WorkspaceUploadRoots,
  secretEntries: ArtifactSecretEntry[],
  hooks: WorkspaceUploadHooks = {}
): Promise<WorkspaceUploadRead> {
  if (typeof requested !== 'string' || requested.length === 0)
    return refused('path must be a non-empty workspace-relative path.')
  if (requested.includes('\0')) return refused('Path contains null bytes')
  if (path.isAbsolute(requested)) return refused('Absolute paths not allowed')
  if (requested.includes('..')) return refused('Directory traversal (..) not allowed')
  // Root-level identity files are admin-managed: refused by name here and,
  // after links are resolved, by the name they resolve to.
  if (isLockedPath(requested)) return refused('admin-managed identity files cannot be uploaded.')

  let normalized = path.posix.normalize(requested)
  if (normalized.startsWith('./')) normalized = normalized.slice(2)
  const segments = normalized.split('/').filter(segment => segment.length > 0 && segment !== '.')
  const inOutputs = segments.includes(CALLER_OUTPUTS_DIR)

  let realFile: string
  try {
    if (inOutputs) {
      const target = outputsTarget(segments, roots.outputRoot)
      if ('error' in target) return refused(target.error)
      realFile = target.file
    } else {
      const target = workspaceTarget(requested, roots.workspaceRoot)
      if ('error' in target) return refused(target.error)
      if (isLockedPath(path.relative(target.realRoot, target.file)))
        return refused('admin-managed identity files cannot be uploaded.')
      realFile = target.file
    }
  } catch (err) {
    logger.warn(
      { tool: 'gfs_upload', code: (err as NodeJS.ErrnoException).code },
      'workspace upload could not resolve the caller root'
    )
    return refused(UNREADABLE)
  }

  let validated: fs.Stats
  try {
    validated = fs.lstatSync(realFile)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return refused(NOT_FOUND)
    if (code === 'ELOOP' || code === 'ENOTDIR') return refused(CHANGED)
    logger.warn({ tool: 'gfs_upload', code }, 'workspace upload could not stat the file')
    return refused(UNREADABLE)
  }

  hooks.beforeOpen?.(realFile)

  const maxBytes = Math.min(GFS_FILE_LIMITS.maxFileBytes, UPLOAD_MAX_BYTES)
  let bytes: Buffer
  try {
    const handle = await fs.promises.open(
      realFile,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
    )
    try {
      const stat = await handle.stat()
      if (stat.dev !== validated.dev || stat.ino !== validated.ino) return refused(CHANGED)
      if (!stat.isFile()) return refused('not a regular file.')
      if (stat.size > maxBytes)
        return refused(`the file is larger than the ${maxBytes} bytes an upload accepts.`)
      // One byte past the size stat gave, so a file that grew meanwhile is
      // refused rather than read past the cap.
      const buffer = Buffer.alloc(stat.size + 1)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length)
        if (bytesRead === 0) break
        length += bytesRead
      }
      if (length !== stat.size) return refused(CHANGED)
      bytes = buffer.subarray(0, length)
    } finally {
      await handle.close()
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return refused(NOT_FOUND)
    if (code === 'ELOOP' || code === 'ENOTDIR') return refused(CHANGED)
    if (code === 'EISDIR') return refused('not a regular file.')
    logger.warn({ tool: 'gfs_upload', code }, 'workspace upload read failed')
    return refused(UNREADABLE)
  }

  // Text is redacted wherever it lives; the binary formats the artifact
  // download leaves intact are sent as they are, inside `.clerum-outputs` or not,
  // unless they hold a secret byte for byte: rewriting bytes inside a binary
  // would corrupt it silently, so such a file is refused. The match is the
  // text redaction's own (same bytes, same length floor); a secret encoded or
  // compressed inside the file is not seen.
  const format = path.extname(realFile)
  if (
    isBinaryArtifactFormat(format) &&
    redactArtifactBuffer(bytes, secretEntries).redactedCount > 0
  )
    return refused('the file holds a configured secret and binary files cannot be redacted.')
  const delivered = redactArtifactForDelivery(format, bytes, secretEntries)
  const sent = delivered.buffer
  // A redaction marker can be longer than the secret it replaces.
  if (sent.length > maxBytes)
    return refused(
      `the file is larger than the ${maxBytes} bytes an upload accepts once secrets are redacted.`
    )
  const redaction = delivered.redactionState
  return {
    ok: true,
    bytes: sent,
    sha256: createHash('sha256').update(sent).digest('hex'),
    redaction,
  }
}

import type { ThemeMode, Tone } from '@/uiTypes'
import type { ResolvedGfsResource } from '../../../src/gfs/uriHandler'

export interface FilePreviewPageProps {
  appearance?: ThemeMode
  /** Requests editor admission; the owner rechecks identity and authority at I/O. */
  onEdit?: (resource: ResolvedGfsResource) => void
  /** The previewed file's gfsUri — the byte source and the tab's identity. */
  gfsUri: string
  /** The file name (the tab title), used for the preview heading and alt text. */
  fileName: string
  fileKind: 'image' | 'markdown' | 'video'
  mimeType?: string
  /** File size in bytes, for the per-kind size-guard (not the bytes). */
  byteLength: number
  /** Bumped when a newer server version is resolved; the body reloads it in place. */
  reloadVersion?: number
  /** Set when an authoritative re-resolve denies access or the file is no longer previewable. */
  unavailable?: boolean
  pushToast?: (message: string, tone: Tone) => void
  onOpenRoute?: () => void
  /** Refresh the app-owned preview tab from the server after a successful rename. */
  onRenameCommitted?: (gfsUri: string) => void
  /** Native titlebar action slot supplied by the app shell. */
  titlebarLeadingTarget?: HTMLElement | null
}

import type { ReactNode } from 'react'
import type { ThemeMode } from '@/uiTypes'

/**
 * De-modalized markdown/text preview body (spec 18 §3.B.2): the rendered
 * `<article>` + its fetch, copy, and size-guard, without modal chrome. Shared by
 * the surviving modal and `FilePreviewPage`.
 */
export type GfsMarkdownPreviewBodyProps = {
  appearance?: ThemeMode
  byteLength: number
  /**
   * Bumped when the server publishes a newer version of the same file. The body
   * re-downloads in place, keeping the current content until the new one lands.
   */
  contentVersion?: number
  /** Bumped for a user requested refresh while retaining accepted content. */
  manualRefreshToken?: number
  fileName: string
  gfsUri: string
  onDownloadError?: (error: unknown) => void
  onCopyContentReady?: (copy: (() => Promise<boolean>) | null) => void
  titleId?: string
  titleActions?: ReactNode
  permissionProgress?: ReactNode
  headerActions?: ReactNode
  headingLevel?: 2 | 3
}

/** One Mermaid fence of the Markdown preview (spec 140). */
export type GfsMermaidDiagramProps = {
  /** Text of the fence, exactly as it appears inside `pre > code`. */
  source: string
  appearance?: ThemeMode
  onOpenViewer?: (fenceId: string, opener: HTMLButtonElement) => void
  renderViewer?: (fenceId: string, src: string | undefined, fallback: ReactNode) => ReactNode
}

export type GfsMermaidViewerSelection = {
  fenceId: string
  opener: HTMLButtonElement
  covered: HTMLElement
  pane: HTMLElement
}

export type GfsMermaidDiagramState = {
  request: { source: string; appearance: ThemeMode }
  result: { status: 'ready'; src: string } | { status: 'failed' } | null
}

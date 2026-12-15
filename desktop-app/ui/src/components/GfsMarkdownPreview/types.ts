import type { ReactNode } from 'react'

/**
 * De-modalized markdown/text preview body (spec 18 §3.B.2): the rendered
 * `<article>` + its fetch, copy, and size-guard, without modal chrome. Shared by
 * the surviving modal and `FilePreviewPage`.
 */
export type GfsMarkdownPreviewBodyProps = {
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
  onOpenViewer?: (source: string, image: HTMLImageElement, opener: HTMLButtonElement) => void
}

export type GfsMermaidViewerSelection = {
  source: string
  src: string
  opener: HTMLButtonElement
  covered: HTMLElement
  pane: HTMLElement
}

/**
 * Outcome of rendering one Mermaid source. It carries the source it was
 * rendered from, so a result is only ever shown for that same source.
 */
export type GfsMermaidDiagramResult =
  | { source: string; status: 'ready'; src: string }
  | { source: string; status: 'failed' }

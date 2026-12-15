// Renderer exception recorded in docs/agents/frontend-style-rules.md
// ("Markdown rendering and editing"): this read-only GFS markdown preview uses
// ReactMarkdown + remark-gfm as the established, tested preview integration.
// GFM tables use a labelled, keyboard-focusable scroll region.
// MDEditor.Markdown supports custom table components; switching requires a
// separate migration that revalidates rendering, keyboard operation, and
// untrusted-content handling. Guarantees: no rehype-raw, so raw HTML stays
// inert; urlTransform restricts `src` to inline data:image URIs and links to
// http(s):/mailto:/# fragments; every code block renders as plain
// `pre` > `code` except a `mermaid` fence. That fence is shown as an inert
// `<img src="data:image/svg+xml;charset=utf-8,…">` diagram; Mermaid draws it in
// a temporary `document.body` node that it removes afterwards. Requests made
// during that live render are bounded by the renderer CSP and, for `file:`
// URLs that name a host (UNC/SMB on Windows), by the main-process file-host
// request guard (`src/fileHostRequestGuard.ts`), which is the control. A locked
// Mermaid configuration and a gate that never renders a fence carrying its own
// settings (`%%{`, `}%%`, or front matter) are defence in depth. A fence that is
// gated or fails to render stays `pre` > `code` with a note. Covered by the
// GfsMarkdownPreview, GfsMarkdownPreviewBody and GfsMermaid suites.
import {
  Children,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ComponentProps, ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { StatusBanner } from '@components/Common'
import { GFS_MARKDOWN_PREVIEW_MAX_BYTES } from '@constants/gfsMarkdownPreview'
import { GFS_MERMAID_LANGUAGE_CLASS } from '@constants/gfsMermaid'
import { GFS_PREVIEW_UPDATE_FAILED_MESSAGE } from '@constants/gfsPreview'
import { describeGfsReadError, isGfsSessionAuthorityFailure } from '@lib/gfsGrantErrors'
import { assertGfsMarkdownPreviewSize } from '@lib/gfsMarkdownPreview'
import { MermaidDiagram } from './MermaidDiagram'
import { MermaidViewer } from './MermaidViewer'
import type { GfsMarkdownPreviewBodyProps, GfsMermaidViewerSelection } from './types'

function isPlainTextName(fileName: string): boolean {
  return fileName.toLowerCase().endsWith('.txt')
}

function transformMarkdownUrl(url: string, key: string): string {
  const value = url.trim()
  if (key === 'src') {
    return /^data:image\/(?:png|gif|jpe?g|webp);base64,/i.test(value) ? value : ''
  }
  return /^(?:https?:\/\/|mailto:|#)/i.test(value) ? value : ''
}

// The diagram source of a `pre` whose only child is `code.language-mermaid`
// (info string's first word exactly `mermaid`); null for any other block.
function mermaidFenceSource(children: ReactNode): string | null {
  const nodes = Children.toArray(children)
  const code = nodes[0]
  if (nodes.length !== 1 || !isValidElement<{ className?: unknown; children?: unknown }>(code)) {
    return null
  }
  const { className, children: text } = code.props
  if (code.type !== 'code' || typeof className !== 'string' || typeof text !== 'string') return null
  return className.split(/\s+/).includes(GFS_MERMAID_LANGUAGE_CLASS) ? text : null
}

const GFS_MARKDOWN_COMPONENTS: Components = {
  a: ({ children, href, node, ...props }) => {
    void node
    return href ? (
      <a {...props} href={href} rel="noreferrer" target="_blank">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    )
  },
  img: ({ alt, node, src, ...props }) => {
    void node
    return src ? (
      <img {...props} alt={alt ?? ''} loading="lazy" referrerPolicy="no-referrer" src={src} />
    ) : alt ? (
      <span>{alt}</span>
    ) : null
  },
  table: ({ children, node, ...props }) => {
    void node
    return (
      <div
        aria-label="Scrollable Markdown table"
        className="gfs-markdown-table-scroll"
        role="region"
        tabIndex={0}
      >
        <table {...props}>{children}</table>
      </div>
    )
  },
  th: ({ children, node, ...props }) => {
    void node
    return (
      <th {...props} scope={props.scope ?? 'col'}>
        {children}
      </th>
    )
  },
}

const GFS_MARKDOWN_REMARK_PLUGINS = [remarkGfm]

function RenderedMarkdown({ source, fileName }: { source: string; fileName: string }) {
  const [selection, setSelection] = useState<GfsMermaidViewerSelection | null>(null)
  const selectionRef = useRef<GfsMermaidViewerSelection | null>(null)
  const focusRestoreRef = useRef<{ opener: HTMLButtonElement; focusStayed: boolean } | null>(null)
  const viewerRef = useRef<HTMLElement | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)

  const openViewer = useCallback(
    (diagramSource: string, image: HTMLImageElement, opener: HTMLButtonElement) => {
      if (selectionRef.current) return
      const covered = opener.closest<HTMLElement>('.da-gfs-preview-content')
      const pane = opener.closest<HTMLElement>('.da-gfs-preview-page')
      if (
        !covered?.isConnected ||
        !pane?.isConnected ||
        !pane.contains(covered) ||
        !covered.contains(opener)
      )
        return
      const next = {
        source: diagramSource,
        src: image.currentSrc || image.src,
        opener,
        covered,
        pane,
      }
      selectionRef.current = next
      setSelection(next)
    },
    []
  )

  const closeViewer = useCallback(() => {
    const current = selectionRef.current
    if (!current) return
    focusRestoreRef.current = {
      opener: current.opener,
      focusStayed: viewerRef.current?.contains(document.activeElement) ?? false,
    }
    selectionRef.current = null
    setSelection(null)
  }, [])

  useLayoutEffect(() => {
    if (selection) {
      if (
        !selection.covered.isConnected ||
        !selection.pane.isConnected ||
        !selection.pane.contains(selection.covered)
      ) {
        selectionRef.current = null
        setSelection(null)
        return
      }
      selection.covered.inert = true
      const active = document.activeElement
      if (
        active === selection.opener ||
        active === document.body ||
        (active instanceof Node && selection.covered.contains(active))
      )
        closeButtonRef.current?.focus()
      return () => {
        selection.covered.inert = false
      }
    }

    const request = focusRestoreRef.current
    focusRestoreRef.current = null
    if (
      request?.focusStayed &&
      document.activeElement === document.body &&
      request.opener.isConnected &&
      !request.opener.disabled &&
      !request.opener.closest('[inert]')
    )
      request.opener.focus({ preventScroll: true })
  }, [selection])

  const renderPre = useCallback(
    ({ children, node, ...props }: ComponentProps<'pre'> & { node?: unknown }) => {
      void node
      const mermaidSource = mermaidFenceSource(children)
      return mermaidSource === null ? (
        <pre {...props}>{children}</pre>
      ) : (
        <MermaidDiagram source={mermaidSource} onOpenViewer={openViewer} />
      )
    },
    [openViewer]
  )
  const components = useMemo(
    () => ({ ...GFS_MARKDOWN_COMPONENTS, pre: renderPre }) satisfies Components,
    [renderPre]
  )

  return (
    <>
      {source.trim() ? (
        <ReactMarkdown
          components={components}
          remarkPlugins={GFS_MARKDOWN_REMARK_PLUGINS}
          urlTransform={transformMarkdownUrl}
        >
          {source}
        </ReactMarkdown>
      ) : (
        <p className="da-gfs-markdown-preview__empty">This Markdown file is empty.</p>
      )}
      {selection ? (
        <MermaidViewer
          closeButtonRef={closeButtonRef}
          onClose={closeViewer}
          selection={selection}
          viewerRef={viewerRef}
        />
      ) : null}
    </>
  )
}

/**
 * De-modalized markdown/text preview body (spec 18 §3.B.2). Owns the byte fetch
 * (by `gfsUri`), the size-guard, copy-source-to-clipboard, and the rendered
 * markdown/plain-text `<article>` + loading/error states. Renders no modal
 * chrome. Fails closed: a download error both shows the reason and is routed to
 * `onDownloadError`.
 */
export function GfsMarkdownPreviewBody({
  byteLength,
  contentVersion,
  manualRefreshToken,
  fileName,
  gfsUri,
  onDownloadError,
  onCopyContentReady,
  titleId,
  titleActions,
  permissionProgress,
  headerActions,
  headingLevel = 3,
}: GfsMarkdownPreviewBodyProps) {
  const generatedTitleId = useId()
  const headingId = titleId ?? generatedTitleId
  const [loaded, setLoaded] = useState<{ gfsUri: string; source: string } | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [updateError, setUpdateError] = useState<string | null>(null)
  const loadedUriRef = useRef<string | null>(null)
  // Content is only ever shown for the URI it was downloaded from, so a caller
  // that swaps `gfsUri` without remounting never sees another file's text.
  const source = loaded?.gfsUri === gfsUri ? loaded.source : null
  const mountedRef = useRef(true)
  const onDownloadErrorRef = useRef(onDownloadError)
  const isPlainText = isPlainTextName(fileName)
  const HeadingTag = `h${headingLevel}` as const

  useEffect(() => {
    onDownloadErrorRef.current = onDownloadError
  }, [onDownloadError])

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useLayoutEffect(() => {
    let active = true

    const reportDownloadError = onDownloadErrorRef.current
    const loadPreview = async () => {
      try {
        // The listed size is a skip HINT (fail fast without a round-trip); the
        // download itself is independently bounded so a wrong listed size cannot
        // materialize an oversized payload.
        assertGfsMarkdownPreviewSize(byteLength)
        const { bytes } = await window.clerum.gfs.downloadPreview(
          gfsUri,
          GFS_MARKDOWN_PREVIEW_MAX_BYTES
        )
        assertGfsMarkdownPreviewSize(bytes.byteLength)
        const markdown = new TextDecoder().decode(bytes)
        if (!active) return
        loadedUriRef.current = gfsUri
        setLoaded({ gfsUri, source: markdown })
        setPreviewError(null)
        setUpdateError(null)
      } catch (error) {
        if (!active) return
        reportDownloadError?.(error)
        // Through the shared read-plane presenter, not raw — see the note in
        // `GfsImagePreview/Body.tsx`. A 429 crossing Electron IPC otherwise
        // reaches the banner as "Error invoking remote method
        // 'gfs:downloadPreview': Error: 429 …"; every other verdict, including
        // the size guard and the download ceiling, passes through untouched.
        const message =
          error instanceof Error
            ? describeGfsReadError(error).message
            : 'Could not load the Markdown preview'
        const rawMessage = error instanceof Error ? error.message : String(error)
        // A rejected session fails closed even mid-reload: text fetched under it
        // must not stay on screen. A per-resource 403/404 instead keeps the
        // version already shown — losing access to this one file is decided by
        // the authoritative resolve, which remounts this body.
        if (isGfsSessionAuthorityFailure(rawMessage, 'operation')) {
          loadedUriRef.current = null
          setLoaded(null)
          setUpdateError(null)
          setPreviewError(message)
        } else if (loadedUriRef.current === gfsUri) setUpdateError(message)
        else setPreviewError(message)
      }
    }

    void loadPreview()
    return () => {
      active = false
    }
  }, [byteLength, contentVersion, gfsUri, manualRefreshToken])

  const copySourceToClipboard = useCallback(async (): Promise<boolean> => {
    if (source === null || !mountedRef.current || previewError) return false
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(source)
        return mountedRef.current
      } else {
        return false
      }
    } catch {
      return false
    }
  }, [previewError, source])

  useLayoutEffect(() => {
    onCopyContentReady?.(source !== null && !previewError ? copySourceToClipboard : null)
    return () => onCopyContentReady?.(null)
  }, [copySourceToClipboard, onCopyContentReady, previewError, source])

  return (
    <>
      <header className="da-gfs-markdown-preview-dialog__header">
        <div className="da-gfs-preview-title-row">
          <HeadingTag className="da-gfs-preview-title" id={headingId}>
            {fileName}
          </HeadingTag>
          {titleActions}
          {permissionProgress}
        </div>
        <div className="da-gfs-markdown-preview-dialog__header-actions">{headerActions}</div>
      </header>
      <div className="da-gfs-markdown-preview-dialog__body">
        {previewError ? <StatusBanner tone="error" text={previewError} /> : null}
        {updateError && source !== null && !previewError ? (
          <div role="status">
            <StatusBanner
              tone="warn"
              text={`${GFS_PREVIEW_UPDATE_FAILED_MESSAGE} ${updateError}`}
            />
          </div>
        ) : null}
        {!previewError && source === null ? (
          <div className="da-gfs-markdown-preview-dialog__loading" role="status">
            Loading preview…
          </div>
        ) : null}
        {source !== null && !previewError ? (
          isPlainText ? (
            <article
              aria-label={`Text preview of ${fileName}`}
              className="da-gfs-text-preview__content"
            >
              {source.length > 0 ? (
                <pre className="da-gfs-text-preview__body">{source}</pre>
              ) : (
                <p className="da-gfs-markdown-preview__empty">This text file is empty.</p>
              )}
            </article>
          ) : (
            <article
              aria-label={`Markdown preview of ${fileName}`}
              className="da-gfs-markdown-preview__content markdown-content"
            >
              <RenderedMarkdown key={source} fileName={fileName} source={source} />
            </article>
          )
        ) : null}
      </div>
    </>
  )
}

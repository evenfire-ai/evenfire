import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { Button, IconButton } from '@components/Common'
import { IconClose } from '@components/SidebarNav/icons'
import { GFS_MERMAID_LANGUAGE_CLASS } from '@constants/gfsMermaid'
import {
  GfsMermaidStageError,
  renderMermaidToDataUri,
  usesUnsupportedMermaidSettings,
} from '@lib/gfsMermaid'
import type { GfsMermaidDiagramProps, GfsMermaidDiagramResult } from './types'

const RENDER_FAILED_NOTE = 'Diagram could not be rendered.'
const UNSUPPORTED_SETTINGS_NOTE = 'Diagram uses settings the preview does not support.'
const MIN_DIAGRAM_ZOOM = 0.01
const MAX_DIAGRAM_ZOOM = 4

/**
 * One `mermaid` fence of the GFS Markdown preview (spec 140). Until a diagram
 * for the current source is ready it shows the fence exactly as the preview
 * always has (`pre > code`), so the content is never blank. The finished
 * diagram is shown as an inert `<img>` with a
 * `data:image/svg+xml;charset=utf-8,` source; Mermaid's own temporary render
 * node in `document.body` is removed once it finishes. Requests that render
 * makes to a `file:` host are cancelled by the main-process file-host request
 * guard, which is the control; refusing a fence that carries its own Mermaid
 * settings (`%%{…}%%` or front matter: never loaded or rendered) is defence in
 * depth. On failure the fence stays as code with a one-line note.
 */
export function MermaidDiagram({ source }: GfsMermaidDiagramProps) {
  const [result, setResult] = useState<GfsMermaidDiagramResult | null>(null)
  const [viewerOpen, setViewerOpen] = useState(false)
  const [viewerPortalContainer, setViewerPortalContainer] = useState<HTMLElement | null>(null)
  const [zoom, setZoom] = useState(1)
  const [fitScale, setFitScale] = useState(1)
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [zoomTooltipVisible, setZoomTooltipVisible] = useState(false)
  const unsupported = usesUnsupportedMermaidSettings(source)
  const viewerTitleId = useId()
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const closeRef = useRef<HTMLButtonElement | null>(null)
  const dialogRef = useRef<HTMLElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const viewerImageRef = useRef<HTMLImageElement | null>(null)
  const zoomModeRef = useRef<'fit' | 'manual'>('fit')
  const dragRef = useRef<{ x: number; y: number; left: number; top: number } | null>(null)

  useEffect(() => {
    if (unsupported) return
    // Each run owns its token; an in-place reload with new text or an unmount
    // ends it, so a slower earlier render can never overwrite a newer one.
    let active = true
    renderMermaidToDataUri(source, () => active).then(
      src => {
        if (active && src !== null) setResult({ source, status: 'ready', src })
      },
      (error: unknown) => {
        // A stale render's failure is dropped on purpose: its diagram is no
        // longer shown, and the current source's own run reports its result.
        if (!active) return
        // Fallback is the readable source plus a note. Log the stage and the
        // error name only: Mermaid's messages can quote the diagram text.
        const stage = error instanceof GfsMermaidStageError ? error.stage : 'render'
        const cause = error instanceof GfsMermaidStageError ? error.cause : error
        console.warn(
          `[GfsPreview] Mermaid diagram could not be rendered (stage: ${stage}): ${
            cause instanceof Error ? cause.name : typeof cause
          }`
        )
        setResult({ source, status: 'failed' })
      }
    )
    return () => {
      active = false
    }
  }, [source, unsupported])

  const updateFitScale = useCallback(() => {
    const viewport = viewportRef.current
    const image = viewerImageRef.current
    if (!viewport || !image?.naturalWidth || !image.naturalHeight) return
    const scale = Math.min(
      MAX_DIAGRAM_ZOOM,
      viewport.clientWidth / image.naturalWidth,
      viewport.clientHeight / image.naturalHeight
    )
    if (!Number.isFinite(scale) || scale <= 0) return
    setFitScale(scale)
    if (zoomModeRef.current === 'fit') setZoom(scale)
  }, [])

  useEffect(() => {
    if (!viewerOpen) return
    closeRef.current?.focus()
    const viewport = viewportRef.current
    if (!viewport) return
    const observer = new ResizeObserver(updateFitScale)
    observer.observe(viewport)
    updateFitScale()
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setViewerOpen(false)
        window.requestAnimationFrame(() => triggerRef.current?.focus())
      } else if (event.key === 'Tab') {
        const dialog = dialogRef.current
        if (!dialog) return
        const focusable = Array.from(
          dialog.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])'
          )
        ).filter(
          element =>
            !element.hasAttribute('hidden') && element.getAttribute('aria-hidden') !== 'true'
        )
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (!first || !last) return
        if (
          event.shiftKey &&
          (document.activeElement === first || !dialog.contains(document.activeElement))
        ) {
          event.preventDefault()
          last.focus()
        } else if (
          !event.shiftKey &&
          (document.activeElement === last || !dialog.contains(document.activeElement))
        ) {
          event.preventDefault()
          first.focus()
        }
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomModeRef.current = 'manual'
        setZoom(current => Math.min(MAX_DIAGRAM_ZOOM, current * 1.25))
      } else if (event.key === '-') {
        event.preventDefault()
        zoomModeRef.current = 'manual'
        setZoom(current => Math.max(MIN_DIAGRAM_ZOOM, current / 1.25))
      } else if (event.key === '0') {
        event.preventDefault()
        zoomModeRef.current = 'fit'
        setZoom(fitScale)
        if (viewportRef.current) {
          viewportRef.current.scrollLeft = 0
          viewportRef.current.scrollTop = 0
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      observer.disconnect()
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [fitScale, updateFitScale, viewerOpen])

  const closeViewer = () => {
    setViewerOpen(false)
    window.requestAnimationFrame(() => triggerRef.current?.focus())
  }

  const fitDiagram = () => {
    zoomModeRef.current = 'fit'
    setZoom(fitScale)
    if (viewportRef.current) {
      viewportRef.current.scrollLeft = 0
      viewportRef.current.scrollTop = 0
    }
  }

  const setActualSize = () => {
    zoomModeRef.current = 'manual'
    setZoom(1)
    if (viewportRef.current) {
      viewportRef.current.scrollLeft = 0
      viewportRef.current.scrollTop = 0
    }
  }

  const changeZoom = (direction: 'in' | 'out') => {
    zoomModeRef.current = 'manual'
    setZoom(current =>
      direction === 'in'
        ? Math.min(MAX_DIAGRAM_ZOOM, current * 1.25)
        : Math.max(MIN_DIAGRAM_ZOOM, current / 1.25)
    )
  }

  const handlePanStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || zoom <= fitScale) return
    const viewport = viewportRef.current
    if (!viewport) return
    dragRef.current = {
      x: event.clientX,
      y: event.clientY,
      left: viewport.scrollLeft,
      top: viewport.scrollTop,
    }
    setDragging(true)
    viewport.setPointerCapture(event.pointerId)
    event.preventDefault()
  }

  const handlePanMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    const viewport = viewportRef.current
    if (!drag || !viewport) return
    viewport.scrollLeft = drag.left - (event.clientX - drag.x)
    viewport.scrollTop = drag.top - (event.clientY - drag.y)
  }

  const handlePanEnd = () => {
    dragRef.current = null
    setDragging(false)
  }

  const sliderValue = Math.min(
    MAX_DIAGRAM_ZOOM * 100,
    Math.max(MIN_DIAGRAM_ZOOM * 100, Math.round(zoom * 100))
  )
  const zoomTooltipPosition = `${((sliderValue - MIN_DIAGRAM_ZOOM * 100) / (MAX_DIAGRAM_ZOOM * 100 - MIN_DIAGRAM_ZOOM * 100)) * 100}%`

  const code = (
    <pre>
      <code className={GFS_MERMAID_LANGUAGE_CLASS}>{source}</code>
    </pre>
  )
  if (unsupported) {
    return (
      <>
        {code}
        <p className="da-gfs-markdown-mermaid__note">{UNSUPPORTED_SETTINGS_NOTE}</p>
      </>
    )
  }

  // A result rendered from older text is never shown, not even for the commit
  // between a source change and the next render settling.
  const current = result?.source === source ? result : null
  if (current?.status === 'ready') {
    return (
      <div className="da-gfs-markdown-mermaid">
        <button
          aria-label="Open Mermaid diagram fullscreen"
          className="da-gfs-markdown-mermaid__open"
          onClick={() => {
            setViewerPortalContainer(
              triggerRef.current?.closest<HTMLElement>('.da-gfs-preview-page') ??
                triggerRef.current?.closest<HTMLElement>('.da-gfs-markdown-preview-dialog__body') ??
                document.body
            )
            zoomModeRef.current = 'fit'
            setZoom(1)
            setViewerOpen(true)
          }}
          ref={triggerRef}
          type="button"
        >
          <img alt="Mermaid diagram" src={current.src} />
        </button>
        {viewerOpen && viewerPortalContainer
          ? createPortal(
              <div
                className="da-gfs-mermaid-viewer"
                onMouseDown={event => {
                  if (event.target === event.currentTarget) closeViewer()
                }}
              >
                <section
                  aria-labelledby={viewerTitleId}
                  aria-modal="true"
                  className="da-gfs-mermaid-viewer__dialog"
                  ref={dialogRef}
                  role="dialog"
                >
                  <header className="da-gfs-markdown-preview-dialog__header da-gfs-mermaid-viewer__header">
                    <h3 className="da-gfs-preview-title" id={viewerTitleId}>
                      Mermaid diagram
                    </h3>
                    <div className="da-gfs-mermaid-viewer__actions">
                      <Button
                        className="da-gfs-mermaid-viewer__preset"
                        onClick={fitDiagram}
                        size="sm"
                        variant="outline"
                      >
                        Fit
                      </Button>
                      <Button
                        className="da-gfs-mermaid-viewer__preset"
                        onClick={setActualSize}
                        size="sm"
                        variant="outline"
                      >
                        100%
                      </Button>
                      <div className="da-gfs-mermaid-viewer__zoom">
                        <div className="da-gfs-mermaid-viewer__zoom-controls">
                          <IconButton
                            aria-label="Zoom out"
                            className="da-gfs-mermaid-viewer__zoom-button"
                            disabled={zoom <= MIN_DIAGRAM_ZOOM}
                            label="Zoom out"
                            onClick={() => changeZoom('out')}
                            size="sm"
                          >
                            −
                          </IconButton>
                          <div className="da-gfs-mermaid-viewer__zoom-slider-wrap">
                            {zoomTooltipVisible ? (
                              <output
                                aria-hidden="true"
                                className="da-gfs-mermaid-viewer__zoom-tooltip"
                                style={{ left: zoomTooltipPosition }}
                              >
                                {sliderValue}%
                              </output>
                            ) : null}
                            <input
                              aria-label="Diagram zoom level"
                              aria-valuetext={`${sliderValue}%`}
                              className="da-gfs-mermaid-viewer__zoom-slider"
                              max={MAX_DIAGRAM_ZOOM * 100}
                              min={MIN_DIAGRAM_ZOOM * 100}
                              onBlur={() => setZoomTooltipVisible(false)}
                              onChange={event => {
                                zoomModeRef.current = 'manual'
                                setZoom(Number(event.currentTarget.value) / 100)
                              }}
                              onKeyDown={() => setZoomTooltipVisible(true)}
                              onKeyUp={() => setZoomTooltipVisible(false)}
                              onPointerCancel={() => setZoomTooltipVisible(false)}
                              onPointerDown={() => setZoomTooltipVisible(true)}
                              onPointerUp={() => setZoomTooltipVisible(false)}
                              step={1}
                              type="range"
                              value={sliderValue}
                            />
                          </div>
                          <IconButton
                            aria-label="Zoom in"
                            className="da-gfs-mermaid-viewer__zoom-button"
                            disabled={zoom >= MAX_DIAGRAM_ZOOM}
                            label="Zoom in"
                            onClick={() => changeZoom('in')}
                            size="sm"
                          >
                            +
                          </IconButton>
                        </div>
                      </div>
                      <IconButton
                        aria-label="Close diagram preview"
                        label="Close diagram preview"
                        onClick={closeViewer}
                        ref={closeRef}
                        size="sm"
                      >
                        <IconClose width={18} height={18} />
                      </IconButton>
                    </div>
                  </header>
                  <div
                    aria-label="Diagram canvas. Scroll to move around the diagram, hold Shift while scrolling for horizontal movement, and drag to pan."
                    className={`da-gfs-mermaid-viewer__viewport${zoom > fitScale ? ' is-zoomed' : ''}${dragging ? ' is-dragging' : ''}`}
                    onDoubleClick={fitDiagram}
                    onPointerCancel={handlePanEnd}
                    onPointerDown={handlePanStart}
                    onPointerMove={handlePanMove}
                    onPointerUp={handlePanEnd}
                    ref={viewportRef}
                    role="region"
                    tabIndex={0}
                  >
                    <img
                      alt={`Mermaid diagram at ${Math.round(zoom * 100)}% zoom`}
                      draggable={false}
                      height={
                        naturalSize ? Math.max(1, Math.round(naturalSize.height * zoom)) : undefined
                      }
                      onLoad={event => {
                        setNaturalSize({
                          width: event.currentTarget.naturalWidth,
                          height: event.currentTarget.naturalHeight,
                        })
                        updateFitScale()
                      }}
                      ref={viewerImageRef}
                      src={current.src}
                      width={
                        naturalSize ? Math.max(1, Math.round(naturalSize.width * zoom)) : undefined
                      }
                    />
                  </div>
                </section>
              </div>,
              viewerPortalContainer
            )
          : null}
      </div>
    )
  }
  if (current?.status === 'failed') {
    return (
      <>
        {code}
        <p className="da-gfs-markdown-mermaid__note">{RENDER_FAILED_NOTE}</p>
      </>
    )
  }
  return code
}

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type {
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
  PointerEvent as ReactPointerEvent,
  RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { Button, IconButton } from '@components/Common'
import { IconClose } from '@components/SidebarNav/icons'

const MIN_DIAGRAM_ZOOM = 0.01
const MAX_DIAGRAM_ZOOM = 4

type MermaidViewerProps = {
  pane: HTMLElement
  src: string | undefined
  fallback: ReactNode
  onClose: () => void
  viewerRef: RefObject<HTMLElement | null>
  closeButtonRef: RefObject<HTMLButtonElement | null>
}

function isNativeControl(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.closest('input, textarea, select, button, [contenteditable="true"]') !== null)
  )
}

export function MermaidViewer({
  pane,
  src,
  fallback,
  onClose,
  viewerRef,
  closeButtonRef,
}: MermaidViewerProps) {
  const viewerTitleId = useId()
  const [zoom, setZoom] = useState(1)
  const [fitScale, setFitScale] = useState(1)
  const [naturalSize, setNaturalSize] = useState<{
    src: string
    width: number
    height: number
  } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [zoomTooltipVisible, setZoomTooltipVisible] = useState(false)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const viewerImageRef = useRef<HTMLImageElement | null>(null)
  const zoomModeRef = useRef<'fit' | 'manual'>('fit')
  const dragRef = useRef<{
    pointerId: number
    x: number
    y: number
    left: number
    top: number
  } | null>(null)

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
    const viewport = viewportRef.current
    if (!viewport) return
    const observer = new ResizeObserver(updateFitScale)
    observer.observe(viewport)
    updateFitScale()
    return () => {
      observer.disconnect()
      dragRef.current = null
    }
  }, [updateFitScale])

  useLayoutEffect(() => {
    const drag = dragRef.current
    const viewport = viewportRef.current
    if (!drag) return
    dragRef.current = null
    setDragging(false)
    if (viewport?.hasPointerCapture(drag.pointerId)) viewport.releasePointerCapture(drag.pointerId)
  }, [src])

  const imageSize = naturalSize?.src === src ? naturalSize : null
  const closeViewer = useCallback(() => onClose(), [onClose])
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

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'Escape') {
      event.preventDefault()
      closeViewer()
      return
    }
    if (event.key === 'Tab' || isNativeControl(event.target)) return
    if (event.key === '+' || event.key === '=') {
      event.preventDefault()
      changeZoom('in')
    } else if (event.key === '-') {
      event.preventDefault()
      changeZoom('out')
    } else if (event.key === '0') {
      event.preventDefault()
      fitDiagram()
    }
  }

  const handlePanStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!src || event.button !== 0 || zoom <= fitScale) return
    const viewport = viewportRef.current
    if (!viewport) return
    try {
      viewport.setPointerCapture(event.pointerId)
    } catch {
      return
    }
    dragRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: viewport.scrollLeft,
      top: viewport.scrollTop,
    }
    setDragging(true)
    event.preventDefault()
  }

  const handlePanMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    const viewport = viewportRef.current
    if (!drag || drag.pointerId !== event.pointerId || !viewport) return
    viewport.scrollLeft = drag.left - (event.clientX - drag.x)
    viewport.scrollTop = drag.top - (event.clientY - drag.y)
  }

  const handlePanEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    setDragging(false)
  }

  const sliderValue = Math.min(
    MAX_DIAGRAM_ZOOM * 100,
    Math.max(MIN_DIAGRAM_ZOOM * 100, Math.round(zoom * 100))
  )
  const zoomTooltipPosition = `${((sliderValue - MIN_DIAGRAM_ZOOM * 100) / (MAX_DIAGRAM_ZOOM * 100 - MIN_DIAGRAM_ZOOM * 100)) * 100}%`

  return createPortal(
    <div className="da-gfs-mermaid-viewer">
      <section
        aria-labelledby={viewerTitleId}
        className="da-gfs-mermaid-viewer__region"
        onKeyDown={handleKeyDown}
        ref={viewerRef}
        role="region"
        tabIndex={-1}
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
              ref={closeButtonRef}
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
          onLostPointerCapture={handlePanEnd}
          onPointerCancel={handlePanEnd}
          onPointerDown={handlePanStart}
          onPointerMove={handlePanMove}
          onPointerUp={handlePanEnd}
          ref={viewportRef}
          role="region"
          tabIndex={0}
        >
          {src ? (
            <img
              alt={`Mermaid diagram at ${Math.round(zoom * 100)}% zoom`}
              draggable={false}
              height={imageSize ? Math.max(1, Math.round(imageSize.height * zoom)) : undefined}
              key={src}
              onLoad={event => {
                if (event.currentTarget !== viewerImageRef.current) return
                setNaturalSize({
                  src,
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                })
                updateFitScale()
              }}
              ref={viewerImageRef}
              src={src}
              width={imageSize ? Math.max(1, Math.round(imageSize.width * zoom)) : undefined}
            />
          ) : (
            fallback
          )}
        </div>
      </section>
    </div>,
    pane
  )
}

import { useId, useLayoutEffect, useState } from 'react'
import { GFS_MERMAID_LANGUAGE_CLASS } from '@constants/gfsMermaid'
import {
  GfsMermaidStageError,
  renderMermaidToDataUri,
  usesUnsupportedMermaidSettings,
} from '@lib/gfsMermaid'
import type { GfsMermaidDiagramProps, GfsMermaidDiagramState } from './types'

const RENDER_FAILED_NOTE = 'Diagram could not be rendered.'
const UNSUPPORTED_SETTINGS_NOTE = 'Diagram uses settings the preview does not support.'

/** One Mermaid fence in the accepted read-only Markdown document. */
export function MermaidDiagram({
  source,
  appearance = 'light',
  onOpenViewer,
  renderViewer,
}: GfsMermaidDiagramProps) {
  const fenceId = useId()
  const [state, setState] = useState<GfsMermaidDiagramState>({
    request: { source, appearance },
    result: null,
  })
  const { request } = state
  const matchesInput = request.source === source && request.appearance === appearance
  if (!matchesInput) {
    // Retire the result in the same render as the input change. A queued
    // result from a previous request cannot reappear if the input returns.
    setState({ request: { source, appearance }, result: null })
  }
  const unsupported = usesUnsupportedMermaidSettings(source)

  useLayoutEffect(() => {
    if (unsupported) return
    let active = true
    const publish = (result: NonNullable<GfsMermaidDiagramState['result']>) => {
      setState(current => (current.request === request ? { request, result } : current))
    }
    renderMermaidToDataUri(request.source, () => active, request.appearance).then(
      src => {
        if (active && src !== null) publish({ status: 'ready', src })
      },
      (error: unknown) => {
        if (!active) return
        const stage = error instanceof GfsMermaidStageError ? error.stage : 'render'
        const cause = error instanceof GfsMermaidStageError ? error.cause : error
        console.warn(
          `[GfsPreview] Mermaid diagram could not be rendered (stage: ${stage}): ${
            cause instanceof Error ? cause.name : typeof cause
          }`
        )
        publish({ status: 'failed' })
      }
    )
    return () => {
      // Native admission can resume before passive cleanup of this commit.
      active = false
    }
  }, [request, unsupported])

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

  const current = matchesInput ? state.result : null
  const src = current?.status === 'ready' ? current.src : undefined
  const fallback = (
    <>
      {code}
      {current?.status === 'failed' ? (
        <p className="da-gfs-markdown-mermaid__note">{RENDER_FAILED_NOTE}</p>
      ) : null}
    </>
  )
  return (
    <>
      <div className={src ? 'da-gfs-markdown-mermaid' : undefined} hidden={!src}>
        <button
          aria-label="Open Mermaid diagram preview"
          className="da-gfs-markdown-mermaid__open"
          disabled={!src}
          onClick={event => {
            if (src) onOpenViewer?.(fenceId, event.currentTarget)
          }}
          type="button"
        >
          {src ? <img alt="Mermaid diagram" src={src} /> : null}
        </button>
      </div>
      {src ? null : fallback}
      {renderViewer?.(fenceId, src, fallback)}
    </>
  )
}

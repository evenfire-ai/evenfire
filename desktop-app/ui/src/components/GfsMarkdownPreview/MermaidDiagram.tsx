import { useEffect, useState } from 'react'
import { GFS_MERMAID_LANGUAGE_CLASS } from '@constants/gfsMermaid'
import {
  GfsMermaidStageError,
  renderMermaidToDataUri,
  usesUnsupportedMermaidSettings,
} from '@lib/gfsMermaid'
import type { GfsMermaidDiagramProps, GfsMermaidDiagramResult } from './types'

const RENDER_FAILED_NOTE = 'Diagram could not be rendered.'
const UNSUPPORTED_SETTINGS_NOTE = 'Diagram uses settings the preview does not support.'

/** One Mermaid fence in the accepted read-only Markdown document. */
export function MermaidDiagram({ source, onOpenViewer }: GfsMermaidDiagramProps) {
  const [result, setResult] = useState<GfsMermaidDiagramResult | null>(null)
  const unsupported = usesUnsupportedMermaidSettings(source)

  useEffect(() => {
    if (unsupported) return
    let active = true
    renderMermaidToDataUri(source, () => active).then(
      src => {
        if (active && src !== null) setResult({ source, status: 'ready', src })
      },
      (error: unknown) => {
        // A stale render's failure is dropped because its source is no longer displayed.
        if (!active) return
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

  const current = result?.source === source ? result : null
  if (current?.status === 'ready') {
    return (
      <div className="da-gfs-markdown-mermaid">
        <button
          aria-label="Open Mermaid diagram preview"
          className="da-gfs-markdown-mermaid__open"
          onClick={event => {
            const opener = event.currentTarget
            const image = opener.querySelector('img')
            if (image) onOpenViewer?.(source, image, opener)
          }}
          type="button"
        >
          <img alt="Mermaid diagram" src={current.src} />
        </button>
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

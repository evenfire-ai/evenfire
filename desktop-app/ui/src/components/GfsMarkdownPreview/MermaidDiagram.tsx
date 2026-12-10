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
  const unsupported = usesUnsupportedMermaidSettings(source)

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
        <img alt="Mermaid diagram" src={current.src} />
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

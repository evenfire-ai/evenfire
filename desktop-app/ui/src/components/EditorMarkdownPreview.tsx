import { memo } from 'react'
import type { EditorEntryReadOwner } from '../lib/editor/entry'
import { Button } from './Common/Button'
import { GfsMarkdownContent } from './GfsMarkdownPreview/GfsMarkdownContent'
import { MarkdownFailureBoundary } from './MarkdownFailureBoundary'

type PreviewCapability = NonNullable<ReturnType<EditorEntryReadOwner['attachPreview']>>
const Markdown = memo(GfsMarkdownContent)

/** The caller owns the current mount and schedules a render after state changes. */
export function EditorMarkdownPreview({
  preview,
  onChange,
}: {
  preview: PreviewCapability
  onChange: () => void
}) {
  const current = preview.project()
  if (current.kind !== 'preview' && current.kind !== 'failed') return null
  const edit = () => {
    if (preview.project() !== current) return
    preview.edit()
    onChange()
  }
  return (
    <section aria-label="Markdown Preview">
      {current.kind === 'failed' ? (
        <p role="status">Could not display Markdown.</p>
      ) : (
        <MarkdownFailureBoundary
          revision={String(current.revision)}
          canShowFailure={() => preview.project() === current}
          presentation={{
            receipt: current.token,
            failed: false,
            onFailure: receipt => {
              if (receipt === current.token && preview.fail(receipt)) onChange()
            },
          }}
        >
          <Markdown source={current.text} />
        </MarkdownFailureBoundary>
      )}
      <Button onClick={edit}>Edit</Button>
    </section>
  )
}

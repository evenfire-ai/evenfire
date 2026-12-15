import { MARKDOWN_FORMATTING_CONTROLS } from '@constants/editorFormatting'

export function EditorMarkdownToolbarPlaceholder() {
  return (
    <div className="editor-formatting editor-loading-toolbar" aria-hidden="true">
      {MARKDOWN_FORMATTING_CONTROLS.map(control => (
        <span key={control.name} className="ui-icon-button ui-icon-button--xs">
          <span className="chat-skeleton-line" />
        </span>
      ))}
    </div>
  )
}

export function EditorLoadingSkeleton({ name }: { name: string }) {
  const markdown = /\.(?:md|markdown)$/i.test(name)
  return (
    <section className="page editor-workspace-page" aria-label="Editor">
      <p className="visually-hidden" role="status">
        Loading editor…
      </p>
      <div className="editor-header editor-loading-header" aria-hidden="true">
        <span className="chat-skeleton-line chat-skeleton-line--breadcrumb" />
        {/* The hidden labels keep the same wrapping as the loaded controls. */}
        <div className="editor-header-actions">
          {markdown && <span className="ui-button ui-button--sm">Preview</span>}
          <span className="ui-button ui-button--sm">Reload</span>
          <span className="ui-button ui-button--sm">Save</span>
        </div>
      </div>
      {markdown && <EditorMarkdownToolbarPlaceholder />}
      <div className="editor-markdown-source editor-loading-skeleton" aria-hidden="true">
        <div className="chat-loading-skeleton">
          <span className="chat-skeleton-line chat-loading-skeleton-row chat-loading-skeleton-row-title" />
          <span className="chat-skeleton-line chat-loading-skeleton-row" />
          <span className="chat-skeleton-line chat-loading-skeleton-row chat-loading-skeleton-row-short" />
        </div>
      </div>
    </section>
  )
}

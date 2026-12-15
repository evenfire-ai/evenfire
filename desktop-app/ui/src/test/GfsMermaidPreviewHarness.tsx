import { createRoot } from 'react-dom/client'
import { GfsMarkdownPreviewBody } from '@components/GfsMarkdownPreview'
import { renderMermaidToDataUri } from '@lib/gfsMermaid'
import '../styles.css'
import '../styles/tokens.css'

// Browser fixture for the GfsMermaidPreview browser tests: the real preview
// body, with `window.clerum.gfs.downloadPreview` stubbed by the test's init
// script. The adapter is also exposed so a test can render a source directly,
// bypassing the preview's directive gate, to check the locked configuration.
declare global {
  interface Window {
    __gfsMermaidRenderToDataUri?: typeof renderMermaidToDataUri
    __replaceGfsMarkdownPreview?: (markdown: string) => void
    __runGfsMermaidCorpus?: (
      sources: string[]
    ) => Promise<{ imageCount: number; elapsedMs: number; maxLongTaskMs: number | null }>
    __outsideControlClicks?: number
  }
}

window.__gfsMermaidRenderToDataUri = renderMermaidToDataUri
window.__runGfsMermaidCorpus = async sources => {
  const longTasks: number[] = []
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) longTasks.push(entry.duration)
  })
  const supportsLongTasks = PerformanceObserver.supportedEntryTypes.includes('longtask')
  if (supportsLongTasks) observer.observe({ type: 'longtask', buffered: true })
  const startedAt = performance.now()
  try {
    const dataUris = await Promise.all(sources.map(source => renderMermaidToDataUri(source)))
    if (dataUris.some(dataUri => dataUri === null))
      throw new Error('a current diagram was discarded')
    const container = document.getElementById('root')!
    container.replaceChildren(
      ...dataUris.map(dataUri => {
        const image = document.createElement('img')
        image.alt = 'Mermaid diagram'
        image.src = dataUri!
        return image
      })
    )
    await Promise.all(
      Array.from(container.querySelectorAll('img'), image => (image as HTMLImageElement).decode())
    )
    return {
      imageCount: container.querySelectorAll('img[alt="Mermaid diagram"]').length,
      elapsedMs: performance.now() - startedAt,
      maxLongTaskMs: longTasks.length ? Math.max(...longTasks) : null,
    }
  } finally {
    observer.disconnect()
  }
}
if (!window.clerum?.gfs?.downloadPreview) {
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    value: {
      gfs: {
        downloadPreview: async () => ({
          bytes: new TextEncoder().encode('# Runtime fixture').buffer,
        }),
      },
    },
  })
}
const root = createRoot(document.getElementById('root')!)
let contentVersion = 0

function renderPreview() {
  root.render(
    <>
      <button
        id="app-outside-control"
        onClick={() => {
          window.__outsideControlClicks = (window.__outsideControlClicks ?? 0) + 1
        }}
        type="button"
      >
        Application action
      </button>
      <input aria-label="Application text field" id="app-outside-input" />
      <section className="da-gfs-preview-page">
        <div className="da-gfs-preview-content">
          <GfsMarkdownPreviewBody
            byteLength={1}
            contentVersion={contentVersion}
            fileName="diagram.md"
            gfsUri="gfs://main/diagram"
          />
        </div>
      </section>
    </>
  )
}

window.__replaceGfsMarkdownPreview = markdown => {
  const bytes = new TextEncoder().encode(markdown).buffer
  window.clerum.gfs.downloadPreview = async () => ({
    resource: {
      drive: 'main',
      resourceId: 'diagram',
      parentResourceId: null,
      gfsUri: 'gfs://main/diagram',
      name: 'diagram.md',
      kind: 'file',
      pathCache: null,
      version: contentVersion,
    },
    bytes,
  })
  contentVersion += 1
  renderPreview()
}

if (new URLSearchParams(window.location.search).has('render-only')) {
  root.render(<main aria-label="Mermaid runtime measurement" />)
} else {
  renderPreview()
}

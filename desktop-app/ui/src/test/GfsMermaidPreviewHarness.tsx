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
  }
}
window.__gfsMermaidRenderToDataUri = renderMermaidToDataUri

createRoot(document.getElementById('root')!).render(
  <div className="da-gfs-markdown-preview-dialog__body">
    <GfsMarkdownPreviewBody byteLength={1} fileName="diagram.md" gfsUri="gfs://main/diagram" />
  </div>
)

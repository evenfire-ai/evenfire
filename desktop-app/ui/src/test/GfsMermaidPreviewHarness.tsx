import { createRoot } from 'react-dom/client'
import { GfsMarkdownPreviewBody } from '@components/GfsMarkdownPreview'
import { renderMermaidToDataUri } from '@lib/gfsMermaid'
import type { ThemeMode } from '@/uiTypes'
import '../styles.css'
import '../styles/tokens.css'

type BrowserTransferPreview = {
  resource: Awaited<ReturnType<typeof window.clerum.gfs.downloadPreview>>['resource']
  bytes: number[]
}

// Browser fixture for the GfsMermaidPreview browser tests: the real preview
// body, with `window.clerum.gfs.downloadPreview` stubbed by the test's init
// script. The adapter is also exposed so a test can render a source directly,
// bypassing the preview's directive gate, to check the locked configuration.
declare global {
  interface Window {
    __gfsMermaidRenderToDataUri?: typeof renderMermaidToDataUri
    __setGfsMermaidAppearance?: (appearance: ThemeMode) => void
    __replaceGfsMarkdownPreview?: (preview: BrowserTransferPreview) => void
    __mountPreviewPermissionNotice?: () => void
    __outsideControlClicks?: number
    __permissionRetryClicks?: number
  }
}
window.__gfsMermaidRenderToDataUri = renderMermaidToDataUri

const root = createRoot(document.getElementById('root')!)
let contentVersion = 0
let appearance: ThemeMode = 'light'

function renderPreview() {
  document.documentElement.dataset.theme = appearance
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
          <div className="da-gfs-preview-permission-notices" />
          <GfsMarkdownPreviewBody
            appearance={appearance}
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

window.__setGfsMermaidAppearance = next => {
  appearance = next
  renderPreview()
}

window.__replaceGfsMarkdownPreview = preview => {
  const download = {
    resource: preview.resource,
    bytes: new Uint8Array(preview.bytes).buffer,
  }
  window.clerum.gfs.downloadPreview = async () =>
    download as Awaited<ReturnType<typeof window.clerum.gfs.downloadPreview>>
  contentVersion += 1
  renderPreview()
}

window.__mountPreviewPermissionNotice = () => {
  const notice = document.createElement('div')
  notice.setAttribute('role', 'alert')
  notice.textContent = 'Could not verify file permissions.'
  const retry = document.createElement('button')
  retry.type = 'button'
  retry.textContent = 'Retry permission check'
  retry.addEventListener('click', () => {
    window.__permissionRetryClicks = (window.__permissionRetryClicks ?? 0) + 1
  })
  notice.append(retry)
  document.querySelector('.da-gfs-preview-permission-notices')?.append(notice)
}

renderPreview()

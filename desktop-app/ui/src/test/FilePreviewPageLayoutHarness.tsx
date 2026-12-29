import { useMemo } from 'react'
import { AuthContext, type AuthContextValue } from '@contexts/AuthContext'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { useWindowFocusBridge } from '@hooks/useWindowFocusBridge'
import { desktopQueryDefaults } from '@lib/queryClient'
import { FilePreviewPage } from '@pages/FilePreviewPage'
import '../styles.css'
import '../styles/tokens.css'

const authValue = {
  isAuthenticated: true,
  sessionGeneration: 0,
  me: {
    id: 'preview-layout-user',
    email: 'preview-layout@example.test',
    name: 'Preview Layout User',
    picture: null,
    teamId: 'preview-layout-team',
    teamName: 'Preview Layout Team',
    role: 'member',
  },
  runtimeConfigState: { envKey: 'preview-layout-test' },
} as unknown as AuthContextValue

function FilePreviewPageLayoutHarness() {
  useWindowFocusBridge()
  const query = new URLSearchParams(window.location.search)
  const fileName = query.get('name') ?? 'long.md'
  const unavailable = query.get('unavailable') === '1'
  const fileKind = fileName.endsWith('.png')
    ? 'image'
    : fileName.endsWith('.mp4')
      ? 'video'
      : 'markdown'
  const queryClient = useMemo(
    () =>
      new QueryClient({
        defaultOptions: {
          ...desktopQueryDefaults,
          queries: { ...desktopQueryDefaults.queries, retry: false },
        },
      }),
    []
  )

  return (
    <AuthContext.Provider value={authValue}>
      <QueryClientProvider client={queryClient}>
        <main className="app-shell">
          <section className="workspace-layout">
            <section className="content-panel">
              <button
                id="unrelated-application-control"
                onClick={() => {
                  window.__filePreviewLayoutOutsideClicks =
                    (window.__filePreviewLayoutOutsideClicks ?? 0) + 1
                }}
                type="button"
              >
                Application action
              </button>
              <FilePreviewPage
                gfsUri="gfs://main/preview-file"
                fileName={fileName}
                fileKind={fileKind}
                mimeType={
                  fileKind === 'image'
                    ? 'image/png'
                    : fileKind === 'video'
                      ? 'video/mp4'
                      : undefined
                }
                byteLength={1}
                unavailable={unavailable}
              />
            </section>
          </section>
        </main>
      </QueryClientProvider>
    </AuthContext.Provider>
  )
}

declare global {
  interface Window {
    __filePreviewLayoutOutsideClicks?: number
  }
}

createRoot(document.getElementById('root')!).render(<FilePreviewPageLayoutHarness />)

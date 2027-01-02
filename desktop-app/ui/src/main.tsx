import React from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './components/ArtifactsBadge.css'
import { reportCaughtRendererError } from './components/MarkdownFailureBoundary/caughtError'
import { AgentTaskTrackerProvider } from './contexts/AgentTaskTrackerContext'
import { installEditorCloseGuard } from './lib/editor/closeGuard'
import { editorDocumentOwner } from './lib/editor/documentOwner'
import { wrapPresentationInvalidation } from './lib/presentationInvalidation'
import { presentationLifetimeFor } from './lib/presentationLifetime'
import { desktopQueryClient } from './lib/queryClient'
import './styles.css'
import './styles/tokens.css'

// Establish the document-scoped owner before any presentation mounts.
const editorOwner = editorDocumentOwner(document)
editorOwner.bindReadRestrictionIngress(desktopQueryClient, () => {
  globalThis.reportError(new Error('Editor access restriction could not be applied'))
})
installEditorCloseGuard(window, editorOwner, window.clerum.window.onEditorCloseRefused)
editorOwner.bindInvalidation(callback =>
  window.clerum.sandboxUi.onSessionInvalidated(
    wrapPresentationInvalidation(editorOwner, presentationLifetimeFor(document), callback)
  )
)

createRoot(document.getElementById('root')!, { onCaughtError: reportCaughtRendererError }).render(
  <React.StrictMode>
    <QueryClientProvider client={desktopQueryClient}>
      <AgentTaskTrackerProvider>
        <App />
      </AgentTaskTrackerProvider>
    </QueryClientProvider>
  </React.StrictMode>
)

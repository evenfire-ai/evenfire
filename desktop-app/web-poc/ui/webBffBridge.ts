import { normalizeGfsResourceUri } from '@clerum/desktop-app-links'

/**
 * Thin Web BFF Adapter for `desktop-app/ui/src` (Option A + D1 POC).
 *
 * Unlike a client-side protocol re-implementation, this adapter holds ZERO
 * bearer tokens, ZERO RPC JWTs, and ZERO protocol parsing logic — every call
 * talks same-origin to our local Node Web BFF (`/bff/*`), which runs the
 * canonical `AuthClient`, `RpcProxyClient`, `RpcTokenManager`, and `ChatStore`.
 */

type Unsub = () => void
type AsyncUnsub = () => Promise<void>

const activeSources = new Set<EventSource>()

window.addEventListener('beforeunload', () => {
  for (const es of activeSources) es.close()
  activeSources.clear()
})

async function bffGet<T>(path: string): Promise<T> {
  const res = await fetch(`/bff${path}`, {
    method: 'GET',
    credentials: 'include',
    headers: { accept: 'application/json' },
  })
  const text = await res.text()
  const parsed = text ? JSON.parse(text) : undefined
  if (!res.ok) {
    throw new Error(parsed?.error || `BFF GET ${path} failed (${res.status})`)
  }
  return parsed as T
}

async function bffPost<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/bff${path}`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(body ?? {}),
  })
  const text = await res.text()
  const parsed = text ? JSON.parse(text) : undefined
  if (!res.ok) {
    throw new Error(parsed?.error || `BFF POST ${path} failed (${res.status})`)
  }
  return parsed as T
}

function bffSse<T>(path: string, onEvent: (event: T) => void): Promise<AsyncUnsub> {
  const es = new EventSource(`/bff${path}`, { withCredentials: true })
  activeSources.add(es)
  es.onmessage = msg => {
    if (!msg.data) return
    try {
      onEvent(JSON.parse(msg.data) as T)
    } catch {
      // Ignore non-JSON keepalives
    }
  }
  const stop: AsyncUnsub = async () => {
    es.close()
    activeSources.delete(es)
  }
  return Promise.resolve(stop)
}

async function downloadGfs(uri: string, maxBytes?: number, preview = false) {
  const response = await fetch(`/bff/gfs/${preview ? 'preview' : 'download'}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ uri, maxBytes }),
  })
  if (!response.ok) {
    const error = await response.json().catch(() => ({}))
    throw new Error(error.error || `File download failed (${response.status})`)
  }
  const resource = JSON.parse(decodeURIComponent(response.headers.get('x-gfs-resource') || ''))
  return { resource, bytes: await response.arrayBuffer() }
}

// Browser-owned files use opaque handles, never local filesystem paths.
const selectedFiles = new Map<string, File>()
const selectedFileHandles = new WeakMap<File, string>()
function retainBrowserFile(file: File): string {
  let handle = selectedFileHandles.get(file)
  if (!handle) {
    handle = `browser-file:${crypto.randomUUID()}`
    selectedFileHandles.set(file, handle)
  }
  selectedFiles.set(handle, file)
  return handle
}
async function startBrowserUpload(
  operation: 'create' | 'replace',
  target: string,
  name: string | undefined,
  fileHandle: string,
  drive = 'main',
  ifMatch?: number,
  resumeUploadId?: string
) {
  if (resumeUploadId) {
    const snapshot = await bffPost<{ session: unknown }>('/gfs/upload-resume', {
      uploadId: resumeUploadId,
    })
    return snapshot.session
  }
  const file = selectedFiles.get(fileHandle)
  if (!file) throw new Error('Please select the file again to upload it.')
  const params = new URLSearchParams({
    operation,
    target,
    name: name || file.name,
    drive,
    size: String(file.size),
  })
  if (ifMatch !== undefined) params.set('ifMatch', String(ifMatch))
  const response = await fetch(`/bff/gfs/upload-source?${params}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || 'Could not upload the selected file.')
  selectedFiles.delete(fileHandle)
  return result
}
async function finishBrowserUpload(
  operation: 'create' | 'replace',
  target: string,
  name: string | undefined,
  fileHandle: string,
  drive?: string,
  ifMatch?: number
) {
  const session = await startBrowserUpload(operation, target, name, fileHandle, drive, ifMatch)
  for (;;) {
    const snapshot = await bffPost<{
      state: string
      session: {
        uploadId: string
        state: string
        resultResourceId?: string
        resultVersion?: number
      }
      error?: string
    }>('/gfs/upload-snapshot', { uploadId: session.uploadId })
    if (!snapshot) throw new Error('Upload session ended. Please retry.')
    if (snapshot.state === 'completed') return snapshot.session
    if (['failed', 'aborted', 'suspended_auth'].includes(snapshot.state))
      throw new Error(snapshot.error || `Upload ${snapshot.state}.`)
    await new Promise(resolve => setTimeout(resolve, 300))
  }
}

const noopUnsub = (): Unsub => () => {}

export function installWebBffBridge(): void {
  const sessionClearedListeners = new Set<() => void>()
  let userNavGen = 1
  const incomingUri = normalizeGfsResourceUri(new URL(location.href).searchParams.get('gfs') || '')
  let pendingFileLinks = incomingUri
    ? [{ id: 1, uri: incomingUri, userNavigationGenerationAtActivation: userNavGen }]
    : []

  const clerum = {
    // ---------------- SHORTCUTS ----------------
    shortcuts: {
      onCommand: noopUnsub,
    },

    // ---------------- AUTH & RUNTIME CONFIG ----------------
    auth: {
      getSessionState: () => bffGet('/auth/session'),
      getSessionGeneration: async () => {
        const s = await bffGet<{ sessionGeneration?: number }>('/auth/session')
        return s.sessionGeneration ?? 1
      },
      getDependenciesHealth: () => bffGet('/auth/health'),
      getRuntimeConfigState: () => bffGet('/auth/runtime-config'),
      selectRuntimeConfig: (optionId: string) =>
        bffPost('/auth/runtime-config/select', { optionId }),
      selectRuntimeConfigForHandoff: async (optionId: string) => {
        const runtimeConfigState = await bffPost('/auth/runtime-config/select', { optionId })
        return { runtimeConfigState, sessionGeneration: 1 }
      },
      clearRuntimeConfigSelection: () => bffGet('/auth/runtime-config'),
      saveRuntimeConfig: (cfg: {
        appName?: string
        externalRestApiBaseUrl: string
        rpcProxyBaseUrl?: string
      }) => bffPost('/auth/runtime-config', cfg),
      deleteRuntimeConfig: (optionId: string) =>
        bffPost('/auth/runtime-config/delete', { optionId }),
      googleLogin: () => Promise.reject(new Error('Use email and password in this local Web POC.')),
      passwordLogin: (email: string, password: string) =>
        bffPost('/auth/password-login', { email, password }),
      getLoginMethods: () => bffGet('/auth/login-methods'),
      startBrowserSignIn: () =>
        Promise.reject(new Error('Browser OIDC is disabled in local Web POC.')),
      cancelBrowserSignIn: () => Promise.resolve({ attemptId: null, phase: 'idle' as const }),
      getBrowserSignInState: () => Promise.resolve({ attemptId: null, phase: 'idle' as const }),
      acknowledgeBrowserSignInResult: () =>
        Promise.resolve({ attemptId: null, phase: 'idle' as const }),
      onBrowserSignInChanged: noopUnsub,
      diagnoseLoginBackend: () => Promise.resolve(null),
      probeLocalhostReachable: () => Promise.resolve(false),
      openDeploymentDocs: () => {
        window.open('https://github.com/evenfire-ai/evenfire', '_blank', 'noopener,noreferrer')
        return Promise.resolve({ opened: true as const })
      },
      openHostedSignup: () => {
        window.open('https://evenfire.ai', '_blank', 'noopener,noreferrer')
        return Promise.resolve({ opened: true as const })
      },
      startDesktopSetup: () =>
        Promise.reject(new Error('Desktop setup is not needed in the Web App.')),
      openForgotPassword: () => Promise.resolve({ profileUiUrl: '' }),
      openProfileSettings: () => Promise.resolve({ profileUiUrl: '' }),
      completeDesktopSetup: () => bffGet('/auth/runtime-config'),
      onDesktopSetupToken: noopUnsub,
      onDesktopEnvironmentSetup: noopUnsub,
      getDesktopReleaseStatus: () =>
        Promise.resolve({
          checked: false,
          currentVersion: '0.12.1-web-poc',
          updateRequired: false,
          updateAvailable: false,
        }),
      getDesktopAppInfo: () =>
        Promise.resolve({
          name: 'Evenfire Web App (POC)',
          version: '0.12.1-web-poc',
          platform: 'web',
        }),
      openDesktopRelease: () => Promise.resolve({ opened: true as const }),
      onExternalLogout: noopUnsub,
      onSessionCleared: (cb: () => void) => {
        sessionClearedListeners.add(cb)
        return () => sessionClearedListeners.delete(cb)
      },
      logout: async () => {
        const res = await bffPost<{ ok: true; sessionGeneration: number }>('/auth/logout')
        for (const es of activeSources) es.close()
        activeSources.clear()
        return res
      },
    },

    // ---------------- TEAMS & ACCESS ----------------
    team: {
      list: () => bffGet('/team/list'),
      members: () => bffGet('/team/members'),
      directory: () => bffGet('/team/directory'),
      initialDirectory: () => bffGet('/team/initial-directory'),
      switch: (teamId: string) => bffPost('/team/switch', { teamId }),
    },

    agents: {
      listMine: () => bffGet('/agents/mine'),
    },

    access: {
      getCatalog: () => bffGet('/access/catalog'),
      refreshCatalog: () => bffPost('/access/refresh'),
    },

    // ---------------- RPC (CHAT, SESSIONS, APPROVALS, MODELS) ----------------
    rpc: {
      listServers: (hostRefs?: string[]) => bffPost('/rpc/list-servers', { hostRefs }),
      listConnectors: () => bffPost('/rpc/list-connectors'),
      invokeHostMessage: (
        hostRef: string,
        payload: unknown,
        hostRefs?: string[],
        options?: { async?: boolean }
      ) => bffPost('/rpc/invoke-host-message', { hostRef, payload, hostRefs, options }),
      getTaskResult: (hostRef: string, taskId: string, hostRefs?: string[]) =>
        bffPost('/rpc/get-task-result', { hostRef, taskId, hostRefs }),
      getHostStatus: (hostRef: string, hostRefs?: string[]) =>
        bffPost('/rpc/get-host-status', { hostRef, hostRefs }),
      prewarmHost: (hostRef: string, hostRefs?: string[]) =>
        bffPost('/rpc/prewarm-host', { hostRef, hostRefs }),
      getHostActivity: (
        hostRef: string,
        limit?: number,
        sinceEventId?: string,
        hostRefs?: string[]
      ) => bffPost('/rpc/get-host-activity', { hostRef, limit, sinceEventId, hostRefs }),
      subscribeHostStatus: (
        hostRef: string,
        _hostRefs: string[] | undefined,
        onEvent: (event: unknown) => void
      ) => bffSse(`/sse/host-status?hostRef=${encodeURIComponent(hostRef)}`, onEvent),
      subscribeHostActivity: (
        hostRef: string,
        _hostRefs: string[] | undefined,
        onEvent: (event: unknown) => void
      ) => bffSse(`/sse/host-activity?hostRef=${encodeURIComponent(hostRef)}`, onEvent),
      subscribeTaskProgress: (hostRef: string, taskId: string, onEvent: (event: unknown) => void) =>
        bffSse(
          `/sse/task-progress?hostRef=${encodeURIComponent(hostRef)}&taskId=${encodeURIComponent(taskId)}`,
          onEvent
        ),
      cancelTask: (hostRef: string, taskId: string) =>
        bffPost('/rpc/cancel-task', { hostRef, taskId }).then(() => undefined),
      approveToolCall: (
        hostRef: string,
        taskId: string,
        toolCallId: string,
        hostRefs?: string[],
        options?: unknown
      ) => bffPost('/rpc/approve-tool-call', { hostRef, taskId, toolCallId, hostRefs, options }),
      denyToolCall: (
        hostRef: string,
        taskId: string,
        toolCallId: string,
        reason: string,
        hostRefs?: string[],
        options?: unknown
      ) =>
        bffPost('/rpc/deny-tool-call', { hostRef, taskId, toolCallId, reason, hostRefs, options }),
      listArtifacts: (hostRef: string, hostRefs?: string[]) =>
        bffPost('/rpc/list-artifacts', { hostRef, hostRefs }),
      downloadArtifact: async (hostRef: string, filename: string, hostRefs?: string[]) => {
        const res = await fetch('/bff/rpc/download-artifact', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hostRef, filename, hostRefs }),
        })
        if (!res.ok) throw new Error(`Download failed (${res.status})`)
        return new Uint8Array(await res.arrayBuffer())
      },
      listSessions: (hostRef: string, hostRefs?: string[], query?: unknown) =>
        bffPost('/rpc/list-sessions', { hostRef, hostRefs, query }),
      loadSessionMessages: (
        hostRef: string,
        agent: string,
        chatId: string,
        hostRefs?: string[],
        query?: unknown
      ) => bffPost('/rpc/load-session-messages', { hostRef, agent, chatId, hostRefs, query }),
      getContextBreakdown: (hostRef: string, agent: string, chatId: string, hostRefs?: string[]) =>
        bffPost('/rpc/get-context-breakdown', { hostRef, agent, chatId, hostRefs }),
      getHostModels: (hostRef: string, chatId: string, hostRefs?: string[]) =>
        bffPost('/rpc/get-host-models', { hostRef, chatId, hostRefs }),
      setHostModel: (
        hostRef: string,
        chatId: string,
        model: string,
        hostRefs?: string[],
        expectedRevision?: number
      ) => bffPost('/rpc/set-host-model', { hostRef, chatId, model, hostRefs, expectedRevision }),
      renameSession: (hostRef: string, agent: string, chatId: string, title: string) =>
        bffPost('/rpc/rename-session', { hostRef, agent, chatId, title }),
      setApprovalMode: (hostRef: string, agent: string, chatId: string, mode: string) =>
        bffPost('/rpc/set-approval-mode', { hostRef, agent, chatId, mode }),
      getTokenMetadata: () => bffGet('/rpc/token-metadata'),
      connectMcpServer: () => Promise.reject(new Error('MCP OAuth connect coming in Phase 2.')),
      disconnectMcpServer: () => Promise.resolve({ confirmed: false }),
      onMcpOauthCompleted: noopUnsub,
    },

    // ---------------- CANONICAL CHAT STORE (SERVER-SCOPED PER USER) ----------------
    chat: {
      list: (agentRef: string) => bffPost('/chat/list', { agentRef }),
      create: (agentRef: string, chatId: string) => bffPost('/chat/create', { agentRef, chatId }),
      rename: (agentRef: string, chatId: string, title: string, bindingGeneration: number) =>
        bffPost('/chat/rename', { agentRef, chatId, title, bindingGeneration }).then(
          () => undefined
        ),
      getBindingGeneration: async () =>
        (await bffPost<{ generation: number }>('/chat/get-binding-generation')).generation,
      captureDeleteFence: (expectedAuthorityScope: unknown) =>
        bffPost('/chat/capture-delete-fence', { expectedAuthorityScope }),
      delete: (agentRef: string, chatId: string, fence: unknown) =>
        bffPost('/chat/delete', { agentRef, chatId, fence }),
      loadMessages: (agentRef: string, chatId: string, limit?: number, offset?: number) =>
        bffPost('/chat/load-messages', { agentRef, chatId, limit, offset }),
      appendMessages: (agentRef: string, chatId: string, messages: unknown[]) =>
        bffPost('/chat/append-messages', { agentRef, chatId, messages }).then(() => undefined),
      upsertMessages: (agentRef: string, chatId: string, messages: unknown[]) =>
        bffPost('/chat/upsert-messages', { agentRef, chatId, messages }).then(() => undefined),
      removeMessages: async (agentRef: string, chatId: string, messageIds: string[]) =>
        (
          await bffPost<{ removed: number }>('/chat/remove-messages', {
            agentRef,
            chatId,
            messageIds,
          })
        ).removed,
      replaceMessages: (agentRef: string, chatId: string, messages: unknown[], options?: unknown) =>
        bffPost('/chat/replace-messages', { agentRef, chatId, messages, options }).then(
          () => undefined
        ),
      backfillCounters: (agentRef: string, chatId: string, messages: unknown[]) =>
        bffPost('/chat/backfill-counters', { agentRef, chatId, messages }).then(() => undefined),
      getLastActive: async (agentRef: string) =>
        (await bffPost<{ chatId: string | null }>('/chat/get-last-active', { agentRef })).chatId,
      setLastActive: (agentRef: string, chatId: string) =>
        bffPost('/chat/set-last-active', { agentRef, chatId }).then(() => undefined),
      getIndex: (agentRef: string) => bffPost('/chat/get-index', { agentRef }),
      reconcileServerSessions: async (agentRef: string, sessions: unknown[]) =>
        (
          await bffPost<{ updated: number }>('/chat/reconcile-server-sessions', {
            agentRef,
            sessions,
          })
        ).updated,
      dismissOnboarding: (agentRef: string) =>
        bffPost('/chat/dismiss-onboarding', { agentRef }).then(() => undefined),
      markUnreadTerminal: (agentRef: string, chatId: string) =>
        bffPost('/chat/mark-unread-terminal', { agentRef, chatId }).then(() => undefined),
      clearUnreadTerminal: (agentRef: string, chatId: string) =>
        bffPost('/chat/clear-unread-terminal', { agentRef, chatId }).then(() => undefined),
    },

    // ---------------- NOTIFICATIONS & APPROVALS ----------------
    approvals: {
      listPending: () => bffGet('/approvals/pending'),
      decide: (approvalId: string, decision: 'approve' | 'deny', note?: string) =>
        bffPost('/approvals/decide', { approvalId, decision, note }),
    },

    notifications: {
      subscribe: (onEvent: (event: unknown) => void) => bffSse('/sse/notifications', onEvent),
      status: () =>
        Promise.resolve({
          active: 1,
          open: 1,
          connecting: 0,
          error: 0,
          approvalRequested: 0,
          snapshot: 0,
          updated: 0,
        }),
      isSupported: () => Promise.resolve(false),
      show: (payload: { id: string }) => Promise.resolve({ supported: false, id: payload.id }),
      onClick: noopUnsub,
      onAction: noopUnsub,
      onFailed: noopUnsub,
      ack: () => Promise.resolve({ ok: true, status: 'acked' }),
    },

    notificationPreferences: {
      get: () =>
        bffGet('/notification-preferences').catch(() => ({
          preferredMedium: null,
          channelFallbackEnabled: false,
        })),
      update: (body: unknown) => Promise.resolve(body),
    },

    socialChannels: {
      getSummary: () => Promise.resolve({ targets: [], accounts: [] }),
    },

    // ---------------- EVENDRIVE (BASIC READ-ONLY IN PHASE 1 POC) ----------------
    gfs: {
      getUserNavigationGeneration: () => userNavGen,
      advanceUserNavigationGeneration: () => {
        userNavGen += 1
        return userNavGen
      },
      listPendingDeepLinks: () => Promise.resolve({ links: [...pendingFileLinks] }),
      clearPendingDeepLinks: () => {
        const count = pendingFileLinks.length
        pendingFileLinks = []
        return Promise.resolve(count)
      },
      acknowledgeDeepLink: (id: number) => {
        pendingFileLinks = pendingFileLinks.filter(link => link.id !== id)
        return Promise.resolve(true)
      },
      onDeepLink: noopUnsub,
      copyDeepLink: async (uri: string) => {
        const canonical = normalizeGfsResourceUri(uri)
        if (!canonical) throw new Error('Invalid file link.')
        const url = new URL('/app', location.origin)
        url.searchParams.set('gfs', canonical)
        await navigator.clipboard.writeText(url.href)
        return { url: url.href }
      },
      listAccessible: (drive?: string, cursor?: string) =>
        bffPost('/gfs/list-accessible', { drive, cursor }),
      listChildren: (resourceId: string, drive?: string, cursor?: string) =>
        bffPost('/gfs/list-children', { resourceId, drive, cursor }),
      resolve: (uri: string) => bffPost('/gfs/resolve', { uri }),
      resolveForNavigation: async (uri: string) => {
        const generation = userNavGen
        try {
          const resource = await bffPost('/gfs/resolve', { uri })
          return generation === userNavGen
            ? { status: 'resolved', resource }
            : { status: 'superseded' }
        } catch {
          return { status: 'unavailable' }
        }
      },
      affordances: (resourceId: string, drive?: string) =>
        bffPost('/gfs/affordances', { resourceId, drive }),
      download: (uri: string, options?: { maxBytes?: number }) =>
        downloadGfs(uri, options?.maxBytes),
      downloadPreview: (uri: string, maxBytes: number) => downloadGfs(uri, maxBytes, true),
      zipStream: {
        start: () => Promise.reject(new Error('Folder zip coming in Phase 2.')),
        append: () => Promise.resolve(undefined),
        appendFromUri: () => Promise.resolve(undefined),
        finish: () => Promise.resolve({ cancelled: true }),
        abort: () => Promise.resolve(undefined),
      },
      createFolder: () => Promise.reject(new Error('EvenDrive writes coming in Phase 2.')),
      createFile: () => Promise.reject(new Error('EvenDrive writes coming in Phase 2.')),
      createFileFromPath: (parent: string, name: string, handle: string, drive?: string) =>
        finishBrowserUpload('create', parent, name, handle, drive),
      startFileUpload: (
        parent: string,
        name: string,
        handle: string,
        drive?: string,
        resumeUploadId?: string
      ) => startBrowserUpload('create', parent, name, handle, drive, undefined, resumeUploadId),
      startFileReplace: (
        target: string,
        handle: string,
        drive?: string,
        ifMatch?: number,
        resumeUploadId?: string
      ) => startBrowserUpload('replace', target, undefined, handle, drive, ifMatch, resumeUploadId),
      getUploadSnapshot: (uploadId: string) => bffPost('/gfs/upload-snapshot', { uploadId }),
      listUploadSessions: () => bffPost('/gfs/upload-list'),
      pauseUpload: (uploadId: string) => bffPost('/gfs/upload-pause', { uploadId }),
      resumeUpload: (uploadId: string) => bffPost('/gfs/upload-resume', { uploadId }),
      cancelUpload: (uploadId: string) => bffPost('/gfs/upload-cancel', { uploadId }),
      replaceFile: () => Promise.reject(new Error('EvenDrive writes coming in Phase 2.')),
      replaceFileFromPath: (target: string, handle: string, drive?: string, ifMatch?: number) =>
        finishBrowserUpload('replace', target, undefined, handle, drive, ifMatch),
      getPathForFile: retainBrowserFile,
      renameResource: () => Promise.reject(new Error('EvenDrive writes coming in Phase 2.')),
      moveResource: () => Promise.reject(new Error('EvenDrive writes coming in Phase 2.')),
      deleteResource: (resourceId: string, drive?: string, ifMatch?: number) =>
        bffPost('/gfs/delete', { resourceId, drive, ifMatch }),
      grant: (
        resourceId: string,
        subjectKeys: string[],
        bits: string[],
        drive?: string,
        inherit?: boolean
      ) => bffPost('/gfs/grant', { resourceId, subjectKeys, bits, drive, inherit }),
      listGrants: (resourceId: string, drive?: string) =>
        bffPost('/gfs/list-grants', { resourceId, drive }),
      revokeGrant: (id: string) => bffPost('/gfs/revoke-grant', { id }),
      listShares: (resourceId: string, drive?: string) =>
        bffPost('/gfs/list-shares', { resourceId, drive }),
      revokeShare: (id: string) => bffPost('/gfs/revoke-share', { id }),
      createShare: (resourceId: string, subjectKeys: string[], drive?: string) =>
        bffPost('/gfs/create-share', { resourceId, subjectKeys, drive }),
    },

    gfsWatch: {
      open: async (onEvent: (event: unknown) => void, initial: unknown) => {
        const id = crypto.randomUUID()
        let stopped = false
        let current = initial
        let readyResolve: () => void = () => {}
        const ready = new Promise<void>(resolve => {
          readyResolve = resolve
        })
        const stop = await bffSse<{ type: string }>(`/gfs/watch?id=${id}`, event => {
          if (event.type === 'web.ready') {
            readyResolve()
            if (!stopped)
              void bffPost('/gfs/watch-subscriptions', { id, request: current }).catch(() =>
                onEvent({ type: 'accessChanged' })
              )
          } else onEvent(event)
        })
        return {
          sessionExpired: false,
          setSubscriptions: async (request: unknown) => {
            current = request
            await ready
            if (stopped) return { sessionExpired: false }
            return bffPost('/gfs/watch-subscriptions', { id, request })
          },
          close: async () => {
            stopped = true
            readyResolve()
            await stop()
          },
        }
      },
    },

    // ---------------- DESKTOP-ONLY STUBS (APPS HIDDEN ON WEB) ----------------
    sandboxUi: {
      listApps: () => Promise.resolve({ apps: [] }),
      mintSession: () => Promise.reject(new Error('Sandbox UI apps are Desktop-only.')),
      open: () => Promise.resolve(undefined),
      close: () => Promise.resolve(undefined),
      reload: () => Promise.resolve(undefined),
      copyDeepLink: () => Promise.resolve({ copied: false }),
      listPendingDeepLinks: () => Promise.resolve([]),
      clearPendingDeepLinks: () => Promise.resolve(undefined),
      acknowledgeDeepLink: () => Promise.resolve(undefined),
      setBounds: () => Promise.resolve(undefined),
      setVisible: () => Promise.resolve(undefined),
      capturePreview: () => Promise.resolve(null),
      findInPage: () => Promise.resolve(undefined),
      stopFindInPage: () => Promise.resolve(undefined),
      focusActive: () => Promise.resolve(undefined),
      onFindResult: noopUnsub,
      onDeepLink: noopUnsub,
      onSessionInvalidated: noopUnsub,
      onReleased: noopUnsub,
      onRefreshError: noopUnsub,
      onRefreshRecovered: noopUnsub,
      onTitleChanged: noopUnsub,
    },

    pluginSdk: {
      onConsentRequested: noopUnsub,
      onConsentCancelled: noopUnsub,
      onOpenGfsResource: noopUnsub,
      onNotificationClicked: noopUnsub,
      resolveConsent: () => Promise.resolve(undefined),
      listGrants: () => Promise.resolve([]),
      revoke: () => Promise.resolve(undefined),
      activity: () => Promise.resolve([]),
      clearActivity: () => Promise.resolve(undefined),
      setTheme: () => Promise.resolve(undefined),
    },

    sharedFiles: {
      listAttached: () => Promise.resolve({ items: [] }),
      listDirectory: () => Promise.resolve({ items: [] }),
      download: () => Promise.resolve({ cancelled: true }),
    },

    workflows: {
      list: () => Promise.resolve({ items: [] }),
      read: () => Promise.resolve(null),
      health: () => Promise.resolve({ ok: false }),
      trigger: () => Promise.reject(new Error('Workflows coming in Phase 2.')),
      runs: () => Promise.resolve({ items: [] }),
      listRunArtifacts: () => Promise.resolve({ items: [] }),
      downloadRunArtifact: () => Promise.resolve({ cancelled: true }),
    },

    desktop: {
      openWindow: () => Promise.reject(new Error('Remote desktop window is Desktop-only.')),
      closeWindow: () => Promise.resolve(undefined),
      getStatus: () => Promise.resolve({ status: 'unavailable' }),
      onWindowClosed: noopUnsub,
    },

    // ---------------- BROWSER WINDOW & APP ----------------
    app: {
      openUrl: (url: string) => {
        window.open(url, '_blank', 'noopener,noreferrer')
        return Promise.resolve(undefined)
      },
      rendererReady: () => Promise.resolve(undefined),
    },

    window: {
      getVisibility: () =>
        Promise.resolve({
          visible: document.visibilityState === 'visible',
          focused: document.hasFocus(),
        }),
      getControlsState: () => Promise.resolve({ fullscreen: false, maximized: false }),
      minimize: () => Promise.resolve(undefined),
      toggleMaximize: () => Promise.resolve(undefined),
      close: () => Promise.resolve(undefined),
      onVisibilityChange: (cb: (s: { visible: boolean; focused: boolean }) => void) => {
        const emit = () =>
          cb({
            visible: document.visibilityState === 'visible',
            focused: document.hasFocus(),
          })
        document.addEventListener('visibilitychange', emit)
        window.addEventListener('focus', emit)
        window.addEventListener('blur', emit)
        return () => {
          document.removeEventListener('visibilitychange', emit)
          window.removeEventListener('focus', emit)
          window.removeEventListener('blur', emit)
        }
      },
      onControlsStateChange: noopUnsub,
    },

    system: {
      onResume: (cb: () => void) => {
        const onOnline = () => cb()
        window.addEventListener('online', onOnline)
        return () => window.removeEventListener('online', onOnline)
      },
    },
  }

  Object.defineProperty(window, 'clerum', {
    value: Object.freeze(clerum),
    configurable: false,
    writable: false,
  })

  Object.defineProperty(window, '__EVENFIRE_WEB_POC__', {
    value: Object.freeze({
      getAdminConsoleUrl: async (): Promise<string> => {
        const res = await bffGet<{ url: string }>('/web-poc/admin-console-url')
        return res.url
      },
      openAdminConsole: async (): Promise<string> => {
        const res = await bffGet<{ url: string }>('/web-poc/admin-console-url')
        window.location.assign(res.url)
        return res.url
      },
    }),
    configurable: false,
    writable: false,
  })
}

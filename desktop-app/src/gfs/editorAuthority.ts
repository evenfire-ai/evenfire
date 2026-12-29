/** The service identity used to fence editor work, independent of profile labels. */
export type EditorServiceBinding = {
  environmentKey: string
  restRouteBase: string
  configuredRpcOrigin: string | null
}

/** An invalid configured service remains usable by existing callers but cannot authorize editor work. */
export function editorServiceBinding(
  environmentKey: string,
  configuredRest: string,
  configuredRpc: string
): EditorServiceBinding | null {
  try {
    const rest = new URL(configuredRest)
    if (
      !environmentKey ||
      !['http:', 'https:'].includes(rest.protocol) ||
      rest.username ||
      rest.password
    ) {
      return null
    }
    return {
      environmentKey,
      restRouteBase: configuredRest.replace(/\/+$/, ''),
      configuredRpcOrigin: configuredRpc ? new URL(configuredRpc).origin : null,
    }
  } catch {
    // Invalid bindings deny editor authority without changing existing login or configuration behavior.
    return null
  }
}

/** Editor requests compare the exact service fence, not a profile label or normalized URL. */
export function sameEditorService(
  left: EditorServiceBinding,
  right: EditorServiceBinding
): boolean {
  return (
    left.environmentKey === right.environmentKey &&
    left.restRouteBase === right.restRouteBase &&
    left.configuredRpcOrigin === right.configuredRpcOrigin
  )
}

/** Immutable renderer workspace identity; it identifies work but supplies no authority. */
export type EditorWorkspaceFence = {
  rendererDocumentId: string
  workspaceIncarnation: string
  sandboxUiSessionEpoch: number
  accountId: string
  editorService: EditorServiceBinding
  birthSessionGeneration: number
}

/** Main-owned snapshot taken at IPC receipt; no session token is captured here. */
export type EditorRequestReceipt = {
  workspace: EditorWorkspaceFence
  profileId: string | null
  committedTeamId: string | null
  sessionGeneration: number
  isDocumentCurrent: () => boolean
}

/** Translate the tighter same-host receipt bound to this process's monotonic clock. */
export function editorDeadlineAtReceipt(
  remainingMs: number,
  wallCutoffMs: number,
  wallNowMs: number,
  monotonicNowMs: number,
  configuredLimitMs: number
): number | null {
  if (
    ![remainingMs, wallCutoffMs, wallNowMs, monotonicNowMs, configuredLimitMs].every(
      Number.isFinite
    )
  )
    return null
  const remaining = Math.min(remainingMs, wallCutoffMs - wallNowMs, configuredLimitMs)
  return remaining > 0 ? monotonicNowMs + remaining : null
}

/** Do not coerce or omit an editor's conditional version. */
export function isEditorIfMatch(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Construct the same raw route as the transport, rejecting prefixes that hide its suffix. */
export function editorRouteUrl(restRouteBase: string, route: string): string {
  try {
    const base = new URL(restRouteBase)
    const requested = new URL(route, base.origin)
    const raw = `${restRouteBase}${route}`
    const actual = new URL(raw)
    const expectedPath = new URL(
      `${base.pathname.replace(/\/+$/, '')}${requested.pathname}`,
      base.origin
    ).pathname
    if (
      !['http:', 'https:'].includes(base.protocol) ||
      base.username ||
      base.password ||
      actual.origin !== base.origin ||
      actual.pathname !== expectedPath ||
      actual.search !== requested.search ||
      actual.hash !== ''
    ) {
      throw new Error('invalid_editor_route')
    }
    return raw
  } catch {
    // A malformed or differently parsed route cannot establish original-route evidence.
    throw new Error('invalid_editor_route')
  }
}

/** Untrusted invocation identifiers and the original renderer budget. */
export type EditorInvocation = {
  workspace: EditorWorkspaceFence
  entryIncarnation: string
  requestId: string
  drive: string
  resourceId: string
  remainingMs: number
  wallCutoffMs: number
}

export type EditorSaveInput = EditorInvocation & {
  text: string
  codec: import('./editorTextCodec.js').EditorTextCodec
  ifMatch: number
}

export type EditorReadInput = EditorInvocation & { uri: string }

export type EditorCandidateInput = {
  workspace: EditorWorkspaceFence
  requestId: string
  uri: string
  remainingMs: number
  wallCutoffMs: number
}

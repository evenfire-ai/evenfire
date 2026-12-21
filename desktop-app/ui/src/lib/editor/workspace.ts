/** Workspace identity orders editor lifetimes; it does not establish authorization. */
export type EditorWorkspaceService = Readonly<{
  environmentKey: string
  restRouteBase: string
  configuredRpcOrigin: string | null
}>

export type EditorWorkspaceIdentity = Readonly<{
  rendererDocumentId: string
  workspaceIncarnation: string
  sandboxUiSessionEpoch: number
  accountId: string
  editorService: EditorWorkspaceService
  birthSessionGeneration: number
}>

export type EditorSessionPublication = Readonly<{
  sandboxUiSessionEpoch: number
  accountId: string
  editorService: EditorWorkspaceService
  sessionGeneration: number
}>

export type EditorWorkspace = Readonly<{
  identity: EditorWorkspaceIdentity
  generationFloor: number
}>

function counter(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

function validService(value: EditorWorkspaceService): boolean {
  if (
    !value ||
    typeof value.environmentKey !== 'string' ||
    !value.environmentKey ||
    typeof value.restRouteBase !== 'string' ||
    !value.restRouteBase ||
    (value.configuredRpcOrigin !== null && typeof value.configuredRpcOrigin !== 'string')
  )
    return false
  try {
    const rest = new URL(value.restRouteBase)
    if (!['http:', 'https:'].includes(rest.protocol) || rest.username || rest.password) return false
    // URL.origin is the Main producer's projection; opaque URL origins serialize as "null".
    return (
      value.configuredRpcOrigin === null ||
      value.configuredRpcOrigin === 'null' ||
      new URL(value.configuredRpcOrigin).origin === value.configuredRpcOrigin
    )
  } catch {
    return false
  }
}

function sameService(a: EditorWorkspaceService, b: EditorWorkspaceService): boolean {
  return (
    a.environmentKey === b.environmentKey &&
    a.restRouteBase === b.restRouteBase &&
    a.configuredRpcOrigin === b.configuredRpcOrigin
  )
}

/** The caller supplies an already accepted authenticated birth and a fresh local incarnation. */
export function createWorkspace(identity: EditorWorkspaceIdentity): EditorWorkspace {
  if (
    !identity ||
    !identity.rendererDocumentId ||
    !identity.workspaceIncarnation ||
    typeof identity.accountId !== 'string' ||
    !identity.accountId ||
    !counter(identity.sandboxUiSessionEpoch) ||
    !counter(identity.birthSessionGeneration) ||
    !validService(identity.editorService)
  )
    throw new Error('invalid editor workspace identity')
  return {
    identity: { ...identity, editorService: { ...identity.editorService } },
    generationFloor: identity.birthSessionGeneration,
  }
}

/**
 * Classify an applicable authenticated publication. A replacement still requires the
 * caller's trusted publication and local-incarnation checks; this function grants no access.
 */
export function acceptWorkspacePublication(
  workspace: EditorWorkspace,
  publication: EditorSessionPublication
): { kind: 'retain'; workspace: EditorWorkspace } | { kind: 'replace' } | { kind: 'reject' } {
  if (
    !publication ||
    !counter(publication.sandboxUiSessionEpoch) ||
    !counter(publication.sessionGeneration) ||
    typeof publication.accountId !== 'string' ||
    !publication.accountId ||
    !validService(publication.editorService) ||
    publication.sessionGeneration < workspace.generationFloor
  )
    return { kind: 'reject' }
  const identity = workspace.identity
  if (publication.sandboxUiSessionEpoch < identity.sandboxUiSessionEpoch) return { kind: 'reject' }
  if (publication.sandboxUiSessionEpoch > identity.sandboxUiSessionEpoch) return { kind: 'replace' }
  if (
    publication.accountId !== identity.accountId ||
    !sameService(publication.editorService, identity.editorService)
  )
    return { kind: 'reject' }
  return {
    kind: 'retain',
    workspace: { ...workspace, generationFloor: publication.sessionGeneration },
  }
}

/** A qualified invalidation retires only its exact workspace and never compares epoch to generation. */
export function invalidateWorkspace(
  workspace: EditorWorkspace,
  rendererDocumentId: string,
  workspaceIncarnation: string,
  sessionGeneration: number
): { kind: 'ignore' } | { kind: 'retire'; generationFloor: number } {
  if (
    rendererDocumentId !== workspace.identity.rendererDocumentId ||
    workspaceIncarnation !== workspace.identity.workspaceIncarnation ||
    !counter(sessionGeneration) ||
    sessionGeneration <= workspace.identity.birthSessionGeneration
  )
    return { kind: 'ignore' }
  return { kind: 'retire', generationFloor: Math.max(workspace.generationFloor, sessionGeneration) }
}

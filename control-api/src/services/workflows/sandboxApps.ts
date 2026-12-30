import { asRecord, getResourceName, getResourceNamespace } from './workflowRecipeAccessService.js'

/** A recipe with a UI, as the Desktop App picker shows it. */
export interface SandboxApp {
  appRef: string
  title?: string
  icon?: string
  defaultPath: string
  phase: string | null
  ready: boolean
  updatedAt: string | null
}

export const textOrNull = (value: unknown): string | null =>
  typeof value === 'string' ? value : null

/**
 * `ready` is the weak `active` phase, not whether the UI can be routed: that is
 * checked when the app is opened.
 */
export function projectSandboxApp(recipe: Record<string, unknown>): SandboxApp {
  const ui = asRecord(asRecord(recipe.spec)?.ui)
  const status = asRecord(recipe.status)
  const title = textOrNull(ui?.title)
  const icon = textOrNull(ui?.icon)
  const phase = textOrNull(status?.phase)
  return {
    appRef: `${getResourceNamespace(recipe)}/${getResourceName(recipe)}`,
    ...(title !== null ? { title } : {}),
    ...(icon !== null ? { icon } : {}),
    defaultPath: textOrNull(ui?.defaultPath) ?? '/',
    phase,
    ready: phase?.trim().toLowerCase() === 'active',
    updatedAt:
      textOrNull(status?.lastReconciledAt) ??
      textOrNull(asRecord(recipe.metadata)?.creationTimestamp),
  }
}

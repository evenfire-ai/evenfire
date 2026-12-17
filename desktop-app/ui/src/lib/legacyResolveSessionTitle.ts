import type { PendingRename } from '@lib/resolveSessionTitle'

/**
 * The resolver rows used while they still stored a resolved title, kept only
 * for the merge and the hydration until they keep their title sources instead.
 */

type LegacyTitleSource = 'server' | 'local' | 'placeholder'

export interface LegacyResolveSessionTitleInput {
  /** Whether the client has this session in its local chat cache/index. */
  inCache: boolean
  /** The local cache title (only meaningful when `inCache`). */
  localTitle?: string
  /** The sanitized server title, if the host reported one. */
  serverTitle?: string
  /** Local rename state for this session. Always 'none' in Fase A. */
  pendingRename: PendingRename
  /** Placeholder to show for a server-only session with no title (case B). */
  placeholder: string
}

interface LegacyResolvedSessionTitle {
  title: string
  source: LegacyTitleSource
}

function hasText(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0
}

export function resolveLegacySessionTitle(
  input: LegacyResolveSessionTitleInput
): LegacyResolvedSessionTitle {
  const hasServer = hasText(input.serverTitle)
  const hasLocal = input.inCache && hasText(input.localTitle)

  // E/F: a pending local rename wins over the server until it is confirmed.
  // (Fase B; in Fase A `pendingRename` is always 'none' so this never fires.)
  if (input.pendingRename !== 'none' && hasLocal) {
    return { title: input.localTitle as string, source: 'local' }
  }

  // A/C: server-authoritative when it has a title and nothing local is pending.
  if (hasServer) {
    return { title: input.serverTitle as string, source: 'server' }
  }

  // D: a cached local name survives as fallback when the server has none.
  if (hasLocal) {
    return { title: input.localTitle as string, source: 'local' }
  }

  // B: server-only session with no title yet.
  return { title: input.placeholder, source: 'placeholder' }
}

import {
  buildGfsResourceLinks,
  isLocalOnlyProfileUiOrigin,
  normalizeProfileUiOrigin,
} from '@clerum/desktop-app-links'
import { emitLog } from '@clerum/workflow-runtime-core'
import type { PublishedWorkflowOutput } from './gfsOutputPublisher'

/** Coordinator env that carries the profile-ui origin used for EvenDrive web links. */
export const COORDINATOR_PROFILE_UI_ENV = Object.freeze({
  baseUrl: 'EVENFIRE_WORKFLOW_PROFILE_UI_BASE_URL',
  allowLoopback: 'EVENFIRE_WORKFLOW_ALLOW_LOOPBACK_PROFILE_UI',
})

export type LoggedWorkflowOutput = PublishedWorkflowOutput & { webLink?: string }

/**
 * The profile-ui origin to build web links with, or null when there is none to
 * trust. A local-only origin (loopback, 0.0.0.0, *.localhost) only works on the
 * machine that serves it, so a link built from it would point the reader at
 * their own computer: it counts as unconfigured unless the deployment opts in
 * with the flag, which only local clusters set.
 */
export function resolveProfileUiLinkBase(env: NodeJS.ProcessEnv): string | null {
  const base = env[COORDINATOR_PROFILE_UI_ENV.baseUrl]?.trim()
  if (!base) return null
  // The raw value is not logged: an invalid one may carry credentials.
  if (normalizeProfileUiOrigin(base) === null) {
    emitLog('warn', 'Ignoring the profile-ui base: it is not an http(s) origin', {
      variable: COORDINATOR_PROFILE_UI_ENV.baseUrl,
    })
    return null
  }
  if (
    isLocalOnlyProfileUiOrigin(base) &&
    env[COORDINATOR_PROFILE_UI_ENV.allowLoopback] !== 'true'
  ) {
    emitLog('warn', 'Ignoring the profile-ui base: it is local-only and the loopback flag is off', {
      variable: COORDINATOR_PROFILE_UI_ENV.baseUrl,
      flag: COORDINATOR_PROFILE_UI_ENV.allowLoopback,
    })
    return null
  }
  return base
}

export function withGfsWebLinks(
  outputs: readonly PublishedWorkflowOutput[],
  base: string | null
): LoggedWorkflowOutput[] {
  return outputs.map(output => {
    if (!base) return { ...output }
    try {
      return { ...output, webLink: buildGfsResourceLinks(base, output.gfsUri).webLink }
    } catch {
      emitLog('warn', 'Published output has a gfsUri that does not form a web link', {
        gfsUri: output.gfsUri,
      })
      return { ...output }
    }
  })
}

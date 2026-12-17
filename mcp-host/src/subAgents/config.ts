export interface SubAgentsConfig {
  enabled: boolean
  helperTimeoutMs: number
  helperApprovalCards: boolean
}

export const SUB_AGENTS_DISABLED: SubAgentsConfig = {
  enabled: false,
  helperTimeoutMs: 300_000,
  helperApprovalCards: false,
}

// Same bounds as the CRD schema and control-api's HostSubAgentsSchema.
const MIN_TIMEOUT_SECONDS = 30
const MAX_TIMEOUT_SECONDS = 900
const KNOWN_KEYS = new Set(['enabled', 'helperTimeoutSeconds', 'helperApprovalCards'])

type ReadResult = {
  config: SubAgentsConfig
  error?: { field: string; message: string }
}

function invalid(field: string, message: string): ReadResult {
  return { config: SUB_AGENTS_DISABLED, error: { field: `spec.subAgents${field}`, message } }
}

/**
 * Read `spec.subAgents`. An absent block is off with no error. An invalid
 * block is off and carries the first offending field, so the caller can log it;
 * the feature never turns on from a block it could not read.
 */
export function readSubAgentsConfig(raw: unknown): ReadResult {
  if (raw === undefined || raw === null) return { config: SUB_AGENTS_DISABLED }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return invalid('', 'spec.subAgents must be an object')
  }
  const block = raw as Record<string, unknown>
  const unknownKey = Object.keys(block).find(key => !KNOWN_KEYS.has(key))
  if (unknownKey !== undefined) return invalid('', `Unrecognized key: "${unknownKey}"`)

  const { enabled, helperTimeoutSeconds, helperApprovalCards } = block
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    return invalid('.enabled', 'enabled must be a boolean')
  }
  // A block that is switched off needs no further checks.
  if (enabled !== true) return { config: SUB_AGENTS_DISABLED }

  if (
    helperTimeoutSeconds !== undefined &&
    (typeof helperTimeoutSeconds !== 'number' ||
      !Number.isInteger(helperTimeoutSeconds) ||
      helperTimeoutSeconds < MIN_TIMEOUT_SECONDS ||
      helperTimeoutSeconds > MAX_TIMEOUT_SECONDS)
  ) {
    return invalid(
      '.helperTimeoutSeconds',
      `helperTimeoutSeconds must be an integer from ${MIN_TIMEOUT_SECONDS} to ${MAX_TIMEOUT_SECONDS}`
    )
  }
  if (helperApprovalCards !== undefined && typeof helperApprovalCards !== 'boolean') {
    return invalid('.helperApprovalCards', 'helperApprovalCards must be a boolean')
  }
  return {
    config: {
      enabled: true,
      helperTimeoutMs:
        helperTimeoutSeconds === undefined
          ? SUB_AGENTS_DISABLED.helperTimeoutMs
          : helperTimeoutSeconds * 1000,
      helperApprovalCards: helperApprovalCards ?? false,
    },
  }
}

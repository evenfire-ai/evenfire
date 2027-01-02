export function formatTraceTimestamp(value: string): string {
  const date = new Date(value)
  return Number.isFinite(date.getTime())
    ? date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' })
    : value
}

export function displayTraceValue(value: string | null | undefined): string {
  return value?.trim() || 'Unavailable'
}

// Codes whose words are not the ones the console uses for the same thing.
const TRACE_CODE_LABELS: Readonly<Record<string, string>> = {
  agent: 'Agent subject',
  agent_mutation: 'Agent subject mutation',
  control_admin: 'Control administrator',
  control_admin_deleted: 'Control administrator deleted',
  Host: 'Agent',
  host: 'Agent',
  host_mutation: 'Agent mutation',
}

const WORKLOAD_KIND_LABELS: Readonly<Record<string, string>> = {
  Host: 'Agent',
  McpServer: 'Connector',
  NetworkPolicy: 'Network policy',
  WorkflowRecipe: 'Plugin',
}

export function formatTraceWorkloadKind(value: string | null | undefined): string {
  return WORKLOAD_KIND_LABELS[value?.trim() ?? ''] ?? displayTraceValue(value)
}

/** A `host` principal is an agent, or a plugin when its reference has the third-party prefix. */
export function formatTracePrincipalKind(kind: string | null, ref: string | null): string {
  if (kind === 'host') return ref?.replace(/^host:/, '').startsWith('3rd:') ? 'Plugin' : 'Agent'
  return formatTraceLabel(kind || 'service')
}

export function formatTraceLabel(value: string | null | undefined): string {
  const known = TRACE_CODE_LABELS[value?.trim() ?? '']
  if (known) return known
  const normalized = value
    ?.trim()
    .replace(/[_-]+/g, ' ')
    .replace(/^gfs\b/, 'EvenDrive')
    .replace(/^workflow\b/, 'plugin')
  return normalized ? `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}` : 'Unavailable'
}

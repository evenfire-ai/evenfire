import { describe, expect, it } from 'vitest'
import {
  ADMINISTRATIVE_FILTERS,
  INFRASTRUCTURE_FILTERS,
  SESSION_FILTERS,
} from '../GovernedTraceSurface/TraceFilters/constants'
import {
  formatTraceLabel,
  formatTracePrincipalKind,
  formatTraceWorkloadKind,
} from '../GovernedTraceSurface/formatters'

function optionLabels(key: string): Record<string, string> {
  const field = [...SESSION_FILTERS, ...ADMINISTRATIVE_FILTERS, ...INFRASTRUCTURE_FILTERS]
    .flatMap(definition => definition.fields)
    .find(candidate => candidate.key === key)
  return Object.fromEntries((field?.options ?? []).map(option => [option.value, option.label]))
}

describe('trace labels', () => {
  it('tells apart every option of a filter', () => {
    for (const key of ['action', 'targetType', 'workloadKind', 'controller', 'origin']) {
      const labels = Object.values(optionLabels(key))
      expect(labels.length).toBeGreaterThan(0)
      expect(new Set(labels).size).toBe(labels.length)
    }
  })

  it.each([
    ['action', 'host_mutation'],
    ['action', 'agent_mutation'],
    ['targetType', 'host'],
    ['targetType', 'agent'],
  ])('names the %s %s in a row as its filter does', (key, value) => {
    expect(formatTraceLabel(value)).toBe(optionLabels(key)[value])
  })

  it('labels the workload kinds of the filter without changing what it sends', () => {
    const labels = optionLabels('workloadKind')
    expect(labels).toEqual({
      Host: 'Agent',
      McpServer: 'Connector',
      WorkflowRecipe: 'Plugin',
      Deployment: 'Deployment',
      Service: 'Service',
      NetworkPolicy: 'Network policy',
    })
    for (const [kind, label] of Object.entries(labels)) {
      expect(formatTraceWorkloadKind(kind)).toBe(label)
    }
    expect(formatTraceWorkloadKind(null)).toBe('Unavailable')
  })

  // Resource classes that control-api writes in administrative events.
  it.each([
    ['Host', 'Agent'],
    ['workflow_trigger_access', 'Plugin trigger access'],
    ['workflow_approval_target', 'Plugin approval target'],
    ['gfs_folder_grant', 'EvenDrive folder grant'],
    ['gfs_share', 'EvenDrive share'],
    ['gfs_desktop_operator_link', 'EvenDrive desktop operator link'],
    ['team_membership', 'Team membership'],
  ])('reads the resource class %s as %s', (code, label) => {
    expect(formatTraceLabel(code)).toBe(label)
  })

  // An audit record names its real subject.
  it('keeps a context principal as a context', () => {
    expect(formatTracePrincipalKind('context', 'context:run-context')).toBe('Context')
  })

  it('calls a host principal an agent or a plugin by its reference', () => {
    expect(formatTracePrincipalKind('host', 'host:1st:mcp-host/chatllm')).toBe('Agent')
    expect(formatTracePrincipalKind('host', 'host:3rd:sandbox-recipes/report')).toBe('Plugin')
    expect(formatTracePrincipalKind('team', 'team:1')).toBe('Team')
    expect(formatTracePrincipalKind(null, 'service:1')).toBe('Service')
  })
})

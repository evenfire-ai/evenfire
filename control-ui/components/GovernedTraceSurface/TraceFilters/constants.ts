import { formatTraceLabel, formatTraceWorkloadKind } from '../formatters'
import type { TraceColumnFilterDefinition } from './types'

const OUTCOME_OPTIONS = [
  { label: 'Started', value: 'started' },
  { label: 'Succeeded', value: 'succeeded' },
  { label: 'Failed', value: 'failed' },
  { label: 'Cancelled', value: 'cancelled' },
  { label: 'Unknown', value: 'unknown' },
] as const

// The same function names these codes in the rows, so a filter and its rows cannot differ.
function eventCodeOptions(codes: readonly string[]) {
  return codes.map(value => ({ label: formatTraceLabel(value), value }))
}

const ADMINISTRATIVE_OUTCOME_OPTIONS = eventCodeOptions([
  'attempted',
  'committed',
  'succeeded',
  'failed',
  'rejected',
])

const INFRASTRUCTURE_OUTCOME_OPTIONS = [
  { label: 'Started', value: 'started' },
  { label: 'Succeeded', value: 'succeeded' },
  { label: 'Failed', value: 'failed' },
  { label: 'Healthy', value: 'healthy' },
  { label: 'Unhealthy', value: 'unhealthy' },
  { label: 'Stopped', value: 'stopped' },
  { label: 'Unknown', value: 'unknown' },
] as const

export const SESSION_FILTERS: readonly TraceColumnFilterDefinition[] = [
  {
    id: 'session',
    label: 'Session',
    fields: [
      { key: 'sessionId', label: 'Session ID', placeholder: 'Exact session ID', type: 'text' },
      { key: 'hostRef', label: 'Agent', placeholder: 'Agent reference', type: 'text' },
      {
        key: 'origin',
        label: 'Origin',
        type: 'enum',
        options: [
          { label: 'Direct chat', value: 'direct_chat' },
          { label: 'Channel event', value: 'channel_event' },
          { label: 'API', value: 'api' },
          { label: 'Plugin runtime', value: 'workflow_runtime' },
        ],
      },
    ],
  },
  {
    id: 'human',
    label: 'Human',
    fields: [{ key: 'humanUserId', label: 'Platform user', type: 'user' }],
  },
  {
    id: 'agent',
    label: 'Acting agent',
    fields: [
      {
        key: 'agentSub',
        label: 'Agent subject',
        placeholder: 'Verified agent subject',
        type: 'text',
      },
      {
        key: 'sourceService',
        label: 'Source service',
        placeholder: 'Source service',
        type: 'text',
      },
    ],
  },
  {
    id: 'activity',
    label: 'Activity',
    fields: [{ key: 'outcome', label: 'Latest outcome', options: OUTCOME_OPTIONS, type: 'enum' }],
  },
  {
    id: 'tools',
    label: 'Tools',
    fields: [
      { key: 'toolName', label: 'Tool name', placeholder: 'Governed tool name', type: 'text' },
    ],
  },
  {
    id: 'approvals',
    label: 'Approvals',
    fields: [
      {
        key: 'approvalState',
        label: 'Approval state',
        type: 'enum',
        options: [
          { label: 'Requested', value: 'requested' },
          { label: 'Approved', value: 'approved' },
          { label: 'Denied', value: 'denied' },
        ],
      },
    ],
  },
]

export const ADMINISTRATIVE_FILTERS: readonly TraceColumnFilterDefinition[] = [
  {
    id: 'action',
    label: 'Action',
    fields: [
      {
        key: 'action',
        label: 'Action',
        type: 'enum',
        options: eventCodeOptions([
          'agent_mutation',
          'host_mutation',
          'permission_grant',
          'permission_revoke',
          'delegated_resource_mutation',
          'folder_mutation',
          'resource_mutation',
          'configuration_mutation',
          'service_maintenance',
          'control_admin_deleted',
          'external_channel_link_ended',
        ]),
      },
    ],
  },
  {
    id: 'operator',
    label: 'Operator',
    fields: [{ key: 'operatorUserId', label: 'Operator identity', type: 'operator' }],
  },
  {
    id: 'actor',
    label: 'Acting service / agent',
    fields: [
      {
        key: 'delegatedActorSub',
        label: 'Delegated actor',
        placeholder: 'Validated act.sub',
        type: 'text',
      },
      {
        key: 'sourceService',
        label: 'Source service',
        placeholder: 'Source service',
        type: 'text',
      },
    ],
  },
  {
    id: 'target',
    label: 'Target',
    fields: [
      {
        key: 'targetType',
        label: 'Target type',
        type: 'enum',
        options: eventCodeOptions([
          'agent',
          'host',
          'permission',
          'delegated_resource',
          'folder',
          'resource',
          'configuration',
          'service',
          'control_admin',
          'external_channel_identity',
        ]),
      },
      {
        key: 'targetRef',
        label: 'Target reference',
        placeholder: 'Resource reference',
        type: 'text',
      },
      { key: 'targetUserId', label: 'Target platform user', type: 'user' },
      {
        key: 'teamId',
        label: 'Target team ID',
        placeholder: 'Exact team ID',
        type: 'text',
      },
    ],
  },
  {
    id: 'outcome',
    label: 'Outcome',
    fields: [
      {
        key: 'outcome',
        label: 'Outcome',
        options: ADMINISTRATIVE_OUTCOME_OPTIONS,
        type: 'enum',
      },
    ],
  },
]

export const INFRASTRUCTURE_FILTERS: readonly TraceColumnFilterDefinition[] = [
  {
    id: 'workload',
    label: 'Workload / event',
    fields: [
      {
        key: 'workloadKind',
        label: 'Workload kind',
        type: 'enum',
        options: [
          'Host',
          'McpServer',
          'WorkflowRecipe',
          'Deployment',
          'Service',
          'NetworkPolicy',
        ].map(value => ({ label: formatTraceWorkloadKind(value), value })),
      },
      {
        key: 'workloadRef',
        label: 'Workload reference',
        placeholder: 'Workload reference',
        type: 'text',
      },
    ],
  },
  {
    id: 'scope',
    label: 'Scope',
    fields: [
      { key: 'namespace', label: 'Namespace', placeholder: 'Kubernetes namespace', type: 'text' },
      { key: 'clusterName', label: 'Cluster', placeholder: 'Cluster name', type: 'text' },
    ],
  },
  {
    id: 'telemetry',
    label: 'Telemetry',
    fields: [
      {
        key: 'telemetryType',
        label: 'Telemetry type',
        type: 'enum',
        options: [
          { label: 'Reconcile outcome', value: 'reconcile_outcome' },
          { label: 'Health transition', value: 'health_transition' },
          { label: 'Lifecycle transition', value: 'lifecycle_transition' },
          { label: 'Capacity sample', value: 'capacity_sample' },
          { label: 'Usage sample', value: 'usage_sample' },
          { label: 'Controller error', value: 'controller_error' },
        ],
      },
      { key: 'reasonCode', label: 'Reason code', placeholder: 'Diagnostic reason', type: 'text' },
    ],
  },
  {
    id: 'source',
    label: 'Controller',
    fields: [
      {
        key: 'controller',
        label: 'Controller',
        type: 'enum',
        options: [
          { label: 'Agent controller (host-context-controller)', value: 'host-context-controller' },
          { label: 'Plugin controller (workflow-recipes)', value: 'workflow-recipes' },
          { label: 'Control API', value: 'control-api' },
        ],
      },
      {
        key: 'sourceService',
        label: 'Source service',
        placeholder: 'Source service',
        type: 'text',
      },
    ],
  },
  {
    id: 'outcome',
    label: 'Outcome',
    fields: [
      {
        key: 'outcome',
        label: 'Outcome',
        options: INFRASTRUCTURE_OUTCOME_OPTIONS,
        type: 'enum',
      },
    ],
  },
]

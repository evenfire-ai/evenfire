import { randomUUID } from 'node:crypto'

/** Ids that the rows below refer to. */
export type People = {
  canonical: string
  legacy: string
  member: string
  team: string
  /** A retirement operation. */
  operation: string
}
export type Row = Record<string, unknown>
export type Shapes = {
  table: string
  /** The CHECK that refuses. */
  check: string
  base: (people: People) => Row
  accepted: Record<string, (people: People) => Row>
  refused: Record<string, (people: People) => Row>
}

const digest = () => randomUUID().replaceAll('-', '').repeat(2)
const RUN = {
  recipe_namespace: 'fixture',
  recipe_name: 'recipe',
  trigger_source: 'onDemand',
}
const GRANT = { recipe_namespace: 'fixture', recipe_name: 'recipe', action: 'grant' }
const retired = (p: People) => ({
  lifecycle_state: 'retired',
  retired_at: new Date(),
  retirement_reason: 'fixture',
  retirement_operation_id: p.operation,
})
const REVOKED = { state: 'revoked', revoked_at: new Date(), revocation_reason: 'fixture' }

/**
 * Every table that names a person who acted, with rows that name exactly one
 * kind of person and rows that name two, or the wrong one.
 */
export const ACTOR_SHAPES: readonly Shapes[] = [
  {
    table: 'users',
    check: 'users_lifecycle_state_check',
    base: () => ({ email: `fixture-${randomUUID()}@example.test` }),
    accepted: {
      'an active user': () => ({}),
      'retired by a legacy administrator': p => ({
        ...retired(p),
        retired_by_type: 'control_admin',
        retired_by_control_admin_id: p.legacy,
      }),
      'retired by a member': p => ({
        ...retired(p),
        retired_by_type: 'platform_user',
        retired_by_desktop_user_id: p.member,
      }),
      'retired by a canonical administrator': p => ({
        ...retired(p),
        retired_by_type: 'canonical_admin',
        retired_by_canonical_admin_user_id: p.canonical,
      }),
    },
    refused: {
      'an active user with a retiring administrator': p => ({
        retired_by_canonical_admin_user_id: p.canonical,
      }),
      'a legacy and a canonical administrator': p => ({
        ...retired(p),
        retired_by_type: 'control_admin',
        retired_by_control_admin_id: p.legacy,
        retired_by_canonical_admin_user_id: p.canonical,
      }),
      'a member with a canonical administrator beside': p => ({
        ...retired(p),
        retired_by_type: 'platform_user',
        retired_by_desktop_user_id: p.member,
        retired_by_canonical_admin_user_id: p.canonical,
      }),
      'a member and a canonical administrator': p => ({
        ...retired(p),
        retired_by_type: 'canonical_admin',
        retired_by_desktop_user_id: p.member,
        retired_by_canonical_admin_user_id: p.canonical,
      }),
      'a canonical type without the id': p => ({
        ...retired(p),
        retired_by_type: 'canonical_admin',
      }),
      'a canonical administrator without a reason': p => ({
        ...retired(p),
        retirement_reason: null,
        retired_by_type: 'canonical_admin',
        retired_by_canonical_admin_user_id: p.canonical,
      }),
      'a canonical id without the type': p => ({
        ...retired(p),
        retired_by_canonical_admin_user_id: p.canonical,
      }),
    },
  },
  {
    table: 'desktop_user_retirement_operations',
    check: 'desktop_user_retirement_operations_check',
    base: () => ({
      target_user_id: randomUUID(),
      idempotency_key_hash: digest(),
      request_fingerprint: digest(),
      reason: 'fixture',
    }),
    accepted: {
      'a legacy administrator': p => ({
        actor_type: 'control_admin',
        actor_control_admin_id: p.legacy,
      }),
      'a member': p => ({ actor_type: 'platform_user', actor_desktop_user_id: p.member }),
      'a canonical administrator': p => ({
        actor_type: 'canonical_admin',
        actor_canonical_admin_user_id: p.canonical,
      }),
    },
    refused: {
      'a legacy and a canonical administrator': p => ({
        actor_type: 'control_admin',
        actor_control_admin_id: p.legacy,
        actor_canonical_admin_user_id: p.canonical,
      }),
      'a member with a canonical administrator beside': p => ({
        actor_type: 'platform_user',
        actor_desktop_user_id: p.member,
        actor_canonical_admin_user_id: p.canonical,
      }),
      'a member and a canonical administrator': p => ({
        actor_type: 'canonical_admin',
        actor_desktop_user_id: p.member,
        actor_canonical_admin_user_id: p.canonical,
      }),
      'a canonical type with a legacy id': p => ({
        actor_type: 'canonical_admin',
        actor_control_admin_id: p.legacy,
      }),
      'a canonical type without an id': () => ({ actor_type: 'canonical_admin' }),
    },
  },
  {
    table: 'control_admin_invitations',
    check: 'control_admin_invitations_regime_shape',
    base: () => ({ email: `fixture-${randomUUID()}@example.test` }),
    accepted: {
      'a legacy issuer': p => ({ invited_by_admin_id: p.legacy }),
      'a legacy row whose issuer was deleted': () => ({}),
      'an accepted legacy row': p => ({
        invited_by_admin_id: p.legacy,
        accepted_admin_id: p.legacy,
        status: 'accepted',
      }),
      'a canonical issuer': p => ({
        regime: 'canonical',
        invited_by_canonical_admin_user_id: p.canonical,
      }),
      'an accepted canonical row': p => ({
        regime: 'canonical',
        invited_by_canonical_admin_user_id: p.canonical,
        accepted_canonical_admin_user_id: p.member,
        status: 'accepted',
      }),
    },
    refused: {
      'a legacy and a canonical issuer': p => ({
        invited_by_admin_id: p.legacy,
        invited_by_canonical_admin_user_id: p.canonical,
      }),
      'a canonical row with a legacy issuer': p => ({
        regime: 'canonical',
        invited_by_admin_id: p.legacy,
        invited_by_canonical_admin_user_id: p.canonical,
      }),
      'a canonical row without an issuer': () => ({ regime: 'canonical' }),
      'a canonical row that a legacy administrator accepted': p => ({
        regime: 'canonical',
        invited_by_canonical_admin_user_id: p.canonical,
        accepted_canonical_admin_user_id: p.member,
        accepted_admin_id: p.legacy,
        status: 'accepted',
      }),
      'a legacy row that a canonical administrator accepted': p => ({
        invited_by_admin_id: p.legacy,
        accepted_canonical_admin_user_id: p.member,
        status: 'accepted',
      }),
      'an accepted canonical row without the new administrator': p => ({
        regime: 'canonical',
        invited_by_canonical_admin_user_id: p.canonical,
        status: 'accepted',
      }),
      'a pending canonical row with a new administrator': p => ({
        regime: 'canonical',
        invited_by_canonical_admin_user_id: p.canonical,
        accepted_canonical_admin_user_id: p.member,
      }),
    },
  },
  {
    table: 'invitations',
    check: 'invitations_subject_check',
    base: () => ({
      email: `fixture-${randomUUID()}@example.test`,
      role: 'member',
      purpose: 'password_reset',
    }),
    accepted: {
      'no subject': () => ({}),
      'a subject with both generations': p => ({
        subject_user_id: p.canonical,
        subject_password_generation: 1,
        subject_admin_generation: 1,
      }),
    },
    refused: {
      'a subject without generations': p => ({ subject_user_id: p.canonical }),
      'a subject without the administrator generation': p => ({
        subject_user_id: p.canonical,
        subject_password_generation: 1,
      }),
      'a subject without the password generation': p => ({
        subject_user_id: p.canonical,
        subject_admin_generation: 1,
      }),
      'a password generation without a subject': () => ({ subject_password_generation: 1 }),
      'an administrator generation without a subject': () => ({ subject_admin_generation: 1 }),
      'a password generation below one': p => ({
        subject_user_id: p.canonical,
        subject_password_generation: 0,
        subject_admin_generation: 1,
      }),
      'an administrator generation below one': p => ({
        subject_user_id: p.canonical,
        subject_password_generation: 1,
        subject_admin_generation: 0,
      }),
    },
  },
  {
    table: 'control_admin_email_change_requests',
    check: 'control_admin_email_change_requests_subject_check',
    base: () => ({ email: `fixture-${randomUUID()}@example.test` }),
    accepted: {
      'a legacy administrator': p => ({ admin_id: p.legacy }),
      'a canonical administrator': p => ({
        subject_user_id: p.canonical,
        subject_password_generation: 1,
        subject_admin_generation: 1,
      }),
    },
    refused: {
      'a legacy and a canonical administrator': p => ({
        admin_id: p.legacy,
        subject_user_id: p.canonical,
        subject_password_generation: 1,
        subject_admin_generation: 1,
      }),
      nobody: () => ({}),
      'a canonical administrator without generations': p => ({
        subject_user_id: p.canonical,
      }),
      'a legacy administrator with a generation': p => ({
        admin_id: p.legacy,
        subject_admin_generation: 1,
      }),
    },
  },
  {
    table: 'gfs_desktop_operator_links',
    check: 'gfs_desktop_operator_links_origin_check',
    base: p => ({
      id: randomUUID(),
      lineage_id: randomUUID(),
      generation: 1,
      user_id: p.member,
      state: 'active',
      source: 'initial_setup',
      row_version: 1,
    }),
    accepted: {
      'a legacy link': p => ({ control_admin_id: p.legacy, created_by: p.legacy }),
      'an adopted link': p => ({
        control_admin_id: p.legacy,
        created_by: p.legacy,
        canonical_admin_user_id: p.canonical,
      }),
      'a canonical link': p => ({
        canonical_admin_user_id: p.canonical,
        created_by_canonical_admin_user_id: p.canonical,
      }),
    },
    refused: {
      'a legacy and a canonical creator': p => ({
        control_admin_id: p.legacy,
        created_by: p.legacy,
        canonical_admin_user_id: p.canonical,
        created_by_canonical_admin_user_id: p.canonical,
      }),
      nobody: () => ({}),
      'a legacy parent without a creator': p => ({ control_admin_id: p.legacy }),
      'a legacy creator without a parent': p => ({ created_by: p.legacy }),
      'a legacy parent with a canonical creator': p => ({
        control_admin_id: p.legacy,
        created_by_canonical_admin_user_id: p.canonical,
      }),
      'a canonical parent without a creator': p => ({ canonical_admin_user_id: p.canonical }),
      'a canonical creator without a parent': p => ({
        created_by_canonical_admin_user_id: p.canonical,
      }),
      'a canonical link with a legacy creator beside': p => ({
        created_by: p.legacy,
        canonical_admin_user_id: p.canonical,
        created_by_canonical_admin_user_id: p.canonical,
      }),
    },
  },
  {
    table: 'gfs_desktop_operator_links',
    check: 'gfs_desktop_operator_links_lifecycle_check',
    base: p => ({
      id: randomUUID(),
      lineage_id: randomUUID(),
      generation: 1,
      user_id: p.member,
      control_admin_id: p.legacy,
      created_by: p.legacy,
      source: 'initial_setup',
      row_version: 1,
    }),
    accepted: {
      'revoked by a legacy administrator': p => ({
        ...REVOKED,
        revoked_by_type: 'control_admin',
        revoked_by_id: p.legacy,
        revoked_by_control_admin_id: p.legacy,
      }),
      'revoked by a member': p => ({
        ...REVOKED,
        revoked_by_type: 'platform_user',
        revoked_by_desktop_user_id: p.member,
      }),
      'revoked by a canonical administrator': p => ({
        ...REVOKED,
        revoked_by_type: 'canonical_admin',
        revoked_by_canonical_admin_user_id: p.canonical,
      }),
      'revoked by the operator of the deployment': () => ({
        ...REVOKED,
        revoked_by_type: 'deployment_operator',
      }),
    },
    refused: {
      'an active link with a canonical revoker': p => ({
        state: 'active',
        revoked_by_canonical_admin_user_id: p.canonical,
      }),
      'a legacy and a canonical administrator': p => ({
        ...REVOKED,
        revoked_by_type: 'control_admin',
        revoked_by_id: p.legacy,
        revoked_by_control_admin_id: p.legacy,
        revoked_by_canonical_admin_user_id: p.canonical,
      }),
      'a member with a canonical administrator beside': p => ({
        ...REVOKED,
        revoked_by_type: 'platform_user',
        revoked_by_desktop_user_id: p.member,
        revoked_by_canonical_admin_user_id: p.canonical,
      }),
      'nobody and no type': () => REVOKED,
      'a member and a canonical administrator': p => ({
        ...REVOKED,
        revoked_by_type: 'canonical_admin',
        revoked_by_desktop_user_id: p.member,
        revoked_by_canonical_admin_user_id: p.canonical,
      }),
      'a canonical type without the id': () => ({
        ...REVOKED,
        revoked_by_type: 'canonical_admin',
      }),
      'a canonical id without the type': p => ({
        ...REVOKED,
        revoked_by_canonical_admin_user_id: p.canonical,
      }),
      'the operator of the deployment with a user id': p => ({
        ...REVOKED,
        revoked_by_type: 'deployment_operator',
        revoked_by_canonical_admin_user_id: p.canonical,
      }),
    },
  },
  {
    table: 'administrative_events',
    check: 'administrative_events_operator_namespace_check',
    base: () => ({
      source_kind: 'control_api_local',
      source_service: 'control-api',
      source_event_id: `fixture-${randomUUID()}`,
      idempotency_key: digest(),
      event_kind: 'service_action',
      action: 'permission_grant',
      outcome: 'committed',
      service_sub: 'control-api',
      target_type: 'permission',
      target_ref: 'permission:fixture',
      payload_sha256: digest(),
      occurred_at: new Date(),
    }),
    accepted: {
      'an event without a namespace': p => ({
        operator_sub: p.legacy,
        operator_user_id: p.member,
      }),
      'a legacy administrator': p => ({
        operator_identity_namespace: 'control_admin',
        operator_sub: p.legacy,
      }),
      'a member': p => ({
        operator_identity_namespace: 'platform_user',
        operator_sub: p.member,
        operator_user_id: p.member,
      }),
      'a canonical administrator': p => ({
        operator_identity_namespace: 'canonical_admin',
        operator_sub: p.canonical,
        operator_user_id: p.canonical,
      }),
      'the operator of the deployment': () => ({
        operator_identity_namespace: 'deployment_operator',
      }),
    },
    refused: {
      'a canonical administrator with a legacy subject': p => ({
        operator_identity_namespace: 'canonical_admin',
        operator_sub: p.legacy,
        operator_user_id: p.canonical,
      }),
      'a canonical administrator without a subject': p => ({
        operator_identity_namespace: 'canonical_admin',
        operator_user_id: p.canonical,
      }),
      'a canonical administrator without a user id': p => ({
        operator_identity_namespace: 'canonical_admin',
        operator_sub: p.canonical,
      }),
      'the operator of the deployment with a user id': p => ({
        operator_identity_namespace: 'deployment_operator',
        operator_user_id: p.canonical,
      }),
      'an unknown namespace': () => ({ operator_identity_namespace: 'administrator' }),
    },
  },
  {
    table: 'external_channel_exclusions',
    check: 'external_channel_exclusions_actor_types_check',
    base: p => ({ user_id: p.member, scope_kind: 'all_channels' }),
    accepted: {
      'ids without a type': p => ({
        created_by: p.legacy,
        reverted_at: new Date(),
        reverted_by: p.legacy,
      }),
      'one legacy and one canonical administrator': p => ({
        created_by: p.legacy,
        created_by_type: 'control_admin',
        reverted_at: new Date(),
        reverted_by: p.canonical,
        reverted_by_type: 'canonical_admin',
      }),
    },
    refused: {
      'a type without the administrator who created it': () => ({
        created_by_type: 'canonical_admin',
      }),
      'a type without the administrator who ended it': p => ({
        created_by: p.legacy,
        reverted_at: new Date(),
        reverted_by_type: 'canonical_admin',
      }),
      'an unknown creator type': p => ({ created_by: p.member, created_by_type: 'member' }),
      'an unknown type of who ended it': p => ({
        reverted_at: new Date(),
        reverted_by: p.member,
        reverted_by_type: 'member',
      }),
    },
  },
  {
    table: 'workflow_runs',
    check: 'workflow_runs_admin_actor_check',
    base: p => ({ ...RUN, phase: 'Pending', actor_type: 'admin', actor_id: p.canonical }),
    accepted: {
      'an administrator without a namespace': () => ({}),
      'a member': p => ({ actor_type: 'user', actor_id: p.member }),
      'a legacy administrator': p => ({
        actor_id: p.legacy,
        admin_actor_namespace: 'control_admin',
      }),
      'a canonical administrator': () => ({
        admin_actor_namespace: 'canonical_admin',
        admin_actor_generation: 1,
      }),
    },
    refused: {
      'a member who is also an administrator': p => ({
        actor_type: 'user',
        actor_id: p.member,
        admin_actor_namespace: 'canonical_admin',
        admin_actor_generation: 1,
      }),
      'a legacy administrator with a generation': p => ({
        actor_id: p.legacy,
        admin_actor_namespace: 'control_admin',
        admin_actor_generation: 1,
      }),
      'a canonical administrator without a generation': () => ({
        admin_actor_namespace: 'canonical_admin',
      }),
      'a generation below one': () => ({
        admin_actor_namespace: 'canonical_admin',
        admin_actor_generation: 0,
      }),
      'a legacy administrator without an id': () => ({
        actor_id: null,
        admin_actor_namespace: 'control_admin',
      }),
      'a canonical administrator without an id': () => ({
        actor_id: null,
        admin_actor_namespace: 'canonical_admin',
        admin_actor_generation: 1,
      }),
      'a generation without a namespace': () => ({ admin_actor_generation: 1 }),
      'an unknown namespace': () => ({ admin_actor_namespace: 'platform_user' }),
    },
  },
  {
    table: 'workflow_runs_audit',
    check: 'workflow_runs_audit_admin_actor_check',
    base: p => ({
      ...RUN,
      run_id: randomUUID(),
      run_namespace: 'fixture',
      run_name: 'run',
      triggerer_actor_type: 'admin',
      triggerer_admin_user_id: p.canonical,
      idempotency_key: 'fixture',
      triggered_at: new Date(),
      completed_at: new Date(),
      final_phase: 'Succeeded',
      step_count: 0,
      snapshot_sha: 'fixture',
    }),
    accepted: {
      'an administrator without a namespace': () => ({}),
      'a member': p => ({
        triggerer_actor_type: 'user',
        triggerer_admin_user_id: null,
        triggerer_user_id: p.member,
      }),
      'a legacy administrator': p => ({
        triggerer_admin_user_id: p.legacy,
        admin_actor_namespace: 'control_admin',
      }),
      'a canonical administrator': () => ({
        admin_actor_namespace: 'canonical_admin',
        admin_actor_generation: 1,
      }),
    },
    refused: {
      'a member who is also an administrator': p => ({
        triggerer_actor_type: 'user',
        triggerer_user_id: p.member,
        admin_actor_namespace: 'canonical_admin',
        admin_actor_generation: 1,
      }),
      'a canonical administrator without a generation': () => ({
        admin_actor_namespace: 'canonical_admin',
      }),
      'a canonical administrator without an id': () => ({
        triggerer_admin_user_id: null,
        admin_actor_namespace: 'canonical_admin',
        admin_actor_generation: 1,
      }),
      'a generation without a namespace': () => ({ admin_actor_generation: 1 }),
    },
  },
  {
    table: 'trigger_grants_audit',
    check: 'trigger_grants_audit_admin_actor_check',
    base: p => ({ ...GRANT, operator_user_id: p.canonical }),
    accepted: {
      'an administrator without a namespace': () => ({}),
      'a legacy administrator': p => ({
        operator_user_id: p.legacy,
        admin_actor_namespace: 'control_admin',
      }),
      'a canonical administrator': () => ({
        admin_actor_namespace: 'canonical_admin',
        admin_actor_generation: 1,
      }),
      'a member': p => ({ operator_user_id: p.member, admin_actor_namespace: 'platform_user' }),
    },
    refused: {
      'a legacy administrator with a generation': p => ({
        operator_user_id: p.legacy,
        admin_actor_namespace: 'control_admin',
        admin_actor_generation: 1,
      }),
      'a canonical administrator without a generation': () => ({
        admin_actor_namespace: 'canonical_admin',
      }),
      'a generation without a namespace': () => ({ admin_actor_generation: 1 }),
      'a member with a generation': p => ({
        operator_user_id: p.member,
        admin_actor_namespace: 'platform_user',
        admin_actor_generation: 1,
      }),
      'an unknown namespace': () => ({ admin_actor_namespace: 'administrator' }),
    },
  },
  ...(
    [
      ['team_workflow_grants_audit', 'grant'],
      ['workflow_recipe_allowed_teams_audit', 'allow'],
    ] as const
  ).map(
    ([table, action]): Shapes => ({
      table,
      check: `${table}_admin_actor_check`,
      base: p => ({ ...GRANT, action, target_team_id: p.team, actor_user_id: p.canonical }),
      accepted: {
        'an administrator without a namespace': () => ({}),
        nobody: () => ({ actor_user_id: null }),
        'a legacy administrator': p => ({
          actor_user_id: p.legacy,
          admin_actor_namespace: 'control_admin',
        }),
        'a canonical administrator': () => ({ admin_actor_namespace: 'canonical_admin' }),
      },
      refused: {
        'a namespace without an id': () => ({
          actor_user_id: null,
          admin_actor_namespace: 'canonical_admin',
        }),
        'an unknown namespace': () => ({ admin_actor_namespace: 'platform_user' }),
      },
    })
  ),
]

/** The columns that the migrations add. Each is null in a row of a legacy writer. */
export const ADDED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  users: ['retired_by_canonical_admin_user_id'],
  desktop_user_retirement_operations: ['actor_canonical_admin_user_id'],
  control_admin_invitations: [
    'regime',
    'invited_by_canonical_admin_user_id',
    'accepted_canonical_admin_user_id',
  ],
  invitations: ['subject_user_id', 'subject_password_generation', 'subject_admin_generation'],
  control_admin_email_change_requests: [
    'subject_user_id',
    'subject_password_generation',
    'subject_admin_generation',
  ],
  gfs_desktop_operator_links: [
    'canonical_admin_user_id',
    'created_by_canonical_admin_user_id',
    'revoked_by_canonical_admin_user_id',
  ],
  administrative_events: ['operator_identity_namespace'],
  external_channel_exclusions: ['created_by_type', 'reverted_by_type'],
  workflow_runs: ['admin_actor_namespace', 'admin_actor_generation'],
  workflow_runs_audit: ['admin_actor_namespace', 'admin_actor_generation'],
  trigger_grants_audit: ['admin_actor_namespace', 'admin_actor_generation'],
  team_workflow_grants_audit: ['admin_actor_namespace'],
  workflow_recipe_allowed_teams_audit: ['admin_actor_namespace'],
}

/** What the added columns hold in a row that no unified writer touched. */
export const untouched = (table: string): Row =>
  Object.fromEntries(
    ADDED_COLUMNS[table]!.map(column => [column, column === 'regime' ? 'legacy' : null])
  )

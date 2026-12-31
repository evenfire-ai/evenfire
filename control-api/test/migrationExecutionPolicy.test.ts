import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { MIGRATION_EXECUTION_POLICY } from '../src/migrations/migrationExecutionPolicy.js'
import {
  PR1_MIGRATION_VERSIONS,
  PR2_MIGRATION_VERSIONS,
  RUNNER_MIGRATION_VERSIONS,
  applyPendingPr1Migrations,
} from '../src/migrations/migrationRunner.js'
import {
  ONLINE_INDEX_PLAN,
  PR1_ONLINE_INDEX_PLAN,
  PR2_ONLINE_INDEX_PLAN,
  PR2_POST_SCHEMA_CONSTRAINT_VALIDATIONS,
  expectedIndexDefinition,
  hasPostSchemaWork,
  onlineIndex,
  preparePr1Migration,
} from '../src/migrations/pr1OnlineIndexPlan.js'
import {
  GFS_AUTHZ_CHANGED_CHANNEL,
  GFS_RESOURCE_CHANGED_CHANNEL,
  GFS_WATCH_SESSION_CHANNEL,
} from '../src/services/gfsWatch/notifySchemas.js'

const EARLIER_HEAD_GUARD_MARKER = '/* pr1-earlier-head-guard */'
const EARLIER_HEAD_DOC_REFERENCE =
  'see docs/deploy/user-access-foundation-upgrade.md#databases-that-ran-an-earlier-head-of-this-change'

type IndexStateRow = {
  schema_name: string
  table_name: string
  indisunique: boolean
  indisvalid: boolean
  definition: string
}

const VALIDATE_CONSTRAINT = /^ALTER TABLE (\w+) VALIDATE CONSTRAINT (\w+)$/

function plannedIndexState(entry: (typeof PR1_ONLINE_INDEX_PLAN)[number]): IndexStateRow {
  return {
    schema_name: 'public',
    table_name: entry.table,
    indisunique: Boolean(entry.unique),
    indisvalid: true,
    definition: expectedIndexDefinition(entry, 'public'),
  }
}

const FRESH_TABLE_INDEXES = Object.freeze([
  'external_user_sessions_user_live_idx',
  'external_user_sessions_idle_idx',
  'external_v1_session_revocations_user_idx',
  'external_v1_session_revocations_expiry_idx',
])

const USER_ACCESS_FOUNDATION_VERSION = '0137_user_access_foundation'

describe('retention migration commit model', () => {
  type Commit = 'before' | 'lost-ack' | 'normal'
  type Definition = 'earlier' | 'indexed' | 'final'
  const indexed = '0157_governed_trace_retention_indexed'
  const final = '0158_governed_trace_retention_hardening'

  async function connectedJobs(scheduler: fc.Scheduler) {
    const { CONTROL_API_MIGRATIONS, initDb } = await import('../src/db.js')
    // The valid online indexes can predate the indexed retention receipt.
    let versions = new Set(
      CONTROL_API_MIGRATIONS.map(migration => migration.version).filter(
        version => version < indexed
      )
    )
    let definition: Definition = 'earlier'
    let owner: symbol | undefined
    const waiters: Array<() => void> = []
    const finalCommits = vi.fn()

    const startJob = (commit: Commit) => {
      const id = Symbol()
      let staged = new Set<string>()
      let stagedDefinition: Definition = 'earlier'
      let inTransaction = false
      return initDb({
        connect: async () => ({
          async query(sql, params) {
            await scheduler.schedule(Promise.resolve(), sql.trim().split('\n')[0])
            let rows: unknown[] = []
            if (sql.includes('pg_advisory_lock(')) {
              while (owner) await new Promise<void>(resolve => waiters.push(resolve))
              owner = id
            } else {
              if (!sql.startsWith('SET ')) expect(owner).toBe(id)
              if (sql.includes('pg_advisory_unlock(')) {
                owner = undefined
                waiters.shift()?.()
              } else if (sql === 'BEGIN') {
                staged = new Set(versions)
                stagedDefinition = definition
                inTransaction = true
              } else if (sql === 'COMMIT') {
                expect(inTransaction).toBe(true)
                const installsFinal = !versions.has(final) && staged.has(final)
                if (installsFinal && commit === 'before')
                  throw new Error('interrupted before commit')
                versions = staged
                definition = stagedDefinition
                inTransaction = false
                if (installsFinal) {
                  finalCommits()
                  if (commit === 'lost-ack') throw new Error('lost commit response')
                }
              } else if (sql === 'ROLLBACK') {
                inTransaction = false
              } else if (sql === 'SELECT version FROM schema_migrations') {
                rows = [...(inTransaction ? staged : versions)].map(version => ({ version }))
              } else if (sql.startsWith('INSERT INTO schema_migrations(')) {
                expect(inTransaction).toBe(true)
                staged.add(String(params?.[0]))
              } else if (sql.includes('pg_get_indexdef(index_meta.indexrelid)')) {
                const index = ONLINE_INDEX_PLAN.find(entry => entry.name === params?.[0])
                expect(index?.migrationVersion).toBe(indexed)
                rows = [plannedIndexState(index!)]
              } else if (
                sql.includes(
                  'CREATE OR REPLACE FUNCTION public.governed_trace_prune_expired_events'
                )
              ) {
                expect(inTransaction).toBe(true)
                stagedDefinition = sql.includes('SET search_path = pg_catalog, pg_temp')
                  ? 'final'
                  : 'indexed'
              }
            }
            return { rows, rowCount: rows.length }
          },
          release() {
            expect(owner).not.toBe(id)
          },
        }),
      })
    }
    return {
      async run(a: Commit, b: Commit) {
        const results = await scheduler.waitFor(Promise.allSettled([startJob(a), startJob(b)]))
        expect(owner).toBeUndefined()
        expect(waiters).toHaveLength(0)
        expect(versions.has(indexed)).toBe(true)
        expect(results).toHaveLength(2)
        return {
          receipt: versions.has(final),
          definition,
          commits: finalCommits.mock.calls.length,
        }
      },
    }
  }
  type Model = { installed: boolean }
  type Jobs = Awaited<ReturnType<typeof connectedJobs>>

  class RunJobs implements fc.AsyncCommand<Model, Jobs> {
    constructor(
      private readonly a: Commit,
      private readonly b: Commit
    ) {}

    check() {
      return true
    }

    async run(model: Model, real: Jobs) {
      model.installed ||= this.a !== 'before' || this.b !== 'before'
      expect(await real.run(this.a, this.b)).toEqual({
        receipt: model.installed,
        definition: model.installed ? 'final' : 'indexed',
        commits: Number(model.installed),
      })
    }

    toString() {
      return `Jobs(${this.a},${this.b})`
    }
  }

  it('reloads durable receipts across competing sessions and lost COMMIT responses', async () => {
    const outcome = fc.constantFrom<Commit>('before', 'lost-ack', 'normal')
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands([fc.tuple(outcome, outcome).map(([a, b]) => new RunJobs(a, b))], {
          maxCommands: 4,
        }),
        async (scheduler, commands) => {
          const real = await connectedJobs(scheduler)
          const model = { installed: false }
          await fc.asyncModelRun(() => ({ model, real }), commands)
          await new RunJobs('lost-ack', 'before').run(model, real)
          expect(scheduler.count()).toBe(0)
        }
      ),
      { numRuns: 16 }
    )
  })
})

describe('D34 migration execution policy', () => {
  it('classifies the post-dev migrations that follow the dev batch', () => {
    expect(PR1_MIGRATION_VERSIONS).toEqual([
      '0137_user_access_foundation',
      '0138_legacy_password_security_epoch_backfill',
      '0139_llm_catalog_prune_columns',
      '0140_llm_catalog_prune_episodes',
      '0141_gfs_resource_changed_notify',
      '0142_gfs_authz_grants_notify',
      '0143_gfs_authz_shares_notify',
      '0144_gfs_authz_operator_links_notify',
      '0145_gfs_authz_control_admins_notify',
      '0146_gfs_authz_team_members_notify',
      '0147_gfs_watch_session_users_notify',
      '0148_oidc_protocol_attempts',
      '0149_oidc_protocol_attempt_expiry_index',
      '0150_oidc_protocol_attempt_browser_binding',
    ])
    // PR2 follows dev's last migration (0150) in consecutive slots. No read
    // binding entity migration remains (WF-14, A6 E1).
    expect(PR2_MIGRATION_VERSIONS).toEqual([
      '0151_workflow_authority_bindings',
      '0152_gfs_upload_authority_bindings',
      '0153_pr2_readiness_evidence',
      '0154_pr2_runtime_privileges',
      '0155_workflow_run_failure_reason',
      '0156_workflow_authorization_pause',
    ])
    expect(RUNNER_MIGRATION_VERSIONS.slice(-35)).toEqual([
      '0157_governed_trace_retention_indexed',
      '0158_governed_trace_retention_hardening',
      '0159_oidc_member_links',
      '0160_oidc_desktop_sign_in',
      '0161_notification_channel_fallback_default_off',
      '0162_notification_preferred_medium_allows_teams',
      '0163_external_channel_identities',
      '0164_delivery_claimed_medium',
      '0165_external_channel_remembered_senders',
      '0166_workflow_approval_link_code_unique',
      '0167_communication_channel_thread_participation',
      '0168_session_catalog',
      '0169_workflow_approval_link_code_limits',
      '0170_workflow_approval_medium_directory_user_id',
      '0171_external_channel_link_revalidation',
      '0172_external_channel_exclusions',
      '0173_external_channel_refused_messages',
      '0174_identity_migration_foundation',
      '0175_unified_identity_authority',
      '0176_unified_identity_users',
      '0177_unified_identity_retirement_operations',
      '0178_unified_identity_admin_invitations',
      '0179_unified_identity_invitations',
      '0180_unified_identity_email_changes',
      '0181_unified_identity_operator_links',
      '0182_unified_identity_administrative_events',
      '0183_unified_identity_channel_exclusions',
      '0184_unified_identity_workflow_runs',
      '0185_unified_identity_workflow_runs_audit',
      '0186_unified_identity_trigger_grants',
      '0187_unified_identity_team_grants',
      '0188_unified_identity_recipe_teams',
      '0189_unified_identity_codex_sign_in_states',
      '0190_oidc_admin_sign_in',
      '0191_trigger_grants_member_actor',
    ])
    expect(PR1_MIGRATION_VERSIONS).not.toContain('0117_control_admin_invitation_replace_inviter')
    expect(PR1_MIGRATION_VERSIONS).not.toContain('0118_control_admin_replace_inviter_accept_guard')
    expect(PR1_MIGRATION_VERSIONS).not.toContain('0119_dynamic_clients_table')
    expect(PR1_MIGRATION_VERSIONS).not.toContain('0120_dynamic_clients_runtime_access')
    expect(PR1_MIGRATION_VERSIONS).not.toContain('0121_oauth_install_identity')
  })

  it('freezes the owner-approved timeout and Job values', () => {
    expect(MIGRATION_EXECUTION_POLICY).toEqual({
      lockTimeoutMs: 10_000,
      ordinaryStatementTimeoutMs: 15_000,
      onlineIndexStatementTimeoutMs: 120_000,
      idleInTransactionTimeoutMs: 15_000,
      jobActiveDeadlineSeconds: 300,
      clientWaitSeconds: 360,
      terminationProofSeconds: 60,
      backoffLimit: 2,
      ttlSecondsAfterFinished: 600,
    })
  })

  // Deploy hosts that copy only deploy/ and scripts/ (evenfire-infra, operator
  // overlays) run the migration script without control-api sources, so the
  // script reads the copy kept next to it.
  it('keeps the deploy script policy byte-identical to the runtime policy', async () => {
    const [runtimePolicy, deployPolicy] = await Promise.all([
      readFile(new URL('../src/migrations/migrationExecutionPolicy.json', import.meta.url)),
      readFile(
        new URL('../../deploy/scripts/control-api-migration-execution-policy.json', import.meta.url)
      ),
    ])
    expect(JSON.parse(runtimePolicy.toString('utf8'))).toEqual(MIGRATION_EXECUTION_POLICY)
    expect(deployPolicy.equals(runtimePolicy)).toBe(true)
  })

  it('classifies exactly 5 existing-table indexes and no fresh-table index', () => {
    expect(PR1_ONLINE_INDEX_PLAN).toHaveLength(5)
    expect(new Set(PR1_ONLINE_INDEX_PLAN.map(index => index.name))).toHaveLength(5)
    expect(
      PR1_ONLINE_INDEX_PLAN.filter(
        index => index.migrationVersion === USER_ACCESS_FOUNDATION_VERSION
      )
    ).toHaveLength(5)
    expect(
      PR1_ONLINE_INDEX_PLAN.some(index => index.name.startsWith('external_user_sessions_'))
    ).toBe(false)
    expect(
      PR1_ONLINE_INDEX_PLAN.some(index => index.name.startsWith('invitation_delivery_commands_'))
    ).toBe(false)
  })

  it('classifies the PR2 online indexes and the ten post-schema constraint validations', () => {
    expect(
      PR2_ONLINE_INDEX_PLAN.map(index => [
        index.migrationVersion,
        index.name,
        index.phase,
        index.replaces,
      ])
    ).toEqual([
      [
        '0151_workflow_authority_bindings',
        'workflow_runs_initiating_authority_binding',
        'after-schema',
        undefined,
      ],
      ['0156_workflow_authorization_pause', 'idx_wr_phase_v2', 'after-schema', 'idx_wr_phase'],
      ['0156_workflow_authorization_pause', 'idx_wr_owner_v2', 'after-schema', 'idx_wr_owner'],
    ])
    expect(
      PR2_POST_SCHEMA_CONSTRAINT_VALIDATIONS.map(entry => [
        entry.migrationVersion,
        entry.table,
        entry.constraint,
      ])
    ).toEqual([
      [
        '0151_workflow_authority_bindings',
        'workflow_runs',
        'workflow_runs_initiating_authority_binding_id_fkey',
      ],
      [
        '0151_workflow_authority_bindings',
        'workflow_approval_requests',
        'workflow_approval_requests_trigger_authority_binding_id_fkey',
      ],
      [
        '0151_workflow_authority_bindings',
        'workflow_approval_requests',
        'workflow_approval_requests_decision_authority_binding_id_fkey',
      ],
      [
        '0151_workflow_authority_bindings',
        'workflow_approval_requests',
        'workflow_approval_requests_consume_authority_binding_id_fkey',
      ],
      [
        '0152_gfs_upload_authority_bindings',
        'gfs_upload_sessions',
        'gfs_upload_sessions_action_authority_object',
      ],
      ['0155_workflow_run_failure_reason', 'workflow_runs', 'workflow_runs_failure_reason_check'],
      ['0156_workflow_authorization_pause', 'workflow_runs', 'workflow_runs_phase_check'],
      ['0156_workflow_authorization_pause', 'workflow_runs', 'workflow_runs_failure_reason_check'],
      [
        '0171_external_channel_link_revalidation',
        'administrative_events',
        'administrative_events_action_check',
      ],
      [
        '0171_external_channel_link_revalidation',
        'administrative_events',
        'administrative_events_target_type_check',
      ],
      ['0176_unified_identity_users', 'users', 'users_lifecycle_state_check'],
      ['0179_unified_identity_invitations', 'invitations', 'invitations_subject_check'],
      [
        '0182_unified_identity_administrative_events',
        'administrative_events',
        'administrative_events_operator_namespace_check',
      ],
      ['0184_unified_identity_workflow_runs', 'workflow_runs', 'workflow_runs_admin_actor_check'],
      [
        '0185_unified_identity_workflow_runs_audit',
        'workflow_runs_audit',
        'workflow_runs_audit_admin_actor_check',
      ],
    ])
    // A version with only constraint validations (0152, 0155) still has
    // post-schema work; the versions without either have none.
    expect(PR2_MIGRATION_VERSIONS.filter(version => hasPostSchemaWork(version))).toEqual([
      '0151_workflow_authority_bindings',
      '0152_gfs_upload_authority_bindings',
      '0155_workflow_run_failure_reason',
      '0156_workflow_authorization_pause',
    ])
    expect(PR1_MIGRATION_VERSIONS.filter(version => hasPostSchemaWork(version))).toEqual([])
    expect(hasPostSchemaWork('0171_external_channel_link_revalidation')).toBe(true)
  })

  it('pins the reviewed PR1 migration bodies byte-for-byte', async () => {
    // PR1 occupies the slots after dev's 0136 other than 0139 and 0140 (dev's
    // catalog prune), and no shared environment holds a receipt for any of
    // them. 0137 creates the user-session tables (sessions, security epochs,
    // the v1 revocation ledger) and their runtime grants; the indexes it needs
    // on pre-existing tables are built online by PR1_ONLINE_INDEX_PLAN. 0138
    // backfills the security epochs from historical password events. 0141 installs gfs_resource_changed_notify(), an AFTER
    // ROW trigger on gfs_resources that sends one pg_notify per written row.
    // 0142-0147 install the GFS watch revocation signals, one table per
    // migration and transaction: 0142 creates the key function
    // gfs_authz_subject_key() and the trigger functions
    // gfs_authz_subject_notify(), gfs_authz_user_notify(),
    // gfs_authz_admin_notify() and gfs_watch_session_notify(), plus the AFTER
    // ROW trigger on gfs_grants; 0143-0147 add AFTER ROW triggers on
    // gfs_shares, gfs_desktop_operator_links, control_admin_users,
    // team_members and users. Every login writes team_members and users, so
    // 0146 and 0147 retry a lost lock wait twice; their lockRetries live in
    // db.ts and are pinned by the lock-retry registration test below.
    const files = [
      [
        'src/services/access/userAccessFoundationSchema.ts',
        'de83799480ec54079f27e18abc5592780594e8b2d1a82759238a5edf1c8ff400',
      ],
      [
        'src/services/gfsWatch/resourceChangedSchema.ts',
        'a044bc9001c5aaa82bdba851d45434acbb87db09f2132240cc918a4cba15261a',
      ],
      [
        'src/services/gfsWatch/authzChangedSchema.ts',
        '94bb4a41f9db114a8f67622e2e1b03dc504b737bdcdb01d523fd98f021e7cd1f',
      ],
    ] as const
    for (const [path, expected] of files) {
      const bytes = await readFile(new URL(`../${path}`, import.meta.url))
      expect(createHash('sha256').update(bytes).digest('hex'), path).toBe(expected)
    }
    // The SQL of 0141-0147 interpolates its channel names from notifySchemas.ts.
    // That file is pinned by these values, not by its hash, because it also
    // carries runtime payload parsers that later changes extend.
    expect(GFS_RESOURCE_CHANGED_CHANNEL).toBe('gfs_resource_changed')
    expect(GFS_AUTHZ_CHANGED_CHANNEL).toBe('gfs_authz_changed')
    expect(GFS_WATCH_SESSION_CHANNEL).toBe('gfs_watch_session')
  })

  it('classifies every PR1 index exactly once', async () => {
    const historicalSql = await Promise.all([
      readFile(
        new URL('../src/services/access/userAccessFoundationSchema.ts', import.meta.url),
        'utf8'
      ),
    ])
    const inTransactionNames = historicalSql
      .flatMap(sql => [...sql.matchAll(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)/g)])
      .map(match => match[1]!)
      .sort()
    const plannedNames = PR1_ONLINE_INDEX_PLAN.map(index => index.name).sort()

    // Only indexes on tables PR1 itself creates are built inside a transaction;
    // every index on a pre-existing table is built online, and only online.
    expect(inTransactionNames).toEqual([...FRESH_TABLE_INDEXES].sort())
    expect(plannedNames).toHaveLength(5)
    // 5 online plus 4 fresh-table indexes.
    expect(new Set([...plannedNames, ...inTransactionNames])).toHaveLength(9)

    // The planned definitions equal the in-transaction definitions S1d removed
    // (canonical form at 579ed2986), so an index built by either path is equivalent.
    const canonical = (value: string) =>
      value
        .replace(/\bCONCURRENTLY\b|\bIF NOT EXISTS\b/g, '')
        .replace(/;\s*$/, '')
        .replace(/\s+/g, ' ')
        .replace(/\s*([(),])\s*/g, '$1')
        .trim()
    const plannedDefinitions = [...PR1_ONLINE_INDEX_PLAN]
      .sort((left, right) => (left.name < right.name ? -1 : 1))
      .map(index => `${index.name}\t${canonical(index.createSql)}`)
      .join('\n')
    expect(createHash('sha256').update(plannedDefinitions).digest('hex')).toBe(
      'ecb09f793b6d95cc9473a91270536e7e17184db23e808b8271625e9ed04a3e8f'
    )
  })

  it('derives every planned createSql as an online CREATE INDEX statement', () => {
    for (const index of PR1_ONLINE_INDEX_PLAN) {
      expect(index.createSql, index.name).toMatch(/^CREATE (?:UNIQUE )?INDEX CONCURRENTLY /)
      expect(index.createSql, index.name).toBe(
        `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX CONCURRENTLY ${index.name} ON ${index.table} (${index.keys.join(', ')})` +
          (index.include ? ` INCLUDE (${index.include.join(', ')})` : '')
      )
    }
  })

  it('states the exact PostgreSQL 16 deparsed definition of a planned index', () => {
    const entry = PR1_ONLINE_INDEX_PLAN.find(
      index => index.name === 'team_members_user_active_idx'
    )!
    expect(expectedIndexDefinition(entry, 'public')).toBe(
      'CREATE INDEX team_members_user_active_idx ON public.team_members USING btree (user_id, status, team_id) INCLUDE (role, updated_at)'
    )
    const unique = onlineIndex({
      migrationVersion: USER_ACCESS_FOUNDATION_VERSION,
      name: 'synthetic_unique_idx',
      table: 'synthetic_table',
      unique: true,
      keys: ['value'],
    })
    expect(unique.createSql).toBe(
      'CREATE UNIQUE INDEX CONCURRENTLY synthetic_unique_idx ON synthetic_table (value)'
    )
    expect(expectedIndexDefinition(unique, 'tenant_schema')).toBe(
      'CREATE UNIQUE INDEX synthetic_unique_idx ON tenant_schema.synthetic_table USING btree (value)'
    )
    expect(() => expectedIndexDefinition(unique, 'Tenant-Schema')).toThrow(
      'Online index synthetic_unique_idx has a non-plain schema: "Tenant-Schema"'
    )
  })

  it.each([
    ['a quoted key', { keys: ['"userId"'] }, 'key'],
    ['a mixed-case key', { keys: ['userId'] }, 'key'],
    ['an expression key', { keys: ['a + b'] }, 'key'],
    ['a parenthesized key', { keys: ['(a)'] }, 'key'],
    ['an expression INCLUDE column', { keys: ['a'], include: ['lower(b)'] }, 'INCLUDE column'],
    ['a schema-qualified table', { keys: ['a'], table: 'public.sample' }, 'table'],
  ])('rejects %s at plan load', (_case, override, role) => {
    expect(() =>
      onlineIndex({
        migrationVersion: USER_ACCESS_FOUNDATION_VERSION,
        name: 'synthetic_idx',
        table: 'sample',
        ...override,
      })
    ).toThrow(`Online index synthetic_idx has a non-plain ${role}`)
  })

  it('rejects an index without keys or with an empty INCLUDE list', () => {
    const base = {
      migrationVersion: USER_ACCESS_FOUNDATION_VERSION,
      name: 'synthetic_idx',
      table: 'sample',
    } as const
    expect(() => onlineIndex({ ...base, keys: [] })).toThrow(
      'Online index synthetic_idx has no keys'
    )
    expect(() => onlineIndex({ ...base, keys: ['a'], include: [] })).toThrow(
      'Online index synthetic_idx has an empty INCLUDE list'
    )
  })
})

describe('D34 PR1 migration runner', () => {
  it('records an accepted PR1 alias receipt in its own transaction without replaying the body', async () => {
    const transactions: string[] = []
    let transaction = 0
    const aliasedVersion: string = PR1_MIGRATION_VERSIONS[1]
    const alias = 'synthetic_pr1_alias'
    const migrations = RUNNER_MIGRATION_VERSIONS.map(version => ({
      version,
      ...(version === aliasedVersion ? { legacyVersions: [alias] } : {}),
      apply: vi.fn(async () => undefined),
    }))
    const appliedVersions = new Set<string>([
      ...RUNNER_MIGRATION_VERSIONS.filter(version => version !== aliasedVersion),
      alias,
    ])
    const recorded: string[] = []
    await applyPendingPr1Migrations({
      db: {
        query: vi.fn(async (sql: string) => {
          if (sql === 'BEGIN') {
            transaction += 1
            transactions.push(`begin:${transaction}`)
          }
          if (sql === 'COMMIT') transactions.push(`commit:${transaction}`)
          if (sql === 'ROLLBACK') transactions.push(`rollback:${transaction}`)
          return { rows: [], rowCount: 0 }
        }),
      },
      migrations,
      appliedVersions,
      recordMigration: async (_db, version) => {
        recorded.push(version)
        transactions.push(`receipt:${transaction}:${version}`)
      },
    })

    expect(recorded).toEqual([aliasedVersion])
    expect(transactions).toEqual(['begin:1', `receipt:1:${aliasedVersion}`, 'commit:1'])
    for (const migration of migrations)
      expect(migration.apply, migration.version).not.toHaveBeenCalled()
    expect(appliedVersions).toContain(aliasedVersion)
  })

  it('commits and records each runner version independently in order', async () => {
    const queries: Array<{ sql: string; values?: unknown[] }> = []
    const indexStates = new Map<string, IndexStateRow>()
    const db = {
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        queries.push({ sql, values })
        if (sql.includes(EARLIER_HEAD_GUARD_MARKER)) return { rows: [], rowCount: 0 }
        if (sql.includes('FROM pg_class index_rel')) {
          const state = indexStates.get(String(values?.[0]))
          return { rows: state ? [state] : [], rowCount: state ? 1 : 0 }
        }
        if (sql.startsWith('CREATE INDEX CONCURRENTLY')) {
          const entry = ONLINE_INDEX_PLAN.find(index => sql === index.createSql)
          if (entry) indexStates.set(entry.name, plannedIndexState(entry))
        }
        return { rows: [], rowCount: 0 }
      }),
    }
    const applied: string[] = []
    const migrations = RUNNER_MIGRATION_VERSIONS.map(version => ({
      version,
      apply: vi.fn(async () => undefined),
    }))

    await applyPendingPr1Migrations({
      db,
      migrations,
      appliedVersions: new Set(),
      recordMigration: async (_db, version) => {
        applied.push(version)
      },
    })

    expect(applied).toEqual(RUNNER_MIGRATION_VERSIONS)
    // One transaction per version without post-schema work (0137-0150,
    // 0153-0154, 0157 to 0170_workflow_approval_medium_directory_user_id,
    // 0172_external_channel_exclusions, 0173_external_channel_refused_messages,
    // 0174_identity_migration_foundation, 0175_unified_identity_authority, 0177,
    // 0178, 0180, 0181, 0183 and 0186 to 0191_trigger_grants_member_actor);
    // a version with it commits its schema, each validation and its receipt
    // separately: 0151 1 + 4 + 1, 0152 1 + 1 + 1, 0155 1 + 1 + 1, 0156 1 + 2 + 1,
    // 0171 1 + 2 + 1, and 0176, 0179, 0182, 0184 and 0185 1 + 1 + 1 each.
    const transactions = 45 + 6 + 3 + 3 + 4 + 4 + 5 * 3
    expect(queries.filter(({ sql }) => sql === 'BEGIN')).toHaveLength(transactions)
    expect(queries.filter(({ sql }) => sql === 'COMMIT')).toHaveLength(transactions)
    expect(queries.filter(({ sql }) => sql === 'ROLLBACK')).toHaveLength(0)
    expect(queries.filter(({ sql }) => VALIDATE_CONSTRAINT.test(sql))).toHaveLength(15)
  })

  it('runs after-schema online indexes, then each constraint validation, before recording', async () => {
    const events: string[] = []
    const indexStates = new Map<string, IndexStateRow>()
    let inTransaction = false
    const db = {
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        if (sql === 'BEGIN') inTransaction = true
        if (sql === 'COMMIT' || sql === 'ROLLBACK') inTransaction = false
        if (sql.includes('FROM pg_class index_rel')) {
          const state = indexStates.get(String(values?.[0]))
          return { rows: state ? [state] : [], rowCount: state ? 1 : 0 }
        }
        if (sql.startsWith('CREATE INDEX CONCURRENTLY')) {
          const entry = ONLINE_INDEX_PLAN.find(index => sql === index.createSql)
          if (entry) {
            events.push(`create:${entry.name}:${inTransaction}`)
            indexStates.set(entry.name, plannedIndexState(entry))
          }
        }
        // The online bound (120 s), not the ordinary 15 s bound every
        // bounded transaction sets first.
        if (sql === "SET LOCAL statement_timeout = '120000ms'") {
          events.push(`bound:120000ms:${inTransaction}`)
        }
        const validation = VALIDATE_CONSTRAINT.exec(sql)
        if (validation) events.push(`validate:${validation[2]}:${inTransaction}`)
        return { rows: [], rowCount: 0 }
      }),
    }
    const pendingVersion = '0151_workflow_authority_bindings'
    const appliedVersions = new Set<string>(
      RUNNER_MIGRATION_VERSIONS.filter(version => version !== pendingVersion)
    )
    const migrations = RUNNER_MIGRATION_VERSIONS.map(version => ({
      version,
      apply: vi.fn(async () => {
        if (version === pendingVersion) events.push(`apply:${inTransaction}`)
      }),
    }))

    await applyPendingPr1Migrations({
      db,
      migrations,
      appliedVersions,
      recordMigration: async (_db, version) => {
        if (version === pendingVersion) events.push(`record:${inTransaction}`)
      },
    })

    const validate = (constraint: string) => [`bound:120000ms:true`, `validate:${constraint}:true`]
    expect(events).toEqual([
      'apply:true',
      'create:workflow_runs_initiating_authority_binding:false',
      ...validate('workflow_runs_initiating_authority_binding_id_fkey'),
      ...validate('workflow_approval_requests_trigger_authority_binding_id_fkey'),
      ...validate('workflow_approval_requests_decision_authority_binding_id_fkey'),
      ...validate('workflow_approval_requests_consume_authority_binding_id_fkey'),
      'record:true',
    ])
  })

  it.each([
    ['0152_gfs_upload_authority_bindings', ['gfs_upload_sessions_action_authority_object']],
    ['0155_workflow_run_failure_reason', ['workflow_runs_failure_reason_check']],
  ])(
    'validates the constraints of %s, which has no online index, after its schema commits',
    async (pendingVersion, constraints) => {
      const events: string[] = []
      let inTransaction = false
      let transaction = 0
      const db = {
        query: vi.fn(async (sql: string) => {
          if (sql === 'BEGIN') {
            inTransaction = true
            transaction += 1
          }
          if (sql === 'COMMIT' || sql === 'ROLLBACK') inTransaction = false
          const validation = VALIDATE_CONSTRAINT.exec(sql)
          if (validation) events.push(`validate:${validation[2]}:${transaction}:${inTransaction}`)
          return { rows: [], rowCount: 0 }
        }),
      }
      const appliedVersions = new Set<string>(
        RUNNER_MIGRATION_VERSIONS.filter(version => version !== pendingVersion)
      )
      const migrations = RUNNER_MIGRATION_VERSIONS.map(version => ({
        version,
        apply: vi.fn(async () => {
          if (version === pendingVersion) events.push(`apply:${transaction}:${inTransaction}`)
        }),
      }))

      await applyPendingPr1Migrations({
        db,
        migrations,
        appliedVersions,
        recordMigration: async (_db, version) => {
          if (version === pendingVersion) events.push(`record:${transaction}:${inTransaction}`)
        },
      })

      expect(events).toEqual([
        'apply:1:true',
        ...constraints.map((constraint, index) => `validate:${constraint}:${index + 2}:true`),
        `record:${constraints.length + 2}:true`,
      ])
    }
  )

  it('surfaces a failed validation error itself, records nothing, and rolls that validation back', async () => {
    // A fake session that behaves as PostgreSQL does after a failed statement
    // inside a transaction: every statement but ROLLBACK is rejected with
    // 25P02 until the transaction ends. A cleanup statement issued inside the
    // aborted transaction would therefore replace the VALIDATE error.
    const queries: string[] = []
    const rejectedWhileAborted: string[] = []
    let inTransaction = false
    let aborted = false
    const validationError = Object.assign(
      new Error('canceling statement due to statement timeout'),
      { code: '57014' }
    )
    const query = vi.fn(async (sql: string) => {
      queries.push(sql)
      if (sql === 'ROLLBACK') {
        inTransaction = false
        aborted = false
        return { rows: [], rowCount: 0 }
      }
      if (aborted) {
        rejectedWhileAborted.push(sql)
        throw Object.assign(
          new Error(
            'current transaction is aborted, commands ignored until end of transaction block'
          ),
          { code: '25P02' }
        )
      }
      if (sql === 'BEGIN') inTransaction = true
      if (sql === 'COMMIT') inTransaction = false
      if (VALIDATE_CONSTRAINT.test(sql)) {
        if (inTransaction) aborted = true
        throw validationError
      }
      return { rows: [], rowCount: 0 }
    })
    const pendingVersion = '0155_workflow_run_failure_reason'
    const appliedVersions = new Set<string>(
      RUNNER_MIGRATION_VERSIONS.filter(version => version !== pendingVersion)
    )
    const migrations = RUNNER_MIGRATION_VERSIONS.map(version => ({
      version,
      apply: vi.fn(async () => undefined),
    }))
    const recordMigration = vi.fn(async () => undefined)

    await expect(
      applyPendingPr1Migrations({
        db: { query },
        migrations,
        appliedVersions,
        recordMigration,
      })
    ).rejects.toBe(validationError)

    // Witness: the schema transaction committed and the validation was issued
    // once, inside its own transaction.
    expect(
      migrations.find(migration => migration.version === pendingVersion)!.apply
    ).toHaveBeenCalledTimes(1)
    expect(
      queries.filter(
        sql =>
          sql === 'ALTER TABLE workflow_runs VALIDATE CONSTRAINT workflow_runs_failure_reason_check'
      )
    ).toHaveLength(1)
    expect(queries.slice(-2)).toEqual([
      'ALTER TABLE workflow_runs VALIDATE CONSTRAINT workflow_runs_failure_reason_check',
      'ROLLBACK',
    ])
    expect(rejectedWhileAborted).toEqual([])
    expect(recordMigration).not.toHaveBeenCalled()
    expect(appliedVersions).not.toContain(pendingVersion)
  })

  it('does not record an after-schema migration when its online index fails', async () => {
    const query = vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.includes('FROM pg_class index_rel')) return { rows: [], rowCount: 0 }
      if (sql.startsWith('CREATE INDEX CONCURRENTLY')) throw new Error('online index failed')
      return { rows: [], rowCount: 0 }
    })
    const pendingVersion = '0151_workflow_authority_bindings'
    const appliedVersions = new Set<string>(
      RUNNER_MIGRATION_VERSIONS.filter(version => version !== pendingVersion)
    )
    const migrations = RUNNER_MIGRATION_VERSIONS.map(version => ({
      version,
      apply: vi.fn(async () => undefined),
    }))
    const recordMigration = vi.fn(async () => undefined)

    await expect(
      applyPendingPr1Migrations({
        db: { query },
        migrations,
        appliedVersions,
        recordMigration,
      })
    ).rejects.toThrow('online index failed')

    expect(recordMigration).not.toHaveBeenCalled()
    expect(appliedVersions).not.toContain(pendingVersion)
  })

  it('stops after a failed version and rolls back only that version', async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
    const applyOrder: string[] = []
    const migrations = [
      ...PR1_MIGRATION_VERSIONS.map(version => ({
        version,
        legacyVersions: [`legacy_${version}`],
        apply: vi.fn(async () => {
          applyOrder.push(version)
          if (version === PR1_MIGRATION_VERSIONS[1]) throw new Error('boom')
        }),
      })),
    ]
    await expect(
      applyPendingPr1Migrations({
        db: { query },
        migrations,
        appliedVersions: new Set([
          ...PR1_ONLINE_INDEX_PLAN.map(index => `legacy_${index.migrationVersion}`),
        ]),
        recordMigration: async () => undefined,
      })
    ).rejects.toThrow('boom')
    expect(applyOrder).not.toContain(PR1_MIGRATION_VERSIONS[0])
    expect(query).toHaveBeenCalledWith('ROLLBACK')
  })

  it('rejects a lockRetries outside 0..3 before applying anything', async () => {
    for (const lockRetries of [-1, 4, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const apply = vi.fn(async () => undefined)
      const query = vi.fn(async () => ({ rows: [], rowCount: 0 }))
      await expect(
        applyPendingPr1Migrations({
          db: { query },
          migrations: PR1_MIGRATION_VERSIONS.map((version, index) => ({
            version,
            ...(index === PR1_MIGRATION_VERSIONS.length - 1 ? { lockRetries } : {}),
            apply,
          })),
          appliedVersions: new Set(),
          recordMigration: async () => undefined,
        }),
        String(lockRetries)
      ).rejects.toThrow(/lockRetries must be an integer from 0 to 3/)
      expect(apply).not.toHaveBeenCalled()
      expect(query).not.toHaveBeenCalled()
    }
    // The bounds themselves are accepted.
    for (const lockRetries of [0, 3]) {
      await applyPendingPr1Migrations({
        db: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) },
        migrations: RUNNER_MIGRATION_VERSIONS.map(version => ({
          version,
          lockRetries,
          apply: async () => undefined,
        })),
        appliedVersions: new Set(RUNNER_MIGRATION_VERSIONS),
        recordMigration: async () => undefined,
      })
    }
  })

  it('registers lock retries only on the migrations that take a lock on a table that requests or polls use', async () => {
    const { CONTROL_API_MIGRATIONS } = await import('../src/db.js')
    const withRetries = CONTROL_API_MIGRATIONS.filter(
      migration => (migration as { lockRetries?: number }).lockRetries !== undefined
    ).map(migration => [migration.version, (migration as { lockRetries?: number }).lockRetries])
    expect(withRetries).toEqual([
      ['0146_gfs_authz_team_members_notify', 2],
      ['0147_gfs_watch_session_users_notify', 2],
      // Both OIDC migrations below add a foreign key to users, which needs a
      // lock on it.
      ['0159_oidc_member_links', 2],
      ['0160_oidc_desktop_sign_in', 2],
      // 0161's ALTER TABLE needs an exclusive lock on user_notification_preferences,
      // which every channel claim poll reads.
      ['0161_notification_channel_fallback_default_off', 2],
      // 0162's ALTER TABLE takes the same lock on the same table.
      ['0162_notification_preferred_medium_allows_teams', 2],
      // 0163 builds users_lower_email_idx, which needs a lock on users.
      ['0163_external_channel_identities', 2],
      // 0164's ALTER TABLE needs an exclusive lock on notification_deliveries,
      // which every channel claim poll reads and updates.
      ['0164_delivery_claimed_medium', 2],
      // 0165's ALTER TABLE needs an exclusive lock on users, which every sign-in
      // reads and updates.
      ['0165_external_channel_remembered_senders', 2],
      // 0168's foreign keys to users need the same lock as the OIDC ones.
      ['0168_session_catalog', 2],
      // 0170's ALTER TABLE and preference clear need exclusive locks on
      // workflow_approval_medium_accounts and user_notification_preferences,
      // which the channel claim poll reads.
      ['0170_workflow_approval_medium_directory_user_id', 2],
      // 0171 replaces CHECK constraints, which needs exclusive locks on
      // external_channel_identities, which every External channel message reads,
      // and on administrative_events; its schema transaction is retried, its
      // validations are not.
      ['0171_external_channel_link_revalidation', 2],
      // 0172's foreign key to users needs the same lock as the OIDC ones.
      ['0172_external_channel_exclusions', 2],
      // 0174's ALTER TABLE needs the same lock on users as 0165's.
      ['0174_identity_migration_foundation', 2],
      // 0175's mapping table references users and control_admin_users.
      ['0175_unified_identity_authority', 2],
      // Each of these changes one live table, most with a foreign key to users.
      ['0176_unified_identity_users', 2],
      ['0177_unified_identity_retirement_operations', 2],
      ['0178_unified_identity_admin_invitations', 2],
      ['0179_unified_identity_invitations', 2],
      ['0180_unified_identity_email_changes', 2],
      ['0181_unified_identity_operator_links', 2],
      ['0182_unified_identity_administrative_events', 2],
      ['0183_unified_identity_channel_exclusions', 2],
      ['0184_unified_identity_workflow_runs', 2],
      ['0185_unified_identity_workflow_runs_audit', 2],
      ['0186_unified_identity_trigger_grants', 2],
      ['0187_unified_identity_team_grants', 2],
      ['0188_unified_identity_recipe_teams', 2],
      ['0189_unified_identity_codex_sign_in_states', 2],
      // 0190's ALTER TABLE locks the attempts of every sign-in through OIDC.
      ['0190_oidc_admin_sign_in', 2],
      // 0191's ALTER TABLE locks the history of workflow grants.
      ['0191_trigger_grants_member_actor', 2],
    ])
  })

  // The SQLSTATE of a lost lock wait comes from real PostgreSQL in
  // gfsWatch.authzSessionTriggers.realPostgres.integration.test.ts; these cases
  // pin the runner's bounds around it and around a lost deadlock.
  describe('lock retries', () => {
    const retried = '0147_gfs_watch_session_users_notify'
    const validated = '0171_external_channel_link_revalidation'

    // Runs one pending version, `retried` unless named. `failures` are thrown by
    // its first applies, `validationFailure` by every VALIDATE it sends.
    function lockFailingRun(
      failures: Array<{ code?: string }>,
      lockRetries?: number,
      {
        version: pending = retried,
        validationFailure,
      }: { version?: string; validationFailure?: { code: string } } = {}
    ) {
      const transactions: string[] = []
      const validations: string[] = []
      const sleeps: number[] = []
      const recorded: string[] = []
      let calls = 0
      const migrations = RUNNER_MIGRATION_VERSIONS.map(version => ({
        version,
        ...(version === pending && lockRetries !== undefined ? { lockRetries } : {}),
        apply: vi.fn(async () => {
          if (version !== pending) return
          const failure = failures[calls]
          calls += 1
          if (failure) throw Object.assign(new Error('lock'), failure)
        }),
      }))
      const run = applyPendingPr1Migrations({
        db: {
          query: vi.fn(async (sql: string) => {
            if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') transactions.push(sql)
            const validation = VALIDATE_CONSTRAINT.exec(sql)
            if (validation) {
              validations.push(validation[2]!)
              if (validationFailure) throw Object.assign(new Error('lock'), validationFailure)
            }
            return { rows: [], rowCount: 0 }
          }),
        },
        migrations,
        appliedVersions: new Set(RUNNER_MIGRATION_VERSIONS.filter(version => version !== pending)),
        recordMigration: async (_db, version) => {
          recorded.push(version)
        },
        sleep: async ms => {
          sleeps.push(ms)
        },
      })
      return { run, transactions, validations, sleeps, recorded, attempts: () => calls }
    }

    it('retries the whole transaction after a lock timeout and then records once', async () => {
      const r = lockFailingRun([{ code: '55P03' }, { code: '55P03' }], 2)
      await r.run
      expect(r.attempts()).toBe(3)
      expect(r.recorded).toEqual([retried])
      expect(r.transactions).toEqual(['BEGIN', 'ROLLBACK', 'BEGIN', 'ROLLBACK', 'BEGIN', 'COMMIT'])
      expect(r.sleeps).toEqual([1_000, 2_000])
    })

    it('gives up after its retries and surfaces the lock error', async () => {
      const r = lockFailingRun([{ code: '55P03' }, { code: '55P03' }, { code: '55P03' }], 2)
      await expect(r.run).rejects.toMatchObject({ code: '55P03' })
      expect(r.attempts()).toBe(3)
      expect(r.recorded).toEqual([])
    })

    it('retries the whole transaction after a lost deadlock, within the same limit', async () => {
      const won = lockFailingRun([{ code: '40P01' }, { code: '55P03' }], 2)
      await won.run
      expect(won.attempts()).toBe(3)
      expect(won.recorded).toEqual([retried])
      expect(won.transactions).toEqual([
        'BEGIN',
        'ROLLBACK',
        'BEGIN',
        'ROLLBACK',
        'BEGIN',
        'COMMIT',
      ])
      expect(won.sleeps).toEqual([1_000, 2_000])

      const lost = lockFailingRun([{ code: '55P03' }, { code: '40P01' }, { code: '40P01' }], 2)
      await expect(lost.run).rejects.toMatchObject({ code: '40P01' })
      expect(lost.attempts()).toBe(3)
      expect(lost.recorded).toEqual([])
    })

    it('does not retry other errors, nor a version without lockRetries', async () => {
      for (const code of ['57014', '40001']) {
        const other = lockFailingRun([{ code }], 2)
        await expect(other.run).rejects.toMatchObject({ code })
        expect(other.attempts(), code).toBe(1)
      }

      for (const code of ['55P03', '40P01']) {
        const noRetries = lockFailingRun([{ code }])
        await expect(noRetries.run).rejects.toMatchObject({ code })
        expect(noRetries.attempts(), code).toBe(1)
        expect(noRetries.sleeps, code).toEqual([])
      }
    })

    it('retries only the schema transaction of a version with constraint validations', async () => {
      const r = lockFailingRun([{ code: '55P03' }], 2, { version: validated })
      await r.run
      expect(r.attempts()).toBe(2)
      expect(r.validations).toEqual([
        'administrative_events_action_check',
        'administrative_events_target_type_check',
      ])
      expect(r.recorded).toEqual([validated])
      // The lost attempt, then the schema, two validations and the receipt.
      expect(r.transactions).toEqual([
        'BEGIN',
        'ROLLBACK',
        ...Array.from({ length: 4 }, () => ['BEGIN', 'COMMIT']).flat(),
      ])
      expect(r.sleeps).toEqual([1_000])
    })

    it('does not retry the schema transaction of a validated version without lockRetries', async () => {
      const r = lockFailingRun([{ code: '55P03' }], undefined, {
        version: '0155_workflow_run_failure_reason',
      })
      await expect(r.run).rejects.toMatchObject({ code: '55P03' })
      expect(r.attempts()).toBe(1)
      expect(r.transactions).toEqual(['BEGIN', 'ROLLBACK'])
      expect(r.validations).toEqual([])
      expect(r.recorded).toEqual([])
      expect(r.sleeps).toEqual([])
    })

    it('does not retry a constraint validation that loses its lock wait or a deadlock', async () => {
      for (const code of ['55P03', '40P01']) {
        const r = lockFailingRun([], 2, { version: validated, validationFailure: { code } })
        await expect(r.run).rejects.toMatchObject({ code })
        expect(r.attempts(), code).toBe(1)
        expect(r.validations, code).toEqual(['administrative_events_action_check'])
        expect(r.transactions, code).toEqual(['BEGIN', 'COMMIT', 'BEGIN', 'ROLLBACK'])
        expect(r.recorded, code).toEqual([])
        expect(r.sleeps, code).toEqual([])
      }
    })
  })

  it('fails closed for an unclassified migration after the dev batch', async () => {
    await expect(
      applyPendingPr1Migrations({
        db: { query: vi.fn() },
        migrations: [
          ...RUNNER_MIGRATION_VERSIONS.map(version => ({ version, apply: vi.fn() })),
          { version: '0199_unclassified', apply: vi.fn() },
        ],
        appliedVersions: new Set(),
        recordMigration: vi.fn(),
      })
    ).rejects.toThrow('Unclassified post-dev migrations: 0199_unclassified')
  })

  it('rejects a historical alias that collides with a canonical DEV identity', async () => {
    const migrations = [
      { version: '0129_workflow_schedules_concurrency_policy', apply: vi.fn() },
      ...PR1_MIGRATION_VERSIONS.map(version => ({
        version,
        ...(version === USER_ACCESS_FOUNDATION_VERSION
          ? { legacyVersions: ['0129_workflow_schedules_concurrency_policy'] }
          : {}),
        apply: vi.fn(),
      })),
    ]
    await expect(
      applyPendingPr1Migrations({
        db: { query: vi.fn() },
        migrations,
        appliedVersions: new Set(),
        recordMigration: vi.fn(),
      })
    ).rejects.toThrow(
      'Migration alias collides with canonical version: 0129_workflow_schedules_concurrency_policy'
    )
  })

  it('leaves dev migrations to the initDb dev batch and applies only PR1 versions', async () => {
    const indexStates = new Map<string, IndexStateRow>()
    const db = {
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        if (sql.includes(EARLIER_HEAD_GUARD_MARKER)) return { rows: [], rowCount: 0 }
        if (sql.includes('FROM pg_class index_rel')) {
          const state = indexStates.get(String(values?.[0]))
          return { rows: state ? [state] : [], rowCount: state ? 1 : 0 }
        }
        if (sql.startsWith('CREATE INDEX CONCURRENTLY')) {
          const entry = ONLINE_INDEX_PLAN.find(index => sql === index.createSql)
          if (entry) indexStates.set(entry.name, plannedIndexState(entry))
        }
        return { rows: [], rowCount: 0 }
      }),
    }
    const applyOrder: string[] = []
    const recorded: string[] = []
    const devMigrations = [
      '0129_workflow_schedules_concurrency_policy',
      '0130_password_login_success_admission',
    ].map(version => ({ version, apply: vi.fn(async () => undefined) }))
    await applyPendingPr1Migrations({
      db,
      migrations: [
        ...devMigrations,
        ...RUNNER_MIGRATION_VERSIONS.map(version => ({
          version,
          apply: vi.fn(async () => {
            applyOrder.push(version)
          }),
        })),
      ],
      appliedVersions: new Set(),
      recordMigration: async (_db, version) => {
        recorded.push(version)
      },
    })

    expect(applyOrder).toEqual(RUNNER_MIGRATION_VERSIONS)
    expect(recorded).toEqual(RUNNER_MIGRATION_VERSIONS)
    for (const migration of devMigrations) {
      expect(migration.apply, migration.version).not.toHaveBeenCalled()
    }
  })
})

describe('PR1 earlier-head guard', () => {
  function guardedDb(guardRows: unknown[]) {
    const queries: Array<{ sql: string; values?: unknown[] }> = []
    const query = vi.fn(async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values })
      if (sql.includes(EARLIER_HEAD_GUARD_MARKER)) {
        return { rows: guardRows, rowCount: guardRows.length }
      }
      return { rows: [], rowCount: 0 }
    })
    return { db: { query }, queries }
  }

  function pr1Migrations(legacyVersionsFor: Record<string, readonly string[]> = {}) {
    return RUNNER_MIGRATION_VERSIONS.map(version => ({
      version,
      ...(legacyVersionsFor[version] ? { legacyVersions: legacyVersionsFor[version] } : {}),
      apply: vi.fn(async () => undefined),
    }))
  }

  it('rejects recorded earlier-head versions, including prefixes below 0130 and hexadecimal prefixes, before any PR1 work', async () => {
    const { db, queries } = guardedDb([])
    const migrations = pr1Migrations()
    const recordMigration = vi.fn()

    const rejection = applyPendingPr1Migrations({
      db,
      migrations,
      appliedVersions: new Set([
        '0129_workflow_schedules_concurrency_policy',
        '0130_password_login_success_admission',
        '0126_user_access_foundation',
        '0133_catalog_utf8_ordering',
        '0137_user_access_foundation',
        // The versions earlier heads recorded just below the current PR1 numbers.
        '0131_user_access_foundation',
        '0132_legacy_password_security_epoch_backfill',
        // Dev's own migrations under those same numbers: the exact message below
        // proves the guard reads the name, not the number.
        '0131_llm_provider_catalog_settings',
        '0132_llm_catalog_dismissed',
        // Earlier heads also recorded hexadecimal prefixes.
        '010a_invitation_delivery_commands',
        '012b_user_access_foundation_definer_temp_shadow_hardening',
        // A dev receipt with a hexadecimal prefix whose name is not an
        // earlier-head name: the exact message below proves it is not named.
        '00a0_codex_subscription_connections',
      ]),
      recordMigration,
    })

    await expect(rejection).rejects.toThrow(
      'recorded versions [010a_invitation_delivery_commands, 0126_user_access_foundation, 012b_user_access_foundation_definer_temp_shadow_hardening, 0131_user_access_foundation, 0132_legacy_password_security_epoch_backfill, 0133_catalog_utf8_ordering]; functions []; tables []; ' +
        EARLIER_HEAD_DOC_REFERENCE
    )
    // Liveness witness: the guard ran its catalog probe once, with the table list.
    const guardQueries = queries.filter(({ sql }) => sql.includes(EARLIER_HEAD_GUARD_MARKER))
    expect(guardQueries).toHaveLength(1)
    expect(guardQueries[0]!.values?.[0]).toHaveLength(12)
    expect(queries.map(({ sql }) => sql)).toEqual([guardQueries[0]!.sql])
    for (const migration of migrations) expect(migration.apply).not.toHaveBeenCalled()
    expect(recordMigration).not.toHaveBeenCalled()
  })

  it('rejects earlier-head functions and tables that the catalog probe finds', async () => {
    const { db, queries } = guardedDb([
      { kind: 'function', name: 'authorization_bump_user_revision(uuid)' },
      { kind: 'function', name: 'authorization_bump_user_row_revision()' },
      { kind: 'table', name: 'authorization_catalog_writer_components' },
    ])

    await expect(
      applyPendingPr1Migrations({
        db,
        migrations: pr1Migrations(),
        appliedVersions: new Set(['0131_invitation_delivery_commands']),
        recordMigration: vi.fn(),
      })
    ).rejects.toThrow(
      'recorded versions [0131_invitation_delivery_commands]; ' +
        'functions [authorization_bump_user_revision(uuid), authorization_bump_user_row_revision()]; ' +
        'tables [authorization_catalog_writer_components]; ' +
        EARLIER_HEAD_DOC_REFERENCE
    )
    expect(queries).toHaveLength(1)
  })

  it('accepts a registered alias of an earlier name and proceeds when the probe is empty', async () => {
    const { db, queries } = guardedDb([])
    const indexes = new Map(ONLINE_INDEX_PLAN.map(index => [index.name, plannedIndexState(index)]))
    const guardedQuery = db.query
    db.query = vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.includes('FROM pg_class index_rel')) {
        const index = indexes.get(String(values?.[0]))
        return { rows: index ? [index] : [], rowCount: index ? 1 : 0 }
      }
      return guardedQuery(sql, values)
    })
    const recorded: string[] = []
    const migrations = pr1Migrations({
      '0138_legacy_password_security_epoch_backfill': [
        '0134_legacy_password_security_epoch_backfill',
      ],
    })

    await applyPendingPr1Migrations({
      db,
      migrations,
      appliedVersions: new Set([
        '0137_user_access_foundation',
        '0134_legacy_password_security_epoch_backfill',
        ...PR2_MIGRATION_VERSIONS,
      ]),
      recordMigration: async (_db, version) => {
        recorded.push(version)
      },
    })

    expect(queries.filter(({ sql }) => sql.includes(EARLIER_HEAD_GUARD_MARKER))).toHaveLength(1)
    // 0138 is recorded through its alias; the versions after it apply normally.
    expect(recorded).toEqual([
      '0138_legacy_password_security_epoch_backfill',
      '0139_llm_catalog_prune_columns',
      '0140_llm_catalog_prune_episodes',
      '0141_gfs_resource_changed_notify',
      '0142_gfs_authz_grants_notify',
      '0143_gfs_authz_shares_notify',
      '0144_gfs_authz_operator_links_notify',
      '0145_gfs_authz_control_admins_notify',
      '0146_gfs_authz_team_members_notify',
      '0147_gfs_watch_session_users_notify',
      '0148_oidc_protocol_attempts',
      '0149_oidc_protocol_attempt_expiry_index',
      '0150_oidc_protocol_attempt_browser_binding',
      '0157_governed_trace_retention_indexed',
      '0158_governed_trace_retention_hardening',
      '0159_oidc_member_links',
      '0160_oidc_desktop_sign_in',
      '0161_notification_channel_fallback_default_off',
      '0162_notification_preferred_medium_allows_teams',
      '0163_external_channel_identities',
      '0164_delivery_claimed_medium',
      '0165_external_channel_remembered_senders',
      '0166_workflow_approval_link_code_unique',
      '0167_communication_channel_thread_participation',
      '0168_session_catalog',
      '0169_workflow_approval_link_code_limits',
      '0170_workflow_approval_medium_directory_user_id',
      '0171_external_channel_link_revalidation',
      '0172_external_channel_exclusions',
      '0173_external_channel_refused_messages',
      '0174_identity_migration_foundation',
      '0175_unified_identity_authority',
      '0176_unified_identity_users',
      '0177_unified_identity_retirement_operations',
      '0178_unified_identity_admin_invitations',
      '0179_unified_identity_invitations',
      '0180_unified_identity_email_changes',
      '0181_unified_identity_operator_links',
      '0182_unified_identity_administrative_events',
      '0183_unified_identity_channel_exclusions',
      '0184_unified_identity_workflow_runs',
      '0185_unified_identity_workflow_runs_audit',
      '0186_unified_identity_trigger_grants',
      '0187_unified_identity_team_grants',
      '0188_unified_identity_recipe_teams',
      '0189_unified_identity_codex_sign_in_states',
      '0190_oidc_admin_sign_in',
      '0191_trigger_grants_member_actor',
    ])
  })
})

describe('D34 online-index recovery', () => {
  it('repairs only an equivalent invalid index and rejects a different definition', async () => {
    const entry = PR1_ONLINE_INDEX_PLAN[0]!
    const states = new Map(
      PR1_ONLINE_INDEX_PLAN.filter(
        candidate => candidate.migrationVersion === entry.migrationVersion
      ).map(candidate => [
        candidate.name,
        { ...plannedIndexState(candidate), indisvalid: candidate.name !== entry.name },
      ])
    )
    const query = vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.includes('FROM pg_class index_rel')) {
        const state = states.get(String(values?.[0]))
        return { rows: state ? [state] : [], rowCount: state ? 1 : 0 }
      }
      if (sql.startsWith('DROP INDEX CONCURRENTLY')) {
        states.delete(entry.name)
        return { rows: [], rowCount: 0 }
      }
      if (sql.startsWith('CREATE INDEX CONCURRENTLY')) {
        const candidate = PR1_ONLINE_INDEX_PLAN.find(index => index.createSql === sql)!
        states.set(candidate.name, plannedIndexState(candidate))
      }
      return { rows: [], rowCount: 0 }
    })
    await preparePr1Migration({ query }, entry.migrationVersion)
    expect(query).toHaveBeenCalledWith(`DROP INDEX CONCURRENTLY ${entry.name}`)
    expect(query).toHaveBeenCalledWith(entry.createSql)

    // Exact comparison: the createSql text (not PostgreSQL's deparsed form) and
    // a reordered INCLUDE list are both rejected.
    for (const definition of [
      entry.createSql,
      expectedIndexDefinition(entry, 'public').replace(
        'INCLUDE (role, updated_at)',
        'INCLUDE (updated_at, role)'
      ),
      'CREATE INDEX wrong ON team_members (team_id)',
    ]) {
      states.set(entry.name, { ...plannedIndexState(entry), definition })
      await expect(preparePr1Migration({ query }, entry.migrationVersion)).rejects.toThrow(
        `Non-equivalent existing index: ${entry.name}`
      )
    }
  })
})

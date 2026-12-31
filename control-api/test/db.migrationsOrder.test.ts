import { describe, expect, it, vi } from 'vitest'
import {
  PR1_MIGRATION_VERSIONS,
  PR2_MIGRATION_VERSIONS,
} from '../src/migrations/migrationRunner.js'

// Mock pg exactly like the other db.*.test.ts specs so importing ../src/db.js
// does not spin up a real Pool as a module side effect.
vi.mock('pg', () => ({
  Pool: vi.fn(function MockPool() {
    return {
      connect: vi.fn(),
      query: vi.fn(),
    }
  }),
}))

describe('CONTROL_API_MIGRATIONS ordering invariant', () => {
  it('is strictly increasing by version-string across the whole array', async () => {
    const { CONTROL_API_MIGRATIONS } = await import('../src/db.js')
    const versions = CONTROL_API_MIGRATIONS.map(m => m.version)

    // Migrations are applied in ARRAY ORDER and tracked by full version-string
    // in schema_migrations. Comparing lexicographically (a < b) mirrors that
    // apply order, so the array must be strictly increasing to stay predictable
    // after any future renumber/merge.
    const offenders: string[] = []
    for (let i = 1; i < versions.length; i += 1) {
      const prev = versions[i - 1]!
      const curr = versions[i]!
      if (!(prev < curr)) {
        offenders.push(`index ${i - 1}->${i}: '${prev}' !< '${curr}'`)
      }
    }

    expect(offenders, `non-monotonic version pair(s):\n${offenders.join('\n')}`).toEqual([])
  })

  it('has no duplicate version-strings', async () => {
    const { CONTROL_API_MIGRATIONS } = await import('../src/db.js')
    const versions = CONTROL_API_MIGRATIONS.map(m => m.version)

    const seen = new Set<string>()
    const duplicates: string[] = []
    for (const v of versions) {
      if (seen.has(v)) {
        duplicates.push(v)
      }
      seen.add(v)
    }

    expect(duplicates, `duplicate version-string(s):\n${duplicates.join('\n')}`).toEqual([])
  })

  it('assigns each migration a unique numeric slot', async () => {
    const { CONTROL_API_MIGRATIONS } = await import('../src/db.js')
    const slots = CONTROL_API_MIGRATIONS.map(migration => migration.version.slice(0, 4))
    const duplicates = slots.filter((slot, index) => slots.indexOf(slot) !== index)

    expect(duplicates, `duplicate migration slot(s):\n${duplicates.join('\n')}`).toEqual([])
  })

  it('keeps current-dev password migrations before the relocated Task 106 sequence', async () => {
    const { CONTROL_API_MIGRATIONS } = await import('../src/db.js')
    const versions = CONTROL_API_MIGRATIONS.map(migration => migration.version)
    const parentDev = [
      '0126_bug192_password_admission',
      '0127_password_evaluation_retention',
      '0128_password_work_ownership',
    ]
    const incomingDev = '0129_workflow_schedules_concurrency_policy'
    const passwordAdmission = '0130_password_login_success_admission'
    const lastDev = '0136_llm_catalog_dismissed_backfill'
    // The runner's post-dev versions (PR1's two, then dev's catalog-prune and
    // GFS watch versions, then dev's OIDC versions), then PR2's in consecutive
    // slots after dev's last.
    const task106 = [...PR1_MIGRATION_VERSIONS, ...PR2_MIGRATION_VERSIONS]
    expect(task106.slice(0, 4)).toEqual([
      '0137_user_access_foundation',
      '0138_legacy_password_security_epoch_backfill',
      '0139_llm_catalog_prune_columns',
      '0140_llm_catalog_prune_episodes',
    ])
    const oidc = [
      '0148_oidc_protocol_attempts',
      '0149_oidc_protocol_attempt_expiry_index',
      '0150_oidc_protocol_attempt_browser_binding',
    ]

    expect(
      versions.slice(versions.indexOf(parentDev[0]!), versions.indexOf(parentDev[0]!) + 3)
    ).toEqual(parentDev)
    expect(versions[versions.indexOf(parentDev.at(-1)!) + 1]).toBe(incomingDev)
    expect(versions[versions.indexOf(incomingDev) + 1]).toBe(passwordAdmission)
    expect(versions[versions.indexOf(lastDev) + 1]).toBe(task106[0])
    expect(
      versions.slice(versions.indexOf(task106[0]!), versions.indexOf(task106[0]!) + task106.length)
    ).toEqual(task106)
    expect(versions.indexOf(parentDev.at(-1)!)).toBeLessThan(versions.indexOf(task106[0]!))
    // Dev's GFS watch migrations follow its catalog-prune pair, its OIDC
    // migrations follow the watch triggers, and PR2 follows dev's last OIDC
    // migration.
    expect(versions[versions.indexOf('0140_llm_catalog_prune_episodes') + 1]).toBe(
      '0141_gfs_resource_changed_notify'
    )
    const watchTriggers = [
      '0142_gfs_authz_grants_notify',
      '0143_gfs_authz_shares_notify',
      '0144_gfs_authz_operator_links_notify',
      '0145_gfs_authz_control_admins_notify',
      '0146_gfs_authz_team_members_notify',
      '0147_gfs_watch_session_users_notify',
    ]
    const afterResourceNotify = versions.indexOf('0141_gfs_resource_changed_notify') + 1
    expect(versions.slice(afterResourceNotify)).toEqual([
      ...watchTriggers,
      ...oidc,
      ...PR2_MIGRATION_VERSIONS,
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

  it('keeps legacy aliases unique and distinct from current versions', async () => {
    const { CONTROL_API_MIGRATIONS } = await import('../src/db.js')
    const current = new Set(CONTROL_API_MIGRATIONS.map(migration => migration.version))
    const aliases = CONTROL_API_MIGRATIONS.flatMap(migration => migration.legacyVersions ?? [])
    const duplicates = aliases.filter((version, index) => aliases.indexOf(version) !== index)
    const currentCollisions = aliases.filter(version => current.has(version))

    expect(duplicates).toEqual([])
    expect(currentCollisions).toEqual([])
  })

  it('recognizes deployed BUG-192 admission without reapplying its schema', async () => {
    const { CONTROL_API_MIGRATIONS, initDb, assertDbReady } = await import('../src/db.js')
    const migration = CONTROL_API_MIGRATIONS.find(
      candidate => candidate.version === '0126_bug192_password_admission'
    )
    expect(migration?.legacyVersions).toEqual(['0125_bug192_password_admission'])
    const appliedVersions = CONTROL_API_MIGRATIONS.filter(
      candidate => candidate.version !== migration?.version
    ).map(candidate => ({ version: candidate.version }))
    appliedVersions.push({ version: '0125_bug192_password_admission' })
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('password_admission_rollout_is_ready'))
        return { rows: [{ ready: true }], rowCount: 1 }
      return sql.includes('SELECT version FROM schema_migrations')
        ? { rows: appliedVersions, rowCount: appliedVersions.length }
        : { rows: [], rowCount: 0 }
    })
    const release = vi.fn()
    await initDb({ connect: vi.fn().mockResolvedValue({ query, release }) } as never)
    expect(query.mock.calls.map(([sql]) => sql)).not.toContainEqual(
      expect.stringContaining('CREATE TABLE IF NOT EXISTS password_identifier_state')
    )
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO schema_migrations(version)'),
      ['0126_bug192_password_admission']
    )
    await expect(assertDbReady({ query } as never)).resolves.toBeUndefined()
    expect(release).toHaveBeenCalledOnce()
  })

  it('recognizes all previously deployed feed migration versions without reapplying DDL', async () => {
    const { CONTROL_API_MIGRATIONS, initDb } = await import('../src/db.js')
    const migration = CONTROL_API_MIGRATIONS.find(
      candidate => candidate.version === '0122_durable_entity_change_feed'
    )
    expect(migration?.legacyVersions).toEqual([
      '0116_durable_entity_change_feed',
      '0117_durable_entity_change_feed',
      '0119_durable_entity_change_feed',
    ])

    for (const legacyVersion of migration?.legacyVersions ?? []) {
      const appliedVersions = CONTROL_API_MIGRATIONS.filter(
        candidate => candidate.version !== migration?.version
      ).map(candidate => ({ version: candidate.version }))
      appliedVersions.push({ version: legacyVersion })
      const query = vi.fn(async (sql: string) => {
        if (sql.includes('password_admission_rollout_is_ready'))
          return { rows: [{ ready: true }], rowCount: 1 }
        return sql.includes('SELECT version FROM schema_migrations')
          ? { rows: appliedVersions, rowCount: appliedVersions.length }
          : { rows: [], rowCount: 0 }
      })
      const release = vi.fn()

      await initDb({ connect: vi.fn().mockResolvedValue({ query, release }) } as never)

      const statements = query.mock.calls.map(([sql]) => sql)
      expect(statements).not.toContainEqual(
        expect.stringContaining('CREATE TABLE IF NOT EXISTS entity_change_feed')
      )
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO schema_migrations(version)'),
        ['0122_durable_entity_change_feed']
      )
      expect(release).toHaveBeenCalledOnce()
    }
  })

  it('recognizes the deployed checkpoint version without reapplying its function DDL', async () => {
    const { CONTROL_API_MIGRATIONS, initDb } = await import('../src/db.js')
    const migration = CONTROL_API_MIGRATIONS.find(
      candidate => candidate.version === '0123_entity_change_checkpoint_cursor_convergence'
    )
    expect(migration?.legacyVersions).toEqual(['0120_entity_change_checkpoint_cursor_convergence'])

    const appliedVersions = CONTROL_API_MIGRATIONS.filter(
      candidate => candidate.version !== migration?.version
    ).map(candidate => ({ version: candidate.version }))
    appliedVersions.push({ version: '0120_entity_change_checkpoint_cursor_convergence' })
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('password_admission_rollout_is_ready'))
        return { rows: [{ ready: true }], rowCount: 1 }
      return sql.includes('SELECT version FROM schema_migrations')
        ? { rows: appliedVersions, rowCount: appliedVersions.length }
        : { rows: [], rowCount: 0 }
    })
    const release = vi.fn()

    await initDb({ connect: vi.fn().mockResolvedValue({ query, release }) } as never)

    const statements = query.mock.calls.map(([sql]) => String(sql))
    expect(statements).not.toContainEqual(
      expect.stringContaining('CREATE OR REPLACE FUNCTION entity_change_read_checkpoint')
    )
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO schema_migrations(version)'),
      ['0123_entity_change_checkpoint_cursor_convergence']
    )
    expect(release).toHaveBeenCalledOnce()
  })

  it('commits a durable admission fence before draining the prior verifier owner', async () => {
    const { CONTROL_API_MIGRATIONS, initDb } = await import('../src/db.js')
    const migration = CONTROL_API_MIGRATIONS.find(
      candidate => candidate.version === '0130_password_login_success_admission'
    )
    if (!migration) throw new Error('success admission migration missing')
    const appliedVersions = CONTROL_API_MIGRATIONS.filter(
      candidate => candidate.version !== migration.version
    ).map(candidate => ({ version: candidate.version }))
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("to_regclass('public.password_identifier_state')")) {
        return {
          rows: [
            {
              identifier_state: 'password_identifier_state',
              work_owner: 'password_verification_work',
            },
          ],
          rowCount: 1,
        }
      }
      if (sql.includes('SELECT phase FROM password_admission_rollout_state')) {
        return { rows: [{ phase: 'draining' }], rowCount: 1 }
      }
      if (sql.includes('count(*)::integer AS active_count')) {
        return { rows: [{ active_count: 0 }], rowCount: 1 }
      }
      if (sql.includes('password_admission_rollout_is_ready')) {
        return { rows: [{ ready: true }], rowCount: 1 }
      }
      if (sql.includes('SELECT version FROM schema_migrations')) {
        return { rows: appliedVersions, rowCount: appliedVersions.length }
      }
      return { rows: [], rowCount: 0 }
    })
    const release = vi.fn()

    await initDb({ connect: vi.fn().mockResolvedValue({ query, release }) } as never)

    const statements = query.mock.calls.map(([sql]) => sql)
    const fenceIndex = statements.findIndex(sql =>
      sql.includes('UPDATE password_admission_rollout_state')
    )
    const firstCommit = statements.findIndex(sql => sql === 'COMMIT')
    const drainRead = statements.findIndex(sql => sql.includes('count(*)::integer AS active_count'))
    const schemaBegin = statements.findIndex((sql, index) => index > firstCommit && sql === 'BEGIN')
    const migrationGuc = statements.findIndex(sql =>
      sql.includes("SET LOCAL app.password_admission_rollout_migration = 'v2'")
    )

    const fenceLockWait = statements.indexOf("SET LOCAL lock_timeout = '60s'")
    const fenceStatementWait = statements.indexOf("SET LOCAL statement_timeout = '60s'")
    const passwordReceipt = query.mock.calls.findIndex(
      ([sql, values]: unknown[]) =>
        String(sql).includes('INSERT INTO schema_migrations(version)') &&
        Array.isArray(values) &&
        values[0] === migration.version
    )
    const schemaCommit = statements.findIndex(
      (sql, index) => index > schemaBegin && sql === 'COMMIT'
    )

    expect(fenceIndex).toBeGreaterThan(-1)
    // Dev's 60-second fence wait is not cut short by the migration session's
    // ordinary statement bound.
    expect(fenceLockWait).toBeGreaterThan(-1)
    expect(fenceStatementWait).toBeGreaterThan(fenceLockWait)
    expect(fenceIndex).toBeGreaterThan(fenceStatementWait)
    expect(firstCommit).toBeGreaterThan(fenceIndex)
    expect(drainRead).toBeGreaterThan(firstCommit)
    expect(schemaBegin).toBeGreaterThan(drainRead)
    expect(migrationGuc).toBeGreaterThan(schemaBegin)
    // 0130 is applied in the dev batch, under the rollout GUC, before its COMMIT.
    expect(passwordReceipt).toBeGreaterThan(migrationGuc)
    expect(schemaCommit).toBeGreaterThan(passwordReceipt)
    expect(release).toHaveBeenCalledOnce()
  })

  it('registers an additive migration for expired entity-change cursor convergence', async () => {
    const { CONTROL_API_MIGRATIONS } = await import('../src/db.js')
    const migration = CONTROL_API_MIGRATIONS.find(
      candidate => candidate.version === '0123_entity_change_checkpoint_cursor_convergence'
    )
    expect(migration).toBeDefined()
    if (!migration) return

    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 })
    await migration.apply({ query } as never)

    const sql = query.mock.calls.map(([statement]) => String(statement)).join('\n')
    expect(sql).toMatch(/IF requested_cursor = current_cursor THEN/i)
    expect(sql).not.toMatch(/current_watermark > pruned_watermark/i)
  })

  it('registers an additive temp-schema repair for entity-change definer functions', async () => {
    const { CONTROL_API_MIGRATIONS } = await import('../src/db.js')
    const migration = CONTROL_API_MIGRATIONS.find(
      candidate => candidate.version === '0124_entity_change_definer_search_path'
    )
    expect(migration).toBeDefined()
    if (!migration) return

    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 })
    await migration.apply({ query } as never)

    const sql = query.mock.calls.map(([statement]) => String(statement)).join('\n')
    for (const functionName of [
      'entity_change_capture_resource',
      'entity_change_capture_scope',
      'entity_change_dispatch_batch',
      'entity_change_read_checkpoint',
    ]) {
      expect(sql).toMatch(
        new RegExp(
          `ALTER FUNCTION ${functionName}[\\s\\S]+?SET search_path = pg_catalog, public, pg_temp`,
          'i'
        )
      )
    }
  })

  it('requires 0116_mcp_secret_rollback_permits to persist expiring rollback permits', async () => {
    const { CONTROL_API_MIGRATIONS } = await import('../src/db.js')
    // Renumbered twice while syncing onto dev: 0101 -> 0109 -> 0116. The earlier
    // names survive only in this migration's legacyVersions, and the test above
    // forbids an alias from colliding with a current version, so looking one up
    // here by its old name can only ever find nothing.
    const migration = CONTROL_API_MIGRATIONS.find(
      candidate => candidate.version === '0116_mcp_secret_rollback_permits'
    )

    expect(migration).toBeDefined()
    if (!migration) return
    expect(migration.legacyVersions).toEqual([
      '0101_mcp_secret_rollback_permits',
      '0109_mcp_secret_rollback_permits',
    ])

    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 })
    await migration.apply({ query } as never)

    const sql = query.mock.calls.map(([statement]) => String(statement)).join('\n')
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS mcp_secret_rollback_permits/i)
    for (const column of [
      'session_hash',
      'namespace',
      'name',
      'uid',
      'resource_version',
      'expires_at',
      'claim_token',
      'claim_expires_at',
    ]) {
      expect(sql).toMatch(new RegExp(`\\b${column}\\b`, 'i'))
    }
    expect(sql).toMatch(/session_hash\s+BYTEA/i)
    expect(sql).toMatch(/octet_length\s*\(\s*session_hash\s*\)\s*=\s*32/i)
    expect(sql).toMatch(/expires_at\s*<=\s*created_at\s*\+\s*INTERVAL\s*'120 seconds'/i)
    expect(sql).toMatch(/claim_token\s+UUID/i)
    expect(sql).toMatch(/claim_expires_at\s+TIMESTAMPTZ/i)
    expect(sql).toMatch(/claim_token IS NULL[\s\S]+claim_expires_at IS NULL/i)
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS[\s\S]+?ON mcp_secret_rollback_permits\s*\(\s*expires_at\s*\)/i
    )
  })
})

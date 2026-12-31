import type { DbClient } from '../../db.js'
import { createAuthorityTable } from '../../migrations/unifiedIdentityAuthority.js'
import type { IdentityFloorReading } from './authorityMode.js'

/** An installation that starts with member accounts and has no old administrator. */
export type FreshInstall = { deploymentId: string; floor: IdentityFloorReading }

export type InstallOptions = {
  /** Installs with member accounts. Refused unless the database is empty or already this one. */
  freshInstall?: FreshInstall
  /** What the release floor says, for a start without `freshInstall`. */
  floor?: IdentityFloorReading
}

/** An installation that must not start. Nothing was changed. */
export class InstallRefusedError extends Error {
  constructor(
    readonly code: 'fresh_install_not_empty' | 'authority_unverifiable',
    detail: string
  ) {
    super(`${code}: ${detail}`)
    this.name = 'InstallRefusedError'
  }
}

const unreadableFloor = () =>
  new InstallRefusedError('authority_unverifiable', 'the release floor cannot be read')

type Db = Pick<DbClient, 'query'>

/**
 * Decides who will administer the deployment, before the first migration. Only
 * an empty database is decided here. Migration 0175_unified_identity_authority
 * records every other one that has no record table as `legacy`, and a record
 * that exists is kept.
 *
 * Without `freshInstall` an empty database is refused when the floor says that
 * this deployment has unified accounts: it lost its database, and the bootstrap
 * administrator of a new one could not administer it.
 *
 * A database is empty when it has no migration history and no relation in the
 * schema `public`, apart from those of an extension. An installation that
 * stopped at its first statement leaves an empty history table.
 */
export async function decideAuthority(
  db: Db,
  appliedMigrations: number,
  options: InstallOptions = {}
): Promise<void> {
  const result = await db.query(`
    SELECT to_regclass('public.identity_authority') IS NOT NULL AS has_record,
           NOT EXISTS (
             SELECT 1
               FROM pg_class c
              WHERE c.relnamespace = 'public'::regnamespace
                AND c.relname NOT IN ('schema_migrations', 'schema_migrations_pkey')
                AND NOT EXISTS (
                  SELECT 1 FROM pg_depend d
                   WHERE d.classid = 'pg_class'::regclass
                     AND d.objid = c.oid
                     AND d.deptype = 'e'
                )
           ) AS has_no_relations
  `)
  const found = result.rows[0] as { has_record: boolean; has_no_relations: boolean } | undefined
  const empty = appliedMigrations === 0 && found?.has_no_relations === true

  if (!options.freshInstall) {
    if (!empty) return
    if (options.floor === 'unreadable') throw unreadableFloor()
    if (options.floor && options.floor.authority !== null) {
      throw new InstallRefusedError(
        'authority_unverifiable',
        'the release floor says that this deployment has unified accounts, and its database is empty'
      )
    }
    await createRecord(db, 'legacy', 'initialized', null)
    return
  }

  const { deploymentId, floor } = options.freshInstall
  if (found?.has_record) {
    const recorded = await db.query('SELECT mode, deployment_id FROM identity_authority')
    const row = recorded.rows[0] as { mode: string; deployment_id: string | null } | undefined
    if (row?.mode === 'canonical' && row.deployment_id === deploymentId) return
  }
  if (!empty) {
    throw new InstallRefusedError(
      'fresh_install_not_empty',
      'the database already belongs to an installation'
    )
  }
  if (floor === 'unreadable') throw unreadableFloor()
  if (floor.deploymentId !== null && floor.deploymentId !== deploymentId) {
    throw new InstallRefusedError(
      'fresh_install_not_empty',
      'the release floor belongs to another deployment'
    )
  }
  if (floor.receiptId !== null) {
    throw new InstallRefusedError(
      'authority_unverifiable',
      'this deployment was set up before, and its database is now empty'
    )
  }
  await createRecord(db, 'canonical', 'setup_pending', deploymentId)
}

async function createRecord(
  db: Db,
  mode: 'legacy' | 'canonical',
  setupState: 'setup_pending' | 'initialized',
  deploymentId: string | null
): Promise<void> {
  await createAuthorityTable(db)
  await db.query(
    `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
     VALUES (true, $1, $2, $3)`,
    [mode, setupState, deploymentId]
  )
}

/**
 * Whether the baseline creates the bootstrap administrator. A database without
 * the record table is older than the record. A lost row is not `legacy`.
 */
export async function seedsLegacyAdmin(db: Db): Promise<boolean> {
  const result = await db.query(
    `SELECT to_regclass('public.identity_authority') IS NOT NULL AS has_record`
  )
  if ((result.rows[0] as { has_record: boolean } | undefined)?.has_record !== true) return true
  const recorded = await db.query('SELECT mode FROM identity_authority')
  return (recorded.rows[0] as { mode: string } | undefined)?.mode === 'legacy'
}

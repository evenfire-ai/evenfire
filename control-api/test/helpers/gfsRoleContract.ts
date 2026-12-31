import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import type { MigrationDatabase } from './migrationDatabases.js'

export const GFS_ROLES = ['gfs_controller', 'gfs_controller_reader'] as const

// Runs the function of provision-gfs-db.sh as written, with `kc` replaced by
// one that drops the kubectl part and runs the psql command that follows it.
function verifyRoleContract({ database, url }: MigrationDatabase, role: string, canLogIn: boolean) {
  const script = readFileSync(
    new URL('../../../deploy/scripts/provision-gfs-db.sh', import.meta.url),
    'utf8'
  )
  const from = script.indexOf('\nverify_role_contract() {')
  const to = script.indexOf('\nverify_role() {', from)
  if (from < 0 || to < 0) throw new Error('verify_role_contract is missing')
  const result = spawnSync(
    'bash',
    [
      '-c',
      `set -euo pipefail
log() { :; }
kc() { while [ "$1" != psql ]; do shift; done; "$@"; }
${script.slice(from, to)}
verify_role_contract "$1" "$2" "$3"`,
      'gfs-role-contract',
      role,
      role === 'gfs_controller' ? 'writer' : 'reader',
      String(canLogIn),
    ],
    {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        PG_NS: 'unused',
        PG_DEPLOY: 'unused',
        PG_DB: database,
        PG_SUPERUSER: decodeURIComponent(url.username),
        PGHOST: url.hostname,
        PGPORT: url.port,
        PGPASSWORD: decodeURIComponent(url.password),
      },
    }
  )
  if (result.error) throw result.error
  // A refused contract is the script's own `SELECT 1/0`; anything else is an error.
  if (result.status === 0) return 'passes'
  return result.stderr.includes('division by zero') ? 'refused' : result.stderr
}

/** The verdict of provision-gfs-db.sh for each GFS role. */
export async function gfsRoleContract(created: MigrationDatabase): Promise<string[]> {
  const verdicts: string[] = []
  for (const role of GFS_ROLES) {
    const login = await created.pool.query<{ rolcanlogin: boolean }>(
      'SELECT rolcanlogin FROM pg_roles WHERE rolname = $1',
      [role]
    )
    verdicts.push(verifyRoleContract(created, role, login.rows[0]!.rolcanlogin))
  }
  return verdicts
}

import type { Pool } from 'pg'
import { DEPLOYMENT_ID } from './deploymentId.js'
import { resolveMigrationConnectionString } from './migrationConnection.js'
import { rootLogger } from './observability/logger.js'

let migrationPool: Pool | undefined
const logger = rootLogger.child({ module: 'database-migration-entrypoint' })

function freshInstallDeployment(args: readonly string[]): string | undefined {
  if (args.length === 0) return undefined
  const [option, deploymentId = ''] = args
  if (args.length !== 2 || option !== '--fresh-install' || !DEPLOYMENT_ID.test(deploymentId)) {
    throw new Error('usage: migrate.js [--fresh-install <deploymentId>]')
  }
  return deploymentId
}

async function main(): Promise<void> {
  const deploymentId = freshInstallDeployment(process.argv.slice(2))
  // The configuration keeps the connection that it finds when it is loaded, so
  // every module that loads it is imported after this line.
  process.env.CONTROL_API_PG_CONNECTION_STRING = resolveMigrationConnectionString(process.env)
  const { initDb, pool } = await import('./db.js')
  migrationPool = pool
  logger.info('Starting database migration')
  const { config } = await import('./config.js')
  const { readIdentityFloor } = await import('./services/identity/authorityMode.js')
  const floor = await readIdentityFloor(config.identityFloorDir)
  await initDb(
    pool,
    deploymentId === undefined ? { floor } : { freshInstall: { deploymentId, floor } }
  )
  logger.info('Database migration complete')
}

main()
  .catch(error => {
    logger.error({ err: error }, 'Database migration failed')
    process.exitCode = 1
  })
  .finally(async () => {
    await migrationPool?.end()
  })

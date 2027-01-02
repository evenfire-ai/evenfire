import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { Socket } from 'node:net'
import { Client, type ClientConfig, DatabaseError } from 'pg'
import { resolveMigrationConnectionString } from './migrationConnection.js'
import { rootLogger } from './observability/logger.js'
import { RUNTIME_ROLE_LOGIN_LOCK_CLASS } from './services/advisoryLockClasses.js'

/**
 * Gives the restricted roles that the services log in with their passwords.
 * Runs after migrate.js, on the same owner connection. Migrations own the
 * roles, their attributes and their grants; this sets LOGIN and the password.
 * Where the deployment does not run this,
 * deploy/scripts/provision-control-api-runtime-roles.sh sets these logins from
 * outside the cluster. It also generates the passwords, stores them in their
 * Kubernetes Secrets, resets the role attributes and sets the login of
 * trace_maintenance_runtime.
 */
const RUNTIME_ROLES = [
  { role: 'control_api_runtime', passwordVariable: 'CONTROL_API_RUNTIME_DB_PASSWORD' },
  { role: 'workflow_recipes_runtime', passwordVariable: 'WORKFLOW_RECIPES_RUNTIME_DB_PASSWORD' },
]

const SCRAM_ITERATIONS = 4096
const INVALID_PASSWORD = '28P01'
const CONNECT_TIMEOUT_MS = 10_000
const STATEMENT_TIMEOUT_MS = 15_000
// Later than the server's own limit, whose error says more.
const QUERY_TIMEOUT_MS = STATEMENT_TIMEOUT_MS + 1_000
const CLOSE_TIMEOUT_MS = 2_000

const logger = rootLogger.child({ module: 'runtime-role-provisioning' })

// SCRAM normalizes other characters, and not every client does it the same way.
function readPassword(role: string, variable: string): string {
  const password = process.env[variable] ?? ''
  if (!/^[\x21-\x7e]{32,}$/.test(password)) {
    throw new Error(
      `the password for ${role} (${variable}) must be set to at least 32 printable ASCII characters without spaces`
    )
  }
  return password
}

/**
 * The secret PostgreSQL stores for a password (RFC 5803). Sent instead of the
 * password, because the server may log a statement, and always logs one that
 * fails.
 */
function scramSecret(password: string): string {
  const salt = randomBytes(16)
  const salted = pbkdf2Sync(password, salt, SCRAM_ITERATIONS, 32, 'sha256')
  const key = (label: string) => createHmac('sha256', salted).update(label).digest()
  const storedKey = createHash('sha256').update(key('Client Key')).digest('base64')
  const serverKey = key('Server Key').toString('base64')
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString('base64')}$${storedKey}:${serverKey}`
}

async function withClient(
  config: ClientConfig,
  run: (client: Client) => Promise<void>
): Promise<void> {
  const socket = new Socket()
  const client = new Client({
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    stream: () => socket,
    ...config,
  })
  // The next query fails too. Without a listener the process would end here,
  // before that failure is logged.
  client.on('error', error => logger.error({ err: error }, 'Database connection lost'))
  try {
    await client.connect()
    await run(client)
  } finally {
    // Closing waits for the server, which may never answer.
    const closing = setTimeout(() => socket.destroy(), CLOSE_TIMEOUT_MS)
    await client.end()
    clearTimeout(closing)
  }
}

async function assertRestricted(owner: Client, role: string): Promise<void> {
  const result = await owner.query<{ superuser: boolean; owns_users: boolean | null }>(
    `SELECT rolsuper AS superuser,
            oid = (SELECT relowner FROM pg_class
                    WHERE oid = to_regclass('public.users')) AS owns_users
       FROM pg_roles
      WHERE rolname = $1`,
    [role]
  )
  const found = result.rows[0]
  if (!found) throw new Error(`${role} role missing; run control-api migrations first`)
  if (found.owns_users === null) {
    throw new Error('public.users is missing; run control-api migrations first')
  }
  if (found.superuser) throw new Error(`${role} is a superuser; refusing to give it a password`)
  if (found.owns_users) throw new Error(`${role} owns public.users; refusing to give it a password`)
}

async function setLogin(owner: Client, role: string, password: string): Promise<void> {
  // ALTER ROLE takes no parameters, so the server builds the quoted statement.
  const result = await owner.query<{ statement: string }>(
    `SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS statement`,
    [role, scramSecret(password)]
  )
  await owner.query(result.rows[0]!.statement)
}

async function confirmLogin(owner: Client, role: string, password: string): Promise<void> {
  const { host, port, database, ssl } = owner
  try {
    await withClient({ host, port, database, ssl, user: role, password }, async client => {
      const result = await client.query<{ current_user: string }>('SELECT current_user')
      const user = result.rows[0]!.current_user
      if (user !== role) throw new Error(`${role} logs in as ${user}`)
    })
  } catch (error) {
    throw new Error(`${role} cannot log in as itself with its password`, { cause: error })
  }
}

/** False on a server set to trust its clients: there, the login above proves nothing about the password. */
async function refusesWrongPassword(owner: Client, role: string): Promise<boolean> {
  const { host, port, database, ssl } = owner
  const password = randomBytes(32).toString('hex')
  try {
    await withClient({ host, port, database, ssl, user: role, password }, async () => {})
    return false
  } catch (error) {
    if (error instanceof DatabaseError && error.code === INVALID_PASSWORD) return true
    throw new Error(`cannot tell whether the server checks the password of ${role}`, {
      cause: error,
    })
  }
}

async function main(): Promise<void> {
  const logins = RUNTIME_ROLES.map(({ role, passwordVariable }) => ({
    role,
    password: readPassword(role, passwordVariable),
  }))
  const connectionString = resolveMigrationConnectionString(process.env)
  await withClient({ connectionString }, async owner => {
    // One transaction, so that a failure leaves both roles as they were:
    // closing the connection rolls it back.
    await owner.query('BEGIN')
    // Two ALTER ROLE of one role at the same time make one of them fail.
    await owner.query(
      `SELECT pg_advisory_xact_lock($1::integer, hashtext('runtime-role-logins'))`,
      [RUNTIME_ROLE_LOGIN_LOCK_CLASS]
    )
    for (const { role } of logins) await assertRestricted(owner, role)
    for (const { role, password } of logins) await setLogin(owner, role, password)
    await owner.query('COMMIT')
    const unchecked: string[] = []
    for (const { role, password } of logins) {
      await confirmLogin(owner, role, password)
      if (await refusesWrongPassword(owner, role)) {
        logger.info({ role }, 'Runtime role can log in with its password; a wrong one is refused')
      } else {
        logger.info({ role }, 'Runtime role can log in')
        unchecked.push(role)
      }
    }
    if (unchecked.length > 0) {
      logger.warn({ roles: unchecked }, 'This server does not check the passwords of these roles')
    }
  })
}

main().catch(error => {
  logger.error({ err: error }, 'Setting the runtime role logins failed')
  process.exitCode = 1
})

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TLSSocket } from 'node:tls'
import { Pool } from 'pg'
import { initDb } from '../src/db.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

const API_ROLE = 'control_api_runtime'
const WORKFLOW_ROLE = 'workflow_recipes_runtime'
const PASSWORD_VARIABLES = {
  [API_ROLE]: 'CONTROL_API_RUNTIME_DB_PASSWORD',
  [WORKFLOW_ROLE]: 'WORKFLOW_RECIPES_RUNTIME_DB_PASSWORD',
}
const ROLES = [API_ROLE, WORKFLOW_ROLE] as const
// The first message of a client that wants TLS.
const SSL_REQUEST = Buffer.from('0000000804d2162f', 'hex')
const INFO = 30
const WARN = 40

// The required hosted PostgreSQL lane runs source tests without building
// control-api, so the real entry point runs through the declared ts-node.
const ENTRY_POINT = `require('ts-node').register({project:'./tsconfig.json',experimentalResolver:true,transpileOnly:true});require('./src/provisionRuntimeRoles.ts')`

// Makes the limits of the program itself pass ten times faster.
const SHORT_LIMITS = `const wait=setTimeout;globalThis.setTimeout=(run,ms,...args)=>wait(run,ms>=1000?ms/10:ms,...args);`

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

async function waitUntil(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('the awaited condition never became true')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** A certificate for one test, made here so that no key is checked in. */
function disposableCertificate(): { key: Buffer; cert: Buffer } {
  const directory = mkdtempSync(join(tmpdir(), 'runtime-roles-tls-'))
  const keyFile = join(directory, 'fixture-key.pem')
  const certFile = join(directory, 'fixture-cert.pem')
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-keyout',
        keyFile,
        '-out',
        certFile,
      ],
      { stdio: 'ignore', timeout: 10_000 }
    )
    return { key: readFileSync(keyFile), cert: readFileSync(certFile) }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** From now on nothing gets through, not even the end of the connection. */
function stall(client: net.Socket, server: net.Socket): void {
  client.unpipe(server).resume()
  server.unpipe(client).resume()
}

/** The log records of a run, without what Node.js prints about ts-node. */
function records(output: string): Array<Record<string, unknown>> {
  return output
    .split('\n')
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

describeRealPostgres('runtime role logins', () => {
  const database = `runtime_roles_${randomBytes(6).toString('hex')}`
  const otherRole = `runtime_roles_other_${randomBytes(6).toString('hex')}`
  const otherPassword = randomBytes(24).toString('hex')
  const owner = new URL(adminUrl ?? 'postgresql://postgres@127.0.0.1/postgres')
  const passwords = {
    [API_ROLE]: randomBytes(32).toString('hex'),
    [WORKFLOW_ROLE]: randomBytes(32).toString('hex'),
  }
  let adminPool: Pool
  let pool: Pool
  let accessRules: string | undefined

  /** Runs the entry point as the init container does, with the owner settings migrate.js uses. */
  function provision(
    overrides: NodeJS.ProcessEnv = {},
    script = ENTRY_POINT
  ): Promise<{ code: number | null; output: string }> {
    const child = spawn(process.execPath, ['-e', script], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'production',
        LOG_LEVEL: 'trace',
        CONTROL_API_MIGRATION_PG_HOST: owner.hostname,
        CONTROL_API_MIGRATION_PG_PORT: owner.port,
        POSTGRES_USER: decodeURIComponent(owner.username),
        // Required by the entry point; a server that trusts its clients ignores it.
        POSTGRES_PASSWORD: decodeURIComponent(owner.password) || 'unused-placeholder',
        POSTGRES_DB: database,
        [PASSWORD_VARIABLES[API_ROLE]]: passwords[API_ROLE],
        [PASSWORD_VARIABLES[WORKFLOW_ROLE]]: passwords[WORKFLOW_ROLE],
        ...overrides,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
    })
    let output = ''
    child.stdout.on('data', chunk => (output += String(chunk)))
    child.stderr.on('data', chunk => (output += String(chunk)))
    return new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => resolve({ code, output }))
    })
  }

  /**
   * Runs the entry point through a proxy and shows `onConnection` each of its
   * connections: the owner's first, then for each role one with its password
   * and one with a wrong password.
   */
  async function provisionThroughProxy(
    onConnection: (client: net.Socket, server: net.Socket, count: number) => void,
    { script = ENTRY_POINT, tls }: { script?: string; tls?: { key: Buffer; cert: Buffer } } = {}
  ): ReturnType<typeof provision> {
    const sockets: net.Socket[] = []
    const proxy = net.createServer({ allowHalfOpen: true }, client => {
      const server = net.connect(Number(owner.port || 5432), owner.hostname)
      sockets.push(client, server)
      client.on('error', () => server.destroy())
      server.on('error', () => client.destroy())
      if (tls) {
        client.once('data', first => {
          if (!first.equals(SSL_REQUEST)) {
            client.destroy()
            return
          }
          client.write('S')
          const secure = new TLSSocket(client, { isServer: true, ...tls })
          secure.on('error', () => server.destroy())
          secure.pipe(server).pipe(secure)
        })
      } else {
        client.pipe(server).pipe(client)
      }
      onConnection(client, server, sockets.length / 2)
    })
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
    const url = new URL(owner)
    url.hostname = '127.0.0.1'
    url.port = String((proxy.address() as net.AddressInfo).port)
    url.pathname = `/${database}`
    if (tls) url.search = '?ssl=no-verify'
    try {
      return await provision({ CONTROL_API_PG_CONNECTION_STRING: url.toString() }, script)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => proxy.close(resolve))
    }
  }

  async function currentUserOf(
    role: string,
    password = passwords[role as (typeof ROLES)[number]]
  ): Promise<string> {
    const url = new URL(owner)
    url.pathname = `/${database}`
    url.username = role
    url.password = password
    const rolePool = new Pool({ connectionString: url.toString() })
    try {
      const result = await rolePool.query<{ current_user: string }>('SELECT current_user')
      return result.rows[0]!.current_user
    } finally {
      await endPoolAndWaitForClients(rolePool)
    }
  }

  async function writeAccessRules(rules: string): Promise<void> {
    const file = await pool.query<{ oid: number }>(
      `SELECT lo_from_bytea(0, convert_to($1, 'UTF8')) AS oid`,
      [rules]
    )
    await pool.query(`SELECT lo_export($1, current_setting('hba_file'))`, [file.rows[0]!.oid])
    await pool.query('SELECT pg_reload_conf()')
  }

  /**
   * Decides whether the server checks the passwords of these roles, in this
   * database only. Hosted CI trusts every login, a tenant's server does not.
   */
  async function setPasswordCheck(method: 'scram-sha-256' | 'trust'): Promise<void> {
    await writeAccessRules(
      `host ${database} ${[...ROLES, otherRole].join(',')} all ${method}\n${accessRules}`
    )
    await waitUntil(async () => {
      const accepted = await currentUserOf(otherRole, 'wrong-placeholder').then(
        () => true,
        () => false
      )
      return accepted === (method === 'trust')
    })
  }

  async function storedSecrets(): Promise<Record<string, string | null>> {
    const result = await pool.query<{ rolname: string; rolpassword: string | null }>(
      'SELECT rolname, rolpassword FROM pg_authid WHERE rolname = ANY($1::text[])',
      [ROLES]
    )
    return Object.fromEntries(result.rows.map(row => [row.rolname, row.rolpassword]))
  }

  /** Everything the catalog says about the two roles, except the password. */
  async function visibleState(): Promise<Array<Record<string, unknown>>> {
    const result = await pool.query(
      `SELECT r.rolname, r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb, r.rolcanlogin,
              r.rolreplication, r.rolbypassrls, r.rolconnlimit, r.rolvaliduntil::text, r.rolconfig,
              ARRAY(SELECT roleid::regrole::text FROM pg_auth_members WHERE member = r.oid) AS member_of,
              (SELECT array_agg(c.relname || ':' || p.privilege_type
                                ORDER BY c.relname, p.privilege_type)
                 FROM pg_class c, aclexplode(c.relacl) p
                WHERE p.grantee = r.oid) AS relation_privileges
         FROM pg_roles r
        WHERE r.rolname = ANY($1::text[])
        ORDER BY r.rolname`,
      [ROLES]
    )
    return result.rows
  }

  /** Applies a change to the cluster-wide roles for one step and undoes it. */
  async function whileChanged(change: string, undo: string, step: () => Promise<void>) {
    await pool.query(change)
    try {
      await step()
    } finally {
      await pool.query(undo)
    }
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${quoteIdent(database)}`)
    const url = new URL(owner)
    url.pathname = `/${database}`
    pool = new Pool({ connectionString: url.toString() })
    await initDb({ connect: () => pool.connect() })
    await pool.query(`CREATE ROLE ${quoteIdent(otherRole)} LOGIN PASSWORD '${otherPassword}'`)
    const rules = await pool.query<{ content: string }>(
      `SELECT pg_read_file(current_setting('hba_file')) AS content`
    )
    accessRules = rules.rows[0]!.content
    await setPasswordCheck('scram-sha-256')
  }, 60_000)

  beforeEach(async () => {
    for (const role of ROLES) await pool.query(`ALTER ROLE ${role} NOLOGIN PASSWORD NULL`)
  })

  afterAll(async () => {
    try {
      if (accessRules !== undefined) await writeAccessRules(accessRules)
      // As the migrations leave them.
      for (const role of ROLES) await pool?.query(`ALTER ROLE ${role} LOGIN PASSWORD NULL`)
      await pool?.query(`DROP ROLE IF EXISTS ${quoteIdent(otherRole)}`)
      await endPoolAndWaitForClients(pool)
      if (!adminPool) return
      await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [database]
      )
      await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
    } finally {
      await adminPool?.end()
    }
  })

  it('both roles can log in afterwards with their own password', async () => {
    for (const role of ROLES) await expect(currentUserOf(role)).rejects.toThrow()

    const { code, output } = await provision()

    expect(code, output).toBe(0)
    for (const role of ROLES) await expect(currentUserOf(role)).resolves.toBe(role)
    await expect(currentUserOf(API_ROLE, passwords[WORKFLOW_ROLE])).rejects.toMatchObject({
      code: '28P01',
    })
    await expect(currentUserOf(WORKFLOW_ROLE, passwords[API_ROLE])).rejects.toMatchObject({
      code: '28P01',
    })
    expect(records(output)).toEqual(
      ROLES.map(role =>
        expect.objectContaining({
          level: INFO,
          role,
          msg: 'Runtime role can log in with its password; a wrong one is refused',
        })
      )
    )
  })

  it('says once that a server which trusts every login did not check the passwords', async () => {
    await setPasswordCheck('trust')
    try {
      const { code, output } = await provision()

      expect(code, output).toBe(0)
      expect(records(output)).toEqual([
        ...ROLES.map(role =>
          expect.objectContaining({ level: INFO, role, msg: 'Runtime role can log in' })
        ),
        expect.objectContaining({
          level: WARN,
          roles: ROLES,
          msg: 'This server does not check the passwords of these roles',
        }),
      ])
    } finally {
      await setPasswordCheck('scram-sha-256')
    }
  })

  it('running twice with the same input changes nothing visible', async () => {
    // An attribute this program would have to leave alone, as it is not its own.
    await whileChanged(
      `ALTER ROLE ${WORKFLOW_ROLE} NOINHERIT CONNECTION LIMIT 7`,
      `ALTER ROLE ${WORKFLOW_ROLE} INHERIT CONNECTION LIMIT -1`,
      async () => {
        const migrated = await visibleState()
        expect((await provision()).code).toBe(0)
        const first = await visibleState()
        expect(first).toEqual(migrated.map(role => ({ ...role, rolcanlogin: true })))

        expect((await provision()).code).toBe(0)

        expect(await visibleState()).toEqual(first)
        for (const role of ROLES) await expect(currentUserOf(role)).resolves.toBe(role)
      }
    )
  })

  it('two runs at the same time both succeed', async () => {
    const holder = await pool.connect()
    let runs: Array<ReturnType<typeof provision>>
    try {
      // Holds back both runs until both have started, so that they always meet.
      await holder.query('BEGIN')
      await holder.query(`ALTER ROLE ${API_ROLE} PASSWORD NULL`)
      runs = [provision(), provision()]
      await waitUntil(async () => {
        const waiting = await pool.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'`,
          [database]
        )
        return waiting.rowCount === 2
      })
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
    }

    const results = await Promise.all(runs)

    expect(
      results.map(run => run.code),
      results.map(run => run.output).join('')
    ).toEqual([0, 0])
    for (const role of ROLES) await expect(currentUserOf(role)).resolves.toBe(role)
  })

  it('logs in as the roles over TLS when the owner connection uses it', async () => {
    let connections = 0
    const { code, output } = await provisionThroughProxy(() => (connections += 1), {
      tls: disposableCertificate(),
    })
    expect(code, output).toBe(0)
    expect(connections).toBe(1 + 2 * ROLES.length)
  })

  it('accepts a password of 32 characters', async () => {
    const { code, output } = await provision({
      [PASSWORD_VARIABLES[API_ROLE]]: passwords[API_ROLE].slice(0, 32),
    })
    expect(code, output).toBe(0)
  })

  it('does not take a broken connection for a refused password', async () => {
    const { code, output } = await provisionThroughProxy((client, _server, count) => {
      if (count === 3) client.destroy()
    })
    expect(code).toBe(1)
    expect(output).toContain(`cannot tell whether the server checks the password of ${API_ROLE}`)
  })

  describe('ends when a connection stalls', () => {
    it('while it is opened', async () => {
      const { code, output } = await provisionThroughProxy(
        (client, server, count) => {
          if (count === 2) stall(client, server)
        },
        { script: SHORT_LIMITS + ENTRY_POINT }
      )
      expect(code, output).toBe(1)
      expect(output).toContain('timeout expired')
    })

    it('during a statement', async () => {
      const { code, output } = await provisionThroughProxy(
        (client, server, count) => {
          client.on('data', chunk => {
            if (count === 1 && chunk.includes('ALTER ROLE')) stall(client, server)
          })
        },
        { script: SHORT_LIMITS + ENTRY_POINT }
      )
      expect(code, output).toBe(1)
      expect(output).toContain('Query read timeout')
      expect(await storedSecrets()).toEqual({ [API_ROLE]: null, [WORKFLOW_ROLE]: null })
    })

    it('before it is closed', async () => {
      let stallOwner = () => {}
      const { code, output } = await provisionThroughProxy(
        (client, server, count) => {
          // The owner's connection is idle from the first role login on.
          if (count === 1) stallOwner = () => stall(client, server)
          else stallOwner()
        },
        { script: SHORT_LIMITS + ENTRY_POINT }
      )
      expect(code, output).toBe(0)
    })
  })

  describe('a missing role or empty password exits 1 and names the role, not the value', () => {
    it.each(ROLES)('missing role %s', async role => {
      await whileChanged(
        `ALTER ROLE ${role} RENAME TO runtime_role_away`,
        `ALTER ROLE runtime_role_away RENAME TO ${role}`,
        async () => {
          const { code, output } = await provision()
          expect(code).toBe(1)
          expect(output).toContain(`${role} role missing; run control-api migrations first`)
        }
      )
      expect(await storedSecrets()).toEqual({ [API_ROLE]: null, [WORKFLOW_ROLE]: null })
    })

    it.each(
      ROLES.flatMap(role =>
        [
          { problem: 'unset', value: undefined },
          { problem: 'empty', value: '' },
          { problem: 'blank', value: ' '.repeat(40) },
          { problem: 'ending in a newline', value: `${passwords[role]}\n` },
          { problem: 'of 31 characters', value: passwords[role].slice(0, 31) },
        ].map(entry => ({ role, ...entry }))
      )
    )('password of $role $problem', async ({ role, value }) => {
      const { code, output } = await provision({ [PASSWORD_VARIABLES[role]]: value })
      expect(code).toBe(1)
      // The same words for every problem, so they cannot tell the value or its length.
      expect(records(output)).toEqual([
        expect.objectContaining({
          err: expect.objectContaining({
            message: `the password for ${role} (${PASSWORD_VARIABLES[role]}) must be set to at least 32 printable ASCII characters without spaces`,
          }),
        }),
      ])
      if (value?.trim()) expect(output).not.toContain(value.trim())
      expect(await storedSecrets()).toEqual({ [API_ROLE]: null, [WORKFLOW_ROLE]: null })
    })
  })

  // The second role of the pair shows that nothing was set for the first one either.
  describe('a role that is a superuser or owns public.users is refused', () => {
    it.each(ROLES)('%s is a superuser', async role => {
      await whileChanged(
        `ALTER ROLE ${role} SUPERUSER`,
        `ALTER ROLE ${role} NOSUPERUSER`,
        async () => {
          const { code, output } = await provision()
          expect(code).toBe(1)
          expect(output).toContain(`${role} is a superuser`)
          expect(await storedSecrets()).toEqual({ [API_ROLE]: null, [WORKFLOW_ROLE]: null })
        }
      )
    })

    it.each(ROLES)('%s owns public.users', async role => {
      await whileChanged(
        `ALTER TABLE public.users OWNER TO ${role}`,
        'ALTER TABLE public.users OWNER TO CURRENT_USER',
        async () => {
          const { code, output } = await provision()
          expect(code).toBe(1)
          expect(output).toContain(`${role} owns public.users`)
          expect(await storedSecrets()).toEqual({ [API_ROLE]: null, [WORKFLOW_ROLE]: null })
        }
      )
    })
  })

  it('sets no password in a database without public.users', async () => {
    await whileChanged(
      'ALTER TABLE public.users RENAME TO users_away',
      'ALTER TABLE public.users_away RENAME TO users',
      async () => {
        const { code, output } = await provision()
        expect(code).toBe(1)
        expect(output).toContain('public.users is missing; run control-api migrations first')
        expect(await storedSecrets()).toEqual({ [API_ROLE]: null, [WORKFLOW_ROLE]: null })
      }
    )
  })

  it('sets neither password when one of the two statements fails', async () => {
    // CREATEROLE with ADMIN on the first role only.
    await whileChanged(
      `ALTER ROLE ${quoteIdent(otherRole)} CREATEROLE;
       GRANT ${API_ROLE} TO ${quoteIdent(otherRole)} WITH ADMIN OPTION`,
      `REVOKE ${API_ROLE} FROM ${quoteIdent(otherRole)};
       ALTER ROLE ${quoteIdent(otherRole)} NOCREATEROLE`,
      async () => {
        const { code, output } = await provision({
          POSTGRES_USER: otherRole,
          POSTGRES_PASSWORD: otherPassword,
        })
        expect(code).toBe(1)
        expect(output).toContain('permission denied to alter role')
        expect(output).toContain(WORKFLOW_ROLE)
        expect(await storedSecrets()).toEqual({ [API_ROLE]: null, [WORKFLOW_ROLE]: null })
      }
    )
  })

  it('exits 1 when a role cannot log in or becomes another user', async () => {
    await whileChanged(
      `ALTER ROLE ${WORKFLOW_ROLE} CONNECTION LIMIT 0`,
      `ALTER ROLE ${WORKFLOW_ROLE} CONNECTION LIMIT -1`,
      async () => {
        const { code, output } = await provision()
        expect(code).toBe(1)
        expect(output).toContain(`${WORKFLOW_ROLE} cannot log in as itself`)
      }
    )
    await whileChanged(
      `GRANT ${quoteIdent(otherRole)} TO ${WORKFLOW_ROLE};
       ALTER ROLE ${WORKFLOW_ROLE} SET role = ${quoteIdent(otherRole)}`,
      `ALTER ROLE ${WORKFLOW_ROLE} RESET role;
       REVOKE ${quoteIdent(otherRole)} FROM ${WORKFLOW_ROLE}`,
      async () => {
        const { code, output } = await provision()
        expect(code).toBe(1)
        expect(output).toContain(`${WORKFLOW_ROLE} logs in as ${otherRole}`)
      }
    )
  })

  it('no log line contains either password or the secret made from it', async () => {
    const outcomes: Array<{ expected: string; run: Awaited<ReturnType<typeof provision>> }> = []
    outcomes.push({ expected: 'Runtime role can log in', run: await provision() })
    // A statement that fails on the server, and a login that fails after it.
    outcomes.push({
      expected: 'permission denied to alter role',
      run: await provision({ POSTGRES_USER: otherRole, POSTGRES_PASSWORD: otherPassword }),
    })
    await whileChanged(
      `ALTER ROLE ${API_ROLE} CONNECTION LIMIT 0`,
      `ALTER ROLE ${API_ROLE} CONNECTION LIMIT -1`,
      async () => {
        outcomes.push({ expected: 'cannot log in', run: await provision() })
      }
    )
    await whileChanged(
      `ALTER ROLE ${API_ROLE} SUPERUSER`,
      `ALTER ROLE ${API_ROLE} NOSUPERUSER`,
      async () => {
        outcomes.push({ expected: 'is a superuser', run: await provision() })
      }
    )

    expect(outcomes.map(({ run }) => run.code)).toEqual([0, 1, 1, 1])
    for (const { expected, run } of outcomes) {
      expect(run.output).toContain(expected)
      for (const role of ROLES) expect(run.output).not.toContain(passwords[role])
      expect(run.output).not.toContain('SCRAM-SHA-256')
    }
  })

  // The server writes a statement that fails, and with other settings every
  // statement and its parameters, to its own log.
  it('sends neither password to the server', async () => {
    const sent: Buffer[] = []
    const { code, output } = await provisionThroughProxy(client =>
      client.on('data', chunk => sent.push(chunk))
    )
    expect(code, output).toBe(0)

    const traffic = Buffer.concat(sent).toString('latin1')
    for (const role of ROLES) {
      expect(traffic).toContain(`ALTER ROLE ${role} LOGIN PASSWORD 'SCRAM-SHA-256$`)
      expect(traffic).toContain(`user\0${role}\0`)
      expect(traffic).not.toContain(passwords[role])
    }
  })
})

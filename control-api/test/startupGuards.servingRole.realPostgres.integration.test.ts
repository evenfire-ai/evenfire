import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import { inspect } from 'node:util'
import { Pool, type PoolConfig } from 'pg'
import type { Logger as WorkflowLogger } from '../../workflow-recipes/src/observability/logger.js'
import { assertServingRoleIsRestricted as assertWorkflowRecipesRole } from '../../workflow-recipes/src/servingRole.js'
import { initDb } from '../src/db.js'
import { rootLogger } from '../src/observability/logger.js'
import { assertServingRoleIsRestricted as assertControlApiRole } from '../src/startupGuards.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe : describe.skip

type Warning = Record<string, unknown>
type Check = (db: Pool, requireRestricted: boolean) => Promise<Warning[]>

/** Runs the control-api check and returns the warnings it logged. */
const controlApiCheck: Check = async (db, requireRestricted) => {
  const output = capturePinoOutput()
  try {
    await assertControlApiRole(db, requireRestricted, rootLogger)
    return output.records().map(({ level, event, role, condition, reason, msg }) => ({
      level: level === 40 ? 'warn' : level,
      event,
      role,
      condition,
      reason,
      msg,
    }))
  } finally {
    output.restore()
  }
}

/** The same for the check of workflow-recipes, which logs message first. */
const workflowRecipesCheck: Check = async (db, requireRestricted) => {
  const warnings: Warning[] = []
  const warn: WorkflowLogger['warn'] = (msg, fields) =>
    void warnings.push({ level: 'warn', msg, ...fields })
  await assertWorkflowRecipesRole(db, requireRestricted, { warn })
  return warnings
}

// The two services keep their own copy of the check. Running every case
// against both is what keeps the copies the same.
describeRealPostgres.each([
  ['control-api', controlApiCheck, 'control_api_runtime'],
  ['workflow-recipes', workflowRecipesCheck, 'workflow_recipes_runtime'],
] as const)('%s and the role it serves with', (service, check, runtimeRole) => {
  const id = `${service.replace('-', '_')}_${process.pid}_${Date.now()}`
  const database = `serving_role_${id}`
  const roles = {
    owner: `owner_${id}`,
    setOnly: `set_only_${id}`,
    inheritOnly: `inherit_only_${id}`,
  }
  const password = randomBytes(24).toString('hex')
  const superuser = new URL(adminUrl ?? 'http://unused').username || 'postgres'
  const pools: Pool[] = []
  let adminPool: Pool
  let owned: Pool

  function connectAs(
    role: string,
    change: (url: URL) => void = () => {},
    options: PoolConfig = {}
  ): Pool {
    const url = new URL(adminUrl!)
    url.pathname = `/${database}`
    if (role !== superuser) {
      url.username = role
      url.password = password
    }
    change(url)
    const config: PoolConfig = { connectionString: url.toString(), max: 1, ...options }
    const pool = new Pool(config)
    pools.push(pool)
    return pool
  }

  async function refusal(db: Pool): Promise<string> {
    const error: unknown = await check(db, true).then(
      () => {
        throw new Error('the start was not refused')
      },
      (reason: unknown) => reason
    )
    expect(error).toBeInstanceOf(Error)
    // Everything a logger could print about it, nested causes included.
    const printed = inspect(error, { depth: null, showHidden: true })
    expect(printed).toContain((error as Error).message)
    expectNoConnectionDetails(printed)
    return (error as Error).message
  }

  function expectNoConnectionDetails(text: string): void {
    const { hostname, port } = new URL(adminUrl!)
    for (const detail of [password, 'postgresql:', 'postgres:', hostname, `:${port}`, database])
      expect(text).not.toContain(detail)
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    await adminPool.query(`CREATE DATABASE ${database}`)
    owned = connectAs(superuser)
    await initDb({ connect: () => owned.connect() })
    for (const role of Object.values(roles))
      await owned.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER PASSWORD '${password}'`)
    await owned.query(`ALTER ROLE ${runtimeRole} PASSWORD '${password}'`)
    await owned.query(`ALTER TABLE public.users OWNER TO ${roles.owner}`)
    await owned.query(`GRANT ${roles.owner} TO ${roles.setOnly} WITH INHERIT FALSE, SET TRUE`)
    await owned.query(`GRANT ${roles.owner} TO ${roles.inheritOnly} WITH INHERIT TRUE, SET FALSE`)
  }, 60_000)

  afterAll(async () => {
    try {
      for (const pool of pools) if (pool !== owned) await endPoolAndWaitForClients(pool)
      if (owned) {
        // As the migrations leave it.
        await owned.query(`ALTER ROLE ${runtimeRole} PASSWORD NULL`)
        await owned.query(`ALTER TABLE public.users OWNER TO ${superuser}`)
        for (const role of Object.values(roles)) await owned.query(`DROP ROLE IF EXISTS ${role}`)
        await endPoolAndWaitForClients(owned)
      }
      await adminPool?.query(`DROP DATABASE IF EXISTS ${database}`)
    } finally {
      await adminPool?.end()
    }
  })

  it('refuses a superuser', async () => {
    const message = await refusal(connectAs(superuser))

    expect(message).toMatch(/^serving_role_is_owner: /)
    expect(message).toContain(`"${superuser}" is a superuser`)
  })

  it('refuses the owner of public.users', async () => {
    const message = await refusal(connectAs(roles.owner))

    expect(message).toMatch(/^serving_role_is_owner: /)
    expect(message).toContain(`"${roles.owner}" owns public.users`)
  })

  it('refuses a role that can SET ROLE to the owner of public.users', async () => {
    const db = connectAs(roles.setOnly)
    const message = await refusal(db)

    expect(message).toMatch(/^serving_role_is_owner: /)
    expect(message).toContain(`"${roles.setOnly}" can SET ROLE to the owner of public.users`)
    // Witness: PostgreSQL allows exactly that to this login.
    await db.query(`SET ROLE ${roles.owner}`)
    await db.query('ALTER TABLE public.users DISABLE ROW LEVEL SECURITY')
  })

  it('refuses a role that inherits the rights of the owner without SET ROLE', async () => {
    const db = connectAs(roles.inheritOnly)
    const message = await refusal(db)

    expect(message).toMatch(/^serving_role_is_owner: /)
    expect(message).toContain(
      `"${roles.inheritOnly}" inherits the rights of the owner of public.users`
    )
    // Witness: it cannot become the owner and changes the table all the same.
    await expect(db.query(`SET ROLE ${roles.owner}`)).rejects.toMatchObject({ code: '42501' })
    await db.query('ALTER TABLE public.users DISABLE ROW LEVEL SECURITY')
  })

  it('refuses an owner login that only switched to the restricted role', async () => {
    const db = connectAs(superuser, url =>
      url.searchParams.set('options', `-c role=${runtimeRole}`)
    )
    const session = await db.query('SELECT session_user, current_user')
    expect(session.rows).toEqual([{ session_user: superuser, current_user: runtimeRole }])

    expect(await refusal(db)).toContain(`"${superuser}" is a superuser`)
  })

  it('refuses a restricted login that acts as the owner', async () => {
    const db = connectAs(roles.setOnly, url =>
      url.searchParams.set('options', `-c role=${roles.owner}`)
    )
    // Without the membership only current_user still shows the owner.
    const session = await db.query('SELECT session_user, current_user')
    expect(session.rows).toEqual([{ session_user: roles.setOnly, current_user: roles.owner }])
    await owned.query(`REVOKE ${roles.owner} FROM ${roles.setOnly}`)
    try {
      expect(await refusal(db)).toContain(`"${roles.owner}" owns public.users`)
    } finally {
      await owned.query(`GRANT ${roles.owner} TO ${roles.setOnly} WITH INHERIT FALSE, SET TRUE`)
    }
  })

  it('the restricted role starts', async () => {
    const db = connectAs(runtimeRole)
    const session = await db.query('SELECT session_user')
    expect(session.rows).toEqual([{ session_user: runtimeRole }])

    await expect(check(db, true)).resolves.toEqual([])
    await expect(check(db, false)).resolves.toEqual([])
  })

  it('unset only warns', async () => {
    const warnings = await check(connectAs(roles.owner), false)

    expect(warnings).toEqual([
      expect.objectContaining({
        level: 'warn',
        event: 'serving_role_is_owner',
        role: roles.owner,
        condition: 'owns public.users',
      }),
    ])
    expectNoConnectionDetails(JSON.stringify(warnings))
  })

  it('a check that cannot find public.users stops the start, or warns when unset', async () => {
    const empty = connectAs(runtimeRole, url => (url.pathname = '/postgres'))
    // Witness: the connection works, only the table is missing there.
    const found = await empty.query(`SELECT to_regclass('public.users') AS users`)
    expect(found.rows).toEqual([{ users: null }])

    expect(await refusal(empty)).toMatch(/^serving_role_unreadable: .*public\.users/)
    await expect(check(empty, false)).resolves.toEqual([
      expect.objectContaining({ level: 'warn', event: 'serving_role_unreadable' }),
    ])
  })

  it('a database that cannot be reached stops the start, or warns when unset', async () => {
    const closed = net.createServer()
    await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve))
    const { port } = closed.address() as net.AddressInfo
    await new Promise(resolve => closed.close(resolve))
    const unreachable = connectAs(roles.owner, url => (url.port = String(port)))

    const message = await refusal(unreachable)
    expect(message).toMatch(/^serving_role_unreadable: .*ECONNREFUSED/)
    expect(message).not.toContain(String(port))
    const warnings = await check(unreachable, false)
    expect(warnings).toEqual([
      expect.objectContaining({
        level: 'warn',
        event: 'serving_role_unreadable',
        reason: 'ECONNREFUSED',
      }),
    ])
    expect(JSON.stringify(warnings)).not.toContain(String(port))
  })

  it('a server that does not answer in time is reported as a timeout', async () => {
    const sockets: net.Socket[] = []
    const silent = net.createServer(socket => void sockets.push(socket))
    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = silent.address() as net.AddressInfo
      const db = connectAs(roles.owner, url => (url.port = String(port)), {
        connectionTimeoutMillis: 200,
      })

      expect(await refusal(db)).toMatch(/^serving_role_unreadable: .*\(timeout\)$/)
      await expect(check(db, false)).resolves.toEqual([
        expect.objectContaining({ event: 'serving_role_unreadable', reason: 'timeout' }),
      ])
      // Witness: the connections reached the server.
      expect(sockets.length).toBeGreaterThan(0)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => silent.close(resolve))
    }
  })

  it.each([
    'timeout expired',
    'timeout exceeded when trying to connect',
    'Connection terminated due to connection timeout',
    'Query read timeout',
  ])('the driver message "%s" is reported as a timeout', async message => {
    const query = async () => {
      throw new Error(message)
    }

    expect(await refusal({ query } as unknown as Pool)).toMatch(/\(timeout\)$/)
  })

  it('a pool without a free connection is reported as a timeout', async () => {
    const db = connectAs(runtimeRole, undefined, { connectionTimeoutMillis: 200 })
    const only = await db.connect()
    try {
      expect(await refusal(db)).toMatch(/^serving_role_unreadable: .*\(timeout\)$/)
    } finally {
      only.release()
    }
    // Witness: only the wait was refused, not the login.
    await expect(check(db, true)).resolves.toEqual([])
  })

  it('PostgreSQL that refuses the login is named by its code only', async () => {
    const refused = connectAs(`missing_${id}`)
    // Witness: the message of PostgreSQL would name the login.
    await expect(refused.query('SELECT 1')).rejects.toThrow(`missing_${id}`)

    const message = await refusal(refused)
    // Without a password check PostgreSQL answers 28000, with one 28P01.
    expect(message).toMatch(/^serving_role_unreadable: .*\((28000|28P01)\)$/)
    expect(message).not.toContain(`missing_${id}`)
  })
})

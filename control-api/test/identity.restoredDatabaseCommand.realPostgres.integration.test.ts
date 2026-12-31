import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, Pool } from 'pg'
import {
  type ActivationDeployments,
  DEPLOYMENT,
  MEMBER_PASSWORD,
  PASSWORD,
  type Row,
  createActivationDeployments,
} from './helpers/activationDeployment.js'
import { type CommandRun, afterClosing, cutAtCommit, runCommand } from './helpers/commandProcess.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import { INVITED, openEverything } from './helpers/restoredDatabaseFixture.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const REASON = 'fixture restore of the backup'
const REOPEN = ['--reopen', '--deployment', DEPLOYMENT, '--reason', REASON]
const CHECK = ['--check-reactivation', '--deployment', DEPLOYMENT]

describeRealPostgres('the command for a restored database', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let perTest: MigrationDatabases
  let here: ActivationDeployments
  let folder: string

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'restored-database-'))
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    here = await createActivationDeployments(adminPool, databases, 'restored_command')
  }, 180_000)

  afterAll(async () => {
    try {
      if (folder) await rm(folder, { recursive: true, force: true })
      await databases?.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
      await here?.close(name => adminPool.query(`DROP ROLE IF EXISTS ${name}`))
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    perTest = new MigrationDatabases(adminPool)
    await here.start(perTest)
  }, 30_000)

  afterEach(async () => {
    await here.quiet()
    await perTest.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
  }, 30_000)

  /** Names and addresses of the fixtures, and what is secret in any case. */
  const PERSONAL = [INVITED, 'zanzibar', 'quagga']
  const SECRET = [PASSWORD, MEMBER_PASSWORD, '$2b$']

  async function command(
    args: string[],
    {
      connectionString = here.ownerUrl(),
      ...options
    }: { connectionString?: string } & Parameters<typeof runCommand>[3] = {}
  ): Promise<CommandRun> {
    await here.quiet()
    const run = await runCommand('prepareRestoredDatabase.ts', args, connectionString, options)
    const mayName = args.includes('--list')
    const [out, log] = [run.stdout.toLowerCase(), run.stderr.toLowerCase()]
    for (const text of [...SECRET, ...PERSONAL]) expect(log).not.toContain(text.toLowerCase())
    for (const text of mayName ? SECRET : [...SECRET, ...PERSONAL]) {
      expect(out).not.toContain(text.toLowerCase())
    }
    return run
  }

  /** Where nothing listens. */
  const nowhere = () => {
    const url = new URL(here.ownerUrl())
    url.port = '1'
    return url.href
  }

  /** Of the one line. */
  const lineOf = ({ stdout }: CommandRun) => {
    expect(stdout).toMatch(/^\{[^\n]*\}\n$/)
    return JSON.parse(stdout) as Row
  }

  const openInvitations = () => here.rowsOf('invitations', `status IN ('draft', 'pending')`)

  it('reopens with old accounts, lists people only when asked, and can be run again', async () => {
    const { single } = await here.prepare()
    const member = await here.member()
    await openEverything(here, { userId: member.id, administrator: single })

    const run = await command([...REOPEN, '--list'])
    expect({ code: run.code, stderr: run.stderr }).toMatchObject({ code: 0 })
    const line = lineOf(run)
    expect(line).toMatchObject({
      outcome: 'reopened',
      requestedDeploymentId: DEPLOYMENT,
      database: { mode: 'legacy', deploymentId: null },
      ended: { invitations: 4, workflowRuns: 3, passwordChecks: 2 },
      movedSchedules: 1,
      leftToCaller: { workflowRecipes: 'must_not_run_during_this_command' },
    })
    expect(line.administrators).toContainEqual({
      id: single.id,
      state: 'active',
      name: single.username,
      email: single.email,
    })
    expect(line.members).toContainEqual({
      id: member.id,
      state: 'active',
      name: 'Fixture Quagga',
      email: member.email,
    })
    expect(run.stderr).toContain('"action":"database_restore"')
    expect(await openInvitations()).toEqual([])

    const again = await command(REOPEN)
    expect(again.code).toBe(0)
    expect(lineOf(again)).toMatchObject({ outcome: 'reopened', ended: { invitations: 0 } })
    expect(lineOf(again).members).toContainEqual({ id: member.id, state: 'active' })
  }, 120_000)

  it('reopens with member accounts, and says that these administer', async () => {
    const { single } = await here.prepare()
    await here.switched()
    await openEverything(here, { userId: single.userId })
    const run = await command(REOPEN)
    expect({ code: run.code, stderr: run.stderr }).toMatchObject({ code: 0 })
    expect(lineOf(run)).toMatchObject({
      outcome: 'reopened',
      database: { mode: 'canonical', deploymentId: DEPLOYMENT, missing: [], unexpected: [] },
      ended: { invitations: 4, administratorInvitations: 2 },
    })
    const checked = await command(CHECK)
    expect(checked.code).toBe(3)
    expect(lineOf(checked)).toMatchObject({
      outcome: 'refused',
      requestedDeploymentId: DEPLOYMENT,
      reasons: [{ code: 'unified_accounts' }],
    })
  }, 120_000)

  it('says that a database is from before the switch, and changes nothing', async () => {
    await here.prepare()
    const { changed, result } = await here.changesOf(() => command(CHECK))
    expect(result.code).toBe(0)
    expect(lineOf(result)).toEqual({
      requestedDeploymentId: DEPLOYMENT,
      outcome: 'ready',
      state: 'legacy',
      deploymentId: null,
    })
    expect(changed).toEqual([])
  }, 60_000)

  it('ends with 3 and the reason while somebody else is connected', async () => {
    await here.prepare()
    await here.quiet()
    const other = new Client({ connectionString: here.url(), application_name: 'fixture-other' })
    await other.connect()
    try {
      for (const args of [REOPEN, CHECK]) {
        const run = await runCommand('prepareRestoredDatabase.ts', args, here.ownerUrl())
        expect(run.code).toBe(3)
        expect(lineOf(run)).toMatchObject({
          outcome: 'refused',
          reasons: [
            { code: 'connections_open', connections: [{ applicationName: 'fixture-other' }] },
          ],
        })
      }
    } finally {
      await other.end()
    }
  }, 60_000)

  it('ends with 2 when the call is wrong, before it connects', async () => {
    for (const args of [[], REOPEN.slice(0, 3), [...CHECK, '--list'], [...REOPEN, INVITED]]) {
      const run = await runCommand('prepareRestoredDatabase.ts', args, nowhere())
      expect(run.code).toBe(2)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('usage: prepareRestoredDatabase.js')
      expect(run.stderr).not.toContain(INVITED)
    }
  }, 60_000)

  it('ends with 1 and the cause in the log when the database does not answer', async () => {
    for (const args of [REOPEN, CHECK]) {
      const run = await command(args, { connectionString: nowhere() })
      expect(run.code).toBe(1)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('"event":"restored_database_failed"')
      expect(run.stderr).toContain('ECONNREFUSED')
    }
  }, 60_000)

  it('ends with 1 and keeps the row out of the log when the database refuses it', async () => {
    const { single } = await here.prepare()
    const member = await here.member()
    await openEverything(here, { userId: member.id, administrator: single })
    await here.db.query(
      `ALTER TABLE invitations ADD CONSTRAINT fixture_refuses
         CHECK (status <> 'revoked' OR email <> '${INVITED}') NOT VALID`
    )
    const { changed, result: run } = await here.changesOf(() => command([...REOPEN, '--list']))
    expect(run.code).toBe(1)
    expect(run.stdout).toBe('')
    expect(run.stderr).toContain('"code":"23514"')
    expect(changed).toEqual([])
  }, 60_000)

  // ── When the answer is lost ─────────────────────────────────────────────────

  describe('ends with 4 when nobody knows, and the same call again is right', () => {
    it.each([true, false])(
      'after a connection lost at COMMIT (written: %s)',
      async arrives => {
        const { single } = await here.prepare()
        const member = await here.member()
        await openEverything(here, { userId: member.id, administrator: single })
        const before = await here.snapshot()
        // The first COMMIT is the one of the look before.
        const proxy = await cutAtCommit(here.ownerUrl(), { nth: 2, arrives })
        try {
          const run = await command(REOPEN, { connectionString: proxy.connectionString })
          expect(run.code).toBe(4)
          expect(lineOf(run)).toEqual({ outcome: 'unknown', requestedDeploymentId: DEPLOYMENT })
          expect(run.stderr).toContain('"event":"restored_database_unknown"')
          expect(run.stderr).toMatch(/"action":"database_restore".*"outcome":"unknown"/)
        } finally {
          await proxy.close()
        }
        expect(await openInvitations()).toHaveLength(arrives ? 0 : 4)
        if (!arrives) expect(await here.snapshot()).toEqual(before)
        const again = await command(REOPEN)
        expect(again.code).toBe(0)
        expect(lineOf(again)).toMatchObject({ ended: { invitations: arrives ? 0 : 4 } })
      },
      120_000
    )

    /** The changes are there, and the same call again says so. */
    async function expectWritten(run: CommandRun) {
      expect(run.code).toBe(4)
      expect(await openInvitations()).toEqual([])
      const again = await command(REOPEN)
      expect(again.code).toBe(0)
      expect(lineOf(again)).toMatchObject({ outcome: 'reopened', ended: { invitations: 0 } })
    }
    async function openDatabase() {
      const { single } = await here.prepare()
      const member = await here.member()
      await openEverything(here, { userId: member.id, administrator: single })
    }

    it.each<[string, ('stdout' | 'stderr')[]]>([
      ['the output', ['stdout']],
      ['the output or the log', ['stdout', 'stderr']],
    ])(
      'after a COMMIT when nobody reads %s',
      async (_name, closed) => {
        await openDatabase()
        await expectWritten(await command(REOPEN, { closed }))
      },
      60_000
    )

    it('after a COMMIT when the connection cannot be closed', async () => {
      await openDatabase()
      const env = await afterClosing(folder, `throw new Error('fixture: it cannot be closed')`)
      const run = await command(REOPEN, { env })
      expect(run.stdout).toContain('"outcome":"reopened"')
      expect(run.stderr).toContain('"event":"restored_database_unknown"')
      expect(run.stderr).toContain('fixture: it cannot be closed')
      await expectWritten(run)
    }, 60_000)

    it('after a COMMIT when nobody catches an error', async () => {
      await openDatabase()
      const env = await afterClosing(
        folder,
        `setImmediate(() => { throw new Error('fixture: nobody catches it') })
         await new Promise(resolve => setTimeout(resolve, 5_000))`
      )
      const run = await command(REOPEN, { env })
      expect(run.stderr).toContain('fixture: nobody catches it')
      await expectWritten(run)
    }, 60_000)

    it('but with 1 when nothing was to be written', async () => {
      await here.prepare()
      const run = await command(CHECK, { closed: ['stdout'] })
      expect(run.code).toBe(1)
      expect(run.stderr).toContain('"event":"restored_database_failed"')
    }, 60_000)
  })
})

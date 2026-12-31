import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import express, { type Express } from 'express'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client, Pool } from 'pg'
import request from 'supertest'
import { resolveAuthzContext } from '../../gfs-controller/src/authz/subjectResolver.js'
import type { DbClient } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { createExternalAuthRouter } from '../src/routes/external/auth.js'
import { createUserSession } from '../src/services/auth/userSessionService.js'
import { gfsDesktopOperatorLinkService } from '../src/services/gfsDesktopOperatorLinkService.js'
import {
  REOPENING_LOCKS,
  REOPENING_STEPS,
  type ReopeningOptions,
  type ReopeningRequest,
  checkReactivation,
  reopenRestoredDatabase,
} from '../src/services/identity/restoredDatabase.js'
import { processMaturedSchedules } from '../src/services/workflowScheduleWorkerService.js'
import { signAdminToken } from '../src/utils/auth/adminAuthToken.js'
import { signExternalSessionToken } from '../src/utils/auth/externalSessionAuthToken.js'
import {
  type ActivationDeployments,
  DEPLOYMENT,
  MEMBER_PASSWORD,
  PASSWORD,
  type Row,
  createActivationDeployments,
} from './helpers/activationDeployment.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import { type PinoOutputCapture, capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { openEverything } from './helpers/restoredDatabaseFixture.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const REASON = 'fixture restore of the backup'
/** The accounts that administer the deployment. */
const KINDS = ['old accounts', 'member accounts'] as const
type Kind = (typeof KINDS)[number]

describeRealPostgres('a restored database', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let perTest: MigrationDatabases
  let here: ActivationDeployments
  let log: PinoOutputCapture
  let external: Express

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    here = await createActivationDeployments(adminPool, databases, 'restored')
    external = express()
    external.use(express.json())
    external.use(createExternalAuthRouter(new MockGateway() as never))
    external.use(clerumErrorHandler)
  }, 180_000)

  afterAll(async () => {
    try {
      await databases?.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
      await here?.close(name => adminPool.query(`DROP ROLE IF EXISTS ${name}`))
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    perTest = new MigrationDatabases(adminPool)
    await here.start(perTest)
    log = capturePinoOutput()
  }, 30_000)

  afterEach(async () => {
    const written = log.lines.join('\n').toLowerCase()
    log.restore()
    await here.quiet()
    await perTest.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
    for (const secret of [PASSWORD, MEMBER_PASSWORD, 'zanzibar', 'quagga', '$2b$', '$2a$']) {
      expect(written).not.toContain(secret.toLowerCase())
    }
  }, 30_000)

  type Call = Partial<ReopeningRequest> & Omit<ReopeningOptions, 'pool'> & { connected?: boolean }

  async function reopen({ deploymentId, reason, withNames, connected, ...options }: Call = {}) {
    if (!connected) await here.quiet()
    const pool = here.commandPool()
    try {
      return await reopenRestoredDatabase(
        {
          deploymentId: deploymentId ?? DEPLOYMENT,
          reason: reason ?? REASON,
          withNames: withNames ?? false,
        },
        { pool, ...options }
      )
    } finally {
      await endPoolAndWaitForClients(pool)
    }
  }

  async function reopened(call: Call = {}) {
    const result = await reopen(call)
    if (result.outcome !== 'reopened') throw new Error(JSON.stringify(result))
    // The time of a session has whole seconds, and only a later one counts.
    const nextSecond = Math.ceil(Date.parse(result.sessionsEndedAt) / 1000) * 1000
    await sleep(Math.max(0, nextSecond - Date.now()) + 20)
    return result
  }

  async function check(deploymentId = DEPLOYMENT, { connected = false } = {}) {
    if (!connected) await here.quiet()
    const pool = here.commandPool()
    try {
      return await checkReactivation(deploymentId, { pool })
    } finally {
      await endPoolAndWaitForClients(pool)
    }
  }

  /** A deployment with an administrator who can sign in, and a member who is none. */
  async function deployment(kind: Kind) {
    const { single, matched } = await here.prepare()
    const member = await here.member()
    if (kind === 'member accounts') await here.switched()
    const isOld = kind === 'old accounts'
    return {
      isOld,
      administrator: { id: isOld ? single.id : single.userId, email: single.email },
      oldAdministrator: isOld ? single : undefined,
      matched,
      member,
    }
  }

  const administers = async (session: string) =>
    (await here.send(session, 'get', '/auth/me')).status
  const desktopSignIn = async (email: string) => {
    await here.db.query('TRUNCATE password_verification_pace')
    return request(external)
      .post('/external/auth/password-login')
      .set('x-external-client-ip', '192.0.2.20')
      .send({ email, password: MEMBER_PASSWORD })
  }
  const desktopSession = async (token: string) =>
    (await request(external).post('/external/auth/verify').send({ token })).status

  const lockedBy = async (db: DbClient, mode: string): Promise<string[]> => {
    const { rows } = await db.query(
      `SELECT DISTINCT c.relname AS name
         FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
        WHERE l.pid = pg_backend_pid() AND l.mode = $1
          AND c.relkind IN ('r', 'p') AND c.relnamespace = 'public'::regnamespace
        ORDER BY 1`,
      [mode]
    )
    return (rows as { name: string }[]).map(({ name }) => name)
  }
  /** What the command sends from now on. */
  function statementsFromHere(): () => string[] {
    const start = here.statements.length
    return () => here.statements.slice(start).map(text => text.trim())
  }
  const listed = REOPENING_LOCKS.flatMap(({ tables }) => tables as readonly string[])

  /** As it is before the first setup. */
  const pending = `UPDATE identity_authority
                      SET activation_receipt = NULL, setup_state = 'setup_pending',
                          sessions_valid_after = NULL`
  const nobodyAdministers = 'UPDATE users SET is_administrator = false'

  // ── What ends ───────────────────────────────────────────────────────────────

  describe.each(KINDS)('with %s', kind => {
    it('refuses every session from before, and a new sign-in works', async () => {
      const { administrator, member } = await deployment(kind)
      const signedIn = here.sessionOf(await here.signIn(administrator.email, PASSWORD))
      const known = await createUserSession({
        userId: member.id,
        email: member.email,
        authenticationMethods: ['password'],
      })
      const [{ lifecycle_version: version }] = await here.rowsOf('users', 'id = $1', [member.id])
      // Older Desktop apps have one that the database does not know.
      const unknown = signExternalSessionToken({
        userId: member.id,
        email: member.email,
        teamId: null,
        role: 'member',
        authGeneration: Number(version),
      })
      expect(await administers(signedIn)).toBe(200)
      expect((await here.asMember(known.token)).status).toBe(200)
      expect((await here.asMember(unknown)).status).toBe(200)

      await reopened()

      expect(await administers(signedIn)).toBe(401)
      expect((await here.asMember(known.token)).status).toBe(401)
      expect((await here.asMember(unknown)).status).toBe(401)

      const again = await here.signIn(administrator.email, PASSWORD)
      expect(again.status).toBe(200)
      expect(await administers(here.sessionOf(again))).toBe(200)
      const desktop = await desktopSignIn(member.email)
      expect(desktop.status).toBe(200)
      expect(await desktopSession((desktop.body as { token: string }).token)).toBe(200)
    })

    it('refuses what was given out before the backup and after it, which the database never saw', async () => {
      const { administrator, member, isOld } = await deployment(kind)
      const [{ lifecycle_version: version }] = await here.rowsOf('users', 'id = $1', [member.id])
      const files = (sub: string, principalType: string, authGeneration: number) =>
        resolveAuthzContext(
          here.db as never,
          { sub, drive: 'fixture', principalType, authGeneration } as never
        )
      expect(await files(member.id, 'user', Number(version))).toBeTruthy()
      // As at the backup, and after it: each change of a password or a right was one more.
      const givenOut = [0, 1, 2, 3].map(more => ({
        session: isOld ? signAdminToken(administrator.id, 'admin', 4 + more) : null,
        generation: Number(version) + more,
        oldGeneration: 4 + more,
      }))

      await reopened()

      for (const { session, generation, oldGeneration } of givenOut) {
        if (session) {
          expect(await administers(session)).toBe(401)
          await expect(
            files(administrator.id, 'control-admin', oldGeneration)
          ).rejects.toMatchObject({ code: 'subject_denied' })
        }
        await expect(files(member.id, 'user', generation)).rejects.toMatchObject({
          code: 'subject_denied',
        })
      }
    })

    it('leaves nothing open, and says how much it was', async () => {
      const { administrator, oldAdministrator, member } = await deployment(kind)
      await createUserSession({
        userId: member.id,
        email: member.email,
        authenticationMethods: ['password'],
      })
      const userId = oldAdministrator ? member.id : administrator.id
      const things = await openEverything(here, { userId, administrator: oldAdministrator })

      const result = await reopened()

      expect(result.ended).toEqual({
        memberSessions: 1,
        invitations: 4,
        administratorInvitations: 2,
        administratorResets: oldAdministrator ? 1 : 0,
        addressChanges: 1,
        desktopSignInCodes: 1,
        providerSignIns: 2,
        subscriptionSignIns: 2,
        channelLinkCodes: 1,
        workflowRuns: 3,
        workflowSteps: 2,
        workflowApprovals: 2,
        passwordChecks: 2,
      })
      expect(result.movedSchedules).toBe(1)
      const states = async (table: string, column = 'status') =>
        (await here.rowsOf(table)).map(row => String(row[column])).sort()
      const revoked = (count: number) => Array<string>(count).fill('revoked')
      expect(await states('invitations')).toEqual(['accepted', ...revoked(4)])
      expect(await states('control_admin_invitations')).toEqual(revoked(2))
      expect(await states('control_admin_password_reset_requests')).toEqual(
        revoked(oldAdministrator ? 1 : 0)
      )
      expect(await states('control_admin_email_change_requests')).toEqual(revoked(1))
      expect(await here.rowsOf('oidc_desktop_sign_in_codes')).toEqual([])
      expect(await states('oidc_protocol_attempts')).toEqual(['cancelled', 'failed'])
      expect(await states('codex_subscription_oauth_states')).toEqual(['cancelled'])
      expect(await states('grok_subscription_oauth_states')).toEqual(['cancelled'])
      const [challenge] = await here.rowsOf('workflow_approval_medium_challenges')
      expect(challenge!.consumed_at).not.toBeNull()
      expect(Date.parse(String(challenge!.expires_at))).toBeLessThanOrEqual(Date.now())
      expect(await here.rowsOf('password_verification_work')).toEqual([])
      const [checked] = await here.rowsOf('password_identifier_state', 'identifier_key = $1', [
        things.identifier,
      ])
      expect(checked).toMatchObject({
        provisional_phase: null,
        terminal_operation: things.operation,
        terminal_disposition: 'uncertain',
      })
      expect(here.statements).toContain('SET LOCAL synchronous_commit = on')
      expect(log.records()).toContainEqual(
        expect.objectContaining({
          event: 'restored_password_work_cleared',
          operationId: things.operation,
          ownerHost: 'fixture-host',
        })
      )
    })

    it('leaves everything as it was when it is interrupted after a step', async () => {
      const { administrator, oldAdministrator, member } = await deployment(kind)
      await openEverything(here, {
        userId: oldAdministrator ? member.id : administrator.id,
        administrator: oldAdministrator,
      })
      for (const step of REOPENING_STEPS) {
        let reached = 0
        const { changed, result } = await here.changesOf(() =>
          reopen({
            afterStep: async at => {
              if (at !== step) return
              reached += 1
              throw new Error('fixture interruption')
            },
          }).catch((error: unknown) => error)
        )
        expect({ step, reached, changed }).toEqual({ step, reached: 1, changed: [] })
        expect(result).toMatchObject({ message: 'fixture interruption' })
      }
      expect(log.records().filter(({ action }) => action === 'database_restore')).toEqual([])
    }, 60_000)

    it('lets a member sign in who could not because of a password check of the backup', async () => {
      const { oldAdministrator, administrator, member } = await deployment(kind)
      await openEverything(here, {
        userId: oldAdministrator ? member.id : administrator.id,
        administrator: oldAdministrator,
      })
      expect((await desktopSignIn(member.email)).status).toBe(429)
      await reopened()
      expect((await desktopSignIn(member.email)).status).toBe(200)
    })

    it('can be run twice, and then ends what came since', async () => {
      const { administrator, member } = await deployment(kind)
      const invite = () =>
        here.db.query(
          `INSERT INTO invitations (email, role, purpose) VALUES ($1, 'member', 'member_invitation')`,
          [here.newAddress()]
        )
      await invite()
      await invite()
      expect((await reopened()).ended).toMatchObject({ invitations: 2, memberSessions: 0 })

      const session = here.sessionOf(await here.signIn(administrator.email, PASSWORD))
      await createUserSession({
        userId: member.id,
        email: member.email,
        authenticationMethods: ['password'],
      })
      await invite()
      expect((await reopened()).ended).toMatchObject({ invitations: 1, memberSessions: 1 })
      expect(await administers(session)).toBe(401)

      const nothing = (await reopened()).ended
      expect(Object.values(nothing).filter(count => count > 0)).toEqual([])
      expect((await here.signIn(administrator.email, PASSWORD)).status).toBe(200)
    })

    it('says where the database stands and who is in it, by id unless names are asked for', async () => {
      const { administrator, oldAdministrator, matched, member } = await deployment(kind)
      await here.db.query(`UPDATE users SET name = 'Fixture Zanzibar' WHERE id = $1`, [member.id])
      const plain = await reopened()
      const isOld = oldAdministrator !== undefined
      expect(plain.database).toEqual({
        mode: isOld ? 'legacy' : 'canonical',
        setupState: 'initialized',
        deploymentId: isOld ? null : DEPLOYMENT,
        receiptId: isOld ? null : (expect.any(String) as unknown),
        missing: [],
        unexpected: [],
      })
      expect(plain.leftToCaller).toEqual({
        workflowRecipes: 'must_not_run_during_this_command',
        runObjects: 'go_on_until_deleted',
        runObjectLabel: 'clerum.io/workflow-run-id',
      })
      const ids = (people: { id: string }[]) => people.map(({ id }) => id).sort()
      expect(plain.administrators).toContainEqual({ id: administrator.id, state: 'active' })
      expect(plain.members).toContainEqual({ id: member.id, state: 'active' })
      // An old administrator can have a member account as well, which is another one.
      expect(ids(plain.members)).toEqual(isOld ? [matched.userId, member.id].sort() : [member.id])
      expect(plain.administrators.map(({ state }) => state).sort()).toEqual(
        isOld ? ['active', 'active', 'disabled'] : ['active', 'active']
      )
      expect(JSON.stringify(plain)).not.toMatch(/zanzibar|quagga|@/i)

      const named = await reopened({ withNames: true })
      expect(ids(named.administrators)).toEqual(ids(plain.administrators))
      expect(named.members).toContainEqual({
        id: member.id,
        state: 'active',
        name: 'Fixture Zanzibar',
        email: member.email,
      })
      expect(named.administrators).toContainEqual(
        expect.objectContaining({ id: administrator.id, email: administrator.email })
      )
    })
  })

  // ── The rights of an administrator in the file system ───────────────────────

  describe('the number that stands for the rights of an administrator', () => {
    const generationOf = async (id: string) =>
      Number((await here.rowsOf('users', 'id = $1', [id]))[0]!.admin_authority_generation)
    /** Whether the file system accepts a token with this number. */
    const files = (sub: string, generation: number, more: object = {}) =>
      resolveAuthzContext(
        here.db as never,
        {
          sub,
          drive: 'fixture',
          principalType: 'control-admin',
          regime: 'canonical_admin',
          adminGeneration: String(generation),
          ...more,
        } as never
      )
    const denied = { code: 'subject_denied' }
    const raisedByHand = () =>
      here.db.query('UPDATE users SET admin_authority_generation = admin_authority_generation + 1')
    const guardRefuses = { code: '23514', message: expect.stringContaining('by the database only') }

    it('goes up, so the file token of an administrator from before is refused', async () => {
      const { administrator } = await deployment('member accounts')
      const before = await generationOf(administrator.id)
      expect(await files(administrator.id, before)).toMatchObject({ isOperator: true })

      const { database } = await reopened()

      expect(database).toMatchObject({ missing: [], unexpected: [] })
      // As at the backup, and after it: each change of a password was one more.
      for (const more of [0, 1, 2, 3]) {
        await expect(files(administrator.id, before + more)).rejects.toMatchObject(denied)
      }
      const signedIn = await here.signIn(administrator.email, PASSWORD)
      expect(await administers(here.sessionOf(signedIn))).toBe(200)
      expect(await files(administrator.id, await generationOf(administrator.id))).toMatchObject({
        isOperator: true,
      })
    })

    it('goes up for members too: who is made an administrator again gets no old rights back', async () => {
      const { member } = await deployment('member accounts')
      // They were one after the backup, so the database never saw this number.
      const givenOut = (await generationOf(member.id)) + 1

      await reopened()

      await here.db.query('UPDATE users SET is_administrator = true WHERE id = $1', [member.id])
      await expect(files(member.id, givenOut)).rejects.toMatchObject(denied)
      expect(await files(member.id, await generationOf(member.id))).toMatchObject({
        isOperator: true,
      })
    })

    it('goes up before the switch as well, which can have come after the backup', async () => {
      const { member } = await deployment('old accounts')
      const before = await generationOf(member.id)
      const { rows } = await here.db.query(
        `SELECT 1 FROM pg_trigger WHERE tgname = 'users_admin_generation_guard'`
      )
      expect(rows).toEqual([])
      expect((await reopened()).database).toMatchObject({ missing: [], unexpected: [] })
      expect(await generationOf(member.id)).toBeGreaterThan(before + 1_000)
    })

    it('goes up without ending the link between a Desktop user and their administrator', async () => {
      const { matched } = await here.prepare(async people => {
        await here.operatorLink(people.matched.id, people.matched.userId)
      })
      await here.switched()
      const linkRows = () => here.rowsOf('gfs_desktop_operator_links')
      const links = await linkRows()
      expect(links).toMatchObject([{ state: 'active', canonical_admin_user_id: matched.userId }])
      const linked = async () => {
        const link = await gfsDesktopOperatorLinkService.resolveActiveMemberLink(matched.userId)
        const { lineageId, generation, desktopUserGeneration, adminGeneration } = link!
        return () =>
          files(matched.userId, Number(adminGeneration), {
            brokeredAuthority: {
              desktopUserId: matched.userId,
              controlAdminId: matched.userId,
              authoritySource: 'linked-admin',
              linkLineageId: lineageId,
              linkGeneration: generation,
              desktopUserGeneration,
            },
          })
      }
      const before = await linked()
      expect(await before()).toMatchObject({ isOperator: true })

      await reopened()

      expect(await linkRows()).toEqual(links)
      await expect(before()).rejects.toMatchObject(denied)
      expect(await (await linked())()).toMatchObject({ isOperator: true })
    })

    it('is raised by the database only again afterwards', async () => {
      await deployment('member accounts')
      await expect(raisedByHand()).rejects.toMatchObject(guardRefuses)
      await reopened()
      await expect(raisedByHand()).rejects.toMatchObject(guardRefuses)
    })

    it('and after an interruption while the guard was off', async () => {
      await deployment('member accounts')
      await here.quiet()
      here.beforeStatement('ENABLE TRIGGER', () => Promise.reject(new Error('fixture: cut off')))
      const { changed, result } = await here.changesOf(() =>
        reopen().catch((error: unknown) => error)
      )
      expect(result).toMatchObject({ message: 'fixture: cut off' })
      expect(changed).toEqual([])
      await expect(raisedByHand()).rejects.toMatchObject(guardRefuses)
    })

    it('goes up when the guard was already off, and the answer still says that it is', async () => {
      await deployment('member accounts')
      await here.db.query('ALTER TABLE users DISABLE TRIGGER users_admin_generation_guard')
      expect((await reopened()).database).toMatchObject({
        missing: ['users_admin_generation_guard'],
      })
    })
  })

  // ── Workflows ───────────────────────────────────────────────────────────────

  it('cancels every open run with its open steps and approvals, and leaves the ended ones', async () => {
    const { oldAdministrator, member } = await deployment('old accounts')
    const { runs, approvals } = await openEverything(here, {
      userId: member.id,
      administrator: oldAdministrator,
    })
    const [failedBefore] = await here.rowsOf('workflow_runs', 'run_id = $1', [runs.failed])
    await reopened()

    const phaseOf = async (id: string) =>
      (await here.rowsOf('workflow_runs', 'run_id = $1', [id]))[0]!
    for (const id of [runs.pending, runs.running, runs.paused]) {
      const run = await phaseOf(id)
      expect(run.phase).toBe('Canceled')
      expect(run.completed_at).not.toBeNull()
    }
    expect(await phaseOf(runs.failed)).toEqual(failedBefore)
    const steps = await here.rowsOf('workflow_run_steps')
    expect(Object.fromEntries(steps.map(step => [step.step_id, step.phase]))).toEqual({
      done: 'Succeeded',
      going: 'Canceled',
      next: 'Canceled',
      never: 'Pending',
    })
    const requests = await here.rowsOf('workflow_approval_requests')
    const byId = Object.fromEntries(requests.map(one => [one.id, one]))
    for (const id of [approvals.pending, approvals.approved]) {
      expect(byId[id]).toMatchObject({ status: 'cancelled', cancelled_by: 'database-restore' })
      expect(byId[id]!.cancelled_at).not.toBeNull()
    }
    expect(byId[approvals.denied]!.status).toBe('denied')
    // As with every other cancelled approval, whoever was asked is told.
    const told = await here.rowsOf('notification_deliveries', `event_type = 'approval.updated'`)
    expect(told.map(({ payload }) => payload)).toEqual(
      expect.arrayContaining(
        [approvals.pending, approvals.approved].map(
          id => expect.objectContaining({ approvalRequestId: id, status: 'cancelled' }) as unknown
        )
      )
    )
    expect(told).toHaveLength(2)
  })

  it('starts no run for a time that passed, and leaves the other schedules as they are', async () => {
    const { member } = await deployment('old accounts')
    const { schedules } = await openEverything(here, { userId: member.id })
    const scheduleOf = async (id: string) =>
      (await here.rowsOf('workflow_schedules', 'schedule_id = $1', [id]))[0]!
    const others = [schedules.paused, schedules.coming, schedules.unreadable]
    const before = await Promise.all(others.map(scheduleOf))

    await reopened()

    const next = new Date(String((await scheduleOf(schedules.overdue)).next_fire_at))
    expect(next.getTime()).toBeGreaterThan(Date.now())
    expect(next.getTime()).toBeLessThanOrEqual(Date.now() + 25 * 3_600_000)
    const hour = { timeZone: 'Europe/Madrid', hour: 'numeric', hourCycle: 'h23' } as const
    expect(Number(new Intl.DateTimeFormat('en', hour).format(next))).toBe(9)
    expect(await Promise.all(others.map(scheduleOf))).toEqual(before)
    expect(log.records()).toContainEqual(
      expect.objectContaining({
        event: 'restored_schedule_unreadable',
        scheduleId: schedules.unreadable,
      })
    )
    // The service writes what it cannot read into its log.
    await here.db.query('DELETE FROM workflow_schedules WHERE schedule_id = $1', [
      schedules.unreadable,
    ])
    const runsBefore = (await here.rowsOf('workflow_runs')).length
    await processMaturedSchedules({ batchSize: 10 } as never)
    expect(await here.rowsOf('workflow_runs')).toHaveLength(runsBefore)
  })

  // ── What is recorded ────────────────────────────────────────────────────────

  it('writes one event with the reason and one line of the log, and no name in either', async () => {
    await deployment('member accounts')
    const before = new Set((await here.rowsOf('administrative_events')).map(row => row.event_id))
    await reopened({ withNames: true })
    const events = (await here.rowsOf('administrative_events')).filter(
      row => !before.has(row.event_id)
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      operator_identity_namespace: 'deployment_operator',
      operator_sub: null,
      action: 'permission_revoke',
      target_ref: `deployment:${DEPLOYMENT}`,
      payload_metadata: {
        resource_class: 'restored_database',
        status: 'reopened',
        summary: REASON,
      },
    })
    expect(JSON.stringify(events[0])).not.toMatch(/zanzibar|quagga/i)
    expect(log.records().filter(({ action }) => action === 'database_restore')).toEqual([
      expect.objectContaining({
        event: 'account_authority_changed',
        userId: null,
        actorKind: 'deployment_operator',
        actorId: null,
      }),
    ])
  })

  // ── What it refuses ─────────────────────────────────────────────────────────

  describe('is not touched', () => {
    const refusals: [string, string, Row][] = [
      ['the record is gone', 'DELETE FROM identity_authority', { code: 'record_missing' }],
      [
        'it is of another installation',
        `UPDATE identity_authority SET deployment_id = 'other-deployment'`,
        { code: 'deployment_mismatch', field: 'record' },
      ],
      [
        'its schema is not the one of this release',
        'DELETE FROM schema_migrations WHERE version = (SELECT max(version) FROM schema_migrations)',
        { code: 'schema_not_current' },
      ],
    ]
    it.each(refusals)('when %s', async (_name, text, reason) => {
      await deployment('member accounts')
      await here.db.query('ALTER TABLE identity_authority DISABLE TRIGGER USER')
      await here.db.query(text)
      const calls: (() => Promise<unknown>)[] = [reopen, () => check()]
      for (const call of calls) {
        const { changed, result } = await here.changesOf(() => call())
        expect(result).toEqual({ outcome: 'refused', reasons: [reason] })
        expect(changed).toEqual([])
      }
    })

    it('while somebody else is connected', async () => {
      await deployment('old accounts')
      await here.quiet()
      const other = new Client({ connectionString: here.url(), application_name: 'fixture-other' })
      await other.connect()
      const sent = statementsFromHere()
      const reasons = [
        {
          code: 'connections_open',
          connections: [
            expect.objectContaining({
              applicationName: 'fixture-other',
              connections: 1,
            }) as unknown,
          ],
        },
      ]
      try {
        expect(await reopen({ connected: true })).toEqual({ outcome: 'refused', reasons })
        expect(await check(DEPLOYMENT, { connected: true })).toEqual({
          outcome: 'refused',
          reasons,
        })
      } finally {
        await other.end()
      }
      expect(sent().filter(text => /^(LOCK TABLE public|UPDATE|INSERT|DELETE)/.test(text))).toEqual(
        []
      )
    })

    it('when somebody came after the first look', async () => {
      const { administrator } = await deployment('old accounts')
      const before = await here.snapshot()
      const other = new Client({ connectionString: here.url(), application_name: 'fixture-other' })
      await here.quiet()
      here.beforeStatement('LOCK TABLE public', () => other.connect())
      let mayBeWritten = false
      try {
        expect(
          await reopen({
            connected: true,
            onMayBeWritten: () => {
              mayBeWritten = true
            },
          })
        ).toMatchObject({ outcome: 'refused', reasons: [{ code: 'connections_open' }] })
      } finally {
        await other.end()
      }
      expect(mayBeWritten).toBe(false)
      expect(await here.snapshot()).toEqual(before)
      expect((await here.signIn(administrator.email, PASSWORD)).status).toBe(200)
    })

    it('when somebody came after the first look and its time ends with the refusal', async () => {
      await deployment('old accounts')
      await here.quiet()
      const other = new Client({ connectionString: here.url(), application_name: 'fixture-other' })
      // The refusal ends with a COMMIT as well, but there is nothing in it.
      here.beforeStatement('COMMIT', () => sleep(4_000), { nth: 2 })
      let mayBeWritten = false
      try {
        const result = await reopen({
          connected: true,
          limits: { tableLocksMs: 1_000, overallMs: 3_000 },
          afterStep: async () => {
            await other.connect()
          },
          onMayBeWritten: () => {
            mayBeWritten = true
          },
        })
        expect(result).toEqual({ outcome: 'refused', reasons: [{ code: 'timed_out' }] })
      } finally {
        await other.end()
      }
      expect(mayBeWritten).toBe(false)
      expect(log.records().filter(({ action }) => action === 'database_restore')).toEqual([])
    })

    it('when somebody keeps a table for too long', async () => {
      await deployment('old accounts')
      await here.quiet()
      // A role that cannot write is not somebody who is connected, and can still read.
      await here.db.query(`CREATE ROLE ${here.owner}_reader LOGIN PASSWORD 'fixture'`)
      await here.db.query(`GRANT SELECT ON identity_authority TO ${here.owner}_reader`)
      const url = new URL(here.url())
      url.username = `${here.owner}_reader`
      url.password = 'fixture'
      await here.quiet()
      const reader = new Client({ connectionString: url.toString() })
      await reader.connect()
      try {
        await reader.query('BEGIN')
        await reader.query('SELECT 1 FROM identity_authority')
        expect(
          await reopen({ connected: true, limits: { tableLocksMs: 300, overallMs: 20_000 } })
        ).toEqual({
          outcome: 'refused',
          reasons: [{ code: 'busy', waitedFor: 'identity_authority' }],
        })
      } finally {
        await reader.end()
        await here.db.query(`DROP OWNED BY ${here.owner}_reader`)
        await here.db.query(`DROP ROLE ${here.owner}_reader`)
      }
    })

    it('when it takes longer than its limit', async () => {
      await deployment('old accounts')
      const { changed, result } = await here.changesOf(() =>
        reopen({
          limits: { tableLocksMs: 1_000, overallMs: 2_000 },
          afterStep: async (step, db) => {
            if (step === 'workflows') await db.query('SELECT pg_sleep(20)')
          },
        })
      )
      expect(result).toEqual({ outcome: 'refused', reasons: [{ code: 'timed_out' }] })
      expect(changed).toEqual([])
    })
  })

  it('ends the sessions of the time in which it waited for its locks as well', async () => {
    await deployment('member accounts')
    let locked = Number.POSITIVE_INFINITY
    const { sessionsEndedAt } = await reopened({
      afterStep: async (step, db) => {
        if (step !== 'locks') return
        const { rows } = await db.query('SELECT clock_timestamp() AS at FROM pg_sleep(0.05)')
        locked = (rows[0] as { at: Date }).at.getTime()
      },
    })
    expect(Date.parse(sessionsEndedAt)).toBeGreaterThanOrEqual(locked)
  })

  it('does not say that it was refused when its time ends while it commits', async () => {
    await deployment('old accounts')
    await here.quiet()
    // The first COMMIT is the one of the look before.
    here.beforeStatement('COMMIT', () => sleep(4_000), { nth: 2 })
    let unknown = 0
    const call = reopen({
      limits: { tableLocksMs: 1_000, overallMs: 3_000 },
      onMayBeWritten: () => {
        unknown += 1
      },
    })
    await expect(call).rejects.toThrow()
    expect(unknown).toBe(1)
    expect(log.records()).toContainEqual(
      expect.objectContaining({ action: 'database_restore', outcome: 'unknown' })
    )
  })

  it('works with an id in the record of old accounts when it is this one', async () => {
    await deployment('old accounts')
    await here.db.query(`UPDATE identity_authority SET deployment_id = $1`, [DEPLOYMENT])
    expect((await reopened()).database.deploymentId).toBe(DEPLOYMENT)
    expect(await check()).toEqual({
      outcome: 'ready',
      state: 'legacy',
      deploymentId: DEPLOYMENT,
    })
  })

  it('works before the first setup, which can then be done', async () => {
    const { member } = await deployment('member accounts')
    await here.db.query('ALTER TABLE identity_authority DISABLE TRIGGER USER')
    for (const text of [pending, nobodyAdministers]) await here.db.query(text)
    await here.db.query('ALTER TABLE identity_authority ENABLE TRIGGER USER')

    expect(await reopened()).toMatchObject({
      database: { setupState: 'setup_pending', receiptId: null, missing: [], unexpected: [] },
      administrators: [],
    })
    expect(await check()).toEqual({
      outcome: 'ready',
      state: 'setup_pending',
      deploymentId: DEPLOYMENT,
    })

    const setUp = () =>
      here.send('', 'post', '/auth/setup', {
        email: member.email,
        name: 'First Administrator',
        password: MEMBER_PASSWORD,
      })
    // The release floor still names the receipt of the setup that the backup does not have.
    expect((await setUp()).body).toMatchObject({ error: 'authority_unverifiable' })
    await here.mountFloor({ identityAuthority: 'canonical', deploymentId: DEPLOYMENT })
    const setup = await setUp()
    expect(setup.status).toBe(200)
    expect(await administers(here.sessionOf(setup))).toBe(200)
  })

  // ── Nothing is forgotten ────────────────────────────────────────────────────

  it('locks every table that it decides by or writes', async () => {
    const { oldAdministrator, member } = await deployment('old accounts')
    await openEverything(here, { userId: member.id, administrator: oldAdministrator })
    const found = { taken: [] as string[][], read: [] as string[], written: [] as string[] }
    await reopened({
      afterStep: async (step, db) => {
        if (step === 'locks') {
          found.taken = [
            await lockedBy(db, 'AccessExclusiveLock'),
            await lockedBy(db, 'ExclusiveLock'),
          ]
        }
        if (step !== 'event') return
        found.read = await lockedBy(db, 'AccessShareLock')
        found.written = await lockedBy(db, 'RowExclusiveLock')
      },
    })
    expect(found.taken).toEqual(REOPENING_LOCKS.map(({ tables }) => [...tables].sort()))
    expect(found.written).toEqual(expect.arrayContaining(['invitations', 'users']))
    expect([...found.read, ...found.written].filter(name => !listed.includes(name))).toEqual([])
  })

  it('has an answer for every column that says how long something is valid', async () => {
    const ended = [
      'codex_subscription_oauth_states',
      'control_admin_email_change_requests',
      'control_admin_invitations',
      'control_admin_password_reset_requests',
      'external_user_sessions',
      'grok_subscription_oauth_states',
      'invitations',
      'oidc_desktop_sign_in_codes',
      'oidc_protocol_attempts',
      'password_identifier_state',
      'workflow_approval_medium_challenges',
      'workflow_approval_requests',
    ]
    const signInOfPlatform = 'how the platform itself is signed in at a provider'
    const modelCall = 'one call of a model, by a run, an agent or a workload'
    const putsBack = 'puts back a value that was just replaced, for two minutes'
    const leftAlone: Record<string, string> = {
      'budget_pending_reservations.expires_at': 'an amount of a budget',
      'codex_subscription_connections.access_token_expires_at': signInOfPlatform,
      'codex_subscription_connections.refresh_lock_expires_at': signInOfPlatform,
      'control_admin_revoked_tokens.expires_at': 'sessions that have ended',
      'dynamic_clients.client_secret_expires_at': signInOfPlatform,
      'external_v1_session_revocations.expires_at': 'sessions that have ended',
      'gfs_upload_sessions.expires_at': 'an upload, which needs a session',
      'governed_approval_prompt_history.expires_at': 'a text that is kept',
      'grok_subscription_connections.access_token_expires_at': signInOfPlatform,
      'grok_subscription_connections.refresh_lock_expires_at': signInOfPlatform,
      'llm_provider_attempt_tickets.expires_at': modelCall,
      'mcp_secret_rollback_permits.claim_expires_at': putsBack,
      'mcp_secret_rollback_permits.expires_at': putsBack,
      'notification_deliveries.expires_at': 'a message',
      'oauth_grants.access_token_expires_at': 'how a connector is signed in at its provider',
      'plugin_workload_sdk_credential_ticket_jtis.expires_at': 'tickets that were used',
      'plugin_workload_sdk_invocation_attempts.lease_expires_at': modelCall,
      'plugin_workload_sdk_invocations.lease_expires_at': modelCall,
      'plugin_workload_sdk_provider_attempts.lease_expires_at': modelCall,
      'workflow_approval_requests_archive.expires_at': 'approvals that have ended',
      'workflow_authority_bindings.source_expires_at':
        'counts only with an open run or approval, and those are ended',
      // Those that were used after the backup are missing, so they would count again. That
      // is why the guide lets them expire before control-api starts.
      'workflow_revoked_refresh_jtis.expires_at': 'used refresh tokens of hosts, recipes and runs',
    }
    const { rows } = await here.db.query(
      `SELECT table_name AS "table", column_name AS "column" FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name LIKE '%expires@_at%' ESCAPE '@'`
    )
    const columns = rows as { table: string; column: string }[]
    const unanswered = columns
      .filter(({ table }) => !ended.includes(table))
      .map(({ table, column }) => `${table}.${column}`)
    expect(unanswered.sort()).toEqual(Object.keys(leftAlone).sort())
    expect(columns.map(({ table }) => table)).toEqual(expect.arrayContaining(ended))
    expect(ended.filter(table => !listed.includes(table))).toEqual([])
  })

  // ── May the release floor lose its identity keys ────────────────────────────

  describe('is looked at without a change', () => {
    const checks: [string, Kind, string[], Row][] = [
      [
        'is from before the switch',
        'old accounts',
        [],
        { outcome: 'ready', state: 'legacy', deploymentId: null },
      ],
      [
        'is from before the first setup',
        'member accounts',
        [pending, nobodyAdministers],
        { outcome: 'ready', state: 'setup_pending', deploymentId: DEPLOYMENT },
      ],
      [
        'has member accounts that administer',
        'member accounts',
        [],
        {
          outcome: 'refused',
          reasons: [{ code: 'unified_accounts', receiptId: expect.any(String) as unknown }],
        },
      ],
      [
        'waits for its first setup but has an administrator',
        'member accounts',
        [pending],
        {
          outcome: 'refused',
          reasons: [{ code: 'record_inconsistent', missing: [], unexpected: ['administrators'] }],
        },
      ],
      [
        'waits for its first setup but has a receipt of it',
        'member accounts',
        [
          pending,
          nobodyAdministers,
          `UPDATE identity_authority SET setup_receipt = '{"receiptId": "fixture"}'`,
        ],
        {
          outcome: 'refused',
          reasons: [{ code: 'record_inconsistent', missing: [], unexpected: ['receipt'] }],
        },
      ],
      [
        'has old accounts and a rule of member accounts',
        'old accounts',
        ['CREATE UNIQUE INDEX users_email_binding_key ON users (lower(btrim(email)))'],
        {
          outcome: 'refused',
          reasons: [
            {
              code: 'record_inconsistent',
              missing: [],
              unexpected: ['users_email_binding_key'],
            },
          ],
        },
      ],
      [
        'has lost a rule of member accounts',
        'member accounts',
        ['DROP INDEX users_email_binding_key'],
        {
          outcome: 'refused',
          reasons: [
            { code: 'record_inconsistent', missing: ['users_email_binding_key'], unexpected: [] },
          ],
        },
      ],
    ]
    it.each(checks)('when it %s', async (_name, kind, texts, expected) => {
      await deployment(kind)
      await here.db.query('ALTER TABLE identity_authority DISABLE TRIGGER USER')
      for (const text of texts) await here.db.query(text)
      const sent = statementsFromHere()
      const { changed, result } = await here.changesOf(() => check())
      expect(result).toEqual(expected)
      expect(changed).toEqual([])
      expect(sent().filter(text => text.startsWith('SET TRANSACTION'))).toEqual([
        'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
      ])
    })

    it('and says at once that somebody is connected and that member accounts administer', async () => {
      await deployment('member accounts')
      await here.quiet()
      const other = new Client({ connectionString: here.url() })
      await other.connect()
      try {
        expect(await check(DEPLOYMENT, { connected: true })).toMatchObject({
          reasons: [{ code: 'connections_open' }, { code: 'unified_accounts' }],
        })
      } finally {
        await other.end()
      }
    })
  })
})

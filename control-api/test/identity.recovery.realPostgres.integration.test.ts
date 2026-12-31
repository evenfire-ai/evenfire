import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import bcrypt from 'bcryptjs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import net from 'node:net'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import {
  type RecoveryRequest,
  recoverAdministrator,
} from '../src/services/identity/administratorRecovery.js'
import { projectTraceSafeFields } from '../src/services/tracing/traceSafeFieldProjection.js'
import {
  type DesignationDeployments,
  type Row,
  createDesignationDeployments,
} from './helpers/designationDeployment.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import { type PinoOutputCapture, capturePinoOutput } from './helpers/pinoOutputCapture.js'
import { createPostgresFatalCommitReplyInjector } from './helpers/realPostgresFatalCommit.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
const PASSWORD = `fixture-${randomUUID()}`
const NEW_PASSWORD = `fixture-${randomUUID()}`
const REASON = 'nobody can sign in, ticket 12'
const KEY = 'users_email_binding_key'
const LOCKS = "('lock_timeout'"

// The PostgreSQL lane runs source tests without building control-api, so the real
// entry point runs through the declared ts-node. As CommonJS, because ts-node does not
// find the sources of an import() that Node.js itself does.
const ENTRY_POINT = `require('ts-node').register({project:'./tsconfig.json',experimentalResolver:true,transpileOnly:true,compilerOptions:{module:'CommonJS',moduleResolution:'Node'}});require('./src/recoverAdministrator.ts')`

const uniqueAddress = (local = 'fixture-zanzibar') =>
  `${local}-${randomUUID().slice(0, 8)}@example.test`

describeRealPostgres('the recovery of an administrator by whoever runs the installation', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let deployments: DesignationDeployments
  let app: Express
  let memberHash: string
  let newHash: string
  let log: PinoOutputCapture

  beforeAll(async () => {
    memberHash = await bcrypt.hash(PASSWORD, 12)
    newHash = await bcrypt.hash(NEW_PASSWORD, 12)
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    deployments = await createDesignationDeployments(databases, 'recovery')
    app = createApp(deployments.gateway as never)
  }, 180_000)

  afterAll(async () => {
    try {
      await deployments?.close()
      await databases?.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await deployments.use('unified')
    await deployments.db.query('UPDATE users SET is_administrator = false WHERE is_administrator')
    await deployments.db.query('DELETE FROM password_verification_work')
    deployments.statements.length = 0
    log = capturePinoOutput()
  })

  afterEach(() => {
    const written = log.lines.join('\n').toLowerCase()
    log.restore()
    for (const secret of [PASSWORD, NEW_PASSWORD, 'zanzibar', '$2b$', '$2a$']) {
      expect(written).not.toContain(secret.toLowerCase())
    }
  })

  // ── What there is ───────────────────────────────────────────────────────────

  async function member({ email = uniqueAddress(), administrator = false } = {}) {
    const { rows } = await deployments.db.query(
      `INSERT INTO users (email, name, password_hash, is_administrator)
       VALUES ($1, 'Fixture Member', $2, $3) RETURNING id::text AS id`,
      [email, memberHash, administrator]
    )
    return { id: (rows[0] as { id: string }).id, email }
  }

  const userRow = async (id: string) => (await deployments.rowsOf('users', 'id = $1', [id]))[0]!

  /** The record with something else in it, or none. */
  async function recordIs(is: { mode?: string; setup?: string; deployment?: string } | null) {
    await deployments.db.query('DELETE FROM identity_authority')
    if (!is) return
    const { mode = 'canonical', setup = 'initialized', deployment = DEPLOYMENT } = is
    await deployments.db.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, $1, $2, $3)`,
      [mode, setup, mode === 'legacy' ? null : deployment]
    )
  }

  const recover = (email: string, is: Partial<RecoveryRequest> = {}) =>
    recoverAdministrator({
      deploymentId: DEPLOYMENT,
      email,
      reason: REASON,
      passwordHash: null,
      ...is,
    })

  /** An open administrator invitation to this address, with a paired one for the Desktop app. */
  async function invitationTo(email: string, status: 'pending' | 'opened') {
    const inviter = (await deployments.administrator()).id
    return deployments.inviteAdministrator(inviter, status, { email })
  }
  const OPEN = { invitation: 'pending', paired: 'pending' }
  const ENDED = { invitation: 'revoked', paired: 'revoked' }

  const statusOf = async (token: string) =>
    (await deployments.send({ token }, 'get', '/auth/me')).status

  /** Until a statement of the service waits for a lock. */
  async function somebodyWaits() {
    await vi.waitFor(
      async () => {
        const { rows } = await deployments.db.query(
          `SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`
        )
        expect(rows).not.toEqual([])
      },
      { timeout: 10_000, interval: 20 }
    )
  }

  const changesInTheLog = () =>
    log.records().filter(({ event }) => event === 'account_authority_changed')

  let signIns = 0
  /** Each from an address of its own, because one address has five sign-ins a minute. */
  const signIn = async (email: string, password: string) => {
    await deployments.db.query('TRUNCATE password_verification_pace')
    signIns += 1
    return request(app)
      .post('/api/v1/admin/auth/login')
      .set('X-Forwarded-For', `192.0.2.${signIns}`)
      .send({ email, password })
  }

  // ── What it does ────────────────────────────────────────────────────────────

  describe('without a new password', () => {
    it('gives the designation back with one UPDATE and keeps everything else', async () => {
      const { id, email } = await member({ email: ` ${uniqueAddress('Fixture-Zanzibar')}` })
      await deployments.desktopSession(id, email.trim())
      const before = await userRow(id)
      deployments.statements.length = 0

      const events: Row[] = []
      const { result, tables } = await deployments.changesOf(async () => {
        let answer: unknown
        events.push(
          ...(await deployments.eventsOf(async () => {
            answer = await recover(email.trim().toUpperCase())
          }))
        )
        return answer
      })

      const generation = String(Number(before.admin_authority_generation) + 1)
      expect(result).toEqual({ outcome: 'changed', userId: id, generation })
      expect(await userRow(id)).toEqual({
        ...before,
        is_administrator: true,
        admin_authority_generation: Number(generation),
        updated_at: expect.any(String) as unknown,
      })
      expect(deployments.statements.filter(text => /^\s*UPDATE users\b/.test(text))).toHaveLength(1)
      expect(tables).toEqual(expect.arrayContaining(['administrative_events', 'users']))
      expect(tables).not.toContain('external_user_sessions')
      expect(tables).not.toContain('external_user_session_security_epochs')

      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        action: 'permission_grant',
        operator_identity_namespace: 'deployment_operator',
        operator_user_id: null,
        operator_sub: null,
        target_user_id: id,
        payload_metadata: {
          resource_class: 'administrator_designation',
          status: 'promoted',
          detail_ref: 'recovery',
          summary: REASON,
        },
      })
      expect(changesInTheLog()).toMatchObject([
        {
          action: 'recovery',
          userId: id,
          actorKind: 'deployment_operator',
          actorId: null,
          generation,
        },
      ])
      expect((await signIn(email.trim(), PASSWORD)).status).toBe(200)
    })

    it('writes nothing for somebody who is an administrator already', async () => {
      const { id, email } = await member({ administrator: true })
      const { token, generation } = await deployments.signIn(id)
      const { result, tables } = await deployments.changesOf(() => recover(email))
      expect(result).toEqual({ outcome: 'already', userId: id, generation })
      expect(tables).toEqual([])
      expect(changesInTheLog()).toEqual([])
      expect(await statusOf(token)).toBe(200)
    })

    it('does not bring back a session from before', async () => {
      const { id, email } = await member({ administrator: true })
      const { token } = await deployments.signIn(id)
      await deployments.db.query('UPDATE users SET is_administrator = false WHERE id = $1', [id])
      expect(await recover(email)).toMatchObject({ outcome: 'changed' })
      expect(await statusOf(token)).toBe(401)
    })
  })

  describe('with a new password', () => {
    it.each([
      ['a member', false],
      ['an administrator', true],
    ])('sets it for %s and ends every session', async (_name, administrator) => {
      const { id, email } = await member({ administrator })
      const { token } = await deployments.signIn(id)
      await deployments.desktopSession(id, email)
      const before = await userRow(id)
      deployments.statements.length = 0

      const events = await deployments.eventsOf(async () => {
        expect(await recover(email, { passwordHash: newHash })).toEqual({
          outcome: 'changed',
          userId: id,
          generation: String(Number(before.admin_authority_generation) + 1),
        })
      })

      const after = await userRow(id)
      expect(after).toMatchObject({
        is_administrator: true,
        password_hash: newHash,
        lifecycle_version: Number(before.lifecycle_version) + 1,
        password_auth_generation: Number(before.password_auth_generation) + 1,
      })
      expect(after.password_set_at).not.toBe(before.password_set_at)
      expect(deployments.statements.filter(text => /^\s*UPDATE users\b/.test(text))).toHaveLength(1)
      expect(events).toMatchObject([
        { payload_metadata: { detail_ref: 'recovery_with_new_credential', summary: REASON } },
      ])
      // As an administrator sees it, who does not see values that could be a secret.
      expect(projectTraceSafeFields(events[0]!.payload_metadata, 'administrative')).toMatchObject({
        resource_class: 'administrator_designation',
        status: 'promoted',
        detail_ref: 'recovery_with_new_credential',
      })
      expect(changesInTheLog()).toMatchObject([
        { action: 'recovery_with_new_credential', userId: id, actorKind: 'deployment_operator' },
      ])

      expect(await statusOf(token)).toBe(401)
      const sessions = await deployments.rowsOf('external_user_sessions', 'user_id = $1', [id])
      expect(sessions).toHaveLength(1)
      expect(sessions[0]!.revoked_at).not.toBeNull()
      expect((await signIn(email, PASSWORD)).status).toBe(401)
      expect((await signIn(email, NEW_PASSWORD)).status).toBe(200)
    })
  })

  // ── What it refuses ─────────────────────────────────────────────────────────

  describe('refuses', () => {
    const withoutTheKey = () =>
      deployments.db.query(`ALTER INDEX ${KEY} RENAME TO fixture_moved_key`)
    const withTheKey = () => deployments.db.query(`ALTER INDEX fixture_moved_key RENAME TO ${KEY}`)

    const states: [string, string, () => Promise<unknown>][] = [
      ['old accounts', 'legacy_accounts', () => recordIs({ mode: 'legacy' })],
      ['a setup that is pending', 'setup_pending', () => recordIs({ setup: 'setup_pending' })],
      ['a record that is gone', 'authority_unverifiable', () => recordIs(null)],
      ['another installation', 'deployment_mismatch', () => recordIs({ deployment: 'other' })],
      ['a database without the rules', 'account_rules_not_in_force', withoutTheKey],
    ]

    it.each(states)('%s', async (_name, code, prepare) => {
      const { email } = await member()
      await prepare()
      try {
        for (const passwordHash of [null, newHash]) {
          const { result, tables } = await deployments.changesOf(() =>
            recover(email, { passwordHash })
          )
          expect(result).toEqual({ outcome: 'refused', code })
          expect(tables).toEqual([])
        }
      } finally {
        if (prepare === withoutTheKey) await withTheKey()
      }
      expect(changesInTheLog()).toEqual([])
    })

    it.each(states)('%s, also when it is so only under the locks', async (_name, code, change) => {
      const { id, email } = await member()
      const stop = deployments.stopBefore(text => text.includes(LOCKS))
      const answer = recover(email)
      await stop.arrival
      await change()
      stop.release()
      try {
        expect(await answer).toEqual({ outcome: 'refused', code })
      } finally {
        if (change === withoutTheKey) await withTheKey()
      }
      expect(await userRow(id)).toMatchObject({ is_administrator: false })
    })

    it('old accounts, also when two of them have the address', async () => {
      await deployments.use('old')
      const { email } = await member()
      await member({ email: email.toUpperCase() })
      expect(await recover(email)).toEqual({ outcome: 'refused', code: 'legacy_accounts' })
    })

    it('an address of nobody, and what is no address', async () => {
      for (const email of [uniqueAddress(), 'nobody', '']) {
        const { result, tables } = await deployments.changesOf(() => recover(email))
        expect(result).toEqual({ outcome: 'refused', code: 'user_not_found' })
        expect(tables).toEqual([])
      }
    })

    it('somebody whose address belongs to somebody else by now', async () => {
      const { id, email } = await member()
      const stop = deployments.stopBefore(text => text.includes(LOCKS))
      const answer = recover(email)
      await stop.arrival
      await deployments.db.query('UPDATE users SET email = $2 WHERE id = $1', [id, uniqueAddress()])
      const other = await member({ email })
      stop.release()
      expect(await answer).toEqual({ outcome: 'refused', code: 'user_not_found' })
      for (const each of [id, other.id]) {
        expect(await userRow(each)).toMatchObject({ is_administrator: false })
      }
    })

    it('somebody whose address is being changed', async () => {
      deployments.waitForLocks(60_000)
      const { id, email } = await member()
      const change = await deployments.owner().connect()
      try {
        await change.query('BEGIN')
        await change.query('UPDATE users SET email = $2 WHERE id = $1', [id, uniqueAddress()])
        const answer = recover(email)
        await somebodyWaits()
        await change.query('COMMIT')
        expect(await answer).toEqual({ outcome: 'refused', code: 'user_not_found' })
      } finally {
        change.release()
      }
      expect(await userRow(id)).toMatchObject({ is_administrator: false })
    })

    it('a retired person', async () => {
      const by = await deployments.administrator()
      const { id, email } = await member()
      expect((await deployments.retire(by, id)).status).toBe(200)
      const { result, tables } = await deployments.changesOf(() =>
        recover(email, { passwordHash: newHash })
      )
      expect(result).toEqual({ outcome: 'refused', code: 'user_retired' })
      expect(tables).toEqual([])
    })
  })

  // ── At the same time ────────────────────────────────────────────────────────

  describe('at the same time as an administrator who', () => {
    const beforeTheEnd = () =>
      deployments.stopBefore(
        (text, previous) => text === 'COMMIT' && !previous.includes('password_')
      )

    async function two() {
      deployments.waitForLocks(60_000)
      const by = await deployments.administrator()
      const person = await member({ administrator: true })
      return { by, ...person, generation: await deployments.generationOf(person.id) }
    }

    it('demotes the person first: they are an administrator again', async () => {
      const { by, id, email } = await two()
      const stop = beforeTheEnd()
      const demotion = deployments.demote(by, id)
      await stop.arrival
      const recovery = recover(email)
      await somebodyWaits()
      stop.release()
      expect((await demotion).status).toBe(200)
      expect(await recovery).toMatchObject({ outcome: 'changed', userId: id })
      expect(await deployments.person(id)).toMatchObject({ isAdministrator: true })
    })

    it('demotes somebody else first: it waits, as every change of the administrators', async () => {
      const { by, id } = await two()
      const { email } = await member()
      const stop = beforeTheEnd()
      const demotion = deployments.demote(by, id)
      await stop.arrival
      const recovery = recover(email)
      await somebodyWaits()
      stop.release()
      expect((await demotion).status).toBe(200)
      expect(await recovery).toMatchObject({ outcome: 'changed' })
    })

    it('retires the person first: they stay retired', async () => {
      const { by, id, email } = await two()
      const stop = beforeTheEnd()
      const retirement = deployments.retire(by, id)
      await stop.arrival
      const recovery = recover(email, { passwordHash: newHash })
      await somebodyWaits()
      stop.release()
      expect((await retirement).status).toBe(200)
      expect(await recovery).toEqual({ outcome: 'refused', code: 'user_retired' })
      expect(await deployments.person(id)).toMatchObject({
        isAdministrator: false,
        state: 'retired',
      })
    })

    it.each(['demote', 'retire'] as const)(
      'wants to %s the person after it: what they saw is over',
      async change => {
        const { by, id, email, generation } = await two()
        const stop = beforeTheEnd()
        const recovery = recover(email, { passwordHash: newHash })
        await stop.arrival
        const later = deployments[change](by, id, { generation })
        await somebodyWaits()
        stop.release()
        expect(await recovery).toMatchObject({ outcome: 'changed' })
        expect(await later).toMatchObject({ status: 409, body: { error: 'target_changed' } })
        expect(await deployments.person(id)).toMatchObject({
          isAdministrator: true,
          state: 'active',
        })
      }
    )
  })

  it('waits for whoever holds an invitation to the person, and ends it then', async () => {
    const { id, email } = await member()
    const invited = await invitationTo(email, 'pending')
    const holder = await deployments.owner().connect()
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM control_admin_invitations WHERE email = $1 FOR UPDATE', [
        email,
      ])
      const recovery = recover(email)
      await somebodyWaits()
      // The person was locked before the invitation.
      await expect(
        holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE NOWAIT', [id])
      ).rejects.toMatchObject({ code: '55P03' })
      await holder.query('ROLLBACK')
      expect(await recovery).toMatchObject({ outcome: 'changed', userId: id })
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
    }
    expect(await invited.statuses()).toEqual(ENDED)
  })

  // ── The command ─────────────────────────────────────────────────────────────

  describe('as a command', () => {
    /** Counts who calls. Nobody gets an answer. */
    async function silentServer() {
      let calls = 0
      const sockets: net.Socket[] = []
      const server = net.createServer(socket => {
        calls += 1
        sockets.push(socket)
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      return {
        port: (server.address() as net.AddressInfo).port,
        calls: () => calls,
        close: async () => {
          for (const socket of sockets) socket.destroy()
          await new Promise(resolve => server.close(resolve))
        },
      }
    }

    type Run = { code: number | null; stdout: string; stderr: string }

    /** Starts the entry point as a Job in the cluster does, with the login of the owner. */
    async function command(
      args: string[],
      { input = '', env = {} }: { input?: string | Buffer; env?: NodeJS.ProcessEnv } = {}
    ): Promise<Run> {
      const url = new URL(databaseUrl())
      // The first of them is where the name of the script would be.
      const child = spawn(process.execPath, ['-e', ENTRY_POINT, 'script', ...args], {
        cwd: process.cwd(),
        env: {
          // The configuration of the service, which the Job has as well.
          ...process.env,
          LOG_LEVEL: 'trace',
          TRACING_ENVIRONMENT: 'test',
          CONTROL_API_MIGRATION_PG_HOST: url.hostname,
          CONTROL_API_MIGRATION_PG_PORT: url.port,
          POSTGRES_USER: decodeURIComponent(url.username),
          POSTGRES_PASSWORD: decodeURIComponent(url.password) || 'unused-placeholder',
          POSTGRES_DB: url.pathname.slice(1),
          ...env,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 60_000,
      })
      const run: Run = { code: null, stdout: '', stderr: '' }
      child.stdout.on('data', chunk => (run.stdout += String(chunk)))
      child.stderr.on('data', chunk => (run.stderr += String(chunk)))
      // A call that is wrong ends before it reads.
      child.stdin.on('error', () => {})
      child.stdin.end(input)
      return new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('close', code => resolve({ ...run, code }))
      })
    }

    const databaseUrl = () => String(deployments.owner().options.connectionString)
    const call = (email: string, ...more: string[]) => [
      '--deployment',
      DEPLOYMENT,
      '--email',
      email,
      '--reason',
      REASON,
      ...more,
    ]
    /** Of the one line. */
    const resultOf = ({ stdout }: Run) => {
      expect(stdout).toMatch(/^\{[^\n]*\}\n$/)
      return JSON.parse(stdout) as Row
    }

    it('needs neither the sign-in provider nor the cluster', async () => {
      const { id, email } = await member()
      const silent = await silentServer()
      const elsewhere = `https://127.0.0.1:${silent.port}`
      try {
        const run = await command(call(email, '--reset-password'), {
          input: `${NEW_PASSWORD}\n`,
          env: {
            CONTROL_API_OIDC_REGISTRATION_ID: 'company-login',
            CONTROL_API_OIDC_DISPLAY_LABEL: 'Company login',
            CONTROL_API_OIDC_ISSUER: 'https://issuer.example.test/tenant/v2.0',
            CONTROL_API_OIDC_CLIENT_ID: 'fixture-client',
            CONTROL_API_OIDC_CLIENT_SECRET: 'fixture-placeholder',
            CONTROL_API_OIDC_CLIENT_AUTH_METHOD: 'client_secret_basic',
            CONTROL_API_OIDC_REDIRECT_URI: 'https://profile.example.test/api/oidc/callback',
            CONTROL_API_OIDC_RESPONSE_MODE: 'query',
            CONTROL_API_OIDC_TRUST_GENERATION: 'fixture-generation',
            HTTPS_PROXY: elsewhere,
            KUBERNETES_SERVICE_HOST: '127.0.0.1',
            KUBERNETES_SERVICE_PORT: String(silent.port),
          },
        })
        expect(run.stderr).not.toContain('administrator_recovery_failed')
        expect(run.code).toBe(0)
        expect(resultOf(run)).toEqual({
          outcome: 'changed',
          userId: id,
          generation: await deployments.generationOf(id),
        })
        expect(silent.calls()).toBe(0)
        for (const secret of [NEW_PASSWORD, email, '$2b$']) {
          expect(run.stdout + run.stderr).not.toContain(secret)
        }
        expect(run.stderr).toContain('"action":"recovery_with_new_credential"')
        expect((await signIn(email, NEW_PASSWORD)).status).toBe(200)
      } finally {
        await silent.close()
      }
    })

    it('works while the turn of the password checks is taken for good, and leaves it', async () => {
      const { id, email } = await member()
      await deployments.db.query(
        `INSERT INTO password_verification_work
           (singleton, operation_id, owner_instance, owner_host, owner_pid)
         VALUES (true, gen_random_uuid(), gen_random_uuid(), 'fixture', 1)`
      )
      const { result: run, tables } = await deployments.changesOf(() =>
        command(call(email, '--reset-password'), { input: `${NEW_PASSWORD}\n` })
      )
      expect(run.code).toBe(0)
      expect(resultOf(run)).toMatchObject({ outcome: 'changed', userId: id })
      expect(tables).not.toContain('password_verification_work')
      expect(await deployments.rowsOf('password_verification_work', 'true')).toHaveLength(1)
      // Until somebody frees it, nobody signs in with a password.
      expect((await signIn(email, NEW_PASSWORD)).status).toBe(429)
      await deployments.db.query('DELETE FROM password_verification_work')
      expect((await signIn(email, NEW_PASSWORD)).status).toBe(200)
    })

    it.each([
      ['pending', []],
      ['opened', ['--reset-password']],
    ] as const)('ends an invitation to the person that is %s', async (status, more) => {
      const { email } = await member()
      const invited = await invitationTo(` ${email.toUpperCase()}`, status)
      const other = await invitationTo(uniqueAddress(), 'pending')
      const run = await command(call(email, ...more), { input: `${NEW_PASSWORD}\n` })
      expect(run.code).toBe(0)
      expect(resultOf(run)).toMatchObject({ outcome: 'changed' })
      expect(await invited.statuses()).toEqual(ENDED)
      expect(await other.statuses()).toEqual(OPEN)
    })

    it('says so when there is nothing to do, and does not wait for a password', async () => {
      const { id, email } = await member({ administrator: true })
      const run = await command(call(email))
      expect(run.code).toBe(0)
      expect(resultOf(run)).toMatchObject({ outcome: 'already', userId: id })
    })

    it('ends with 3 and the code when it refuses', async () => {
      const run = await command(call(uniqueAddress()))
      expect(run.code).toBe(3)
      expect(resultOf(run)).toEqual({ outcome: 'refused', code: 'user_not_found' })
    })

    it('ends with 2 when the call is wrong, before it connects', async () => {
      const { id, email } = await member()
      const nowhere = { CONTROL_API_PG_CONNECTION_STRING: 'postgresql://127.0.0.1:1/none' }
      const calls: [string[], string?][] = [
        [[]],
        [call(email, '--password', NEW_PASSWORD)],
        [call(email, '--reset-password'), 'short\n'],
      ]
      for (const [args, input] of calls) {
        const run = await command(args, { input, env: nowhere })
        expect(run.code).toBe(2)
        expect(run.stdout).toBe('')
        expect(run.stderr).toContain('usage: recoverAdministrator.js')
        expect(run.stderr).not.toContain(NEW_PASSWORD)
      }
      expect(await userRow(id)).toMatchObject({ is_administrator: false })
    })

    it('ends with 1 and the cause in the log when the database does not answer', async () => {
      const run = await command(call(uniqueAddress()), {
        env: { CONTROL_API_PG_CONNECTION_STRING: 'postgresql://127.0.0.1:1/none' },
      })
      expect(run.code).toBe(1)
      expect(run.stdout).toBe('')
      expect(run.stderr).toContain('"event":"administrator_recovery_failed"')
      expect(run.stderr).toContain('ECONNREFUSED')
    })

    it('ends with 1 and keeps the row out of the log when the database refuses it', async () => {
      const { id, email } = await member()
      await deployments.db.query(
        `ALTER TABLE users ADD CONSTRAINT fixture_refuses
           CHECK (NOT is_administrator OR email <> '${email}') NOT VALID`
      )
      try {
        const run = await command(call(email, '--reset-password'), { input: `${NEW_PASSWORD}\n` })
        expect(run.code).toBe(1)
        expect(run.stdout).toBe('')
        expect(run.stderr).toContain('"event":"administrator_recovery_failed"')
        expect(run.stderr).toContain('"code":"23514"')
        // PostgreSQL adds the whole row to its error.
        for (const secret of [email, 'Fixture Member', '$2b$', NEW_PASSWORD]) {
          expect(run.stderr).not.toContain(secret)
        }
      } finally {
        await deployments.db.query('ALTER TABLE users DROP CONSTRAINT fixture_refuses')
      }
      expect(await userRow(id)).toMatchObject({ is_administrator: false })
    })

    it('ends with 4 when the answer to COMMIT is lost, and the same call finds out', async () => {
      const { id, email } = await member()
      const fault = await createPostgresFatalCommitReplyInjector(databaseUrl())
      try {
        const running = command(call(email), {
          env: { CONTROL_API_PG_CONNECTION_STRING: fault.connectionString },
        })
        // Or the command ends before, and the code below says so.
        await Promise.race([fault.commitAckWithheld, running])
        await adminPool.query('SELECT pg_terminate_backend($1)', [fault.backendPid])
        const run = await running
        expect(run.code).toBe(4)
        expect(resultOf(run)).toEqual({ outcome: 'unknown' })
        expect(run.stderr).toContain('"event":"administrator_recovery_unknown"')
        const changes = run.stderr
          .split('\n')
          .filter(line => line.includes('"event":"account_authority_changed"'))
          .map(line => JSON.parse(line) as Row)
        expect(changes).toMatchObject([
          { action: 'recovery', outcome: 'unknown', userId: id, actorKind: 'deployment_operator' },
        ])
        expect(run.stderr).not.toContain(email)
      } finally {
        await fault.close()
      }
      const again = await command(call(email))
      expect(again.code).toBe(0)
      expect(resultOf(again)).toMatchObject({ outcome: 'already', userId: id })
    }, 60_000)
  })
})

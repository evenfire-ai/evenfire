import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import express from 'express'
import { randomUUID } from 'node:crypto'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import { config } from '../src/config.js'
import { __resetMemberRegistrationEnrollmentForTests as forgetFailures } from '../src/services/memberRegistrationEnrollment.js'
import {
  type Administrator,
  type Answer,
  type DesignationDeployments,
  type Row,
  createDesignationDeployments,
} from './helpers/designationDeployment.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import './realPostgres.requirement.js'

// The mails that an administrator asks for, sent by the hosted service. A deployment
// without a credential fetches one before its first mail, and that takes its time.
// Whoever is demoted meanwhile sends nothing any more.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEMOTE = 'UPDATE users SET is_administrator = false WHERE id = $1'
const MOVE = 'UPDATE users SET email = $2 WHERE id = $1'

const STALE = { status: 401, body: expect.objectContaining({ error: 'admin_proof_stale' }) as Row }
const CHANGED = { status: 409, body: { error: 'target_changed' } }

/** Stands for the hosted service, which gives out credentials and sends every mail. */
async function createHostedService() {
  const credentialsFor: string[] = []
  const mails: { path: string; body: Row }[] = []
  let meanwhile: (() => Promise<unknown>) | undefined

  const app = express()
  app.use(express.json())
  app.post('/public/tenants', async (req, res) => {
    credentialsFor.push((req.body as { domain: string }).domain)
    await meanwhile?.()
    res.json({ tenantId: 'fixture-tenant', kid: 'fixture-kid', secret: `fixture-${randomUUID()}` })
  })
  app.post('/api/v1/*', (req, res) => {
    mails.push({ path: req.path.replace('/api/v1', ''), body: req.body as Row })
    res.json({ sent: true, registered: true })
  })
  const server: Server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    baseUrl: `http://127.0.0.1:${port}/api/v1`,
    credentialsFor,
    mails,
    /** What happens while the service makes a credential. */
    during(work: typeof meanwhile) {
      meanwhile = work
    },
    reset() {
      credentialsFor.length = 0
      mails.length = 0
      meanwhile = undefined
    },
    close: () =>
      new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

type Request = { path: string; body?: object }
type Mail = { prepare: () => Promise<Request>; status: number; path: string }

describeRealPostgres('a mail that an administrator sends with the hosted service', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let d: DesignationDeployments
  let service: Awaited<ReturnType<typeof createHostedService>>
  let by: Administrator
  const configured = {
    memberRegistrationMode: config.memberRegistrationMode,
    memberRegistrationExternalHubBaseUrl: config.memberRegistrationExternalHubBaseUrl,
    controlUiBaseUrl: config.controlUiBaseUrl,
    desktopProfileUiBaseUrl: config.desktopProfileUiBaseUrl,
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    d = await createDesignationDeployments(databases, 'hosted_mails')
    service = await createHostedService()
    Object.assign(config, {
      memberRegistrationMode: 'hosted',
      memberRegistrationExternalHubBaseUrl: service.baseUrl,
      controlUiBaseUrl: 'https://control.example.test',
      desktopProfileUiBaseUrl: 'https://profile.example.test',
    })
  }, 180_000)

  afterAll(async () => {
    try {
      Object.assign(config, configured)
      await service?.close()
      await d?.close()
      await databases?.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(async () => {
    await d.use('unified')
    by = await d.administrator()
    await d.db.query('DELETE FROM member_registration_credentials')
    forgetFailures()
    service.reset()
  })

  afterEach(() => forgetFailures())

  // ── The mails ───────────────────────────────────────────────────────────────

  const address = () => `fixture-${randomUUID()}@example.test`
  const team = () => d.fixture().seedTeam('team')
  const pending = (teamId: string | null) =>
    d.fixture().invite(address(), { purpose: 'member_invitation', teamId })

  /** Somebody who accepted an invitation and has no password yet. */
  async function withoutPassword(): Promise<string> {
    const email = address()
    const id = await d.member(email)
    await d.fixture().invite(email, {
      purpose: 'member_invitation',
      status: 'accepted',
      acceptedUserId: id,
    })
    return id
  }
  const passwordSetup = (id: string) => ({
    path: `/users/${id}/invitations/password-setup/resend`,
  })

  /** An administrator, and the request that sends them the mail to a new one. */
  async function onboarding() {
    const person = await d.administrator()
    const { id, generation: observedGeneration, email: observedEmail } = person
    return {
      person,
      request: {
        path: `/control-admins/${id}/onboarding-email`,
        body: { observedGeneration, observedEmail },
      },
    }
  }

  const MEMBER_INVITATION = '/invitations-flow/invitations'
  const MAILS: Record<string, Mail> = {
    'the mail to a new administrator': {
      prepare: async () => (await onboarding()).request,
      status: 200,
      path: '/control-admin-onboardings/onboardings',
    },
    'the invitation of an administrator': {
      prepare: async () => ({
        path: '/control-admin-invitations',
        body: { email: address(), expected: 'new_account' },
      }),
      status: 201,
      path: '/control-admin-invitations/invitations',
    },
    'the confirmation of an address': {
      prepare: async () => ({ path: '/settings/email-change', body: { email: address() } }),
      status: 202,
      path: '/control-admin-email-confirmations/confirmations',
    },
    'the invitation of a member': {
      prepare: async () => ({ path: '/invitations', body: { name: 'Fixture', email: address() } }),
      status: 200,
      path: MEMBER_INVITATION,
    },
    'the invitation into a team': {
      prepare: async () => ({
        path: `/teams/${await team()}/invitations`,
        body: { name: 'Fixture', email: address(), role: 'member' },
      }),
      status: 200,
      path: MEMBER_INVITATION,
    },
    'the invitation of a member once more': {
      prepare: async () => ({ path: `/invitations/${await pending(null)}/resend` }),
      status: 200,
      path: MEMBER_INVITATION,
    },
    'the invitation into a team once more': {
      prepare: async () => {
        const teamId = await team()
        return { path: `/teams/${teamId}/invitations/${await pending(teamId)}/resend` }
      },
      status: 200,
      path: MEMBER_INVITATION,
    },
    'the mail to set a password': {
      prepare: async () => passwordSetup(await withoutPassword()),
      status: 200,
      path: MEMBER_INVITATION,
    },
    'the mail to set the password of an administrator': {
      prepare: async () => passwordSetup((await d.administrator(await withoutPassword())).id),
      status: 200,
      path: MEMBER_INVITATION,
    },
  }
  const each = it.each(Object.entries(MAILS))

  const ask = (who: { token: string }, { path, body }: Request): Promise<Answer> =>
    d.send(who, 'post', path, body, { key: randomUUID() })

  // ── Sending ─────────────────────────────────────────────────────────────────

  each('%s goes out once the credential is there', async (_name, { prepare, status, path }) => {
    const answer = await ask(by, await prepare())
    expect(answer.status).toBe(status)
    expect(service.credentialsFor).toHaveLength(1)
    expect(service.mails.map(mail => mail.path)).toEqual([path])
  })

  each('%s is not sent for somebody who is demoted meanwhile', async (_name, { prepare }) => {
    const request = await prepare()
    service.during(() => d.db.query(DEMOTE, [by.id]))
    expect(await ask(by, request)).toEqual(STALE)
    expect(service.credentialsFor).toHaveLength(1)
    expect(service.mails).toEqual([])
  })

  it.each<[string, (id: string) => Promise<unknown>]>([
    ['the person is demoted', id => d.db.query(DEMOTE, [id])],
    ['they get another address', id => d.db.query(MOVE, [id, address()])],
    [
      'their address gets capitals',
      id => d.db.query(`UPDATE users SET email = upper(email) WHERE id = $1`, [id]),
    ],
  ])('the mail to a new administrator is not sent when %s meanwhile', async (_what, change) => {
    const { person, request } = await onboarding()
    service.during(() => change(person.id))
    expect(await ask(by, request)).toEqual(CHANGED)
    expect(service.credentialsFor).toHaveLength(1)
    expect(service.mails).toEqual([])
  })

  it('what was stored for a mail that is not sent cannot be used', async () => {
    service.during(() => d.db.query(DEMOTE, [by.id]))
    const [invited, moved] = [address(), address()]
    await ask(by, {
      path: '/control-admin-invitations',
      body: { email: invited, expected: 'new_account' },
    })
    const invitations = await d.rowsOf('control_admin_invitations', 'email = $1', [invited])
    expect(invitations).toMatchObject([{ status: 'revoked' }])

    await d.db.query('DELETE FROM member_registration_credentials')
    by = await d.administrator()
    await ask(by, { path: '/settings/email-change', body: { email: moved } })
    const changes = await d.rowsOf('control_admin_email_change_requests', 'subject_user_id = $1', [
      by.id,
    ])
    expect(changes).toMatchObject([{ status: 'revoked' }])
  })
})

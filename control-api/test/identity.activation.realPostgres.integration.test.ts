import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { resolveAuthzContext } from '../../gfs-controller/src/authz/subjectResolver.js'
import { completeControlAdminPasswordResetRequest } from '../src/services/adminAuthService.js'
import { createUserSession } from '../src/services/auth/userSessionService.js'
import { setInvitationPasswordForEmail } from '../src/services/directory/memberPassword.js'
import { acceptInvitationForEmail } from '../src/services/directory/membership.js'
import { gfsDesktopOperatorLinkService } from '../src/services/gfsDesktopOperatorLinkService.js'
import { digestOfEvidence } from '../src/services/identity/activationEvidence.js'
import { readLocalReadiness } from '../src/services/identityMigration/manifest.js'
import { classifyAll } from '../src/services/identityMigration/planStore.js'
import {
  REGISTRY_EVIDENCE_TEMPLATE_DIGEST,
  type RegistryAccount,
  type RegistryObservation,
} from '../src/services/identityMigration/registryEvidence.js'
import { sha256 } from '../src/services/identityMigration/shared.js'
import { signAdminToken } from '../src/utils/auth/adminAuthToken.js'
import { stableStringify } from '../src/utils/stableStringify.js'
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
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

describeRealPostgres('the switch to member accounts', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let perTest: MigrationDatabases
  let here: ActivationDeployments
  let log: PinoOutputCapture

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    here = await createActivationDeployments(adminPool, databases, 'activation')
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

  const userRow = async (id: string) => (await here.rowsOf('users', 'id = $1', [id]))[0]!
  const changesInTheLog = () =>
    log.records().filter(({ event }) => event === 'account_authority_changed')

  async function team(...members: string[]): Promise<string> {
    const { rows } = await here.db.query(
      `INSERT INTO teams (name) VALUES ('Fixture team') RETURNING id::text AS id`
    )
    const { id } = rows[0] as { id: string }
    for (const userId of members) {
      await here.db.query(
        `INSERT INTO team_members (team_id, user_id, role) VALUES ($1, $2, 'member')`,
        [id, userId]
      )
    }
    return id
  }

  // ── People ──────────────────────────────────────────────────────────────────

  describe('people', () => {
    it('matched administrators keep their user id, password, teams and Desktop access', async () => {
      let session = ''
      const people = await here.prepare(async ({ matched }) => {
        await team(matched.userId)
        await here.db.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, 'mine')`, [
          matched.userId,
        ])
        session = (
          await createUserSession({
            userId: matched.userId,
            email: matched.email,
            authenticationMethods: ['oidc'],
          })
        ).token
      })
      const { userId } = people.matched
      const kept = async () => ({
        teams: await here.rowsOf('team_members', 'user_id = $1', [userId]),
        agents: await here.rowsOf('user_agents', 'user_id = $1', [userId]),
        sessions: await here.rowsOf('external_user_sessions', 'user_id = $1', [userId]),
      })
      const [before, row] = [await kept(), await userRow(userId)]
      expect(before).toMatchObject({ teams: [{}], agents: [{}], sessions: [{}] })

      await here.switched()

      expect(await kept()).toEqual(before)
      expect(await userRow(userId)).toEqual({
        ...row,
        is_administrator: true,
        admin_authority_generation: expect.any(Number) as unknown,
        updated_at: expect.any(String) as unknown,
      })
      expect((await here.asMember(session)).status).toBe(200)
      // The password of the member account is the one that counts now.
      expect((await here.signIn(people.matched.email, MEMBER_PASSWORD)).status).toBe(200)
      expect((await here.signIn(people.matched.email, PASSWORD)).status).toBe(401)
    })

    it('an administrator without an account gets the reserved id and can sign in with their old password', async () => {
      const { single } = await here.prepare(async ({ matched }) => team(matched.userId))
      const receipt = await here.switched()

      const hash = (await here.rowsOf('control_admin_users', 'id = $1', [single.id]))[0]!
        .password_hash
      expect(await userRow(single.userId)).toMatchObject({
        email: single.email,
        name: single.username,
        password_hash: hash,
        password_set_at: expect.any(String) as unknown,
        is_administrator: true,
        lifecycle_state: 'active',
      })
      expect(await here.rowsOf('profiles', 'user_id = $1', [single.userId])).toMatchObject([
        { display_name: single.username },
      ])
      expect(await here.rowsOf('user_agents', 'user_id = $1', [single.userId])).toMatchObject([
        { agent_name: 'open-agent' },
      ])
      expect(await here.rowsOf('user_contexts', 'user_id = $1', [single.userId])).toMatchObject([
        { context_id: 'open-context' },
      ])
      expect(await here.rowsOf('team_members', 'user_id = $1', [single.userId])).toEqual([])

      const answer = await here.signIn(single.email, PASSWORD)
      expect(answer.status).toBe(200)
      const me = await here.send(here.sessionOf(answer), 'get', '/auth/me')
      expect(me.status).toBe(200)
      expect(JSON.stringify(me.body)).toContain(single.userId)
      expect(receipt).toMatchObject({ deploymentId: DEPLOYMENT, clearedMarks: 0 })
    })

    it('an address with capitals and spaces still leads to its account', async () => {
      const matchedEmail = ` ${here.newAddress('Fixture-Zanzibar')} `
      const { matched } = await here.prepare(undefined, { matchedEmail })
      await here.switched()
      expect((await userRow(matched.userId)).email).toBe(matchedEmail)
      expect((await here.signIn(matchedEmail.trim(), MEMBER_PASSWORD)).status).toBe(200)
      expect((await here.signIn(matchedEmail.toUpperCase(), MEMBER_PASSWORD)).status).toBe(200)
    })

    const JOURNAL = 'identity_migration_journal'
    it.each<[string, (id: string, userId: string) => [string, unknown[]]]>([
      [
        'session of the old account',
        id => ['UPDATE control_admin_users SET session_version = 700 WHERE id = $1', [id]],
      ],
      [
        'generation of the member account',
        (_id, userId) => [
          'UPDATE users SET admin_authority_generation = 700 WHERE id = $1',
          [userId],
        ],
      ],
      [
        'session that was observed for a plan',
        id => [
          `UPDATE ${JOURNAL} SET detail = detail || '{"observedSessionVersion": 700}'
            WHERE legacy_admin_id = $1`,
          [id],
        ],
      ],
      [
        'generation that was observed for a plan',
        id => [
          `UPDATE ${JOURNAL} SET detail = detail || '{"targetAdminGeneration": "700"}'
            WHERE legacy_admin_id = $1`,
          [id],
        ],
      ],
      [
        'session that has worked on the preparation',
        id => [
          `UPDATE ${JOURNAL} SET actor_control_admin_id = $1, actor_session_version = 700
            WHERE action = 'classify'`,
          [id],
        ],
      ],
    ])('every new generation is above every earlier one: %s', async (_name, change) => {
      const { matched } = await here.prepare(({ matched: { id, userId } }) => {
        // What the plan is made from has to be there before it.
        const [text, values] = change(id, userId)
        return text.includes(JOURNAL) ? Promise.resolve() : here.db.query(text, values)
      })
      const [text, values] = change(matched.id, matched.userId)
      if (text.includes(JOURNAL)) {
        expect((await here.db.query(text, values)).rowCount).toBeGreaterThan(0)
      }
      const receipt = await here.switched()
      expect((await userRow(matched.userId)).admin_authority_generation).toBe(701)
      expect(receipt.administrators).toContainEqual({
        legacyAdminId: matched.id,
        userId: matched.userId,
        branch: 'existing_user',
        generation: '701',
      })
    })

    it('a stray pre-set designation is cleared', async () => {
      let stray = ''
      await here.prepare(async () => {
        stray = (await here.member({ marked: true })).id
      })
      const before = await userRow(stray)
      const receipt = await here.switched()
      expect(await userRow(stray)).toEqual({
        ...before,
        is_administrator: false,
        admin_authority_generation: Number(before.admin_authority_generation) + 1,
        updated_at: expect.any(String) as unknown,
      })
      expect(receipt.clearedMarks).toBe(1)
      expect(changesInTheLog()).toContainEqual(
        expect.objectContaining({ action: 'demote', userId: stray })
      )
    })

    it('disabled administrators are not designated', async () => {
      const { matched, single, disabled } = await here.prepare(({ disabled: { email } }) =>
        here.member({ email })
      )
      const receipt = await here.switched()
      const administrators = await here.rowsOf('users', 'is_administrator')
      expect(administrators.map(({ id }) => id).sort()).toEqual(
        [matched.userId, single.userId].sort()
      )
      const mappings = await here.rowsOf('identity_admin_mappings')
      expect(mappings.map(row => row.legacy_admin_id)).not.toContain(disabled.id)
      expect(mappings).toHaveLength(2)
      expect((await here.signIn(disabled.email, PASSWORD)).status).toBe(401)
      expect((await here.signIn(disabled.email, MEMBER_PASSWORD)).status).not.toBe(200)
      expect(receipt.disabledOldAccounts).toBe(2)
    })

    it('a never-used bootstrap administrator still ends initialized', async () => {
      const [bootstrap] = await here.rowsOf('control_admin_users')
      expect(bootstrap).toMatchObject({ status: 'active' })
      const id = String(bootstrap!.id)
      // It has no address, and nobody can sign in with a member account without one.
      await here.db.query('UPDATE control_admin_users SET email = $2 WHERE id = $1', [
        id,
        here.newAddress(),
      ])
      await classifyAll(await here.proofOf(id), randomUUID())
      await here.attest(id)
      const receipt = await here.switched()
      expect(receipt.administrators).toMatchObject([{ legacyAdminId: id, branch: 'absent_user' }])
      expect(await here.rowsOf('identity_authority')).toMatchObject([
        { mode: 'canonical', setup_state: 'initialized', deployment_id: DEPLOYMENT },
      ])
    })

    it.each([
      ['keeps the id in the Registry of those whose account there is bound', false],
      ['has no id in the Registry after the installation was disconnected', true],
    ])('the mapping %s', async (_title, isDisconnected) => {
      const { matched, single } = await here.prepare()
      const deploymentId = randomUUID()
      const keyId = randomUUID()
      await here.db.query(
        `INSERT INTO registry_connection
           (deployment_id, key_id, public_key_pem, private_key_encrypted, requested_org_name,
            contact_email, status, created_at)
         VALUES ($1, $2, 'fixture', 'fixture', 'fixture', 'fixture', 'connected',
                 now() - interval '1 day')`,
        [deploymentId, keyId]
      )
      const account = (binding: RegistryAccount['binding']): RegistryAccount => ({
        binding,
        role: binding === 'bound' ? 'member' : null,
        tokens: [],
        keys: { count: 0, withoutExpiry: 0, lastExpiresAt: null },
        grants: 0,
      })
      const { planRevisions } = await here.inSnapshot(readLocalReadiness)
      const now = new Date().toISOString()
      const observation: RegistryObservation = {
        deploymentId,
        orgId: randomUUID(),
        status: 'approved',
        designatedSub: null,
        signingKeyIds: [keyId],
        capturedAt: now,
        subjects: Object.keys(planRevisions)
          .sort()
          .map(sub => ({
            sub,
            accounts:
              sub === matched.id
                ? [account('bound')]
                : sub === single.id
                  ? [account('adoptable')]
                  : [],
            accountsInOtherDeployments: 0,
          })),
      }
      await here.attest(single.id, {
        registry: {
          transcript: {
            ...observation,
            templateDigest: REGISTRY_EVIDENCE_TEMPLATE_DIGEST,
            contentDigest: sha256(stableStringify(observation)),
            accessReference: {
              cluster: 'fixture-cluster',
              database: 'registry',
              release: '1.2.3',
              auditReference: 'fixture reader, access log entry 42',
            },
            planRevisions,
          },
          corroboration: {
            source: 'self_hosted_status',
            deploymentId,
            status: 'approved',
            designatedSub: null,
            observedAt: now,
          },
          accessLogEntrySeen: true,
        },
      })
      if (isDisconnected) {
        await here.db.query('DELETE FROM registry_connection')
        await here.attest(single.id, { registry: { disconnected: 'Disconnected for the switch' } })
      }
      const evidence = await here.evidence()
      evidence.registry.status = isDisconnected ? 'not_applicable' : 'contained'
      await here.switched({ evidence })
      const mappings = await here.rowsOf('identity_admin_mappings')
      expect(
        Object.fromEntries(mappings.map(row => [row.legacy_admin_id, row.registry_subject]))
      ).toEqual({ [matched.id]: isDisconnected ? null : matched.id, [single.id]: null })
    })

    it('writes one statement for each person, one event and one line of the log', async () => {
      const { matched, single } = await here.prepare()
      const events = () => here.rowsOf('administrative_events')
      const before = new Set((await events()).map(({ event_id: id }) => id))
      const receipt = await here.switched()

      const writes = here.statements.filter(text => /\b(INTO|UPDATE) users\b/.test(text))
      // The one that clears marks, and one for each of the two.
      expect(writes).toHaveLength(3)
      expect(changesInTheLog()).toMatchObject(
        [matched, single]
          .sort((one, other) => (one.id < other.id ? -1 : 1))
          .map(({ userId }) => ({
            action: 'activation',
            userId,
            actorKind: 'deployment_operator',
            actorId: null,
          }))
      )
      const designations = (await events()).filter(
        row =>
          !before.has(row.event_id) &&
          (row.payload_metadata as Row).resource_class === 'administrator_designation'
      )
      expect(designations.map(row => row.target_user_id).sort()).toEqual(
        [matched.userId, single.userId].sort()
      )
      for (const row of designations) {
        expect(row).toMatchObject({
          action: 'permission_grant',
          operator_identity_namespace: 'deployment_operator',
          operator_user_id: null,
          operator_sub: null,
          payload_metadata: { status: 'promoted', detail_ref: 'activation' },
        })
        expect(JSON.stringify(row)).toContain(receipt.receiptId)
      }
    })
  })

  // ── Links and what was sent out ─────────────────────────────────────────────

  describe('links and pending things', () => {
    const linkRow = async (id: string) =>
      (await here.rowsOf('gfs_desktop_operator_links', 'id = $1', [id]))[0]!

    it('an eligible link is adopted and an ineligible one is revoked', async () => {
      const links = { own: '', other: '', disabled: '', earlier: '' }
      let stranger = ''
      const { matched, single } = await here.prepare(async people => {
        links.earlier = await here.operatorLink(people.matched.id, people.matched.userId, {
          ended: true,
        })
        links.own = await here.operatorLink(people.matched.id, people.matched.userId)
        links.disabled = await here.operatorLink(people.disabled.id, (await here.member()).id)
        stranger = (await here.member()).id
      })
      const [own, earlier] = [await linkRow(links.own), await linkRow(links.earlier)]
      const receipt = await here.switched({
        // The preparation is not ready with a link to somebody else, so it comes later.
        afterStep: async (step, db) => {
          if (step === 'checks') links.other = await here.operatorLink(single.id, stranger, { db })
        },
      })

      expect(receipt.links).toEqual({ adopted: 1, revoked: 2 })
      expect(await linkRow(links.own)).toEqual({
        ...own,
        canonical_admin_user_id: matched.userId,
        row_version: 2,
      })
      expect(await linkRow(links.earlier)).toEqual(earlier)
      for (const id of [links.other, links.disabled]) {
        expect(await linkRow(id)).toMatchObject({
          state: 'revoked',
          canonical_admin_user_id: null,
          revoked_by_type: 'deployment_operator',
          revoked_at: expect.any(String) as unknown,
          revocation_reason: expect.stringContaining(receipt.receiptId) as unknown,
          row_version: 2,
        })
      }
      expect(
        await here.rowsOf(
          'gfs_desktop_operator_links',
          `state = 'active' AND canonical_admin_user_id IS NULL`
        )
      ).toEqual([])
      const events = await here.rowsOf('administrative_events', `action = 'permission_revoke'`)
      const ended = [await linkRow(links.other), await linkRow(links.disabled)]
      expect(events.map(row => row.target_user_id).sort()).toEqual(
        ended.map(row => row.user_id).sort()
      )
      for (const row of events) {
        expect(row).toMatchObject({
          operator_identity_namespace: 'deployment_operator',
          payload_metadata: { resource_class: 'gfs_desktop_operator_link' },
        })
      }
    })

    it.each([
      ['has a link too', 1],
      ['has no link', 0],
    ])(
      'a link that names a member before the switch gives nobody their rights, when that member %s',
      async (_name, adopted) => {
        let early = ''
        let stranger = ''
        const { matched } = await here.prepare(async people => {
          if (adopted) await here.operatorLink(people.matched.id, people.matched.userId)
          stranger = (await here.member()).id
          early = await here.operatorLink(people.disabled.id, stranger)
          await here.db.query(
            'UPDATE gfs_desktop_operator_links SET canonical_admin_user_id = $2 WHERE id = $1',
            [early, people.matched.userId]
          )
        })
        const receipt = await here.switched()

        expect(await gfsDesktopOperatorLinkService.resolveActiveMemberLink(stranger)).toBeNull()
        expect(await linkRow(early)).toMatchObject({
          state: 'revoked',
          revoked_by_type: 'deployment_operator',
          revocation_reason: expect.stringContaining(receipt.receiptId) as unknown,
        })
        expect(receipt.links).toEqual({ adopted, revoked: 1 })
        const events = await here.rowsOf('administrative_events', `action = 'permission_revoke'`)
        expect(events.map(row => row.target_user_id)).toEqual([stranger])
        const own = await gfsDesktopOperatorLinkService.resolveActiveMemberLink(matched.userId)
        expect(own?.canonicalAdminUserId).toBe(adopted ? matched.userId : undefined)
      }
    )

    it('a link of an administrator to themselves ends too when it named a member before', async () => {
      let own = ''
      const { matched } = await here.prepare(async people => {
        own = await here.operatorLink(people.matched.id, people.matched.userId)
        await here.db.query(
          'UPDATE gfs_desktop_operator_links SET canonical_admin_user_id = $2 WHERE id = $1',
          [own, (await here.member()).id]
        )
      })
      expect((await here.switched()).links).toEqual({ adopted: 0, revoked: 1 })
      expect(await linkRow(own)).toMatchObject({ state: 'revoked' })
      expect(await gfsDesktopOperatorLinkService.resolveActiveMemberLink(matched.userId)).toBeNull()
    })

    it('legacy invitations, resets and email confirmations are refused afterwards', async () => {
      const invited = here.newAddress()
      let ids: Record<string, string> = {}
      const { single, matched } = await here.prepare(async people => {
        ids = await here.sentOut(people, invited)
      })
      const receipt = await here.switched()

      expect(receipt.revoked).toEqual({
        administratorInvitations: 2,
        desktopInvitations: 1,
        administratorResets: 1,
        addressChanges: 1,
        memberResets: 1,
      })
      const statuses = await here.db.query(
        `SELECT id::text AS id, status FROM control_admin_invitations
         UNION ALL SELECT id::text, status FROM control_admin_password_reset_requests
         UNION ALL SELECT id::text, status FROM control_admin_email_change_requests
         UNION ALL SELECT id::text, status FROM invitations`
      )
      expect(statuses.rows).toHaveLength(6)
      expect(statuses.rows).toEqual(
        expect.arrayContaining(Object.values(ids).map(id => ({ id, status: 'revoked' })))
      )

      const passwordHash = here.hashes.old
      await expect(
        completeControlAdminPasswordResetRequest({
          requestId: ids.reset!,
          email: single.email,
          passwordHash,
        })
      ).resolves.toEqual({ error: 'not_found' })
      expect(
        await setInvitationPasswordForEmail(matched.email, ids.memberReset!, PASSWORD)
      ).toHaveProperty('error')
      expect(await acceptInvitationForEmail([], invited, '', ids.desktop!)).toHaveProperty('error')
      expect((await here.signIn(matched.email, MEMBER_PASSWORD)).status).toBe(200)
    })

    it('ordinary enrollment still completes', async () => {
      const email = here.newAddress()
      let invitation = ''
      let teamId = ''
      await here.prepare(async () => {
        teamId = await team()
        const { rows } = await here.db.query(
          `INSERT INTO invitations (team_id, email, role) VALUES ($1, $2, 'member')
           RETURNING id::text AS id`,
          [teamId, email]
        )
        invitation = (rows[0] as { id: string }).id
        await here.db.query(
          `INSERT INTO invitation_teams (invitation_id, team_id, role) VALUES ($1, $2, 'member')`,
          [invitation, teamId]
        )
      })
      await here.switched()
      const accepted = await acceptInvitationForEmail([], email, '', invitation)
      expect(accepted).not.toHaveProperty('error')
      const [user] = await here.rowsOf('users', 'email = $1', [email])
      expect(user).toMatchObject({ is_administrator: false })
      expect(await here.rowsOf('team_members', 'team_id = $1', [teamId])).toMatchObject([
        { user_id: user!.id, status: 'active' },
      ])
    })
  })

  // ── Afterwards ──────────────────────────────────────────────────────────────

  describe('afterwards', () => {
    it('the record, the receipt and the rules are there together', async () => {
      const { matched, single } = await here.prepare()
      const evidence = await here.evidence()
      const receipt = await here.switched({ evidence })
      const [record] = await here.rowsOf('identity_authority')
      expect(record).toMatchObject({
        mode: 'canonical',
        setup_state: 'initialized',
        deployment_id: DEPLOYMENT,
        activation_receipt: receipt,
        setup_receipt: null,
      })
      expect(new Date(String(record!.sessions_valid_after)).toISOString()).toBe(receipt.activatedAt)
      expect(receipt).toEqual({
        receiptId: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
        deploymentId: DEPLOYMENT,
        activatedAt: expect.any(String) as unknown,
        administrators: expect.arrayContaining([
          expect.objectContaining({ userId: matched.userId }),
          expect.objectContaining({ userId: single.userId }),
        ]) as unknown,
        clearedMarks: 0,
        disabledOldAccounts: 2,
        links: { adopted: 0, revoked: 0 },
        revoked: {
          administratorInvitations: 0,
          desktopInvitations: 0,
          administratorResets: 0,
          addressChanges: 0,
          memberResets: 0,
        },
        evidence: {
          digest: digestOfEvidence(evidence),
          manifestDigest: evidence.manifest.digest,
          attestationId: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
          registry: {
            status: 'not_applicable',
            evidenceDigest: 'b'.repeat(64),
            approvedBy: 'Fixture Owner',
          },
          handover: { status: 'not_applicable', reference: 'fixture ticket 42' },
          openChannelAgentsDigest: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
          reviewedAddresses: null,
        },
      })
      const written = JSON.stringify(receipt)
      for (const person of [matched, single]) {
        expect(written).not.toContain(person.email)
        expect(written).not.toContain(person.username)
      }
      expect(written).not.toMatch(/@|\$2[ab]\$/)
    })

    it('sessions and file tokens of old administrators end', async () => {
      const files = (sub: string, authGeneration: number) =>
        resolveAuthzContext(
          here.db as never,
          {
            sub,
            drive: 'fixture',
            principalType: 'control-admin',
            authGeneration,
          } as never
        )
      const { matched, single } = await here.prepare()
      const token = signAdminToken(single.id, 'admin', 4)
      expect((await here.send(token, 'get', '/auth/me')).status).toBe(200)
      expect(await files(matched.id, 4)).toMatchObject({ isOperator: true })

      await here.switched()
      expect((await here.send(token, 'get', '/auth/me')).status).toBe(401)
      for (const version of [4, 5]) {
        await expect(files(matched.id, version)).rejects.toMatchObject({ code: 'subject_denied' })
      }
      // Their status refuses them already. The version does it a second time.
      expect(
        await here.rowsOf('control_admin_users', 'id = ANY ($1::uuid[])', [[matched.id, single.id]])
      ).toMatchObject([
        { status: 'disabled', session_version: 5 },
        { status: 'disabled', session_version: 5 },
      ])
    })

    it('no old account is active for the address of an administrator', async () => {
      const { matched, single } = await here.prepare()
      // An image from before the switch lets nobody in without one.
      const active = `SELECT id FROM control_admin_users WHERE lower(email) = lower($1) AND status = 'active'`
      expect((await here.db.query(active, [single.email])).rows).toHaveLength(1)
      await here.switched()
      for (const { email } of [matched, single]) {
        expect((await here.db.query(active, [email])).rows).toEqual([])
      }
    })

    it('the database refuses what old accounts need to come back', async () => {
      const { single } = await here.prepare()
      await here.switched()
      const refused = async (text: string, values: unknown[] = []) => {
        for (const kind of ['owner', 'serving'] as const) {
          const error = await here
            .poolAs(kind)
            .query(text, values)
            .catch((caught: unknown) => caught)
          expect(error, `${kind}: ${text}`).toBeInstanceOf(Error)
          expect((error as { code?: string }).code, `${kind}: ${text}`).toMatch(
            /^(23514|42501|P0001|55000)$/
          )
        }
      }
      const { changed } = await here.changesOf(async () => {
        await refused(
          `INSERT INTO control_admin_users (username, email, password_hash) VALUES ('fixture', $1, 'fixture')`,
          [here.newAddress()]
        )
        await refused(`UPDATE control_admin_users SET status = 'active' WHERE id = $1`, [single.id])
        // As the first setup of an old image makes its account.
        await refused(
          `INSERT INTO control_admin_users (username, email, password_hash, status)
           VALUES ('admin', $1, 'fixture', 'active') ON CONFLICT DO NOTHING`,
          [here.newAddress()]
        )
      })
      expect(changed).toEqual([])
    })
  })

  // ── Again ───────────────────────────────────────────────────────────────────

  describe('a second time', () => {
    it('running it twice changes nothing', async () => {
      await here.prepare()
      const evidence = await here.evidence()
      const receipt = await here.switched({ evidence })
      const { changed, result } = await here.changesOf(() => here.activate({ evidence }))
      expect(result).toEqual({ outcome: 'already', receipt })
      expect(changed).toEqual([])
    })

    it('the answer to the same evidence stays when it is old and somebody is connected', async () => {
      await here.prepare()
      const evidence = await here.evidence()
      const receipt = await here.switched({ evidence })
      await here.db.query(`UPDATE users SET name = 'Fixture' WHERE is_administrator`)
      expect(await here.activate({ evidence, connected: true })).toEqual({
        outcome: 'already',
        receipt,
      })
    })

    it('other evidence is refused and gets the receipt that there is', async () => {
      await here.prepare()
      const evidence = await here.evidence()
      const { receiptId } = await here.switched({ evidence })
      const other = { ...evidence, handover: { ...evidence.handover, reference: 'other ticket' } }
      const { changed, result } = await here.changesOf(() => here.activate({ evidence: other }))
      expect(result).toMatchObject({
        outcome: 'refused',
        reasons: [{ code: 'already_activated', receiptId }],
      })
      expect(changed).toEqual([])
    })

    it('an installation that began with member accounts is refused', async () => {
      await here.prepare()
      const evidence = await here.evidence()
      await here.db.query(
        `UPDATE identity_authority
            SET mode = 'canonical', deployment_id = $1, setup_receipt = '{"receiptId": "fixture"}'`,
        [DEPLOYMENT]
      )
      const { changed, result } = await here.changesOf(() => here.activate({ evidence }))
      expect(result).toMatchObject({
        outcome: 'refused',
        reasons: [{ code: 'installed_unified' }],
      })
      expect(changed).toEqual([])
    })
  })
})

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client, Pool } from 'pg'
import { config } from '../src/config.js'
import type { DbClient, DbTransactionClient } from '../src/db.js'
import { IDENTITY_POPULATION_LOCK_CLASS } from '../src/services/advisoryLockClasses.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import {
  type ActivationResult,
  type ActivationStep,
  TABLE_LOCKS,
  activateUnifiedIdentity,
} from '../src/services/identity/activation.js'
import type { ActivationReason } from '../src/services/identity/activationChecks.js'
import type { ActivationEvidence } from '../src/services/identity/activationEvidence.js'
import { IdentityBusyError, lockPrincipals } from '../src/services/identity/principalLocks.js'
import { readManifest } from '../src/services/identityMigration/manifest.js'
import {
  type ActivationDeployments,
  MEMBER_PASSWORD,
  PASSWORD,
  createActivationDeployments,
} from './helpers/activationDeployment.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import { type PinoOutputCapture, capturePinoOutput } from './helpers/pinoOutputCapture.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const MINUTE = 60_000

/** Somebody waits for `promise` until somebody else calls `resolve`. */
function signal() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

describeRealPostgres('the switch to member accounts is not made', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let perTest: MigrationDatabases
  let here: ActivationDeployments
  let log: PinoOutputCapture
  const configured = {
    registryConnectionMode: config.registryConnectionMode,
    registryAuthEnabled: config.registryAuthEnabled,
    registryVoucherPrivateKey: config.registryVoucherPrivateKey,
    registryVoucherKid: config.registryVoucherKid,
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    here = await createActivationDeployments(adminPool, databases, 'refusals')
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
    Object.assign(config, configured)
    const written = log.lines.join('\n').toLowerCase()
    log.restore()
    await here.quiet()
    await perTest.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
    for (const secret of [PASSWORD, MEMBER_PASSWORD, 'zanzibar', 'quagga', '$2b$', '$2a$']) {
      expect(written).not.toContain(secret.toLowerCase())
    }
  }, 30_000)

  type Call = Parameters<ActivationDeployments['activate']>[0]

  /** Runs it as it is, and expects that nothing in the database is different. */
  async function refusal(
    call: Call = {}
  ): Promise<Extract<ActivationResult, { outcome: 'refused' }>> {
    const evidence = call && 'evidence' in call ? call.evidence : await here.evidence()
    const { changed, result } = await here.changesOf(() => here.activate({ ...call, evidence }))
    expect(changed).toEqual([])
    if (result.outcome !== 'refused') throw new Error(`it was ${result.outcome}`)
    expect(JSON.stringify(result).toLowerCase()).not.toMatch(/zanzibar|quagga|\$2[ab]\$/)
    return result
  }

  /** The same reasons for a dry run and for a real one. */
  async function refusedWith(reasons: ActivationReason[], call: Call = {}): Promise<void> {
    const evidence = call && 'evidence' in call ? call.evidence : await here.evidence()
    for (const dryRun of [true, false]) {
      expect(await refusal({ ...call, evidence, dryRun })).toMatchObject({
        reasons,
        trial: 'not_run',
      })
    }
  }

  const changedEvidence = async (change: (evidence: ActivationEvidence) => void) => {
    const evidence = await here.evidence()
    change(evidence)
    return evidence
  }

  /** A connection of somebody else, which ends when `work` does. */
  async function withConnection<T>(work: (client: Client) => Promise<T>, url = here.url()) {
    const client = new Client({ connectionString: url, application_name: 'fixture-other' })
    await client.connect()
    try {
      return await work(client)
    } finally {
      await client.end()
    }
  }

  // ── The evidence and the installation ───────────────────────────────────────

  describe('because of the evidence', () => {
    it('when a field is unknown', async () => {
      await here.prepare()
      const evidence = { ...(await here.evidence()), note: 'fixture' }
      await refusedWith([{ code: 'evidence_invalid', field: 'unknown field' }], { evidence })
    })

    it('when it is of another installation than the call', async () => {
      await here.prepare()
      const evidence = await changedEvidence(one => {
        one.deploymentId = 'other-deployment'
      })
      await refusedWith([{ code: 'deployment_mismatch', field: 'evidence' }], { evidence })
    })

    it.each<[string, number, (evidence: ActivationEvidence, time: string) => void]>([
      ['openChannelAgents.readAt', 16, (one, time) => (one.openChannelAgents.readAt = time)],
      ['registry.observedAt', 16, (one, time) => (one.registry.observedAt = time)],
      ['handover.observedAt', 16, (one, time) => (one.handover.observedAt = time)],
      ['handover.observedAt', -2, (one, time) => (one.handover.observedAt = time)],
    ])('when %s is %i minutes old', async (field, minutes, set) => {
      await here.prepare()
      const evidence = await changedEvidence(one =>
        set(one, new Date(Date.parse(one.handover.observedAt) - minutes * MINUTE).toISOString())
      )
      await refusedWith([{ code: 'evidence_stale', fields: [field] }], { evidence })
    })

    it('when the attestation is older than 15 minutes', async () => {
      await here.prepare()
      await here.db.query(
        `UPDATE identity_migration_journal SET recorded_at = recorded_at - interval '16 minutes'
          WHERE action = 'attest'`
      )
      await refusedWith([
        {
          code: 'manifest_not_ready',
          blockers: [{ legacyAdminId: null, code: 'NO_CURRENT_ATTESTATION' }],
        },
      ])
    })

    it('a source change after the manifest refuses', async () => {
      const { single } = await here.prepare()
      const evidence = await here.evidence()
      await here.db.query(
        'UPDATE control_admin_users SET session_version = session_version + 1 WHERE id = $1',
        [single.id]
      )
      expect((await refusal({ evidence })).reasons).toContainEqual({ code: 'manifest_changed' })
    })

    it('an approved list that differs by one person refuses', async () => {
      const { matched, single } = await here.prepare()
      const without = await changedEvidence(({ manifest }) => {
        manifest.approved = manifest.approved.filter(one => one.legacyAdminId !== single.id)
      })
      await refusedWith([{ code: 'approved_list_differs', missing: [single.id], unexpected: [] }], {
        evidence: without,
      })
      const other = await changedEvidence(({ manifest }) => {
        manifest.approved.find(one => one.legacyAdminId === matched.id)!.userId = single.userId
      })
      await refusedWith(
        [{ code: 'approved_list_differs', missing: [matched.id], unexpected: [matched.id] }],
        { evidence: other }
      )
      const twice = await changedEvidence(({ manifest }) => {
        manifest.approved.push(manifest.approved[0]!)
      })
      await refusedWith([{ code: 'approved_list_differs', missing: [], unexpected: [] }], {
        evidence: twice,
      })
    })

    it('when an old administrator would keep access to the Registry for a while', async () => {
      await here.prepare()
      const evidence = await changedEvidence(({ registry }) => {
        registry.status = 'accepted_window'
      })
      await refusedWith([{ code: 'registry_window_not_decided' }], { evidence })
    })

    it('and says to disconnect from the Registry first and to connect again afterwards', async () => {
      await here.prepare()
      const kept = await changedEvidence(({ registry }) => {
        registry.status = 'accepted_window'
      })
      const said = () => log.lines.filter(line => line.includes('registry_in_the_way'))
      await refusal({ evidence: kept })
      expect(said()).toHaveLength(1)
      expect(said()[0]).toContain('"code":"registry_window_not_decided"')
      expect(said()[0]).toMatch(/Disconnect .* before the switch.* Connect it again after/)

      Object.assign(config, { registryConnectionMode: 'managed', registryAuthEnabled: true })
      await refusal({ evidence: await here.evidence() })
      expect(said()).toHaveLength(2)
      expect(said()[1]).toContain('"code":"registry_connected"')
    })

    it.each([
      ['never connected', { neverConnected: 'It was not registered anywhere' }],
      ['disconnected', { disconnected: 'Disconnected for the switch' }],
    ])('when it is connected after somebody attested that it was %s', async (_title, registry) => {
      const { single } = await here.prepare()
      await here.attest(single.id, { registry })
      const evidence = await here.evidence()
      await here.db.query(
        `INSERT INTO registry_connection
           (deployment_id, key_id, public_key_pem, private_key_encrypted, requested_org_name,
            contact_email, status)
         VALUES ('fixture', 'fixture', 'fixture', 'fixture', 'fixture', 'fixture', 'connected')`
      )
      expect((await refusal({ evidence })).reasons).toContainEqual({ code: 'registry_connected' })
    })

    it('not_applicable with a live Registry connection refuses: managed', async () => {
      await here.prepare()
      const evidence = await here.evidence()
      Object.assign(config, { registryConnectionMode: 'managed', registryAuthEnabled: true })
      expect((await refusal({ evidence })).reasons).toContainEqual({ code: 'registry_connected' })
      Object.assign(config, { registryAuthEnabled: false, registryVoucherKid: 'fixture-kid' })
      expect((await refusal({ evidence })).reasons).toContainEqual({ code: 'registry_connected' })
    })
  })

  describe('because of the installation', () => {
    it('when the release floor says something else', async () => {
      await here.prepare()
      const evidence = await here.evidence()
      await here.mountFloor({ identityAuthority: 'canonical', deploymentId: 'fixture-deployment' })
      await refusedWith([{ code: 'floor_says_canonical' }], { evidence })
      await here.mountFloor({ identityAuthority: '' })
      await refusedWith([{ code: 'floor_unreadable' }], { evidence })
      // As in a pod that was started without the volume.
      config.identityFloorDir = `${config.identityFloorDir}-missing`
      await refusedWith([{ code: 'floor_unreadable' }], { evidence })
    })

    it('when the record is of another one, or is gone', async () => {
      await here.prepare()
      const evidence = await here.evidence()
      await here.db.query(`UPDATE identity_authority SET deployment_id = 'other-deployment'`)
      await refusedWith([{ code: 'deployment_mismatch', field: 'record' }], { evidence })
      await here.db.query('DELETE FROM identity_authority')
      await refusedWith([{ code: 'record_missing' }], { evidence })
    })

    it('when the database is not the one of this release', async () => {
      await here.prepare()
      const evidence = await here.evidence()
      await here.db.query(
        'DELETE FROM schema_migrations WHERE version = (SELECT max(version) FROM schema_migrations)'
      )
      await refusedWith([{ code: 'schema_not_current' }], { evidence })
    })

    it('when a rule of member accounts is there already', async () => {
      await here.prepare()
      const evidence = await here.evidence()
      await here.db.query(
        'CREATE UNIQUE INDEX users_email_binding_key ON users (lower(btrim(email)))'
      )
      await refusedWith([{ code: 'unexpected_rules', rules: ['users_email_binding_key'] }], {
        evidence,
      })
    })

    it('when a password check has not ended', async () => {
      await here.prepare()
      await here.db.query(
        `INSERT INTO password_verification_work
           (singleton, operation_id, owner_instance, owner_host, owner_pid)
         VALUES (true, gen_random_uuid(), gen_random_uuid(), 'fixture', 1)`
      )
      await refusedWith([{ code: 'password_work_abandoned', rows: 1 }])
    })
  })

  // ── Who else is connected ───────────────────────────────────────────────────

  describe('because somebody is connected', () => {
    it('who could write, whatever they do', async () => {
      await here.prepare()
      const evidence = await here.evidence()
      await here.quiet()
      const before = await here.snapshot()
      await here.quiet()
      const user = decodeURIComponent(new URL(here.url()).username)
      await withConnection(async () => {
        for (const dryRun of [true, false]) {
          expect(await here.activate({ evidence, dryRun, connected: true })).toMatchObject({
            outcome: 'refused',
            trial: 'not_run',
            reasons: [
              {
                code: 'connections_open',
                connections: [{ role: user, applicationName: 'fixture-other', connections: 1 }],
              },
            ],
          })
        }
      })
      expect(await here.snapshot()).toEqual(before)
    })

    it('also when they come after the first look', async () => {
      await here.prepare()
      const late = new Client({ connectionString: here.url(), application_name: 'fixture-late' })
      here.beforeStatement('LOCK TABLE', () => late.connect())
      try {
        expect(await here.activate()).toMatchObject({
          outcome: 'refused',
          reasons: [
            { code: 'connections_open', connections: [{ applicationName: 'fixture-late' }] },
          ],
        })
      } finally {
        await late.end()
      }
      expect(await here.rowsOf('identity_authority')).toMatchObject([{ mode: 'legacy' }])
    })

    it('but not when the database says that their role cannot write', async () => {
      await here.prepare()
      const evidence = await here.evidence()
      const role = `${here.owner}_reader`
      const word = 'fixture'
      const url = new URL(here.url())
      Object.assign(url, { username: role, password: word })
      const outcomes: [string, string][] = []
      const rights: [string, string][] = [
        ['GRANT SELECT ON ALL TABLES IN SCHEMA public TO', 'may only read'],
        ['GRANT UPDATE (name) ON users TO', 'may write one column'],
        ['REVOKE UPDATE (name) ON users FROM', 'may only read again'],
        ['GRANT control_api_runtime TO', 'can become the role of the service'],
      ]
      await here.db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${word}'`)
      try {
        for (const [right, name] of rights) {
          await here.db.query(`${right} ${role}`)
          await here.quiet()
          await withConnection(async () => {
            const result = await here.activate({ evidence, dryRun: true, connected: true })
            outcomes.push([name, result.outcome])
          }, url.toString())
        }
      } finally {
        await here.db.query(`DROP OWNED BY ${role}`)
        await here.db.query(`DROP ROLE ${role}`)
      }
      expect(outcomes).toEqual([
        ['may only read', 'ready'],
        ['may write one column', 'refused'],
        ['may only read again', 'ready'],
        ['can become the role of the service', 'refused'],
      ])
    })
  })

  // ── Addresses ───────────────────────────────────────────────────────────────

  describe('because of an address', () => {
    /** Removes somebody whose row stays, because a sign-in provider knows them. */
    async function retire(id: string, controlAdminId: string) {
      await here.db.query(
        `INSERT INTO oidc_connections (id, issuer, client_id)
         VALUES ('fixture', 'https://issuer.example.test', 'fixture')`
      )
      await here.db.query(
        `INSERT INTO user_oidc_links (connection_id, issuer, subject, user_id)
         VALUES ('fixture', 'https://issuer.example.test', 'fixture', $1)`,
        [id]
      )
      const by = { kind: 'control_admin', controlAdminId } as const
      const { outcome } = await retireDesktopUser(by, id, 'fixture', randomUUID(), null)
      expect(outcome).toBe('retired')
    }

    it('two user emails that differ by case refuse with CANONICAL_EMAIL_COLLISION and list both ids', async () => {
      const ids: string[] = []
      await here.prepare(async ({ single }) => {
        const email = here.newAddress()
        ids.push(
          (await here.member({ email })).id,
          (await here.member({ email: ` ${email.toUpperCase()}` })).id
        )
        // A retired one counts as well, because the rule is for every row.
        await retire(ids[0]!, single.id)
      })
      await refusedWith([{ code: 'CANONICAL_EMAIL_COLLISION', accounts: [ids.sort()] }])
    })

    it('when an account of a new member has the address of an administrator', async () => {
      const { single } = await here.prepare()
      const evidence = await here.evidence()
      await here.member({ email: `${single.email} ` })
      const { reasons } = await refusal({ evidence })
      expect(reasons).toMatchObject([
        {
          code: 'manifest_not_ready',
          blockers: expect.arrayContaining([
            { legacyAdminId: single.id, code: 'SAME_PERSON_UNVERIFIED' },
          ]) as unknown,
        },
        { code: 'manifest_changed' },
        { code: 'approved_list_differs', unexpected: [single.id] },
        { code: 'addresses_not_reviewed' },
      ])
    })

    it('when an administrator could not sign in with it afterwards', async () => {
      const matchedEmail = here.newAddress('Fixture-ZANZIBÄR')
      const { matched } = await here.prepare(undefined, { matchedEmail })
      const evidence = await here.evidence()
      const person = { legacyAdminId: matched.id, userId: matched.userId }
      await refusedWith([{ code: 'administrator_address_unusable', ...person }], { evidence })
      expect((await refusal({ evidence })).addresses!.accounts).toEqual([
        {
          userId: matched.userId,
          remarks: expect.arrayContaining([
            'not_trimmed_lower_case',
            'letters_outside_ascii',
          ]) as unknown,
        },
      ])
    })

    it('but not for letters outside ASCII alone, which a password sign-in finds', async () => {
      const matchedEmail = here.newAddress('fixture-zanzibär')
      await here.prepare(undefined, { matchedEmail })
      expect(await here.evidence()).not.toHaveProperty('reviewedAddresses')
      await here.switched()
      expect((await here.signIn(matchedEmail, MEMBER_PASSWORD)).status).toBe(200)
    })

    it('but not when they can, although it is not in lower case', async () => {
      await here.prepare(undefined, { matchedEmail: here.newAddress('Fixture-Zanzibar') })
      expect(await here.activate({ dryRun: true })).toMatchObject({ outcome: 'ready' })
    })

    it('when nobody has looked at exactly the listed ones', async () => {
      let id = ''
      await here.prepare(async () => {
        id = (await here.member({ email: here.newAddress('Fixture-Zanzibar') })).id
      })
      const evidence = await here.evidence()
      const digest = evidence.reviewedAddresses!
      const reasons: ActivationReason[] = [{ code: 'addresses_not_reviewed', digest }]
      const { reviewedAddresses: _none, ...without } = evidence
      await refusedWith(reasons, { evidence: without })
      await refusedWith(reasons, { evidence: { ...evidence, reviewedAddresses: 'c'.repeat(64) } })
      expect(await here.activate({ evidence, dryRun: true })).toMatchObject({
        outcome: 'ready',
        addresses: { digest, accounts: [{ userId: id, remarks: ['not_trimmed_lower_case'] }] },
      })
      // One more account is another list.
      await here.member({ email: here.newAddress('Fixture-Zanzibar') })
      expect((await refusal({ evidence })).reasons).toMatchObject([
        { code: 'addresses_not_reviewed' },
      ])
    })

    it('when a listed account has another address since somebody looked, with the same remark', async () => {
      let id = ''
      await here.prepare(async () => {
        id = (await here.member({ email: here.newAddress('Fixture-Zanzibar') })).id
      })
      const evidence = await here.evidence()
      const email = here.newAddress('Fixture-Zanzibar')
      await here.db.query('UPDATE users SET email = $2 WHERE id = $1', [id, email])
      const { reasons, addresses } = await refusal({ evidence })
      expect(reasons).toMatchObject([{ code: 'addresses_not_reviewed' }])
      // The list itself says nothing about the address, not even its hash.
      expect(addresses!.accounts).toEqual([{ userId: id, remarks: ['not_trimmed_lower_case'] }])
    })
  })

  // ── The administrators ──────────────────────────────────────────────────────

  describe('because of an administrator', () => {
    it('an administrator whose member account has no password refuses the activation and is named', async () => {
      const { matched } = await here.prepare()
      const evidence = await here.evidence()
      await here.db.query('UPDATE users SET password_hash = NULL WHERE id = $1', [matched.userId])
      const { reasons } = await refusal({ evidence })
      const blockers = reasons.flatMap(one =>
        one.code === 'manifest_not_ready' ? one.blockers : []
      )
      expect(blockers).toContainEqual({
        legacyAdminId: matched.id,
        code: 'TARGET_CREDENTIAL_MISSING',
      })
    })

    it('who came after the preparation', async () => {
      await here.prepare()
      const evidence = await here.evidence()
      const { id } = await here.oldAdministrator()
      const { reasons } = await refusal({ evidence })
      expect(JSON.stringify(reasons)).toContain(id)
      expect(reasons.map(({ code }) => code)).toEqual(
        expect.arrayContaining(['manifest_not_ready', 'manifest_changed'])
      )
    })

    /** Changes something under the locks, which nobody but the switch itself could. */
    const after = (step: ActivationStep, text: string, values: () => unknown[]) => ({
      afterStep: async (at: ActivationStep, db: DbClient) => {
        if (at === step) await db.query(text, values())
      },
    })

    it('when the marks are not exactly the approved ones at the end', async () => {
      let stranger = ''
      const { matched } = await here.prepare(async () => {
        stranger = (await here.member()).id
      })
      expect(
        await refusal(
          after(
            'administrators',
            `UPDATE users SET is_administrator = (id = $1), admin_authority_generation = 900
              WHERE id IN ($1, $2)`,
            () => [stranger, matched.userId]
          )
        )
      ).toMatchObject({
        reasons: [
          { code: 'designated_set_differs', missing: [matched.userId], unexpected: [stranger] },
        ],
        trial: 'refused',
      })
    })

    it('when the rules of member accounts do not find one', async () => {
      const { matched } = await here.prepare()
      expect(
        await refusal(
          after('administrators', 'UPDATE users SET email = $2 WHERE id = $1', () => [
            matched.userId,
            'Fixture-ZANZIBÄR@example.test',
          ])
        )
      ).toMatchObject({
        reasons: [{ code: 'administrator_address_unusable', userId: matched.userId }],
        trial: 'refused',
      })
    })
  })

  // ── All of it at once ───────────────────────────────────────────────────────

  it('tells every reason at once, and that the database has not tried it', async () => {
    const ids: string[] = []
    await here.prepare(async () => {
      const email = here.newAddress()
      ids.push(
        (await here.member({ email })).id,
        (await here.member({ email: email.toUpperCase() })).id
      )
    })
    const evidence = await changedEvidence(one => {
      one.registry.status = 'accepted_window'
      one.handover.observedAt = '2026-01-01T00:00:00.000Z'
      delete one.reviewedAddresses
    })
    await here.db.query(
      `INSERT INTO password_verification_work
         (singleton, operation_id, owner_instance, owner_host, owner_pid)
       VALUES (true, gen_random_uuid(), gen_random_uuid(), 'fixture', 1)`
    )
    await refusedWith(
      [
        { code: 'evidence_stale', fields: ['handover.observedAt'] },
        { code: 'password_work_abandoned', rows: 1 },
        { code: 'registry_window_not_decided' },
        { code: 'CANONICAL_EMAIL_COLLISION', accounts: [ids.sort()] },
        { code: 'addresses_not_reviewed', digest: expect.any(String) as unknown as string },
      ],
      { evidence }
    )
  })

  it('--dry-run changes nothing', async () => {
    const { matched, single } = await here.prepare()
    const evidence = await here.evidence()
    const { changed, result } = await here.changesOf(() =>
      here.activate({ evidence, dryRun: true })
    )
    expect(changed).toEqual([])
    expect(result).toMatchObject({ outcome: 'ready', trial: 'passed' })
    // It went to the end, and the real one is still to be made.
    expect(here.statements.join('\n')).toMatch(/UPDATE identity_authority/)
    expect(log.records().filter(({ event }) => event === 'account_authority_changed')).toEqual([])
    expect((await here.signIn(single.email, PASSWORD)).status).toBe(200)
    expect(
      (await here.switched({ evidence })).administrators.map(one => one.userId).sort()
    ).toEqual([matched.userId, single.userId].sort())
  })

  it('--dry-run finds what the database checks only at the COMMIT', async () => {
    await here.prepare()
    await here.db.query(
      `CREATE FUNCTION fixture_refuse() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN RAISE EXCEPTION 'fixture: refused at the COMMIT'; END $$`
    )
    await here.db.query(
      `CREATE CONSTRAINT TRIGGER fixture_refuse AFTER INSERT ON identity_admin_mappings
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fixture_refuse()`
    )
    const evidence = await here.evidence()
    const { changed } = await here.changesOf(() =>
      expect(here.activate({ evidence, dryRun: true })).rejects.toThrow('refused at the COMMIT')
    )
    expect(changed).toEqual([])
  })

  // ── Interruptions ───────────────────────────────────────────────────────────

  describe('when it is interrupted', () => {
    it.each<ActivationStep>([
      'locks',
      'checks',
      'marks',
      'administrators',
      'links',
      'pending',
      'old_accounts',
      'designated',
      'record',
    ])('after the step %s nothing is different, and old administrators sign in', async step => {
      const { single, matched } = await here.prepare(async () => {
        await here.member({ marked: true })
      })
      const evidence = await here.evidence()
      let reached = 0
      const { changed, result } = await here.changesOf(() =>
        here
          .activate({
            evidence,
            afterStep: async at => {
              if (at !== step) return
              reached += 1
              throw new Error('fixture interruption')
            },
          })
          .catch((error: unknown) => error)
      )
      expect(reached).toBe(1)
      expect(result).toMatchObject({ message: 'fixture interruption' })
      expect(changed).toEqual([])
      expect((await here.signIn(single.email, PASSWORD)).status).toBe(200)
      expect((await here.signIn(matched.email, PASSWORD)).status).toBe(200)
    })

    it.each(['40P01', '55P03'])('by a lock that the database refuses with %s', async code => {
      await here.prepare()
      const afterStep = async (step: ActivationStep, db: DbClient) => {
        if (step !== 'pending') return
        await db.query(`DO $$ BEGIN RAISE EXCEPTION 'fixture' USING ERRCODE = '${code}'; END $$`)
      }
      expect(await refusal({ afterStep })).toMatchObject({
        reasons: [{ code: 'busy' }],
        trial: 'refused',
      })
    })

    it('by its own limit of time', async () => {
      await here.prepare()
      const result = await refusal({
        limits: { tableLocksMs: 1_000, overallMs: 3_000 },
        afterStep: async (step, db) => {
          if (step === 'old_accounts') await db.query('SELECT pg_sleep(20)')
        },
      })
      expect(result).toMatchObject({ reasons: [{ code: 'timed_out' }], trial: 'refused' })
    })

    it('because the evidence got old on the way', async () => {
      await here.prepare()
      const evidence = await changedEvidence(one => {
        const nearly = Date.parse(one.handover.observedAt) - 15 * MINUTE + 6_000
        one.handover.observedAt = new Date(nearly).toISOString()
      })
      const afterStep = async (step: ActivationStep, db: DbClient) => {
        if (step === 'record') await db.query('SELECT pg_sleep(6.5)')
      }
      expect(await refusal({ evidence, afterStep })).toMatchObject({
        reasons: [{ code: 'evidence_stale', fields: ['handover.observedAt'] }],
        trial: 'refused',
      })
    }, 30_000)

    it('because the attestation got old on the way', async () => {
      await here.prepare()
      await here.db.query(
        `UPDATE identity_migration_journal
            SET recorded_at = clock_timestamp() - interval '15 minutes' + interval '6 seconds'
          WHERE action = 'attest'`
      )
      const afterStep = async (step: ActivationStep, db: DbClient) => {
        if (step === 'record') await db.query('SELECT pg_sleep(6.5)')
      }
      expect(await refusal({ afterStep })).toMatchObject({
        reasons: [{ code: 'evidence_stale', fields: ['manifest'] }],
        trial: 'refused',
      })
    }, 30_000)
  })

  // ── Locks ───────────────────────────────────────────────────────────────────

  describe('at the same time as somebody else', () => {
    const listed = TABLE_LOCKS.flatMap(({ tables }) => tables as readonly string[])

    /** The tables on which the transaction of `db` has a lock of this mode. */
    async function lockedBy(db: DbClient, mode: string): Promise<string[]> {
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

    it('locks every table that the manifest is read from', async () => {
      await here.prepare(({ matched }) =>
        here.db.query(`INSERT INTO gfs_resources (resource_id, drive, name, kind)
                       VALUES (gen_random_uuid(), 'fixture', '${matched.id}', 'directory')`)
      )
      const read = await here.inSnapshot(async client => {
        await readManifest(client, new Date())
        return lockedBy(client, 'AccessShareLock')
      })
      expect(read).toEqual(expect.arrayContaining(['control_admin_users', 'users']))
      expect(read.filter(name => !listed.includes(name))).toEqual([])
    })

    it('lets nobody read who administers, and has limits of time for what is still to come', async () => {
      await here.prepare()
      let exclusive: string[] = []
      let limits: unknown
      await here.activate({
        dryRun: true,
        afterStep: async (step, db) => {
          if (step !== 'locks') return
          exclusive = await lockedBy(db, 'AccessExclusiveLock')
          const { rows } = await db.query(
            `SELECT current_setting('lock_timeout') AS lock,
                    current_setting('statement_timeout') AS statement`
          )
          limits = rows[0]
        },
      })
      expect(exclusive).toEqual(['control_admin_users', 'identity_authority'])
      expect(limits).toEqual({ lock: '10s', statement: '1min' })
    })

    it('locks every table that it decides by or writes', async () => {
      const found = { taken: [] as string[][], read: [] as string[], written: [] as string[] }
      await here.prepare(async ({ matched, single, disabled }) => {
        const { id } = await here.member({ marked: true })
        await here.operatorLink(matched.id, matched.userId)
        await here.operatorLink(disabled.id, id)
        await here.sentOut({ matched, single })
      })
      await here.switched({
        afterStep: async (step, db) => {
          if (step === 'locks') {
            found.taken = [
              await lockedBy(db, 'AccessExclusiveLock'),
              await lockedBy(db, 'ExclusiveLock'),
            ]
          }
          if (step === 'checks') found.read = await lockedBy(db, 'AccessShareLock')
          if (step === 'record') found.written = await lockedBy(db, 'RowExclusiveLock')
        },
      })
      expect(found.taken).toEqual(TABLE_LOCKS.map(({ tables }) => [...tables].sort()))
      expect(found.written).toEqual(expect.arrayContaining(['identity_admin_mappings', 'users']))
      for (const names of [found.read, found.written]) {
        expect(names.filter(name => !listed.includes(name))).toEqual([])
      }
    })

    it.each<[string, string, (id: string) => unknown[], string[]]>([
      [
        'an old administrator has a new password',
        'UPDATE control_admin_users SET password_hash = $2 WHERE id = $1',
        id => [id, here.hashes.member],
        ['rows of control_admin_users'],
      ],
      [
        'an old administrator is disabled',
        `UPDATE control_admin_users
            SET status = 'disabled', session_version = session_version + 1 WHERE id = $1`,
        id => [id],
        ['rows of control_admin_users', 'rows of entity_change_outbox'],
      ],
    ])(
      'looks at everything again under the locks, when %s',
      async (_name, text, values, byTheOther) => {
        const { single } = await here.prepare()
        const evidence = await here.evidence()
        here.beforeStatement('SAVEPOINT all_tables', () =>
          withConnection(client => client.query(text, values(single.id)))
        )
        const { changed, result } = await here.changesOf(() => here.activate({ evidence }))
        expect(result).toMatchObject({ outcome: 'refused', trial: 'not_run' })
        expect('reasons' in result && result.reasons).toContainEqual({ code: 'manifest_changed' })
        expect(changed).toEqual(byTheOther)
      }
    )

    it('goes on after a writer who has a user and waits for all administrators gives up', async () => {
      const { matched } = await here.prepare()
      const evidence = await here.evidence()
      let writer: Promise<unknown> = Promise.resolve()
      here.beforeStatement('SAVEPOINT all_tables', async () => {
        const holding = signal()
        writer = withConnection(async client => {
          await client.query('BEGIN')
          await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [matched.userId])
          holding.resolve()
          try {
            await lockPrincipals(client as unknown as DbTransactionClient, {
              population: true,
              userIds: [],
            })
            return 'got it'
          } catch (error) {
            return error
          }
        })
        await holding.promise
      })
      const started = Date.now()
      const result = await here.activate({ evidence })
      expect(await writer).toBeInstanceOf(IdentityBusyError)
      expect(result).toMatchObject({ outcome: 'activated' })
      // It has waited for the writer, whose limit is 5 seconds.
      expect(Date.now() - started).toBeGreaterThan(4_000)
    }, 40_000)

    it('lets a writer finish who has read who administers and wants a user', async () => {
      const { matched } = await here.prepare()
      const evidence = await here.evidence()
      let writer: Promise<unknown> = Promise.resolve()
      here.beforeStatement('SAVEPOINT all_tables', async () => {
        const holding = signal()
        writer = withConnection(async client => {
          await client.query('BEGIN')
          await client.query('SELECT mode FROM identity_authority')
          holding.resolve()
          await sleep(700)
          await client.query(`UPDATE users SET name = 'Fixture writer' WHERE id = $1`, [
            matched.userId,
          ])
          await client.query('COMMIT')
          return 'written'
        })
        await holding.promise
      })
      const result = await here.activate({ evidence })
      expect(await writer).toBe('written')
      expect(result).toMatchObject({ outcome: 'activated' })
      expect(await here.rowsOf('users', 'id = $1', [matched.userId])).toMatchObject([
        { name: 'Fixture writer', is_administrator: true },
      ])
    }, 40_000)

    it('is busy when a writer does not end, leaves nothing, and works the next time', async () => {
      const { matched } = await here.prepare()
      const evidence = await here.evidence()
      const before = await here.snapshot()
      await here.quiet()
      const held = new Client({ connectionString: here.url() })
      const limits = { tableLocksMs: 500, overallMs: 60_000 }
      here.beforeStatement('SAVEPOINT all_tables', async () => {
        await held.connect()
        await held.query('BEGIN')
        await held.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [matched.userId])
      })
      try {
        const pool = here.commandPool()
        try {
          const result = await activateUnifiedIdentity(
            { deploymentId: 'fixture-deployment', evidence },
            { pool, limits }
          )
          expect(result).toEqual({
            outcome: 'refused',
            reasons: [{ code: 'busy', waitedFor: 'users' }],
            addresses: null,
            trial: 'not_run',
          })
          // Its connection is still there, and has no lock on anything.
          const { rows } = await held.query(
            `SELECT count(*)::int AS locks FROM pg_locks l JOIN pg_stat_activity a USING (pid)
              WHERE a.application_name = 'activate-unified-identity'`
          )
          expect(rows).toEqual([{ locks: 0 }])
          const { rows: connected } = await held.query(
            `SELECT 1 FROM pg_stat_activity WHERE application_name = 'activate-unified-identity'
                AND datname = current_database()`
          )
          expect(connected).toHaveLength(1)
        } finally {
          await pool.end()
        }
      } finally {
        await held.end()
      }
      expect(await here.snapshot()).toEqual(before)
      expect(await here.activate({ evidence })).toMatchObject({ outcome: 'activated' })
    }, 40_000)

    it('is busy when somebody keeps the lock on all administrators', async () => {
      await here.prepare()
      const evidence = await here.evidence()
      await here.quiet()
      const held = new Client({ connectionString: here.url() })
      here.beforeStatement('set_config(name', async () => {
        await held.connect()
        await held.query('BEGIN')
        await held.query('SELECT pg_advisory_xact_lock($1, 0)', [IDENTITY_POPULATION_LOCK_CLASS])
      })
      try {
        expect(await here.activate({ evidence, connected: true })).toMatchObject({
          outcome: 'refused',
          reasons: [{ code: 'busy' }],
        })
      } finally {
        await held.end()
      }
      expect(await here.activate({ evidence })).toMatchObject({ outcome: 'activated' })
    }, 40_000)

    it('lets no sign-in through that has waited for it', async () => {
      const { single } = await here.prepare()
      let answer: Promise<{ status: number; headers: Record<string, unknown> }> | undefined
      let waited = false
      const result = await here.activate({
        afterStep: async (step, db) => {
          if (step === 'administrators') answer = here.signInNow(single.email, PASSWORD)
          if (step !== 'record') return
          for (let attempt = 0; attempt < 100 && !waited; attempt += 1) {
            await sleep(50)
            const { rows } = await db.query(
              `SELECT 1 FROM pg_locks WHERE NOT granted AND pid <> pg_backend_pid()`
            )
            waited = rows.length > 0
          }
        },
      })
      expect(result).toMatchObject({ outcome: 'activated' })
      expect(waited).toBe(true)
      const { status, headers } = await answer!
      expect(status).not.toBe(200)
      expect(here.sessionOf({ headers })).toBe('')
    }, 40_000)
  })
})

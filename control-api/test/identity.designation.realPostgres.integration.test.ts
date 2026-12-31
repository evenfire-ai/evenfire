import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { withTransaction } from '../src/db.js'
import { resolveExternalGfsAuthority } from '../src/gfs/externalAuthority.js'
import { retireDesktopUser } from '../src/services/directory/users.js'
import { gfsDesktopOperatorLinkService as links } from '../src/services/gfsDesktopOperatorLinkService.js'
import { changeDesignationInTransaction } from '../src/services/identity/designation.js'
import { lockPrincipals } from '../src/services/identity/principalLocks.js'
import {
  type Administrator,
  type DesignationDeployments,
  type Row,
  createDesignationDeployments,
} from './helpers/designationDeployment.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const RECEIPT = 'admin_operation_receipts'
const EVENTS = 'administrative_events'

describeRealPostgres('giving and taking the designation of an administrator', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let d: DesignationDeployments

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    d = await createDesignationDeployments(databases, 'designation')
    for (const mode of ['unified', 'old'] as const) {
      await d.use(mode)
      await d.fixture().seedShared()
    }
  }, 180_000)

  afterAll(async () => {
    try {
      await d?.close()
      await databases?.close(database => adminPool.query(`DROP DATABASE IF EXISTS ${database}`))
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(() => d.use('unified'))

  const refusal = (status: number, error: string) => ({ status, body: { error } })
  const next = (generation: string) => String(BigInt(generation) + 1n)

  /** A request that is refused, or repeated, and leaves every table as it was. */
  async function writesNothing<T>(work: () => Promise<T>): Promise<T> {
    let result!: T
    const logged = await d.loggedBy(async () => {
      const changes = await d.changesOf(work)
      expect(changes.tables).toEqual([])
      result = changes.result
    })
    expect(logged).toEqual([])
    return result
  }

  /** A member with one of everything, in teams of their own. */
  async function memberWithEverything(outcome: 'retired' | 'deleted' = 'deleted') {
    const teams = {
      admin: await d.fixture().seedTeam('admin'),
      member: await d.fixture().seedTeam('member'),
      left: await d.fixture().seedTeam('left'),
    }
    return { ...(await d.fixture().seedMember('person', outcome, teams)), teams }
  }

  const fileAccess = (desktopUserId: string) =>
    resolveExternalGfsAuthority(desktopUserId, {
      linkingEnabled: true,
      resolveActiveLink: userId => links.resolveActiveLink(userId),
      resolveActiveMemberLink: userId => links.resolveActiveMemberLink(userId),
      isDesktopUserActive: userId => links.isDesktopUserActive(userId),
    })
  const ordinary = (id: string) => ({ kind: 'user-session', desktopUserId: id, tokenSubject: id })

  const linksOf = (parentId: string) =>
    d.rowsOf('gfs_desktop_operator_links', 'canonical_admin_user_id = $1 ORDER BY generation', [
      parentId,
    ])

  // ── Promotion ───────────────────────────────────────────────────────────────

  describe('a promotion', () => {
    it('makes a member an administrator, with one event, one receipt and one line', async () => {
      const admin = await d.administrator()
      const person = await d.member()
      const generation = await d.generationOf(person)
      const requestId = randomUUID()
      let events: Row[] = []
      const logged = await d.loggedBy(async () => {
        events = await d.eventsOf(async () => {
          expect(await d.promote(admin, person, { requestId })).toEqual({
            status: 200,
            body: { outcome: 'changed', userId: person, generation: next(generation) },
          })
        })
      })
      expect(await d.person(person)).toEqual({
        isAdministrator: true,
        state: 'active',
        generation: next(generation),
      })
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        action: 'permission_grant',
        operator_user_id: admin.id,
        operator_identity_namespace: 'canonical_admin',
        request_id: requestId,
        target_ref: `administrator:${person}`,
        target_user_id: person,
        payload_metadata: { resource_class: 'administrator_designation', status: 'promoted' },
      })
      expect(logged).toEqual([
        {
          action: 'promote',
          userId: person,
          actorKind: 'canonical_admin',
          actorId: admin.id,
          generation: next(generation),
        },
      ])
      // The new administrator can do what an administrator does.
      expect((await d.promote(await d.signIn(person), await d.member())).status).toBe(200)
    })

    it('is undone when the database does not raise the generation', async () => {
      const admin = await d.administrator()
      const person = await d.member()
      await d.db.query('ALTER TABLE users DISABLE TRIGGER users_admin_generation_guard')
      try {
        expect((await writesNothing(() => d.promote(admin, person))).status).toBe(500)
      } finally {
        await d.db.query('ALTER TABLE users ENABLE TRIGGER users_admin_generation_guard')
      }
      expect((await d.promote(admin, person)).status).toBe(200)
    })

    it('keeps no address, no name and no key in its receipt', async () => {
      const admin = await d.administrator()
      const person = await d.member()
      const key = `key-${randomUUID()}`
      const { body } = await d.promote(admin, person, { key })
      const [receipt, ...more] = await d.rowsOf(RECEIPT, 'actor_user_id = $1', [admin.id])
      expect(more).toEqual([])
      expect(receipt).toEqual({
        actor_user_id: admin.id,
        operation: 'change_designation',
        idempotency_key_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
        intent_fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
        result: body,
        recorded_at: expect.any(String),
      })
      expect(JSON.stringify(receipt)).not.toContain(key)
    })

    it('of an administrator changes nothing and leaves a receipt', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const logged = await d.loggedBy(async () => {
        const { tables, result } = await d.changesOf(() => d.promote(admin, other.id))
        expect(result).toEqual({
          status: 200,
          body: { outcome: 'already', userId: other.id, generation: other.generation },
        })
        expect(tables).toEqual([RECEIPT])
      })
      expect(logged).toEqual([])
    })

    it('promoting a retired user is refused', async () => {
      const admin = await d.administrator()
      const person = await d.member()
      expect((await d.retire(admin, person)).status).toBe(200)
      expect(await writesNothing(() => d.promote(admin, person))).toEqual(
        refusal(409, 'target_retired')
      )
    })

    it('a delayed promote after a demote is refused as target_changed', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const generation = other.generation
      expect((await d.demote(admin, other.id)).status).toBe(200)
      expect(await writesNothing(() => d.promote(admin, other.id, { generation }))).toEqual(
        refusal(409, 'target_changed')
      )
      expect(await d.person(other.id)).toMatchObject({ isAdministrator: false })
    })

    it('a member session issued before a promotion stays a session of a member', async () => {
      const admin = await d.administrator()
      const person = await d.member()
      const session = await d.desktopSession(person)
      expect((await d.promote(admin, person)).status).toBe(200)
      expect((await d.send({ token: session }, 'get', '/users')).status).toBe(401)
      // The witness: the same person with a session as an administrator.
      expect((await d.send(await d.signIn(person), 'get', '/users')).status).toBe(200)
      expect(await d.rowsOf('external_user_sessions', 'user_id = $1', [person])).toMatchObject([
        { revoked_at: null },
      ])
    })
  })

  // ── Demotion ────────────────────────────────────────────────────────────────

  describe('a demotion', () => {
    it('demotion keeps roles, memberships, password and ordinary sessions', async () => {
      const admin = await d.administrator()
      const person = await memberWithEverything()
      await d.db.query(`UPDATE users SET password_hash = 'fixture-hash' WHERE id = $1`, [person.id])
      const { generation } = await d.administrator(person.id)
      const before = await d.fixture().snapshot(person)

      const { tables, result } = await d.changesOf(() => d.demote(admin, person.id))
      expect(result).toEqual({
        status: 200,
        body: { outcome: 'changed', userId: person.id, generation: next(generation) },
      })
      expect(tables).toEqual([
        RECEIPT,
        EVENTS,
        // The signals of the event and of the changed authority.
        'entity_change_outbox',
        'governed_event_stream',
        'users',
      ])

      const { users, events, ...rest } = await d.fixture().snapshot(person)
      const { users: usersBefore, events: eventsBefore, ...restBefore } = before
      expect(rest).toEqual(restBefore)
      // Every kind of row was there, so there was something to lose.
      for (const [kind, rows] of Object.entries(restBefore)) {
        if (!['gfsAudit', 'removals', 'sessionEpochs', 'workflowAudit'].includes(kind)) {
          expect(rows, kind).not.toEqual([])
        }
      }
      expect(users).toEqual([
        {
          ...usersBefore[0],
          is_administrator: false,
          admin_authority_generation: Number(next(generation)),
          updated_at: expect.any(String),
        },
      ])
      expect(events).toHaveLength(eventsBefore.length + 1)
    })

    it('ends the invitations that the person has issued, and nobody else’s', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const email = `fixture-${randomUUID()}@example.test`
      const pending = await d.inviteAdministrator(other.id, 'pending')
      const opened = await d.inviteAdministrator(other.id, 'opened', {
        email,
        pairedEmail: ` ${email.toUpperCase()} `,
      })
      const ofAnother = await d.inviteAdministrator(admin.id, 'pending')

      expect((await d.demote(admin, other.id)).status).toBe(200)
      expect(await pending.statuses()).toEqual({ invitation: 'revoked', paired: 'revoked' })
      expect(await opened.statuses()).toEqual({ invitation: 'revoked', paired: 'revoked' })
      expect(await ofAnother.statuses()).toEqual({ invitation: 'pending', paired: 'pending' })
    })

    it('the linked Desktop user keeps their ordinary access', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const desktopUser = await d.member()
      await d.link(admin, other, desktopUser)
      expect(await fileAccess(desktopUser)).toMatchObject({ kind: 'linked-admin' })
      expect((await d.demote(admin, other.id)).status).toBe(200)
      expect(await fileAccess(desktopUser)).toEqual(ordinary(desktopUser))
    })

    it('says in the evidence that the parent of the link was demoted', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const desktopUser = await d.member()
      await d.link(admin, other, desktopUser)
      const events = await d.eventsOf(() => d.demote(admin, other.id))
      expect(events).toMatchObject([
        { target_user_id: desktopUser, payload_metadata: { status: 'unlinked' } },
        {
          target_ref: `canonical_admin:${other.id}`,
          payload_metadata: {
            status: 'demoted',
            detail_ref: expect.stringContaining('event:parent.demoted'),
          },
        },
        { target_ref: `administrator:${other.id}`, payload_metadata: { status: 'demoted' } },
      ])
      for (const event of events) {
        expect(event).toMatchObject({
          operator_user_id: admin.id,
          operator_identity_namespace: 'canonical_admin',
        })
      }
      expect(new Set(events.map(event => event.operation_id)).size).toBe(1)
    })

    it('leaves a link that was revoked before as it is', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const desktopUser = await d.member()
      await d.link(admin, other, desktopUser)
      const path = `/control-admins/${other.id}/gfs-operator-link`
      expect((await d.send(admin, 'delete', path, { reason: 'fixture' })).status).toBe(200)
      const before = await linksOf(other.id)
      expect(before).toMatchObject([{ state: 'revoked' }])
      const events = await d.eventsOf(() => d.demote(admin, other.id))
      expect(events).toMatchObject([{ target_ref: `administrator:${other.id}` }])
      expect(await linksOf(other.id)).toEqual(before)
    })

    it('demote, then promote: the old link stays refused', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const desktopUser = await d.member()
      await d.link(admin, other, desktopUser)
      expect((await d.demote(admin, other.id)).status).toBe(200)
      expect((await d.promote(admin, other.id)).status).toBe(200)
      expect(await linksOf(other.id)).toMatchObject([{ state: 'revoked' }])
      expect(await fileAccess(desktopUser)).toEqual(ordinary(desktopUser))
    })

    it('an administrator’s cookie from before stays refused after a new promotion', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      expect((await d.send(other, 'get', '/users')).status).toBe(200)
      expect((await d.demote(admin, other.id)).status).toBe(200)
      expect((await d.send(other, 'get', '/users')).status).toBe(401)
      expect((await d.promote(admin, other.id)).status).toBe(200)
      expect((await d.send(other, 'get', '/users')).status).toBe(401)
      expect((await d.send(await d.signIn(other.id), 'get', '/users')).status).toBe(200)
    })

    it('of a member changes nothing and leaves a receipt', async () => {
      const admin = await d.administrator()
      const person = await d.member()
      const generation = await d.generationOf(person)
      const { tables, result } = await d.changesOf(() => d.demote(admin, person))
      expect(result.body).toEqual({ outcome: 'already', userId: person, generation })
      expect(tables).toEqual([RECEIPT])
    })
  })

  // ── Refusals ────────────────────────────────────────────────────────────────

  describe('a refused action', () => {
    it('self-demotion and self-retirement are refused', async () => {
      const [admin] = [await d.administrator(), await d.administrator()]
      const self = refusal(409, 'self_reduction_forbidden')
      expect(await writesNothing(() => d.demote(admin, admin.id))).toEqual(self)
      expect(await writesNothing(() => d.retire(admin, admin.id))).toEqual(self)
      // Also in the other spelling of the same id, and with an old generation.
      const upper = admin.id.toUpperCase()
      const generation = '1'
      expect(await writesNothing(() => d.demote(admin, upper, { generation }))).toEqual(self)
      expect(await writesNothing(() => d.retire(admin, upper, { generation }))).toEqual(self)
    })

    it('a confirmation for another person or action is refused', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const wrong = [
        undefined,
        { action: 'demote', userId: admin.id },
        { action: 'retire', userId: admin.id },
        { action: 'promote', userId: other.id },
      ]
      for (const confirm of [...wrong, { action: 'retire', userId: other.id }]) {
        expect(await writesNothing(() => d.demote(admin, other.id, { confirm }))).toEqual(
          refusal(400, 'confirmation_required')
        )
      }
      for (const confirm of [...wrong, { action: 'demote', userId: other.id }]) {
        expect(await writesNothing(() => d.retire(admin, other.id, { confirm }))).toEqual(
          refusal(400, 'confirmation_required')
        )
      }
    })

    it('a generation that is no decimal text is refused', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      for (const generation of [undefined, null, Number(other.generation), '', '1.0', 'x']) {
        for (const action of [d.promote, d.demote, d.retire]) {
          expect(await writesNothing(() => action(admin, other.id, { generation }))).toEqual(
            refusal(400, 'invalid_observed_generation')
          )
        }
      }
    })

    it('a key of more than 256 characters is refused by all three', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const person = await d.member()
      const ask = async (key: string) => [
        await d.promote(admin, person, { key }),
        await d.demote(admin, other.id, { key }),
        await d.retire(admin, person, { key }),
      ]
      expect(await writesNothing(() => ask('k'.repeat(257)))).toEqual(
        Array(3).fill(refusal(400, 'invalid_retirement_input'))
      )
      expect((await d.promote(admin, person, { key: 'k'.repeat(256) })).status).toBe(200)
    })

    it('a refused action writes no audit row', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const nobody = randomUUID()
      const old = String(BigInt(other.generation) - 1n)
      for (const action of [d.promote, d.demote, d.retire]) {
        expect(await writesNothing(() => action(admin, nobody, { generation: '1' }))).toEqual(
          refusal(404, 'not_found')
        )
        expect(await writesNothing(() => action(admin, other.id, { generation: old }))).toEqual(
          refusal(409, 'target_changed')
        )
      }
      expect((await d.retire(admin, other.id)).status).toBe(200)
      for (const action of [d.promote, d.demote, d.retire]) {
        expect(await writesNothing(() => action(admin, other.id))).toEqual(
          refusal(409, 'target_retired')
        )
      }
    })

    it('the last administrator cannot be demoted or retired', async () => {
      // Through a route the administrator who acts is always a second one, so the
      // functions are asked for somebody who is none.
      const last = await d.administrator()
      const actor = await d.member()
      // Somebody retired is not another administrator, not even with the mark.
      const gone = await d.administrator()
      expect((await d.retire(last, gone.id)).status).toBe(200)
      const others = `UPDATE users SET is_administrator = $2 WHERE id = ANY($1::uuid[])`
      const { rows } = await d.db.query(
        'SELECT id::text AS id FROM users WHERE is_administrator AND id <> $1',
        [last.id]
      )
      const ids = (rows as { id: string }[]).map(row => row.id)
      await d.db.query(others, [ids, false])
      await d.db.query(others, [[gone.id], true])
      try {
        const demoteLast = () =>
          withTransaction(async db => {
            await lockPrincipals(db, { population: true, userIds: [last.id] }, actor)
            return changeDesignationInTransaction(db, {
              admin: { userId: actor, generation: '1' },
              target: { userId: last.id, generation: last.generation },
              confirm: { action: 'demote', userId: last.id },
              idempotencyKey: randomUUID(),
              requestId: null,
            })
          })
        const { retireByAdministratorInTransaction } =
          await import('../src/services/directory/users.js')
        const retireLast = () =>
          withTransaction(async db => {
            await lockPrincipals(db, { population: true, userIds: [last.id] }, actor)
            return retireByAdministratorInTransaction(db, {
              admin: { userId: actor, generation: '1' },
              target: { userId: last.id, generation: last.generation },
              confirm: { action: 'retire', userId: last.id },
              reason: 'fixture',
              idempotencyKey: randomUUID(),
              requestId: null,
            })
          })
        for (const reduce of [demoteLast, retireLast]) {
          await writesNothing(() =>
            expect(reduce()).rejects.toMatchObject({ code: 'last_administrator', status: 409 })
          )
        }
        // A retired administrator is no second one.
        const second = await d.administrator()
        expect((await d.retire(last, second.id)).status).toBe(200)
        await expect(demoteLast()).rejects.toMatchObject({ code: 'last_administrator' })
        // The witness: with a second one the same request goes through.
        await d.administrator()
        expect(await demoteLast()).toMatchObject({ changed: true })
      } finally {
        await d.db.query(others, [[gone.id], false])
        await d.db.query(others, [ids, true])
      }
    })

    it('an administrator who was demoted meanwhile writes nothing', async () => {
      const [admin, late] = [await d.administrator(), await d.administrator()]
      const person = await d.member()
      expect((await d.demote(admin, late.id)).status).toBe(200)
      for (const action of [d.promote, d.demote, d.retire]) {
        expect((await writesNothing(() => action(late, person))).status).toBe(401)
      }
    })
  })

  // ── Repeated requests ───────────────────────────────────────────────────────

  describe('a repeated request', () => {
    it('a retried promote, demote or retire returns the first receipt and writes nothing', async () => {
      const admin = await d.administrator()
      const person = await d.member()
      for (const action of [d.promote, d.demote, d.retire]) {
        const request = { key: randomUUID(), generation: await d.generationOf(person) }
        const first = await action(admin, person, request)
        expect(first.status).toBe(200)
        expect(await writesNothing(() => action(admin, person, request))).toEqual(first)
      }
    })

    it('gets its first answer after the person has changed again', async () => {
      const admin = await d.administrator()
      const person = await d.member()
      const request = { key: randomUUID(), generation: await d.generationOf(person) }
      const first = await d.promote(admin, person, request)
      expect((await d.demote(admin, person)).status).toBe(200)
      expect(await writesNothing(() => d.promote(admin, person, request))).toEqual(first)
      expect(await d.person(person)).toMatchObject({ isAdministrator: false })
    })

    it('needs an administrator who still is one', async () => {
      const [admin, late] = [await d.administrator(), await d.administrator()]
      const person = await d.member()
      const request = { key: randomUUID(), generation: await d.generationOf(person) }
      expect((await d.promote(late, person, request)).status).toBe(200)
      expect((await d.demote(admin, late.id)).status).toBe(200)
      expect((await writesNothing(() => d.promote(late, person, request))).status).toBe(401)
    })

    it('with the same key and another request is refused', async () => {
      const admin = await d.administrator()
      const [person, another] = [await d.member(), await d.member()]
      const key = randomUUID()
      const generation = await d.generationOf(person)
      expect((await d.promote(admin, person, { key, generation })).status).toBe(200)
      const reused = refusal(409, 'idempotency_key_reused')
      expect(await writesNothing(() => d.promote(admin, another, { key }))).toEqual(reused)
      expect(await writesNothing(() => d.promote(admin, person, { key }))).toEqual(reused)
      // The same person at the same generation, and the other action.
      expect(await writesNothing(() => d.demote(admin, person, { key, generation }))).toEqual(
        reused
      )
      // The key is one of this administrator only.
      expect((await d.promote(await d.administrator(), another, { key })).status).toBe(200)
    })

    it('two requests with one key for two people at once: one is refused', async () => {
      const admin = await d.administrator()
      const people = [await d.member(), await d.member()]
      const key = randomUUID()
      const answers = await Promise.all(people.map(person => d.promote(admin, person, { key })))
      expect(answers.map(answer => answer.status).sort()).toEqual([200, 409])
      expect(answers.find(answer => answer.status === 409)?.body).toEqual({
        error: 'idempotency_key_reused',
      })
      const promoted = await Promise.all(people.map(person => d.person(person)))
      expect(promoted.filter(person => person?.isAdministrator)).toHaveLength(1)
    })

    it('a removal with one key and another confirmation is refused', async () => {
      const admin = await d.administrator()
      const person = await d.member()
      const generation = await d.generationOf(person)
      const key = randomUUID()
      expect((await d.retire(admin, person, { key, generation })).status).toBe(200)
      expect(await writesNothing(() => d.retire(admin, person, { key }))).toEqual(
        refusal(409, 'idempotency_conflict')
      )
    })
  })

  // ── Removal by an administrator ─────────────────────────────────────────────

  describe('a removal', () => {
    it('retiring a designated user is one users UPDATE and advances once', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const generation = await d.generationOf(other.id)
      d.statements.length = 0
      const logged = await d.loggedBy(async () => {
        expect(await d.retire(admin, other.id)).toEqual({
          status: 200,
          body: { deleted: true, id: other.id },
        })
      })
      expect(d.statements.filter(text => /UPDATE\s+users\b/.test(text))).toHaveLength(1)
      expect(await d.person(other.id)).toEqual({
        isAdministrator: false,
        state: 'retired',
        generation: next(generation),
      })
      expect(logged).toEqual([
        {
          action: 'retire',
          userId: other.id,
          actorKind: 'canonical_admin',
          actorId: admin.id,
          generation: next(generation),
        },
      ])
    })

    it('after a demotion of its own: each raises the generation once and has its own receipt', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const first = { key: randomUUID(), generation: other.generation }
      const second = { key: randomUUID(), generation: next(other.generation) }
      const updates = async (work: () => Promise<{ status: number }>) => {
        d.statements.length = 0
        expect((await work()).status).toBe(200)
        return d.statements.filter(text => /UPDATE\s+users\b/.test(text)).length
      }
      const receipts = async () => ({
        demotion: await d.rowsOf(RECEIPT, 'actor_user_id = $1', [admin.id]),
        removal: await d.rowsOf('desktop_user_retirement_operations', 'target_user_id = $1', [
          other.id,
        ]),
      })

      expect(await updates(() => d.demote(admin, other.id, first))).toBe(1)
      expect(await d.generationOf(other.id)).toBe(second.generation)
      const demoted = await receipts()
      expect([demoted.demotion.length, demoted.removal.length]).toEqual([1, 0])

      expect(await updates(() => d.retire(admin, other.id, second))).toBe(1)
      expect(await d.person(other.id)).toEqual({
        isAdministrator: false,
        state: 'retired',
        generation: next(second.generation),
      })
      const removed = await receipts()
      expect(removed.demotion).toEqual(demoted.demotion)
      expect(removed.removal).toMatchObject([{ outcome: 'retired', status: 'completed' }])

      // Each request that is sent again gets the answer of its own.
      expect(await writesNothing(() => d.demote(admin, other.id, first))).toMatchObject({
        status: 200,
        body: { outcome: 'changed', generation: second.generation },
      })
      expect(await writesNothing(() => d.retire(admin, other.id, second))).toEqual({
        status: 200,
        body: { deleted: true, id: other.id },
      })
    })

    it('a user with no history is soft-retired and their email stays reserved', async () => {
      const admin = await d.administrator()
      const email = `fixture-${randomUUID()}@example.test`
      const person = await d.member(email)
      const requestId = randomUUID()
      expect((await d.retire(admin, person, { requestId })).status).toBe(200)
      expect(await d.rowsOf('users', 'id = $1', [person])).toMatchObject([
        {
          email,
          lifecycle_state: 'retired',
          retired_by_type: 'canonical_admin',
          retired_by_canonical_admin_user_id: admin.id,
          retired_by_control_admin_id: null,
          retired_by_desktop_user_id: null,
          retirement_reason: 'fixture',
          retirement_request_id: requestId,
        },
      ])
      await expect(d.member(` ${email.toUpperCase()}`)).rejects.toMatchObject({ code: '23505' })
      expect(
        await d.rowsOf('desktop_user_retirement_operations', 'target_user_id = $1', [person])
      ).toMatchObject([
        {
          actor_type: 'canonical_admin',
          actor_canonical_admin_user_id: admin.id,
          actor_control_admin_id: null,
          outcome: 'retired',
          status: 'completed',
        },
      ])
    })

    it('that an administrator began with their old account gets the answer from then', async () => {
      const admin = await d.administrator()
      const [{ id }] = await d.rowsOf('control_admin_users', 'true LIMIT 1')
      const oldAccount = String(id)
      await d.db.query(
        'INSERT INTO identity_admin_mappings (legacy_admin_id, user_id) VALUES ($1, $2)',
        [oldAccount, admin.id]
      )
      const person = await d.member()
      const generation = await d.generationOf(person)
      const key = `key-${randomUUID()}`
      const actor = { kind: 'control_admin', controlAdminId: oldAccount } as const
      await retireDesktopUser(actor, person, 'fixture', key, null)
      expect(await writesNothing(() => d.retire(admin, person, { key, generation }))).toEqual({
        status: 200,
        body: { deleted: true, id: person },
      })
      expect(await writesNothing(() => d.retire(admin, person, { generation }))).toEqual(
        refusal(409, 'target_retired')
      )
    })

    it('retiring an inviter revokes their open invitations', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const issued = [
        await d.inviteAdministrator(other.id, 'pending'),
        await d.inviteAdministrator(other.id, 'opened'),
      ]
      expect((await d.retire(admin, other.id)).status).toBe(200)
      for (const invitation of issued) {
        expect(await invitation.statuses()).toEqual({ invitation: 'revoked', paired: 'revoked' })
      }
    })

    it('retiring a person with no history leaves no team, grant, token or invitation behind', async () => {
      const admin = await d.administrator()
      const person = await memberWithEverything()
      // With unified accounts an address belongs to somebody without its outer spaces.
      const spaced = await d
        .fixture()
        .invite(` ${person.email} `, { purpose: 'member_invitation', teamId: person.teams.left })
      const events = await d.eventsOf(() => d.retire(admin, person.id))
      const after = await d.fixture().snapshot(person)
      expect(after).toMatchObject({
        hosts: [],
        contexts: [],
        workflowGrants: [],
        gfsGrants: [],
        gfsShares: [],
        desktopCodes: [],
      })
      // The one that they set up for a whole Context belongs to the Context.
      expect(after.connectors.map(row => row.grant_kind)).toEqual(['shared'])
      expect(after.memberships.map(row => row.status)).toEqual(['deleted', 'deleted', 'deleted'])
      expect(after.sessions.every(row => row.revoked_at !== null)).toBe(true)
      expect(after.approvals.some(row => row.status === 'pending')).toBe(false)
      // The silent one of an administrator ends with the invitation that it belongs to.
      const open = after.invitations.filter(row => ['draft', 'pending'].includes(`${row.status}`))
      expect(open.map(row => row.purpose)).toEqual(['admin_desktop_access'])
      expect(await d.rowsOf('invitations', 'id = $1', [spaced])).toMatchObject([
        { status: 'revoked' },
      ])

      // Who did it stands beside every trace, with the kind of the account.
      expect(after.workflowAudit).toMatchObject([
        {
          operator_user_id: admin.id,
          admin_actor_namespace: 'canonical_admin',
          admin_actor_generation: Number(admin.generation),
        },
      ])
      expect(after.gfsAudit).not.toEqual([])
      for (const row of after.gfsAudit) {
        expect(row).toMatchObject({
          actor_on_behalf_of: `canonical_admin:${admin.id}`,
          desktop_user_id: null,
        })
      }
      expect(events).not.toEqual([])
      for (const event of events) {
        expect(event).toMatchObject({
          operator_user_id: admin.id,
          operator_identity_namespace: 'canonical_admin',
        })
      }
    })

    it('ends the link of the person on both sides', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const desktopUser = await d.member()
      await d.link(admin, other, desktopUser)
      const events = await d.eventsOf(() => d.retire(admin, other.id))
      expect(await linksOf(other.id)).toMatchObject([
        { state: 'revoked', revoked_by_canonical_admin_user_id: admin.id },
      ])
      expect(await fileAccess(desktopUser)).toEqual(ordinary(desktopUser))
      expect(events).toContainEqual(
        expect.objectContaining({
          target_ref: `canonical_admin:${other.id}`,
          payload_metadata: expect.objectContaining({
            detail_ref: expect.stringContaining('event:parent.retired'),
          }),
        })
      )

      const worker = await d.member()
      await d.link(admin, admin, worker)
      expect((await d.retire(await d.administrator(), worker)).status).toBe(200)
      expect(await linksOf(admin.id)).toMatchObject([{ state: 'revoked', user_id: worker }])
    })

    it('retired, then made active again by the database owner: the old link stays refused', async () => {
      const [admin, other] = [await d.administrator(), await d.administrator()]
      const desktopUser = await d.member()
      await d.link(admin, other, desktopUser)
      expect((await d.retire(admin, other.id)).status).toBe(200)
      await d.db.query(
        `UPDATE users
            SET lifecycle_state = 'active', is_administrator = true, retired_at = NULL,
                retirement_reason = NULL, retired_by_type = NULL,
                retired_by_canonical_admin_user_id = NULL, retirement_request_id = NULL,
                retirement_operation_id = NULL
          WHERE id = $1`,
        [other.id]
      )
      expect(await d.person(other.id)).toMatchObject({ isAdministrator: true, state: 'active' })
      expect(await fileAccess(desktopUser)).toEqual(ordinary(desktopUser))
    })
  })

  // ── Removal by a team administrator ─────────────────────────────────────────

  describe('a removal by a team administrator', () => {
    /** Two members of one team, of which the first administers it. */
    async function teamOfTwo(personId?: string) {
      const team = await d.fixture().seedTeam('team')
      const manager = await d.member()
      const person = personId ?? (await d.member())
      await d.fixture().addMembership(team, manager, 'admin')
      await d.fixture().addMembership(team, person, 'member')
      return { team, manager, person, session: await d.desktopSession(manager) }
    }

    it('keeps the row of the person and names the kind of who did it', async () => {
      const { manager, person, session } = await teamOfTwo()
      await d.fixture().grantWorkflow(person)
      const generation = await d.generationOf(person)
      const logged = await d.loggedBy(async () => {
        expect(await d.removeAsTeamAdmin(session, person)).toEqual({
          status: 200,
          body: { ok: true, id: person },
        })
      })
      expect(await d.rowsOf('users', 'id = $1', [person])).toMatchObject([
        {
          lifecycle_state: 'retired',
          retired_by_type: 'platform_user',
          retired_by_desktop_user_id: manager,
          retired_by_canonical_admin_user_id: null,
        },
      ])
      expect(await d.rowsOf('trigger_grants_audit', 'target_user_id = $1', [person])).toMatchObject(
        [
          {
            operator_user_id: manager,
            admin_actor_namespace: 'platform_user',
            admin_actor_generation: null,
          },
        ]
      )
      expect(logged).toEqual([
        {
          action: 'retire',
          userId: person,
          actorKind: 'platform_user',
          actorId: manager,
          generation: next(generation),
        },
      ])
    })

    it('does not remove an administrator', async () => {
      const { id } = await d.administrator()
      const { session } = await teamOfTwo(id)
      expect(await writesNothing(() => d.removeAsTeamAdmin(session, id))).toEqual(
        refusal(403, 'target_is_administrator')
      )
      // The witness: the same person once they are none.
      expect((await d.demote(await d.administrator(), id)).status).toBe(200)
      expect((await d.removeAsTeamAdmin(session, id)).status).toBe(200)
    })

    it('says no more than before about somebody in another team, administrator or not', async () => {
      const { session } = await teamOfTwo()
      const { person: member } = await teamOfTwo()
      const { person: administrator } = await teamOfTwo((await d.administrator()).id)
      const uncontrolled = refusal(403, 'forbidden_uncontrolled_teams')
      expect(await writesNothing(() => d.removeAsTeamAdmin(session, member))).toEqual(uncontrolled)
      expect(await writesNothing(() => d.removeAsTeamAdmin(session, administrator))).toEqual(
        uncontrolled
      )
    })

    it('gives the answers of before, also to who has no rights and to a repeated request', async () => {
      const removalRequest = async (session: string, id: string, reason: string, key: string) =>
        d.removeAsTeamAdmin(session, id, key, reason)
      for (const mode of ['unified', 'old'] as const) {
        await d.use(mode)
        const { person, session, team } = await teamOfTwo(
          (await d.fixture().seedUser('kept', 'retired')).id
        )
        const stranger = await d.desktopSession(await d.member())
        const member = await d.member()
        await d.fixture().addMembership(team, member, 'member')
        const colleague = await d.desktopSession(member)
        const key = `key-${randomUUID()}`
        const ask = (by: string, reason = 'fixture', id = person) =>
          writesNothing(() => removalRequest(by, id, reason, key))

        const before = [
          await ask(stranger),
          await ask(colleague),
          await ask(stranger, 'x'.repeat(513)),
          await ask(stranger, 'fixture', await d.member()),
          await ask(stranger, 'fixture', randomUUID()),
        ]
        const removed = await removalRequest(session, person, 'fixture', key)
        const after = [await ask(session), await ask(session, 'another'), await ask(stranger)]

        expect(before, mode).toEqual([
          refusal(403, 'forbidden_uncontrolled_teams'),
          refusal(403, 'forbidden_uncontrolled_teams'),
          refusal(400, 'invalid_retirement_input'),
          refusal(404, 'not_found'),
          refusal(404, 'not_found'),
        ])
        expect(removed, mode).toEqual({ status: 200, body: { ok: true, id: person } })
        expect(after, mode).toEqual([
          removed,
          refusal(409, 'idempotency_conflict'),
          refusal(409, 'retirement_conflict'),
        ])
        // While old accounts administer, the rights are asked under the locks only.
        const asked = d.statements.filter(text => /FROM team_members tm\b/.test(text))
        const withoutLock = asked.filter(text => !/FOR UPDATE OF tm/.test(text))
        expect(asked.length).toBeGreaterThan(0)
        expect(withoutLock.length > 0, mode).toBe(mode === 'unified')
      }
    })

    it('keeps the row when the floor of the pod has not arrived yet', async () => {
      const { person, session } = await teamOfTwo()
      d.mountFloor('absent')
      expect((await d.removeAsTeamAdmin(session, person)).status).toBe(200)
      expect(await d.person(person)).toMatchObject({ state: 'retired' })
    })

    it('with an unreadable floor removes only somebody whose row stays anyway', async () => {
      const { person, session } = await teamOfTwo()
      const kept = await teamOfTwo((await d.fixture().seedUser('kept', 'retired')).id)
      const admin = await d.administrator()
      const colleague = await teamOfTwo(admin.id)
      d.mountFloor('damaged')
      expect((await writesNothing(() => d.removeAsTeamAdmin(session, person))).status).toBe(503)
      // It does not say that old accounts administer, so an administrator stays protected.
      expect(await writesNothing(() => d.removeAsTeamAdmin(colleague.session, admin.id))).toEqual(
        refusal(403, 'target_is_administrator')
      )
      expect((await d.removeAsTeamAdmin(kept.session, kept.person)).status).toBe(200)
      expect(await d.rowsOf('users', 'id = $1', [kept.person])).toMatchObject([
        { lifecycle_state: 'retired', retired_by_type: 'platform_user' },
      ])
    })

    it('refuses when the record cannot be read where a row would be deleted', async () => {
      const { person, session } = await teamOfTwo()
      d.mountFloor('absent')
      await d.db.query('DELETE FROM identity_authority')
      expect((await writesNothing(() => d.removeAsTeamAdmin(session, person))).status).toBe(503)
      expect(await d.person(person)).toMatchObject({ state: 'active' })
    })
  })

  // ── What an administrator sees ──────────────────────────────────────────────

  it('shows who is an administrator, with the number that a change has to name', async () => {
    const admin = await d.administrator()
    const person = await d.member()
    const seen = async (id: string) => {
      const list = await d.send(admin, 'get', `/users?q=${id}`)
      const detail = await d.send(admin, 'get', `/users/${id}/context`)
      const [item] = list.body.items as Row[]
      return [item, detail.body].map(({ isAdministrator, adminGeneration }: Row) => ({
        isAdministrator,
        adminGeneration,
      }))
    }
    const generation = await d.generationOf(person)
    const member = { isAdministrator: false, adminGeneration: generation }
    expect(await seen(person)).toEqual([member, member])
    expect(await seen(admin.id)).toEqual(
      Array(2).fill({ isAdministrator: true, adminGeneration: admin.generation })
    )
    // What is shown is what a change accepts.
    expect((await d.promote(admin, person, { generation: member.adminGeneration })).status).toBe(
      200
    )
  })

  it('shows that somebody was removed, and answers about them as before', async () => {
    const admin = await d.administrator()
    const person = await d.member()
    const shown = async () => {
      const { status, body } = await d.send(admin, 'get', `/users/${person}/context`)
      return { status, id: body.id, lifecycleState: body.lifecycleState }
    }
    expect(await shown()).toEqual({ status: 200, id: person, lifecycleState: 'active' })
    expect((await d.retire(admin, person)).status).toBe(200)
    expect(await shown()).toEqual({ status: 200, id: person, lifecycleState: 'retired' })
  })

  // ── Old accounts ────────────────────────────────────────────────────────────

  describe('while old accounts administer', () => {
    beforeEach(() => d.use('old'))

    it('in legacy mode promote and demote are refused and retirement is unchanged', async () => {
      const admin = await d.oldAdministrator()
      const person = await memberWithEverything()
      const unified = refusal(409, 'unified_accounts_required')
      expect(await writesNothing(() => d.promote(admin, person.id))).toEqual(unified)
      expect(await writesNothing(() => d.demote(admin, person.id))).toEqual(unified)

      // No generation and no confirmation, and the row is really gone.
      const logged = await d.loggedBy(async () => {
        const body = { reason: 'fixture' }
        expect(
          await d.send(admin, 'delete', `/users/${person.id}`, body, { key: 'fixture-key' })
        ).toEqual({
          status: 200,
          body: { deleted: true, id: person.id },
        })
      })
      expect(await d.person(person.id)).toBeNull()
      const { workflowAudit } = await d.fixture().snapshot(person)
      expect(workflowAudit).toMatchObject([
        { operator_user_id: admin.id, admin_actor_namespace: null },
      ])
      expect(logged).toEqual([
        {
          action: 'retire',
          userId: person.id,
          actorKind: 'control_admin',
          actorId: admin.id,
          generation: null,
        },
      ])
    })

    it('a team administrator removes as before, without a kind and without the new refusal', async () => {
      const team = await d.fixture().seedTeam('team')
      const [manager, person, marked] = [await d.member(), await d.member(), await d.member()]
      await d.fixture().addMembership(team, manager, 'admin')
      for (const id of [person, marked]) await d.fixture().addMembership(team, id, 'member')
      await d.fixture().grantWorkflow(person)
      // Nothing gives the mark while old accounts administer. It would mean nothing.
      await d.db.query('UPDATE users SET is_administrator = true WHERE id = $1', [marked])
      const session = await d.desktopSession(manager)
      for (const id of [person, marked]) {
        expect((await d.removeAsTeamAdmin(session, id)).status).toBe(200)
        expect(await d.person(id)).toBeNull()
      }
      expect(
        await d.rowsOf('trigger_grants_audit', 'operator_user_id = $1', [manager])
      ).toMatchObject([{ operator_user_id: manager, admin_actor_namespace: null }])
    })

    it('does not show who would be an administrator', async () => {
      const admin = await d.oldAdministrator()
      const person = await d.member()
      const list = await d.send(admin, 'get', `/users?q=${person}`)
      const detail = await d.send(admin, 'get', `/users/${person}/context`)
      const [item] = list.body.items as Row[]
      expect(item).toMatchObject({ id: person })
      expect(detail.body).toMatchObject({ id: person })
      for (const answer of [item, detail.body]) {
        expect(answer).not.toHaveProperty('isAdministrator')
        expect(answer).not.toHaveProperty('adminGeneration')
      }
      expect(Object.keys(detail.body).sort()).toEqual(
        ['channels', 'displayName', 'email', 'id', 'name', 'picture'] // as it always was
      )
    })
  })
})

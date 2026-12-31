import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { config } from '../src/config.js'
import { pool, withTransaction } from '../src/db.js'
import { upsertOAuthGrant } from '../src/oauth/store.js'
import type { EffectiveUserAccessPolicy } from '../src/services/access/userAccessPolicy.js'
import { redeemDesktopSignInCode } from '../src/services/auth/oidcDesktopSignInRedeem.js'
import { acceptInvitationById } from '../src/services/directory/membership.js'
import { slackChannelMediumAdapter } from '../src/services/externalChannelMediumAdapters.js'
import { recordDecision } from '../src/services/userApprovalRequestService.js'
import {
  confirmMediumLinkSessionFromReader,
  createMediumLinkSession,
} from '../src/services/workflowApprovalMediumLinkSessionService.js'
import {
  type Administrator,
  type Answer,
  type DesignationDeployments,
  createDesignationDeployments,
} from './helpers/designationDeployment.js'
import {
  CONTEXT_ID,
  DESKTOP_CONFIGURATION_GENERATION,
  DESKTOP_REGISTRATION_ID,
  HOST_NAME,
  type MemberWithAccess,
  RECIPE_NAME,
  RECIPE_NAMESPACE,
} from './helpers/memberAccessFixture.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import { CONSENT_CLIENT, GRANT_KEY, consentToRecipe } from './helpers/personalGrantConsent.js'
import './realPostgres.requirement.js'

// Two requests about the same people at once, with the real routes. The first one is
// held at a known statement, with the locks that it has by then. The second one runs
// until PostgreSQL reports that it waits, or until it is done. Then the first goes on.

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const WAIT_TIMEOUT_MS = 10_000
const SLACK_WORKSPACE = 'T0FIXTURE'
const SLACK_CHANNEL = `${config.communicationChannelsNamespace}/races-slack`

const SESSION_POLICY: EffectiveUserAccessPolicy = Object.freeze({
  policyVersion: '1',
  policyRevision: 'designation-race-fixture',
  acceptV1: true,
  issueV1: true,
  acceptV2: true,
  issueV2: true,
  renewV2: true,
  switchCompatibility: false,
  actionContextV2: false,
  rpcDelegationV2: false,
  minimumClientVersion: null,
  enforceMinimumClient: false,
})

type Stop = (text: string, previous: string) => boolean

const LOCKS_PERSON = /^\s*SELECT 1 FROM users WHERE id = \$1 FOR (SHARE|NO KEY UPDATE|UPDATE)$/
/** The transaction holds all that lockPrincipals takes, and has written nothing. */
const afterPeople: Stop = (text, previous) =>
  LOCKS_PERSON.test(previous) && !LOCKS_PERSON.test(text)
/** The request has passed the guard of the route, and holds nothing. */
const beforeLocks: Stop = text => text.includes('set_config(name')

describeRealPostgres('two changes about the same people at once', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let d: DesignationDeployments
  let running: Promise<unknown>[] = []
  let opened: (() => void)[] = []

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    d = await createDesignationDeployments(databases, 'designation_races')
    for (const mode of ['unified', 'old'] as const) {
      await d.use(mode)
      await d.fixture().seedShared()
    }
    const resources = [
      ['hosts', HOST_NAME, config.hostsNamespace],
      ['contexts', CONTEXT_ID, config.contextsNamespace],
      ['workflowrecipes', RECIPE_NAME, RECIPE_NAMESPACE],
    ] as const
    for (const [plural, name, namespace] of resources) {
      await d.gateway.createResource(plural, { metadata: { name }, spec: {} }, namespace)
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

  beforeEach(async () => {
    await d.use('unified')
    d.waitForLocks(60_000)
  })

  afterEach(async () => {
    for (const open of opened) open()
    opened = []
    await Promise.all(running)
    running = []
  })

  // ── Interleaving ────────────────────────────────────────────────────────────

  function start<T>(work: () => Promise<T>) {
    const state = { done: false }
    const promise = work().finally(() => {
      state.done = true
    })
    running.push(promise.catch(() => undefined))
    return { promise, state }
  }

  async function waiting(): Promise<number> {
    const { rows } = await d.owner().query(
      `SELECT count(DISTINCT l.pid)::int AS waiting
         FROM pg_locks l
         JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE NOT l.granted AND a.datname = current_database()`
    )
    return (rows[0] as { waiting: number }).waiting
  }

  /** Until it waits for a lock (`true`) or is done. */
  async function waitsOrEnds(state: { done: boolean }, waiters = 1): Promise<boolean> {
    const deadline = Date.now() + WAIT_TIMEOUT_MS
    while (!state.done) {
      if ((await waiting()) >= waiters) return true
      if (Date.now() > deadline) throw new Error('timed out: neither waiting nor done')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return false
  }

  /** Starts work that is held at a statement. */
  async function startHeld<T>(work: () => Promise<T>, stop: Stop) {
    const { arrival, release } = d.stopBefore(stop)
    opened.push(release)
    const held = start(work)
    await Promise.race([
      arrival,
      held.promise.then(result => {
        throw new Error(`done before it was held: ${JSON.stringify(result)}`)
      }),
    ])
    return { ...held, release }
  }

  /**
   * Two requests that meet: the second one waits for a lock of the first, so a pair that
   * runs one after the other fails here. `meets` is false where nothing has to wait.
   */
  async function race<A, B>(
    first: () => Promise<A>,
    second: () => Promise<B>,
    { stop = afterPeople, meets = true }: { stop?: Stop; meets?: boolean } = {}
  ): Promise<{ first: A; second: B }> {
    const held = await startHeld(first, stop)
    const later = start(second)
    const waited = await waitsOrEnds(later.state)
    held.release()
    const result = { first: await held.promise, second: await later.promise }
    expect(waited, 'the second request waits for the first').toBe(meets)
    return result
  }

  /** An open transaction of somebody else. */
  async function session() {
    const client = await d.owner().connect()
    let open = true
    await client.query('BEGIN')
    const end = async () => {
      if (!open) return
      open = false
      await client.query('ROLLBACK')
      client.release()
    }
    opened.push(() => void running.push(end()))
    return { query: (text: string, values: unknown[] = []) => client.query(text, values), end }
  }

  // ── People ──────────────────────────────────────────────────────────────────

  const refusal = (status: number, error: string) => ({ status, body: { error } })
  const STALE = { status: 401, body: expect.objectContaining({ error: 'admin_proof_stale' }) }
  const BUSY = { status: 503, body: expect.objectContaining({ error: 'identity_busy' }) }
  const CHANGED = { status: 200, body: expect.objectContaining({ outcome: 'changed' }) }
  const removedAnswer = (id: string) => ({ status: 200, body: expect.objectContaining({ id }) })

  type Remover = 'an administrator' | 'a team administrator'
  type Scene = {
    /** Who is removed, and has one of everything. */
    person: MemberWithAccess
    /** A team that the person has left, and is invited to again. */
    left: string
    /** Who removes them: a member who administers their teams and the deployment. */
    remover: Administrator
    /** Somebody else who administers the deployment. */
    admin: Administrator
    remove: () => Promise<Answer>
  }

  async function scene(by: Remover): Promise<Scene> {
    const f = d.fixture()
    const teams = {
      admin: await f.seedTeam('admin'),
      member: await f.seedTeam('member'),
      left: await f.seedTeam('left'),
    }
    const remover = await d.administrator()
    await f.addMembership(teams.admin, remover.id, 'admin')
    await f.addMembership(teams.member, remover.id, 'admin')
    await f.grantHost(remover.id)
    const person = await f.seedMember('person', 'deleted', teams)
    const admin = await d.administrator()
    const session = await d.desktopSession(remover.id, remover.email)
    const generation = await d.generationOf(person.id)
    return {
      person,
      left: teams.left,
      remover,
      admin,
      remove: () =>
        by === 'an administrator'
          ? d.retire(remover, person.id, { generation })
          : d.removeAsTeamAdmin(session, person.id),
    }
  }

  /** Nothing is left that the person could use, whichever request was last. */
  async function expectNothingLeft(person: MemberWithAccess) {
    expect(await d.person(person.id)).toMatchObject({ state: 'retired', isAdministrator: false })
    const rows = await d.fixture().snapshot(person)
    expect(rows).toMatchObject({
      hosts: [],
      contexts: [],
      workflowGrants: [],
      gfsGrants: [],
      gfsShares: [],
      desktopCodes: [],
    })
    expect(rows.connectors.filter(row => row.grant_kind === 'user')).toEqual([])
    expect(rows.memberships.filter(row => row.status === 'active')).toEqual([])
    expect(rows.sessions.filter(row => row.revoked_at === null)).toEqual([])
  }

  // ── A removal and a write of an administrator ───────────────────────────────

  describe.each(['an administrator', 'a team administrator'] as const)(
    'a removal by %s and',
    by => {
      const save = (admin: Administrator, path: string, body: object) =>
        d.send(admin, 'put', path, body)
      const OF_WHO_REMOVES = 'the Hosts of somebody else, saved by who removes them'
      const WRITES: Record<string, (s: Scene) => Promise<Answer>> = {
        'a list of a Host that loses the person': ({ admin }) =>
          save(admin, `/agents/${HOST_NAME}/users`, { userIds: [] }),
        'the Hosts of the person': ({ admin, person }) =>
          save(admin, `/users/${person.id}/agents`, {
            agentNames: [],
            expectedCurrentAgentNames: [HOST_NAME],
          }),
        'the Contexts of the person': ({ admin, person }) =>
          save(admin, `/users/${person.id}/contexts`, { contextIds: [] }),
        'the list of a workflow recipe that loses the person': ({ admin }) =>
          save(admin, `/workflows/${RECIPE_NAMESPACE}/${RECIPE_NAME}/grants`, { userIds: [] }),
        'the Hosts of who removes them, with an expected list': ({ admin, remover }) =>
          save(admin, `/users/${remover.id}/agents`, {
            agentNames: [],
            expectedCurrentAgentNames: [HOST_NAME],
          }),
        [OF_WHO_REMOVES]: ({ admin, remover }) =>
          save(remover, `/users/${admin.id}/agents`, {
            agentNames: [HOST_NAME],
            expectedCurrentAgentNames: [],
          }),
      }

      it.each(Object.keys(WRITES))('%s: both go through, in both orders', async write => {
        for (const removalFirst of [false, true]) {
          const s = await scene(by)
          const change = () => WRITES[write]!(s)
          // An administrator who saves and removes locks themselves shared both times, and the
          // save is held before it locks the table of the Hosts. The removal passes it by.
          const meets = !(by === 'an administrator' && write === OF_WHO_REMOVES)
          const { first, second } = await (removalFirst
            ? race<Answer, Answer>(s.remove, change)
            : race<Answer, Answer>(change, s.remove, { meets }))
          const [removal, saved] = removalFirst ? [first, second] : [second, first]
          expect(removal).toEqual(removedAnswer(s.person.id))
          // The list that the save expects is gone with the person.
          const outdated = removalFirst && write === 'the Hosts of the person'
          expect(saved.status).toBe(outdated ? 412 : 200)
          await expectNothingLeft(s.person)
        }
      })

      const redeem = ({ person }: Scene) =>
        redeemDesktopSignInCode({
          ...person.desktopCode,
          provider: {
            memberAuthenticationActivated: true,
            registrationId: DESKTOP_REGISTRATION_ID,
            configurationGeneration: DESKTOP_CONFIGURATION_GENERATION,
          } as Parameters<typeof redeemDesktopSignInCode>[0]['provider'],
          contract: 'v2',
          sessionPolicy: SESSION_POLICY,
        })

      it('the person redeems a code of the Desktop app', async () => {
        const late = await scene(by)
        const ended = await race(late.remove, () => redeem(late))
        expect(ended.first).toEqual(removedAnswer(late.person.id))
        expect(ended.second).toMatchObject({ status: 'invalid_code' })
        await expectNothingLeft(late.person)

        const early = await scene(by)
        // The redeem has its code and goes on to the row of the person.
        const redeemed = await race(() => redeem(early), early.remove, {
          stop: (_text, previous) => /DELETE FROM oidc_desktop_sign_in_codes/.test(previous),
        })
        expect(redeemed.first).toMatchObject({ status: 'signed_in' })
        expect(redeemed.second).toEqual(removedAnswer(early.person.id))
        await expectNothingLeft(early.person)
      })

      const consent = ({ person }: Scene) =>
        consentToRecipe({ db: pool, runInTransaction: withTransaction }, person.id)

      it('the consent of the person to a connector comes back', async () => {
        const late = await scene(by)
        const ended = await race(late.remove, () => consent(late))
        expect(ended.first).toEqual(removedAnswer(late.person.id))
        expect(ended.second.result).toEqual({ kind: 'context_membership_denied' })
        await expectNothingLeft(late.person)

        const early = await scene(by)
        expect((await consent(early)).result.kind).toBe('ok')
        // The second consent holds the stored grant and goes on to the row of the person.
        const stored = await race(() => consent(early), early.remove, {
          stop: text => /^\s*SELECT 1 FROM users\b[\s\S]*FOR SHARE\s*$/.test(text),
        })
        expect(stored.first.result.kind).toBe('ok')
        expect(stored.second).toEqual(removedAnswer(early.person.id))
        await expectNothingLeft(early.person)
      })

      it('retire racing a channel link does not deadlock', async () => {
        for (const removalFirst of [false, true]) {
          const s = await scene(by)
          const { nonce } = await createMediumLinkSession({
            userId: s.person.id,
            medium: 'slack',
            providerWorkspaceId: SLACK_WORKSPACE,
            communicationChannelRef: SLACK_CHANNEL,
          })
          const account = `U${randomUUID().slice(0, 8).toUpperCase()}`
          const link = () =>
            confirmMediumLinkSessionFromReader({
              nonce,
              identity: {
                medium: 'slack',
                providerUserId: account,
                providerWorkspaceId: SLACK_WORKSPACE,
                providerDirectoryUserId: null,
                providerChannelId: 'D0FIXTURE',
                communicationChannelRef: SLACK_CHANNEL,
              },
              adapter: slackChannelMediumAdapter,
            })
          // The link holds the row of the person when it goes on to the identity.
          const { first, second } = await (removalFirst
            ? race<unknown, unknown>(s.remove, link)
            : race<unknown, unknown>(link, s.remove, {
                stop: (_text, previous) =>
                  /FROM users[\s\S]*FOR (SHARE|UPDATE|NO KEY UPDATE)/.test(previous),
              }))
          const [removal, linked] = removalFirst ? [first, second] : [second, first]
          expect(removal).toEqual(removedAnswer(s.person.id))
          expect(linked).toMatchObject({ ok: !removalFirst })
          await expectNothingLeft(s.person)
          expect(
            await d.rowsOf(
              'workflow_approval_medium_accounts',
              'user_id = $1 AND disabled_at IS NULL',
              [s.person.id]
            )
          ).toEqual([])
        }
      })

      const locked =
        (table: string): Stop =>
        (_text, previous) =>
          new RegExp(`FROM ${table}\\b[\\s\\S]*FOR (NO KEY )?UPDATE`).test(previous)
      const ACCEPTS = 'the person accepts an invitation'
      const LEFT_TEAM = 'a team that the person has left is deleted'
      type Other = { write: (s: Scene) => Promise<object>; stop: Stop; done: object; late: object }
      const OTHERS: Record<string, Other> = {
        [ACCEPTS]: {
          write: ({ person }) => acceptInvitationById([], person.email, person.invitations.pending),
          stop: locked('invitations'),
          done: { data: { accepted: true } },
          late: { error: 'user_retired' },
        },
        'the person decides about a request': {
          write: ({ person }) =>
            recordDecision(person.approvals.pending, 'deny', { userId: person.id }),
          stop: locked('workflow_approval_requests'),
          done: { ok: true },
          late: { ok: false, error: 'not_pending' },
        },
        [LEFT_TEAM]: {
          write: ({ admin, left }) => d.send(admin, 'delete', `/teams/${left}`),
          stop: locked('team_members'),
          done: { status: 200 },
          late: { status: 200 },
        },
      }

      it.each(Object.keys(OTHERS))('%s: no deadlock, in both orders', async name => {
        const { write, stop, done, late } = OTHERS[name]!
        const s = await scene(by)
        const before = await race(() => write(s), s.remove, { stop })
        expect(before.first).toMatchObject(done)
        // The person has a new team then, which the team administrator does not control.
        const mayNot = by === 'a team administrator' && name === ACCEPTS
        expect(before.second).toEqual(
          mayNot ? refusal(403, 'forbidden_uncontrolled_teams') : removedAnswer(s.person.id)
        )
        if (!mayNot) await expectNothingLeft(s.person)

        const other = await scene(by)
        const after = await race(other.remove, () => write(other), { meets: name !== LEFT_TEAM })
        expect(after.first).toEqual(removedAnswer(other.person.id))
        expect(after.second).toMatchObject(late)
        await expectNothingLeft(other.person)
      })

      it('somebody stores something about the person and then changes them', async () => {
        const s = await scene(by)
        const other = await session()
        await other.query(
          `INSERT INTO user_agents (user_id, agent_name) VALUES ($1, 'another-host')`,
          [s.person.id]
        )
        const removal = start(s.remove)
        expect(await waitsOrEnds(removal.state)).toBe(true)
        // Without a deadlock: the removal has no lock on the row yet.
        await other.query('UPDATE users SET updated_at = now() WHERE id = $1', [s.person.id])
        await other.end()
        expect(await removal.promise).toEqual(removedAnswer(s.person.id))
      })

      it('a limit that is reached answers identity_busy, with nothing half done', async () => {
        const s = await scene(by)
        d.waitForLocks(200)
        const refresh = await session()
        await refresh.query(`SELECT 1 FROM oauth_grants WHERE user_id = $1 FOR UPDATE`, [
          s.person.id,
        ])
        const before = await d.fixture().snapshot(s.person)
        expect(await s.remove()).toEqual(BUSY)
        expect(await d.fixture().snapshot(s.person)).toEqual(before)
        await refresh.end()
        expect(await s.remove()).toEqual(removedAnswer(s.person.id))
      })
    }
  )

  it('a removal and the person, an administrator, who revokes their own connector', async () => {
    for (const removalFirst of [false, true]) {
      const s = await scene('an administrator')
      await upsertOAuthGrant(d.db, GRANT_KEY, {
        grantKind: 'user',
        ownerKind: 'recipe',
        recipeNamespace: config.sandboxNamespace,
        recipeName: RECIPE_NAME,
        userId: s.person.id,
        oauthClientId: CONSENT_CLIENT,
        provider: 'google',
        accessToken: 'fixture-access-token',
        refreshToken: 'fixture-refresh-token',
      })
      const person = await d.administrator(s.person.id)
      const remove = () => d.retire(s.remover, person.id)
      const revoke = () =>
        d.send(
          person,
          'delete',
          `/recipes/${RECIPE_NAME}/oauth/${CONSENT_CLIENT}/user-grants/${person.id}`
        )
      const { first, second } = await (removalFirst
        ? race<Answer, Answer>(remove, revoke)
        : race<Answer, Answer>(revoke, remove))
      const [removal, revoked] = removalFirst ? [first, second] : [second, first]
      expect(removal).toEqual(removedAnswer(person.id))
      expect(revoked).toEqual(removalFirst ? STALE : { status: 204, body: {} })
    }
  })

  it('a removal that waits for a connector stops what concerns the person, and no other save', async () => {
    const s = await scene('an administrator')
    const other = await d.member()
    const refresh = await session()
    await refresh.query(`SELECT 1 FROM oauth_grants WHERE user_id = $1 FOR UPDATE`, [s.person.id])
    const removal = start(s.remove)
    expect(await waitsOrEnds(removal.state)).toBe(true)

    const save = (id: string) =>
      d.send(s.admin, 'put', `/users/${id}/contexts`, { contextIds: [CONTEXT_ID] })
    expect((await save(other)).status).toBe(200)
    expect(await waiting()).toBe(1)

    const promotion = start(() => d.promote(s.admin, other))
    expect(await waitsOrEnds(promotion.state, 2)).toBe(true)
    const ofThePerson = start(() => save(s.person.id))
    expect(await waitsOrEnds(ofThePerson.state, 3)).toBe(true)

    await refresh.end()
    expect(await removal.promise).toEqual(removedAnswer(s.person.id))
    expect(await promotion.promise).toEqual(CHANGED)
    expect((await ofThePerson.promise).status).toBe(200)
    expect(await d.person(s.person.id)).toMatchObject({ state: 'retired' })
  })

  // ── Administrators against each other ───────────────────────────────────────

  describe('two administrators', () => {
    async function onlyTwo() {
      const [one, two] = [await d.administrator(), await d.administrator()]
      await d.db.query(
        `UPDATE users SET is_administrator = false WHERE is_administrator AND id <> ALL($1::uuid[])`,
        [[one.id, two.id]]
      )
      return [one, two] as const
    }
    const administrators = async () =>
      (await d.rowsOf('users', `is_administrator AND lifecycle_state = 'active'`)).map(
        row => row.id
      )

    it('two administrators demoting each other leaves exactly one administrator', async () => {
      for (const turned of [false, true]) {
        const pair = await onlyTwo()
        const [one, two] = turned ? [pair[1], pair[0]] : pair
        const { first, second } = await race(
          () => d.demote(one, two.id),
          () => d.demote(two, one.id)
        )
        expect([first, second]).toEqual([CHANGED, STALE])
        expect(await administrators()).toEqual([one.id])
      }
    })

    it('two administrators removing each other leaves exactly one administrator', async () => {
      for (const turned of [false, true]) {
        const pair = await onlyTwo()
        const [one, two] = turned ? [pair[1], pair[0]] : pair
        const { first, second } = await race(
          () => d.retire(one, two.id),
          () => d.retire(two, one.id)
        )
        expect([first, second]).toEqual([removedAnswer(two.id), STALE])
        expect(await administrators()).toEqual([one.id])
      }
    })

    it('one of two changes of the same person is refused', async () => {
      const [one, two] = await onlyTwo()
      const person = await d.member()
      const { first, second } = await race(
        () => d.promote(one, person),
        () => d.promote(two, person)
      )
      expect([first, second]).toEqual([CHANGED, refusal(409, 'target_changed')])
    })

    it('demoted between the guard and the effect: nothing is written', async () => {
      for (const action of [d.promote, d.demote, d.retire]) {
        const [one, two] = await onlyTwo()
        const person = await d.member()
        const held = await startHeld(() => action(two, person), beforeLocks)
        expect(await d.demote(one, two.id)).toEqual(CHANGED)
        const { tables } = await d.changesOf(async () => {
          held.release()
          expect(await held.promise).toEqual(STALE)
        })
        expect(tables).toEqual([])
      }
    })
  })

  // ── Team administrators ─────────────────────────────────────────────────────

  it('a promotion and a removal by a team administrator: whoever is first decides', async () => {
    const promoted = await scene('a team administrator')
    const early = await race(() => d.promote(promoted.admin, promoted.person.id), promoted.remove)
    expect([early.first, early.second]).toEqual([CHANGED, refusal(403, 'target_is_administrator')])

    const removed = await scene('a team administrator')
    const late = await race(removed.remove, () => d.promote(removed.admin, removed.person.id))
    expect([late.first, late.second]).toEqual([
      removedAnswer(removed.person.id),
      refusal(409, 'target_retired'),
    ])
  })

  it('two team administrators remove each other: one of them stays', async () => {
    const team = await d.fixture().seedTeam('team')
    const [one, two] = [await d.member(), await d.member()]
    const sessions = [await d.desktopSession(one), await d.desktopSession(two)] as const
    for (const id of [one, two]) await d.fixture().addMembership(team, id, 'admin')
    const { first, second } = await race(
      () => d.removeAsTeamAdmin(sessions[0], two),
      () => d.removeAsTeamAdmin(sessions[1], one)
    )
    expect(first).toEqual(removedAnswer(two))
    expect(second.status).toBe(403)
    expect(await d.person(one)).toMatchObject({ state: 'active' })
  })

  it('somebody without the rights is refused at once, and stops nobody', async () => {
    const s = await scene('a team administrator')
    const target = await d.administrator(s.person.id)
    const stranger = await d.member()
    const colleague = await d.member()
    await d.fixture().addMembership(await d.fixture().seedTeam('other'), stranger, 'admin')
    await d.fixture().addMembership([...s.person.roles.keys()][0]!, colleague, 'member')
    const answers = {
      [stranger]: refusal(403, 'forbidden_uncontrolled_teams'),
      [colleague]: refusal(403, 'forbidden_uncontrolled_teams'),
      [s.remover.id]: refusal(403, 'target_is_administrator'),
    }
    const connector = await session()
    await connector.query(`SELECT 1 FROM oauth_grants WHERE user_id = $1 FOR UPDATE`, [target.id])

    for (const [asking, answer] of Object.entries(answers)) {
      const token = await d.desktopSession(asking)
      const removal = start(() => d.removeAsTeamAdmin(token, target.id))
      const removalWaits = await waitsOrEnds(removal.state)
      const other = await d.member()
      const save = start(() =>
        d.send(target, 'put', `/users/${other}/contexts`, { contextIds: [CONTEXT_ID] })
      )
      const saveWaits = await waitsOrEnds(save.state, removalWaits ? 2 : 1)
      expect({ removalWaits, saveWaits }).toEqual({ removalWaits: false, saveWaits: false })
      expect(await removal.promise).toEqual(answer)
      expect((await save.promise).status).toBe(200)
    }
  })

  describe('a removal by a team administrator that loses a deadlock', () => {
    /**
     * Somebody holds the row of the person and waits for a table that the removal has
     * locked. Then the removal goes on to that row. PostgreSQL ends the one that looks
     * for the deadlock first, and each looks once, a while after it began to wait. So
     * the other one waits before the removal does, and looks long after it.
     */
    async function deadlocked(): Promise<{ answer: Answer; person: MemberWithAccess }> {
      const s = await scene('a team administrator')
      const other = await session()
      await other.query(`SET LOCAL deadlock_timeout = '60s'`)
      await other.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [s.person.id])
      const removal = await startHeld(s.remove, (_text, previous) =>
        /^\s*LOCK TABLE user_agents\b/.test(previous)
      )
      const table = start(() => other.query('LOCK TABLE user_agents IN ACCESS EXCLUSIVE MODE'))
      expect(await waitsOrEnds(table.state)).toBe(true)
      removal.release()
      const answer = await removal.promise
      await table.promise
      await other.end()
      return { answer, person: s.person }
    }

    it('answers identity_busy with unified accounts', async () => {
      const { answer, person } = await deadlocked()
      expect(answer).toEqual(BUSY)
      expect(await d.person(person.id)).toMatchObject({ state: 'active' })
    })

    it('answers identity_busy too while the floor has not arrived in the pod', async () => {
      d.mountFloor('absent')
      expect((await deadlocked()).answer).toEqual(BUSY)
    })

    it('answers removal_busy while old accounts administer', async () => {
      await d.use('old')
      const { answer, person } = await deadlocked()
      expect(answer).toEqual({
        status: 503,
        body: expect.objectContaining({
          error: 'removal_busy',
          message: expect.stringMatching(/^Nothing was changed\./),
        }),
      })
      expect(await d.person(person.id)).toMatchObject({ state: 'active' })
    })
  })
})

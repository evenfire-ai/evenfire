import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { config } from '../src/config.js'
import { pool as corePool, rateLimitPool, withTransaction } from '../src/db.js'
import { deleteControlAdmin } from '../src/services/adminAuthService.js'
import { grantOpenChannelAgentsToNewUser } from '../src/services/directory/newUserChannelGrants.js'
import { listExclusions } from '../src/services/externalChannelExclusionService.js'
import {
  type ActingAdmin,
  type AdminAccount,
  type AdminActor,
  actingAdmin,
  actorFromRequest,
  resolveActorLabel,
} from '../src/services/identity/adminActor.js'
import { lockPrincipals } from '../src/services/identity/principalLocks.js'
import { deleteGrant, upsertGrant } from '../src/services/pluginWorkloadSdkDb.js'
import { HccAdministrativeOutcomeBindingResolver } from '../src/services/tracing/adminOperationBindingResolver.js'
import { runWithAdministrativeRequestContext } from '../src/services/tracing/adminOperationContext.js'
import {
  ControlApiAdministrativeOperationService,
  PostgresAdministrativeIntentLookup,
} from '../src/services/tracing/adminOperationService.js'
import { AdministrativeEventService } from '../src/services/tracing/administrativeEvents.js'
import { appendControlApiPermissionEventsInTransaction } from '../src/services/tracing/controlApiPermissionEvents.js'
import { GovernedEventDetailService } from '../src/services/tracing/governedEventDetailService.js'
import { operatorIdentitySql } from '../src/services/tracing/operatorIdentitySql.js'
import { PostgresGovernedEventReadRepository } from '../src/services/tracing/postgresGovernedEventReadRepository.js'
import { archiveTerminalRuns } from '../src/services/workflowRunsArchiveService.js'
import { listAuditRunsByRecipe } from '../src/services/workflows/workflowRunReadService.js'
import {
  signAdminToken,
  signCanonicalAdminToken,
  verifyAdminToken,
} from '../src/utils/auth/adminAuthToken.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'
import { exclusionFixtures } from './helpers/externalChannelExclusionAdminFixtures.js'
import { MigrationDatabases, runInitDb } from './helpers/migrationDatabases.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import { MockGateway } from './mockGateway.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const DEPLOYMENT = 'fixture-deployment'
const RECIPE_NAMESPACE = config.sandboxNamespace
const RECIPE = 'fixture-recipe'
const AGENT = 'fixture-agent'
const CONTEXT = 'fixture-context'
const WORKSPACE = 'T0FIXTURE1'
const FINISHED_AT = '2025-12-01T00:00:00Z'
const KIND_COLUMN = /^(operator_identity_namespace|(created|reverted)_by_type|admin_actor_\w+)$/
const HCC = {
  kind: 'hcc_internal_control',
  sourceService: 'host-context-controller',
  serviceSub: 'hcc-provisioner',
  credentialId: 'fixture',
  allowedKinds: ['linked_outcome'],
} as const
/**
 * What the writers stored in the revision before the kinds existed, recorded
 * there. When a row changes on purpose, change the file by hand: a recording of
 * the code under test would prove nothing.
 */
const BEFORE_KINDS = new URL('./fixtures/adminWritesBeforeKinds.json', import.meta.url)

type Row = Record<string, unknown>
type Session = { id: string; token: string; actor: ActingAdmin }

describeRealPostgres('who acted, as history keeps it, on real PostgreSQL', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let floors: string
  let owner: Pool
  let serving: Pool
  let app: Express
  let fixtures: ReturnType<typeof exclusionFixtures>
  /** One id that is an old administrator account and also a member account. */
  let sharedId: string

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    const database = await databases.create('typed_history')
    owner = database.pool
    await runInitDb(owner)
    fixtures = exclusionFixtures(owner)

    serving = new Pool({
      connectionString: database.url.toString(),
      options: '-c role=control_api_runtime',
    })
    vi.spyOn(corePool, 'connect').mockImplementation((() =>
      serving.connect()) as typeof corePool.connect)
    vi.spyOn(corePool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
      serving.query(...args)) as typeof corePool.query)
    vi.spyOn(rateLimitPool, 'query').mockImplementation(((...args: Parameters<Pool['query']>) =>
      serving.query(...args)) as typeof rateLimitPool.query)

    floors = await mkdtemp(join(tmpdir(), 'typed-history-floor-'))
    await writeFile(join(floors, 'identityAuthority'), 'canonical')
    await writeFile(join(floors, 'deploymentId'), DEPLOYMENT)

    const gateway = new MockGateway()
    await gateway.createResource(
      'workflowrecipes',
      {
        metadata: { name: RECIPE, namespace: RECIPE_NAMESPACE },
        spec: {
          workloads: [{ id: 'svc', type: 'deployment', image: 'fixture:latest' }],
          triggers: { onDemand: { requiresApproval: false } },
        },
      } as never,
      RECIPE_NAMESPACE
    )
    // An agent or a context that the cluster does not know cannot be given or taken.
    for (const name of [AGENT, `${AGENT}-batch`])
      await gateway.createResource('hosts', { metadata: { name }, spec: {} }, config.hostsNamespace)
    await gateway.createResource(
      'contexts',
      { metadata: { name: CONTEXT }, spec: {} },
      config.contextsNamespace
    )
    app = createApp(gateway as never)

    sharedId = await member('Shared Member', true)
    await oldAccount(sharedId, 'shared-old-account')
  }, 120_000)

  afterAll(async () => {
    try {
      vi.restoreAllMocks()
      if (serving) await endPoolAndWaitForClients(serving)
      await databases?.close(database => adminPool.query(`DROP DATABASE IF EXISTS ${database}`))
      if (floors) await rm(floors, { recursive: true, force: true })
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(legacyMode)

  // ── The deployment and its people ─────────────────────────────────────────

  async function record(mode: 'legacy' | 'canonical') {
    await owner.query('DELETE FROM identity_authority')
    await owner.query(
      `INSERT INTO identity_authority (singleton, mode, setup_state, deployment_id)
       VALUES (true, $1, 'initialized', $2)`,
      [mode, mode === 'canonical' ? DEPLOYMENT : null]
    )
  }

  async function canonicalMode() {
    config.identityFloorDir = floors
    await record('canonical')
  }

  async function legacyMode() {
    config.identityFloorDir = join(floors, 'absent')
    await record('legacy')
  }

  async function member(name: string, isAdministrator = false): Promise<string> {
    const result = await owner.query(
      'INSERT INTO users (email, name, is_administrator) VALUES ($1, $2, $3) RETURNING id',
      [`fixture-${randomUUID()}@example.test`, name, isAdministrator]
    )
    return (result.rows[0] as { id: string }).id
  }

  async function team(): Promise<string> {
    const result = await owner.query('INSERT INTO teams (name) VALUES ($1) RETURNING id', [
      `fixture-${randomUUID()}`,
    ])
    return (result.rows[0] as { id: string }).id
  }

  async function oldAccount(id: string, username: string): Promise<string> {
    await owner.query(
      `INSERT INTO control_admin_users (id, username, password_hash, role, status, session_version)
       VALUES ($1, $2, 'fixture', 'admin', 'active', 4)`,
      [id, username]
    )
    return id
  }

  const session = (id: string, token: string): Session => ({
    id,
    token,
    actor: actingAdmin(verifyAdminToken(token)!),
  })

  async function signedInAsMember(userId: string): Promise<Session> {
    const { rows } = await owner.query(
      'SELECT admin_authority_generation::text AS generation FROM users WHERE id = $1',
      [userId]
    )
    return session(
      userId,
      signCanonicalAdminToken(userId, (rows[0] as { generation: string }).generation)
    )
  }

  const signedInAsOldAccount = (id: string) => session(id, signAdminToken(id, 'admin', 4))

  // ── Requests and rows ─────────────────────────────────────────────────────

  const send = (
    admin: Session,
    method: 'post' | 'put' | 'delete',
    path: string,
    body: object = {},
    headers: Record<string, string> = {}
  ) =>
    request(app)
      [method](`/api/v1${path}`)
      .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${admin.token}`)
      .set(headers)
      .send(body)

  /** Whole rows, so that a column nobody thought of is compared too. */
  async function rowsOf(table: string, where: string, values: unknown[]): Promise<Row[]> {
    const { rows } = await owner.query(
      `SELECT to_jsonb(t) AS stored FROM ${table} t WHERE ${where}`,
      values
    )
    return rows.map(row => (row as { stored: Row }).stored)
  }

  /** Calls a service as a request of the administrator does. */
  const inRequestOf = <T>(admin: Session, work: () => Promise<T>) =>
    runWithAdministrativeRequestContext(
      {
        operatorSub: admin.id,
        requestId: null,
        actor: actorFromRequest(verifyAdminToken(admin.token)!),
      },
      work
    )

  /** The administrative events that `work` adds. */
  async function eventsOf(work: () => PromiseLike<unknown>): Promise<Row[]> {
    const { rows } = await owner.query(
      'SELECT COALESCE(max(ingest_sequence), 0)::text AS last FROM administrative_events'
    )
    await work()
    return rowsOf(
      'administrative_events',
      'ingest_sequence > $1::bigint ORDER BY ingest_sequence',
      [(rows[0] as { last: string }).last]
    )
  }

  async function readAs(eventId: string) {
    const repository = new PostgresGovernedEventReadRepository(owner)
    const highWatermark = await repository.captureHighWatermark()
    const listed = (
      await repository.readAfter({
        scope: { kind: 'stream' },
        families: ['administrative'],
        // The newest page, so that the events of the other tests push nothing off it.
        order: 'latest',
        afterSequence: String(BigInt(highWatermark) + 1n),
        highWatermark,
        limit: 200,
        occurredFrom: null,
        occurredTo: null,
        filters: {},
      })
    ).find(event => event.eventId === eventId)!
    const { operatorHuman } = (await new GovernedEventDetailService(owner).administrative(eventId))!
    const seen = {
      kind: listed.operatorPrincipalKind,
      id: listed.operatorPrincipalId,
      name: listed.operatorDisplayName,
    }
    // The list and the detail are two queries, and both have to name the same person.
    expect({
      kind: operatorHuman.principalKind,
      id: operatorHuman.principalId,
      name: operatorHuman.displayName,
    }).toEqual(seen)
    return { ...seen, status: operatorHuman.status, userId: operatorHuman.userId }
  }

  /** Writes an event of `actor`, as a member's request or a command does. */
  const append = (actor: string | AdminActor, operatorKind?: 'control_admin' | 'platform_user') =>
    withTransaction(db =>
      appendControlApiPermissionEventsInTransaction(db, {
        operatorSub: actor,
        operatorKind,
        changes: [
          {
            action: 'grant',
            resourceClass: 'agent_access',
            resourceRef: 'agent:fixture',
            subject: { kind: 'service', id: 'fixture' },
          },
        ],
      })
    )

  async function eventBy(
    actor: string | AdminActor,
    operatorKind: 'control_admin' | 'platform_user'
  ): Promise<Row> {
    const [event] = await eventsOf(() => append(actor, operatorKind))
    return event!
  }

  /** What each writer stores for one administrator, one entry for each place; see `comparable`. */
  async function everyWrite(admin: Session): Promise<Record<string, Row[]>> {
    const memberId = await fixtures.member()
    const teamId = await team()
    const recipe = `${RECIPE_NAMESPACE}/${RECIPE}`
    const stored: Record<string, Row[]> = {}

    const exclusions = `/admin/users/${memberId}/external-channel-exclusions`
    const created = await send(admin, 'post', exclusions, {
      scope: { kind: 'slack_workspace', providerScopeId: WORKSPACE },
    }).expect(201)
    await send(admin, 'delete', `${exclusions}/${created.body.id}`).expect(204)
    stored.exclusion = await rowsOf('external_channel_exclusions', 'id = $1', [created.body.id])

    const key = { medium: 'slack' as const, providerScopeId: WORKSPACE }
    const linkedMember = await fixtures.member()
    const mediums = `/admin/users/${linkedMember}/workflow-approval-mediums`
    const alone = await fixtures.identity(linkedMember, {
      ...key,
      providerAccountId: `account-${randomUUID()}`,
    })
    await send(admin, 'delete', `${mediums}/identities/${alone}`).expect(204)
    stored.endedIdentity = await rowsOf('external_channel_exclusions', 'user_id = $1', [
      linkedMember,
    ])
    const accountMember = await fixtures.member()
    const { accountId } = await fixtures.link(accountMember, {
      ...key,
      providerAccountId: `account-${randomUUID()}`,
    })
    await send(
      admin,
      'delete',
      `/admin/users/${accountMember}/workflow-approval-mediums/${accountId}`
    ).expect(204)
    stored.endedAccount = await rowsOf('external_channel_exclusions', 'user_id = $1', [
      accountMember,
    ])

    stored.agentUsers = await eventsOf(() =>
      send(admin, 'put', `/admin/agents/${AGENT}/users`, { userIds: [memberId] }).expect(200)
    )
    stored.agentTeams = await eventsOf(() =>
      send(admin, 'put', `/admin/agents/${AGENT}/teams`, { teamIds: [teamId] }).expect(200)
    )
    stored.agentGrants = await eventsOf(() =>
      send(admin, 'post', `/admin/agents/${AGENT}-batch/grants`, {
        userIds: [memberId],
        teamIds: [],
      }).expect(200)
    )
    stored.userAgents = await eventsOf(() =>
      send(admin, 'put', `/admin/users/${memberId}/agents`, {
        agentNames: [],
        expectedCurrentAgentNames: [AGENT, `${AGENT}-batch`],
      }).expect(200)
    )
    stored.teamAgents = await eventsOf(() =>
      send(admin, 'put', `/admin/teams/${teamId}/agents`, {
        agentNames: [],
        expectedCurrentAgentNames: [AGENT],
      }).expect(200)
    )
    stored.userContexts = await eventsOf(() =>
      send(admin, 'put', `/admin/users/${memberId}/contexts`, { contextIds: [CONTEXT] }).expect(200)
    )
    stored.teamContexts = await eventsOf(() =>
      send(admin, 'put', `/admin/teams/${teamId}/contexts`, { contextIds: [CONTEXT] }).expect(200)
    )
    stored.teamMember = await eventsOf(async () => {
      const members = `/admin/teams/${teamId}/members`
      await send(admin, 'post', members, { userId: memberId, role: 'member' }).expect(200)
      await request(app)
        .patch(`/api/v1${members}/${memberId}/role`)
        .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${admin.token}`)
        .send({ role: 'admin' })
        .expect(200)
      await send(admin, 'delete', `${members}/${memberId}`).expect(200)
    })
    stored.newUser = await eventsOf(() =>
      inRequestOf(admin, () =>
        withTransaction(db =>
          grantOpenChannelAgentsToNewUser({
            db,
            userId: memberId,
            operatorSub: admin.actor,
            openChannelAgents: [
              { agentName: `${AGENT}-open`, channelName: 'fixture', contextRef: null },
            ],
          })
        )
      )
    )

    const grants = `/admin/workflows/${recipe}`
    stored.triggerEvents = await eventsOf(async () => {
      await send(admin, 'put', `${grants}/grants`, { userIds: [memberId] }).expect(200)
      await send(admin, 'put', `${grants}/grants`, { userIds: [] }).expect(200)
      await send(admin, 'put', `${grants}/team-grants`, { teamIds: [teamId] }).expect(200)
      await send(admin, 'put', `${grants}/team-grants`, { teamIds: [] }).expect(200)
      const allowed = `/admin/workflow-recipes/${recipe}/allowed-teams/${teamId}`
      await send(admin, 'put', allowed).expect(200)
      await send(admin, 'delete', allowed).expect(200)
    })
    stored.triggerGrants = await rowsOf(
      'trigger_grants_audit',
      'target_user_id = $1 ORDER BY action',
      [memberId]
    )
    stored.teamTriggerGrants = await rowsOf(
      'team_workflow_grants_audit',
      't::text LIKE $1 ORDER BY action',
      [`%${teamId}%`]
    )
    stored.approvalTeams = await rowsOf(
      'workflow_recipe_allowed_teams_audit',
      'target_team_id = $1 ORDER BY action',
      [teamId]
    )

    const run = await send(
      admin,
      'post',
      `${grants}/trigger`,
      {},
      { 'Idempotency-Key': randomUUID() }
    )
    expect(run.status).toBe(201)
    const runId = (
      await rowsOf('workflow_runs', 'actor_id = $1 AND completed_at IS NULL', [admin.id])
    )[0]!.run_id as string
    stored.run = await rowsOf('workflow_runs', 'run_id = $1', [runId])
    await owner.query(
      `UPDATE workflow_runs
          SET phase = 'Succeeded', started_at = $2, completed_at = $2, ttl_seconds_after_finished = 0
        WHERE run_id = $1`,
      [runId, FINISHED_AT]
    )
    expect(await archiveTerminalRuns(new MockGateway() as never)).toBe(1)
    stored.archivedRun = await rowsOf('workflow_runs_audit', 'run_id = $1', [runId])

    const folder = (
      await owner.query(
        `INSERT INTO gfs_resources (drive, name, kind)
         VALUES ($1, 'root', 'directory') RETURNING resource_id AS id`,
        [`fixture-${randomUUID()}`]
      )
    ).rows[0] as { id: string }
    const drive = (await rowsOf('gfs_resources', 'resource_id = $1', [folder.id]))[0]!.drive
    stored.fileEvents = await eventsOf(() =>
      send(admin, 'put', '/gfs/grants', {
        drive,
        resourceId: folder.id,
        subject: { type: 'user', id: memberId },
        permissions: ['read'],
        inherit: true,
      }).expect((answer: { status: number }) => {
        expect(answer.status).toBeLessThan(300)
      })
    )
    stored.fileAudit = await rowsOf('gfs_audit', 'gfs_uri = $1', [`gfs://${drive}/${folder.id}`])

    const model = `fixture-${randomUUID()}`
    await send(admin, 'post', '/admin/llm-models', { provider: 'anthropic', model }).expect(201)
    await owner.query('UPDATE llm_allowed_models SET stale = true WHERE model = $1', [model])
    const { rows: episodes } = await owner.query(
      'SELECT stale_episode AS episode FROM llm_allowed_models WHERE model = $1',
      [model]
    )
    const item = { provider: 'anthropic', model, kind: 'stale_model_referenced' }
    await send(admin, 'post', '/admin/attention/ack', {
      ...item,
      episode: (episodes[0] as { episode: number }).episode,
      consumerKeys: [],
    }).expect(200)
    stored.acknowledgement = [
      (await rowsOf('llm_allowed_models', 'model = $1', [model]))[0]!.attention_ack as Row,
    ]
    await send(admin, 'delete', '/admin/attention/ack', item).expect(204)
    stored.modelAudit = await rowsOf('llm_allowed_models_audit', 'model = $1 ORDER BY action', [
      model,
    ])
    await send(admin, 'put', '/admin/llm-providers/openai/catalog-policy', {
      auto_enable: true,
    }).expect(200)
    stored.catalogPolicy = await rowsOf('llm_provider_catalog_settings', `provider = 'openai'`, [])

    stored.pluginEvents = await eventsOf(() =>
      inRequestOf(admin, async () => {
        const grant = await upsertGrant(
          {
            recipeNamespace: RECIPE_NAMESPACE,
            recipeName: `fixture-${randomUUID()}`,
            capabilityFamily: 'promptBridge',
            provider: 'anthropic',
            allowedCallers: ['svc'],
          },
          admin.actor
        )
        stored.pluginGrant = await rowsOf('plugin_workload_sdk_grants', 'id = $1', [grant.id])
        await deleteGrant(grant.id, grant.recipeNamespace, grant.recipeName, admin.actor)
      })
    )
    return comparable(stored, {
      ADMINISTRATOR: admin.id,
      MEMBER: memberId,
      LINKED_MEMBER: linkedMember,
      ACCOUNT_MEMBER: accountMember,
      TEAM: teamId,
      RUN: runId,
      FOLDER: folder.id,
    })
  }

  /**
   * The rows without what differs from run to run. The ids in `names` stay
   * recognisable. Any other id becomes `UUID`, a time `TIME`, a running number
   * `NUMBER` and a hash `SHA256`: a test of its own compares the event hashes.
   * `empty` lists the columns without a value, so that a column which is no
   * longer empty, or no longer filled, shows.
   */
  function comparable(
    stored: Record<string, Row[]>,
    names: Record<string, string>
  ): Record<string, Row[]> {
    const text = (value: string) =>
      Object.entries(names)
        .reduce((result, [name, id]) => result.replaceAll(id, name), value)
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'UUID')
        .replace(/\b[0-9a-f]{64}\b/g, 'SHA256')
        .replace(/\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)?/g, 'TIME')
        .replace(/^gfs_audit:\d+$/, 'gfs_audit:NUMBER')
    const plain = (value: unknown, name: string): unknown => {
      if (typeof value === 'string') return text(value)
      if (typeof value === 'number' && /sequence|(^|_)(id|no)$/.test(name)) return 'NUMBER'
      if (Array.isArray(value)) return value.map(item => plain(item, name))
      if (value === null || typeof value !== 'object') return value
      return Object.fromEntries(
        Object.entries(value).map(([column, item]) => [column, plain(item, column)])
      )
    }
    const row = (columns: Row): Row => {
      const isEmpty = (column: string) => columns[column] === null
      const all = Object.keys(columns).sort()
      return {
        ...Object.fromEntries(
          all
            .filter(column => !isEmpty(column))
            .map(column => [column, plain(columns[column], column)])
        ),
        empty: all.filter(isEmpty).join(' '),
      }
    }
    return Object.fromEntries(Object.entries(stored).map(([place, rows]) => [place, rows.map(row)]))
  }

  const beforeKinds = async () =>
    JSON.parse(await readFile(BEFORE_KINDS, 'utf8')) as {
      rows: Record<string, Row[]>
      eventHashes: Record<string, string>
    }

  // ── Who a stored entry names ──────────────────────────────────────────────

  it('a legacy admin and a user with the same UUID show as two different people', async () => {
    const change = (admin: Session) =>
      eventsOf(async () => {
        const target = await fixtures.member()
        await send(admin, 'put', `/admin/users/${target}/contexts`, {
          contextIds: [CONTEXT],
        }).expect(200)
      })
    const [byOldAccount] = await change(signedInAsOldAccount(sharedId))
    await canonicalMode()
    const [byMember] = await change(await signedInAsMember(sharedId))

    expect(await readAs(byOldAccount!.event_id as string)).toEqual({
      kind: 'control_admin',
      id: sharedId,
      name: 'shared-old-account',
      status: 'verified',
      userId: null,
    })
    expect(await readAs(byMember!.event_id as string)).toEqual({
      kind: 'canonical_admin',
      id: sharedId,
      name: 'Shared Member',
      status: 'verified',
      userId: sharedId,
    })
  })

  it('old events render exactly as before', async () => {
    // An account of a time when a member could not have the same id.
    const oldAdmin = await oldAccount(randomUUID(), 'old-events-account')
    const person = await member('Old Events Member')
    const unknown = randomUUID()
    const read = async (id: string, kind: 'control_admin' | 'platform_user') =>
      readAs((await eventBy(id, kind)).event_id as string)

    expect(await read(oldAdmin, 'control_admin')).toEqual({
      kind: 'control_admin',
      id: oldAdmin,
      name: 'old-events-account',
      status: 'verified',
      userId: null,
    })
    expect(await read(person, 'platform_user')).toEqual({
      kind: 'platform_user',
      id: person,
      name: 'Old Events Member',
      status: 'verified',
      userId: person,
    })
    // An administrator's change that was written outside of an administrator's request.
    expect(await read(oldAdmin, 'platform_user')).toMatchObject({
      kind: 'control_admin',
      name: 'old-events-account',
    })
    expect(await read(unknown, 'control_admin')).toEqual({
      kind: 'unresolved',
      id: null,
      name: null,
      status: 'legacy',
      userId: null,
    })
  })

  it("a member's own change is not read as an administrator's", async () => {
    // Both kinds of session have the same issuer unless a deployment changes it.
    expect(config.adminJwtIssuer).toBe(config.jwtIssuer)
    const person = await member('Changes Own Files')
    const event = await eventBy(person, 'platform_user')
    expect(await readAs(event.event_id as string)).toMatchObject({
      kind: 'platform_user',
      name: 'Changes Own Files',
    })
    // The id says nothing here, and nobody stored a kind.
    const shared = await eventBy(sharedId, 'platform_user')
    expect(await readAs(shared.event_id as string)).toMatchObject({
      kind: 'unresolved',
      name: null,
    })
  })

  it('an audience that members share with administrators tells nothing about an old event', async () => {
    const onlyMember = await member('Only A Member')
    // With an audience of its own an administrator's event names no member.
    const event = await eventBy(onlyMember, 'control_admin')
    expect(await readAs(event.event_id as string)).toMatchObject({ kind: 'unresolved', name: null })

    const { adminJwtAudience } = config
    config.adminJwtAudience = config.jwtAudience
    try {
      const [byMember, byBoth, byOldAccount] = [
        await eventBy(onlyMember, 'control_admin'),
        await eventBy(sharedId, 'control_admin'),
        await eventBy(await oldAccount(randomUUID(), 'same-audience-account'), 'platform_user'),
      ]
      // The rule from before the kinds: the one table that has the id.
      expect(await readAs(byMember.event_id as string)).toMatchObject({
        kind: 'platform_user',
        name: 'Only A Member',
      })
      expect(await readAs(byOldAccount.event_id as string)).toMatchObject({
        kind: 'control_admin',
        name: 'same-audience-account',
      })
      expect(await readAs(byBoth.event_id as string)).toMatchObject({
        kind: 'unresolved',
        name: null,
      })
    } finally {
      config.adminJwtAudience = adminJwtAudience
    }
  })

  it('an account that is gone leaves its id and its kind', async () => {
    const id = randomUUID()
    const event = await eventBy({ namespace: 'canonical_admin', id }, 'control_admin')
    expect(await readAs(event.event_id as string)).toMatchObject({
      kind: 'canonical_admin',
      id,
      name: null,
    })
  })

  it('a stored kind is looked up in its own table only', async () => {
    const identity = operatorIdentitySql({
      event: 'event',
      operatorId: 'event.operator_user_id',
      audience: '$3',
    })
    const read = async (kind: string) => {
      const { rows } = await owner.query(
        `SELECT ${identity.kind} AS kind, ${identity.displayName} AS name
           FROM (SELECT $1::text AS operator_identity_namespace, $2::text AS operator_sub,
                        $2::uuid AS operator_user_id, $3::text AS resource_aud) AS event
                ${identity.joins}`,
        [kind, sharedId, config.adminJwtAudience]
      )
      return rows
    }
    // Both tables have this id.
    expect(await read('control_admin')).toEqual([
      { kind: 'control_admin', name: 'shared-old-account' },
    ])
    expect(await read('canonical_admin')).toEqual([
      { kind: 'canonical_admin', name: 'Shared Member' },
    ])
    expect(await read('platform_user')).toEqual([{ kind: 'platform_user', name: 'Shared Member' }])
  })

  it('an administrator is shown by the name that they chose', async () => {
    const id = await member('Name Of The Account', true)
    const actor: AdminActor = { namespace: 'canonical_admin', id }
    expect(await resolveActorLabel(owner, actor)).toBe('Name Of The Account')
    await owner.query('INSERT INTO profiles (user_id, display_name) VALUES ($1, $2)', [
      id,
      'Chosen Name',
    ])
    expect(await resolveActorLabel(owner, actor)).toBe('Chosen Name')
    const event = await eventBy(actor, 'control_admin')
    expect(await readAs(event.event_id as string)).toMatchObject({ name: 'Chosen Name' })
  })

  it('a typed administrator needs no request to be recorded as one', async () => {
    const [byAdministrator] = await eventsOf(() =>
      append({ namespace: 'canonical_admin', id: sharedId })
    )
    const [byMember] = await eventsOf(() => append(sharedId))
    expect(byAdministrator).toMatchObject({
      operator_identity_namespace: 'canonical_admin',
      resource_aud: config.adminJwtAudience,
    })
    expect(byMember).toMatchObject({
      operator_identity_namespace: null,
      resource_aud: config.jwtAudience,
    })
  })

  it("a retired administrator's entries keep the name", async () => {
    const person = await member('Retired Administrator')
    const { rows } = await owner.query(
      `INSERT INTO desktop_user_retirement_operations (
         actor_type, actor_control_admin_id, target_user_id, idempotency_key_hash,
         request_fingerprint, reason
       ) VALUES ('control_admin', $1, $2, repeat('a', 64), repeat('b', 64), 'fixture')
       RETURNING id`,
      [sharedId, person]
    )
    await owner.query(
      `UPDATE users SET lifecycle_state = 'retired', retired_at = now(),
              retirement_reason = 'fixture', retired_by_type = 'control_admin',
              retired_by_control_admin_id = $2, retirement_operation_id = $3,
              lifecycle_version = lifecycle_version + 1
        WHERE id = $1`,
      [person, sharedId, (rows[0] as { id: string }).id]
    )
    const actor: AdminActor = { namespace: 'canonical_admin', id: person }
    expect(await resolveActorLabel(owner, actor)).toBe('Retired Administrator')
    const event = await eventBy(actor, 'control_admin')
    expect(await readAs(event.event_id as string)).toMatchObject({ name: 'Retired Administrator' })
  })

  it('a deployment operator is stored with a reason and without an id', async () => {
    const event = await eventBy(
      { namespace: 'deployment_operator', reason: 'fixture recovery' },
      'control_admin'
    )
    expect(event).toMatchObject({
      operator_identity_namespace: 'deployment_operator',
      operator_sub: null,
      operator_user_id: null,
      decision_actor_sub: null,
      payload_metadata: { summary: 'fixture recovery' },
    })
    expect(await readAs(event.event_id as string)).toEqual({
      kind: 'deployment_operator',
      id: null,
      name: null,
      status: 'unavailable',
      userId: null,
    })
  })

  it('an untyped old exclusion resolves only against legacy admins', async () => {
    const exclusionBy = async (createdBy: string) => {
      const excluded = await fixtures.member()
      await owner.query(
        `INSERT INTO external_channel_exclusions (user_id, scope_kind, created_by)
         VALUES ($1, 'all_channels', $2)`,
        [excluded, createdBy]
      )
      const answer = await request(app)
        .get(`/api/v1/admin/users/${excluded}/external-channel-exclusions`)
        .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=${signedInAsOldAccount(sharedId).token}`)
        .expect(200)
      const { items } = answer.body as { items: Row[] }
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({ createdBy })
      // No kind in the answer means an old administrator account.
      expect(items[0]).not.toHaveProperty('createdByType')
      return resolveActorLabel(owner, { namespace: 'control_admin', id: createdBy })
    }
    expect(await exclusionBy(sharedId)).toBe('shared-old-account')
    expect(await exclusionBy(await member('Never An Old Account', true))).toBeNull()
  })

  it('the exclusions of a person show the kind of who set and who lifted them', async () => {
    const setAndLift = async (admin: Session) => {
      const excluded = await fixtures.member()
      const exclusions = `/admin/users/${excluded}/external-channel-exclusions`
      const { body } = await send(admin, 'post', exclusions, {
        scope: { kind: 'all_channels' },
      }).expect(201)
      await send(admin, 'delete', `${exclusions}/${body.id}`).expect(204)
      const { items } = await listExclusions(excluded)
      expect(items).toHaveLength(1)
      return items[0]!
    }
    const byOldAccount = await setAndLift(signedInAsOldAccount(sharedId))
    expect(byOldAccount).toMatchObject({ createdBy: sharedId, revertedBy: sharedId })
    expect(byOldAccount).not.toHaveProperty('createdByType')
    expect(byOldAccount).not.toHaveProperty('revertedByType')

    await canonicalMode()
    expect(await setAndLift(await signedInAsMember(sharedId))).toMatchObject({
      createdBy: sharedId,
      createdByType: 'canonical_admin',
      revertedBy: sharedId,
      revertedByType: 'canonical_admin',
    })
  })

  it("a mapped admin's old events keep the old identity", async () => {
    const oldAdmin = await oldAccount(randomUUID(), 'mapped-old-account')
    const person = await member('Mapped Member', true)
    const before = await eventBy(oldAdmin, 'control_admin')
    const seen = await readAs(before.event_id as string)
    await owner.query(
      'INSERT INTO identity_admin_mappings (legacy_admin_id, user_id) VALUES ($1, $2)',
      [oldAdmin, person]
    )
    await canonicalMode()
    expect(await readAs(before.event_id as string)).toEqual(seen)
    expect(seen).toMatchObject({ kind: 'control_admin', id: oldAdmin, name: 'mapped-old-account' })
  })

  // ── What the writers store ────────────────────────────────────────────────

  it('legacy mode still writes the same rows as before', async () => {
    const stored = await everyWrite(signedInAsOldAccount(sharedId))
    expect(stored).toEqual((await beforeKinds()).rows)

    // The columns are there, and an old account leaves every one of them empty.
    expect(kindsOf(stored)).toEqual({})
    const event = ['operator_identity_namespace']
    const exclusion = ['created_by_type', 'reverted_by_type']
    const grant = ['admin_actor_namespace']
    const withGeneration = ['admin_actor_generation', 'admin_actor_namespace']
    const empty = Object.entries(stored).map(([place, rows]) => [
      place,
      [...new Set(rows.flatMap(row => String(row.empty).split(' ')))]
        .filter(column => KIND_COLUMN.test(column))
        .sort(),
    ])
    expect(Object.fromEntries(empty)).toEqual({
      exclusion,
      endedIdentity: exclusion,
      endedAccount: exclusion,
      agentUsers: event,
      agentTeams: event,
      agentGrants: event,
      userAgents: event,
      teamAgents: event,
      userContexts: event,
      teamContexts: event,
      teamMember: event,
      newUser: event,
      triggerEvents: event,
      triggerGrants: withGeneration,
      teamTriggerGrants: grant,
      approvalTeams: grant,
      run: withGeneration,
      archivedRun: withGeneration,
      fileEvents: event,
      pluginEvents: event,
      // These have one text column, and it keeps the bare id.
      fileAudit: [],
      acknowledgement: [],
      modelAudit: [],
      catalogPolicy: [],
      pluginGrant: [],
    })
  })

  it('the hashes of the events of old accounts and members are the ones from before', async () => {
    // A hash covers the operator, so a field that is added for everybody changes it.
    // Everything that goes into one is fixed here.
    const operatorSub = '11111111-1111-4111-8111-111111111111'
    const now = () => new Date('2026-01-01T00:00:00Z')
    const events = await eventsOf(async () => {
      for (const [operatorKind, operationId] of [
        ['control_admin', '22222222-2222-4222-8222-222222222222'],
        ['platform_user', '33333333-3333-4333-8333-333333333333'],
      ] as const) {
        await withTransaction(db =>
          appendControlApiPermissionEventsInTransaction(db, {
            operatorSub,
            operatorKind,
            operationId,
            dependencies: { now },
            changes: [
              {
                action: 'grant',
                resourceClass: 'agent_access',
                resourceRef: 'agent:fixture',
                subject: { kind: 'service', id: 'fixture' },
              },
            ],
          })
        )
      }
      const operations = new ControlApiAdministrativeOperationService({
        transaction: withTransaction,
        now,
        newOperationId: () => '44444444-4444-4444-8444-444444444444',
      })
      const intent = await operations.persistHostIntent({
        action: 'update',
        namespace: 'fixture',
        name: 'fixture-host',
        operatorSub,
        requestId: null,
      })
      await operations.persistHostOutcome(intent, 'failed', 'fixture_failure')
    })
    expect(events).toHaveLength(4)
    expect(
      Object.fromEntries(events.map(event => [event.source_event_id, event.payload_sha256]))
    ).toEqual((await beforeKinds()).eventHashes)
  })

  /** Every column with a value that says which kind of administrator acted. */
  function kindsOf(stored: Record<string, Row[]>): Record<string, Row[]> {
    const kinds = Object.entries(stored).map(([place, rows]) => [
      place,
      rows.map(row =>
        Object.fromEntries(Object.entries(row).filter(([column]) => KIND_COLUMN.test(column)))
      ),
    ])
    return Object.fromEntries(
      kinds.filter(([, rows]) => (rows as Row[]).some(row => Object.keys(row).length > 0))
    )
  }

  it('exclusions, runs and grant audits written by a canonical admin record their namespace', async () => {
    const legacy = await everyWrite(signedInAsOldAccount(sharedId))
    await canonicalMode()
    const admin = await signedInAsMember(sharedId)
    const { rows } = await owner.query(
      'SELECT admin_authority_generation::int AS generation FROM users WHERE id = $1',
      [sharedId]
    )
    const { generation } = rows[0] as { generation: number }
    const stored = await everyWrite(admin)

    const event = { operator_identity_namespace: 'canonical_admin' }
    const grant = { admin_actor_namespace: 'canonical_admin' }
    const withGeneration = { ...grant, admin_actor_generation: generation }
    const events = (place: string) => legacy[place]!.map(() => event)
    const { exclusion, endedIdentity, endedAccount, triggerGrants, ...rest } = kindsOf(stored)
    expect(exclusion).toEqual([
      { created_by_type: 'canonical_admin', reverted_by_type: 'canonical_admin' },
    ])
    expect(endedIdentity).toEqual([{ created_by_type: 'canonical_admin' }])
    expect(endedAccount).toEqual([{ created_by_type: 'canonical_admin' }])
    expect(triggerGrants).toEqual([withGeneration, withGeneration])
    expect(rest).toEqual({
      agentUsers: events('agentUsers'),
      agentTeams: events('agentTeams'),
      agentGrants: events('agentGrants'),
      userAgents: events('userAgents'),
      teamAgents: events('teamAgents'),
      userContexts: events('userContexts'),
      teamContexts: events('teamContexts'),
      teamMember: events('teamMember'),
      newUser: events('newUser'),
      triggerEvents: events('triggerEvents'),
      teamTriggerGrants: [grant, grant],
      approvalTeams: [grant, grant],
      run: [withGeneration],
      archivedRun: [withGeneration],
      fileEvents: events('fileEvents'),
      pluginEvents: events('pluginEvents'),
    })

    // Columns without a place for the kind carry it in the text.
    const typed = 'canonical_admin:ADMINISTRATOR'
    expect(stored.fileAudit).toMatchObject([{ actor_on_behalf_of: typed }])
    expect(stored.modelAudit!.map(row => row.actor)).toEqual([typed, typed, typed])
    expect(stored.acknowledgement).toMatchObject([{ stale_model_referenced: { by: typed } }])
    expect(stored.catalogPolicy).toMatchObject([{ updated_by: typed }])
    expect(stored.pluginGrant).toMatchObject([{ policy_reviewed_by: typed }])

    // Nothing else differs from what an old administrator account writes.
    const withoutKinds = (value: Record<string, Row[]>) =>
      JSON.parse(
        JSON.stringify(value, (column, item: unknown) => {
          if (KIND_COLUMN.test(column)) return undefined
          if (typeof item !== 'string') return item
          if (column === 'empty') {
            return item
              .split(' ')
              .filter(name => !KIND_COLUMN.test(name))
              .join(' ')
          }
          return item.replaceAll(typed, 'ADMINISTRATOR').replace(/^operator:$/, 'ADMINISTRATOR')
        })
      ) as unknown
    expect(withoutKinds(stored)).toEqual(withoutKinds(legacy))
  })

  it('an event that a request writes by the bare id still names its canonical admin', async () => {
    // A writer that nobody gave the actor must not turn a member into an old account.
    await canonicalMode()
    const admin = await signedInAsMember(sharedId)
    const inRequest = async (operatorKind?: 'platform_user') => {
      const [event] = await eventsOf(() =>
        inRequestOf(admin, () =>
          withTransaction(db =>
            appendControlApiPermissionEventsInTransaction(db, {
              operatorSub: admin.id,
              operatorKind,
              changes: [
                {
                  action: 'grant',
                  resourceClass: 'agent_access',
                  resourceRef: 'agent:fixture',
                  subject: { kind: 'service', id: 'fixture' },
                },
              ],
            })
          )
        )
      )
      return event
    }
    const event = {
      operator_identity_namespace: 'canonical_admin',
      operator_sub: admin.id,
      operator_user_id: admin.id,
      resource_aud: config.adminJwtAudience,
    }
    expect(await inRequest()).toMatchObject(event)
    // A writer that says that the person acted as a member knows it better.
    expect(await inRequest('platform_user')).toMatchObject({
      ...event,
      operator_identity_namespace: null,
      resource_aud: config.jwtAudience,
    })
  })

  it('an event with a connection of its own does not wait for the locks of its request', async () => {
    await canonicalMode()
    const { actor } = await signedInAsMember(sharedId)
    const impatient: typeof withTransaction = work =>
      withTransaction(async db => {
        await db.query(`SET LOCAL lock_timeout = '500ms'`)
        return work(db)
      })
    const operations = new ControlApiAdministrativeOperationService({ transaction: impatient })
    const intent = await withTransaction(async db => {
      await lockPrincipals(db, { population: true, userIds: [sharedId] }, sharedId)
      // The user really is locked, as an administrator who acts would lock them.
      await expect(
        impatient(other => other.query('SELECT 1 FROM users WHERE id = $1 FOR SHARE', [sharedId]))
      ).rejects.toMatchObject({ code: '55P03' })
      return operations.persistHostIntent({
        action: 'update',
        namespace: 'fixture',
        name: `host-${randomUUID()}`,
        operatorSub: sharedId,
        actor: actor as AdminAccount,
        requestId: null,
      })
    })
    expect(
      await rowsOf('administrative_events', 'operation_id = $1', [intent.operationId])
    ).toMatchObject([{ operator_identity_namespace: 'canonical_admin', operator_sub: sharedId }])
  })

  it('the outcome of a Host change names the administrator of its intent', async () => {
    const operations = new ControlApiAdministrativeOperationService({
      transaction: withTransaction,
    })
    const lookup = new PostgresAdministrativeIntentLookup(owner)
    const attribution = async (admin: { operatorSub: string; actor?: AdminAccount }) => {
      const change = async () => {
        const name = `host-${randomUUID()}`
        const intent = await operations.persistHostIntent({
          action: 'update',
          namespace: 'fixture',
          name,
          requestId: null,
          ...admin,
        })
        return { name, intent }
      }
      const kindsOfOperation = async (operationId: string) =>
        (
          await rowsOf('administrative_events', 'operation_id = $1 ORDER BY ingest_sequence', [
            operationId,
          ])
        ).map(event => [event.event_kind, event.source_service, event.operator_identity_namespace])

      const { intent: failed } = await change()
      await operations.persistHostOutcome(failed, 'failed', 'fixture_failure')

      // The Host as the cluster has it, and the outcome that its controller reports.
      const { name, intent: reported } = await change()
      const uid = randomUUID()
      const host = {
        apiVersion: 'clerum.io/v1alpha1',
        kind: 'Host',
        metadata: {
          name,
          namespace: 'fixture',
          generation: 7,
          uid,
          annotations: {
            'clerum.io/administrative-intent-id': reported.operationId,
            'clerum.io/administrative-intent-generation': '7',
          },
        },
      }
      const outcome = {
        kind: 'linked_outcome' as const,
        sourceEventId: `outcome-${uid}`,
        occurredAt: '2026-01-01T00:00:00.000Z',
        sourceStatusRef: `host:fixture/${name}:generation=7:uid=${uid}`,
        payload: { resource_class: 'Host', status: 'succeeded' },
      }
      const binding = await new HccAdministrativeOutcomeBindingResolver(
        { getResource: async () => host, listResource: async () => [host] },
        lookup
      ).resolve(HCC, outcome)
      await new AdministrativeEventService({ transaction: withTransaction }).append(
        HCC,
        binding as Parameters<AdministrativeEventService['append']>[1],
        outcome
      )
      const found = await lookup.findHostIntent(failed)
      return {
        local: await kindsOfOperation(failed.operationId),
        reported: await kindsOfOperation(reported.operationId),
        operator: found!.operatorUserId,
        // The key itself matters, because the binding is part of the event's hash.
        hasKind: [found!, binding!].map(value => 'operatorIdentityNamespace' in value),
      }
    }
    const kinds = (kind: string | null) => ({
      local: [
        ['intent', 'control-api', kind],
        ['linked_outcome', 'control-api', kind],
      ],
      reported: [
        ['intent', 'control-api', kind],
        ['linked_outcome', 'host-context-controller', kind],
      ],
      operator: sharedId,
    })
    expect(await attribution({ operatorSub: sharedId })).toEqual({
      ...kinds(null),
      hasKind: [false, false],
    })
    expect(
      await attribution({
        operatorSub: sharedId,
        actor: { namespace: 'canonical_admin', id: sharedId, generation: '1' },
      })
    ).toEqual({ ...kinds('canonical_admin'), hasKind: [true, true] })
  })

  it('the removal of an old account names the administrator who removed it', async () => {
    // The route is closed for a member account. What the service writes for one stays.
    const removeBy = async (admin: Session, removed: string) => {
      const proof = verifyAdminToken(admin.token)!.proof
      if (!proof) await send(admin, 'delete', `/admin/control-admins/${removed}`).expect(200)
      else {
        const result = await inRequestOf(admin, () => deleteControlAdmin(proof, removed))
        expect(result).toEqual({ deleted: true })
      }
    }
    const remove = async (admin: Session) => {
      const removed = await oldAccount(randomUUID(), `removed-${randomUUID()}`)
      const append = vi.spyOn(AdministrativeEventService.prototype, 'appendInTransaction')
      const [event] = await eventsOf(() => removeBy(admin, removed))
      const [[, , binding]] = append.mock.calls as [Parameters<typeof append>]
      append.mockRestore()
      const [audit] = await rowsOf('control_admin_deletion_audit', 'target_admin_id = $1', [
        removed,
      ])
      const { name } = await readAs(event!.event_id as string)
      return {
        kind: event!.operator_identity_namespace,
        // Part of the hash also when it is null, so an old account must not have the key.
        hasKind: 'operatorIdentityNamespace' in binding,
        name,
        username: audit!.actor_username,
      }
    }
    expect(await remove(signedInAsOldAccount(sharedId))).toEqual({
      kind: null,
      hasKind: false,
      name: 'shared-old-account',
      username: 'shared-old-account',
    })
    await canonicalMode()
    expect(await remove(await signedInAsMember(sharedId))).toEqual({
      kind: 'canonical_admin',
      hasKind: true,
      name: 'Shared Member',
      username: null,
    })

    // The request is of the member, but the removal names somebody else.
    const byOther = await oldAccount(randomUUID(), 'removes-in-another-request')
    const removed = await oldAccount(randomUUID(), `removed-${randomUUID()}`)
    const admin = await signedInAsMember(sharedId)
    const [event] = await eventsOf(() =>
      inRequestOf(admin, () => deleteControlAdmin(byOther, removed))
    )
    expect(event).toMatchObject({ operator_user_id: byOther, operator_identity_namespace: null })
    expect(
      await rowsOf('control_admin_deletion_audit', 'target_admin_id = $1', [removed])
    ).toMatchObject([{ actor_username: 'removes-in-another-request' }])
  })

  it('a run says which kind of administrator started it, live and archived', async () => {
    const start = async (admin: Session) => {
      const answer = await send(
        admin,
        'post',
        `/admin/workflows/${RECIPE_NAMESPACE}/${RECIPE}/trigger`,
        {},
        { 'Idempotency-Key': randomUUID() }
      ).expect(201)
      const [run] = await rowsOf(
        'workflow_runs',
        'actor_id = $1 ORDER BY created_at DESC LIMIT 1',
        [admin.id]
      )
      const runId = run!.run_id as string
      await owner.query(
        `UPDATE workflow_runs SET phase = 'Succeeded', started_at = $2, completed_at = $2,
                ttl_seconds_after_finished = 0 WHERE run_id = $1`,
        [runId, FINISHED_AT]
      )
      await archiveTerminalRuns(new MockGateway() as never)
      const archived = (await listAuditRunsByRecipe(RECIPE_NAMESPACE, RECIPE, 100)).find(
        ({ id }) => id === runId
      )
      return { live: answer.body.actor, archived: archived!.actor }
    }
    const oldAccountActor = { type: 'admin-ui', adminUserId: sharedId }
    expect(await start(signedInAsOldAccount(sharedId))).toEqual({
      live: oldAccountActor,
      archived: oldAccountActor,
    })
    await canonicalMode()
    const memberActor = { ...oldAccountActor, adminNamespace: 'canonical_admin' }
    expect(await start(await signedInAsMember(sharedId))).toEqual({
      live: memberActor,
      archived: memberActor,
    })
  })

  it('existing gfs_audit bytes and hashes are unchanged', async () => {
    const drive = `fixture-${randomUUID()}`
    const { rows } = await owner.query(
      `INSERT INTO gfs_resources (drive, name, kind)
       VALUES ($1, 'root', 'directory') RETURNING resource_id AS id`,
      [drive]
    )
    const { id: resourceId } = rows[0] as { id: string }
    const subject = { type: 'user', id: await fixtures.member() }
    const correlationId = randomUUID()
    const grant = (admin: Session) =>
      send(
        admin,
        'put',
        '/gfs/grants',
        { drive, resourceId, subject, permissions: ['read'], inherit: true },
        { 'x-correlation-id': correlationId }
      ).expect((answer: { status: number }) => {
        expect(answer.status).toBeLessThan(300)
      })
    const bytes = async () =>
      (
        await owner.query(
          `SELECT t::text AS bytes, row_hash, actor_on_behalf_of AS actor
             FROM gfs_audit t WHERE gfs_uri = $1 ORDER BY sequence_no`,
          [`gfs://${drive}/${resourceId}`]
        )
      ).rows as { bytes: string; row_hash: string; actor: string }[]
    const hashOf = (actor: string) =>
      createHash('sha256')
        .update(
          [
            `user:${subject.id}`,
            'grant.put[read]',
            `gfs://${drive}/${resourceId}`,
            'allowed',
            actor,
            '',
            '',
            correlationId,
          ].join(' ')
        )
        .digest('hex')

    await grant(signedInAsOldAccount(sharedId))
    const [before] = await bytes()
    expect(before).toMatchObject({ actor: 'operator:', row_hash: hashOf('operator:') })

    await canonicalMode()
    await grant(await signedInAsMember(sharedId))
    await runInitDb(owner)
    const [unchanged, typed] = await bytes()
    expect(unchanged).toEqual(before)
    const actor = `canonical_admin:${sharedId}`
    expect(typed).toMatchObject({ actor, row_hash: hashOf(actor) })
  })

  // ── A retirement that an old account asked for ────────────────────────────

  it('an old retirement receipt is readable by a canonical administrator and cannot be replayed', async () => {
    const oldAdmin = await oldAccount(randomUUID(), 'retiring-old-account')
    const person = await member('Was The Old Account', true)
    await owner.query(
      'INSERT INTO identity_admin_mappings (legacy_admin_id, user_id) VALUES ($1, $2)',
      [oldAdmin, person]
    )
    const target = await fixtures.member()
    const key = `retire-${randomUUID()}`
    const retire = (admin: Session, userId = target, reason = 'left the company') =>
      send(admin, 'delete', `/admin/users/${userId}`, { reason }, { 'Idempotency-Key': key })
    const receipts = () => rowsOf('desktop_user_retirement_operations', 'TRUE ORDER BY id', [])

    const answer = await retire(signedInAsOldAccount(oldAdmin)).expect(200)
    const stored = await receipts()
    expect(stored.filter(receipt => receipt.target_user_id === target)).toMatchObject([
      { actor_type: 'control_admin', actor_control_admin_id: oldAdmin, status: 'completed' },
    ])

    await canonicalMode()
    const mapped = await signedInAsMember(person)
    const again = await retire(mapped).expect(200)
    expect(again.body).toEqual(answer.body)
    // The same key for another intent is not the same request.
    expect((await retire(mapped, target, 'another reason')).status).toBe(409)

    // Somebody else's receipt, also when the ids are the same.
    const byShared = await fixtures.member()
    await legacyMode()
    await retire(signedInAsOldAccount(sharedId), byShared).expect(200)
    const both = await receipts()
    await canonicalMode()
    const sameId = await retire(await signedInAsMember(sharedId), byShared)
    expect(sameId.status).toBe(400)
    expect(sameId.body).toEqual({ error: 'confirmation_required' })

    // A key that no receipt has must not retire anybody under an old identity.
    const untouched = await fixtures.member()
    expect((await retire(mapped, untouched)).status).toBe(400)
    expect(await rowsOf('users', 'id = $1', [untouched])).toMatchObject([
      { lifecycle_state: 'active' },
    ])
    expect(await receipts()).toEqual(both)
  })
})

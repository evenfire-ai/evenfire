import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { classifyAll } from '../src/services/identityMigration/planStore.js'
import { signAdminToken } from '../src/utils/auth/adminAuthToken.js'
import {
  type ActivationDeployments,
  DEPLOYMENT,
  MEMBER_PASSWORD,
  createActivationDeployments,
} from './helpers/activationDeployment.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import './realPostgres.requirement.js'

/**
 * The preparation of the switch to member accounts: it is there for the old
 * administrators, and over once member accounts administer.
 */

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const ROUTES = [
  ['get', '/identity-migration/plans'],
  ['post', '/identity-migration/classify'],
  ['post', `/identity-migration/plans/${randomUUID()}/resolve`],
  ['get', '/identity-migration/manifest'],
  ['post', '/identity-migration/attest'],
  ['get', '/identity-migration/registry-status'],
] as const

describeRealPostgres('the preparation of the switch to member accounts', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let perTest: MigrationDatabases
  let here: ActivationDeployments

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    here = await createActivationDeployments(adminPool, databases, 'closed')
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
    await here.db.query('DELETE FROM control_admin_users')
  }, 30_000)

  afterEach(async () => {
    await here.quiet()
    await perTest.close(name => adminPool.query(`DROP DATABASE IF EXISTS ${name}`))
  }, 30_000)

  const actor = (adminId: string) => ({
    adminId,
    sessionVersion: 4,
    jti: randomUUID(),
    exp: Math.floor(Date.now() / 1000) + 60,
  })
  const rowsOf = (changed: string[]) => changed.map(name => name.replace(/^rows of /, ''))
  /** Every request writes its count, and every use of a session its time. */
  const ofRequests = /rate_limit|external_user_sessions/

  it('answers and records as before for an old administrator', async () => {
    const { id } = await here.oldAdministrator()
    const token = signAdminToken(id, 'admin', 4)
    expect(await here.send(token, 'get', '/identity-migration/plans')).toMatchObject({
      status: 200,
      body: { items: [], withoutPlan: [id] },
    })

    const key = randomUUID()
    const classify = () => here.send(token, 'post', '/identity-migration/classify', {}, key)
    const { result, changed } = await here.changesOf(classify)
    expect({ status: result.status, body: result.body as unknown }).toEqual({
      status: 200,
      body: {
        operationId: expect.any(String) as unknown,
        status: 'RECORDED',
        revisions: { [id]: 1 },
        replayed: false,
      },
    })
    expect(rowsOf(changed).filter(name => !ofRequests.test(name))).toEqual([
      'identity_migration_journal',
      'identity_migration_plans',
    ])
    expect((await classify()).body).toEqual({ ...result.body, replayed: true })
  })

  describe('once member accounts administer', () => {
    it.each(ROUTES)('%s %s is over and changes nothing', async (method, path) => {
      const { matched } = await here.prepare()
      await here.switched()
      const token = here.sessionOf(await here.signIn(matched.email, MEMBER_PASSWORD))
      expect((await here.send(token, 'get', '/auth/me')).status).toBe(200)
      const { result, changed } = await here.changesOf(() => here.send(token, method, path, {}))
      expect({ status: result.status, body: result.body as unknown }).toEqual({
        status: 409,
        body: { error: 'migration_closed' },
      })
      expect(rowsOf(changed).filter(name => !ofRequests.test(name))).toEqual([])
    })

    it('records nothing for an old administrator, nor while nobody knows who administers', async () => {
      const key = randomUUID()
      const { single } = await here.prepare(people => classifyAll(actor(people.single.id), key))
      await here.switched()
      const { changed } = await here.changesOf(async () => {
        // A repeated request does not get its earlier answer either.
        await expect(classifyAll(actor(single.id), key)).rejects.toMatchObject({
          code: 'migration_closed',
        })
        await expect(classifyAll(actor(single.id), randomUUID())).rejects.toMatchObject({
          code: 'migration_closed',
        })
        await here.mountFloor()
        await expect(classifyAll(actor(single.id), randomUUID())).rejects.toMatchObject({
          code: 'authority_unverifiable',
        })
      })
      expect(changed).toEqual([])
    })
  })

  it('records nothing for a request that has read before the switch', async () => {
    const { id } = await here.oldAdministrator()
    let reached = false
    // The second transaction, which writes.
    here.beforeStatement(
      'BEGIN',
      async () => {
        reached = true
        await here.db.query(
          `UPDATE identity_authority SET mode = 'canonical', deployment_id = $1`,
          [DEPLOYMENT]
        )
        await here.mountFloor({ identityAuthority: 'canonical', deploymentId: DEPLOYMENT })
      },
      { sender: 'service', nth: 2 }
    )
    await expect(classifyAll(actor(id), randomUUID())).rejects.toMatchObject({
      code: 'migration_closed',
    })
    expect(reached).toBe(true)
    expect(await here.rowsOf('identity_migration_journal')).toEqual([])
    expect(await here.rowsOf('identity_migration_plans')).toEqual([])
  })
})

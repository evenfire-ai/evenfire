import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { pool as corePool } from '../src/db.js'
import {
  type Administrator,
  type DesignationDeployments,
  type Row,
  createDesignationDeployments,
} from './helpers/designationDeployment.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import { capturePinoOutput } from './helpers/pinoOutputCapture.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const LIST = '/llm-providers/catalog-policy'
const PROVIDER = 'openai'

describeRealPostgres('the name of who last changed a catalog policy', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let d: DesignationDeployments

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    d = await createDesignationDeployments(databases, 'catalog_policy_editor')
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
    for (const mode of ['old', 'unified'] as const) {
      await d.use(mode)
      await d.db.query('DELETE FROM llm_provider_catalog_settings')
    }
  })

  async function listed(by: { token: string }): Promise<Row> {
    const { status, body } = await d.send(by, 'get', LIST)
    expect(status).toBe(200)
    return (body.providers as Row[]).find(({ provider }) => provider === PROVIDER)!
  }

  const save = (by: { token: string }) =>
    d.send(by, 'put', `/llm-providers/${PROVIDER}/catalog-policy`, { auto_enable: false })

  /** A row as `text` has been stored for its editor. */
  async function storedBy(text: string | null) {
    await d.db.query(
      `INSERT INTO llm_provider_catalog_settings (provider, auto_enable, updated_by)
       VALUES ($1, false, $2)
       ON CONFLICT (provider) DO UPDATE SET updated_by = EXCLUDED.updated_by`,
      [PROVIDER, text]
    )
  }

  async function namedAdministrator(name: string): Promise<Administrator> {
    const by = await d.administrator()
    await d.db.query('UPDATE users SET name = $2 WHERE id = $1', [by.id, name])
    return by
  }

  it('is in the answer to the change and in the list, also after the person is removed', async () => {
    const editor = await namedAdministrator('Fixture Editor')
    const named = { updated_by: `canonical_admin:${editor.id}`, updated_by_name: 'Fixture Editor' }
    expect(await save(editor)).toMatchObject({ status: 200, body: named })

    const other = await d.administrator()
    expect((await d.retire(other, editor.id)).status).toBe(200)
    expect(await listed(other)).toMatchObject(named)
  })

  it('of an old account comes from the old accounts, also when a member has the same id', async () => {
    const by = await namedAdministrator('Fixture Member')
    await d.db.query(
      `INSERT INTO control_admin_users (id, username, email, password_hash, role, status)
       VALUES ($1, 'fixture-old-name', 'fixture-old@example.test', 'fixture', 'admin', 'disabled')`,
      [by.id]
    )
    await storedBy(by.id)
    expect(await listed(by)).toMatchObject({
      updated_by: by.id,
      updated_by_name: 'fixture-old-name',
    })
  })

  it.each<[string, (id: string) => string | null]>([
    ['an id that nobody has', () => `canonical_admin:${randomUUID()}`],
    ['an id that is not a UUID', () => 'admin'],
    ['a kind that is not known', id => `future_kind:${id}`],
    ['no editor', () => null],
  ])('is null for %s', async (_name, textOf) => {
    const by = await d.administrator()
    const text = textOf(by.id)
    await storedBy(text)
    expect(await listed(by)).toMatchObject({ updated_by: text, updated_by_name: null })
  })

  it('that cannot be read does not make the change look failed', async () => {
    const editor = await namedAdministrator('Fixture Editor')
    const query = vi.mocked(corePool.query)
    const usual = query.getMockImplementation()!
    let refused = 0
    query.mockImplementation(((...args: Parameters<Pool['query']>) => {
      if (!String(args[0]).includes('AS label')) return (usual as Pool['query'])(...args)
      refused += 1
      return Promise.reject(new Error('fixture: no connection'))
    }) as typeof corePool.query)
    const log = capturePinoOutput()
    try {
      expect(await save(editor)).toMatchObject({
        status: 200,
        body: { auto_enable: false, updated_by_name: null },
      })
      expect(refused).toBe(1)
      expect(log.records()).toContainEqual(
        expect.objectContaining({ event: 'llm_provider_catalog_policy_editor_unnamed' })
      )
    } finally {
      log.restore()
      query.mockImplementation(usual)
    }
    expect(await listed(editor)).toMatchObject({
      auto_enable: false,
      updated_by_name: 'Fixture Editor',
    })
  })

  it('is not in the answers to an old account', async () => {
    await d.use('old')
    const by = await d.oldAdministrator()
    const saved = await save(by)
    expect(saved).toMatchObject({ status: 200, body: { updated_by: by.id } })
    expect(saved.body).not.toHaveProperty('updated_by_name')
    const entry = await listed(by)
    expect(entry).toMatchObject({ updated_by: by.id })
    expect(entry).not.toHaveProperty('updated_by_name')
  })
})

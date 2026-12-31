import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import express, { type Express, type Response } from 'express'
import { once } from 'node:events'
import { type Server, createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import request from 'supertest'
import { adminRoute } from '../src/services/identity/adminEffect.js'
import { markAdminEffect } from '../src/services/identity/adminEffectMark.js'
import { errorsOfTheRun } from './helpers/errorsOfTheRun.js'
import { MigrationDatabases } from './helpers/migrationDatabases.js'
import { endPoolAndWaitForClients } from './helpers/realPostgresTeardown.js'
import './realPostgres.requirement.js'

const adminUrl = process.env.CONTROL_API_REAL_PG_ADMIN_URL
const describeRealPostgres = adminUrl ? describe.sequential : describe.skip

const INSERT = 'INSERT INTO fixture_writes DEFAULT VALUES'

/** test/setupAdminReads.ts watches this file like every suite on a real PostgreSQL. */
describeRealPostgres('a route of an administrator that only reads', () => {
  let adminPool: Pool
  let databases: MigrationDatabases
  let pool: Pool
  let provider: Server
  let providerUrl: URL
  let app: Express
  /** What the route does. */
  let work: () => Promise<unknown>

  const get = (path: string) => errorsOfTheRun(() => request(app).get(path).expect(204))
  const post = (path: string) => errorsOfTheRun(() => request(app).post(path).expect(204))

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl })
    databases = new MigrationDatabases(adminPool)
    const database = await databases.create('admin_reads')
    await database.pool.query('CREATE TABLE fixture_writes (id SERIAL)')
    await database.pool.query('CREATE TABLE rate_limit_buckets (id SERIAL)')
    // One connection, so that two requests have to wait for each other.
    pool = new Pool({ connectionString: database.url.toString(), max: 1 })

    provider = createServer((_req, res) => res.end())
    provider.listen(0, '127.0.0.1')
    await once(provider, 'listening')
    providerUrl = new URL('http://127.0.0.1')
    providerUrl.port = String((provider.address() as AddressInfo).port)

    const run = async (_req: unknown, res: Response) => {
      await work()
      res.sendStatus(204)
    }
    const checkedRun = async (_req: unknown, res: Response) => {
      markAdminEffect('database')
      await run(_req, res)
    }
    app = express()
    app.get('/api/v1/admin/things/:id', run)
    app.get('/api/v1/gfs/things', run)
    app.get('/api/v1/admin/auth/things', run)
    app.get('/api/v1/external/things', run)
    app.post('/api/v1/admin/things', run)
    app.post('/api/v1/admin/preview', adminRoute('read', run))
    app.get('/api/v1/admin/poll', adminRoute('database', checkedRun))
    app.route('/api/v1/admin/mixed').post(adminRoute('database', checkedRun)).get(run)
  })

  afterAll(async () => {
    try {
      provider?.close()
      if (pool) await endPoolAndWaitForClients(pool)
      await databases?.close(database => adminPool.query(`DROP DATABASE IF EXISTS ${database}`))
    } finally {
      await adminPool?.end()
    }
  })

  beforeEach(() => {
    work = () => pool.query(INSERT)
  })

  const wrote = (route: string, what: string) => [`${route} only reads, but it did this: ${what}`]
  const THING = 'GET /api/v1/admin/things/:id'

  it('fails the run when it writes to the database', async () => {
    expect(await get('/api/v1/admin/things/1')).toEqual(wrote(THING, INSERT))
    expect(await get('/api/v1/gfs/things')).toEqual(wrote('GET /api/v1/gfs/things', INSERT))
    // What the other method of its path declares does not count for it.
    expect(await get('/api/v1/admin/mixed')).toEqual(wrote('GET /api/v1/admin/mixed', INSERT))
    expect(await post('/api/v1/admin/preview')).toEqual(wrote('POST /api/v1/admin/preview', INSERT))
  })

  it('may be declared as a write, and other routes may write', async () => {
    expect(await get('/api/v1/admin/poll')).toEqual([])
    expect(await post('/api/v1/admin/things')).toEqual([])
    expect(await get('/api/v1/external/things')).toEqual([])
    expect(await get('/api/v1/admin/auth/things')).toEqual([])
  })

  it.each([
    ['UPDATE fixture_writes AS w SET id = 1'],
    ['DELETE FROM fixture_writes'],
    ['TRUNCATE fixture_writes'],
    ['MERGE INTO fixture_writes w USING (SELECT 1) o ON true WHEN MATCHED THEN DELETE'],
    ['WITH gone AS (DELETE FROM fixture_writes RETURNING id) SELECT id FROM gone'],
    ['/* a comment */ insert into "fixture_writes" default values'],
  ])('is caught with %s', async statement => {
    work = () => pool.query({ text: statement })
    expect(await get('/api/v1/admin/things/1')).toEqual(wrote(THING, statement))
  })

  it.each([
    ['SELECT id FROM fixture_writes FOR UPDATE'],
    ["SELECT 'DELETE FROM fixture_writes' -- UPDATE fixture_writes SET id = 1"],
    // The limits of requests count in the database.
    ['INSERT INTO rate_limit_buckets DEFAULT VALUES'],
  ])('may do %s', async statement => {
    work = () => pool.query(statement)
    expect(await get('/api/v1/admin/things/1')).toEqual([])
  })

  it('is caught inside of a transaction, once for each request', async () => {
    work = async () => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query(INSERT)
        await client.query('DELETE FROM fixture_writes')
        await client.query('COMMIT')
      } finally {
        client.release()
      }
    }
    expect(await get('/api/v1/admin/things/1')).toEqual(wrote(THING, INSERT))
  })

  it('is not blamed for the write of a request that waits for its connection', async () => {
    let started!: () => void
    const reading = new Promise<void>(resolve => {
      started = resolve
    })
    const works = [
      async () => {
        const client = await pool.connect()
        started()
        while (pool.waitingCount === 0) await new Promise(resolve => setTimeout(resolve, 5))
        client.release()
      },
      () => pool.query(INSERT),
    ]
    work = () => works.shift()!()
    const errors = await errorsOfTheRun(async () => {
      const read = request(app)
        .get('/api/v1/admin/things/1')
        .then(answer => answer)
      await reading
      await request(app).post('/api/v1/admin/things').expect(204)
      expect((await read).status).toBe(204)
    })
    expect(errors).toEqual([])
  })

  const viaFetch = (method: string) => fetch(providerUrl, { method })
  const viaHttp = async (method: string) => {
    const call = httpRequest(providerUrl, { method })
    call.end()
    const [answer] = await once(call, 'response')
    answer.resume()
  }

  it.each([
    ['fetch', viaFetch],
    ['node:http', viaHttp],
  ])(
    'fails the run when it calls something outside with a write method, by %s',
    async (_, call) => {
      work = () => call('POST')
      expect(await get('/api/v1/admin/things/1')).toEqual(wrote(THING, `POST ${providerUrl.host}/`))
      work = () => call('GET')
      expect(await get('/api/v1/admin/things/1')).toEqual([])
    }
  )
})

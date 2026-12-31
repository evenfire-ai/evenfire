import { beforeEach, describe, expect, it } from 'vitest'
import express, { type Request, type Response } from 'express'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import request from 'supertest'
import {
  type AdminEffect,
  type EffectCheck,
  adminRoute,
  beforeAdminEffect,
  withEffectCheck,
  writeAsAdmin,
} from '../src/services/identity/adminEffect.js'
import { errorsOfTheRun } from './helpers/errorsOfTheRun.js'

/**
 * Suites without a real PostgreSQL test most of the routes. Their administrators
 * are old accounts, and many suites mount a router without its guard. A route
 * that forgets its check has to be noticed there all the same.
 */
describe('the check before an effect, in a suite without a real PostgreSQL', () => {
  let written: string[] = []
  /** What a handler sees of the session, also after its checks. */
  let seen: unknown[] = []

  const database = (req: Request) =>
    writeAsAdmin(req, async db => {
      written.push(db ? 'in a transaction' : 'as before')
    })
  const outside = (req: Request) => beforeAdminEffect(req)

  function app(effect: AdminEffect, checks: ((req: Request) => Promise<void>)[]) {
    const fixture = express()
    fixture.post(
      '/admin/things/:id',
      adminRoute(effect, async (req, res) => {
        for (const check of checks) await check(req)
        seen.push((req as { adminAuth?: unknown }).adminAuth)
        res.sendStatus(204)
      })
    )
    return fixture
  }

  const errorsOf = (fixture: express.Express) =>
    errorsOfTheRun(() => request(fixture).post('/admin/things/1').expect(204))

  beforeEach(() => {
    written = []
    seen = []
  })

  it.each<[AdminEffect, ((req: Request) => Promise<void>)[], string]>([
    ['database', [], 'database'],
    ['outside', [], 'outside'],
    ['both', [database], 'outside'],
    ['both', [outside], 'database'],
  ])(
    'a route that declares %s and forgets its check fails the run',
    async (effect, checks, missing) => {
      expect(await errorsOf(app(effect, checks))).toEqual([
        `POST /admin/things/:id declares ${effect} and answered 204 without its check: ${missing}`,
      ])
    }
  )

  it('a route with its checks passes, and writes as before', async () => {
    expect(await errorsOf(app('both', [database, outside]))).toEqual([])
    expect(written).toEqual(['as before'])
    // The session that the set-up gives to the check is not one for the handler.
    expect(seen).toEqual([undefined])
  })

  // Many suites compare the arguments of a service, and an undefined one counts there.
  it('a service that takes the check gets none for an old account', async () => {
    const calls: unknown[][] = []
    const service = async (...args: [name: string, check?: EffectCheck]) => {
      calls.push(args)
      return 'removed'
    }
    const answers: string[] = []
    const route = async (req: Request) => {
      answers.push(await withEffectCheck(req, (...check) => service('fixture', ...check)))
    }
    expect(await errorsOf(app('outside', [route]))).toEqual([])
    expect(calls).toEqual([['fixture']])
    expect(answers).toEqual(['removed'])
  })

  it('a handler for every method is named without the values of its parameters', async () => {
    const fixture = express()
    fixture.use(
      '/admin/shares/:name/proxy',
      adminRoute('outside', async (_req, res) => {
        res.sendStatus(204)
      })
    )
    const errors = await errorsOfTheRun(() =>
      request(fixture).post('/admin/shares/quarterly%20plan%7E1/proxy/files/7').expect(204)
    )
    expect(errors).toEqual([
      'POST /admin/shares/:name/proxy declares outside and answered 204 without its check: outside',
    ])
  })

  describe('when the client is gone before the answer', () => {
    /** Runs `work` once the client has disconnected, and gives the errors of the run. */
    async function abandoned(work: (req: Request, res: Response) => Promise<void>) {
      let reached!: () => void
      let settled!: () => void
      const isReached = new Promise<void>(resolve => (reached = resolve))
      const isSettled = new Promise<void>(resolve => (settled = resolve))
      const fixture = express()
      fixture.post(
        '/admin/things/:id',
        adminRoute('outside', async (req, res) => {
          reached()
          await once(res, 'close')
          try {
            await work(req, res)
          } finally {
            settled()
          }
        })
      )
      fixture.use((_e: unknown, _q: Request, res: Response, _n: express.NextFunction) => {
        res.sendStatus(500)
      })
      const server = fixture.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const { port } = server.address() as AddressInfo
      try {
        return await errorsOfTheRun(async () => {
          const call = httpRequest({
            port,
            host: '127.0.0.1',
            method: 'POST',
            path: '/admin/things/1',
          })
          call.on('error', () => {})
          call.end()
          await isReached
          call.destroy()
          await isSettled
        })
      } finally {
        server.close()
      }
    }

    it.each<[number, (res: Response) => unknown]>([
      [204, res => res.sendStatus(204)],
      [200, res => res.json({ answered: true })],
    ])('a forgotten check is noticed with %i', async (status, answer) => {
      const errors = await abandoned(async (_req, res) => {
        answer(res)
      })
      expect(errors).toEqual([
        `POST /admin/things/:id declares outside and answered ${status} without its check: outside`,
      ])
    })

    it('a check that comes after that still counts', async () => {
      const errors = await abandoned(async (req, res) => {
        await outside(req)
        res.sendStatus(204)
      })
      expect(errors).toEqual([])
    })

    it('a refusal and a handler that gives up are no success', async () => {
      const refused = await abandoned(async () => {
        throw new Error('fixture')
      })
      expect(refused).toEqual([])
      expect(await abandoned(async () => {})).toEqual([])
    })
  })

  // The client of the write makes no difference: the call would come next.
  it.each([
    ['', undefined],
    [' with its client', { query: async () => ({ rows: [], rowCount: 0 }) } as never],
  ])('a check for a call outside does not belong into an open write%s', async (_what, db) => {
    const inside = (req: Request) => writeAsAdmin(req, async () => beforeAdminEffect(req, db))
    expect(await errorsOf(app('both', [inside]))).toEqual([
      'beforeAdminEffect inside of writeAsAdmin: a call to something outside would hold its locks',
    ])
  })
})

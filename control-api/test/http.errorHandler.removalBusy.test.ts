import { describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import { correlationIdMiddleware } from '../src/middleware/correlationId.js'
import { endMemberGrantsInTransaction } from '../src/services/directory/memberAccessEnd.js'
import {
  MemberRemovalBusyError,
  REPLACED_ADMIN_BUSY,
  removalError,
  removalLocks,
} from '../src/services/directory/memberRemovalBusy.js'

const CORRELATION_ID = '0f1056c1-0f18-4818-8183-000000000085'
const databaseError = (code: string) =>
  Object.assign(new Error('private database diagnostic'), { code })

async function answerTo(error: unknown) {
  const log = { warn: vi.fn(), error: vi.fn() }
  const app = express()
  app.use(correlationIdMiddleware)
  app.use((req, _res, next) => {
    req.log = log as unknown as NonNullable<typeof req.log>
    next()
  })
  app.delete('/member', (_req, _res, next) => next(error))
  app.use(clerumErrorHandler)
  const response = await request(app).delete('/member').set('x-correlation-id', CORRELATION_ID)
  return { response, log }
}

/** What a removal ends with when a statement for its locks fails like this. */
async function lockFailure(code: string): Promise<unknown> {
  const locks = removalLocks({ query: () => Promise.reject(databaseError(code)) })
  return locks.query('SELECT 1').then(
    () => undefined,
    error => removalError(error)
  )
}

describe('a removal that cannot get its locks', () => {
  it.each(['55P03', '57014', '40P01'])('answers 503 removal_busy for %s', async sqlState => {
    const { response, log } = await answerTo(await lockFailure(sqlState))

    expect(response.status).toBe(503)
    expect(response.headers['retry-after']).toBe('5')
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.body).toEqual({
      error: 'removal_busy',
      message:
        'Nothing was changed. Someone else is changing this member, or one of their connectors is being renewed. Try again in a moment.',
      correlationId: CORRELATION_ID,
    })
    expect(log.warn).toHaveBeenCalledWith(
      { event: 'removal_busy', sqlState, correlationId: CORRELATION_ID },
      'member removal could not get its locks'
    )
    expect(log.error).not.toHaveBeenCalled()
  })

  it('names the replaced administrator in a hand-over', async () => {
    const busy = removalError(await lockFailure('57014'), REPLACED_ADMIN_BUSY)
    expect((await answerTo(busy)).response.body).toMatchObject({
      error: 'removal_busy',
      message: REPLACED_ADMIN_BUSY,
    })
    expect(busy).toMatchObject({ cause: { code: '57014' } })
  })

  it.each([
    ['old accounts', undefined, 'removal_busy'],
    ['unified accounts, whose caller has its own answer', true, '57014'],
  ])('while the grants end, with %s', async (_label, unifiedAccounts, code) => {
    const ended = endMemberGrantsInTransaction(
      { query: () => Promise.reject(databaseError('57014')) },
      {
        userId: '11111111-1111-4111-8111-111111111111',
        actor: { kind: 'platform_user', desktopUserId: '22222222-2222-4222-8222-222222222222' },
        requestId: null,
        unifiedAccounts,
      }
    )
    await expect(ended).rejects.toMatchObject({ code })
  })

  it.each([
    ['a cancelled statement outside the locks', async () => removalError(databaseError('57014'))],
    ['another database error', () => lockFailure('23503')],
    ['a deadlock outside a removal', async () => databaseError('40P01')],
  ])('keeps the general answer for %s', async (_label, failure) => {
    const error = await failure()
    expect(error).not.toBeInstanceOf(MemberRemovalBusyError)
    const { response, log } = await answerTo(error)
    expect(response.status).toBe(500)
    expect(response.body).toMatchObject({ error: 'Internal Server Error' })
    expect(response.headers['retry-after']).toBeUndefined()
    expect(log.error).toHaveBeenCalledTimes(1)
  })
})

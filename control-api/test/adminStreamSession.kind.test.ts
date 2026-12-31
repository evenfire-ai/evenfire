import { beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Request } from 'express'
import request from 'supertest'
import { type LegacyAdminId, isSameAdmin } from '../src/services/identity/adminActor.js'
import { CONTROL_UI_ADMIN_SESSION_COOKIE } from '../src/utils/auth/sessionCookies.js'

const auth = vi.hoisted(() => ({ authenticateAdminSession: vi.fn() }))
const stream = vi.hoisted(() => ({ streamEntityChanges: vi.fn() }))

vi.mock('../src/services/adminSessionAuth.js', () => auth)
vi.mock('../src/routes/entityChangeStream.js', () => ({
  parseRequestedEntityChangeCursor: () => null,
  streamEntityChanges: stream.streamEntityChanges,
}))
vi.mock('../src/middleware/rateLimitMiddleware.js', () => ({
  rateLimitMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}))

const { registerGfsEntityChangeRoutes } = await import('../src/routes/gfs/entityChanges.js')
const { isAdminWorkflowCallerCurrent } = await import('../src/routes/workflows/shared/auth.js')

const ID = '11111111-1111-4111-8111-111111111111'
const oldAccount = { sub: ID }
const member = { sub: ID, proof: { userId: ID, generation: '3' } }
const another = { sub: '22222222-2222-4222-8222-222222222222' }

beforeEach(() => {
  auth.authenticateAdminSession.mockReset()
  stream.streamEntityChanges.mockReset().mockImplementation((_req, res) => {
    res.status(204).end()
  })
})

/** What the check of an open stream says while its session belongs to each of these. */
async function answers(check: () => Promise<boolean>) {
  const result: Record<string, boolean> = {}
  for (const [name, session] of Object.entries({ oldAccount, member, another, nobody: null })) {
    auth.authenticateAdminSession.mockResolvedValue(session)
    result[name] = await check()
  }
  return result
}

const refused = { oldAccount: false, member: false, another: false, nobody: false }

describe('a stream belongs to one account, not to one id', () => {
  it.each([
    ['oldAccount', oldAccount],
    ['member', member],
  ])('of file changes that %s opened', async (name, session) => {
    const app = express()
    registerGfsEntityChangeRoutes(app)
    auth.authenticateAdminSession.mockResolvedValue(session)
    await request(app)
      .get('/gfs/entity-changes/stream')
      .set('Cookie', `${CONTROL_UI_ADMIN_SESSION_COOKIE}=fixture`)
      .expect(204)
    const check = stream.streamEntityChanges.mock.calls[0]![3] as () => Promise<boolean>
    expect(await answers(check)).toEqual({ ...refused, [name]: true })
  })

  it.each([
    ['oldAccount', { kind: 'admin-ui', userId: ID }],
    [
      'member',
      {
        kind: 'admin-ui',
        userId: ID,
        actor: { namespace: 'canonical_admin', id: ID, generation: '3' },
      },
    ],
  ] as const)('of runs that %s opened', async (name, caller) => {
    const req = { header: () => undefined } as unknown as Request
    expect(await answers(() => isAdminWorkflowCallerCurrent(req, caller))).toEqual({
      ...refused,
      [name]: true,
    })
  })

  it('an old account is the same one with and without its kind', () => {
    const typed = { namespace: 'control_admin', id: ID } as const
    expect(isSameAdmin(ID as LegacyAdminId, typed)).toBe(true)
    expect(isSameAdmin({ namespace: 'canonical_admin', id: ID }, typed)).toBe(false)
  })
})

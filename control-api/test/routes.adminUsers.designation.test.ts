import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import { createAdminUsersRouter } from '../src/routes/admin/users.js'
import { DesktopUserRetirementError } from '../src/services/directory/index.js'
import { markAdminEffect } from '../src/services/identity/adminEffectMark.js'
import { AdminProofStaleError } from '../src/services/identity/adminProof.js'
import {
  DesignationError,
  requireConfirmation,
  requireGeneration,
} from '../src/services/identity/designationRules.js'

const directory = vi.hoisted(() => ({
  getAdminUserContext: vi.fn(),
  listUsers: vi.fn(),
  retireDesktopUser: vi.fn(),
}))
const designation = vi.hoisted(() => ({
  demoteUser: vi.fn(),
  promoteUser: vi.fn(),
  retireUser: vi.fn(),
}))
vi.mock('../src/services/directory/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/directory/index.js')>()),
  ...directory,
}))
vi.mock('../src/services/identity/designation.js', () => designation)

const ADMIN = '88888888-8888-4888-8888-888888888801'
const PERSON = '88888888-8888-4888-8888-888888888802'
const KEY = 'request-one'
const REQUEST_ID = 'correlation-one'
const PROOF = { kind: 'canonical_admin', userId: ADMIN, generation: '3' }

/** What the services do once they have locked the administrator. */
const checked = (result: unknown) => async () => {
  markAdminEffect('database')
  return result
}

function send(
  method: 'get' | 'post' | 'delete',
  path: string,
  body: Record<string, unknown> = {},
  session: { proof?: undefined; key?: undefined } = {}
) {
  const { proof, key } = { proof: PROOF, key: KEY, ...session }
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    Object.assign(req, { adminAuth: { sub: ADMIN, proof }, correlationId: REQUEST_ID })
    next()
  })
  app.use(createAdminUsersRouter({} as K8sGateway))
  app.use(clerumErrorHandler)
  const pending = request(app)[method](path)
  if (key !== undefined) pending.set('Idempotency-Key', key)
  return method === 'get' ? pending : pending.send(body)
}

const OLD_ACCOUNT = { proof: undefined }

beforeEach(() => {
  for (const mock of [...Object.values(directory), ...Object.values(designation)]) mock.mockReset()
})

describe.each(['promote', 'demote'] as const)('POST /admin/users/:userId/%s', action => {
  const path = `/admin/users/${PERSON}/${action}`
  const service = designation[`${action}User`]
  const confirm = { action: 'demote', userId: PERSON }
  const body = { observedGeneration: '7', ...(action === 'demote' ? { confirm } : {}) }

  it('hands over the proof, what was seen and the key', async () => {
    const result = { outcome: 'changed', userId: PERSON, generation: '8' }
    service.mockImplementation(checked(result))
    const answer = await send('post', path, body)
    expect([answer.status, answer.body]).toEqual([200, result])
    expect(service).toHaveBeenCalledExactlyOnceWith(
      PROOF,
      { userId: PERSON, generation: '7' },
      ...(action === 'demote' ? [confirm] : []),
      KEY,
      REQUEST_ID
    )
  })

  it('needs an Idempotency-Key', async () => {
    const answer = await send('post', path, body, { key: undefined })
    expect([answer.status, answer.body]).toEqual([400, { error: 'idempotency_key_required' }])
    expect(service).not.toHaveBeenCalled()
  })

  it('refuses an old account before it reads anything of the request', async () => {
    const answer = await send('post', path, {}, { ...OLD_ACCOUNT, key: undefined })
    expect([answer.status, answer.body]).toEqual([409, { error: 'unified_accounts_required' }])
    expect(service).not.toHaveBeenCalled()
  })

  it.each([
    ['confirmation_required', 400],
    ['invalid_observed_generation', 400],
    ['not_found', 404],
    ['idempotency_key_reused', 409],
    ['last_administrator', 409],
    ['self_reduction_forbidden', 409],
    ['target_changed', 409],
    ['target_retired', 409],
  ] as const)('answers %s with %i', async (code, status) => {
    service.mockRejectedValue(new DesignationError(code))
    const answer = await send('post', path, body)
    expect([answer.status, answer.body]).toEqual([status, { error: code }])
  })

  it('answers a key that is no key as the removal does', async () => {
    service.mockRejectedValue(new DesktopUserRetirementError('invalid_input', ''))
    const answer = await send('post', path, body)
    expect([answer.status, answer.body]).toEqual([400, { error: 'invalid_retirement_input' }])
  })

  it('leaves the refusal of the administrator to the error handler', async () => {
    service.mockRejectedValue(new AdminProofStaleError())
    const answer = await send('post', path, body)
    expect(answer.status).toBe(401)
    expect(answer.body).toMatchObject({ error: 'admin_proof_stale' })
  })
})

describe('DELETE /admin/users/:userId', () => {
  const path = `/admin/users/${PERSON}`
  const confirm = { action: 'retire', userId: PERSON }
  const body = { reason: ' left ', observedGeneration: '7', confirm }

  it('hands over what a member administrator saw and confirmed', async () => {
    designation.retireUser.mockImplementation(checked({ id: PERSON }))
    const answer = await send('delete', path, body)
    expect([answer.status, answer.body]).toEqual([200, { deleted: true, id: PERSON }])
    expect(designation.retireUser).toHaveBeenCalledExactlyOnceWith(PROOF, {
      userId: PERSON,
      observedGeneration: '7',
      confirm,
      reason: 'left',
      idempotencyKey: KEY,
      requestId: REQUEST_ID,
    })
    expect(directory.retireDesktopUser).not.toHaveBeenCalled()
  })

  it('removes as before for an old account, which confirms nothing', async () => {
    directory.retireDesktopUser.mockResolvedValue({ id: PERSON })
    const answer = await send('delete', path, { reason: 'left' }, OLD_ACCOUNT)
    expect([answer.status, answer.body]).toEqual([200, { deleted: true, id: PERSON }])
    expect(directory.retireDesktopUser).toHaveBeenCalledExactlyOnceWith(
      { kind: 'control_admin', controlAdminId: ADMIN },
      PERSON,
      'left',
      KEY,
      REQUEST_ID
    )
    expect(designation.retireUser).not.toHaveBeenCalled()
  })

  it.each([
    [new DesignationError('confirmation_required'), 400, 'confirmation_required'],
    [new DesignationError('last_administrator'), 409, 'last_administrator'],
    [new DesktopUserRetirementError('idempotency_conflict', ''), 409, 'idempotency_conflict'],
    [new DesktopUserRetirementError('invalid_input', ''), 400, 'invalid_retirement_input'],
  ])('answers %s with %i', async (error, status, code) => {
    designation.retireUser.mockRejectedValue(error)
    const answer = await send('delete', path, body)
    expect([answer.status, answer.body]).toEqual([status, { error: code }])
  })
})

describe('who is an administrator', () => {
  it('is asked for by a member administrator only', async () => {
    directory.listUsers.mockResolvedValue([])
    directory.getAdminUserContext.mockResolvedValue({ id: PERSON })
    const reads = async (session: object) => {
      directory.listUsers.mockClear()
      directory.getAdminUserContext.mockClear()
      await send('get', '/admin/users?q=ana', {}, session).expect(200)
      await send('get', `/admin/users/${PERSON}/context`, {}, session).expect(200)
      return [directory.listUsers.mock.calls, directory.getAdminUserContext.mock.calls]
    }
    expect(await reads({})).toEqual([
      [['ana', { includeRetired: true, withDesignation: true }]],
      [[PERSON, { withDesignation: true }]],
    ])
    expect(await reads(OLD_ACCOUNT)).toEqual([[['ana', { includeRetired: true }]], [[PERSON]]])
  })
})

describe('what a request says it saw and confirmed', () => {
  it('takes a generation as decimal text only', () => {
    expect(requireGeneration('0')).toBe('0')
    expect(requireGeneration('9223372036854775807')).toBe('9223372036854775807')
    for (const value of [
      undefined,
      null,
      7,
      '',
      ' 7',
      '7 ',
      '-1',
      '+7',
      '7.0',
      '1e3',
      '0x1',
      ['7'],
      '1'.repeat(20),
    ]) {
      expect(() => requireGeneration(value), JSON.stringify(value)).toThrow(
        new DesignationError('invalid_observed_generation')
      )
    }
  })

  it('takes a confirmation for this action and this person only', () => {
    expect(requireConfirmation({ action: 'retire', userId: PERSON }, 'retire', PERSON)).toEqual({
      action: 'retire',
      userId: PERSON,
    })
    for (const value of [
      undefined,
      null,
      true,
      'retire',
      {},
      { action: 'retire' },
      { userId: PERSON },
      { action: 'demote', userId: PERSON },
      { action: 'retire', userId: ADMIN },
      { action: 'retire', userId: [PERSON] },
    ]) {
      expect(() => requireConfirmation(value, 'retire', PERSON), JSON.stringify(value)).toThrow(
        new DesignationError('confirmation_required')
      )
    }
  })
})

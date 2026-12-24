import { describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import type { K8sGateway } from '../src/k8s.js'
import { createAdminUsersRouter } from '../src/routes/admin/users.js'

const ACTIVE_ANA = '77777777-7777-4777-8777-777777777701'
const ACTIVE_BOB = '77777777-7777-4777-8777-777777777702'
const RETIRED_ANA = '77777777-7777-4777-8777-777777777703'

const ROSTER = [
  { id: ACTIVE_ANA, email: 'ana@example.test', lifecycleState: 'active' },
  { id: ACTIVE_BOB, email: 'bob@example.test', lifecycleState: 'active' },
  { id: RETIRED_ANA, email: 'ana.old@example.test', lifecycleState: 'retired' },
]

// The member list on a fixed roster: active users, plus retired ones only when asked for. The
// SQL behind it is covered in oidc.memberRetirement.realPostgres.integration.test.ts.
vi.mock('../src/services/directory/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/directory/index.js')>()),
  listUsers: async (search = '', options: { includeRetired?: boolean } = {}) =>
    ROSTER.filter(
      user =>
        user.email.includes(search) &&
        (options.includeRetired === true || user.lifecycleState === 'active')
    ),
}))

async function listedIds(query: string): Promise<string[]> {
  const app = express()
  app.use(createAdminUsersRouter({} as K8sGateway))
  const response = await request(app).get(`/admin/users${query}`)
  expect(response.status).toBe(200)
  return response.body.items.map((item: { id: string }) => item.id)
}

describe('GET /admin/users active filter', () => {
  it('lists retired users for a caller that does not send active, and leaves them out with active=true', async () => {
    expect(await listedIds('')).toEqual([ACTIVE_ANA, ACTIVE_BOB, RETIRED_ANA])
    expect(await listedIds('?active=true')).toEqual([ACTIVE_ANA, ACTIVE_BOB])
  })

  it('applies the filter together with the search', async () => {
    expect(await listedIds('?q=ana')).toEqual([ACTIVE_ANA, RETIRED_ANA])
    expect(await listedIds('?q=ana&active=true')).toEqual([ACTIVE_ANA])
  })

  it('keeps the unfiltered answer for any other value of active', async () => {
    expect(await listedIds('?active=false')).toEqual([ACTIVE_ANA, ACTIVE_BOB, RETIRED_ANA])
  })
})

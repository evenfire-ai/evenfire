import { describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { MockGateway } from './mockGateway.js'

const uiAuth = vi.hoisted(() => ({
  requireAuthForControlUI: vi.fn((req: any, _res: any, next: any) => {
    req.adminAuth = { sub: 'operator', role: 'admin', jti: 'test-jti', exp: 9999999999 }
    next()
  }),
}))

vi.mock('../src/middleware/controlUIAuth.js', () => uiAuth)

describe('app admin link-session path', () => {
  it('answers an authenticated operator 404 from the admin catch-all', async () => {
    const app = createApp(new MockGateway('mcp-server') as never)

    const res = await request(app)
      .post('/api/v1/admin/users/u1/workflow-approval-mediums/link-sessions')
      .send({ medium: 'slack', providerWorkspaceId: 'T123' })

    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: 'Not Found' })
    expect(uiAuth.requireAuthForControlUI).toHaveBeenCalled()
  })
})

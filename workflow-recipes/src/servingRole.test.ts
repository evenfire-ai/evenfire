import { describe, expect, it, vi } from 'vitest'
import { assertServingRoleIsRestricted } from './servingRole'

// What PostgreSQL answers for each kind of login is tested against a real
// server, together with the control-api copy of this check, in
// control-api/test/startupGuards.servingRole.realPostgres.integration.test.ts.

type Row = { role: string; condition: string | null }

function answering(result: Row[] | Error) {
  const query = vi.fn(async () => {
    if (result instanceof Error) throw result
    return { rows: result }
  })
  return { query } as unknown as Parameters<typeof assertServingRoleIsRestricted>[0]
}

const OWNER: Row[] = [
  { role: 'workflow_recipes_runtime', condition: null },
  { role: 'tenant_owner', condition: 'owns public.users' },
]

describe('assertServingRoleIsRestricted', () => {
  it('refuses to start when any of the roles holds owner rights', async () => {
    const warn = vi.fn()

    await expect(assertServingRoleIsRestricted(answering(OWNER), true, { warn })).rejects.toThrow(
      /^serving_role_is_owner: .*"tenant_owner" owns public\.users/
    )
    expect(warn).not.toHaveBeenCalled()
  })

  it('unset only warns, once', async () => {
    const warn = vi.fn()

    await assertServingRoleIsRestricted(answering(OWNER), false, { warn })

    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      event: 'serving_role_is_owner',
      role: 'tenant_owner',
      condition: 'owns public.users',
    })
  })

  it.each([true, false])('the restricted role starts without a warning (%s)', async required => {
    const warn = vi.fn()

    await assertServingRoleIsRestricted(answering(OWNER.slice(0, 1)), required, { warn })

    expect(warn).not.toHaveBeenCalled()
  })

  it.each([
    ['no row', [], 'public.users'],
    [
      'a refused connection',
      Object.assign(new Error('connect ECONNREFUSED db.internal:5432'), { code: 'ECONNREFUSED' }),
      'ECONNREFUSED',
    ],
    ['a timeout of the driver', new Error('timeout expired'), 'timeout'],
    // Only the exact messages of the driver count as a timeout.
    ['an error without a code', new Error('timeout expired at db.internal'), 'no error code'],
  ])('%s stops the start, or warns when unset', async (_name, answer, reason) => {
    const warn = vi.fn()

    const refused: unknown = await assertServingRoleIsRestricted(answering(answer), true, {
      warn,
    }).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(Error)
    expect((refused as Error).message).toMatch(/^serving_role_unreadable: /)
    expect((refused as Error).message).toContain(reason)
    // The message of the driver names the host, so it must not be passed on.
    expect((refused as Error).message).not.toContain('db.internal')
    expect((refused as Error).cause).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()

    await assertServingRoleIsRestricted(answering(answer), false, { warn })
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]![1]).toEqual({
      event: 'serving_role_unreadable',
      reason: expect.stringContaining(reason),
    })
    expect(JSON.stringify(warn.mock.calls)).not.toContain('db.internal')
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type AdminActor,
  type LegacyAdminId,
  actingAdmin,
  actingAdminId,
  actorFromRequest,
  adminActorOfText,
  adminActorText,
  adminKindColumns,
  resolveActorLabel,
} from '../src/services/identity/adminActor.js'
import type { CanonicalAdminProof } from '../src/services/identity/adminProof.js'

const ID = '11111111-1111-4111-8111-111111111111'
const proof = { userId: ID, generation: '9007199254740993' } as CanonicalAdminProof
const canonical: AdminActor = {
  namespace: 'canonical_admin',
  id: ID,
  generation: '9007199254740993',
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('who acted', () => {
  it('only a proof makes a session a canonical administrator', () => {
    expect(actorFromRequest({ sub: ID, proof })).toEqual(canonical)
    expect(actorFromRequest({ sub: ID })).toEqual({ namespace: 'control_admin', id: ID })
  })

  it('an old account stays the bare id that it always was', () => {
    expect(actingAdmin({ sub: ID })).toBe(ID)
    expect(actingAdmin({ sub: ID, proof })).toEqual(canonical)
    expect(actingAdminId(actingAdmin({ sub: ID }))).toBe(ID)
    expect(actingAdminId(actingAdmin({ sub: ID, proof }))).toBe(ID)
  })

  it('a text column holds the kind only for a canonical administrator', () => {
    expect(adminActorText(actingAdmin({ sub: ID }))).toBe(ID)
    expect(adminActorText({ namespace: 'control_admin', id: ID })).toBe(ID)
    expect(adminActorText(actingAdmin({ sub: ID, proof }))).toBe(`canonical_admin:${ID}`)
  })

  it('and the text names the same account again', () => {
    for (const actor of [
      { namespace: 'canonical_admin', id: ID },
      { namespace: 'control_admin', id: ID },
    ] as const) {
      const admin = actor.namespace === 'control_admin' ? (actor.id as LegacyAdminId) : actor
      expect(adminActorOfText(adminActorText(admin))).toEqual(actor)
    }
  })

  it('an INSERT of an old account has no further columns or parameters', () => {
    const columns = { namespace: 'kind', generation: 'generation' }
    const none = { names: '', values: '', params: [] }
    expect(adminKindColumns(null, 7, columns)).toEqual(none)
    expect(adminKindColumns(ID as LegacyAdminId, 7, columns)).toEqual(none)
    expect(adminKindColumns({ namespace: 'control_admin', id: ID }, 7, columns)).toEqual(none)
  })

  it('an INSERT of a canonical administrator names the kind, and the generation where there is one', () => {
    const admin = actingAdmin({ sub: ID, proof })
    expect(adminKindColumns(admin, 7, { namespace: 'kind', generation: 'generation' })).toEqual({
      names: ', kind, generation',
      values: ', $7::text, $8::bigint',
      // A string, because a number would round this one.
      params: ['canonical_admin', '9007199254740993'],
    })
    expect(adminKindColumns(admin, 3, { namespace: 'kind' })).toEqual({
      names: ', kind',
      values: ', $3::text',
      params: ['canonical_admin'],
    })
  })
})

describe('resolveActorLabel', () => {
  const database = (rows: unknown[]) => {
    const query = vi.fn(async (_text: string, _values?: unknown[]) => ({
      rows,
      rowCount: rows.length,
    }))
    return { query }
  }

  it.each([
    ['control_admin', 'control_admin_users', 'FROM users'],
    ['canonical_admin', 'FROM users', 'control_admin_users'],
  ] as const)('looks for a %s in one table only', async (namespace, table, other) => {
    const db = database([])
    expect(await resolveActorLabel(db, { namespace, id: ID })).toBeNull()
    expect(db.query).toHaveBeenCalledTimes(1)
    const [text, values] = db.query.mock.calls[0]!
    expect(text).toContain(table)
    expect(text).not.toContain(other)
    expect(values).toEqual([ID])

    expect(await resolveActorLabel(database([{ label: 'Name' }]), { namespace, id: ID })).toBe(
      'Name'
    )
  })

  it('asks no table about an id that cannot be in one', async () => {
    const db = database([{ label: 'Name' }])
    expect(await resolveActorLabel(db, { namespace: 'control_admin', id: 'admin' })).toBeNull()
    expect(
      await resolveActorLabel(db, { namespace: 'deployment_operator', reason: 'recovery' })
    ).toBeNull()
    expect(db.query).not.toHaveBeenCalled()
    // The same database answers a real id.
    expect(await resolveActorLabel(db, { namespace: 'control_admin', id: ID })).toBe('Name')
  })
})

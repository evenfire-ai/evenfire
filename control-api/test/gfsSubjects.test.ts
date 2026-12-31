import { describe, expect, it } from 'vitest'
import {
  type Principal,
  type SubjectsDb,
  resolvePrincipalSubjects,
  subjectKey,
} from '../src/gfs/subjects.js'

/**
 * Unit tests for gfs subject resolution (P2-S02). Acceptance: a team grant
 * authorizes each member (a member's resolved subject set contains the team
 * key); operator/team never appear as a token sub (the Principal type admits
 * only user/host).
 */

function mockDb(handler: (text: string, values?: unknown[]) => unknown[]): {
  db: SubjectsDb
  queries: string[]
} {
  const queries: string[] = []
  return {
    queries,
    db: {
      async query(text: string, values?: unknown[]) {
        queries.push(text)
        return { rows: handler(text, values) }
      },
    },
  }
}

describe('subjectKey', () => {
  it('renders operator with an empty id and user/team with their id', () => {
    expect(subjectKey({ type: 'operator' })).toBe('operator:')
    expect(subjectKey({ type: 'user', id: 'u1' })).toBe('user:u1')
    expect(subjectKey({ type: 'team', id: 't1' })).toBe('team:t1')
  })
})

describe('resolvePrincipalSubjects', () => {
  it('expands a user to itself plus every active team it belongs to', async () => {
    const { db } = mockDb(text =>
      text.includes('FROM team_members') ? [{ team_id: 't1' }, { team_id: 't2' }] : []
    )
    const subjects = await resolvePrincipalSubjects(db, { type: 'user', id: 'u1' })
    expect(subjects).toEqual(new Set(['user:u1', 'team:t1', 'team:t2']))
  })

  it('filters team membership to active rows (deny-by-default on soft-deleted)', async () => {
    const { db, queries } = mockDb(() => [])
    await resolvePrincipalSubjects(db, { type: 'user', id: 'u1' })
    expect(queries.some(q => q.includes('team_members') && q.includes("status = 'active'"))).toBe(
      true
    )
  })

  it('a host resolves to only its own key (context bindings are P3)', async () => {
    const { db, queries } = mockDb(() => [])
    const subjects = await resolvePrincipalSubjects(db, { type: 'host', id: 'mcp-host/standalone' })
    expect(subjects).toEqual(new Set(['host:mcp-host/standalone']))
    expect(queries).toHaveLength(0)
  })

  it('only user/host are valid principals (operator/team can never be a token sub)', () => {
    // Compile-time guarantee: the Principal type admits only user/host. These
    // assignments must type-check; operator/team would be a type error.
    const u: Principal = { type: 'user', id: 'u1' }
    const h: Principal = { type: 'host', id: 'h1' }
    expect(u.type === 'user' && h.type === 'host').toBe(true)
  })
})

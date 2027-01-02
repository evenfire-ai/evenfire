import { describe, expect, it } from 'vitest'
import {
  issueRpcAccessToken,
  signRpcAccessToken,
  verifyRpcAccessToken,
} from '../src/utils/auth/rpcAuthToken.js'

describe('RPC access token scope binding', () => {
  it('issues and verifies a user-scoped token without a team id', () => {
    const issued = issueRpcAccessToken(
      { userId: 'user-1', teamId: null, role: 'member' },
      ['host:message:invoke'],
      ['pro-agent']
    )

    expect(issued).toMatchObject({
      accessScope: 'user',
      teamId: null,
      scopes: ['host:message:invoke'],
      hostRefs: ['pro-agent'],
    })
    expect(verifyRpcAccessToken(issued!.token)).toMatchObject({
      sub: 'user-1',
      typ: 'user',
      accessScope: 'user',
      teamId: null,
      hostRefs: ['pro-agent'],
    })
  })

  it('keeps team-scoped issuance unchanged', () => {
    const issued = issueRpcAccessToken(
      { userId: 'user-1', teamId: 'team-1', role: 'member' },
      ['host:message:invoke', 'mcp:servers:list'],
      ['pro-agent']
    )

    expect(issued).toMatchObject({
      accessScope: 'team',
      teamId: 'team-1',
      scopes: ['host:message:invoke', 'mcp:servers:list'],
    })
    expect(verifyRpcAccessToken(issued!.token)).toMatchObject({
      accessScope: 'team',
      teamId: 'team-1',
    })
  })

  it('allows sandbox UI but drops a scope no role grants from user-scoped tokens', () => {
    const issued = issueRpcAccessToken(
      { userId: 'user-1', teamId: null, role: 'member' },
      ['host:message:invoke', 'host:cron:ack', 'sandbox:ui:view'],
      ['pro-agent'],
      ['sandbox:ui:view']
    )

    expect(issued).toMatchObject({
      accessScope: 'user',
      teamId: null,
      scopes: ['host:message:invoke', 'sandbox:ui:view'],
      droppedScopes: ['host:cron:ack'],
    })
    expect(verifyRpcAccessToken(issued!.token)?.scopes).toEqual([
      'host:message:invoke',
      'sandbox:ui:view',
    ])
  })

  it('accepts legacy team tokens that predate the accessScope claim', () => {
    const token = signRpcAccessToken({
      sub: 'user-1',
      typ: 'user',
      teamId: 'team-1',
      role: 'member',
      scopes: ['host:message:invoke'],
      hostRefs: ['pro-agent'],
      jti: 'legacy-team-token',
    })

    expect(verifyRpcAccessToken(token)).toMatchObject({
      accessScope: 'team',
      teamId: 'team-1',
    })
  })

  it('rejects inconsistent scope/team combinations and wildcard hosts', () => {
    const userScopeWithTeam = signRpcAccessToken({
      sub: 'user-1',
      typ: 'user',
      accessScope: 'user',
      teamId: 'team-1',
      role: 'member',
      scopes: ['host:message:invoke'],
      hostRefs: ['pro-agent'],
      jti: 'invalid-user-team',
    })
    const teamScopeWithoutTeam = signRpcAccessToken({
      sub: 'user-1',
      typ: 'user',
      accessScope: 'team',
      teamId: null,
      role: 'member',
      scopes: ['host:message:invoke'],
      hostRefs: ['pro-agent'],
      jti: 'invalid-teamless-team-scope',
    })
    const wildcardHost = signRpcAccessToken({
      sub: 'user-1',
      typ: 'user',
      accessScope: 'user',
      teamId: null,
      role: 'member',
      scopes: ['host:message:invoke'],
      hostRefs: ['pro-agent', '*'],
      jti: 'invalid-wildcard',
    })

    expect(verifyRpcAccessToken(userScopeWithTeam)).toBeNull()
    expect(verifyRpcAccessToken(teamScopeWithoutTeam)).toBeNull()
    expect(verifyRpcAccessToken(wildcardHost)).toBeNull()
  })
})

describe('host:model:write default grant (spec §8.2)', () => {
  // Per-session model selection is granted to every role: the blast radius is the
  // caller's own session and the operator's control is the model allowlist.
  it.each(['admin', 'inviter', 'member'] as const)(
    'includes host:model:write in the default scopes for %s',
    role => {
      const issued = issueRpcAccessToken(
        { userId: 'user-1', teamId: 'team-1', role },
        [],
        ['pro-agent']
      )
      expect(issued?.scopes).toContain('host:model:write')
    }
  )

  it('grants host:model:write when explicitly requested by a member', () => {
    const issued = issueRpcAccessToken(
      { userId: 'user-1', teamId: 'team-1', role: 'member' },
      ['host:model:write'],
      ['pro-agent']
    )
    expect(issued?.scopes).toEqual(['host:model:write'])
  })
})

describe('host:session:write default grant (session rename)', () => {
  // Per-session write (rename) is granted to every role: the blast radius is the
  // caller's own session. It is a dedicated scope rather than a reuse of
  // host:session:read, which is minted on every listing.
  it.each(['admin', 'inviter', 'member'] as const)(
    'includes host:session:write in the default scopes for %s',
    role => {
      const issued = issueRpcAccessToken(
        { userId: 'user-1', teamId: 'team-1', role },
        [],
        ['pro-agent']
      )
      expect(issued?.scopes).toContain('host:session:write')
    }
  )

  it('grants host:session:write when explicitly requested by a member', () => {
    // Exercises normalizeRequestedScopes: an unknown scope is dropped silently,
    // so a write-only token surviving issuance proves the normalizer recognizes
    // host:session:write.
    const issued = issueRpcAccessToken(
      { userId: 'user-1', teamId: 'team-1', role: 'member' },
      ['host:session:write'],
      ['pro-agent']
    )
    expect(issued?.scopes).toEqual(['host:session:write'])
  })
})

describe.each([
  ['team', 'team-1'],
  ['teamless', null],
])('scope request of a %s session', (_name, teamId) => {
  const issue = (scopes: unknown) =>
    issueRpcAccessToken({ userId: 'user-1', teamId, role: 'member' }, scopes, ['pro-agent'])

  it.each([
    { scopes: ['desktop:view'] },
    { scopes: ['made:up', 'host:unknown'] },
    { scopes: [42, null] },
    { scopes: [''] },
  ])('refuses $scopes: a list that names no known scope', ({ scopes }) => {
    expect(issue(scopes)).toBeNull()
  })

  it('refuses a known scope the role never grants', () => {
    expect(issue(['host:cron:ack'])).toBeNull()
  })

  it.each([{ scopes: [] }, { scopes: undefined }, { scopes: null }, { scopes: 'desktop:view' }])(
    'grants every role default for $scopes',
    ({ scopes }) => {
      expect(issue(scopes)?.scopes).toEqual([
        'mcp:servers:list',
        'mcp:server:invoke',
        'host:health:read',
        'host:status:read',
        'host:activity:read',
        'host:message:invoke',
        'host:wake:write',
        'host:task:read',
        'host:approval:write',
        'host:session:read',
        'host:session:write',
        'host:model:write',
      ])
    }
  )

  it('keeps the known part of a mixed list', () => {
    expect(issue(['made:up', 'host:status:read'])?.scopes).toEqual(['host:status:read'])
  })
})

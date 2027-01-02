import { beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { config } from '../src/config.js'
import { HOST_ACCESS_OF_USER_SQL } from '../src/services/access/hostAccess.js'
import { userHasContextEnablingMcpServer } from '../src/services/access/mcpConsentAccess.js'
import {
  resolveConnectorsForAgents,
  resolveInvocableMcpServersForContexts,
} from '../src/services/access/mcpInvocable.js'
import {
  membership,
  membershipResult,
  seedAgentHost,
  seedAllowlistedContext,
} from './fixtures/contextAllowlist.js'
import { MockGateway } from './mockGateway.js'

/**
 * The access rule shared by the per-user OAuth connect gate and its callback:
 * a user may connect a server iff some Context they reach allowlists it in
 * `spec.mcpServers` — directly (user_contexts) or through an agent assigned to
 * them or to one of their teams (→ a Host the agent directory shows → its
 * contextRef). A Context granted only to a team does not count by itself.
 * Membership is answered at the pool, by the reference models of the access
 * queries; allowlists are written through the real allowlist writer onto the
 * gateway fake; Host CRs are hand-written (no exported producer).
 */

const mockPoolQuery = vi.fn()
vi.mock('../src/db.js', () => ({
  pool: { query: (...args: unknown[]) => mockPoolQuery(...args) },
}))

const MCP_NS = config.mcpServersNamespace
const HOSTS_NS = config.hostsNamespace
const USER = '10000000-0000-4000-8000-000000000001'
const OTHER_USER = '10000000-0000-4000-8000-000000000002'

const isDirect = (row: unknown) => (row as { direct: boolean }).direct

function check(gateway: MockGateway, userId: string, mcpServerName: string): Promise<boolean> {
  return userHasContextEnablingMcpServer({
    db: { query: mockPoolQuery },
    gateway: gateway as never,
    contextsNamespace: MCP_NS,
    hostsNamespace: HOSTS_NS,
    userId,
    mcpServerName,
  })
}

describe('userHasContextEnablingMcpServer', () => {
  let gateway: MockGateway

  beforeEach(() => {
    gateway = new MockGateway(MCP_NS)
    mockPoolQuery.mockReset()
  })

  it('true when one of the user Contexts allowlists the server', async () => {
    await seedAllowlistedContext(gateway, 'ctx-owner', ['notion'])
    await seedAllowlistedContext(gateway, 'ctx-business', ['notion', 'gdrive'])
    membership(mockPoolQuery, { contexts: { [USER]: ['ctx-business', 'ctx-unrelated'] } })
    expect(await check(gateway, USER, 'notion')).toBe(true)
  })

  it('false when another user, not the asked one, belongs to the allowlisting Context', async () => {
    await seedAllowlistedContext(gateway, 'ctx-business', ['notion'])
    membership(mockPoolQuery, { contexts: { [OTHER_USER]: ['ctx-business'] } })
    expect(await check(gateway, USER, 'notion')).toBe(false)
  })

  it('false when none of the user Contexts allowlists the server', async () => {
    await seedAllowlistedContext(gateway, 'ctx-a', ['gdrive'])
    await seedAllowlistedContext(gateway, 'ctx-b', [])
    membership(mockPoolQuery, { contexts: { [USER]: ['ctx-a', 'ctx-b'] } })
    expect(await check(gateway, USER, 'notion')).toBe(false)
  })

  it('false when the allowlisting Context is one the user is NOT a member of', async () => {
    await seedAllowlistedContext(gateway, 'ctx-owner', ['notion'])
    await seedAllowlistedContext(gateway, 'ctx-mine', [])
    membership(mockPoolQuery, { contexts: { [USER]: ['ctx-mine'] } })
    expect(await check(gateway, USER, 'notion')).toBe(false)
  })

  it('false without listing Contexts when the user belongs to none', async () => {
    await seedAllowlistedContext(gateway, 'ctx-owner', ['notion'])
    membership(mockPoolQuery, { contexts: { [USER]: [] } })
    const listSpy = vi.spyOn(gateway, 'listResource')
    expect(await check(gateway, USER, 'notion')).toBe(false)
    expect(listSpy).not.toHaveBeenCalled()
  })

  it('false, without listing Contexts, for a Context granted only to a team', async () => {
    await seedAllowlistedContext(gateway, 'ctx-team', ['notion'])
    membership(mockPoolQuery, { teams: { [USER]: [{ contexts: ['ctx-team'] }] } })
    const listSpy = vi.spyOn(gateway, 'listResource')
    expect(await check(gateway, USER, 'notion')).toBe(false)
    expect(listSpy).not.toHaveBeenCalled()
  })

  it('false without any read for a user id that is not a canonical uuid', async () => {
    await seedAllowlistedContext(gateway, 'ctx-owner', ['notion'])
    membership(mockPoolQuery, { contexts: { 'user-1': ['ctx-owner'] } })
    expect(await check(gateway, 'user-1', 'notion')).toBe(false)
    expect(mockPoolQuery).not.toHaveBeenCalled()
  })

  it('propagates a Context list failure instead of answering false', async () => {
    membership(mockPoolQuery, { contexts: { [USER]: ['ctx-a'] } })
    vi.spyOn(gateway, 'listResource').mockRejectedValueOnce(new Error('apiserver down'))
    await expect(check(gateway, USER, 'notion')).rejects.toThrow('apiserver down')
  })
})

describe('userHasContextEnablingMcpServer — Contexts reached through assigned agents', () => {
  let gateway: MockGateway

  beforeEach(() => {
    gateway = new MockGateway(MCP_NS)
    mockPoolQuery.mockReset()
  })

  it('S1: no direct Contexts, an assigned agent whose Context allowlists the server → true', async () => {
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    await seedAgentHost(gateway, 'host-c', 'ctx-c')
    membership(mockPoolQuery, { agents: { [USER]: ['host-c'] } })
    expect(await check(gateway, USER, 'gdrive')).toBe(true)
  })

  it('S2: the direct Context dropped the server, an assigned agent Context still allowlists it → true', async () => {
    await seedAllowlistedContext(gateway, 'ctx-owner', [])
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    await seedAgentHost(gateway, 'host-c', 'ctx-c')
    membership(mockPoolQuery, {
      contexts: { [USER]: ['ctx-owner'] },
      agents: { [USER]: ['host-c'] },
    })
    expect(await check(gateway, USER, 'gdrive')).toBe(true)
  })

  it('an agent assigned only to a team of the user counts', async () => {
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    await seedAgentHost(gateway, 'host-c', 'ctx-c')
    membership(mockPoolQuery, { teams: { [USER]: [{}, { agents: ['host-c'] }] } })
    expect(await check(gateway, USER, 'gdrive')).toBe(true)
  })

  it('an agent assigned to another user does not count', async () => {
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    await seedAgentHost(gateway, 'host-c', 'ctx-c')
    membership(mockPoolQuery, { agents: { [OTHER_USER]: ['host-c'] } })
    expect(await check(gateway, USER, 'gdrive')).toBe(false)
  })

  it('a disabled Host does not count', async () => {
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    await seedAgentHost(gateway, 'host-c', 'ctx-c', { enabled: false })
    membership(mockPoolQuery, { agents: { [USER]: ['host-c'] } })
    expect(await check(gateway, USER, 'gdrive')).toBe(false)
  })

  it('the legacy fleet-wide sentinel Host does not count', async () => {
    expect(HOSTS_NS).toBe('mcp-host')
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    await seedAgentHost(gateway, 'standalone', 'ctx-c')
    membership(mockPoolQuery, { agents: { [USER]: ['standalone'] } })
    expect(await check(gateway, USER, 'gdrive')).toBe(false)
  })

  it('a deleting Host does not count', async () => {
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    await seedAgentHost(gateway, 'host-c', 'ctx-c')
    const real = gateway.getResource.bind(gateway)
    vi.spyOn(gateway, 'getResource').mockImplementation(async (plural, name, ns) => {
      const row = (await real(plural, name, ns)) as { metadata: Record<string, unknown> }
      return plural === 'hosts'
        ? { ...row, metadata: { ...row.metadata, deletionTimestamp: '2026-10-12T00:00:00Z' } }
        : row
    })
    membership(mockPoolQuery, { agents: { [USER]: ['host-c'] } })
    expect(await check(gateway, USER, 'gdrive')).toBe(false)
  })

  it('a Host whose directory name differs from the assigned agent name does not count', async () => {
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    await seedAgentHost(gateway, 'host-other', 'ctx-c')
    const real = gateway.getResource.bind(gateway)
    vi.spyOn(gateway, 'getResource').mockImplementation(async (plural, name, ns) =>
      plural === 'hosts' ? real(plural, 'host-other', ns) : real(plural, name, ns)
    )
    membership(mockPoolQuery, { agents: { [USER]: ['host-c'] } })
    expect(await check(gateway, USER, 'gdrive')).toBe(false)
  })

  it('a Host that reports another namespace does not count', async () => {
    // The read in the hosts namespace succeeds and the Host is enabled, so only
    // the directory's reported-namespace check can turn this into false; a Host
    // merely stored elsewhere would 404 and prove nothing about that check.
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    await seedAgentHost(gateway, 'host-c', 'ctx-c', { enabled: true })
    const real = gateway.getResource.bind(gateway)
    vi.spyOn(gateway, 'getResource').mockImplementation(async (plural, name, ns) => {
      const row = (await real(plural, name, ns)) as { metadata: Record<string, unknown> }
      return plural === 'hosts'
        ? { ...row, metadata: { ...row.metadata, namespace: 'some-other-namespace' } }
        : row
    })
    membership(mockPoolQuery, { agents: { [USER]: ['host-c'] } })
    expect(await check(gateway, USER, 'gdrive')).toBe(false)
  })

  it('a missing (404) Host is ignored, the other agents still count', async () => {
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    await seedAgentHost(gateway, 'host-c', 'ctx-c')
    membership(mockPoolQuery, { agents: { [USER]: ['host-gone', 'host-c'] } })
    expect(await check(gateway, USER, 'gdrive')).toBe(true)
  })

  it('a Host read that already failed does not matter when a later one allows', async () => {
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    await seedAgentHost(gateway, 'host-c', 'ctx-c')
    const real = gateway.getResource.bind(gateway)
    vi.spyOn(gateway, 'getResource').mockImplementation(async (plural, name, ns) => {
      if (name === 'host-broken') throw new Error('apiserver unavailable')
      // Answers once the broken read has settled.
      await new Promise(resolve => setImmediate(resolve))
      return real(plural, name, ns)
    })
    membership(mockPoolQuery, {
      agents: { [USER]: ['host-c'] },
      teams: { [USER]: [{ agents: ['host-broken'] }] },
    })
    expect(await check(gateway, USER, 'gdrive')).toBe(true)
  })

  it('holds one database connection at a time', async () => {
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    await seedAgentHost(gateway, 'host-c', 'ctx-c')
    let inFlight = 0
    let most = 0
    mockPoolQuery.mockImplementation(async (sql: unknown, values: unknown) => {
      inFlight += 1
      most = Math.max(most, inFlight)
      await new Promise(resolve => setImmediate(resolve))
      inFlight -= 1
      return membershipResult(sql, values, { agents: { [USER]: ['host-c'] } })
    })
    expect(await check(gateway, USER, 'gdrive')).toBe(true)
    expect(most).toBe(1)
  })

  it('stalled Hosts of a team do not keep the direct Host from being read', async () => {
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    await seedAgentHost(gateway, 'host-direct', 'ctx-c')
    const real = gateway.getResource.bind(gateway)
    vi.spyOn(gateway, 'getResource').mockImplementation((plural, name, ns) =>
      name.startsWith('host-team-') ? new Promise(() => {}) : real(plural, name, ns)
    )
    // As many as are read at once.
    const teamHosts = Array.from({ length: 20 }, (_, i) => `host-team-${i}`)
    const grants = {
      agents: { [USER]: ['host-direct'] },
      teams: { [USER]: [{ agents: teamHosts }] },
    }
    // The query promises no order: the direct Host may come last.
    mockPoolQuery.mockImplementation(async (sql: unknown, values: unknown) => {
      const result = membershipResult(sql, values, grants)!
      return {
        ...result,
        rows: result.rows.toSorted((a, b) => Number(isDirect(a)) - Number(isDirect(b))),
      }
    })
    const { rows } = await mockPoolQuery(HOST_ACCESS_OF_USER_SQL, [USER])
    expect(rows.map(isDirect)).toEqual([...teamHosts.map(() => false), true])

    expect(await check(gateway, USER, 'gdrive')).toBe(true)
  }, 15_000)

  it('a Host read refused by the apiserver does not surface as a refusal of the user', async () => {
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    const refused = Object.assign(new Error('hosts is forbidden'), { statusCode: 403 })
    vi.spyOn(gateway, 'getResource').mockRejectedValue(refused)
    membership(mockPoolQuery, { agents: { [USER]: ['host-c'] } })
    const failure = await check(gateway, USER, 'gdrive').catch((error: unknown) => error)
    expect(failure).toMatchObject({ cause: refused })
    expect(failure).not.toHaveProperty('statusCode')
  })

  it('a non-404 Host read failure propagates when the direct Contexts do not enable the server', async () => {
    await seedAllowlistedContext(gateway, 'ctx-c', ['gdrive'])
    await seedAgentHost(gateway, 'host-c', 'ctx-c')
    vi.spyOn(gateway, 'getResource').mockRejectedValue(
      Object.assign(new Error('apiserver unavailable'), { statusCode: 503 })
    )
    membership(mockPoolQuery, { agents: { [USER]: ['host-c'] } })
    await expect(check(gateway, USER, 'gdrive')).rejects.toThrow('apiserver unavailable')
  })

  it('a Host read failure does not matter when a direct Context already enables the server', async () => {
    await seedAllowlistedContext(gateway, 'ctx-business', ['gdrive'])
    await seedAgentHost(gateway, 'host-c', 'ctx-c')
    const hostRead = vi
      .spyOn(gateway, 'getResource')
      .mockRejectedValue(Object.assign(new Error('apiserver unavailable'), { statusCode: 503 }))
    membership(mockPoolQuery, {
      contexts: { [USER]: ['ctx-business'] },
      agents: { [USER]: ['host-c'] },
    })
    expect(await check(gateway, USER, 'gdrive')).toBe(true)
    expect(hostRead).not.toHaveBeenCalled()
  })
})

/**
 * What the user is offered must be connectable: every server the connectors
 * panel classifies as `oauth-user` for the user's own agents, or the flat
 * `/mcp-servers` rail returns for their Contexts (all grants present), passes
 * the consent gate. The gate is wider than both by exactly the agents of the
 * user's teams — inside this generator, where every server is an enabled
 * user-scope OAuth server with a URL: the gate reads allowlists alone and
 * ignores `enabled`, transport and auth type, so outside it it is wider still.
 */
describe('consent gate vs. what the catalogs offer (property)', () => {
  const contextNames = ['ctx-a', 'ctx-b', 'ctx-c']
  const hostNames = ['host-1', 'host-2', 'host-3']
  const servers = ['s1', 's2', 's3']
  /**
   * Unit stand-in for the grants table, hand-written because the real writer
   * (`upsertOAuthGrant`) needs a Postgres and this property must run in the
   * default suite. Contract assumed: `oauthGrantExists` reports a grant iff
   * its `SELECT 1 FROM oauth_grants … LIMIT 1` returns a row, so answering
   * every query with one row means "every server has a grant". The property
   * asserts that meaning on each run (the flat rail returns exactly the
   * allowlisted servers) so a stub that drifts fails here instead of
   * silently shrinking what the flat rail offers.
   */
  const allGrantsPresent = { query: async () => ({ rows: [{ '?column?': 1 }], rowCount: 1 }) }

  async function seedUserOauthServer(gateway: MockGateway, name: string): Promise<void> {
    await gateway.createResource(
      'mcpservers',
      {
        metadata: { name },
        spec: {
          contextRef: 'ctx-a',
          image: 'example/mcp:1',
          transport: { type: 'streamableHttp', url: `https://${name}.example.com/mcp` },
          auth: { type: 'oauth' },
          oauth: { id: `${name}-client`, grantScope: 'user' },
        },
      },
      MCP_NS
    )
  }

  it('panel ∪ flat rail ∪ agents of the teams ⇔ gate', async () => {
    // Often enough nothing of the user's own, or their teams would seldom add anything.
    const orNone = (names: fc.Arbitrary<string[]>) => fc.oneof(names, fc.constant<string[]>([]))
    let runsWithFlatOffer = 0
    let allowedOnlyByTeam = 0
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          allowlists: fc.dictionary(
            fc.constantFrom(...contextNames),
            fc.uniqueArray(fc.constantFrom(...servers), { maxLength: 3 })
          ),
          hosts: fc.dictionary(
            fc.constantFrom(...hostNames),
            fc.record({
              contextRef: fc.constantFrom(...contextNames),
              enabled: fc.constantFrom(true, true, false),
            })
          ),
          userContexts: orNone(fc.uniqueArray(fc.constantFrom(...contextNames), { maxLength: 3 })),
          userAgents: orNone(
            fc.uniqueArray(fc.constantFrom(...hostNames, 'host-gone'), { maxLength: 4 })
          ),
          teams: fc.array(
            fc.record({
              agents: fc.uniqueArray(fc.constantFrom(...hostNames, 'host-gone'), { maxLength: 2 }),
              contexts: fc.uniqueArray(fc.constantFrom(...contextNames), { maxLength: 2 }),
            }),
            { maxLength: 2 }
          ),
        }),
        async ({ allowlists, hosts, userContexts, userAgents, teams }) => {
          const gateway = new MockGateway(MCP_NS)
          for (const name of servers) await seedUserOauthServer(gateway, name)
          for (const name of contextNames) {
            await seedAllowlistedContext(gateway, name, allowlists[name] ?? [])
          }
          for (const [name, h] of Object.entries(hosts)) {
            await seedAgentHost(gateway, name, h.contextRef, { enabled: h.enabled })
          }
          membership(mockPoolQuery, {
            contexts: { [USER]: userContexts },
            agents: { [USER]: userAgents },
            teams: { [USER]: teams },
          })

          const panel = await resolveConnectorsForAgents(
            gateway as never,
            {
              mcpServersNamespace: MCP_NS,
              contextsNamespace: MCP_NS,
              hostsNamespace: HOSTS_NS,
              agentNames: userAgents,
              userId: USER,
            },
            allGrantsPresent as never
          )
          const flat = await resolveInvocableMcpServersForContexts(
            gateway as never,
            MCP_NS,
            userContexts,
            USER,
            allGrantsPresent as never,
            MCP_NS
          )
          const allowlistedForUser = new Set(userContexts.flatMap(id => allowlists[id] ?? []))
          expect(flat.map(s => s.name).sort()).toEqual([...allowlistedForUser].sort())
          if (flat.length > 0) runsWithFlatOffer++

          const offered = new Set<string>(flat.map(s => s.name))
          for (const agent of panel) {
            for (const c of agent.connectors) if (c.authKind === 'oauth-user') offered.add(c.name)
          }

          const byTeams = new Set(
            teams.flatMap(team =>
              team.agents.flatMap(agent => {
                const host = hosts[agent]
                return host?.enabled ? (allowlists[host.contextRef] ?? []) : []
              })
            )
          )
          for (const name of servers) {
            expect({ name, gate: await check(gateway, USER, name) }).toEqual({
              name,
              gate: offered.has(name) || byTeams.has(name),
            })
            if (byTeams.has(name) && !offered.has(name)) allowedOnlyByTeam++
          }
        }
      ),
      { numRuns: 200 }
    )
    expect(runsWithFlatOffer).toBeGreaterThan(0)
    expect(allowedOnlyByTeam).toBeGreaterThan(0)
  })
})

it('compares allowlist entries without trimming (oracle)', async () => {
  // Padded variants are reachable: the allowlist writer stores the name as given.
  const serverName = fc.constantFrom('notion', 'gdrive', ' notion', 'gdrive ')
  await fc.assert(
    fc.asyncProperty(
      fc.uniqueArray(serverName, { maxLength: 4 }),
      serverName,
      async (allowlist, asked) => {
        const gateway = new MockGateway(MCP_NS)
        await seedAllowlistedContext(gateway, 'ctx-a', allowlist)
        membership(mockPoolQuery, { contexts: { [USER]: ['ctx-a'] } })
        expect(await check(gateway, USER, asked)).toBe(allowlist.includes(asked))
      }
    ),
    { numRuns: 100 }
  )
})

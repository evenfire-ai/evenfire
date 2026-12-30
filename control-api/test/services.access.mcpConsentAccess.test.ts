/**
 * The two pieces of the consent gate that decide without a route around them:
 * the pure rule, against a reference written from its definition, and the read
 * of the agents' Hosts, against a gateway whose answers the test releases.
 */
import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { config } from '../src/config.js'
import type { HostAccess } from '../src/services/access/hostAccess.js'
import { type ConsentAccess, consentAccess } from '../src/services/access/mcpConsentAccess.js'
import { type AgentHostRead, readAgentHosts } from '../src/services/access/mcpInvocable.js'
import { seedAgentHost } from './fixtures/contextAllowlist.js'
import { MockGateway } from './mockGateway.js'

const HOSTS_NS = config.hostsNamespace

/** The gateway fake, with every Host in `hosts` (name → contextRef). */
async function gatewayWith(hosts: Record<string, string>): Promise<MockGateway> {
  const gateway = new MockGateway()
  for (const [name, contextRef] of Object.entries(hosts)) {
    await seedAgentHost(gateway, name, contextRef)
  }
  return gateway
}

const unavailable = Object.assign(new Error('apiserver unavailable'), { statusCode: 503 })

describe('consentAccess', () => {
  const CONTEXTS = ['ctx-a', 'ctx-b'] as const
  const HOSTS = ['host-a1', 'host-a2', 'host-b'] as const
  const contextOf = { 'host-a1': 'ctx-a', 'host-a2': 'ctx-a', 'host-b': 'ctx-b' } as const
  const TEAM = { teamId: 'a1111111-1111-4111-8111-111111111111' }

  // Every way to reach a resource, and none.
  const accessArb = fc.constantFrom<HostAccess | null>(
    null,
    { direct: true, teams: [] },
    { direct: false, teams: [TEAM] },
    { direct: true, teams: [TEAM] }
  )
  const reachArb = <K extends string>(keys: readonly K[]) =>
    fc
      .tuple(...keys.map(() => accessArb))
      .map(
        values => new Map(keys.flatMap((key, i) => (values[i] ? [[key, values[i]] as const] : [])))
      )
  const readKindArb = fc.constantFrom(
    'visible' as const,
    'absent' as const,
    'failed' as const,
    'pending' as const
  )

  it('answers what its definition says for every state of the reads', async () => {
    const reads = await readAgentHosts(await gatewayWith(contextOf), HOSTS_NS, HOSTS)
    const seen: Record<ConsentAccess, number> = { allowed: 0, denied: 0, unknown: 0 }
    fc.assert(
      fc.property(
        fc.constantFrom('user' as const, 'context' as const),
        reachArb(CONTEXTS),
        reachArb(HOSTS),
        fc.subarray([...CONTEXTS]),
        fc.tuple(...HOSTS.map(() => readKindArb)),
        (grantScope, contexts, hosts, enabling, kinds) => {
          const kindOf = Object.fromEntries(HOSTS.map((host, i) => [host, kinds[i]]))
          const hostReads = new Map<string, AgentHostRead>()
          for (const host of HOSTS) {
            if (kindOf[host] === 'visible') hostReads.set(host, reads.get(host)!)
            if (kindOf[host] === 'absent') hostReads.set(host, { kind: 'absent' })
            if (kindOf[host] === 'failed') {
              hostReads.set(host, { kind: 'failed', error: unavailable })
            }
          }

          const counted = HOSTS.filter(host => {
            const access = hosts.get(host)
            return access && (access.direct || (grantScope === 'user' && access.teams.length > 0))
          })
          const allowed =
            enabling.some(context => contexts.get(context)?.direct) ||
            counted.some(host => kindOf[host] === 'visible' && enabling.includes(contextOf[host]))
          const unread = counted.some(host => ['failed', 'pending'].includes(kindOf[host]!))
          const expected = allowed ? 'allowed' : unread ? 'unknown' : 'denied'

          const answer = consentAccess({
            grantScope,
            reached: { contexts, hosts },
            enablingContexts: new Set(enabling),
            hostReads,
          })
          expect(answer).toBe(expected)
          seen[answer] += 1
        }
      ),
      { numRuns: 2_000 }
    )
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(0)
  })
})

describe('readAgentHosts', () => {
  const names = (count: number) => Array.from({ length: count }, (_, i) => `host-${i}`)
  const never = () => new Promise<never>(() => {})

  it('answers each Host on its own: visible, absent or failed', async () => {
    const gateway = await gatewayWith({ ok: 'ctx-a', broken: 'ctx-a' })
    await seedAgentHost(gateway, 'disabled', 'ctx-a', { enabled: false })
    const real = gateway.getResource.bind(gateway)
    vi.spyOn(gateway, 'getResource').mockImplementation((plural, name, namespace) =>
      name === 'broken' ? Promise.reject(unavailable) : real(plural, name, namespace)
    )

    const reads = await readAgentHosts(gateway, HOSTS_NS, ['ok', 'broken', 'gone', 'disabled'])

    expect(reads.get('ok')).toMatchObject({
      kind: 'visible',
      host: { spec: { contextRef: 'ctx-a' } },
      directoryEntry: { name: 'ok' },
    })
    expect(reads.get('broken')).toEqual({ kind: 'failed', error: unavailable })
    expect(reads.get('gone')).toEqual({ kind: 'absent' })
    expect(reads.get('disabled')).toEqual({ kind: 'absent' })
  })

  it('never has more than 20 reads in flight, and reads every Host', async () => {
    const hosts = names(50)
    let inFlight = 0
    let most = 0
    const gateway = {
      getResource: vi.fn(async () => {
        inFlight += 1
        most = Math.max(most, inFlight)
        await new Promise(resolve => setImmediate(resolve))
        inFlight -= 1
        return {}
      }),
    }
    const reads = await readAgentHosts(gateway, HOSTS_NS, hosts)
    expect(most).toBe(20)
    expect([...reads.keys()].sort()).toEqual([...hosts].sort())
    expect(gateway.getResource).toHaveBeenCalledTimes(50)
  })

  it('gives all the reads one deadline: what it leaves unanswered or queued fails with a timeout', async () => {
    const getResource = vi.fn(never)
    const startedAt = performance.now()
    const reads = await Promise.race([
      readAgentHosts({ getResource }, HOSTS_NS, names(50)),
      new Promise<Map<string, AgentHostRead>>(resolve =>
        setTimeout(() => resolve(new Map()), 20_000)
      ),
    ])
    const elapsedMs = performance.now() - startedAt

    // A deadline per read would take three rounds of 5 s.
    expect(elapsedMs).toBeGreaterThan(4_900)
    expect(elapsedMs).toBeLessThan(9_500)
    expect(getResource).toHaveBeenCalledTimes(20)
    expect(reads.size).toBe(50)
    for (const read of reads.values()) {
      expect(read).toMatchObject({ kind: 'failed', error: { name: 'TimeoutError' } })
    }
  }, 30_000)

  it('returns once `enough` holds, aborting the rest and starting no other', async () => {
    const real = await gatewayWith({ 'host-3': 'ctx-a' })
    const signals: AbortSignal[] = []
    const getResource = vi.fn(
      (plural: 'hosts', name: string, namespace?: string, signal?: AbortSignal) => {
        signals.push(signal!)
        return name === 'host-3' ? real.getResource(plural, name, namespace) : never()
      }
    )
    const reads = await readAgentHosts(
      { getResource } as never,
      HOSTS_NS,
      names(50),
      soFar => soFar.get('host-3')?.kind === 'visible'
    )
    expect([...reads.keys()]).toEqual(['host-3'])
    expect(getResource).toHaveBeenCalledTimes(20)
    expect(signals.every(signal => signal.aborted)).toBe(true)
  })

  it('reads nothing for no Hosts', async () => {
    const getResource = vi.fn(never)
    expect(await readAgentHosts({ getResource }, HOSTS_NS, [])).toEqual(new Map())
    expect(getResource).not.toHaveBeenCalled()
  })
})

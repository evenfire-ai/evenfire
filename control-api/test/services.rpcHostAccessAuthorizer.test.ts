import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { config } from '../src/config.js'
import type { DbClient } from '../src/db.js'
import type { K8sGateway } from '../src/k8s.js'
import type { RpcAccessClaims } from '../src/profileTypes.js'
import { isHostAccessAllowed } from '../src/services/access/hostAccess.js'
import { authorizeRpcHostAccess } from '../src/services/access/rpcHostAccessAuthorizer.js'
import { signRpcAccessToken, verifyRpcAccessToken } from '../src/utils/auth/rpcAuthToken.js'
import {
  HOSTS,
  hostAccessQuestions,
  hostAccessStateArb,
  memberState,
  referenceHostAccess,
} from './fixtures/hostAccessModel.js'
import { createFakeOperationalGateway, hostObject } from './helpers/fakeOperationalGateway.js'
import { hostAccessDb } from './helpers/hostAccessDb.js'
import { TemporaryKubernetesApi } from './helpers/temporaryKubernetesApi.js'
import { gatewayTo } from './helpers/temporaryKubernetesGateway.js'

const USER = '00000000-0000-4000-8000-000000000001'
const OTHER_USER = '00000000-0000-4000-8000-000000000009'
const TEAM = '00000000-0000-4000-8000-000000000002'

/** The claims control-api reads back from a token it signed. */
function issuedClaims(
  hostRefs: string[],
  { sub = USER, teamId = TEAM }: { sub?: string; teamId?: string | null } = {}
): RpcAccessClaims {
  const claims = verifyRpcAccessToken(
    signRpcAccessToken({
      sub,
      typ: 'user',
      accessScope: teamId ? 'team' : 'user',
      teamId,
      scopes: ['host:message:invoke'],
      hostRefs,
      jti: 'rpc-token-jti',
    })
  )
  if (!claims) throw new Error('Control API rejected its own signed RPC token')
  return claims
}

function countingDb(state: Parameters<typeof hostAccessDb>[0]) {
  return { query: vi.fn(hostAccessDb(state).query) }
}

describe('authorizeRpcHostAccess', () => {
  const kube = new TemporaryKubernetesApi()
  let gateway: K8sGateway

  beforeAll(async () => {
    await kube.start()
    kube.put('hosts', config.hostsNamespace, hostObject('host-a'))
    kube.put('hosts', config.hostsNamespace, hostObject('host-b'))
    kube.put('hosts', config.hostsNamespace, hostObject('host-off', { enabled: false }))
    kube.put('hosts', config.hostsNamespace, {
      ...hostObject('host-unset'),
      spec: {},
    })
    gateway = gatewayTo(kube)
  })

  afterAll(() => kube.close())

  beforeEach(() => {
    kube.requests.length = 0
  })

  const authorize = (
    claims: RpcAccessClaims,
    hostRef: string,
    db: Pick<DbClient, 'query'>,
    userId = USER
  ) => authorizeRpcHostAccess(gateway, claims, userId, hostRef, db)

  it('authorizes exactly the Hosts the user enters, whatever team the token names', async () => {
    const { gateway: hosts } = createFakeOperationalGateway({
      objects: { hosts: HOSTS.map(name => hostObject(name)) },
    })
    // Signed once: a signature per question would dominate the run.
    const verified = issuedClaims([...HOSTS])
    const seen = new Set<boolean>()
    await fc.assert(
      fc.asyncProperty(hostAccessStateArb, async state => {
        const db = hostAccessDb(state)
        for (const { userId, hostRef } of hostAccessQuestions(state)) {
          const allowed = isHostAccessAllowed(referenceHostAccess(state, userId, hostRef))
          seen.add(allowed)
          for (const teamId of [null, ...state.teams]) {
            const claims = { ...verified, sub: userId, teamId }
            const result = await authorizeRpcHostAccess(hosts, claims, userId, hostRef, db)
            expect(result).toEqual(
              allowed
                ? {
                    authorized: true,
                    connection: expect.objectContaining({ userId, hostRef }),
                    host: expect.anything(),
                  }
                : { authorized: false, reason: 'directory_grant_missing' }
            )
          }
        }
      }),
      { numRuns: 200 }
    )
    expect(seen).toEqual(new Set([true, false]))
  })

  it('limits live grants to the Hosts the token names', async () => {
    const both = hostAccessDb(
      memberState(USER, { direct: ['host-a'], teams: { [TEAM]: ['host-b'] } })
    )
    const onlyA = hostAccessDb(memberState(USER, { direct: ['host-a'] }))

    expect(await authorize(issuedClaims(['host-a']), 'host-b', both)).toEqual({
      authorized: false,
      reason: 'host_claim_missing',
    })
    const reminted = issuedClaims(['host-a', 'host-b'])
    expect(await authorize(reminted, 'host-b', both)).toMatchObject({ authorized: true })
    expect(await authorize(reminted, 'host-b', onlyA)).toEqual({
      authorized: false,
      reason: 'directory_grant_missing',
    })
    expect(await authorize(reminted, 'host-a', onlyA)).toMatchObject({ authorized: true })
  })

  it('checks the subject, then the token Hosts, then the grant, then the Host resource', async () => {
    const entitled = countingDb(memberState(USER, { direct: ['host-a', 'host-missing'] }))
    // Each request also fails every later check.
    expect(await authorize(issuedClaims(['host-b']), 'host-missing', entitled, OTHER_USER)).toEqual(
      {
        authorized: false,
        reason: 'subject_mismatch',
      }
    )
    expect(await authorize(issuedClaims(['host-b']), 'host-missing', entitled)).toEqual({
      authorized: false,
      reason: 'host_claim_missing',
    })
    expect(entitled.query).not.toHaveBeenCalled()

    const ungranted = countingDb(memberState(USER, {}))
    expect(await authorize(issuedClaims(['host-missing']), 'host-missing', ungranted)).toEqual({
      authorized: false,
      reason: 'directory_grant_missing',
    })
    expect(ungranted.query).toHaveBeenCalledOnce()
    expect(kube.requests).toEqual([])

    expect(await authorize(issuedClaims(['host-missing']), 'host-missing', entitled)).toEqual({
      authorized: false,
      reason: 'host_missing',
    })
    expect(kube.requests).toHaveLength(1)
  })

  it.each([
    { hostRef: 'host-a', outcome: 'authorized' },
    { hostRef: 'host-unset', outcome: 'authorized' },
    { hostRef: 'host-off', outcome: 'host_disabled' },
    { hostRef: 'host-missing', outcome: 'host_missing' },
  ])('answers $outcome for $hostRef with one access query and one exact read', async c => {
    const db = countingDb(memberState(USER, { direct: [c.hostRef] }))
    expect(await authorize(issuedClaims([c.hostRef]), c.hostRef, db)).toEqual(
      c.outcome === 'authorized'
        ? {
            authorized: true,
            connection: {
              userId: USER,
              hostRef: c.hostRef,
              url: `http://${c.hostRef}.${config.hostsNamespace}.svc.cluster.local:8080`,
            },
            // The Host it read, for a caller that needs more of it.
            host: expect.objectContaining({
              metadata: expect.objectContaining({ name: c.hostRef }),
            }),
          }
        : { authorized: false, reason: c.outcome }
    )
    expect(db.query).toHaveBeenCalledOnce()
    // A LIST is recorded with a null name.
    expect(
      kube.requests.map(({ plural, namespace, name }) => ({ plural, namespace, name }))
    ).toEqual([{ plural: 'hosts', namespace: config.hostsNamespace, name: c.hostRef }])
  })
})

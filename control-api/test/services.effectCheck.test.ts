import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { K8sGateway } from '../src/k8s.js'
import { editContextAllowlist, stripServerFromContexts } from '../src/services/contextAllowlist.js'
import { stripHookRefFromHosts } from '../src/services/hostGuardrailRefs.js'
import type { EffectCheck } from '../src/services/identity/adminEffect.js'
import { AdminProofStaleError } from '../src/services/identity/adminProof.js'
import {
  ResourceService,
  setAdministrativeOperationService,
} from '../src/services/resourceService.js'
import { SecretService } from '../src/services/secretService.js'
import { runWithAdministrativeRequestContext } from '../src/services/tracing/adminOperationContext.js'
import type { ControlApiAdministrativeOperationService } from '../src/services/tracing/adminOperationService.js'
import { MockGateway } from './mockGateway.js'

/**
 * The services that the writes of administrators share ask again right before
 * each write whether the person still is an administrator. Nothing may be awaited
 * between that question and the write, a retry and the next item ask again, and a
 * refusal reaches the caller as it is.
 */

const HOSTS = 'mcp-host'
const CONTEXTS = 'control-plane'

const refusal = new AdminProofStaleError('not_administrator', 'user-1')
const conflict = () => Object.assign(new Error('object has been modified'), { statusCode: 409 })

/** Everything in the order in which it reached the cluster, with the checks. */
let order: string[] = []

/** Passes `times` times, then the person is not an administrator any more. */
function check(times = Number.POSITIVE_INFINITY): EffectCheck {
  let left = times
  return async () => {
    if (left <= 0) {
      order.push('refused')
      throw refusal
    }
    left -= 1
    order.push('check')
  }
}

type Stored = {
  metadata: Record<string, unknown> & { name: string }
  spec?: Record<string, unknown>
}
type Call = { plural?: string; name?: string; body?: unknown }

/** A cluster with these objects. `conflicts` writes are refused with 409 first. */
function cluster(objects: Stored[], conflicts = 0) {
  const names = new Map(objects.map(object => [object.metadata.name, object]))
  let refuse = conflicts
  const write =
    (verb: string) =>
    async ({ name }: Call) => {
      order.push(`${verb} ${name}`)
      if (refuse > 0) {
        refuse -= 1
        throw conflict()
      }
      return names.get(String(name)) ?? { metadata: { uid: 'uid', resourceVersion: '2' } }
    }
  const read = async ({ name }: Call) => {
    order.push(`read ${name}`)
    return names.get(String(name)) ?? { metadata: { uid: 'uid', resourceVersion: '1' } }
  }
  const customApi = {
    getNamespacedCustomObject: read,
    listNamespacedCustomObject: async () => ({ items: objects }),
    replaceNamespacedCustomObject: write('replace'),
    patchNamespacedCustomObject: write('patch'),
    patchNamespacedCustomObjectStatus: write('patch status of'),
    deleteNamespacedCustomObject: write('delete'),
  }
  const coreApi = {
    readNamespacedSecret: read,
    createNamespacedSecret: async ({ body }: { body: { metadata: { name: string } } }) =>
      write('create')({ name: body.metadata.name }),
    replaceNamespacedSecret: write('replace'),
    patchNamespacedSecret: write('patch'),
    deleteNamespacedSecret: write('delete'),
  }
  // The real gateway in front of the real services, without a kubeconfig.
  const gateway = Object.create(K8sGateway.prototype) as K8sGateway
  Object.defineProperties(gateway, {
    customApi: { value: customApi },
    secretsNamespace: { value: HOSTS },
    resources: {
      value: new ResourceService(customApi as never, CONTEXTS, {
        hosts: HOSTS,
        contexts: CONTEXTS,
      }),
    },
    secrets: { value: new SecretService(coreApi as never, HOSTS) },
  })
  return gateway
}

const host = (name: string, spec: Record<string, unknown> = {}): Stored => ({
  metadata: { name, namespace: HOSTS, uid: `uid-${name}`, resourceVersion: '1', generation: 1 },
  spec,
})
const context = (name: string, mcpServers: string[]): Stored => ({
  metadata: { name, namespace: CONTEXTS, uid: `uid-${name}`, resourceVersion: '1' },
  spec: { contextId: name, mcpServers },
})

const personalized = {
  metadata: { name: 'a', namespace: HOSTS, resourceVersion: '1' },
  spec: {},
}
const secret = { name: 's', namespace: HOSTS, stringData: { token: 'fixture' } }

describe('the check before a write in the shared services', () => {
  beforeEach(() => {
    order = []
  })

  // Name, what happens up to the write, the write, and the call.
  const single: [string, string[], string, (g: K8sGateway, c?: EffectCheck) => Promise<unknown>][] =
    [
      [
        'mutateResource',
        ['read a'],
        'replace a',
        (g, c) => g.mutateResource('hosts', 'a', () => ({ spec: {} }), HOSTS, c),
      ],
      [
        'patchResourceAnnotations',
        [],
        'patch a',
        (g, c) => g.patchResourceAnnotations('hosts', 'a', { note: 'x' }, HOSTS, c),
      ],
      [
        'patchResourceStatus',
        [],
        'patch status of a',
        (g, c) => g.patchResourceStatus('hosts', 'a', { phase: 'x' }, HOSTS, c),
      ],
      ['replaceHost', ['read a'], 'replace a', (g, c) => g.replaceHost(personalized, c)],
      [
        'deleteResource',
        [],
        'delete a',
        (g, c) => g.deleteResource('hosts', 'a', HOSTS, undefined, c),
      ],
      ['createSecret', [], 'create s', (g, c) => g.createSecret(secret, undefined, c)],
      [
        'updateSecret',
        ['read s'],
        'replace s',
        (g, c) => g.updateSecret(secret, undefined, undefined, c),
      ],
      [
        'mergeSecret',
        ['read s'],
        'patch s',
        (g, c) => g.mergeSecret(secret, undefined, undefined, c),
      ],
      [
        'removeSecretKey',
        ['read s'],
        'patch s',
        (g, c) => g.removeSecretKey({ name: 's', namespace: HOSTS, key: 'token' }, undefined, c),
      ],
      ['deleteSecret', ['read s'], 'delete s', (g, c) => g.deleteSecret('s', HOSTS, undefined, c)],
    ]

  it.each(single)('%s checks right before its write', async (_name, before, write, call) => {
    await call(cluster([host('a')]), check())
    expect(order).toEqual([...before, 'check', write])
  })

  it.each(single)('%s writes nothing after a refusal', async (_name, before, _write, call) => {
    await expect(call(cluster([host('a')]), check(0))).rejects.toBe(refusal)
    expect(order).toEqual([...before, 'refused'])
  })

  it.each(single)('%s works as before without a check', async (_name, before, write, call) => {
    await call(cluster([host('a')]))
    expect(order).toEqual([...before, write])
  })

  describe('a write that is sent again after a conflict', () => {
    it('mutateResource checks each attempt', async () => {
      const gateway = cluster([host('a')], 1)
      await gateway.mutateResource('hosts', 'a', () => ({ spec: {} }), HOSTS, check())
      expect(order).toEqual(['read a', 'check', 'replace a', 'read a', 'check', 'replace a'])
    })

    it('mutateResource does not send it again after a demotion', async () => {
      const gateway = cluster([host('a')], 1)
      await expect(
        gateway.mutateResource('hosts', 'a', () => ({ spec: {} }), HOSTS, check(1))
      ).rejects.toBe(refusal)
      expect(order).toEqual(['read a', 'check', 'replace a', 'read a', 'refused'])
    })

    it('editContextAllowlist does not send it again after a demotion', async () => {
      const gateway = cluster([context('c', ['x', 'y'])], 1)
      await expect(
        editContextAllowlist(gateway, { name: 'c', namespace: CONTEXTS }, () => ['y'], {
          check: check(1),
        })
      ).rejects.toBe(refusal)
      expect(order.filter(step => !step.startsWith('read'))).toEqual([
        'check',
        'replace c',
        'refused',
      ])
    })
  })

  it('mutateResource does not ask when there is nothing to write', async () => {
    await cluster([host('a')]).mutateResource('hosts', 'a', () => null, HOSTS, check(0))
    expect(order).toEqual(['read a'])
  })

  describe('several objects', () => {
    it('stripServerFromContexts stops before the next Context', async () => {
      const stripped: string[] = []
      const gateway = cluster([
        context('c1', ['x', 'y']),
        context('c2', ['y']),
        context('c3', ['x']),
      ])
      await expect(
        stripServerFromContexts(gateway, CONTEXTS, 'x', name => stripped.push(name), check(1))
      ).rejects.toBe(refusal)
      expect(order.filter(step => !step.startsWith('read'))).toEqual([
        'check',
        'replace c1',
        'refused',
      ])
      expect(stripped).toEqual(['c1'])
    })

    it('stripHookRefFromHosts stops before the next Host', async () => {
      const guardrails = { hooks: { preCall: [{ id: 'hook' }] } }
      const gateway = cluster([host('a', { guardrails }), host('b', { guardrails })])
      await expect(stripHookRefFromHosts(gateway, 'hook', HOSTS, check(1))).rejects.toBe(refusal)
      expect(order).toEqual(['read a', 'check', 'replace a', 'read b', 'refused'])
    })

    it('both reach every object while the person stays an administrator', async () => {
      const guardrails = { hooks: { preCall: [{ id: 'hook' }] } }
      const gateway = cluster([host('a', { guardrails }), host('b', { guardrails })])
      expect(await stripHookRefFromHosts(gateway, 'hook', HOSTS, check())).toEqual(['a', 'b'])
      const contexts = cluster([context('c1', ['x']), context('c2', ['x'])])
      const stripped: string[] = []
      await stripServerFromContexts(contexts, CONTEXTS, 'x', n => stripped.push(n), check())
      expect(stripped).toEqual(['c1', 'c2'])
      expect(order.filter(step => step === 'check')).toHaveLength(4)
    })
  })

  describe('a Host write that has recorded its intent', () => {
    const outcomes: unknown[] = []

    beforeEach(() => {
      outcomes.length = 0
      setAdministrativeOperationService({
        persistHostIntent: async () => {
          order.push('intent')
          return { operationId: 'op-1', operatorSub: 'user-1', requestId: 'req-1' }
        },
        persistHostOutcome: async (_intent: unknown, outcome: string) => {
          outcomes.push(outcome)
        },
      } as unknown as ControlApiAdministrativeOperationService)
    })
    afterEach(() => setAdministrativeOperationService(null))

    it.each(single.filter(([name]) => name === 'mutateResource' || name === 'deleteResource'))(
      '%s checks after the intent, and records a refusal as failed',
      async (_name, before, _write, call) => {
        await runWithAdministrativeRequestContext(
          { operatorSub: 'user-1', requestId: 'req-1' },
          () => expect(call(cluster([host('a')]), check(0))).rejects.toBe(refusal)
        )
        expect(order).toEqual([...before, 'intent', 'refused'])
        expect(outcomes).toEqual(['failed'])
      }
    )
  })

  // A mocked service that takes a check has to call it, or a route that relies on
  // the service looks as if it had forgotten its check.
  it('the gateway of the route suites calls the check as well', async () => {
    const gateway = new MockGateway(HOSTS)
    const writes: [string, () => Promise<unknown>][] = [
      [
        'mutateResource',
        () => gateway.mutateResource('hosts', 'a', () => ({ spec: { x: 1 } }), HOSTS, check(0)),
      ],
      ['deleteResource', () => gateway.deleteResource('hosts', 'a', HOSTS, undefined, check(0))],
      ['createSecret', () => gateway.createSecret({ ...secret, name: 'n' }, undefined, check(0))],
      ['updateSecret', () => gateway.updateSecret(secret, undefined, undefined, check(0))],
      ['mergeSecret', () => gateway.mergeSecret(secret, undefined, undefined, check(0))],
      [
        'removeSecretKey',
        () => gateway.removeSecretKey({ name: 's', key: 'token' }, undefined, check(0)),
      ],
      ['deleteSecret', () => gateway.deleteSecret('s', HOSTS, undefined, check(0))],
    ]
    await gateway.createResource('hosts', { metadata: { name: 'a' }, spec: {} }, HOSTS)
    await gateway.createSecret(secret)
    const before = JSON.stringify([
      await gateway.getResource('hosts', 'a'),
      await gateway.getSecret('s'),
    ])
    for (const [name, write] of writes) {
      await expect(write(), name).rejects.toBe(refusal)
    }
    expect(
      JSON.stringify([await gateway.getResource('hosts', 'a'), await gateway.getSecret('s')])
    ).toBe(before)
    await expect(gateway.getSecret('n')).rejects.toMatchObject({ code: 404 })
  })
})

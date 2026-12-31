import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdminAccount } from '../src/services/identity/adminActor.js'
import {
  ResourceService,
  setAdministrativeOperationService,
} from '../src/services/resourceService.js'
import { runWithAdministrativeRequestContext } from '../src/services/tracing/adminOperationContext.js'

const ID = '11111111-1111-4111-8111-111111111111'

/** What the intent of a new Host says about its operator. */
async function operatorOfIntent(actor?: AdminAccount) {
  const persistHostIntent = vi.fn().mockResolvedValue({
    operationId: '22222222-2222-4222-8222-222222222222',
    action: 'create',
    namespace: 'mcp-host',
    targetRef: 'mcp-host/host-a',
    operatorSub: ID,
    requestId: null,
  })
  setAdministrativeOperationService({ persistHostIntent, persistHostOutcome: vi.fn() } as never)
  const customApi = { createNamespacedCustomObject: vi.fn().mockResolvedValue({}) }
  await runWithAdministrativeRequestContext({ operatorSub: ID, requestId: null, actor }, () =>
    new ResourceService(customApi as never, 'control-plane', { hosts: 'mcp-host' }).createResource(
      'hosts',
      { metadata: { name: 'host-a' }, spec: {} },
      'mcp-host'
    )
  )
  expect(persistHostIntent).toHaveBeenCalledTimes(1)
  return persistHostIntent.mock.calls[0]![0] as { operatorSub: string; actor?: AdminAccount }
}

describe('the operator of a Host intent', () => {
  afterEach(() => setAdministrativeOperationService(null))

  it('keeps the kind of a canonical administrator', async () => {
    const actor: AdminAccount = { namespace: 'canonical_admin', id: ID, generation: '3' }
    expect(await operatorOfIntent(actor)).toMatchObject({ operatorSub: ID, actor })
  })

  it('is the bare id for an old administrator account', async () => {
    const intent = await operatorOfIntent({ namespace: 'control_admin', id: ID })
    expect(intent.operatorSub).toBe(ID)
    expect(intent).not.toHaveProperty('actor')
  })
})

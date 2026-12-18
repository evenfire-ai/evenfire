/**
 * Strict field validation for Host writes (spec 2026-11-24-control-ui-approval-settings
 * §6.9, B0 D1s). A Host create or PUT that changes `spec.approval` is sent with
 * `fieldValidation: 'Strict'`, so an apiserver whose Host CRD lacks a field the
 * write carries refuses it instead of pruning it, and control-api answers
 * `422 approval_field_unsupported`. Every other write is sent without the option.
 *
 * Runs the real routes over the real `ResourceService` through
 * ./helpers/hostRouteHarness.ts, whose in-memory apiserver refuses as Task 1's
 * capture shows (test/fixtures/wire/host-strict-field-validation.v0.12.1.wire.json).
 */
import { type MockInstance, afterEach, describe, expect, it, vi } from 'vitest'
import { ApiException } from '@kubernetes/client-node'
import { readFileSync } from 'node:fs'
import request from 'supertest'
import { rootLogger } from '../src/observability/logger.js'
import { strictRejectionPaths } from '../src/services/hostFieldValidation.js'
import {
  type HarnessAllowedModel,
  type HarnessObject,
  type HostRouteHarness,
  buildHostRouteHarness,
  kubernetesStatus,
  seedConfirmedTelegramChannel,
  strictFieldValidationRejection,
} from './helpers/hostRouteHarness.js'

const PROVIDER = 'claude'
const MODEL = 'claude-sonnet-4-6'
const ALLOWED_MODELS: HarnessAllowedModel[] = [
  { provider: PROVIDER, model: MODEL, enabled: true, stale: false },
]
const HOSTS_PATH = '/api/v1/admin/hosts'
const HOST_PATH = `${HOSTS_PATH}/foo`

// An open policy and no ceiling; every field is one both Host CRDs declare.
const STRICT_SEED: HarnessObject = {
  apiVersion: 'clerum.io/v1alpha1',
  kind: 'Host',
  metadata: { name: 'foo' },
  spec: {
    host: 'foo',
    contextRef: 'ctx-a',
    secretRef: 'foo-llm',
    channels: [],
    model: { provider: PROVIDER, name: MODEL },
    approval: { defaultPolicy: 'channel_users', channels: {} },
  },
  status: { lifecycle: { state: 'active', effectiveMode: 'stateful', observedGeneration: 1 } },
}
const SEED_SPEC = STRICT_SEED.spec as Record<string, unknown>
const SEED_APPROVAL = SEED_SPEC.approval as Record<string, unknown>

type CapturedRejection = { case: string; named: string[]; code: number; body: string }
const CAPTURE = JSON.parse(
  readFileSync(
    new URL('./fixtures/wire/host-strict-field-validation.v0.12.1.wire.json', import.meta.url),
    'utf8'
  )
) as { rejections: CapturedRejection[]; ordering: { first: string } }

/**
 * A 400 built from the captured refusal (`replaceOneApprovalPath`): its code
 * and its v1 Status as a JSON string body, with `message` replaced, thrown as
 * `@kubernetes/client-node` throws it. The header stands for the apiserver
 * headers an ApiException carries, which no log may hold.
 */
function capturedShapeBadRequest(message: string): ApiException<unknown> {
  const captured = CAPTURE.rejections.find(entry => entry.case === 'replaceOneApprovalPath')
  if (!captured) throw new Error('the capture has no replaceOneApprovalPath case')
  const status = JSON.parse(captured.body) as Record<string, unknown>
  return new ApiException(
    captured.code,
    'Unknown API Status Code!',
    `${JSON.stringify({ ...status, message })}\n`,
    { 'audit-id': 'fixture-audit-id' }
  )
}

// A 400 an apiserver can answer a write for a reason other than its schema.
const NOT_A_SCHEMA_REFUSAL =
  'Host in version "v1alpha1" cannot be handled as a Host: a modelled refusal unrelated to the schema'

type HostRead = { spec: Record<string, unknown>; resourceVersion: string }

describe('Host writes with strict field validation', () => {
  let harness: HostRouteHarness | undefined
  let warn: MockInstance | undefined
  afterEach(() => {
    harness?.dispose()
    harness = undefined
    warn?.mockRestore()
    warn = undefined
  })

  function seeded(crd: 'current' | 'v0.12.1'): HostRouteHarness {
    harness = buildHostRouteHarness({ crd, allowedModels: ALLOWED_MODELS })
    harness.store.seed('hosts', STRICT_SEED)
    return harness
  }

  async function readHost(h: HostRouteHarness): Promise<HostRead> {
    const res = await request(h.app).get(HOST_PATH)
    expect(res.status).toBe(200)
    return { spec: res.body.spec, resourceVersion: res.body.metadata.resourceVersion }
  }

  function put(h: HostRouteHarness, resourceVersion: string, spec: Record<string, unknown>) {
    return request(h.app).put(HOST_PATH).send({ metadata: { resourceVersion }, spec })
  }

  function withApproval(read: HostRead, change: Record<string, unknown>) {
    return { ...read.spec, approval: { ...(read.spec.approval as object), ...change } }
  }

  function storedSpec(h: HostRouteHarness, name = 'foo'): Record<string, unknown> | undefined {
    return h.store.get('hosts', name)?.spec
  }

  function hostReplaces(h: HostRouteHarness) {
    return h.replaceBodies.filter(write => write.plural === 'hosts')
  }

  it('v0.12.1: a versioned PUT that adds modeCeiling answers 422 approval_field_unsupported and stores nothing', async () => {
    const h = seeded('v0.12.1')
    const read = await readHost(h)
    const before = storedSpec(h)

    const res = await put(h, read.resourceVersion, withApproval(read, { modeCeiling: 'auto' }))

    expect(res.status).toBe(422)
    expect(res.body).toEqual({
      error: 'approval_field_unsupported',
      fields: ['spec.approval.modeCeiling'],
      errors: [
        {
          field: 'spec.approval.modeCeiling',
          message: "spec.approval.modeCeiling is not in this cluster's Host schema",
        },
      ],
    })
    expect(storedSpec(h)).toEqual(before)
    // The write was sent, with Strict, and the apiserver refused it.
    expect(h.replaceBodies).toHaveLength(1)
    expect(h.replaceBodies[0].fieldValidation).toBe('Strict')
    const outcomes = h.adminOperations.filter(call => call.method === 'persistHostOutcome')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toMatchObject({ outcome: 'failed' })
  })

  it('v0.12.1: a Host create whose approval carries modeCeiling answers 422 approval_field_unsupported and creates nothing', async () => {
    const h = seeded('v0.12.1')

    const res = await request(h.app)
      .post(HOSTS_PATH)
      .send({
        metadata: { name: 'bar' },
        spec: { ...SEED_SPEC, approval: { ...SEED_APPROVAL, modeCeiling: 'manual' } },
      })

    expect(res.status).toBe(422)
    expect(res.body).toEqual({
      error: 'approval_field_unsupported',
      fields: ['spec.approval.modeCeiling'],
      errors: [
        {
          field: 'spec.approval.modeCeiling',
          message: "spec.approval.modeCeiling is not in this cluster's Host schema",
        },
      ],
    })
    expect(h.createBodies).toHaveLength(1)
    expect(h.createBodies[0].fieldValidation).toBe('Strict')
    expect(h.store.get('hosts', 'bar')).toBeUndefined()
    const outcomes = h.adminOperations.filter(call => call.method === 'persistHostOutcome')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toMatchObject({ outcome: 'failed' })
  })

  it('an approval change that carries an undeclared key outside spec.approval answers the ordinary 422 naming that key', async () => {
    const h = seeded('current')
    const read = await readHost(h)
    const before = storedSpec(h)

    const res = await put(h, read.resourceVersion, {
      ...withApproval(read, { defaultPolicy: 'designated_approvers' }),
      notDeclared: true,
    })

    expect(res.status).toBe(422)
    expect(res.body).toEqual({
      errors: [
        {
          field: 'spec.notDeclared',
          message: "spec.notDeclared is not in this cluster's Host schema",
        },
      ],
    })
    expect(storedSpec(h)).toEqual(before)
    expect(hostReplaces(h).map(write => write.fieldValidation)).toEqual(['Strict'])
  })

  it('v0.12.1: an approval change that carries spec.subAgents answers the ordinary 422 naming it and stores nothing', async () => {
    const h = seeded('v0.12.1')
    const read = await readHost(h)
    const before = storedSpec(h)

    const res = await put(h, read.resourceVersion, {
      ...withApproval(read, { defaultPolicy: 'designated_approvers' }),
      subAgents: { enabled: true, helperTimeoutSeconds: 300 },
    })

    expect(res.status).toBe(422)
    expect(res.body).toEqual({
      errors: [
        {
          field: 'spec.subAgents',
          message: "spec.subAgents is not in this cluster's Host schema",
        },
      ],
    })
    expect(storedSpec(h)).toEqual(before)
    expect(hostReplaces(h).map(write => write.fieldValidation)).toEqual(['Strict'])
  })

  it('an approval change is sent with Strict, and a write that changes no approval field sends no option', async () => {
    const h = seeded('current')

    const ceilingRead = await readHost(h)
    const ceiling = await put(
      h,
      ceilingRead.resourceVersion,
      withApproval(ceilingRead, { modeCeiling: 'auto' })
    )
    expect(ceiling.status).toBe(200)
    expect((storedSpec(h)?.approval as Record<string, unknown>).modeCeiling).toBe('auto')

    const contextRead = await readHost(h)
    const context = await put(h, contextRead.resourceVersion, {
      ...contextRead.spec,
      contextRef: 'ctx-b',
    })
    expect(context.status).toBe(200)
    expect(storedSpec(h)?.contextRef).toBe('ctx-b')

    const { approval: _none, ...withoutApproval } = SEED_SPEC
    const created = await request(h.app)
      .post(HOSTS_PATH)
      .send({ metadata: { name: 'bar' }, spec: { ...withoutApproval, host: 'bar' } })
    expect(created.status).toBe(201)
    expect(h.store.get('hosts', 'bar')).toBeDefined()

    expect(h.replaceBodies).toHaveLength(2)
    expect(h.replaceBodies[0].fieldValidation).toBe('Strict')
    expect(h.replaceBodies[1]).not.toHaveProperty('fieldValidation')
    expect(h.createBodies).toHaveLength(1)
    expect(h.createBodies[0]).not.toHaveProperty('fieldValidation')
  })

  it('v0.12.1: a write that copies the stored block sends no option and is stored', async () => {
    const h = seeded('v0.12.1')
    const read = await readHost(h)

    const res = await put(h, read.resourceVersion, { ...read.spec, contextRef: 'ctx-b' })

    expect(res.status).toBe(200)
    expect(storedSpec(h)?.contextRef).toBe('ctx-b')
    expect(storedSpec(h)?.approval).toEqual(SEED_APPROVAL)
    expect(h.replaceBodies).toHaveLength(1)
    expect(h.replaceBodies[0]).not.toHaveProperty('fieldValidation')
  })

  it('passes a 400 through on a write sent without Strict', async () => {
    const h = seeded('current')
    const read = await readHost(h)
    h.failNextReplace(kubernetesStatus(400, 'BadRequest', 'modelled bad request'))

    const res = await put(h, read.resourceVersion, { ...read.spec, contextRef: 'ctx-b' })

    expect(res.status).toBe(400)
    expect(res.body).not.toHaveProperty('error', 'approval_field_unsupported')
    expect(res.body).not.toHaveProperty('fields')
    expect(h.replaceBodies).toHaveLength(1)
    expect(h.replaceBodies[0]).not.toHaveProperty('fieldValidation')
  })

  it('passes a 400 on a Host create sent without Strict through unchanged', async () => {
    const h = seeded('current')
    h.failNextCreate(kubernetesStatus(400, 'BadRequest', 'modelled bad request'))
    const { approval: _none, ...withoutApproval } = SEED_SPEC

    const res = await request(h.app)
      .post(HOSTS_PATH)
      .send({ metadata: { name: 'bar' }, spec: { ...withoutApproval, host: 'bar' } })

    expect(res.status).toBe(400)
    expect(res.body).not.toHaveProperty('error', 'approval_field_unsupported')
    expect(res.body).not.toHaveProperty('fields')
    expect(h.createBodies).toHaveLength(1)
    expect(h.createBodies[0]).not.toHaveProperty('fieldValidation')
    // The create ran and failed: its outcome is recorded as failed.
    const outcomes = h.adminOperations.filter(call => call.method === 'persistHostOutcome')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toMatchObject({ outcome: 'failed' })
  })

  it('only Host writes carry the option: the channel writes of a seeded Telegram channel carry none', async () => {
    const h = seeded('current')

    await seedConfirmedTelegramChannel(h, 'foo')

    // The positive partner: the channel create is recorded, so its missing
    // option is the route's choice and not a write that never ran.
    const channelCreates = h.createBodies.filter(write => write.plural === 'communicationchannels')
    expect(channelCreates).toHaveLength(1)
    for (const write of [...h.createBodies, ...h.replaceBodies]) {
      expect(Object.hasOwn(write, 'fieldValidation'), `${write.plural}/${write.name}`).toBe(false)
    }
  })

  it('answers one spec entry when a strict decoding error names no readable field, and logs its message', async () => {
    const h = seeded('current')
    const read = await readHost(h)
    // A strict decoding error worded unlike the capture: it names no field as
    // `unknown field "<path>"`.
    const unreadMessage =
      'Host in version "v1alpha1" cannot be handled as a Host: strict decoding error: a refusal worded unlike the capture'
    h.failNextReplace(capturedShapeBadRequest(unreadMessage))
    warn = vi.spyOn(rootLogger, 'warn')

    const res = await put(h, read.resourceVersion, withApproval(read, { modeCeiling: 'auto' }))

    expect(res.status).toBe(422)
    expect(res.body).toEqual({
      errors: [{ field: 'spec', message: "spec is not in this cluster's Host schema" }],
    })
    expect(h.replaceBodies.map(write => write.fieldValidation)).toEqual(['Strict'])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'host_strict_rejection_unread',
        host: 'foo',
        reason: 'BadRequest',
        err: unreadMessage,
      }),
      expect.any(String)
    )
    // Sanitised: the Status message, none of the apiserver's headers.
    expect(JSON.stringify(warn.mock.calls)).not.toContain('fixture-audit-id')
  })

  it('passes a 400 on a write sent with Strict through unchanged when it is no strict decoding error', async () => {
    const h = seeded('current')
    const read = await readHost(h)
    const before = storedSpec(h)
    h.failNextReplace(capturedShapeBadRequest(NOT_A_SCHEMA_REFUSAL))
    warn = vi.spyOn(rootLogger, 'warn')

    const res = await put(h, read.resourceVersion, withApproval(read, { modeCeiling: 'auto' }))

    // clerumErrorHandler forwards the apiserver's 400 with its Status message,
    // as for any 400 it does not read as a strict rejection.
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ error: NOT_A_SCHEMA_REFUSAL })
    expect(res.body).not.toHaveProperty('errors')
    expect(res.body).not.toHaveProperty('fields')
    expect(h.replaceBodies.map(write => write.fieldValidation)).toEqual(['Strict'])
    expect(storedSpec(h)).toEqual(before)
    const outcomes = h.adminOperations.filter(call => call.method === 'persistHostOutcome')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toMatchObject({ outcome: 'failed' })
    const events = warn.mock.calls.map(([fields]) => (fields as { event?: unknown }).event)
    expect(events).not.toContain('host_strict_rejection_unread')
  })

  it('passes a 400 on a Host create sent with Strict through unchanged when it is no strict decoding error', async () => {
    const h = seeded('current')
    h.failNextCreate(capturedShapeBadRequest(NOT_A_SCHEMA_REFUSAL))

    const res = await request(h.app)
      .post(HOSTS_PATH)
      .send({ metadata: { name: 'bar' }, spec: { ...SEED_SPEC, host: 'bar' } })

    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ error: NOT_A_SCHEMA_REFUSAL })
    expect(res.body).not.toHaveProperty('errors')
    expect(res.body).not.toHaveProperty('fields')
    expect(h.createBodies.map(write => write.fieldValidation)).toEqual(['Strict'])
    expect(h.store.get('hosts', 'bar')).toBeUndefined()
    const outcomes = h.adminOperations.filter(call => call.method === 'persistHostOutcome')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toMatchObject({ outcome: 'failed' })
  })

  it('v0.12.1: a stale-version PUT that adds modeCeiling answers as the apiserver orders it', async () => {
    const h = seeded('v0.12.1')
    const staleRead = await readHost(h)
    const other = await put(h, staleRead.resourceVersion, {
      ...staleRead.spec,
      contextRef: 'ctx-b',
    })
    expect(other.status).toBe(200)
    const afterOther = h.store.get('hosts', 'foo')

    const res = await put(
      h,
      staleRead.resourceVersion,
      withApproval(staleRead, { modeCeiling: 'auto' })
    )

    // Task 1 recorded that the apiserver checks strict field validation first;
    // a recapture that flips the order must fail here, not switch this test.
    expect(CAPTURE.ordering.first).toBe('strict')
    expect(res.status).toBe(422)
    expect(res.body).toMatchObject({
      error: 'approval_field_unsupported',
      fields: ['spec.approval.modeCeiling'],
    })
    expect(h.store.get('hosts', 'foo')).toEqual(afterOther)
    expect(h.replaceBodies.map(write => write.fieldValidation)).toEqual([undefined, 'Strict'])
  })

  it('a strict rejection carries none of the capping warnings', async () => {
    const h = seeded('v0.12.1')
    await seedConfirmedTelegramChannel(h, 'foo')
    const read = await readHost(h)
    const before = storedSpec(h)
    const lists = h.listCalls.length

    const res = await put(
      h,
      read.resourceVersion,
      withApproval(read, { defaultPolicy: 'cli_only', modeCeiling: 'manual' })
    )

    expect(res.status).toBe(422)
    expect(res.body).toEqual({
      error: 'approval_field_unsupported',
      fields: ['spec.approval.modeCeiling'],
      errors: [
        {
          field: 'spec.approval.modeCeiling',
          message: "spec.approval.modeCeiling is not in this cluster's Host schema",
        },
      ],
    })
    expect(res.body).not.toHaveProperty('warnings')
    expect(storedSpec(h)).toEqual(before)
    // The capping check ran: it read the CommunicationChannel list once.
    expect(h.listCalls.slice(lists)).toHaveLength(1)
  })

  it('v0.12.1: removing spec.approval is stored', async () => {
    const h = seeded('v0.12.1')
    const read = await readHost(h)
    const { approval: _removed, ...withoutApproval } = read.spec

    const res = await put(h, read.resourceVersion, withoutApproval)

    expect(res.status).toBe(200)
    expect(storedSpec(h)?.contextRef).toBe('ctx-a')
    expect(storedSpec(h)).not.toHaveProperty('approval')
    expect(h.replaceBodies.map(write => write.fieldValidation)).toEqual(['Strict'])
  })

  it('the in-memory apiserver names mixed paths byte-wise, the approval paths in the captured order', () => {
    // Task 1 captured two approval paths and one top-level key, never both in
    // one reply, so the mixed reply is built from the captured message format
    // (`unknown field "<path>"` entries separated by `, `). The paths are given
    // out of order: a top-level key that sorts before `approval`, one that sorts
    // after, and two approval paths in the reverse of the captured order.
    const rejection = strictFieldValidationRejection([
      'spec.zone',
      'spec.approval.modeCeiling',
      'spec.alwaysOn',
      'spec.approval.channels.teams',
    ])

    const named = strictRejectionPaths(rejection)
    expect(named).toEqual([
      'spec.alwaysOn',
      'spec.approval.channels.teams',
      'spec.approval.modeCeiling',
      'spec.zone',
    ])
    const captured = CAPTURE.rejections.find(entry => entry.case === 'replaceTwoApprovalPaths')
    expect(captured?.named).toEqual(['spec.approval.channels.teams', 'spec.approval.modeCeiling'])
    expect(named?.filter(path => path.startsWith('spec.approval.'))).toEqual(captured?.named)
  })

  it('the in-memory apiserver rejects as the captured apiserver does', () => {
    expect(CAPTURE.rejections.length).toBeGreaterThan(0)
    for (const entry of CAPTURE.rejections) {
      const rejection = strictFieldValidationRejection(entry.named)
      expect(rejection.code, entry.case).toBe(entry.code)
      expect(rejection.body, entry.case).toBe(entry.body)
    }
  })
})

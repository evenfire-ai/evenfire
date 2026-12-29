/**
 * The intended approval change on the administrative intent event (spec
 * 2026-11-24-control-ui-approval-settings §6.8): the `summary` of the intent
 * event written for each Host request. No migration, no new event.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { rootLogger } from '../src/observability/logger.js'
import {
  type HostApprovalChange,
  MAX_APPROVAL_CHANGE_SUMMARY_LENGTH,
  buildApprovalChangeSummary,
  buildHostApprovalChange,
  logHostApprovalChange,
  serializeApprovalChangeSummary,
} from '../src/services/hostApprovalAudit.js'
import { ControlApiAdministrativeOperationService } from '../src/services/tracing/adminOperationService.js'
import { AdministrativeEventService } from '../src/services/tracing/administrativeEvents.js'
import { projectTraceSafeFields } from '../src/services/tracing/traceSafeFieldProjection.js'
import {
  type HarnessAllowedModel,
  type HarnessObject,
  type HostRouteHarness,
  buildHostRouteHarness,
} from './helpers/hostRouteHarness.js'

const ALLOWED_MODELS: HarnessAllowedModel[] = [
  { provider: 'claude', model: 'claude-sonnet-4-6', enabled: true, stale: false },
]
const HOSTS_PATH = '/api/v1/admin/hosts'
const HOST_PATH = `${HOSTS_PATH}/foo`
const APPROVER_ONE = 'seeded-approver-aaa'
const APPROVER_TWO = 'seeded-approver-bbb'
const SEED: HarnessObject = {
  apiVersion: 'clerum.io/v1alpha1',
  kind: 'Host',
  metadata: { name: 'foo' },
  spec: {
    host: 'foo',
    contextRef: 'ctx-a',
    secretRef: 'foo-llm',
    channels: [],
    model: { provider: 'claude', name: 'claude-sonnet-4-6' },
    approval: {
      defaultPolicy: 'designated_approvers',
      channels: { telegram: { enabled: true, approvers: [APPROVER_ONE] } },
      modeCeiling: 'manual',
    },
  },
  status: { lifecycle: { state: 'active', effectiveMode: 'stateful', observedGeneration: 1 } },
}

function change(overrides: Partial<HostApprovalChange> = {}): HostApprovalChange {
  return {
    fields: {},
    tools: [],
    toolsTruncated: 0,
    approvers: {},
    blockRemoved: false,
    inheritedBefore: false,
    ...overrides,
  }
}

describe('serializeApprovalChangeSummary', () => {
  it('serializes the change as JSON when it fits', () => {
    const text = serializeApprovalChangeSummary(
      change({ fields: { modeCeiling: { old: 'manual', new: 'allow_all' } } })
    )
    expect(JSON.parse(text)).toEqual({
      fields: { modeCeiling: { old: 'manual', new: 'allow_all' } },
      tools: [],
      toolsTruncated: 0,
      approvers: {},
      blockRemoved: false,
      inheritedBefore: false,
    })
  })

  it('an oversized change drops tool entries into toolsTruncated and still parses', () => {
    const tools: HostApprovalChange['tools'] = []
    for (let index = 0; index < 50; index += 1) {
      tools.push({
        name: `${String(index).padStart(2, '0')}-${'t'.repeat(61)}`,
        old: null,
        new: true,
      })
    }
    const input = change({ tools, toolsTruncated: 3 })
    expect(JSON.stringify(input).length).toBeGreaterThan(MAX_APPROVAL_CHANGE_SUMMARY_LENGTH)

    const text = serializeApprovalChangeSummary(input)

    expect(text.length).toBeLessThanOrEqual(MAX_APPROVAL_CHANGE_SUMMARY_LENGTH)
    const parsed = JSON.parse(text) as HostApprovalChange
    const kept = parsed.tools.map(entry => entry.name)
    expect(kept.length).toBeGreaterThan(0)
    expect(kept.length).toBeLessThan(50)
    // Entries go from the end: the kept ones are the first, in order.
    expect(kept).toEqual(tools.map(entry => entry.name).slice(0, kept.length))
    expect(parsed.toolsTruncated).toBe(3 + (50 - kept.length))
  })

  it('falls back to a counts-only object that parses when no other tool entries are left to drop and the fields still overflow', () => {
    const fields: HostApprovalChange['fields'] = {}
    for (let index = 0; index < 60; index += 1) {
      fields[`f${index}-${'k'.repeat(120)}`] = { old: 'o'.repeat(128), new: 'n'.repeat(128) }
    }
    const tools: HostApprovalChange['tools'] = [{ name: 'a', old: null, new: true }]
    const approvers = { 'channels.telegram': { added: 2, removed: 1 } }
    const input = change({ fields, tools, toolsTruncated: 4, approvers, inheritedBefore: true })

    const text = serializeApprovalChangeSummary(input)

    expect(text.length).toBeLessThanOrEqual(MAX_APPROVAL_CHANGE_SUMMARY_LENGTH)
    expect(JSON.parse(text)).toEqual({
      truncated: true,
      tools: [],
      fieldCount: 60,
      toolCount: 5,
      approverChannelCount: 1,
      approversAdded: 2,
      approversRemoved: 1,
      blockRemoved: false,
      inheritedBefore: true,
    })
  })
})

describe('persistHostIntent summary', () => {
  let append: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    append = vi
      .spyOn(AdministrativeEventService.prototype, 'append')
      .mockResolvedValue(undefined as never)
  })
  afterEach(() => vi.restoreAllMocks())

  const service = () =>
    new ControlApiAdministrativeOperationService({ transaction: vi.fn() } as never)
  const persistedPayload = () =>
    (append.mock.calls[0] as unknown[])[2] as { payload: Record<string, unknown> }

  it('writes the summary into the intent event payload', async () => {
    await service().persistHostIntent({
      action: 'update',
      namespace: 'mcp-host',
      name: 'foo',
      operatorSub: 'op-1',
      requestId: null,
      summary: '{"fields":{}}',
    })
    expect(append).toHaveBeenCalledTimes(1)
    expect(persistedPayload().payload).toEqual({
      resource_class: 'Host',
      status: 'attempted',
      summary: '{"fields":{}}',
    })
  })

  it('writes no summary key when none is given', async () => {
    await service().persistHostIntent({
      action: 'update',
      namespace: 'mcp-host',
      name: 'foo',
      operatorSub: 'op-1',
      requestId: null,
    })
    expect(append).toHaveBeenCalledTimes(1)
    expect(persistedPayload().payload).toEqual({ resource_class: 'Host', status: 'attempted' })
  })
})

describe('the intent event of a Host request', () => {
  let harness: HostRouteHarness | undefined

  beforeEach(() => {
    harness = buildHostRouteHarness({ allowedModels: ALLOWED_MODELS })
    harness.store.seed('hosts', SEED)
  })
  afterEach(() => {
    harness?.dispose()
    harness = undefined
    vi.restoreAllMocks()
  })

  const intents = () =>
    harness!.adminOperations.flatMap(call => (call.method === 'persistHostIntent' ? [call] : []))

  async function readHost(): Promise<{ spec: Record<string, unknown>; resourceVersion: string }> {
    const read = await request(harness!.app).get(HOST_PATH)
    expect(read.status).toBe(200)
    return { spec: read.body.spec, resourceVersion: read.body.metadata.resourceVersion }
  }

  it("the intent event's summary holds the capped approval change", async () => {
    const { spec, resourceVersion } = await readHost()
    const approval = spec.approval as Record<string, unknown>

    const res = await request(harness!.app)
      .put(HOST_PATH)
      .send({
        metadata: { resourceVersion },
        spec: {
          ...spec,
          approval: {
            ...approval,
            modeCeiling: 'allow_all',
            channels: { telegram: { enabled: true, approvers: [APPROVER_ONE, APPROVER_TWO] } },
          },
        },
      })

    expect(res.status).toBe(200)
    expect(intents()).toHaveLength(1)
    const summary = intents()[0].input.summary
    expect(typeof summary).toBe('string')
    expect(summary!.length).toBeLessThanOrEqual(MAX_APPROVAL_CHANGE_SUMMARY_LENGTH)
    const parsed = JSON.parse(summary!) as HostApprovalChange
    expect(parsed.fields.modeCeiling).toEqual({ old: 'manual', new: 'allow_all' })
    expect(parsed.approvers['channels.telegram']).toEqual({ added: 1, removed: 0 })
    expect(parsed.inheritedBefore).toBe(false)
    // The summary names no approver, only counts.
    expect(summary).not.toContain(APPROVER_ONE)
    expect(summary).not.toContain(APPROVER_TWO)
    expect(summary).not.toMatch(/seeded-approver/)
  })

  it('a PUT with a non-schema approval key is refused with 422 and stores no intent summary', async () => {
    const { spec, resourceVersion } = await readHost()
    const approval = spec.approval as Record<string, unknown>
    const before = intents().length

    const refused = await request(harness!.app)
      .put(HOST_PATH)
      .send({
        metadata: { resourceVersion },
        spec: {
          ...spec,
          approval: {
            ...approval,
            modeCeiling: 'allow_all',
            approverIds: ['seeded-one@example.invalid', 'seeded-two@example.invalid'],
          },
        },
      })

    // RV-02: spec.approval is strict, so the request never reaches the write.
    expect(refused.status).toBe(422)
    expect(JSON.stringify(refused.body)).toContain('spec.approval')
    expect(intents()).toHaveLength(before)
    expect(harness!.store.get('hosts', 'foo')?.spec?.approval).toEqual(approval)

    // Positive partner: the same PUT without the unknown key stores its summary.
    const accepted = await request(harness!.app)
      .put(HOST_PATH)
      .send({
        metadata: { resourceVersion },
        spec: { ...spec, approval: { ...approval, modeCeiling: 'allow_all' } },
      })
    expect(accepted.status).toBe(200)
    expect(intents()).toHaveLength(before + 1)
    expect(JSON.parse(intents()[before].input.summary!).fields.modeCeiling).toEqual({
      old: 'manual',
      new: 'allow_all',
    })
  })
  it('an empty approval block that appears is logged and summarized, and one that goes is too', async () => {
    const info = vi.fn()
    vi.spyOn(rootLogger, 'child').mockReturnValue({ info } as never)
    const created = await request(harness!.app)
      .post(HOSTS_PATH)
      .send({
        metadata: { name: 'bar' },
        spec: { ...(SEED.spec as Record<string, unknown>), host: 'bar', approval: {} },
      })
    expect(created.status).toBe(201)
    const create = intents().find(call => call.input.action === 'create')
    expect(JSON.parse(create!.input.summary!)).toMatchObject({
      fields: {},
      inheritedBefore: true,
      blockRemoved: false,
    })
    expect(info).toHaveBeenCalledTimes(1)
    expect((info.mock.calls[0][0] as Record<string, unknown>).inheritedBefore).toBe(true)

    // The seeded Host has a block; a PUT without one removes it.
    info.mockClear()
    const { spec, resourceVersion } = await readHost()
    const { approval: _removed, ...withoutApproval } = spec
    void _removed
    const removed = await request(harness!.app)
      .put(HOST_PATH)
      .send({ metadata: { resourceVersion }, spec: withoutApproval })
    expect(removed.status).toBe(200)
    const update = intents().find(call => call.input.action === 'update')
    expect(JSON.parse(update!.input.summary!)).toMatchObject({ blockRemoved: true })
    expect(info).toHaveBeenCalledTimes(1)
  })

  it('no summary when approval is unchanged', async () => {
    // The apiserver prunes and defaults the approval block on every write; one
    // write first settles the stored block.
    const seeded = await readHost()
    const settle = await request(harness!.app).put(HOST_PATH).send({ spec: seeded.spec })
    expect(settle.status).toBe(200)
    const { spec } = await readHost()
    const before = intents().length

    const res = await request(harness!.app)
      .put(HOST_PATH)
      .send({ spec: { ...spec, contextRef: 'ctx-b' } })

    expect(res.status).toBe(200)
    // The partner test above proves a changed approval puts a summary on the
    // intent; here the intent is written and carries none.
    expect(intents()).toHaveLength(before + 1)
    expect(intents()[before].input.summary).toBeUndefined()
  })

  it('create records the change with inheritedBefore', async () => {
    const res = await request(harness!.app)
      .post(HOSTS_PATH)
      .send({
        metadata: { name: 'bar' },
        spec: {
          ...(SEED.spec as Record<string, unknown>),
          host: 'bar',
          approval: { defaultPolicy: 'cli_only', channels: {}, modeCeiling: 'auto' },
        },
      })

    expect(res.status).toBe(201)
    const create = intents().find(call => call.input.action === 'create')
    expect(create).toBeDefined()
    const parsed = JSON.parse(create!.input.summary!) as HostApprovalChange
    expect(parsed.inheritedBefore).toBe(true)
    expect(parsed.fields.modeCeiling).toEqual({ old: null, new: 'auto' })
  })
})

describe('unknown approval keys in the audit builders', () => {
  // A Host write through the routes refuses them (RV-02, above). The builders
  // still read any block, a direct write to the CR included, so these pin
  // that an unknown key never reaches the summary or the log line.
  const BEFORE = SEED.spec!.approval as Record<string, unknown>

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('a non-schema approval key leaves no identity in the summary or the log line, and the real change stays', () => {
    const after = {
      ...BEFORE,
      modeCeiling: 'allow_all',
      approverIds: ['seeded-one@example.invalid', 'seeded-two@example.invalid'],
    }

    const summary = buildApprovalChangeSummary({ before: BEFORE, after, host: 'foo' })!
    // Positive partner: the real change is there.
    expect(JSON.parse(summary).fields.modeCeiling).toEqual({ old: 'manual', new: 'allow_all' })
    expect(summary).not.toMatch(/seeded-|approverIds/)

    const info = vi.fn()
    vi.spyOn(rootLogger, 'child').mockReturnValue({ info } as never)
    const change = buildHostApprovalChange({ before: BEFORE, after })!
    logHostApprovalChange({
      change,
      host: 'foo',
      namespace: 'hosts',
      operatorSub: null,
      operationId: null,
      via: 'host_put',
    })
    expect(info).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(info.mock.calls)).toContain('allow_all')
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/seeded-|approverIds/)
  })

  it('unknown keys with long values do not push the real change out of the summary', () => {
    const unknown: Record<string, string> = {}
    for (let index = 0; index < 30; index += 1) unknown[`extra${index}`] = 'v'.repeat(128)

    const summary = buildApprovalChangeSummary({
      before: BEFORE,
      after: { ...BEFORE, modeCeiling: 'allow_all', ...unknown },
      host: 'foo',
    })!

    const parsed = JSON.parse(summary)
    expect(parsed.truncated).toBeUndefined()
    expect(parsed.fields.modeCeiling).toEqual({ old: 'manual', new: 'allow_all' })
    expect(Object.keys(parsed.fields)).toEqual(['modeCeiling'])
    expect(summary).not.toMatch(/extra\d|vvvv/)
  })
})

describe('the administrative trace read profile', () => {
  it('the administrative trace read returns summary', () => {
    const summary = serializeApprovalChangeSummary(
      change({ fields: { modeCeiling: { old: 'manual', new: 'allow_all' } } })
    )
    expect(
      projectTraceSafeFields(
        { resource_class: 'Host', status: 'attempted', summary },
        'administrative'
      )
    ).toEqual({ resource_class: 'Host', status: 'attempted', summary })
  })

  it('an administrative event without summary reads as before', () => {
    expect(
      projectTraceSafeFields({ resource_class: 'Host', status: 'attempted' }, 'administrative')
    ).toEqual({ resource_class: 'Host', status: 'attempted' })
  })

  it('discloses a summary whose tool name holds a DEL character, and it parses back to the name', () => {
    const name = `tool${String.fromCharCode(127)}name`
    const summary = serializeApprovalChangeSummary(
      change({ tools: [{ name, old: null, new: true }] })
    )
    expect(summary).not.toContain(String.fromCharCode(127))
    expect(
      projectTraceSafeFields(
        { resource_class: 'Host', status: 'attempted', summary },
        'administrative'
      )
    ).toEqual({ resource_class: 'Host', status: 'attempted', summary })
    expect((JSON.parse(summary) as HostApprovalChange).tools.map(entry => entry.name)).toEqual([
      name,
    ])
  })

  it('drops a summary that is not a string of at most the cap', () => {
    const tooLong = 'x'.repeat(MAX_APPROVAL_CHANGE_SUMMARY_LENGTH + 1)
    // On a Host event, so only the value decides.
    const host = { resource_class: 'Host', status: 'attempted' }
    expect(projectTraceSafeFields({ ...host, summary: tooLong }, 'administrative')).toEqual(host)
    expect(projectTraceSafeFields({ ...host, summary: 7 }, 'administrative')).toEqual(host)
    // Positive partner: the same event with a summary within the cap keeps it.
    expect(projectTraceSafeFields({ ...host, summary: '{}' }, 'administrative')).toEqual({
      ...host,
      summary: '{}',
    })
  })

  describe('discloses a summary on Host events only', () => {
    // The probe from the review, built at runtime: the repository's secret
    // scanners refuse such literals.
    const probe = `${['sk', 'live', 'ABC'].join('-')} ${['pass', 'word'].join('')}=x`

    it('drops a summary from an event with no resource_class', () => {
      expect(projectTraceSafeFields({ summary: probe }, 'administrative')).toEqual({})
      expect(
        projectTraceSafeFields({ status: 'attempted', summary: probe }, 'administrative')
      ).toEqual({ status: 'attempted' })
    })

    it('drops a summary from an event of another resource class', () => {
      expect(
        projectTraceSafeFields(
          { resource_class: 'Context', status: 'attempted', summary: probe },
          'administrative'
        )
      ).toEqual({ resource_class: 'Context', status: 'attempted' })
    })

    it('keeps the same summary on a Host event', () => {
      expect(
        projectTraceSafeFields({ resource_class: 'Host', summary: probe }, 'administrative')
      ).toEqual({ resource_class: 'Host', summary: probe })
    })
  })

  it('does not widen any other profile', () => {
    for (const profile of ['infrastructure', 'session'] as const) {
      // Positive partner: the profile still returns its allowed keys for the same event.
      expect(projectTraceSafeFields({ status: 'ok', summary: '{}' }, profile)).toEqual({
        status: 'ok',
      })
      expect(projectTraceSafeFields({ status: 'ok', summary: '{}' }, profile)).not.toHaveProperty(
        'summary'
      )
    }
  })
})

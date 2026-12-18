/**
 * Contract: the fake control-api that Control UI tests run against
 * (control-ui/test/fixtures/fakeControlApi.ts) answers as control-api's real
 * Host routes do.
 *
 * One script of requests is replayed into the real routes, through
 * ./helpers/hostRouteHarness.ts (the real ResourceService over an in-memory
 * apiserver), and into the fake with `versionRule: true`, the routes as they
 * are since a version-less PUT that changes `spec.approval` is refused (spec
 * 2026-11-24-control-ui-approval-settings §6.8). At every step, status, body and the stored Host must be equal once
 * the server values are normalized away: `resourceVersion`, `uid`, `generation`,
 * `creationTimestamp`, `managedFields` and both administrative-intent
 * annotations. Versions are opaque and differ between the sides, so their
 * behaviour is compared instead: whether the step moved the stored version, and
 * whether the answer carries the stored version.
 *
 * Both sides start from one object: it is seeded in the in-memory apiserver,
 * read through the real GET, and that answer seeds the fake.
 *
 * The script runs once per Host CRD version, and so does a second one on strict
 * field validation: a Host write that changes `spec.approval` is sent with
 * `fieldValidation: 'Strict'`, so on the v0.12.1 CRD a field that CRD lacks is
 * refused with `422 approval_field_unsupported` instead of pruned. On the
 * current CRD the first script also records
 * the bodies Control UI tests consume, in test/fixtures/wire/: with
 * UPDATE_WIRE_GOLDENS=1 it writes them; otherwise it asserts they are unchanged.
 * Two of them are not script steps, and both are recorded with
 * NODE_ENV=production: the 500 a `/detail` read answers when the Host read
 * fails unexpectedly, and the 403 a PUT answers when the apiserver forbids the
 * replace.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import request from 'supertest'
import {
  type FakeControlApi,
  type HostObject,
  createFakeControlApi,
} from '../../control-ui/test/fixtures/fakeControlApi'
import { config } from '../src/config.js'
import {
  ADMINISTRATIVE_INTENT_ANNOTATION,
  ADMINISTRATIVE_INTENT_GENERATION_ANNOTATION,
} from '../src/services/tracing/adminOperationConstants.js'
import {
  type AdministrativeOperationCall,
  type HarnessAllowedModel,
  type HarnessObject,
  type HarnessWrite,
  type HostRouteHarness,
  buildHostRouteHarness,
  kubernetesStatus,
  seedConfirmedTelegramChannel,
} from './helpers/hostRouteHarness.js'

const UPDATE = process.env.UPDATE_WIRE_GOLDENS === '1'
const WIRE_DIR = new URL('./fixtures/wire/', import.meta.url)

// Sent on every real request, so every real answer is deterministic.
const CORRELATION_ID = '00000000-0000-4000-9000-000000000001'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const PROVIDER = 'claude'
const MODEL = 'claude-sonnet-4-6'
const STALE_MODEL = 'claude-sonnet-4-5'
const ALLOWED_MODELS: HarnessAllowedModel[] = [
  { provider: PROVIDER, model: MODEL, enabled: true, stale: false },
  { provider: PROVIDER, model: STALE_MODEL, enabled: true, stale: true },
]

const HOST_PATH = '/api/v1/admin/hosts/foo'
const MISSING_HOST_PATH = '/api/v1/admin/hosts/nobody'

const SEED: HarnessObject = {
  apiVersion: 'clerum.io/v1alpha1',
  kind: 'Host',
  metadata: { name: 'foo' },
  spec: {
    host: 'foo',
    contextRef: 'ctx-a',
    secretRef: 'foo-llm',
    channels: [],
    model: { provider: PROVIDER, name: MODEL },
    approval: { defaultPolicy: 'cli_only', channels: {} },
  },
  status: { lifecycle: { state: 'active', effectiveMode: 'stateful', observedGeneration: 1 } },
}

type Answer = { status: number; body: unknown }
// What the STATUS step writes: the seed's own status. The fake's `bumpVersion`
// moves the version and nothing else, so the real side writes the status the
// Host already has; the harness moves the version on every status write.
const STATUS_WRITTEN = SEED.status
type Answers = Record<string, Answer>
type Step = {
  label: string
  // STATUS is a write to the status subresource: the apiserver moves the
  // version and leaves metadata.generation, and control-api answers nothing.
  method: 'GET' | 'PUT' | 'STATUS'
  path: string
  body?: (answers: Answers) => unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hostAnswer(answers: Answers, label: string): HostObject {
  const body = answers[label]?.body
  if (!isRecord(body) || !isRecord(body.metadata)) {
    throw new Error(`script step "${label}" did not answer a Host`)
  }
  return body as HostObject
}

const specOf = (answers: Answers, label: string) => hostAnswer(answers, label).spec
const versionOf = (answers: Answers, label: string) =>
  hostAnswer(answers, label).metadata.resourceVersion

// Labels other steps or assertions refer to.
const READ = 'read'
const DETAIL = 'detail'
const NO_APPROVAL_CHANGE = 'version-less PUT without an approval change'
const APPROVAL_CHANGE = 'version-less PUT with an approval change'
const VERSIONED_APPROVAL_CHANGE = 'versioned PUT with an approval change'
const CURRENT_CRD_ONLY_CHANGE = 'versioned PUT of a field only the current CRD keeps'
const REORDERED_APPROVAL = 'version-less PUT with the stored approval, its keys reordered'
const RE_READ = 're-read'
const VERSIONED = 'versioned PUT'
const STALE_VERSION = 'versioned PUT with a stale version'
const STRUCTURAL_422 = 'structural 422'
const STALE_MODEL_ASSIGNED = 'version-less PUT assigning a stale model'
const UNCHANGED_FIRST = 'version-less PUT with an unchanged spec, first'
const UNCHANGED_SECOND = 'version-less PUT with an unchanged spec, second'
const UNCHANGED_ANSWER_VERSION = 'versioned PUT carrying the unchanged-spec answer version'

const SCRIPT: Step[] = [
  { label: READ, method: 'GET', path: HOST_PATH },
  { label: DETAIL, method: 'GET', path: `${HOST_PATH}/detail` },
  {
    label: NO_APPROVAL_CHANGE,
    method: 'PUT',
    path: HOST_PATH,
    body: a => ({ spec: { ...specOf(a, READ), contextRef: 'ctx-b' } }),
  },
  {
    label: APPROVAL_CHANGE,
    method: 'PUT',
    path: HOST_PATH,
    body: a => ({
      spec: {
        ...specOf(a, NO_APPROVAL_CHANGE),
        approval: {
          defaultPolicy: 'cli_only',
          modeCeiling: 'manual',
          channels: { telegram: { enabled: true } },
          tools: { shell_exec: false },
        },
      },
    }),
  },
  {
    // Versioned: a version-less write could not change spec.approval. Every
    // field it sets is one both CRDs declare, so both store it.
    label: VERSIONED_APPROVAL_CHANGE,
    method: 'PUT',
    path: HOST_PATH,
    body: a => ({
      metadata: { resourceVersion: versionOf(a, NO_APPROVAL_CHANGE) },
      spec: {
        ...specOf(a, NO_APPROVAL_CHANGE),
        approval: {
          defaultPolicy: 'cli_only',
          channels: { telegram: { enabled: true } },
          tools: { shell_exec: false },
        },
      },
    }),
  },
  {
    // v0.12.1 lacks modeCeiling: there strict field validation refuses this
    // write with 422 approval_field_unsupported, and nothing is stored.
    label: CURRENT_CRD_ONLY_CHANGE,
    method: 'PUT',
    path: HOST_PATH,
    body: a => {
      const spec = specOf(a, VERSIONED_APPROVAL_CHANGE)
      return {
        metadata: { resourceVersion: versionOf(a, VERSIONED_APPROVAL_CHANGE) },
        spec: {
          ...spec,
          approval: { ...(spec.approval as Record<string, unknown>), modeCeiling: 'allow_all' },
        },
      }
    },
  },
  { label: RE_READ, method: 'GET', path: HOST_PATH },
  {
    label: VERSIONED,
    method: 'PUT',
    path: HOST_PATH,
    body: a => ({
      metadata: { resourceVersion: versionOf(a, RE_READ) },
      spec: { ...specOf(a, RE_READ), contextRef: 'ctx-c' },
    }),
  },
  {
    label: STALE_VERSION,
    method: 'PUT',
    path: HOST_PATH,
    body: a => ({
      metadata: { resourceVersion: versionOf(a, READ) },
      spec: { ...specOf(a, VERSIONED), contextRef: 'ctx-d' },
    }),
  },
  {
    // hostSpecValidation.ts: needs no database, and runs before any version check.
    label: STRUCTURAL_422,
    method: 'PUT',
    path: HOST_PATH,
    body: a => ({
      metadata: { resourceVersion: versionOf(a, READ) },
      spec: { ...specOf(a, VERSIONED), model: { name: MODEL } },
    }),
  },
  {
    // An enabled model the allowlist marks stale, new to the stored spec.
    label: STALE_MODEL_ASSIGNED,
    method: 'PUT',
    path: HOST_PATH,
    body: a => ({
      spec: { ...specOf(a, VERSIONED), model: { provider: PROVIDER, name: STALE_MODEL } },
    }),
  },
  {
    label: UNCHANGED_FIRST,
    method: 'PUT',
    path: HOST_PATH,
    body: a => ({ spec: specOf(a, STALE_MODEL_ASSIGNED) }),
  },
  {
    label: UNCHANGED_SECOND,
    method: 'PUT',
    path: HOST_PATH,
    body: a => ({ spec: specOf(a, STALE_MODEL_ASSIGNED) }),
  },
  {
    label: UNCHANGED_ANSWER_VERSION,
    method: 'PUT',
    path: HOST_PATH,
    body: a => ({
      metadata: { resourceVersion: versionOf(a, UNCHANGED_SECOND) },
      spec: specOf(a, STALE_MODEL_ASSIGNED),
    }),
  },
  {
    // Pins the key-order-insensitive compare the routes and the fake share.
    label: REORDERED_APPROVAL,
    method: 'PUT',
    path: HOST_PATH,
    body: a => {
      const spec = specOf(a, STALE_MODEL_ASSIGNED)
      const approval = spec.approval as Record<string, unknown>
      return {
        spec: {
          ...spec,
          contextRef: 'ctx-b2',
          approval: Object.fromEntries(Object.entries(approval).reverse()),
        },
      }
    },
  },
  { label: 'GET of a missing Host', method: 'GET', path: MISSING_HOST_PATH },
  {
    label: 'PUT of a missing Host',
    method: 'PUT',
    path: MISSING_HOST_PATH,
    body: a => ({ spec: specOf(a, READ) }),
  },
]

// The capping check's scripts (hostSpecValidation.ts hostApprovalCappingWarnings),
// run on a Host with an active Telegram channel, once with a working
// CommunicationChannel list and once while that list fails. They run on the
// current Host CRD only: their subject is the capping check. Each step reads
// the Host, then PUTs one change versioned from that read, so no step meets a
// stale version. The seed has an open policy and no ceiling, which the check
// ranks allow_all.
const CAPPING_SEED: HarnessObject = {
  ...SEED,
  spec: {
    ...(SEED.spec as Record<string, unknown>),
    approval: { defaultPolicy: 'channel_users', channels: {} },
  },
}

function withApproval(answers: Answers, label: string, change: Record<string, unknown>) {
  const spec = specOf(answers, label)
  return {
    metadata: { resourceVersion: versionOf(answers, label) },
    spec: { ...spec, approval: { ...(spec.approval as Record<string, unknown>), ...change } },
  }
}

const CAPPING_STEPS = [
  'lower the ceiling to manual',
  'raise it to allow_all',
  'restrict the policy to cli_only',
  'open it to channel_users',
  "turn Telegram's switch off",
  'save the capped Host again with only contextRef changed',
  'all together, with a raise',
] as const
type CappingStep = (typeof CAPPING_STEPS)[number]
const SAVED_AGAIN: CappingStep = 'save the capped Host again with only contextRef changed'
const TELEGRAM_OFF: CappingStep = "turn Telegram's switch off"
const ALL_TOGETHER: CappingStep = 'all together, with a raise'

/** Each capping step's PUT body, built from the read just before it. */
const CAPPING_BODIES: Record<CappingStep, (answers: Answers, read: string) => unknown> = {
  'lower the ceiling to manual': (a, read) => withApproval(a, read, { modeCeiling: 'manual' }),
  'raise it to allow_all': (a, read) => withApproval(a, read, { modeCeiling: 'allow_all' }),
  'restrict the policy to cli_only': (a, read) =>
    withApproval(a, read, { defaultPolicy: 'cli_only' }),
  'open it to channel_users': (a, read) =>
    withApproval(a, read, { defaultPolicy: 'channel_users' }),
  "turn Telegram's switch off": (a, read) =>
    withApproval(a, read, { channels: { telegram: { allowModeChange: false } } }),
  'save the capped Host again with only contextRef changed': (a, read) => ({
    metadata: { resourceVersion: versionOf(a, read) },
    spec: { ...specOf(a, read), contextRef: 'ctx-b' },
  }),
  // withApproval merges shallowly: `channels` is built from the read, so the
  // read's Telegram block is kept.
  'all together, with a raise': (a, read) => {
    const approval = specOf(a, read).approval as Record<string, unknown>
    return withApproval(a, read, {
      modeCeiling: 'auto',
      defaultPolicy: 'designated_approvers',
      channels: {
        ...(approval.channels as Record<string, unknown>),
        slack: { allowModeChange: false },
        teams: { allowModeChange: false },
        email: { allowModeChange: true },
      },
    })
  },
}

const cappingReadLabel = (script: string, step: CappingStep) => `${script}: read before ${step}`
const cappingPutLabel = (script: string, step: CappingStep) => `${script}: versioned PUT to ${step}`

function cappingScript(script: string): Step[] {
  return CAPPING_STEPS.flatMap((step): Step[] => [
    { label: cappingReadLabel(script, step), method: 'GET', path: HOST_PATH },
    {
      label: cappingPutLabel(script, step),
      method: 'PUT',
      path: HOST_PATH,
      body: a => CAPPING_BODIES[step](a, cappingReadLabel(script, step)),
    },
  ])
}

const CAPPING = 'capping'
const CAPPING_FAILED_LIST = 'capping, failed list'
const CAPPING_SCRIPT = cappingScript(CAPPING)
const CAPPING_FAILED_LIST_SCRIPT = cappingScript(CAPPING_FAILED_LIST)

const ACTIVE = 'while a Telegram, Slack or Teams channel is active for this Host'
const CEILING_WARNING = {
  code: 'approval_ceiling_lowered',
  field: 'spec.approval.modeCeiling',
  message: `spec.approval.modeCeiling is lowered ${ACTIVE}: the Telegram, Slack and Teams sessions of this Host will get approval cards again`,
}
const POLICY_WARNING = {
  code: 'approval_policy_restricted',
  field: 'spec.approval.defaultPolicy',
  message: `spec.approval.defaultPolicy limits who runs above Manual ${ACTIVE}: the Telegram, Slack and Teams sessions of owners it does not allow will get approval cards again`,
}
const switchWarning = (channel: 'telegram' | 'slack' | 'teams', Type: string) => ({
  code: 'approval_channel_capped',
  field: `spec.approval.channels.${channel}.allowModeChange`,
  message: `spec.approval.channels.${channel}.allowModeChange is false ${ACTIVE}: the ${Type} sessions of this Host will get approval cards again`,
})
const UNCHECKED_CEILING = {
  code: 'approval_channels_unchecked',
  field: 'spec.approval.modeCeiling',
  message:
    'spec.approval.modeCeiling is lowered, and control-api could not check whether a Telegram, Slack or Teams channel is active for this Host: if one is, its sessions will get approval cards again',
}
const UNCHECKED_POLICY = {
  code: 'approval_channels_unchecked',
  field: 'spec.approval.defaultPolicy',
  message:
    'spec.approval.defaultPolicy limits who runs above Manual, and control-api could not check whether a Telegram, Slack or Teams channel is active for this Host: if one is, the sessions of owners it does not allow will get approval cards again',
}
const uncheckedSwitch = (channel: 'telegram' | 'slack' | 'teams', Type: string) => ({
  code: 'approval_channels_unchecked',
  field: `spec.approval.channels.${channel}.allowModeChange`,
  message: `spec.approval.channels.${channel}.allowModeChange is false, and control-api could not check whether a Telegram, Slack or Teams channel is active for this Host: if one is, its ${Type} sessions will get approval cards again`,
})

type CappingRun = 'active' | 'failedList'

const CAPPING_RUNS: Record<
  CappingRun,
  { script: string; steps: Step[]; warnings: Record<CappingStep, unknown[] | undefined> }
> = {
  active: {
    script: CAPPING,
    steps: CAPPING_SCRIPT,
    warnings: {
      'lower the ceiling to manual': [CEILING_WARNING],
      'raise it to allow_all': undefined,
      'restrict the policy to cli_only': [POLICY_WARNING],
      'open it to channel_users': undefined,
      "turn Telegram's switch off": [switchWarning('telegram', 'Telegram')],
      'save the capped Host again with only contextRef changed': undefined,
      'all together, with a raise': [
        CEILING_WARNING,
        POLICY_WARNING,
        switchWarning('slack', 'Slack'),
        switchWarning('teams', 'Teams'),
      ],
    },
  },
  failedList: {
    script: CAPPING_FAILED_LIST,
    steps: CAPPING_FAILED_LIST_SCRIPT,
    warnings: {
      'lower the ceiling to manual': [UNCHECKED_CEILING],
      'raise it to allow_all': undefined,
      'restrict the policy to cli_only': [UNCHECKED_POLICY],
      'open it to channel_users': undefined,
      "turn Telegram's switch off": [uncheckedSwitch('telegram', 'Telegram')],
      'save the capped Host again with only contextRef changed': undefined,
      'all together, with a raise': [
        UNCHECKED_CEILING,
        UNCHECKED_POLICY,
        uncheckedSwitch('slack', 'Slack'),
        uncheckedSwitch('teams', 'Teams'),
      ],
    },
  },
}

const CAPPING_WIRE_SOURCE =
  "control-api/test/routes.hostPut.fakeContract.test.ts: the `warnings` of the capping scripts' all-together step, a versioned PUT /api/v1/admin/hosts/foo on the current Host CRD whose spec.approval is { modeCeiling: 'auto', defaultPolicy: 'designated_approvers', channels: { telegram: { allowModeChange: false }, slack: { allowModeChange: false }, teams: { allowModeChange: false }, email: { allowModeChange: true } } } over a stored { modeCeiling: 'allow_all', defaultPolicy: 'channel_users', channels: { telegram: { allowModeChange: false } } }, on a Host with an active Telegram channel: `active` with a working CommunicationChannel list, `failedList` while that list fails"

/** What the routes did at the apiserver and the administrative-operation service during one step. */
type StepEffects = {
  replaces: HarnessWrite[]
  patches: HarnessWrite[]
  operations: AdministrativeOperationCall[]
  listCalls: HostRouteHarness['listCalls']
}

type Observation = Answer & {
  label: string
  method: Step['method']
  stored: HostObject
  storedMoved: boolean
  /** Whether the stored Host's metadata.generation moved: only a spec change moves it. */
  generationMoved: boolean
  /** Whether the answer's Host carries the stored version; null when it has no Host. */
  answerIsStored: boolean | null
}

type Side = {
  send(step: Step, body: unknown): Promise<Answer>
  stored(): HostObject
}

function answerVersion(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined
  const host = isRecord(body.host) ? body.host : body
  return isRecord(host.metadata) ? (host.metadata.resourceVersion as string) : undefined
}

async function runScript(side: Side, script: Step[] = SCRIPT): Promise<Observation[]> {
  const answers: Answers = {}
  const observations: Observation[] = []
  for (const step of script) {
    const { resourceVersion: before, generation: generationBefore } = side.stored().metadata
    const answer = await side.send(step, step.body?.(answers))
    answers[step.label] = answer
    const stored = side.stored()
    const version = answerVersion(answer.body)
    observations.push({
      ...answer,
      label: step.label,
      method: step.method,
      stored,
      storedMoved: stored.metadata.resourceVersion !== before,
      generationMoved: stored.metadata.generation !== generationBefore,
      answerIsStored: version === undefined ? null : version === stored.metadata.resourceVersion,
    })
  }
  return observations
}

function realSide(harness: HostRouteHarness, effects: Map<string, StepEffects>): Side {
  return {
    async send(step, body) {
      const replaces = harness.replaceBodies.length
      const patches = harness.patchBodies.length
      const operations = harness.adminOperations.length
      const lists = harness.listCalls.length
      if (step.method === 'STATUS') {
        harness.store.writeStatus('hosts', 'foo', STATUS_WRITTEN)
        return { status: 204, body: null }
      }
      const call =
        step.method === 'GET'
          ? request(harness.app).get(step.path)
          : request(harness.app)
              .put(step.path)
              .send(body as object)
      const res = await call.set('x-correlation-id', CORRELATION_ID)
      effects.set(step.label, {
        replaces: harness.replaceBodies.slice(replaces),
        patches: harness.patchBodies.slice(patches),
        operations: harness.adminOperations.slice(operations),
        listCalls: harness.listCalls.slice(lists),
      })
      return { status: res.status, body: res.body as unknown }
    },
    stored() {
      const stored = harness.store.get('hosts', 'foo')
      if (!stored) throw new Error('the in-memory apiserver lost Host foo')
      return stored as HostObject
    },
  }
}

function fakeSide(fake: FakeControlApi): Side {
  return {
    async send(step, body) {
      if (step.method === 'STATUS') {
        fake.bumpVersion('foo', 'status')
        return { status: 204, body: null }
      }
      const response = await fake.fetch(
        `/control-api${step.path}`,
        step.method === 'GET'
          ? {}
          : {
              method: step.method,
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            }
      )
      return { status: response.status, body: (await response.json()) as unknown }
    },
    stored: () => fake.stored('foo'),
  }
}

const SERVER_METADATA = [
  'resourceVersion',
  'uid',
  'generation',
  'creationTimestamp',
  'managedFields',
] as const

/** A Host without the values the server picks. */
function normalizeHost(host: unknown): unknown {
  if (!isRecord(host) || !isRecord(host.metadata)) return host
  const normalized = structuredClone(host) as { metadata: Record<string, unknown> }
  for (const key of SERVER_METADATA) delete normalized.metadata[key]
  const annotations = normalized.metadata.annotations
  if (isRecord(annotations)) {
    delete annotations[ADMINISTRATIVE_INTENT_ANNOTATION]
    delete annotations[ADMINISTRATIVE_INTENT_GENERATION_ANNOTATION]
    if (Object.keys(annotations).length === 0) delete normalized.metadata.annotations
  }
  return normalized
}

function normalizeBody(body: unknown): unknown {
  if (!isRecord(body)) return body
  if (isRecord(body.metadata)) return normalizeHost(body)
  if (isRecord(body.host)) return { ...body, host: normalizeHost(body.host) }
  if (typeof body.correlationId === 'string' && UUID.test(body.correlationId)) {
    return { ...body, correlationId: '<a UUID>' }
  }
  return body
}

function comparable(observation: Observation) {
  return {
    status: observation.status,
    body: normalizeBody(observation.body),
    stored: normalizeHost(observation.stored),
    storedMoved: observation.storedMoved,
    generationMoved: observation.generationMoved,
    answerIsStored: observation.answerIsStored,
  }
}

/** Writes or checks a wire file; `mask` is applied to both sides before they are compared. */
function pinWire(
  file: string,
  value: unknown,
  mask: (wire: unknown) => unknown = wire => wire
): void {
  const url = new URL(file, WIRE_DIR)
  const actual = JSON.parse(JSON.stringify(value)) as unknown
  if (UPDATE) writeFileSync(url, `${JSON.stringify(actual, null, 2)}\n`)
  expect(mask(actual), file).toEqual(mask(JSON.parse(readFileSync(url, 'utf8'))))
}

/** A wire answer with the value of its body's `correlationId` masked: it changes per request. */
function maskCorrelationId(wire: unknown): unknown {
  if (!isRecord(wire) || !isRecord(wire.body) || typeof wire.body.correlationId !== 'string') {
    return wire
  }
  return { ...wire, body: { ...wire.body, correlationId: '<per request>' } }
}

const DETAIL_500_SOURCE =
  "control-api/test/routes.hostPut.fakeContract.test.ts: GET /api/v1/admin/hosts/foo/detail whose Host read throws a plain Error, answered by clerumErrorHandler's production branch (NODE_ENV=production), as deployed control-api answers"

const PUT_403_SOURCE =
  "control-api/test/routes.hostPut.fakeContract.test.ts: versioned PUT /api/v1/admin/hosts/foo whose replace the harness's in-memory apiserver refuses with a modelled RBAC Forbidden Status (control-api's service account from deploy/base/cluster-wide/clusterrolebindings.yaml), forwarded by clerumErrorHandler's 4xx branch (NODE_ENV=production). The status and the { error, correlationId } envelope are control-api's; the message text is modelled, not captured from a cluster"
// The Status message the harness's apiserver refuses control-api's replace
// with: modelled on the apiserver's RBAC wording, not captured from a cluster.
// Consumers rely on the 403 and the body's envelope only.
const RBAC_FORBIDDEN_MESSAGE =
  'hosts.clerum.io "foo" is forbidden: User "system:serviceaccount:control-plane:control-api" cannot update resource "hosts" in API group "clerum.io" in the namespace "mcp-host"'

// Accepted PUTs whose stored spec changes (a new generation) or stays the same,
// per Host CRD: v0.12.1 refuses CURRENT_CRD_ONLY_CHANGE, so it is in neither.
const SPEC_CHANGING_PUTS = {
  current: [
    NO_APPROVAL_CHANGE,
    VERSIONED_APPROVAL_CHANGE,
    CURRENT_CRD_ONLY_CHANGE,
    VERSIONED,
    STALE_MODEL_ASSIGNED,
    REORDERED_APPROVAL,
  ],
  'v0.12.1': [
    NO_APPROVAL_CHANGE,
    VERSIONED_APPROVAL_CHANGE,
    VERSIONED,
    STALE_MODEL_ASSIGNED,
    REORDERED_APPROVAL,
  ],
}
const SPEC_UNCHANGED_PUTS = {
  current: [UNCHANGED_FIRST, UNCHANGED_SECOND],
  'v0.12.1': [UNCHANGED_FIRST, UNCHANGED_SECOND],
}

// control-api's 422 for a write strict field validation refused over one field
// under spec.approval (hostFieldValidation.ts hostSchemaFieldsRejectedBody).
const MODE_CEILING_UNSUPPORTED = {
  error: 'approval_field_unsupported',
  fields: ['spec.approval.modeCeiling'],
  errors: [
    {
      field: 'spec.approval.modeCeiling',
      message: "spec.approval.modeCeiling is not in this cluster's Host schema",
    },
  ],
}

// The apiserver's strict field validation refusals, captured on a v0.12.1 Host CRD.
const STRICT_CAPTURE = JSON.parse(
  readFileSync(new URL('host-strict-field-validation.v0.12.1.wire.json', WIRE_DIR), 'utf8')
) as {
  rejections: Array<{ case: string; named: string[] }>
  ordering: { first: string }
}
const capturedNamed = (name: string): string[] => {
  const entry = STRICT_CAPTURE.rejections.find(rejection => rejection.case === name)
  if (!entry) throw new Error(`no captured rejection "${name}"`)
  return entry.named
}

// The strict script: each Host CRD stores what it declares and refuses the
// rest, and a stale write that also carries an undeclared field meets the
// apiserver's checks in the order Task 1 captured.
const STRICT_READ = 'strict: read'
const STRICT_TWO_FIELDS = "strict: versioned PUT adding Teams' switch and a ceiling"
const STRICT_RE_READ = 'strict: re-read'
const STRICT_COPIED = 'strict: versioned PUT copying the block, contextRef changed'
const STRICT_STALE = "strict: PUT with the first read's stale version and a ceiling"

const STRICT_SCRIPT: Step[] = [
  { label: STRICT_READ, method: 'GET', path: HOST_PATH },
  {
    label: STRICT_TWO_FIELDS,
    method: 'PUT',
    path: HOST_PATH,
    body: a => {
      const approval = specOf(a, STRICT_READ).approval as Record<string, unknown>
      return withApproval(a, STRICT_READ, {
        modeCeiling: 'auto',
        channels: {
          ...(approval.channels as Record<string, unknown>),
          teams: { allowModeChange: false },
        },
      })
    },
  },
  { label: STRICT_RE_READ, method: 'GET', path: HOST_PATH },
  {
    label: STRICT_COPIED,
    method: 'PUT',
    path: HOST_PATH,
    body: a => ({
      metadata: { resourceVersion: versionOf(a, STRICT_RE_READ) },
      spec: { ...specOf(a, STRICT_RE_READ), contextRef: 'ctx-strict' },
    }),
  },
  {
    label: STRICT_STALE,
    method: 'PUT',
    path: HOST_PATH,
    body: a => ({
      ...withApproval(a, STRICT_RE_READ, { modeCeiling: 'manual' }),
      metadata: { resourceVersion: versionOf(a, STRICT_READ) },
    }),
  },
]

describe.each(['current', 'v0.12.1'] as const)(
  'fake control-api against the real Host routes (%s Host CRD)',
  crd => {
    let harness: HostRouteHarness
    const effects = new Map<string, StepEffects>()
    let real: Observation[] = []
    let faked: Observation[] = []
    const observed = (label: string): Observation => {
      const observation = real.find(candidate => candidate.label === label)
      if (!observation) throw new Error(`no real observation for "${label}"`)
      return observation
    }
    const intentOf = (label: string): string => {
      const intents = effects
        .get(label)
        ?.operations.filter(call => call.method === 'persistHostIntent')
      if (intents?.length !== 1) throw new Error(`"${label}" persisted ${intents?.length} intents`)
      return intents[0].intent.operationId
    }

    beforeAll(async () => {
      harness = buildHostRouteHarness({ crd, allowedModels: ALLOWED_MODELS })
      harness.store.seed('hosts', SEED)
      const seedRead = await request(harness.app)
        .get(HOST_PATH)
        .set('x-correlation-id', CORRELATION_ID)
      expect(seedRead.status).toBe(200)
      const fake = createFakeControlApi({
        hosts: { foo: seedRead.body as HostObject },
        crd,
        versionRule: true,
        staleModels: ALLOWED_MODELS.filter(row => row.enabled && row.stale).map(
          ({ provider, model }) => ({ provider, model })
        ),
      })
      real = await runScript(realSide(harness, effects))
      faked = await runScript(fakeSide(fake))
    })

    afterAll(() => harness?.dispose())

    it('answers and stores as the real routes at every step of the script', () => {
      expect(faked.map(observation => observation.label)).toEqual(SCRIPT.map(step => step.label))
      for (const [index, observation] of real.entries()) {
        expect.soft(comparable(faked[index]), observation.label).toEqual(comparable(observation))
      }
    })

    it('real routes: a PUT that leaves the spec unchanged answers a version its post-write patch has already moved past', () => {
      for (const label of SPEC_CHANGING_PUTS[crd]) {
        const observation = observed(label)
        expect(observation.status, label).toBe(200)
        expect(effects.get(label)?.patches, label).toEqual([])
        expect(observation.answerIsStored, label).toBe(true)
      }
      for (const label of SPEC_UNCHANGED_PUTS[crd]) {
        const observation = observed(label)
        const answer = observation.body as HostObject
        expect(observation.status, label).toBe(200)
        // reconcileAdministrativeIntentGeneration lowers the predicted generation
        // annotation to the one the replace persisted, on the replace's version.
        expect(
          effects.get(label)?.patches.map(patch => patch.body),
          label
        ).toEqual([
          {
            metadata: {
              resourceVersion: answer.metadata.resourceVersion,
              annotations: {
                [ADMINISTRATIVE_INTENT_GENERATION_ANNOTATION]: String(answer.metadata.generation),
              },
            },
          },
        ])
        expect(observation.storedMoved, label).toBe(true)
        expect(observation.answerIsStored, label).toBe(false)
      }
      expect(observed(APPROVAL_CHANGE)).toMatchObject({
        status: 409,
        body: { error: 'conflict', reason: 'approval_requires_version' },
      })
      expect(observed(APPROVAL_CHANGE).storedMoved).toBe(false)
      expect(observed(UNCHANGED_ANSWER_VERSION)).toMatchObject({
        status: 409,
        body: { error: 'conflict', reason: 'resource_changed' },
      })
    })

    it('real routes: every accepted PUT writes a fresh administrative intent into its replace body', () => {
      const accepted = real.filter(
        observation => observation.method === 'PUT' && observation.status === 200
      )
      expect(accepted.map(observation => observation.label).sort()).toEqual(
        [...SPEC_CHANGING_PUTS[crd], ...SPEC_UNCHANGED_PUTS[crd]].sort()
      )
      for (const { label } of accepted) {
        expect(
          effects
            .get(label)
            ?.replaces.map(
              write => write.body.metadata.annotations?.[ADMINISTRATIVE_INTENT_ANNOTATION]
            ),
          label
        ).toEqual([intentOf(label)])
      }
      expect(intentOf(UNCHANGED_FIRST)).not.toBe(intentOf(UNCHANGED_SECOND))
    })

    // Registered for the v0.12.1 CRD only, so no run reports a skipped test.
    if (crd === 'v0.12.1') {
      it('real routes: on the v0.12.1 CRD, an approval change the CRD cannot store answers approval_field_unsupported and stores nothing', () => {
        const observation = observed(CURRENT_CRD_ONLY_CHANGE)
        expect(observation.status).toBe(422)
        expect(observation.body).toEqual(MODE_CEILING_UNSUPPORTED)
        expect(observation.storedMoved).toBe(false)
        // The replace was sent, with Strict, and refused.
        expect(
          effects.get(CURRENT_CRD_ONLY_CHANGE)?.replaces.map(write => write.fieldValidation)
        ).toEqual(['Strict'])
      })
    }

    // Registered for the current CRD only, so no run reports a skipped test.
    if (crd !== 'current') return

    it('records the wire bodies Control UI tests consume', () => {
      const wire = (label: string): Answer => {
        const { status, body } = observed(label)
        return { status, body }
      }
      pinWire('host-put-409.wire.json', wire(STALE_VERSION))
      pinWire('host-put-422.wire.json', wire(STRUCTURAL_422))
      pinWire('host-put-warnings.wire.json', wire(STALE_MODEL_ASSIGNED))
      pinWire('host-detail.wire.json', wire(DETAIL))
      pinWire('host-unchanged-put-annotations.wire.json', {
        puts: [UNCHANGED_FIRST, UNCHANGED_SECOND].map(label => {
          const observation = observed(label)
          const answer = observation.body as HostObject
          return {
            replaceAnnotations: effects.get(label)?.replaces[0]?.body.metadata.annotations,
            answer: {
              resourceVersion: answer.metadata.resourceVersion,
              generation: answer.metadata.generation,
            },
            postWritePatch: effects.get(label)?.patches[0]?.body,
            stored: {
              resourceVersion: observation.stored.metadata.resourceVersion,
              generation: observation.stored.metadata.generation,
              annotations: observation.stored.metadata.annotations,
            },
          }
        }),
      })
    })

    it("records control-api's production 500 for a /detail read that fails unexpectedly", async () => {
      // clerumErrorHandler reads NODE_ENV per request: production omits `message`.
      vi.stubEnv('NODE_ENV', 'production')
      try {
        harness.failNextRead(new Error('Host read failed unexpectedly'))
        const res = await request(harness.app)
          .get(`${HOST_PATH}/detail`)
          .set('x-correlation-id', CORRELATION_ID)
        expect(res.status).toBe(500)
        expect(Object.keys(res.body as object).sort(), 'the production body').toEqual([
          'correlationId',
          'error',
        ])
        pinWire(
          'host-detail-500.wire.json',
          { _source: DETAIL_500_SOURCE, status: res.status, body: res.body as unknown },
          maskCorrelationId
        )
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it("records control-api's 403 for a Host PUT the apiserver forbids", async () => {
      vi.stubEnv('NODE_ENV', 'production')
      try {
        const read = await request(harness.app)
          .get(HOST_PATH)
          .set('x-correlation-id', CORRELATION_ID)
        const host = read.body as HostObject
        const replaces = harness.replaceBodies.length
        harness.failNextReplace(kubernetesStatus(403, 'Forbidden', RBAC_FORBIDDEN_MESSAGE))
        const res = await request(harness.app)
          .put(HOST_PATH)
          .send({ metadata: { resourceVersion: host.metadata.resourceVersion }, spec: host.spec })
          .set('x-correlation-id', CORRELATION_ID)
        // The replace was sent and refused: the 403 is the apiserver's, not a route check.
        expect(harness.replaceBodies.slice(replaces), 'replaces sent').toHaveLength(1)
        expect(harness.store.get('hosts', 'foo')?.metadata.resourceVersion, 'stored version').toBe(
          host.metadata.resourceVersion
        )
        expect(res.status).toBe(403)
        expect(Object.keys(res.body as object).sort(), 'the production body').toEqual([
          'correlationId',
          'error',
        ])
        pinWire(
          'host-put-403.wire.json',
          { _source: PUT_403_SOURCE, status: res.status, body: res.body as unknown },
          maskCorrelationId
        )
      } finally {
        vi.unstubAllEnvs()
      }
    })
  }
)

describe('fake control-api against the real Host routes on capping approval changes (current Host CRD)', () => {
  const effects: Record<CappingRun, Map<string, StepEffects>> = {
    active: new Map(),
    failedList: new Map(),
  }
  const real: Record<CappingRun, Observation[]> = { active: [], failedList: [] }
  const faked: Record<CappingRun, Observation[]> = { active: [], failedList: [] }
  const putLabel = (run: CappingRun, step: CappingStep) =>
    cappingPutLabel(CAPPING_RUNS[run].script, step)
  const observed = (run: CappingRun, step: CappingStep): Observation => {
    const label = putLabel(run, step)
    const observation = real[run].find(candidate => candidate.label === label)
    if (!observation) throw new Error(`no real observation for "${label}"`)
    return observation
  }
  const warningsOf = (observation: Observation) =>
    (observation.body as { warnings?: unknown }).warnings

  beforeAll(async () => {
    for (const run of ['active', 'failedList'] as const) {
      const harness = buildHostRouteHarness({ crd: 'current', allowedModels: ALLOWED_MODELS })
      try {
        harness.store.seed('hosts', CAPPING_SEED)
        await seedConfirmedTelegramChannel(harness, 'foo')
        const seedRead = await request(harness.app)
          .get(HOST_PATH)
          .set('x-correlation-id', CORRELATION_ID)
        expect(seedRead.status).toBe(200)
        const fake = createFakeControlApi({
          hosts: { foo: seedRead.body as HostObject },
          crd: 'current',
          versionRule: true,
          activeFixedModeChannels: ['foo'],
          ...(run === 'failedList' ? { failedChannelLists: ['foo'] } : {}),
        })
        if (run === 'failedList') {
          harness.failLists('communicationchannels', new Error('communicationchannels list failed'))
        }
        real[run] = await runScript(realSide(harness, effects[run]), CAPPING_RUNS[run].steps)
        faked[run] = await runScript(fakeSide(fake), CAPPING_RUNS[run].steps)
      } finally {
        harness.dispose()
      }
    }
  })

  it.each(['active', 'failedList'] as const)(
    'answers and stores as the real routes at every step of the %s capping script',
    run => {
      expect(faked[run].map(observation => observation.label)).toEqual(
        CAPPING_RUNS[run].steps.map(step => step.label)
      )
      for (const [index, observation] of real[run].entries()) {
        expect
          .soft(comparable(faked[run][index]), observation.label)
          .toEqual(comparable(observation))
      }
    }
  )

  it.each(['active', 'failedList'] as const)(
    'real routes: every capping step is stored with its warnings (%s)',
    run => {
      for (const step of CAPPING_STEPS) {
        const observation = observed(run, step)
        expect(observation.status, step).toBe(200)
        expect(warningsOf(observation), step).toEqual(CAPPING_RUNS[run].warnings[step])
        expect(observation.storedMoved, step).toBe(true)
      }
      const listCallsOf = (step: CappingStep) => effects[run].get(putLabel(run, step))?.listCalls
      // A save with no checked change reads no list.
      expect(listCallsOf(SAVED_AGAIN)).toEqual([])
      // A checked change reads the one channels namespace once. In the
      // failed-list script that list threw and is still counted, so the empty
      // delta above means no list was read.
      expect(listCallsOf(TELEGRAM_OFF)).toEqual([
        { plural: 'communicationchannels', namespace: config.communicationChannelsNamespace },
      ])
    }
  )

  it('records the capping warnings Control UI tests consume', () => {
    // The state the all-together step starts from: fakeControlApi.test.ts seeds
    // its BEFORE_ALL_TOGETHER with this block, so the recorded warnings answer it.
    const readBefore = cappingReadLabel(CAPPING, ALL_TOGETHER)
    expect(
      real.active.find(observation => observation.label === readBefore)?.stored.spec.approval
    ).toEqual({
      modeCeiling: 'allow_all',
      defaultPolicy: 'channel_users',
      channels: { telegram: { allowModeChange: false } },
    })
    expect(observed('active', ALL_TOGETHER).stored.spec.approval).toEqual({
      modeCeiling: 'auto',
      defaultPolicy: 'designated_approvers',
      channels: {
        telegram: { allowModeChange: false },
        slack: { allowModeChange: false },
        teams: { allowModeChange: false },
        email: { allowModeChange: true },
      },
    })
    pinWire('host-put-approval-warnings.wire.json', {
      _source: CAPPING_WIRE_SOURCE,
      active: warningsOf(observed('active', ALL_TOGETHER)),
      failedList: warningsOf(observed('failedList', ALL_TOGETHER)),
    })
  })
})

describe.each(['current', 'v0.12.1'] as const)(
  'fake control-api against the real Host routes on strict field validation (%s Host CRD)',
  crd => {
    const effects = new Map<string, StepEffects>()
    let real: Observation[] = []
    let faked: Observation[] = []
    const observed = (label: string): Observation => {
      const observation = real.find(candidate => candidate.label === label)
      if (!observation) throw new Error(`no real observation for "${label}"`)
      return observation
    }

    beforeAll(async () => {
      const harness = buildHostRouteHarness({ crd, allowedModels: ALLOWED_MODELS })
      try {
        harness.store.seed('hosts', SEED)
        const seedRead = await request(harness.app)
          .get(HOST_PATH)
          .set('x-correlation-id', CORRELATION_ID)
        expect(seedRead.status).toBe(200)
        const fake = createFakeControlApi({
          hosts: { foo: seedRead.body as HostObject },
          crd,
          versionRule: true,
        })
        real = await runScript(realSide(harness, effects), STRICT_SCRIPT)
        faked = await runScript(fakeSide(fake), STRICT_SCRIPT)
      } finally {
        harness.dispose()
      }
    })

    it('answers and stores as the real routes at every step of the strict script', () => {
      expect(faked.map(observation => observation.label)).toEqual(
        STRICT_SCRIPT.map(step => step.label)
      )
      for (const [index, observation] of real.entries()) {
        expect.soft(comparable(faked[index]), observation.label).toEqual(comparable(observation))
      }
    })

    it('real routes: each CRD stores what it declares, and refuses the rest in the captured order', () => {
      const sentWith = (label: string) =>
        effects.get(label)?.replaces.map(write => write.fieldValidation)
      const twoFields = observed(STRICT_TWO_FIELDS)
      const stale = observed(STRICT_STALE)
      if (crd === 'current') {
        expect(twoFields.status).toBe(200)
        expect(twoFields.storedMoved).toBe(true)
        expect(stale).toMatchObject({
          status: 409,
          body: { error: 'conflict', reason: 'resource_changed' },
        })
      } else {
        expect(twoFields.status).toBe(422)
        expect(twoFields.body).toMatchObject({
          error: 'approval_field_unsupported',
          fields: capturedNamed('replaceTwoApprovalPaths'),
        })
        expect(twoFields.storedMoved).toBe(false)
        // Strict is checked before the stale version; a recapture that flips the
        // captured order must fail here, not switch this test.
        expect(STRICT_CAPTURE.ordering.first).toBe('strict')
        expect(stale).toMatchObject({ status: 422, body: MODE_CEILING_UNSUPPORTED })
      }
      expect(stale.storedMoved).toBe(false)
      expect(sentWith(STRICT_TWO_FIELDS)).toEqual(['Strict'])
      expect(sentWith(STRICT_STALE)).toEqual(['Strict'])
      // A write that copies the stored block is sent without the option, and stored.
      expect(observed(STRICT_COPIED).status).toBe(200)
      expect(observed(STRICT_COPIED).storedMoved).toBe(true)
      expect(effects.get(STRICT_COPIED)?.replaces).toHaveLength(1)
      expect(effects.get(STRICT_COPIED)?.replaces[0]).not.toHaveProperty('fieldValidation')
    })
  }
)

// A status write moves the version and not metadata.generation; a spec change
// moves generation by one; a write that leaves the spec as it is moves the
// version only. B1's raise guard compares generation, so the fake must agree
// with the apiserver on each.
const GENERATION_READ = 'generation: read'
const GENERATION_STATUS = 'generation: status write'
const GENERATION_AFTER_STATUS = 'generation: read after the status write'
const GENERATION_SPEC_CHANGE = 'generation: versioned PUT changing contextRef'
const GENERATION_AFTER_CHANGE = 'generation: read after the spec change'
const GENERATION_UNCHANGED = 'generation: versioned PUT with the spec unchanged'

const GENERATION_SCRIPT: Step[] = [
  { label: GENERATION_READ, method: 'GET', path: HOST_PATH },
  { label: GENERATION_STATUS, method: 'STATUS', path: HOST_PATH },
  { label: GENERATION_AFTER_STATUS, method: 'GET', path: HOST_PATH },
  {
    label: GENERATION_SPEC_CHANGE,
    method: 'PUT',
    path: HOST_PATH,
    body: a => ({
      metadata: { resourceVersion: versionOf(a, GENERATION_AFTER_STATUS) },
      spec: { ...specOf(a, GENERATION_AFTER_STATUS), contextRef: 'ctx-generation' },
    }),
  },
  { label: GENERATION_AFTER_CHANGE, method: 'GET', path: HOST_PATH },
  {
    label: GENERATION_UNCHANGED,
    method: 'PUT',
    path: HOST_PATH,
    body: a => ({
      metadata: { resourceVersion: versionOf(a, GENERATION_AFTER_CHANGE) },
      spec: specOf(a, GENERATION_AFTER_CHANGE),
    }),
  },
]

describe('fake control-api against the real Host routes on metadata.generation (current Host CRD)', () => {
  const effects = new Map<string, StepEffects>()
  let real: Observation[] = []
  let faked: Observation[] = []
  const observed = (label: string): Observation => {
    const observation = real.find(candidate => candidate.label === label)
    if (!observation) throw new Error(`no real observation for "${label}"`)
    return observation
  }

  beforeAll(async () => {
    const harness = buildHostRouteHarness({ crd: 'current', allowedModels: ALLOWED_MODELS })
    try {
      harness.store.seed('hosts', SEED)
      const seedRead = await request(harness.app)
        .get(HOST_PATH)
        .set('x-correlation-id', CORRELATION_ID)
      expect(seedRead.status).toBe(200)
      const fake = createFakeControlApi({
        hosts: { foo: seedRead.body as HostObject },
        crd: 'current',
        versionRule: true,
      })
      real = await runScript(realSide(harness, effects), GENERATION_SCRIPT)
      faked = await runScript(fakeSide(fake), GENERATION_SCRIPT)
    } finally {
      harness.dispose()
    }
  })

  it('answers, stores and moves generation as the real routes at every step of the generation script', () => {
    expect(faked.map(observation => observation.label)).toEqual(
      GENERATION_SCRIPT.map(step => step.label)
    )
    for (const [index, observation] of real.entries()) {
      expect.soft(comparable(faked[index]), observation.label).toEqual(comparable(observation))
    }
  })

  it('real routes: only a spec change moves metadata.generation', () => {
    expect(observed(GENERATION_STATUS)).toMatchObject({
      status: 204,
      storedMoved: true,
      generationMoved: false,
    })
    expect(observed(GENERATION_SPEC_CHANGE)).toMatchObject({
      status: 200,
      storedMoved: true,
      generationMoved: true,
    })
    expect(observed(GENERATION_UNCHANGED)).toMatchObject({
      status: 200,
      storedMoved: true,
      generationMoved: false,
    })
    const generations = real.map(observation => observation.stored.metadata.generation)
    expect(generations).toEqual([1, 1, 1, 2, 2, 2])
  })
})

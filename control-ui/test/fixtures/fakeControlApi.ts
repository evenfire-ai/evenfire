/**
 * Fake control-api for Control UI tests that stub `fetch`.
 *
 * It models control-api's HTTP contract for the Host routes of the agent page,
 * as Control UI reaches them through its `/control-api` proxy (`API_BASE` in
 * control-ui/lib/api.ts):
 *
 * - `GET /api/v1/admin/hosts/:name` answers the stored Host
 *   (control-api/src/routes/admin/resources.ts).
 * - `GET /api/v1/admin/hosts/:name/detail` answers the detail bundle: the stored
 *   Host and empty lists (control-api/src/routes/admin/hostsOverview.ts).
 * - `PUT /api/v1/admin/hosts/:name` replaces the spec (resources.ts Host PUT,
 *   control-api/src/services/resourceService.ts `updateResource`):
 *   - validation runs first. The one check modelled is the `spec.model`
 *     name/provider check of control-api/src/routes/admin/hostSpecValidation.ts,
 *     which needs no database; every other check passes;
 *   - a versioned PUT is one attempt: a version other than the stored one
 *     answers `409 { error: 'conflict', reason: 'resource_changed' }`;
 *   - a version-less PUT replaces whatever is stored (last write wins). With
 *     `versionRule`, one whose `spec.approval` differs from the stored block
 *     (key order ignored) answers
 *     `409 { error: 'conflict', reason: 'approval_requires_version' }`;
 *   - a PUT whose `spec.approval` differs from the stored block is sent with
 *     strict field validation (resourceService.ts): when the block holds a field
 *     the chosen Host CRD does not declare (./hostCrdApproval
 *     `undeclaredApprovalPaths`), it answers
 *     `422 { error: 'approval_field_unsupported', fields, errors }`
 *     (hostFieldValidation.ts `hostSchemaFieldsRejectedBody`) and stores
 *     nothing. The version rule's refusal comes first; this 422 then comes
 *     before a stale version's 409, the apiserver's order as captured in
 *     control-api/test/fixtures/wire/host-strict-field-validation.v0.12.1.wire.json
 *     (`ordering.first`, which loading the fake requires to be `strict`). With `ignoresStrictFieldValidation`, the field is
 *     pruned instead, as an apiserver that ignores the option would;
 *   - every accepted write moves the version, even with an unchanged spec,
 *     because control-api writes a fresh administrative-intent annotation;
 *   - an accepted write whose stored spec is unchanged moves the version a
 *     second time, after the answer is taken: the answer carries a version the
 *     store has already left (control-api's post-write generation patch, below);
 *   - an accepted `spec.approval` is pruned and defaulted by the chosen Host
 *     CRD, as the apiserver does (./hostCrdApproval);
 *   - the 200 body gains `warnings` when `spec.model` newly assigns a model
 *     listed in `staleModels`: one the stored spec does not reference in
 *     `spec.model`, `spec.allowedModels` or `spec.llmPolicy.fallbacks`
 *     (hostSpecValidation.ts `maybeWarnStale`; resources.ts answers
 *     `{ ...host, warnings }`);
 *   - for a Host named in `activeFixedModeChannels` (one with an active
 *     Telegram, Slack or Teams channel), the capping check
 *     (hostSpecValidation.ts `hostApprovalCappingWarnings`) compares the
 *     request's `spec.approval` with the stored one. Each change for the worse
 *     adds a warning after any stale-model warning, in the order ceiling,
 *     policy, Telegram, Slack, Teams: `approval_ceiling_lowered` for a lower
 *     `modeCeiling`, `approval_policy_restricted` for a more restricting
 *     `defaultPolicy`, and `approval_channel_capped` for `allowModeChange:
 *     false` newly set for Telegram, Slack or Teams. The write is stored;
 *   - for a Host named in `failedChannelLists` (control-api's
 *     CommunicationChannel list fails), each such change adds
 *     `approval_channels_unchecked` on its own field instead, and the write is
 *     stored. This option wins over `activeFixedModeChannels`;
 *
 * Any other request answers its `defaults` entry, or control-api's unknown-route
 * `404 { error: 'Not Found' }` (control-api/src/app.ts).
 *
 * Not modelled: the model allowlist (every model is accepted), warnings for
 * fallbacks and `allowedModels` entries, other Host validation, the
 * CommunicationChannel read behind the capping check (the two options stand
 * for it), strict field validation of `spec` keys outside `spec.approval`, and
 * pruning on read. The apiserver also prunes a stored block on read when the CRD lacks a
 * field; the fake serves a seed as given, so a seed written under a newer CRD
 * stands for a CRD that changed between the read and the write.
 *
 * control-api/test/routes.hostPut.fakeContract.test.ts pins this model to the
 * real routes.
 *
 * Each request passes three points, each awaited through `schedule`:
 * arrival (a read takes its answer from the store), apply (a write is applied),
 * and delivery (the answer reaches the client). A `hold` pauses one request
 * before its apply and before its delivery.
 *
 * Imported by control-ui and control-api tests through a relative path, so it
 * takes no npm package imports: Node builtins and ./hostCrdApproval only.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { STATUS_CODES } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type HostCrdApprovalVersion,
  defaultApprovalBlock,
  loadHostCrdApprovalSchema,
  pruneApprovalBlock,
  undeclaredApprovalPaths,
} from './hostCrdApproval'

export type HostObject = {
  metadata: {
    name: string
    namespace?: string
    resourceVersion?: string
    uid?: string
    generation?: number
    annotations?: Record<string, string>
    managedFields?: unknown[]
  }
  spec: Record<string, unknown>
  status?: unknown
}

export type FakePoint = 'arrival' | 'apply' | 'delivery'

/**
 * One request the fake received. `path` is the control-api path, without the
 * `/control-api` prefix and the query.
 *
 * - `arrived`: control-api received it.
 * - `applied`: a write was accepted at its apply point (a 2xx answer). A refused
 *   write and every read stay `false`.
 * - `delivered`: the client's `fetch` resolved. A dropped, hung or aborted
 *   request stays `false`.
 * - `response`: control-api's own answer once it has one, replaced by the answer
 *   given to `respondWith`.
 */
export type FakeLogEntry = {
  seq: number
  kind: 'read' | 'write'
  path: string
  method: string
  versionSent?: string
  body?: unknown
  arrived: boolean
  applied: boolean
  delivered: boolean
  response?: { status: number; body: unknown }
}

/**
 * Control over one held request. `deliverNow` applies first; `dropResponse`
 * applies, then rejects the client's `fetch` with `TypeError('Failed to fetch')`;
 * `hang` never delivers and leaves the apply to `applyNow`; `respondWith` answers
 * the client instead of the store without applying, and a later `applyNow` still
 * applies. Only one of these four may be used per hold.
 */
export interface FakeHold {
  arrived: Promise<void>
  applyNow(): void
  deliverNow(): void
  dropResponse(): void
  hang(): void
  respondWith(status: number, body: unknown): void
}

export interface FakeControlApi {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  log: FakeLogEntry[]
  /**
   * Moves the version without changing the spec: an HCC status write, a wake
   * annotation patch, or control-api's post-write generation patch (spec E6).
   * Control UI sees the same of each; `kind` names the one a test models.
   * Not a request, so not in `log`. A PUT with an unchanged spec already
   * applies its own post-write patch, so `'post-write'` stands for another
   * writer's; after such a PUT it would move the version once more.
   */
  bumpVersion(name: string, kind: 'status' | 'annotation' | 'post-write'): void
  /**
   * Another writer (an admin, kubectl, a manifest apply), stored like an accepted
   * PUT: pruned, defaulted and one new version, with no post-write patch even when
   * the spec is unchanged. Not a request, so not in `log`.
   */
  writeExternal(name: string, mutate: (spec: Record<string, unknown>) => void): void
  /**
   * Holds the `nth` (default 1) request matching `method` and `path`, counted from
   * this call. `path` may carry the `/control-api` prefix.
   */
  hold(match: { method: string; path: string; nth?: number }): FakeHold
  stored(name: string): HostObject
}

export type FakeControlApiOptions = {
  hosts: Record<string, HostObject>
  crd: HostCrdApprovalVersion
  versionRule: boolean
  /** Recorded answers keyed by control-api path, as in `FakeLogEntry.path`. */
  defaults?: Record<string, { status: number; body: unknown }>
  schedule?: (point: FakePoint, entry: FakeLogEntry) => Promise<void>
  /** Enabled models the allowlist marks stale; assigning one newly warns. */
  staleModels?: Array<{ provider: string; model: string }>
  /** Hosts with an active Telegram, Slack or Teams channel: a capping approval change warns. */
  activeFixedModeChannels?: string[]
  /**
   * Hosts whose capping check cannot list CommunicationChannels: each capping
   * approval change warns that the channels were not checked.
   */
  failedChannelLists?: string[]
  /**
   * An apiserver that ignores strict field validation: an approval change that
   * holds a field the CRD lacks is stored with that field pruned, instead of
   * answering 422. Default false.
   */
  ignoresStrictFieldValidation?: boolean
}

/** control-api's warning for a newly assigned stale model (staleModelWarning.ts). */
export type StaleModelWarning = {
  code: 'stale_model_assigned'
  provider: string
  model: string
  field: string
}

/** control-api's warning for a lower ceiling while a fixed-mode channel is active (hostSpecValidation.ts). */
export type ApprovalCeilingLoweredWarning = {
  code: 'approval_ceiling_lowered'
  field: 'spec.approval.modeCeiling'
  message: string
}

/** control-api's warning for a more restricting policy while a fixed-mode channel is active (hostSpecValidation.ts). */
export type ApprovalPolicyRestrictedWarning = {
  code: 'approval_policy_restricted'
  field: 'spec.approval.defaultPolicy'
  message: string
}

/**
 * control-api's warning for `allowModeChange: false` newly set for Telegram,
 * Slack or Teams while a fixed-mode channel is active (hostSpecValidation.ts).
 */
export type ApprovalChannelCappedWarning = {
  code: 'approval_channel_capped'
  field: `spec.approval.channels.${FixedModeChannel}.allowModeChange`
  message: string
}

/**
 * control-api's warning for a capping change when its channel list failed, on
 * that change's field (hostSpecValidation.ts).
 */
export type ApprovalChannelsUncheckedWarning = {
  code: 'approval_channels_unchecked'
  field:
    | 'spec.approval.modeCeiling'
    | 'spec.approval.defaultPolicy'
    | ApprovalChannelCappedWarning['field']
  message: string
}

type ApprovalCappingWarning =
  | ApprovalCeilingLoweredWarning
  | ApprovalPolicyRestrictedWarning
  | ApprovalChannelCappedWarning
  | ApprovalChannelsUncheckedWarning

type Answer = { status: number; body: unknown }

type Route = { kind: 'host' | 'detail' | 'put'; name: string } | { kind: 'unmodelled' }

type Received = {
  method: string
  path: string
  route: Route
  body: unknown
  signal: AbortSignal | null | undefined
}

type Latch = { promise: Promise<void>; open: () => void }

type HoldState = {
  method: string
  path: string
  nth: number
  seen: number
  arrival: Latch
  apply: Latch
  delivery: Latch
  ending?: 'deliverNow' | 'dropResponse' | 'hang' | 'respondWith'
  injected?: Answer
}

type Client = { deliver(answer: Answer): void; fail(error: unknown): boolean }

// Control UI's proxy prefix for control-api (control-ui/lib/api.ts API_BASE).
const CONTROL_UI_PROXY_PREFIX = '/control-api'
// control-api's default Host namespace, named in its 404 (control-api/src/config.ts).
const HOSTS_NAMESPACE = 'mcp-host'
const HOST_ROUTE = /^\/api\/v1\/admin\/hosts\/([^/]+)(\/detail)?$/
// Resolves relative request URLs; nothing is ever sent to it.
const URL_BASE = 'http://control-ui.test'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A copy as it crosses the wire: JSON out, JSON in. */
function wireCopy<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T)
}

/** Equality of JSON values; object key order is ignored, array order is not. */
function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => sameJson(item, b[index]))
    )
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a)
    return (
      keys.length === Object.keys(b).length &&
      keys.every(key => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
    )
  }
  return a === b
}

function notModelled(what: string, cause?: unknown): Error {
  return new Error(`fakeControlApi: ${what} is not modelled`, { cause })
}

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

function latch(): Latch {
  let open!: () => void
  const promise = new Promise<void>(resolve => {
    open = resolve
  })
  return { promise, open }
}

/** The control-api path a URL names: its pathname without Control UI's proxy prefix. */
function controlApiPath(url: string): string {
  const { pathname } = new URL(url, URL_BASE)
  return pathname.startsWith(`${CONTROL_UI_PROXY_PREFIX}/`)
    ? pathname.slice(CONTROL_UI_PROXY_PREFIX.length)
    : pathname
}

function routeOf(method: string, path: string): Route {
  const match = HOST_ROUTE.exec(path)
  if (!match) return { kind: 'unmodelled' }
  const name = decodeURIComponent(match[1])
  if (method === 'GET') return { kind: match[2] ? 'detail' : 'host', name }
  if (method === 'PUT' && !match[2]) return { kind: 'put', name }
  return { kind: 'unmodelled' }
}

function readBody(raw: BodyInit | null | undefined): unknown {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw notModelled('a request body that is not a string')
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw notModelled('a request body that is not JSON', error)
  }
}

/**
 * Control UI's Host PUTs carry `spec` and at most `metadata.resourceVersion`
 * (control-ui/app/hosts/[name]/page.tsx). Other bodies would make control-api
 * act in ways the fake does not model, so they fail the test: without `spec`,
 * today's route skips Host validation and replaces the object with no spec
 * (resources.ts guards on `body.spec`), and `updateResource` acts on
 * `metadata.labels`, `annotations` and `uid`.
 */
function checkHostPutBody(body: unknown): void {
  if (!isRecord(body) || !isRecord(body.spec)) throw notModelled('a Host PUT without a spec object')
  const metadata = isRecord(body.metadata) ? body.metadata : {}
  for (const key of ['labels', 'annotations', 'uid']) {
    if (Object.hasOwn(metadata, key)) throw notModelled(`metadata.${key} on a Host PUT`)
  }
}

function receive(input: RequestInfo | URL, init: RequestInit): Received {
  const request = typeof input === 'object' && 'method' in input ? input : undefined
  const method = (init.method ?? request?.method ?? 'GET').toUpperCase()
  const path = controlApiPath(request ? request.url : String(input))
  const route = routeOf(method, path)
  const body = readBody(init.body)
  if (route.kind === 'put') checkHostPutBody(body)
  return { method, path, route, body, signal: init.signal ?? request?.signal }
}

/** The version a write carries, read as control-api does (`resourceVersion || undefined`). */
function sentVersion(body: unknown): string | undefined {
  const version =
    isRecord(body) && isRecord(body.metadata) ? body.metadata.resourceVersion : undefined
  return version ? String(version) : undefined
}

function conflict(reason: 'resource_changed' | 'approval_requires_version'): Answer {
  return { status: 409, body: { error: 'conflict', reason } }
}

function invalid(field: string, message: string): Answer {
  return { status: 422, body: { errors: [{ field, message }] } }
}

/**
 * control-api's 422 for an approval change strict field validation refused
 * (hostFieldValidation.ts `hostSchemaFieldsRejectedBody`), for paths that are
 * all under `spec.approval`. Pinned to it by
 * control-api/test/routes.hostPut.fakeContract.test.ts.
 */
function approvalFieldUnsupported(paths: string[]): Answer {
  return {
    status: 422,
    body: {
      error: 'approval_field_unsupported',
      fields: paths,
      errors: paths.map(field => ({
        field,
        message: `${field} is not in this cluster's Host schema`,
      })),
    },
  }
}

// The fake checks strict field validation before a write's version
// precondition, as control-api's capture of the apiserver records. A recapture
// that flips the order must stop the load, not switch the fake silently.
const CAPTURED_FIRST_CHECK = (
  JSON.parse(
    readFileSync(
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        '../../../control-api/test/fixtures/wire/host-strict-field-validation.v0.12.1.wire.json'
      ),
      'utf8'
    )
  ) as { ordering: { first: string } }
).ordering.first
if (CAPTURED_FIRST_CHECK !== 'strict') {
  throw new Error(
    `fakeControlApi: the capture's ordering.first is "${CAPTURED_FIRST_CHECK}", but the fake checks strict field validation first; rewrite the fake, then this guard`
  )
}

/** clerumErrorHandler's 4xx body for getResource's K8sNotFoundError. */
function hostNotFound(name: string): Answer {
  return {
    status: 404,
    body: {
      error: `hosts/${name} not found in namespace ${HOSTS_NAMESPACE}`,
      correlationId: randomUUID(),
    },
  }
}

/** hostSpecValidation.ts's `spec.model` check, the one Host validation modelled. */
function hostSpecIssue(spec: Record<string, unknown>): Answer | null {
  const model = spec.model
  if (!isRecord(model) || !Object.hasOwn(model, 'name')) return null
  const name = typeof model.name === 'string' ? model.name.trim() : ''
  if (!name) return invalid('spec.model.name', 'spec.model.name must be a non-empty string')
  const provider = typeof model.provider === 'string' ? model.provider.trim() : ''
  if (!provider) {
    return invalid(
      'spec.model.provider',
      'spec.model.provider is required when spec.model.name is set'
    )
  }
  return null
}

/** The `(provider, model)` pairs a Host spec references (control-api hostModelReferences.ts). */
function modelReferences(spec: Record<string, unknown>): Set<string> {
  const pairs = new Set<string>()
  const add = (provider: unknown, model: unknown) => {
    const p = typeof provider === 'string' ? provider.trim() : ''
    const m = typeof model === 'string' ? model.trim() : ''
    if (p && m) pairs.add(JSON.stringify([p, m]))
  }
  if (isRecord(spec.model)) add(spec.model.provider, spec.model.name)
  for (const entry of Array.isArray(spec.allowedModels) ? spec.allowedModels : []) {
    if (isRecord(entry)) add(entry.provider, entry.model)
  }
  const policy = isRecord(spec.llmPolicy) ? spec.llmPolicy : {}
  for (const entry of Array.isArray(policy.fallbacks) ? policy.fallbacks : []) {
    if (isRecord(entry)) add(entry.provider, entry.model)
  }
  return pairs
}

/**
 * hostSpecValidation.ts `maybeWarnStale` for `spec.model`: a warning when it
 * names a stale model the stored spec does not reference yet.
 */
function staleModelWarnings(
  spec: Record<string, unknown>,
  stored: Record<string, unknown>,
  staleModels: ReadonlyArray<{ provider: string; model: string }>
): StaleModelWarning[] {
  if (!isRecord(spec.model)) return []
  const provider = typeof spec.model.provider === 'string' ? spec.model.provider.trim() : ''
  const model = typeof spec.model.name === 'string' ? spec.model.name.trim() : ''
  const stale = staleModels.some(entry => entry.provider === provider && entry.model === model)
  if (!stale || modelReferences(stored).has(JSON.stringify([provider, model]))) return []
  return [{ code: 'stale_model_assigned', provider, model, field: 'spec.model.name' }]
}

// hostSpecValidation.ts's capping check, with its messages.
const ACTIVE_FIXED_MODE_CHANNEL_SUFFIX =
  'while a Telegram, Slack or Teams channel is active for this Host'
const FIXED_MODE_CHANNEL_KEYS = ['telegram', 'slack', 'teams'] as const
type FixedModeChannel = (typeof FIXED_MODE_CHANNEL_KEYS)[number]
const FIXED_MODE_CHANNEL_NAMES: Record<FixedModeChannel, string> = {
  telegram: 'Telegram',
  slack: 'Slack',
  teams: 'Teams',
}
const CEILING_LOWERED_WARNING: ApprovalCeilingLoweredWarning = {
  code: 'approval_ceiling_lowered',
  field: 'spec.approval.modeCeiling',
  message: `spec.approval.modeCeiling is lowered ${ACTIVE_FIXED_MODE_CHANNEL_SUFFIX}: the Telegram, Slack and Teams sessions of this Host will get approval cards again`,
}
const CHANNELS_UNCHECKED_WARNING: ApprovalChannelsUncheckedWarning = {
  code: 'approval_channels_unchecked',
  field: 'spec.approval.modeCeiling',
  message:
    'spec.approval.modeCeiling is lowered, and control-api could not check whether a Telegram, Slack or Teams channel is active for this Host: if one is, its sessions will get approval cards again',
}
const POLICY_RESTRICTED_WARNING: ApprovalPolicyRestrictedWarning = {
  code: 'approval_policy_restricted',
  field: 'spec.approval.defaultPolicy',
  message: `spec.approval.defaultPolicy limits who runs above Manual ${ACTIVE_FIXED_MODE_CHANNEL_SUFFIX}: the Telegram, Slack and Teams sessions of owners it does not allow will get approval cards again`,
}
const POLICY_UNCHECKED_WARNING: ApprovalChannelsUncheckedWarning = {
  code: 'approval_channels_unchecked',
  field: 'spec.approval.defaultPolicy',
  message:
    'spec.approval.defaultPolicy limits who runs above Manual, and control-api could not check whether a Telegram, Slack or Teams channel is active for this Host: if one is, the sessions of owners it does not allow will get approval cards again',
}

function channelCappedWarning(channel: FixedModeChannel): ApprovalChannelCappedWarning {
  const field = `spec.approval.channels.${channel}.allowModeChange` as const
  return {
    code: 'approval_channel_capped',
    field,
    message: `${field} is false ${ACTIVE_FIXED_MODE_CHANNEL_SUFFIX}: the ${FIXED_MODE_CHANNEL_NAMES[channel]} sessions of this Host will get approval cards again`,
  }
}

function channelUncheckedWarning(channel: FixedModeChannel): ApprovalChannelsUncheckedWarning {
  const field = `spec.approval.channels.${channel}.allowModeChange` as const
  return {
    code: 'approval_channels_unchecked',
    field,
    message: `${field} is false, and control-api could not check whether a Telegram, Slack or Teams channel is active for this Host: if one is, its ${FIXED_MODE_CHANNEL_NAMES[channel]} sessions will get approval cards again`,
  }
}

function approvalBlockOf(spec: Record<string, unknown> | undefined) {
  const approval = spec?.approval
  return isRecord(approval) ? approval : undefined
}

/** Unset is allow_all (Telegram, Slack and Teams read it so); any other non-mode value is manual. */
function ceilingRank(approval: Record<string, unknown> | undefined): number {
  const ceiling = approval?.modeCeiling === undefined ? 'allow_all' : approval.modeCeiling
  return ceiling === 'allow_all' ? 2 : ceiling === 'auto' ? 1 : 0
}

/** Unset and channel_users 0, designated_approvers 1, cli_only or any other value 2. */
function approverPolicyRank(approval: Record<string, unknown> | undefined): number {
  const policy = approval?.defaultPolicy
  if (policy === undefined || policy === null || policy === '' || policy === 'channel_users') {
    return 0
  }
  return policy === 'designated_approvers' ? 1 : 2
}

/** `allowModeChange: false`, or a present `channels` or entry that is not an object. */
function channelSwitchOff(
  approval: Record<string, unknown> | undefined,
  channel: FixedModeChannel
): boolean {
  const channels = approval?.channels
  if (channels === undefined) return false
  if (!isRecord(channels)) return true
  const entry = channels[channel]
  if (entry === undefined) return false
  if (!isRecord(entry)) return true
  return entry.allowModeChange === false
}

/**
 * hostSpecValidation.ts `hostApprovalCappingWarnings` for a Host with an active
 * Telegram, Slack or Teams channel (`listFails` false), or one whose channel
 * list fails (`listFails` true): one warning per change for the worse, in the
 * order ceiling, policy, Telegram, Slack, Teams. The write is stored either way.
 */
function approvalCappingWarnings(
  incomingSpec: Record<string, unknown>,
  storedSpec: Record<string, unknown>,
  listFails: boolean
): ApprovalCappingWarning[] {
  const incoming = approvalBlockOf(incomingSpec)
  const stored = approvalBlockOf(storedSpec)
  const warnings: ApprovalCappingWarning[] = []
  if (ceilingRank(incoming) < ceilingRank(stored)) {
    warnings.push(listFails ? { ...CHANNELS_UNCHECKED_WARNING } : { ...CEILING_LOWERED_WARNING })
  }
  if (approverPolicyRank(incoming) > approverPolicyRank(stored)) {
    warnings.push(listFails ? { ...POLICY_UNCHECKED_WARNING } : { ...POLICY_RESTRICTED_WARNING })
  }
  for (const channel of FIXED_MODE_CHANNEL_KEYS) {
    if (channelSwitchOff(incoming, channel) && !channelSwitchOff(stored, channel)) {
      warnings.push(listFails ? channelUncheckedWarning(channel) : channelCappedWarning(channel))
    }
  }
  return warnings
}

function toResponse(answer: Answer): Response {
  return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
    status: answer.status,
    statusText: STATUS_CODES[answer.status] ?? '',
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

export function createFakeControlApi(options: FakeControlApiOptions): FakeControlApi {
  const schema = loadHostCrdApprovalSchema(options.crd)
  const log: FakeLogEntry[] = []
  const waitingHolds = new Set<HoldState>()
  const hosts = new Map<string, HostObject>()
  // Versions are opaque counter values, started above every numeric seed
  // version so that none repeats.
  let lastVersion = Math.max(
    0,
    ...Object.values(options.hosts)
      .map(host => Number(host.metadata.resourceVersion))
      .filter(Number.isSafeInteger)
  )
  const nextVersion = () => String((lastVersion += 1))
  for (const [name, seed] of Object.entries(options.hosts)) {
    const host = wireCopy(seed)
    if (!host.metadata.resourceVersion) host.metadata.resourceVersion = nextVersion()
    // The apiserver stamps generation 1 on a created object; a seed that lacks it
    // is read with 1, so a generation compare never meets `undefined`.
    host.metadata.generation ??= 1
    hosts.set(name, host)
  }

  function requireHost(name: string): HostObject {
    const host = hosts.get(name)
    if (!host) throw new Error(`fakeControlApi: no Host named ${name}`)
    return host
  }

  /** A new version for the stored Host; nothing else changes. */
  function moveVersion(name: string): void {
    const next = wireCopy(requireHost(name))
    next.metadata.resourceVersion = nextVersion()
    hosts.set(name, next)
  }

  /** An accepted write as the apiserver stores it: approval pruned and defaulted, a new version, a new generation on a spec change. */
  function storeSpec(name: string, current: HostObject, spec: Record<string, unknown>): HostObject {
    const next = wireCopy(current)
    next.spec = wireCopy(spec)
    if (isRecord(next.spec.approval)) {
      next.spec.approval = defaultApprovalBlock(
        pruneApprovalBlock(next.spec.approval, schema),
        schema
      )
    }
    // Only a spec change moves generation, as on the apiserver; a status write
    // (`moveVersion`) and a write that leaves the spec as it is move the version only.
    if (!sameJson(next.spec, current.spec))
      next.metadata.generation = (current.metadata.generation ?? 1) + 1
    next.metadata.resourceVersion = nextVersion()
    hosts.set(name, next)
    return next
  }

  /** The Host PUT at its apply point, checked in the order of the real route. */
  function applyHostPut(name: string, body: { spec: Record<string, unknown> }): Answer {
    const issue = hostSpecIssue(body.spec)
    if (issue) return issue
    const current = hosts.get(name)
    if (!current) return hostNotFound(name)
    // The capping check compares with the stored spec.
    const listFails = options.failedChannelLists?.includes(name) ?? false
    const cappingWarnings =
      listFails || options.activeFixedModeChannels?.includes(name)
        ? approvalCappingWarnings(body.spec, current.spec, listFails)
        : []
    const version = sentVersion(body)
    const approvalChanged = !sameJson(body.spec.approval, current.spec.approval)
    // control-api's own version rule, before the write reaches the apiserver.
    if (version === undefined && options.versionRule && approvalChanged) {
      return conflict('approval_requires_version')
    }
    // Sent with strict field validation: the apiserver refuses a field the CRD lacks.
    const undeclared =
      approvalChanged && !options.ignoresStrictFieldValidation && isRecord(body.spec.approval)
        ? undeclaredApprovalPaths(body.spec.approval, schema)
        : []
    if (undeclared.length > 0) return approvalFieldUnsupported(undeclared)
    if (version !== undefined && version !== current.metadata.resourceVersion) {
      return conflict('resource_changed')
    }
    const warnings: Array<StaleModelWarning | ApprovalCappingWarning> = [
      ...staleModelWarnings(body.spec, current.spec, options.staleModels ?? []),
      ...cappingWarnings,
    ]
    const stored = wireCopy(storeSpec(name, current, body.spec))
    // control-api answers with the replace's own response. A replace that left
    // the stored spec as it was kept `metadata.generation`, so before answering,
    // reconcileAdministrativeIntentGeneration (resourceService.ts) patches the
    // intent annotation down to that generation, which moves the version again:
    // the answer carries a version the store has already left. Pinned by
    // control-api/test/routes.hostPut.fakeContract.test.ts.
    if (sameJson(stored.spec, current.spec)) moveVersion(name)
    return { status: 200, body: warnings.length > 0 ? { ...stored, warnings } : stored }
  }

  function unmodelled(path: string): Answer {
    const recorded = options.defaults?.[path]
    if (recorded) return { status: recorded.status, body: wireCopy(recorded.body) }
    return { status: 404, body: { error: 'Not Found' } }
  }

  function answerRead({ route, path }: Received): Answer {
    if (route.kind === 'unmodelled') return unmodelled(path)
    const host = hosts.get(route.name)
    if (!host) return hostNotFound(route.name)
    if (route.kind === 'host') return { status: 200, body: wireCopy(host) }
    return {
      status: 200,
      body: {
        host: wireCopy(host),
        contexts: [],
        secrets: [],
        users: [],
        teams: [],
        agentUsers: [],
        agentTeams: [],
      },
    }
  }

  function answerWrite({ route, path, body }: Received): Answer {
    if (route.kind === 'put')
      return applyHostPut(route.name, body as { spec: Record<string, unknown> })
    return unmodelled(path)
  }

  function claimHold(method: string, path: string): HoldState | undefined {
    let claimed: HoldState | undefined
    for (const hold of waitingHolds) {
      if (hold.method !== method || hold.path !== path) continue
      hold.seen += 1
      if (hold.seen < hold.nth) continue
      if (claimed) throw new Error(`fakeControlApi: two holds matched one ${method} ${path}`)
      claimed = hold
    }
    if (claimed) waitingHolds.delete(claimed)
    return claimed
  }

  const reach = (point: FakePoint, entry: FakeLogEntry) => options.schedule?.(point, entry)

  async function applyPoint(entry: FakeLogEntry, request: Received, hold?: HoldState) {
    await hold?.apply.promise
    await reach('apply', entry)
    if (entry.kind === 'read') return
    const answer = answerWrite(request)
    entry.applied = answer.status >= 200 && answer.status < 300
    if (!hold?.injected) entry.response = answer
  }

  async function serve(entry: FakeLogEntry, request: Received, client: Client, hold?: HoldState) {
    await reach('arrival', entry)
    if (entry.kind === 'read') entry.response = answerRead(request)
    entry.arrived = true
    hold?.arrival.open()
    const applying = applyPoint(entry, request, hold)
    await hold?.delivery.promise
    // A delivery follows the apply, except an answer given to respondWith.
    if (!hold?.injected) await applying
    await reach('delivery', entry)
    if (hold?.ending === 'dropResponse') {
      client.fail(new TypeError('Failed to fetch'))
    } else {
      if (hold?.injected) entry.response = hold.injected
      client.deliver(entry.response)
    }
    await applying
  }

  function respond(entry: FakeLogEntry, request: Received, hold?: HoldState): Promise<Response> {
    return new Promise<Response>((resolve, reject) => {
      const { signal } = request
      let settled = false
      const settle = (): boolean => {
        if (settled) return false
        settled = true
        signal?.removeEventListener('abort', onAbort)
        return true
      }
      // The client gives up; control-api still finishes what it received.
      const onAbort = () => {
        if (settle()) reject(abortError())
      }
      signal?.addEventListener('abort', onAbort)
      const client: Client = {
        deliver(answer) {
          // Built first, so an answer no Response can carry rejects this fetch.
          const response = toResponse(answer)
          if (!settle()) return
          entry.delivered = true
          resolve(response)
        },
        fail(error) {
          if (!settle()) return false
          reject(error)
          return true
        },
      }
      void serve(entry, request, client, hold).catch((error: unknown) => {
        // Nothing awaits this request any more (aborted, dropped or answered):
        // rethrow so that the test run reports the failure.
        if (!client.fail(error)) throw error
      })
    })
  }

  return {
    log,
    async fetch(input, init = {}) {
      const request = receive(input, init)
      // A signal aborted before the call sends nothing.
      if (request.signal?.aborted) throw abortError()
      const hold = claimHold(request.method, request.path)
      const kind = request.method === 'GET' ? 'read' : 'write'
      const versionSent = kind === 'write' ? sentVersion(request.body) : undefined
      const entry: FakeLogEntry = {
        seq: log.length + 1,
        kind,
        path: request.path,
        method: request.method,
        ...(versionSent === undefined ? {} : { versionSent }),
        ...(request.body === undefined ? {} : { body: wireCopy(request.body) }),
        arrived: false,
        applied: false,
        delivered: false,
      }
      log.push(entry)
      return respond(entry, request, hold)
    },
    bumpVersion(name) {
      moveVersion(name)
    },
    writeExternal(name, mutate) {
      const current = requireHost(name)
      const spec = wireCopy(current.spec)
      mutate(spec)
      storeSpec(name, current, spec)
    },
    hold(match) {
      const state: HoldState = {
        method: match.method.toUpperCase(),
        path: controlApiPath(match.path),
        nth: match.nth ?? 1,
        seen: 0,
        arrival: latch(),
        apply: latch(),
        delivery: latch(),
      }
      waitingHolds.add(state)
      const end = (action: NonNullable<HoldState['ending']>) => {
        if (state.ending) {
          throw new Error(`fakeControlApi: ${action} after ${state.ending} on the same hold`)
        }
        state.ending = action
      }
      return {
        arrived: state.arrival.promise,
        applyNow: () => state.apply.open(),
        deliverNow: () => {
          end('deliverNow')
          state.apply.open()
          state.delivery.open()
        },
        dropResponse: () => {
          end('dropResponse')
          state.apply.open()
          state.delivery.open()
        },
        hang: () => end('hang'),
        respondWith: (status, body) => {
          end('respondWith')
          state.injected = { status, body: wireCopy(body) }
          state.delivery.open()
        },
      }
    },
    stored: name => wireCopy(requireHost(name)),
  }
}

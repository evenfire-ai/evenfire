/**
 * control-api's real Host routes over an in-memory apiserver, for route tests
 * that need the real `ResourceService` (administrative intents, the post-write
 * generation patch, the replace preconditions) without a cluster or Postgres.
 *
 * `buildHostRouteHarness` returns an Express app wired like `src/app.ts` for an
 * authenticated operator: the JSON parser, the correlation-id middleware, an
 * administrative request context on every `/api/v1/admin` request (`app.ts`
 * `runWithAdministrativeRequestContext`), the hosts overview router (`/detail`)
 * mounted before the resources router (Host GET, POST and PUT), the `/admin`
 * catch-all 404 and `clerumErrorHandler`. Behind the routes:
 *
 * - the real `ResourceService` over a stub `customApi`, the in-memory apiserver
 *   described below. The gateway the routers get (`gateway`) is that service,
 *   `mutateResource` included, plus Secret reads with no Secrets: `listSecrets`
 *   answers none and `getSecret` 404s;
 * - a stub administrative-operation service, set with
 *   `setAdministrativeOperationService`, which gives every Host write an intent
 *   with a deterministic operation id and records each call;
 * - Postgres: `pool.connect` and `pool.query` are spied, as
 *   ./accessTransactionTripwire.ts does, so the real `withTransaction`, advisory
 *   locks and idle bound run over a fake client. It answers the two
 *   `llm_allowed_models` reads of the Host model checks from `allowedModels`,
 *   the directory reads of `/detail` with no rows, and the transaction's own
 *   statements, including the carrier liveness `SELECT 1`, with no rows. Any
 *   other statement throws, so a route that starts reading another table fails
 *   loudly instead of reading an empty one.
 *
 * No `vi.mock` is needed in the test file. Call `dispose()` after each test: it
 * restores the Postgres spies and clears the administrative-operation service.
 *
 * The in-memory apiserver models what these routes depend on:
 * - a replace must carry the stored `resourceVersion`, and the stored uid when
 *   it names one; otherwise 409. A merge patch is checked the same way when it
 *   carries a `resourceVersion`;
 * - a write that changes the object issues a new `resourceVersion` (one counter
 *   for the whole store, as etcd's revision); a write that changes nothing keeps
 *   the object and its version;
 * - `metadata.generation` moves only when the spec changes: the Host CRD has a
 *   status subresource (charts/clerum-crds/crds/host.yaml);
 * - a replace or patch keeps `status`, `uid`, `creationTimestamp` and
 *   `managedFields`;
 * - `patchNamespacedCustomObject` is a JSON merge patch (RFC 7386), the strategy
 *   of `reconcileAdministrativeIntentGeneration`;
 * - on every create, replace and patch it accepts, a Host's `spec.approval` is pruned and
 *   defaulted with the Host CRD fixture (control-ui/test/fixtures/hostCrdApproval.ts),
 *   the same model the fake control-api uses. Seeds are stored as given;
 * - a Host create or replace sent with `fieldValidation: 'Strict'` that holds a
 *   field the CRD does not declare is refused with the 400 Task 1 captured
 *   (test/fixtures/wire/host-strict-field-validation.v0.12.1.wire.json,
 *   `strictFieldValidationRejection`), and nothing is stored. The undeclared
 *   fields are the fixture's `undeclaredApprovalPaths` and the top-level `spec`
 *   keys the current charts/clerum-crds/crds/host.yaml does not declare; with
 *   `crd: 'v0.12.1'`, also the keys the current CRD added after v0.12.1
 *   (`subAgents`). The strict check comes before the
 *   stored-state checks (not found, already exists, the version and uid
 *   preconditions), as the capture's `ordering.first` says; loading this
 *   module throws if a recapture says otherwise. Without the option
 *   such a field is pruned, as above;
 * - errors are `@kubernetes/client-node` `ApiException`s carrying a metav1
 *   Status body, as the real client throws them. `failNextRead` makes the next
 *   object read throw a given error instead, for a failure the routes do not
 *   expect. `failNextReplace` and `failNextCreate` do the same for the next
 *   replace or create, after its body is recorded, for an apiserver refusal this model has no rule for
 *   (an RBAC 403, for example). `failLists` makes every list of one plural
 *   throw a given error until it is called again without one;
 * - `listCalls` records every list, a failed one included; `createBodies` and
 *   `replaceBodies` record every create and replace body with its
 *   `fieldValidation`, a refused one included.
 * There is no delete.
 *
 * `seedConfirmedTelegramChannel` stores an active Telegram channel for a Host
 * through control-api's own producers.
 */
import { type MockInstance, vi } from 'vitest'
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { ApiException } from '@kubernetes/client-node'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import request from 'supertest'
import { parse } from 'yaml'
import {
  type HostCrdApprovalVersion,
  defaultApprovalBlock,
  loadHostCrdApprovalSchema,
  pruneApprovalBlock,
  undeclaredApprovalPaths,
} from '../../../control-ui/test/fixtures/hostCrdApproval'
import { config } from '../../src/config.js'
import { pool } from '../../src/db.js'
import { clerumErrorHandler } from '../../src/http/errorHandler.js'
import { correlationIdMiddleware } from '../../src/middleware/correlationId.js'
import { createAdminHostsOverviewRouter } from '../../src/routes/admin/hostsOverview.js'
import { createAdminResourcesRouter } from '../../src/routes/admin/resources.js'
import {
  ResourceService,
  setAdministrativeOperationService,
} from '../../src/services/resourceService.js'
import { runWithAdministrativeRequestContext } from '../../src/services/tracing/adminOperationContext.js'
import type {
  ControlApiAdministrativeOperationService,
  HostAdministrativeAction,
  HostAdministrativeIntent,
  HostAdministrativeOutcome,
} from '../../src/services/tracing/adminOperationService.js'
import { addTelegramTargetAssociation } from '../../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import { CLERUM_GROUP, CLERUM_VERSION, type ClerumResourceType } from '../../src/types.js'
import { withPersonHoldingAgent } from './personWithAgent.js'

/** An object as the apiserver stores it. */
export type HarnessObject = {
  apiVersion?: string
  kind?: string
  metadata: {
    name: string
    namespace?: string
    uid?: string
    resourceVersion?: string
    generation?: number
    creationTimestamp?: string
    labels?: Record<string, string>
    annotations?: Record<string, string>
    managedFields?: unknown[]
    [key: string]: unknown
  }
  spec?: Record<string, unknown>
  status?: unknown
  [key: string]: unknown
}

/** One `llm_allowed_models` row, as the Host model checks read it. */
export type HarnessAllowedModel = {
  provider: string
  model: string
  enabled: boolean
  stale: boolean
}

/**
 * A body the routes sent to the apiserver. `fieldValidation` is present exactly
 * when the call carried that key, so a key sent as `undefined` shows.
 */
export type HarnessWrite = {
  plural: string
  namespace: string
  name: string
  body: HarnessObject
  fieldValidation?: string
}

export type PersistHostIntentInput = {
  action: HostAdministrativeAction
  namespace: string
  name: string
  operatorSub: string
  requestId: string | null
}

/** One call to the stub administrative-operation service, in call order. */
export type AdministrativeOperationCall =
  | { method: 'persistHostIntent'; input: PersistHostIntentInput; intent: HostAdministrativeIntent }
  | {
      method: 'persistHostOutcome'
      intent: HostAdministrativeIntent
      outcome: HostAdministrativeOutcome
      reasonCode: string
    }

export type HostRouteHarnessOptions = {
  /** The Host CRD whose approval schema the apiserver prunes and defaults with. Default `current`. */
  crd?: HostCrdApprovalVersion
  /** The `llm_allowed_models` rows. Default none, so every model is refused. */
  allowedModels?: HarnessAllowedModel[]
  /** The authenticated operator of every request. */
  operatorSub?: string
}

export interface HarnessStore {
  /**
   * Stores an object as given, in its plural's namespace unless it names one,
   * and fills the server fields it lacks (uid, creationTimestamp, generation 1,
   * a new resourceVersion). Returns a copy of the stored object.
   */
  seed(plural: ClerumResourceType, object: HarnessObject): HarnessObject
  /**
   * A write to the stored object's status subresource: moves the resourceVersion
   * and keeps `metadata.generation`, as the apiserver does. Returns a copy of
   * the stored object; throws when none is stored.
   */
  writeStatus(plural: ClerumResourceType, name: string, status: unknown): HarnessObject
  /** A copy of the stored object, or undefined. */
  get(plural: ClerumResourceType, name: string, namespace?: string): HarnessObject | undefined
}

export interface HostRouteHarness {
  app: Express
  store: HarnessStore
  /** The gateway the routers get: see the module comment. */
  gateway: Pick<
    ResourceService,
    'getResource' | 'listResource' | 'createResource' | 'updateResource' | 'mutateResource'
  > & {
    listSecrets(): Promise<unknown[]>
    getSecret(name: string): Promise<never>
  }
  /** Every create body, in order, including refused ones. */
  createBodies: HarnessWrite[]
  /** Every replace body, in order, including refused ones. */
  replaceBodies: HarnessWrite[]
  /** Every merge-patch body, in order, including refused ones. */
  patchBodies: HarnessWrite[]
  adminOperations: AdministrativeOperationCall[]
  /**
   * One entry per apiserver list (`listNamespacedCustomObject`), in order,
   * recorded before `failLists` is applied, so a list that throws is counted.
   */
  listCalls: Array<{ plural: string; namespace: string }>
  /** Makes the apiserver's next object read (`getNamespacedCustomObject`) throw `error`. */
  failNextRead(error: Error): void
  /**
   * Makes the apiserver's next replace (`replaceNamespacedCustomObject`) throw
   * `error` after recording its body in `replaceBodies`; nothing is stored.
   */
  failNextReplace(error: Error): void
  /**
   * Makes the apiserver's next create (`createNamespacedCustomObject`) throw
   * `error` after recording its body in `createBodies`; nothing is stored.
   */
  failNextCreate(error: Error): void
  /**
   * Makes every apiserver list (`listNamespacedCustomObject`) of `plural` throw
   * `error`, until called again for `plural` without one.
   */
  failLists(plural: ClerumResourceType, error?: Error): void
  /** Restores the Postgres spies and clears the administrative-operation service. */
  dispose(): void
}

// The namespace map K8sGateway gives its ResourceService (src/k8s.ts).
const RESOURCE_NAMESPACES: Partial<Record<ClerumResourceType, string>> = {
  hosts: config.hostsNamespace,
  contexts: config.contextsNamespace,
  communicationchannels: config.communicationChannelsNamespace,
  mcpservers: config.mcpServersNamespace,
  llmhooks: config.llmHooksNamespace,
  workflowrecipes: config.sandboxNamespace,
  workflowrecipepolicies: config.sandboxNamespace,
  sharedfilesystems: config.sharedFilesystemsNamespace,
}

const DEFAULT_OPERATOR_SUB = 'host-route-harness-operator'
const CREATION_TIMESTAMP = '2026-11-01T00:00:00Z'
const EMPTY_RESULT = Object.freeze({ rows: [], rowCount: 0 })

// The two statements of src/services/llmAllowedModels.ts the Host model checks
// run, whitespace collapsed.
const IS_MODEL_ALLOWED_SQL =
  'SELECT 1 FROM llm_allowed_models WHERE provider = $1 AND model = $2 AND enabled LIMIT 1'
const MODEL_ALLOWLIST_STATE_SQL =
  'SELECT enabled, stale FROM llm_allowed_models WHERE provider = $1 AND model = $2 LIMIT 1'
// The directory reads of the /detail bundle (src/services/directory).
const DIRECTORY_READ = /\bFROM (?:users|teams|user_agents|team_agents)\b/

type QueryResult = { rows: unknown[]; rowCount: number }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A JSON copy: what crosses the apiserver's wire. */
function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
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

/** RFC 7386: a `null` deletes, an object merges, anything else replaces. */
function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isRecord(patch)) return patch
  const merged: Record<string, unknown> = isRecord(target) ? { ...target } : {}
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete merged[key]
    else merged[key] = mergePatch(merged[key], value)
  }
  return merged
}

function deterministicId(variant: string, n: number): string {
  return `00000000-0000-4000-${variant}-${String(n).padStart(12, '0')}`
}

/** An apiserver refusal as `@kubernetes/client-node` throws it: an ApiException carrying a metav1 Status. */
export function kubernetesStatus(
  code: number,
  reason: string,
  message: string
): ApiException<unknown> {
  return new ApiException(
    code,
    message,
    { kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Failure', message, reason, code },
    {}
  )
}

// The apiserver's strict field validation refusals, captured on a v0.12.1 Host CRD.
const STRICT_CAPTURE = JSON.parse(
  readFileSync(
    new URL('../fixtures/wire/host-strict-field-validation.v0.12.1.wire.json', import.meta.url),
    'utf8'
  )
) as { ordering: { first: string } }
// The model below checks strict field validation before the stored-state
// checks, as the capture shows. A recapture that flips the order must stop
// here, not switch the model silently.
if (STRICT_CAPTURE.ordering.first !== 'strict') {
  throw new Error(
    `hostRouteHarness: the capture's ordering.first is "${STRICT_CAPTURE.ordering.first}", but this model checks strict field validation first; rewrite the model, then this guard`
  )
}

type CrdDocument = {
  spec: {
    versions: Array<{
      schema: { openAPIV3Schema: { properties: { spec: { properties: Record<string, unknown> } } } }
    }>
  }
}
const HOST_CRD = parse(
  readFileSync(new URL('../../../charts/clerum-crds/crds/host.yaml', import.meta.url), 'utf8')
) as CrdDocument
/** The top-level `spec` keys the current Host CRD declares. */
const DECLARED_HOST_SPEC_KEYS: ReadonlySet<string> = new Set(
  Object.keys(HOST_CRD.spec.versions[0].schema.openAPIV3Schema.properties.spec.properties)
)
/** The top-level `spec` keys the current Host CRD added after v0.12.1, which v0.12.1 does not declare. */
const HOST_SPEC_KEYS_ADDED_AFTER_V0_12_1: ReadonlySet<string> = new Set(['subAgents'])

function declaresHostSpecKey(crd: HostCrdApprovalVersion, key: string): boolean {
  if (crd === 'v0.12.1' && HOST_SPEC_KEYS_ADDED_AFTER_V0_12_1.has(key)) return false
  return DECLARED_HOST_SPEC_KEYS.has(key)
}

/**
 * The apiserver's refusal of a Host write sent with `fieldValidation: 'Strict'`
 * that holds fields its CRD does not declare, as `@kubernetes/client-node`
 * throws it: built like Task 1's capture, with code 400 and the Status as a
 * JSON string body (the client declares no 400 for these calls, so it keeps the
 * raw text). The message names the paths it is given, sorted byte-wise. Nothing
 * deduplicates them: the capture has no case that repeats a path, and callers
 * pass distinct ones.
 */
export function strictFieldValidationRejection(paths: readonly string[]): ApiException<unknown> {
  const fields = [...paths]
    .sort()
    .map(path => `unknown field "${path}"`)
    .join(', ')
  const message = `Host in version "${CLERUM_VERSION}" cannot be handled as a Host: strict decoding error: ${fields}`
  const body = `${JSON.stringify({
    kind: 'Status',
    apiVersion: 'v1',
    metadata: {},
    status: 'Failure',
    message,
    reason: 'BadRequest',
    code: 400,
  })}\n`
  return new ApiException(400, 'Unknown API Status Code!', body, {})
}

function createApiserver(crd: HostCrdApprovalVersion) {
  const schema = loadHostCrdApprovalSchema(crd)
  const objects = new Map<string, HarnessObject>()
  const createBodies: HarnessWrite[] = []
  const replaceBodies: HarnessWrite[] = []
  const patchBodies: HarnessWrite[] = []
  const listCalls: Array<{ plural: string; namespace: string }> = []
  let revision = 0
  let uids = 0
  let readFailure: Error | undefined
  let replaceFailure: Error | undefined
  let createFailure: Error | undefined
  const listFailures = new Map<string, Error>()
  const nextVersion = () => String((revision += 1))
  const keyOf = (namespace: string, plural: string, name: string) =>
    `${namespace}/${plural}/${name}`
  const notFound = (plural: string, name: string) =>
    kubernetesStatus(404, 'NotFound', `${plural}.${CLERUM_GROUP} "${name}" not found`)
  const conflict = (plural: string, name: string, why: string) =>
    kubernetesStatus(
      409,
      'Conflict',
      `Operation cannot be fulfilled on ${plural}.${CLERUM_GROUP} "${name}": ${why}`
    )

  /**
   * Strict field validation of a Host write: throws the captured refusal when
   * the write was sent with `Strict` and holds a field the CRD does not declare.
   */
  function rejectUndeclared(plural: string, object: HarnessObject, fieldValidation?: string): void {
    if (plural !== 'hosts' || fieldValidation !== 'Strict' || !isRecord(object.spec)) return
    const paths = [
      ...(isRecord(object.spec.approval)
        ? undeclaredApprovalPaths(object.spec.approval, schema)
        : []),
      ...Object.keys(object.spec)
        .filter(key => !declaresHostSpecKey(crd, key))
        .map(key => `spec.${key}`),
    ]
    if (paths.length > 0) throw strictFieldValidationRejection(paths)
  }

  /** The apiserver's decode of a Host write: `spec.approval` pruned and defaulted. */
  function admit(plural: string, object: HarnessObject): HarnessObject {
    if (plural !== 'hosts' || !isRecord(object.spec) || !isRecord(object.spec.approval)) {
      return object
    }
    const approval = defaultApprovalBlock(pruneApprovalBlock(object.spec.approval, schema), schema)
    return { ...object, spec: { ...object.spec, approval } }
  }

  function requireCurrent(namespace: string, plural: string, name: string): HarnessObject {
    const current = objects.get(keyOf(namespace, plural, name))
    if (!current) throw notFound(plural, name)
    return current
  }

  /** The server fields of an update, then the write, unless nothing changed. */
  function update(
    namespace: string,
    plural: string,
    current: HarnessObject,
    admitted: HarnessObject
  ): HarnessObject {
    const generation = current.metadata.generation ?? 1
    const next = copy({
      ...admitted,
      metadata: {
        ...admitted.metadata,
        uid: current.metadata.uid,
        creationTimestamp: current.metadata.creationTimestamp,
        generation: sameJson(admitted.spec, current.spec) ? generation : generation + 1,
        managedFields: current.metadata.managedFields,
        resourceVersion: current.metadata.resourceVersion,
      },
      // The main endpoint never writes status (status subresource).
      status: current.status,
    })
    if (sameJson(next, current)) return copy(current)
    next.metadata.resourceVersion = nextVersion()
    objects.set(keyOf(namespace, plural, current.metadata.name), next)
    return copy(next)
  }

  type Target = { namespace: string; plural: string; name: string }
  type WriteOptions = { body: HarnessObject; fieldValidation?: string }

  function sentWrite(params: Target & WriteOptions): HarnessWrite {
    return {
      plural: params.plural,
      namespace: params.namespace,
      name: params.name,
      body: copy(params.body),
      ...(Object.hasOwn(params, 'fieldValidation')
        ? { fieldValidation: params.fieldValidation }
        : {}),
    }
  }

  const customApi = {
    async getNamespacedCustomObject({ namespace, plural, name }: Target) {
      if (readFailure) {
        const failure = readFailure
        readFailure = undefined
        throw failure
      }
      return copy(requireCurrent(namespace, plural, name))
    },
    async listNamespacedCustomObject({ namespace, plural }: Omit<Target, 'name'>) {
      listCalls.push({ plural, namespace })
      const listFailure = listFailures.get(plural)
      if (listFailure) throw listFailure
      const prefix = keyOf(namespace, plural, '')
      return {
        apiVersion: `${CLERUM_GROUP}/${CLERUM_VERSION}`,
        kind: 'List',
        metadata: { resourceVersion: String(revision) },
        items: [...objects.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([, object]) => copy(object)),
      }
    },
    async createNamespacedCustomObject(params: Omit<Target, 'name'> & WriteOptions) {
      const { namespace, plural, body, fieldValidation } = params
      const name = body.metadata.name
      createBodies.push(sentWrite({ ...params, name }))
      if (createFailure) {
        const failure = createFailure
        createFailure = undefined
        throw failure
      }
      rejectUndeclared(plural, body, fieldValidation)
      if (objects.has(keyOf(namespace, plural, name))) {
        throw kubernetesStatus(
          409,
          'AlreadyExists',
          `${plural}.${CLERUM_GROUP} "${name}" already exists`
        )
      }
      const { status: _ignored, ...admitted } = admit(plural, copy(body))
      const created = copy({
        ...admitted,
        metadata: {
          ...admitted.metadata,
          namespace,
          uid: deterministicId('a000', (uids += 1)),
          creationTimestamp: CREATION_TIMESTAMP,
          generation: 1,
          resourceVersion: nextVersion(),
        },
      })
      objects.set(keyOf(namespace, plural, name), created)
      return copy(created)
    },
    async replaceNamespacedCustomObject(params: Target & WriteOptions) {
      const { namespace, plural, name, body, fieldValidation } = params
      replaceBodies.push(sentWrite(params))
      if (replaceFailure) {
        const failure = replaceFailure
        replaceFailure = undefined
        throw failure
      }
      rejectUndeclared(plural, body, fieldValidation)
      const current = requireCurrent(namespace, plural, name)
      const precondition = body.metadata?.resourceVersion
      if (!precondition) {
        throw kubernetesStatus(
          422,
          'Invalid',
          `${plural}.${CLERUM_GROUP} "${name}" is invalid: metadata.resourceVersion: Invalid value: 0x0: must be specified for an update`
        )
      }
      if (precondition !== current.metadata.resourceVersion) {
        throw conflict(
          plural,
          name,
          'the object has been modified; please apply your changes to the latest version and try again'
        )
      }
      if (body.metadata.uid !== undefined && body.metadata.uid !== current.metadata.uid) {
        throw conflict(
          plural,
          name,
          `Precondition failed: UID in precondition: ${body.metadata.uid}, UID in object meta: ${current.metadata.uid}`
        )
      }
      return update(namespace, plural, current, admit(plural, copy(body)))
    },
    async patchNamespacedCustomObject({
      namespace,
      plural,
      name,
      body,
    }: Target & { body: HarnessObject }) {
      patchBodies.push({ plural, namespace, name, body: copy(body) })
      const current = requireCurrent(namespace, plural, name)
      const precondition = body.metadata?.resourceVersion
      if (precondition !== undefined && precondition !== current.metadata.resourceVersion) {
        throw conflict(
          plural,
          name,
          'the object has been modified; please apply your changes to the latest version and try again'
        )
      }
      const patched = mergePatch(copy(current), copy(body)) as HarnessObject
      return update(namespace, plural, current, admit(plural, patched))
    },
  }

  const store: HarnessStore = {
    seed(plural, object) {
      const stored = copy(object)
      const namespace = stored.metadata.namespace ?? RESOURCE_NAMESPACES[plural] ?? config.namespace
      stored.metadata.namespace = namespace
      stored.metadata.uid ??= deterministicId('a000', (uids += 1))
      stored.metadata.creationTimestamp ??= CREATION_TIMESTAMP
      stored.metadata.generation ??= 1
      const seeded = Number(stored.metadata.resourceVersion)
      if (!stored.metadata.resourceVersion) stored.metadata.resourceVersion = nextVersion()
      else if (Number.isSafeInteger(seeded)) revision = Math.max(revision, seeded)
      objects.set(keyOf(namespace, plural, stored.metadata.name), stored)
      return copy(stored)
    },
    writeStatus(plural, name, status) {
      const key = keyOf(RESOURCE_NAMESPACES[plural] ?? config.namespace, plural, name)
      const current = objects.get(key)
      if (!current) throw new Error(`hostRouteHarness: no ${plural} named ${name} to write status`)
      const next = copy({ ...current, status })
      next.metadata.resourceVersion = nextVersion()
      objects.set(key, next)
      return copy(next)
    },
    get(plural, name, namespace = RESOURCE_NAMESPACES[plural] ?? config.namespace) {
      const stored = objects.get(keyOf(namespace, plural, name))
      return stored && copy(stored)
    },
  }

  const failNextRead = (error: Error) => {
    readFailure = error
  }
  const failNextReplace = (error: Error) => {
    replaceFailure = error
  }
  const failNextCreate = (error: Error) => {
    createFailure = error
  }
  const failLists = (plural: ClerumResourceType, error?: Error) => {
    if (error) listFailures.set(plural, error)
    else listFailures.delete(plural)
  }

  return {
    customApi,
    store,
    createBodies,
    replaceBodies,
    patchBodies,
    listCalls,
    failNextRead,
    failNextReplace,
    failNextCreate,
    failLists,
  }
}

function createAdministrativeOperations(calls: AdministrativeOperationCall[]) {
  let operations = 0
  return {
    async persistHostIntent(input: PersistHostIntentInput): Promise<HostAdministrativeIntent> {
      const intent: HostAdministrativeIntent = {
        operationId: deterministicId('8000', (operations += 1)),
        action: input.action,
        namespace: input.namespace,
        targetRef: `${input.namespace}/${input.name}`,
        operatorSub: input.operatorSub,
        requestId: input.requestId,
      }
      calls.push({ method: 'persistHostIntent', input: { ...input }, intent })
      return intent
    },
    async persistHostOutcome(
      intent: HostAdministrativeIntent,
      outcome: HostAdministrativeOutcome,
      reasonCode: string
    ): Promise<void> {
      calls.push({ method: 'persistHostOutcome', intent, outcome, reasonCode })
    },
  }
}

/** Postgres for the Host routes: see the module comment. */
function installDatabase(allowedModels: readonly HarnessAllowedModel[]): MockInstance[] {
  const row = (values: readonly unknown[]) =>
    allowedModels.find(entry => entry.provider === values[0] && entry.model === values[1])
  const answer = async (text: string, values: readonly unknown[] = []): Promise<QueryResult> => {
    const sql = text.replace(/\s+/g, ' ').trim()
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql === 'SELECT 1') {
      return EMPTY_RESULT
    }
    if (sql.startsWith('SELECT pg_advisory_xact_lock(')) return EMPTY_RESULT
    if (sql.startsWith("SELECT set_config('idle_in_transaction_session_timeout'")) {
      return EMPTY_RESULT
    }
    if (sql === IS_MODEL_ALLOWED_SQL) {
      return row(values)?.enabled ? { rows: [{ '?column?': 1 }], rowCount: 1 } : EMPTY_RESULT
    }
    if (sql === MODEL_ALLOWLIST_STATE_SQL) {
      const found = row(values)
      return found
        ? { rows: [{ enabled: found.enabled, stale: found.stale }], rowCount: 1 }
        : EMPTY_RESULT
    }
    if (DIRECTORY_READ.test(sql)) return EMPTY_RESULT
    throw new Error(`hostRouteHarness: no answer for SQL: ${sql}`)
  }
  return [
    vi.spyOn(pool, 'connect').mockImplementation((async () =>
      Object.assign(new EventEmitter(), {
        query: answer,
        release: () => {},
      })) as never),
    vi.spyOn(pool, 'query').mockImplementation(answer as never),
  ]
}

export function buildHostRouteHarness(options: HostRouteHarnessOptions = {}): HostRouteHarness {
  const apiserver = createApiserver(options.crd ?? 'current')
  const adminOperations: AdministrativeOperationCall[] = []
  setAdministrativeOperationService(
    createAdministrativeOperations(
      adminOperations
    ) as unknown as ControlApiAdministrativeOperationService
  )
  const spies = installDatabase(options.allowedModels ?? [])

  const service = new ResourceService(
    apiserver.customApi as never,
    config.namespace,
    RESOURCE_NAMESPACES
  )
  const gateway: HostRouteHarness['gateway'] = {
    getResource: service.getResource.bind(service),
    listResource: service.listResource.bind(service),
    createResource: service.createResource.bind(service),
    updateResource: service.updateResource.bind(service),
    mutateResource: service.mutateResource.bind(service),
    listSecrets: async () => [],
    getSecret: async (name: string) => {
      throw kubernetesStatus(404, 'NotFound', `secrets "${name}" not found`)
    },
  }

  const operatorSub = options.operatorSub ?? DEFAULT_OPERATOR_SUB
  const api = express.Router()
  api.use('/admin', (req: Request, _res: Response, next: NextFunction) => {
    runWithAdministrativeRequestContext({ operatorSub, requestId: req.correlationId ?? null }, next)
  })
  api.use(createAdminHostsOverviewRouter(gateway as never))
  api.use(createAdminResourcesRouter(gateway as never))
  api.use('/admin', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not Found' })
  })

  const app = express()
  app.use(express.json({ limit: config.jsonBodyLimit, inflate: false }))
  app.use(correlationIdMiddleware)
  app.use('/api/v1', api)
  app.use(clerumErrorHandler)

  return {
    app,
    store: apiserver.store,
    gateway,
    createBodies: apiserver.createBodies,
    replaceBodies: apiserver.replaceBodies,
    patchBodies: apiserver.patchBodies,
    adminOperations,
    listCalls: apiserver.listCalls,
    failNextRead: apiserver.failNextRead,
    failNextReplace: apiserver.failNextReplace,
    failNextCreate: apiserver.failNextCreate,
    failLists: apiserver.failLists,
    dispose() {
      for (const spy of spies) spy.mockRestore()
      setAdministrativeOperationService(null)
    },
  }
}

/**
 * An active Telegram channel for `hostName`, as control-api produces one: the
 * admin route creates the CommunicationChannel with an empty `spec.telegram`,
 * and the Telegram target-association producer appends the confirmed
 * conversation entry.
 */
export async function seedConfirmedTelegramChannel(
  harness: HostRouteHarness,
  hostName: string
): Promise<void> {
  const channelName = `${hostName}-telegram`
  const created = await request(harness.app)
    .post('/api/v1/admin/communication-channels')
    .send({ metadata: { name: channelName }, spec: { hostRef: hostName, telegram: [] } })
  if (created.status !== 201) {
    throw new Error(
      `hostRouteHarness: CommunicationChannel ${channelName} create answered ${created.status}`
    )
  }
  // The credentials and settings saves of an operator make the channel ready.
  await harness.gateway.mutateResource(
    'communicationchannels',
    channelName,
    current => ({
      spec: {
        ...current.spec,
        access: { mode: 'members', users: ['user-1'], teams: [] },
        credentialsSecretRef: { name: `cc-${channelName}-credentials` },
        telegramSettings: { botHandle: '@release_bot' },
      },
    }),
    config.communicationChannelsNamespace
  )
  await withPersonHoldingAgent(hostName, () =>
    addTelegramTargetAssociation(
      harness.gateway as never,
      {
        id: `telegram:${channelName}`,
        medium: 'telegram',
        agentName: hostName,
        channelName,
        channelNamespace: config.communicationChannelsNamespace,
        botLabel: 'Release bot',
        botUsername: null,
        botDeepLink: null,
        replyOnlyWhenMentioned: false,
        status: 'ready',
      },
      {
        userId: 'user-1',
        providerUserId: 'telegram-user-1',
        providerChannelId: '-1001234567890',
        providerChannelType: 'group',
        providerChannelTitle: 'Release room',
      }
    )
  )
}

import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import fc from 'fast-check'
import { ToastProvider } from '@components/Toast'
import EditCommunicationChannelPage from '../../app/communication-channels/[name]/edit/page'
import * as api from '../../lib/api'

const navigation = vi.hoisted(() => ({ params: { name: 'model-save' }, push: vi.fn() }))

vi.mock('next/navigation', () => ({
  useParams: () => navigation.params,
  useRouter: () => ({ push: navigation.push }),
}))

vi.mock('@components/AuthGate', () => ({
  AuthGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('@components/DashboardLayout', () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return {
    ...actual,
    apiGet: vi.fn(),
    apiSend: vi.fn(),
    getAgentTeams: vi.fn().mockResolvedValue({ items: [] }),
    getAgentUsers: vi.fn().mockResolvedValue({ items: [] }),
  }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const CHANNEL = 'model-save'
const CHANNEL_API = `/api/v1/admin/communication-channels/${CHANNEL}`
const CREDENTIALS_API = `${CHANNEL_API}/credentials`
const ALL_KEYS = ['telegram-bot-token', 'slack-signing-secret', 'slack-bot-token']
const SAVED_HANDLE = '@ops_bot'
const BASE_SPEC = {
  access: { users: [], teams: [] },
  hostRef: 'agent-a',
  credentialsSecretRef: { name: `cc-${CHANNEL}-credentials` },
  telegramSettings: { botHandle: SAVED_HANDLE, replyOnlyWhenMentioned: false },
  slackSettings: { botHandle: 'Evenfire', replyOnlyWhenMentioned: true },
  slack: [
    {
      channelId: 'C0CHANNEL01',
      workspaceId: 'T0WORKSPACE1',
      userIds: ['U0PERSON001'],
      title: 'Alpha',
    },
  ],
}
type Spec = typeof BASE_SPEC

/** The credential fields the commands edit: key, provider tab and field label. */
const FIELDS = {
  'telegram-bot-token': { provider: 'Telegram', label: 'Telegram bot token' },
  'slack-signing-secret': { provider: 'Slack', label: 'Slack Signing Secret' },
} as const
type FieldKey = keyof typeof FIELDS
const FIELD_KEYS = Object.keys(FIELDS) as FieldKey[]

/**
 * Error fixtures. Each is the status and body a control-api route sends, turned
 * into the error `apiSend` throws by the real `formatApiError`. The producer is
 * named beside each fixture; when a route text changes, its control-api test
 * turns red and the copy here is updated in the same change. The model writes
 * only `telegram-bot-token` and `slack-signing-secret`, whose requests never
 * reach the Slack app check, so no model request is answered with a one-app code.
 */
function answer(status: number, statusText: string, body: Record<string, unknown>): Error {
  return api.formatApiError(new Response(null, { status, statusText }), JSON.stringify(body))
}
/**
 * F-CONFLICT: a Kubernetes 4xx that control-api/src/http/errorHandler.ts forwards
 * with the metav1.Status message, here the apiserver's conflict on the channel's
 * credentials Secret. A refusal: nothing is written.
 */
const SECRET_CONFLICT_TEXT =
  `Operation cannot be fulfilled on secrets "cc-${CHANNEL}-credentials": the object has been ` +
  'modified; please apply your changes to the latest version and try again'
const secretConflict = () =>
  answer(409, 'Conflict', { error: SECRET_CONFLICT_TEXT, correlationId: 'fixture-correlation' })
/**
 * F-CHANGED: the `K8sConflictError` branch of the CommunicationChannel PUT in
 * control-api/src/routes/admin/resources.ts, sent before anything is stored.
 */
const resourceChanged = () =>
  answer(409, 'Conflict', { error: 'conflict', reason: 'resource_changed' })
const CHANGED_API_ERROR = '409 Conflict - conflict'
/** The page's own text for the `resource_changed` conflict. */
const CHANGED_ERROR = 'This channel changed while it was being saved. Save again.'
/** F-CRD: `sendPrunedProviderSettingError`, resources.ts, sent after the write. */
const crdOutdated = () =>
  answer(409, 'Conflict', {
    code: 'communication_channel_crd_outdated',
    error:
      'CommunicationChannel spec.slackSettings.replyInThreads was not persisted by Kubernetes. ' +
      'Apply the latest clerum-crds before creating or updating this provider.',
  })
/** F-500: the unhandled-error branch of control-api/src/http/errorHandler.ts (production body). */
const internalServerError = () =>
  answer(500, 'Internal Server Error', {
    error: 'Internal Server Error',
    correlationId: 'fixture-correlation',
  })
const SERVER_ERROR = '500 Internal Server Error - Internal Server Error'
/** F-TIMEOUT: no answer; the client throws `REQUEST_TIMED_OUT_MESSAGE`. */
const noAnswer = () => new Error(api.REQUEST_TIMED_OUT_MESSAGE)

/** Request kinds of the C6 command "the next request of kind K ends as E". */
type Kind = 'credential write' | 'credential delete' | 'spec' | 'read'
type Ending = 'refused 4xx' | 'no answer' | '5xx' | '409 crd_outdated'
const KINDS: Kind[] = ['credential write', 'credential delete', 'spec', 'read']
const ENDINGS: Ending[] = ['refused 4xx', 'no answer', '5xx', '409 crd_outdated']
/** The endings control-api can give a request of each kind. */
const ENDINGS_OF: Record<Kind, Ending[]> = {
  'credential write': ['refused 4xx', '5xx', 'no answer'],
  'credential delete': ['refused 4xx', '5xx', 'no answer'],
  spec: ['refused 4xx', '409 crd_outdated', '5xx', 'no answer'],
  read: ['5xx', 'no answer'],
}

/** The error each ending throws for a request of `kind`. */
function endingError(kind: Kind, ending: Ending): Error {
  if (!ENDINGS_OF[kind].includes(ending)) {
    throw new Error(`a ${kind} request cannot end as ${ending}`)
  }
  switch (ending) {
    case 'no answer':
      return noAnswer()
    case '5xx':
      return internalServerError()
    case '409 crd_outdated':
      return crdOutdated()
    case 'refused 4xx':
      return kind === 'spec' ? resourceChanged() : secretConflict()
  }
}

/** A fault whose ending control-api can give a request of its kind. */
const faultArbitrary = fc.constantFrom(...KINDS).chain(kind =>
  fc.record({
    kind: fc.constant(kind),
    ending: fc.constantFrom(...ENDINGS_OF[kind]),
    lands: fc.boolean(),
  })
)

type Fault = { kind: Kind; ending: Ending; lands: boolean }
type Entry = {
  submit: number
  request: string
  kind: Kind
  result: 'pending' | 'ok' | 'error'
  error?: Error
  landed: boolean
  /** The value a `PUT key` request sent. */
  value?: string
}

/** The two stores of the reference model and the page state earlier submits left. */
type Model = {
  storedHandle: string
  storedKeys: Set<string>
  draftHandle: string
  savedHandle: string
  pending: Partial<Record<FieldKey, { kind: 'replace'; value: string } | { kind: 'clear' }>>
  saving: boolean
  submit: number
  edits: number
  atSubmit: {
    specDirty: boolean
    pending: Model['pending']
    handle: string
    storedKeys: string[]
  } | null
  /**
   * The pending edit of each key whose write failed in the last settled submit,
   * when that submit is inside the scope of C4 L2: every key list read answered
   * and no clear was invalidated.
   */
  lastFailed: Model['pending'] | null
}

type Real = {
  scheduler: fc.Scheduler
  log: Entry[]
  faults: Fault[]
  server: { spec: Spec; keys: Set<string> }
  armed: boolean
  afterSpecPut?: (spec: Spec) => Spec
}

const counts: Record<string, number> = {}
function count(name: string) {
  counts[name] = (counts[name] ?? 0) + 1
}

function kindOf(request: string): Kind {
  if (request === 'PUT spec') return 'spec'
  if (request.startsWith('PUT key')) return 'credential write'
  if (request.startsWith('DELETE key')) return 'credential delete'
  return 'read'
}

/**
 * Sends one request through the scheduler: the fault for its kind is taken when
 * it is sent, and the server applies the write when the scheduler releases it.
 */
async function serve<T>(
  real: Real,
  model: Model,
  request: string,
  apply: () => T,
  sentValue?: string
): Promise<T> {
  const kind = kindOf(request)
  const index = real.faults.findIndex(fault => fault.kind === kind)
  const fault = index < 0 ? undefined : real.faults.splice(index, 1)[0]
  const entry: Entry = {
    submit: model.submit,
    request,
    kind,
    result: 'pending',
    landed: false,
    value: sentValue,
  }
  real.log.push(entry)
  await real.scheduler.schedule(Promise.resolve(), request)
  const error = fault ? endingError(fault.kind, fault.ending) : undefined
  // A refusal never writes; the crd_outdated 409 answers after the write.
  const refusalEnding = fault?.ending === 'refused 4xx'
  const lands = !fault || fault.ending === '409 crd_outdated' || (fault.lands && !refusalEnding)
  let value: T | undefined
  if (lands) {
    value = apply()
    entry.landed = kind !== 'read'
  }
  if (error) {
    entry.result = 'error'
    entry.error = error
    throw error
  }
  entry.result = 'ok'
  return value as T
}

function installApi(real: Real, model: Model) {
  const channel = () => ({
    item: {
      metadata: { name: CHANNEL, namespace: 'channels' },
      spec: structuredClone(real.server.spec),
    },
  })
  const keys = () => ({ keys: ALL_KEYS.filter(key => real.server.keys.has(key)) })
  vi.mocked(api.apiGet).mockImplementation(async (path, _query, options) => {
    if (path === '/api/v1/admin/hosts') return { items: [{ metadata: { name: 'agent-a' } }] }
    // The status poll is the only read with a signal; it is not a save request.
    if (options?.signal || !real.armed) {
      if (path === CHANNEL_API) return channel()
      if (path === CREDENTIALS_API) return keys()
      return { items: [] }
    }
    if (path === CHANNEL_API) return serve(real, model, 'GET channel', channel)
    if (path === CREDENTIALS_API) return serve(real, model, 'GET keys', keys)
    return { items: [] }
  })
  vi.mocked(api.apiSend).mockImplementation(async (method, path, body) => {
    if (method === 'PUT' && path === CHANNEL_API) {
      return serve(real, model, 'PUT spec', () => {
        real.server.spec = structuredClone((body as { spec: Spec }).spec)
        if (real.afterSpecPut) real.server.spec = real.afterSpecPut(real.server.spec)
        return {}
      })
    }
    if (method === 'PUT' && path === CREDENTIALS_API) {
      const [[key, value]] = Object.entries(body as Record<string, string>)
      return serve(
        real,
        model,
        `PUT key ${key}`,
        () => {
          real.server.keys.add(key)
          return {}
        },
        value
      )
    }
    if (method === 'DELETE' && path.startsWith(`${CREDENTIALS_API}/`)) {
      const key = decodeURIComponent(path.slice(CREDENTIALS_API.length + 1))
      return serve(real, model, `DELETE key ${key}`, () => {
        real.server.keys.delete(key)
        return {}
      })
    }
    throw new Error(`unexpected request ${method} ${path}`)
  })
}

function selectProvider(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Communication channel provider' }))
  fireEvent.click(screen.getByRole('option', { name }))
}

function saveErrorPart(selector: 'strong' | 'span'): string {
  const cards = screen
    .queryAllByRole('alert')
    .filter(element => !element.closest('.cu-channel-credentials'))
  expect(cards.length).toBeLessThanOrEqual(1)
  return cards[0]?.querySelector(selector)?.textContent ?? ''
}

/** The text of the save error, under its title. */
function saveMessage(): string {
  return saveErrorPart('span')
}

/** The title says what the writes of this submit left in the two stores. */
function checkSaveTitle(entries: Entry[]) {
  const title = saveErrorPart('strong')
  const writes = entries.filter(entry => entry.kind !== 'read')
  const landed = writes.filter(entry => entry.landed)
  const stored = writes.filter(entry => entry.result === 'ok')
  switch (title) {
    case 'The channel was not saved':
      expect(landed).toEqual([])
      break
    case 'The credentials were not saved':
      expect(landed).toEqual([])
      expect(writes.length).toBeGreaterThan(0)
      expect(writes.some(entry => entry.kind === 'spec')).toBe(false)
      break
    case 'The credentials may not have been saved':
      expect(stored).toEqual([])
      expect(writes.length).toBeGreaterThan(0)
      expect(writes.some(entry => entry.kind === 'spec')).toBe(false)
      break
    case 'Some changes were not saved':
      expect(stored.length).toBeGreaterThan(0)
      expect(landed).toEqual(stored)
      break
    case 'Some changes may not have been saved':
      expect(stored.length).toBeGreaterThan(0)
      expect(writes.length).toBeGreaterThan(stored.length)
      break
    case 'The channel may not have been saved':
      expect(stored).toEqual([])
      expect(writes.some(entry => entry.kind === 'spec')).toBe(true)
      break
    case 'The page could not be refreshed after saving':
      expect(writes).toEqual(stored)
      expect(entries.some(entry => entry.kind === 'read' && entry.result === 'error')).toBe(true)
      break
    default:
      throw new Error(`unexpected title of a save error: "${title}"`)
  }
  count(`title ${title}`)
}

/** The page's `asSentence`: one final period, never two. */
function asSentence(text: string) {
  return text.endsWith('.') ? text : `${text}.`
}

/** A 5xx or no answer: the operator reloads, so no "Retry Save" follows it. */
const INCOMPLETE_SAVE =
  "Reload the page to see the channel's access and who has the agent before saving again."
const REFRESH_KEYS_ERROR = 'Could not refresh authoritative credential presence after saving.'

type Submitted = NonNullable<Model['atSubmit']>

/** The clears an accepted spec's read-back invalidates (`clearPlan.invalidLabels`). */
function clearInvalidLabels(serverSpec: Spec, submitted: Submitted): string[] {
  const invalid: string[] = []
  for (const key of FIELD_KEYS) {
    if (submitted.pending[key]?.kind !== 'clear') continue
    const providerStored =
      FIELDS[key].provider === 'Telegram'
        ? Boolean(serverSpec.telegramSettings || (serverSpec as { telegram?: unknown }).telegram)
        : Boolean(serverSpec.slackSettings || serverSpec.slack)
    if (!providerStored && !submitted.storedKeys.includes(key)) invalid.push(FIELDS[key].label)
  }
  return invalid
}

/** The credential writes of one submit that failed, in send order. */
function credentialFailures(entries: Entry[]): Entry[] {
  return entries.filter(
    entry =>
      (entry.kind === 'credential write' || entry.kind === 'credential delete') &&
      entry.result === 'error'
  )
}

/** fs(F) of the X4 grammar for one failed credential write. */
function failureSentence(entry: Entry): string {
  const [method, , key] = entry.request.split(' ')
  const verb = method === 'PUT' ? 'save failed' : 'clear failed'
  return `${FIELDS[key as FieldKey].label} ${verb}: ${asSentence(entry.error!.message)}`
}

/**
 * The message cell M1-M13 of the X4 grammar for the facts of one submit's request
 * log, or `null` for M9 (no banner). F is every failed credential write of the
 * submit in send order, joined to the head with one space.
 */
function expectedMessage(
  entries: Entry[],
  context: { serverSpec: Spec; submitted: Submitted }
): string | null {
  const spec = entries.find(entry => entry.kind === 'spec')
  const outcome = specOutcome(entries)
  const credentialsSaved = entries.some(
    entry =>
      (entry.kind === 'credential write' || entry.kind === 'credential delete') &&
      entry.result === 'ok'
  )
  const failures = credentialFailures(entries).map(failureSentence).join(' ')
  const withFailures = (head: string) => {
    if (!failures) return head
    return head ? `${head} ${failures}` : failures
  }

  if (outcome === 'refused' || outcome === 'unknown') {
    const apiText = spec!.error!.message
    const errorText = apiText === CHANGED_API_ERROR ? CHANGED_ERROR : apiText
    const sentence = asSentence(errorText)
    if (outcome === 'refused') {
      // M1, M2, M3: no Retry sentence.
      if (credentialsSaved) {
        return withFailures(
          `Credential changes were saved, but channel settings were not: ${sentence}`
        )
      }
      return failures ? withFailures(`Channel settings were not saved: ${sentence}`) : errorText
    }
    if ((spec!.error as { status?: number }).status !== 409) {
      // A 5xx or no answer: the text names the next step, so no Retry sentence.
      return withFailures(
        credentialsSaved
          ? `Credential changes were saved, but channel settings may not have been saved: ${sentence} ${INCOMPLETE_SAVE}`
          : `${sentence} ${INCOMPLETE_SAVE}`
      )
    }
    // M4, M5.
    return withFailures(
      credentialsSaved
        ? `Credential changes were saved, but channel settings may not have been saved: ${sentence} Retry Save to send the channel settings again.`
        : `Channel settings may not have been saved: ${sentence} Retry Save to send them again.`
    )
  }

  const readErrors = entries.filter(entry => entry.kind === 'read' && entry.result === 'error')

  if (outcome === 'accepted' && !readErrors.length) {
    const invalid = clearInvalidLabels(context.serverSpec, context.submitted)
    if (invalid.length) {
      // M6.
      return withFailures(
        `Channel settings were saved, but credential changes are no longer valid for: ${invalid.join(', ')}.`
      )
    }
  }

  if (readErrors.length) {
    if (outcome === 'accepted') {
      // M10.
      return withFailures(
        'Channel settings were saved, but the authoritative refresh failed. Retry Save to refresh without resending successful credential changes.'
      )
    }
    if (credentialsSaved) {
      // M11.
      return withFailures(
        'Credential changes were saved, but the authoritative refresh failed. Retry Save to refresh without resending successful credential changes.'
      )
    }
    // The error the read threw: a failed channel read rejects the refresh itself;
    // a failed key list read returns no list, and the page throws its own error.
    const channelError = readErrors.find(entry => entry.request === 'GET channel')
    const thrown = channelError ? channelError.error!.message : REFRESH_KEYS_ERROR
    // M12, M13.
    return failures
      ? withFailures(`The authoritative refresh failed: ${asSentence(thrown)}`)
      : thrown
  }
  // M7, M8.
  if (failures)
    return withFailures(outcome === 'accepted' ? 'Channel settings were saved, but' : '')
  // M9.
  return null
}

/** The spec outcome of one submit, as the C0 table defines it. */
function specOutcome(entries: Entry[]): 'notSent' | 'accepted' | 'refused' | 'unknown' {
  const spec = entries.find(entry => entry.kind === 'spec')
  if (!spec) return 'notSent'
  if (spec.result === 'ok') return 'accepted'
  const { status, code } = spec.error as Error & { status?: number; code?: string }
  return status !== undefined &&
    status >= 400 &&
    status < 500 &&
    code !== 'communication_channel_crd_outdated'
    ? 'refused'
    : 'unknown'
}

/** Whether the submit reached the final refresh and both reads of it answered. */
function refreshed(entries: Entry[]): boolean {
  const outcome = specOutcome(entries)
  return (
    (outcome === 'notSent' || outcome === 'accepted') &&
    entries.every(entry => entry.kind !== 'read' || entry.result === 'ok')
  )
}

/**
 * Releases scheduled requests until none is left and the page is not saving. The
 * page sends its next request a few ticks after the previous one resolves, so the
 * scheduler is drained again after each macrotask. Fails after 50 rounds.
 */
async function drain(real: Real) {
  for (let round = 0; round < 50; round += 1) {
    await act(async () => {
      await real.scheduler.waitIdle()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    if (
      real.scheduler.count() === 0 &&
      !screen.queryByRole('button', { name: 'Saving...' }) &&
      real.log.every(entry => entry.result !== 'pending')
    ) {
      return
    }
  }
  throw new Error(`requests still pending after 50 rounds: ${real.scheduler.report().length}`)
}

/** Settles every in-flight request, then checks the invariants at rest. */
async function settle(model: Model, real: Real) {
  await drain(real)
  if (!model.saving) return
  model.saving = false
  const submitted = model.atSubmit!
  const entries = real.log.filter(entry => entry.submit === model.submit)
  expect(entries.every(entry => entry.result !== 'pending')).toBe(true)

  // CO-3: each credential operation and the spec at most once per submit.
  const writes = entries.filter(entry => entry.kind !== 'read').map(entry => entry.request)
  expect(new Set(writes).size).toBe(writes.length)
  // Only what was dirty is written: a field the server accepted earlier is not sent again.
  expect(writes.includes('PUT spec')).toBe(submitted.specDirty)
  for (const request of writes.filter(request => request !== 'PUT spec')) {
    const [method, , key] = request.split(' ')
    expect(submitted.pending[key as FieldKey]?.kind).toBe(method === 'PUT' ? 'replace' : 'clear')
  }
  // The save order of the C0 table: with a clean spec the stored channel is read
  // before any write; replacements go before the spec, clears after an accepted one.
  const outcome = specOutcome(entries)
  const specAt = writes.indexOf('PUT spec')
  if (!submitted.specDirty && writes.length) expect(entries[0].request).toBe('GET channel')
  writes.forEach((request, index) => {
    if (request.startsWith('PUT key') && specAt >= 0) expect(index).toBeLessThan(specAt)
    if (request.startsWith('DELETE key')) {
      expect(outcome === 'accepted' || outcome === 'notSent').toBe(true)
      expect(index).toBeGreaterThan(specAt)
    }
  })

  // The reference stores follow every write that landed.
  for (const entry of entries.filter(entry => entry.landed)) {
    const [method, , key] = entry.request.split(' ')
    if (entry.request === 'PUT spec') model.storedHandle = submitted.handle
    else if (method === 'PUT') model.storedKeys.add(key)
    else model.storedKeys.delete(key)
  }
  expect(real.server.spec.telegramSettings.botHandle).toBe(model.storedHandle)
  expect([...real.server.keys].sort()).toEqual([...model.storedKeys].sort())

  // SF-4: the message is the one row of the table for this submit's facts, and it
  // says the settings were saved only when this submit's spec PUT got a 2xx.
  const message = saveMessage()
  const specAccepted = entries.some(entry => entry.kind === 'spec' && entry.result === 'ok')
  if (message.includes('Channel settings were saved')) expect(specAccepted).toBe(true)

  const failed = credentialFailures(entries)
  const readFailed = entries.some(entry => entry.kind === 'read' && entry.result === 'error')
  // C4 L1: the message names each failed credential write with what failed and
  // the error's own text.
  for (const entry of failed) {
    expect(message).toContain(failureSentence(entry))
    count('credential failure sentence')
  }
  if (failed.length && readFailed && (outcome === 'accepted' || outcome === 'notSent')) {
    count('failure with failed refresh')
  }
  // C4 S-c: "Retry Save" only in M4, M5, M10 and M11. Of the unknown outcomes only
  // the 409 of an outdated CRD offers it: a 5xx or no answer says to reload.
  const specStatus = (
    entries.find(entry => entry.kind === 'spec')?.error as { status?: number } | undefined
  )?.status
  const retryCell =
    (outcome === 'unknown' && specStatus === 409) ||
    (readFailed &&
      (outcome === 'accepted' ||
        (outcome === 'notSent' &&
          entries.some(
            entry =>
              (entry.kind === 'credential write' || entry.kind === 'credential delete') &&
              entry.result === 'ok'
          ))))
  expect(message.includes('Retry Save'), 'Retry Save').toBe(retryCell)
  if (outcome === 'refused') count('refused spec without Retry')
  if (outcome === 'unknown') count('unknown spec outcome')
  // C4 S-d: the old credential sentence never comes back. The exact comparison
  // below is the witness that this message was read.
  expect(message).not.toContain('was not saved')

  const expected = expectedMessage(entries, { serverSpec: real.server.spec, submitted })
  if (expected === null) {
    expect(message).toBe('')
    expect(navigation.push).toHaveBeenCalled()
    count('row success')
  } else {
    expect(message).toBe(expected)
    checkSaveTitle(entries)
    count('row message')
  }
  navigation.push.mockClear()

  // C4 L2: a key whose write failed in the last settled submit, with the same
  // pending edit, is sent again with the same request when its loop is reached.
  // The check that only dirty keys are written (above) covers the saved ones.
  const firstRead = entries[0]
  const clean = !message.includes('no longer valid')
  const replacementsReached =
    submitted.specDirty ||
    (firstRead?.request === 'GET channel' && firstRead.result === 'ok' && clean)
  const specIndex = entries.findIndex(entry => entry.kind === 'spec')
  const readBack = entries.slice(specIndex + 1).find(entry => entry.request === 'GET channel')
  const clearsReached =
    clean &&
    (outcome === 'notSent'
      ? firstRead?.request === 'GET channel' && firstRead.result === 'ok'
      : outcome === 'accepted' && readBack?.result === 'ok')
  for (const [key, state] of Object.entries(model.lastFailed ?? {})) {
    if (!state || JSON.stringify(submitted.pending[key as FieldKey]) !== JSON.stringify(state)) {
      continue
    }
    if (!(state.kind === 'replace' ? replacementsReached : clearsReached)) continue
    const request = `${state.kind === 'replace' ? 'PUT' : 'DELETE'} key ${key}`
    const resent = entries.find(entry => entry.request === request)
    expect(resent, request).toBeDefined()
    if (state.kind === 'replace') expect(resent!.value).toBe(state.value)
    count('second submit resends failed key')
  }
  const keyListsAnswered = entries.every(
    entry => entry.request !== 'GET keys' || entry.result === 'ok'
  )
  model.lastFailed =
    failed.length && keyListsAnswered && clean
      ? Object.fromEntries(
          failed.map(entry => {
            const key = entry.request.split(' ')[2] as FieldKey
            return [key, submitted.pending[key]]
          })
        )
      : null

  // LV-4: a save in which every request was accepted stores what was submitted.
  if (entries.length && entries.every(entry => entry.result === 'ok')) {
    if (submitted.specDirty)
      expect(real.server.spec.telegramSettings.botHandle).toBe(submitted.handle)
    for (const [key, operation] of Object.entries(submitted.pending)) {
      expect(real.server.keys.has(key)).toBe(operation!.kind === 'replace')
    }
    count('all accepted')
  }

  // Every field the server accepted is no longer dirty; the others still are.
  if (specAccepted) model.savedHandle = submitted.handle
  for (const entry of entries.filter(entry => entry.kind !== 'read' && entry.kind !== 'spec')) {
    if (entry.result === 'ok') delete model.pending[entry.request.split(' ')[2] as FieldKey]
  }
  if (expected === null) model.pending = {}
  if (refreshed(entries)) {
    // The final refresh replaces the draft with the stored channel.
    model.savedHandle = model.storedHandle
    model.draftHandle = model.storedHandle
  }

  for (const key of FIELD_KEYS) {
    const { provider, label } = FIELDS[key]
    selectProvider(provider)
    const state = model.pending[key]
    expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe(
      state?.kind === 'replace' ? state.value : ''
    )
    // Restore is enabled only for a replaced or cleared field.
    expect(screen.getByRole('button', { name: `Restore ${label}` })).toHaveProperty(
      'disabled',
      state === undefined
    )
  }
  selectProvider('Telegram')
  expect((screen.getByLabelText(/Telegram bot handle/) as HTMLInputElement).value).toBe(
    model.draftHandle
  )
}

class Replace implements fc.AsyncCommand<Model, Real> {
  constructor(readonly key: FieldKey) {}
  check(m: Readonly<Model>) {
    return !m.saving && m.pending[this.key]?.kind !== 'clear'
  }
  async run(m: Model) {
    const value = `fixture-${this.key}-${++m.edits}`
    selectProvider(FIELDS[this.key].provider)
    const input = screen.getByLabelText(FIELDS[this.key].label) as HTMLInputElement
    if (input.disabled) return
    fireEvent.change(input, { target: { value } })
    m.pending[this.key] = { kind: 'replace', value }
    count('replace')
  }
  toString() {
    return `replace ${this.key}`
  }
}

class Clear implements fc.AsyncCommand<Model, Real> {
  constructor(readonly key: FieldKey) {}
  check(m: Readonly<Model>) {
    return !m.saving && m.pending[this.key] === undefined
  }
  async run(m: Model) {
    selectProvider(FIELDS[this.key].provider)
    const button = screen.queryByRole('button', { name: `Clear ${FIELDS[this.key].label}` })
    // The panel offers a clear only for a key its stored list holds.
    if (!button || (button as HTMLButtonElement).disabled) return
    fireEvent.click(button)
    m.pending[this.key] = { kind: 'clear' }
    count('clear')
  }
  toString() {
    return `clear ${this.key}`
  }
}

class ChangeSetting implements fc.AsyncCommand<Model, Real> {
  constructor(readonly back: boolean) {}
  check(m: Readonly<Model>) {
    return !m.saving
  }
  async run(m: Model) {
    const value = this.back ? SAVED_HANDLE : `@ops_bot_${++m.edits}`
    selectProvider('Telegram')
    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), { target: { value } })
    m.draftHandle = value
    count('change setting')
  }
  toString() {
    return this.back ? 'set the original handle' : 'change the handle'
  }
}

class Submit implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>) {
    return !m.saving
  }
  async run(m: Model, r: Real) {
    const button = screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement
    const specDirty = m.draftHandle !== m.savedHandle
    if (button.disabled) {
      // A disabled Save means the page owes nothing: the model has nothing pending.
      expect(specDirty).toBe(false)
      expect(Object.keys(m.pending)).toEqual([])
      return
    }
    m.submit += 1
    m.saving = true
    m.atSubmit = {
      specDirty,
      pending: structuredClone(m.pending),
      handle: m.draftHandle,
      storedKeys: [...m.storedKeys],
    }
    r.armed = true
    await act(async () => {
      fireEvent.click(button)
    })
    count('submit')
  }
  toString() {
    return 'submit'
  }
}

/** A second submit while the save is pending (R30): the page must not start another save. */
class SubmitAgain implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>) {
    return m.saving
  }
  async run(_m: Model, r: Real) {
    // The save may already have ended after a released request; then there is
    // nothing in flight to submit over.
    const saving = screen.queryByRole('button', { name: 'Saving...' })
    if (!saving) return
    const before = r.log.length
    // A new save would send its first request in this same tick.
    fireEvent.submit(saving.closest('form')!)
    // Witness: the page was saving (the button above); no request was added.
    expect(r.log.length).toBe(before)
    count('submit again')
  }
  toString() {
    return 'submit again while saving'
  }
}

class Step implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>) {
    return m.saving
  }
  async run(_m: Model, r: Real) {
    if (r.scheduler.count() === 0) return
    await act(async () => {
      await r.scheduler.waitOne()
    })
    count('step')
  }
  toString() {
    return 'release one request'
  }
}

class Settle implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>) {
    return m.saving
  }
  async run(m: Model, r: Real) {
    await settle(m, r)
    count('settle')
  }
  toString() {
    return 'settle'
  }
}

class NextRequestEnds implements fc.AsyncCommand<Model, Real> {
  constructor(readonly fault: Fault) {}
  check() {
    return true
  }
  async run(_m: Model, r: Real) {
    r.faults.push(this.fault)
    count(`fault ${this.fault.kind}`)
    count(`ending ${this.fault.ending}`)
  }
  toString() {
    return `next ${this.fault.kind} ends as ${this.fault.ending}${this.fault.lands ? ' (lands)' : ''}`
  }
}

function freshModel(): Model {
  return {
    storedHandle: SAVED_HANDLE,
    storedKeys: new Set(ALL_KEYS),
    draftHandle: SAVED_HANDLE,
    savedHandle: SAVED_HANDLE,
    pending: {},
    saving: false,
    submit: 0,
    edits: 0,
    atSubmit: null,
    lastFailed: null,
  }
}

function freshReal(scheduler: fc.Scheduler): Real {
  return {
    scheduler,
    log: [],
    faults: [],
    server: { spec: structuredClone(BASE_SPEC), keys: new Set(ALL_KEYS) },
    armed: false,
  }
}

async function renderModelPage() {
  navigation.params = { name: CHANNEL }
  render(
    <ToastProvider>
      <EditCommunicationChannelPage />
    </ToastProvider>
  )
  await waitFor(() =>
    expect(screen.queryByText('Loading communication channel...')).not.toBeInTheDocument()
  )
  fireEvent.click(await screen.findByRole('button', { name: /Provider/ }))
  selectProvider('Slack')
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Clear Slack Signing Secret' })).toBeEnabled()
  )
}

async function applyFixedCommands(
  commands: fc.AsyncCommand<Model, Real>[],
  model: Model,
  real: Real
) {
  for (const command of commands) {
    if (!command.check(model)) throw new Error(`fixed command not runnable: ${String(command)}`)
    await command.run(model, real)
  }
}

async function withFixedModel(run: (model: Model, real: Real) => Promise<void>) {
  const scheduler = fc.sample(fc.scheduler(), 1)[0]
  const model = freshModel()
  const real = freshReal(scheduler)
  installApi(real, model)
  try {
    await renderModelPage()
    await run(model, real)
  } finally {
    await act(async () => {
      await scheduler.waitIdle()
    })
    cleanup()
  }
}

it('keeps the save message, the stores and the dirty fields in step with each submit', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.commands(
        [
          fc.constantFrom(...FIELD_KEYS).map(key => new Replace(key)),
          fc.constantFrom(...FIELD_KEYS).map(key => new Clear(key)),
          fc.boolean().map(back => new ChangeSetting(back)),
          fc.constant(new Submit()),
          fc.constant(new Submit()),
          fc.constant(new SubmitAgain()),
          fc.constant(new Step()),
          fc.constant(new Settle()),
          faultArbitrary.map(fault => new NextRequestEnds(fault)),
        ],
        { maxCommands: 18 }
      ),
      fc.option(
        fc.record({
          replace: fc.boolean(),
          clear: fc.boolean(),
          faults: fc.array(faultArbitrary, { minLength: 1, maxLength: 3 }),
          refresh: fc.constantFrom<'none' | Ending>('none', ...ENDINGS_OF.read),
          retry: fc.oneof(
            { weight: 3, arbitrary: fc.constant<'clean'>('clean') },
            { weight: 2, arbitrary: fc.constantFrom<'none' | Ending>('none', ...ENDINGS_OF.read) }
          ),
        })
      ),
      async (scheduler, commands, prelude) => {
        navigation.params = { name: CHANNEL }
        const model: Model = {
          storedHandle: SAVED_HANDLE,
          storedKeys: new Set(ALL_KEYS),
          draftHandle: SAVED_HANDLE,
          savedHandle: SAVED_HANDLE,
          pending: {},
          saving: false,
          submit: 0,
          edits: 0,
          atSubmit: null,
          lastFailed: null,
        }
        const real: Real = {
          scheduler,
          log: [],
          faults: [],
          server: { spec: structuredClone(BASE_SPEC), keys: new Set(ALL_KEYS) },
          armed: false,
        }
        installApi(real, model)
        try {
          render(
            <ToastProvider>
              <EditCommunicationChannelPage />
            </ToastProvider>
          )
          await waitFor(() =>
            expect(screen.queryByText('Loading communication channel...')).not.toBeInTheDocument()
          )
          fireEvent.click(await screen.findByRole('button', { name: /Provider/ }))
          selectProvider('Slack')
          await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Clear Slack Signing Secret' })).toBeEnabled()
          )
          if (prelude) {
            // A generated history before the commands: a save whose requests end
            // as the chosen faults, optionally with a failed read after them, then
            // optionally a retry, clean or with a failed read. It reaches the states
            // a submit inherits from an earlier one (a refresh owed, a failed write
            // still pending) and the cells that need two faults in one submit (a
            // failed write and a failed refresh), which short random sequences
            // seldom build.
            const { replace, clear, faults, refresh, retry } = prelude
            const history: fc.AsyncCommand<Model, Real>[] = [
              ...(replace ? [new Replace('telegram-bot-token')] : []),
              ...(clear ? [new Clear('slack-signing-secret')] : []),
              new ChangeSetting(false),
              ...faults.map(fault => new NextRequestEnds(fault)),
              ...(refresh === 'none'
                ? []
                : [new NextRequestEnds({ kind: 'read', ending: refresh, lands: false })]),
              new Submit(),
              new Settle(),
              ...(retry === 'none'
                ? []
                : [
                    ...(retry === 'clean'
                      ? []
                      : [new NextRequestEnds({ kind: 'read', ending: retry, lands: false })]),
                    new Submit(),
                    new Settle(),
                  ]),
            ]
            for (const command of history) {
              if (command.check(model)) await command.run(model, real)
            }
            count('prelude')
          }
          await fc.asyncModelRun(() => ({ model, real }), commands)
          await settle(model, real)
        } finally {
          await act(async () => {
            await scheduler.waitIdle()
          })
          cleanup()
        }
      }
    ),
    { numRuns: 60 }
  )
  // Witness: every command kind, every request kind and every ending ran, both
  // the success path and a message row were checked at rest, and each class of
  // the C6 model section was reached.
  for (const name of [
    'replace',
    'clear',
    'change setting',
    'submit',
    'submit again',
    'step',
    'settle',
    ...KINDS.map(kind => `fault ${kind}`),
    ...ENDINGS.map(ending => `ending ${ending}`),
    'row success',
    'row message',
    'all accepted',
    'prelude',
    'credential failure sentence',
    'refused spec without Retry',
    'unknown spec outcome',
    'title The channel was not saved',
    'title The channel may not have been saved',
    'title Some changes were not saved',
    'title Some changes may not have been saved',
    'title The page could not be refreshed after saving',
    'failure with failed refresh',
    'second submit resends failed key',
  ]) {
    expect(counts[name] ?? 0, name).toBeGreaterThan(0)
  }
}, 240000)

// The random model reaches these titles in some runs only.
it.each([
  ['refused 4xx', 'The credentials were not saved'],
  ['no answer', 'The credentials may not have been saved'],
] as const)(
  'a save of only a token that ends in %s has the title of the credentials',
  async (ending, title) => {
    await withFixedModel(async (model, real) => {
      await applyFixedCommands(
        [
          new Replace('telegram-bot-token'),
          new NextRequestEnds({ kind: 'credential write', ending, lands: false }),
          new Submit(),
          new Settle(),
        ],
        model,
        real
      )
      expect(saveErrorPart('strong')).toBe(title)
    })
  }
)

it('R68: a failed token write and a refused spec name both, with no Retry Save', async () => {
  await withFixedModel(async (model, real) => {
    await applyFixedCommands(
      [
        new Replace('telegram-bot-token'),
        new ChangeSetting(false),
        new NextRequestEnds({ kind: 'credential write', ending: '5xx', lands: false }),
        new NextRequestEnds({ kind: 'spec', ending: 'refused 4xx', lands: false }),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    expect(saveMessage()).toBe(
      `Channel settings were not saved: ${CHANGED_ERROR} Telegram bot token save failed: ${SERVER_ERROR}.`
    )
    expect(saveMessage()).not.toContain('Retry Save')
  })
})

it('R69: a failed token write and an unknown spec outcome say to reload and add the failure', async () => {
  await withFixedModel(async (model, real) => {
    await applyFixedCommands(
      [
        new Replace('telegram-bot-token'),
        new ChangeSetting(false),
        new NextRequestEnds({ kind: 'credential write', ending: '5xx', lands: false }),
        new NextRequestEnds({ kind: 'spec', ending: 'no answer', lands: false }),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    expect(saveMessage()).toBe(
      `${asSentence(api.REQUEST_TIMED_OUT_MESSAGE)} ${INCOMPLETE_SAVE} ` +
        `Telegram bot token save failed: ${SERVER_ERROR}.`
    )
  })
})

it('R70: a failed token write and a failed refresh keep the failure sentence', async () => {
  await withFixedModel(async (model, real) => {
    await applyFixedCommands(
      [
        new Replace('telegram-bot-token'),
        new ChangeSetting(false),
        new NextRequestEnds({ kind: 'credential write', ending: '5xx', lands: false }),
        new NextRequestEnds({ kind: 'read', ending: '5xx', lands: false }),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    expect(saveMessage()).toBe(
      'Channel settings were saved, but the authoritative refresh failed. ' +
        'Retry Save to refresh without resending successful credential changes. ' +
        `Telegram bot token save failed: ${SERVER_ERROR}.`
    )
  })
})

it('R72: saved credentials and a refused spec show the refusal without Retry Save', async () => {
  await withFixedModel(async (model, real) => {
    await applyFixedCommands(
      [
        new Replace('slack-signing-secret'),
        new ChangeSetting(false),
        new NextRequestEnds({ kind: 'spec', ending: 'refused 4xx', lands: false }),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    expect(saveMessage()).toBe(
      `Credential changes were saved, but channel settings were not: ${CHANGED_ERROR}`
    )
    expect(saveMessage()).not.toContain('Retry Save')
  })
})

it('R73: a refused credential write and a refused spec show both, with no Retry Save', async () => {
  await withFixedModel(async (model, real) => {
    await applyFixedCommands(
      [
        new Replace('telegram-bot-token'),
        new ChangeSetting(false),
        new NextRequestEnds({ kind: 'credential write', ending: 'refused 4xx', lands: false }),
        new NextRequestEnds({ kind: 'spec', ending: 'refused 4xx', lands: false }),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    expect(saveMessage()).toBe(
      `Channel settings were not saved: ${CHANGED_ERROR} Telegram bot token save failed: 409 Conflict - ${SECRET_CONFLICT_TEXT}.`
    )
    expect(saveMessage()).not.toContain('Retry Save')
  })
})

it('R108: a failed token write, an accepted spec and an invalidated clear keep the failure sentence', async () => {
  await withFixedModel(async (model, real) => {
    await applyFixedCommands(
      [
        new Clear('slack-signing-secret'),
        new NextRequestEnds({ kind: 'credential delete', ending: 'no answer', lands: true }),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    real.afterSpecPut = spec => {
      const withoutSlack = { ...spec }
      delete withoutSlack.slackSettings
      delete withoutSlack.slack
      return withoutSlack
    }
    await applyFixedCommands(
      [
        new Replace('telegram-bot-token'),
        new ChangeSetting(false),
        new NextRequestEnds({ kind: 'credential write', ending: '5xx', lands: false }),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    expect(saveMessage()).toBe(
      'Channel settings were saved, but credential changes are no longer valid for: Slack Signing Secret. ' +
        `Telegram bot token save failed: ${SERVER_ERROR}.`
    )
    expect(saveMessage()).not.toContain('Retry Save')
  })
})

it('L2: a failed write is sent again with the same request by the next Save', async () => {
  await withFixedModel(async (model, real) => {
    await applyFixedCommands(
      [
        new Replace('telegram-bot-token'),
        new NextRequestEnds({ kind: 'credential write', ending: 'refused 4xx', lands: false }),
        new Submit(),
        new Settle(),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    const writes = real.log.filter(entry => entry.request === 'PUT key telegram-bot-token')
    expect(writes.map(entry => [entry.submit, entry.result])).toEqual([
      [1, 'error'],
      [2, 'ok'],
    ])
    expect(writes[1].value).toBe(writes[0].value)
    expect(saveMessage()).toBe('')
  })
})

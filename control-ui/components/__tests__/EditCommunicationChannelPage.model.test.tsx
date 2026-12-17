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

/** The two one-app refusal codes of control-api's save check. */
type OneAppRefusalCode = 'slack_app_shared' | 'slack_bot_token_rejected'

/** Fixed server sentence of the 409 `slack_app_shared` body. */
const SLACK_APP_SHARED_TEXT =
  'This channel\'s bot token belongs to the same Slack app as the External channel "other-channel". ' +
  'Each External channel needs its own Slack app. Enter the bot token of another Slack app in this ' +
  "channel's credentials and save again."
/** Fixed server sentence of the 400 `slack_bot_token_rejected` body. */
const SLACK_BOT_REJECTED_TEXT = "Slack rejected this channel's bot token: token_revoked."
/** Body of control-api's 400 `providerTransitionError` for a spec PUT. */
const PROVIDER_TRANSITION_TEXT =
  'credentials["slack-bot-token"] is required to enable the slack provider on this CommunicationChannel'

function oneAppRefusalCode(error: unknown): OneAppRefusalCode | undefined {
  if (!error || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  return code === 'slack_app_shared' || code === 'slack_bot_token_rejected' ? code : undefined
}

function oneAppRefusalBodyText(error: unknown): string {
  const body = (error as { body?: { error?: unknown } }).body
  const text = body?.error
  if (typeof text !== 'string') {
    throw new Error('a one-app refusal error must carry body.error')
  }
  return text
}

/** Request kinds of the C6 command "the next request of kind K ends as E". */
type Kind = 'credential write' | 'credential delete' | 'spec' | 'read'
type Ending =
  | 'refused 4xx'
  | 'no answer'
  | '5xx'
  | '409 crd_outdated'
  | '409 slack_app_shared'
  | '400 slack_bot_token_rejected'
const KINDS: Kind[] = ['credential write', 'credential delete', 'spec', 'read']
const ENDINGS: Ending[] = [
  'refused 4xx',
  'no answer',
  '5xx',
  '409 crd_outdated',
  '409 slack_app_shared',
  '400 slack_bot_token_rejected',
]

function answer(status: number, statusText: string, body: Record<string, unknown>): Error {
  return api.formatApiError(new Response(null, { status, statusText }), JSON.stringify(body))
}

/**
 * The error each ending throws, built by `formatApiError` from bodies control-api
 * sends: the 4xx bodies are `sendSlackAppCheckRefusal`'s 409 and 400, the spec
 * 400 is `providerTransitionError`'s, the crd_outdated 409 is
 * `sendPrunedProviderSettingError`'s (control-api/src/routes/admin/resources.ts);
 * the other 4xx are the credential routes' 400 and 404
 * (control-api/src/routes/admin/communicationChannelCredentials.ts); the 5xx is the
 * error handler's production body (control-api/src/http/errorHandler.ts).
 */
function endingError(kind: Kind, ending: Ending): Error {
  switch (ending) {
    case 'no answer':
      return new Error(api.REQUEST_TIMED_OUT_MESSAGE)
    case '5xx':
      return answer(500, 'Internal Server Error', {
        error: 'Internal Server Error',
        correlationId: 'fixture-correlation',
      })
    case '409 crd_outdated':
      return answer(409, 'Conflict', {
        code: 'communication_channel_crd_outdated',
        error:
          'CommunicationChannel spec.slackSettings.replyInThreads was not persisted by Kubernetes. ' +
          'Apply the latest clerum-crds before creating or updating this provider.',
      })
    case '409 slack_app_shared':
      return answer(409, 'Conflict', {
        code: 'slack_app_shared',
        error: SLACK_APP_SHARED_TEXT,
        conflictingChannels: ['channels/other-channel'],
      })
    case '400 slack_bot_token_rejected':
      return answer(400, 'Bad Request', {
        code: 'slack_bot_token_rejected',
        error: SLACK_BOT_REJECTED_TEXT,
        providerError: 'token_revoked',
      })
    case 'refused 4xx':
      if (kind === 'spec') {
        return answer(400, 'Bad Request', { error: PROVIDER_TRANSITION_TEXT })
      }
      if (kind === 'read')
        return answer(404, 'Not Found', { error: 'credentials_secret_not_found' })
      return answer(400, 'Bad Request', {
        error: 'request body must be a non-empty key-value map of credentials',
      })
  }
}

type Fault = { kind: Kind; ending: Ending; lands: boolean }
type Entry = {
  submit: number
  request: string
  kind: Kind
  result: 'pending' | 'ok' | 'error'
  error?: Error
  landed: boolean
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
async function serve<T>(real: Real, model: Model, request: string, apply: () => T): Promise<T> {
  const kind = kindOf(request)
  const index = real.faults.findIndex(fault => fault.kind === kind)
  const fault = index < 0 ? undefined : real.faults.splice(index, 1)[0]
  const entry: Entry = { submit: model.submit, request, kind, result: 'pending', landed: false }
  real.log.push(entry)
  await real.scheduler.schedule(Promise.resolve(), request)
  const error = fault ? endingError(fault.kind, fault.ending) : undefined
  // A refusal never writes; the crd_outdated 409 answers after the write.
  const refusalEnding =
    fault?.ending === 'refused 4xx' ||
    fault?.ending === '409 slack_app_shared' ||
    fault?.ending === '400 slack_bot_token_rejected'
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
      const [key] = Object.keys(body as Record<string, string>)
      return serve(real, model, `PUT key ${key}`, () => {
        real.server.keys.add(key)
        return {}
      })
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

function saveMessage(): string {
  const banners = screen
    .queryAllByRole('alert')
    .filter(element => !element.closest('.cu-channel-credentials'))
  expect(banners.length).toBeLessThanOrEqual(1)
  return banners[0]?.textContent ?? ''
}

function asSentence(text: string) {
  return /[.!?]$/.test(text) ? text : `${text}.`
}

const SAVED_PREFIX = 'Channel settings were saved, but '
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

/**
 * The message row of the C0 save-order table for the facts of one submit's
 * request log, or `null` for the success path (no banner).
 */
function expectedMessage(
  entries: Entry[],
  context: { serverSpec: Spec; submitted: Submitted }
): { exact?: string; check?: (text: string) => void } | null {
  const spec = entries.find(entry => entry.kind === 'spec')
  const outcome = specOutcome(entries)
  const credentialEntries = entries.filter(
    entry => entry.kind === 'credential write' || entry.kind === 'credential delete'
  )
  const refused = credentialEntries.filter(
    entry => entry.result === 'error' && oneAppRefusalCode(entry.error) !== undefined
  )
  const failed = credentialEntries
    .filter(entry => entry.result === 'error' && oneAppRefusalCode(entry.error) === undefined)
    .map(entry => FIELDS[entry.request.split(' ')[2] as FieldKey].label)
  const labels = failed.join(', ')
  const credentialsSaved = credentialEntries.some(entry => entry.result === 'ok')
  const refusalSentences = refused
    .map(entry => {
      const key = entry.request.split(' ')[2] as FieldKey
      return `${FIELDS[key].label} was not saved: ${asSentence(oneAppRefusalBodyText(entry.error))}`
    })
    .join(' ')
  const appendRefusals = (message: string) => {
    if (!refusalSentences) return message
    return message ? `${message} ${refusalSentences}` : refusalSentences
  }
  const prefix = outcome === 'accepted' ? SAVED_PREFIX : ''
  const specOneAppRefusal = spec?.error !== undefined && oneAppRefusalCode(spec.error) !== undefined

  if (outcome === 'refused' || outcome === 'unknown') {
    const errorText = spec!.error!.message
    const sentence = asSentence(errorText)
    if (outcome === 'refused') {
      const base = failed.length
        ? `Some credential changes failed: ${labels}, and channel settings were not saved: ${sentence}${specOneAppRefusal ? '' : ' Retry Save to apply the remaining changes.'}`
        : credentialsSaved
          ? `Credential changes were saved, but channel settings were not: ${sentence}${specOneAppRefusal ? '' : ' Retry Save to apply the channel settings.'}`
          : errorText
      return { exact: appendRefusals(base) }
    }
    return {
      exact: appendRefusals(
        failed.length
          ? `Some credential changes failed: ${labels}, and channel settings may not have been saved: ${sentence} Retry Save to apply the remaining changes.`
          : credentialsSaved
            ? `Credential changes were saved, but channel settings may not have been saved: ${sentence} Retry Save to send the channel settings again.`
            : `Channel settings may not have been saved: ${sentence} Retry Save to send them again.`
      ),
    }
  }

  const readErrors = entries
    .filter(entry => entry.kind === 'read' && entry.result === 'error')
    .map(entry => entry.error!.message)

  if (outcome === 'accepted' && !readErrors.length) {
    const invalid = clearInvalidLabels(context.serverSpec, context.submitted)
    if (invalid.length) {
      return {
        exact: appendRefusals(
          `${SAVED_PREFIX}credential changes are no longer valid for: ${invalid.join(', ')}.`
        ),
      }
    }
  }

  if (readErrors.length) {
    const refreshErrors = [...readErrors, REFRESH_KEYS_ERROR]
    if (failed.length) {
      return {
        check: text => {
          const head = `${prefix}credential changes failed for: ${labels}. The authoritative refresh also failed: `
          const expected = refreshErrors.map(
            error =>
              `${head}${error}. Retry Save to apply remaining changes and refresh.${refusalSentences ? ` ${refusalSentences}` : ''}`
          )
          expect(expected).toContain(text)
        },
      }
    }
    if (outcome === 'accepted') {
      return {
        exact: appendRefusals(
          'Channel settings were saved, but the authoritative refresh failed. Retry Save to refresh without resending successful credential changes.'
        ),
      }
    }
    if (credentialsSaved) {
      return {
        exact: appendRefusals(
          'Credential changes were saved, but the authoritative refresh failed. Retry Save to refresh without resending successful credential changes.'
        ),
      }
    }
    return {
      check: text => expect(refreshErrors.map(error => appendRefusals(error))).toContain(text),
    }
  }
  if (failed.length) {
    return {
      exact: appendRefusals(
        `${prefix}some credential changes failed: ${labels}. Retry Save to apply the remaining changes.`
      ),
    }
  }
  if (refusalSentences) {
    return {
      exact: outcome === 'accepted' ? `${SAVED_PREFIX}${refusalSentences}` : refusalSentences,
    }
  }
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

  // The four properties of mini-spec A.4, at rest for every submit, against the
  // submit's own answers. A read answer that carries a one-app code is a read
  // failure (C3 R70), not a refusal of a credential operation or the spec PUT.
  const oneAppAnswers = entries.filter(
    entry =>
      entry.kind !== 'read' &&
      entry.result === 'error' &&
      oneAppRefusalCode(entry.error) !== undefined
  )
  for (const entry of oneAppAnswers) {
    const answerText = oneAppRefusalBodyText(entry.error)
    // (1) the message contains the answer's server text.
    expect(message).toContain(answerText)
    if (entry.kind === 'spec') {
      // (2) a one-app refused spec never suggests Retry Save.
      expect(message).not.toContain('Retry Save')
      count('spec one-app refusal')
    }
    // (4) the refused key stays pending unchanged and no later request clears it.
    const key = entry.request.split(' ')[2] as FieldKey
    expect(model.pending[key]).toEqual(submitted.pending[key])
    const later = entries.slice(entries.indexOf(entry) + 1)
    expect(
      later.some(
        laterEntry =>
          laterEntry.request === `DELETE key ${key}` || laterEntry.request === `PUT key ${key}`
      )
    ).toBe(false)
    count('refused credential answer')
  }
  const errorEntries = entries.filter(entry => entry.result === 'error')
  if (
    errorEntries.length === 1 &&
    errorEntries[0].kind === 'credential write' &&
    oneAppRefusalCode(errorEntries[0].error) !== undefined
  ) {
    // (3) a refused replacement that is the submit's only failure never says Retry
    // Save; (1) above is the same check's witness that the refusal text is shown.
    expect(message).not.toContain('Retry Save')
    count('only refused replacement')
  }

  const expected = expectedMessage(entries, { serverSpec: real.server.spec, submitted })
  if (expected === null) {
    expect(message).toBe('')
    expect(navigation.push).toHaveBeenCalled()
    count('row success')
  } else if (expected.exact !== undefined) {
    expect(message).toBe(expected.exact)
    count('row message')
  } else {
    expected.check!(message)
    count('row message')
  }
  navigation.push.mockClear()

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
          fc
            .record({
              kind: fc.constantFrom(...KINDS),
              ending: fc.constantFrom(...ENDINGS),
              lands: fc.boolean(),
            })
            .map(fault => new NextRequestEnds(fault)),
        ],
        { maxCommands: 18 }
      ),
      fc.option(
        fc.record({
          clear: fc.boolean(),
          kind: fc.constantFrom(...KINDS),
          ending: fc.constantFrom(...ENDINGS),
          lands: fc.boolean(),
          retry: fc.option(fc.constantFrom(...ENDINGS)),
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
            // A generated history before the commands: a save that ends as the
            // chosen fault, then optionally a retry whose read fails. It reaches the
            // states a submit inherits from an earlier one (a refresh owed, a clear
            // still pending), which short random sequences seldom build.
            const { clear, kind, ending, lands, retry } = prelude
            const history: fc.AsyncCommand<Model, Real>[] = [
              ...(clear ? [new Clear('slack-signing-secret')] : []),
              new ChangeSetting(false),
              new NextRequestEnds({ kind, ending, lands }),
              new Submit(),
              new Settle(),
              ...(retry
                ? [
                    new NextRequestEnds({ kind: 'read', ending: retry, lands: false }),
                    new Submit(),
                    new Settle(),
                  ]
                : []),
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
  // Witness: every command kind, every request kind and every ending ran, and both
  // the success path and a message row were checked at rest.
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
  ]) {
    expect(counts[name] ?? 0, name).toBeGreaterThan(0)
  }
}, 240000)

it('M2 R68: a refused token replacement and another 4xx spec refusal keep the refusal sentence', async () => {
  await withFixedModel(async (model, real) => {
    await applyFixedCommands(
      [
        new Replace('telegram-bot-token'),
        new ChangeSetting(false),
        new NextRequestEnds({
          kind: 'credential write',
          ending: '409 slack_app_shared',
          lands: false,
        }),
        new NextRequestEnds({ kind: 'spec', ending: 'refused 4xx', lands: false }),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    expect(saveMessage()).toContain(PROVIDER_TRANSITION_TEXT)
    expect(saveMessage()).toContain(`Telegram bot token was not saved: ${SLACK_APP_SHARED_TEXT}`)
  })
})

it('M2 R69: a refused token replacement and an unknown spec outcome keep the refusal sentence', async () => {
  await withFixedModel(async (model, real) => {
    await applyFixedCommands(
      [
        new Replace('telegram-bot-token'),
        new ChangeSetting(false),
        new NextRequestEnds({
          kind: 'credential write',
          ending: '400 slack_bot_token_rejected',
          lands: false,
        }),
        new NextRequestEnds({ kind: 'spec', ending: 'no answer', lands: false }),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    expect(saveMessage()).toContain('Channel settings may not have been saved:')
    expect(saveMessage()).toContain(`Telegram bot token was not saved: ${SLACK_BOT_REJECTED_TEXT}`)
  })
})

it('M2 R70: a refused token replacement and a failed refresh keep the refusal sentence', async () => {
  await withFixedModel(async (model, real) => {
    await applyFixedCommands(
      [
        new Replace('telegram-bot-token'),
        new ChangeSetting(false),
        new NextRequestEnds({
          kind: 'credential write',
          ending: '409 slack_app_shared',
          lands: false,
        }),
        new NextRequestEnds({ kind: 'read', ending: '5xx', lands: false }),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    expect(saveMessage()).toContain(
      'Channel settings were saved, but the authoritative refresh failed.'
    )
    expect(saveMessage()).toContain(`Telegram bot token was not saved: ${SLACK_APP_SHARED_TEXT}`)
  })
})

it('M2 R72: saved credentials and a one-app refused spec show the refusal without Retry Save', async () => {
  await withFixedModel(async (model, real) => {
    await applyFixedCommands(
      [
        new Replace('slack-signing-secret'),
        new ChangeSetting(false),
        new NextRequestEnds({
          kind: 'spec',
          ending: '409 slack_app_shared',
          lands: false,
        }),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    expect(saveMessage()).toBe(
      `Credential changes were saved, but channel settings were not: 409 Conflict - ${SLACK_APP_SHARED_TEXT}`
    )
    expect(saveMessage()).not.toContain('Retry Save')
  })
})

it('M2 R73: a failed credential and a one-app refused spec show both, with no Retry Save', async () => {
  await withFixedModel(async (model, real) => {
    await applyFixedCommands(
      [
        new Replace('telegram-bot-token'),
        new ChangeSetting(false),
        new NextRequestEnds({
          kind: 'credential write',
          ending: 'refused 4xx',
          lands: false,
        }),
        new NextRequestEnds({
          kind: 'spec',
          ending: '400 slack_bot_token_rejected',
          lands: false,
        }),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    expect(saveMessage()).toContain('Some credential changes failed: Telegram bot token,')
    expect(saveMessage()).toContain(SLACK_BOT_REJECTED_TEXT)
    expect(saveMessage()).not.toContain('Retry Save')
  })
})

it('M2 R77: a refused credential and a one-app refused spec show both, with no Retry Save', async () => {
  await withFixedModel(async (model, real) => {
    await applyFixedCommands(
      [
        new Replace('telegram-bot-token'),
        new ChangeSetting(false),
        new NextRequestEnds({
          kind: 'credential write',
          ending: '409 slack_app_shared',
          lands: false,
        }),
        new NextRequestEnds({
          kind: 'spec',
          ending: '400 slack_bot_token_rejected',
          lands: false,
        }),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    expect(saveMessage()).toContain(SLACK_BOT_REJECTED_TEXT)
    expect(saveMessage()).toContain(`Telegram bot token was not saved: ${SLACK_APP_SHARED_TEXT}`)
    expect(saveMessage()).not.toContain('Retry Save')
  })
})

it('M2 R108: a refused token, an accepted spec and an invalidated clear keep the refusal sentence', async () => {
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
        new NextRequestEnds({
          kind: 'credential write',
          ending: '409 slack_app_shared',
          lands: false,
        }),
        new Submit(),
        new Settle(),
      ],
      model,
      real
    )
    expect(saveMessage()).toBe(
      'Channel settings were saved, but credential changes are no longer valid for: Slack Signing Secret. ' +
        `Telegram bot token was not saved: ${SLACK_APP_SHARED_TEXT}`
    )
    expect(saveMessage()).not.toContain('Retry Save')
  })
})

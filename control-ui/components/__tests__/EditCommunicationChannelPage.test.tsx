import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse } from 'yaml'
import { ToastProvider } from '@components/Toast'
import EditCommunicationChannelPage from '../../app/communication-channels/[name]/edit/page'
import * as api from '../../lib/api'

const navigation = vi.hoisted(() => ({
  params: { name: 'teams-channel' },
  push: vi.fn(),
}))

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
    apiSend: vi.fn().mockResolvedValue({}),
    getAgentTeams: vi.fn().mockResolvedValue({ items: [] }),
    getAgentUsers: vi.fn().mockResolvedValue({ items: [] }),
    getAdminTeams: vi.fn().mockResolvedValue({ items: [] }),
    getAdminUsers: vi.fn().mockResolvedValue({ items: [] }),
  }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  navigation.params = { name: 'teams-channel' }
})

type ChannelSpec = Record<string, unknown>

/**
 * Error fixtures. Each is the status and body a control-api route sends, turned
 * into the error `apiSend` throws by the real `formatApiError`. The producer is
 * named beside each fixture; when a route text changes, its control-api test
 * turns red and the copy here is updated in the same change.
 */
function answer(status: number, statusText: string, body: Record<string, unknown>): Error {
  return api.formatApiError(new Response(null, { status, statusText }), JSON.stringify(body))
}
/** F-SHARED: `sendSlackAppCheckRefusal`, control-api/src/routes/admin/communicationChannelCredentials.ts. */
const SLACK_APP_SHARED_TEXT =
  'This channel\'s bot token belongs to the same Slack app as the External channel "other-channel". ' +
  'Each External channel needs its own Slack app. Enter the bot token of another Slack app in this ' +
  "channel's credentials and save again, or replace the bot token of the channel named here."
const slackAppShared = () =>
  answer(409, 'Conflict', {
    code: 'slack_app_shared',
    error: SLACK_APP_SHARED_TEXT,
    conflictingChannels: ['channels/other-channel'],
  })
const SHARED_ERROR =
  'This channel\'s bot token belongs to the same Slack app as the External Channel "other-channel". ' +
  'Each External Channel needs its own Slack app. Enter the bot token of another Slack app in the ' +
  'Provider step and save again, or replace the bot token of "other-channel".'
/** F-REJECTED: `sendSlackAppCheckRefusal`, same file. */
const SLACK_BOT_REJECTED_TEXT = "Slack rejected this channel's bot token: token_revoked."
const slackBotTokenRejected = () =>
  answer(400, 'Bad Request', {
    code: 'slack_bot_token_rejected',
    error: SLACK_BOT_REJECTED_TEXT,
    providerError: 'token_revoked',
  })
const REJECTED_ERROR = `${SLACK_BOT_REJECTED_TEXT} Enter a valid bot token in the Provider step and save again.`
/** F-UNAVAILABLE: `sendSlackAppCheckRefusal`, same file. */
const SLACK_APP_CHECK_TEXT =
  'control-api could not check that no other External channel uses the same Slack app: Slack ' +
  'gave no usable answer, or control-api could not list the other External channels or read ' +
  'the credentials Secret of one of them. This request saved nothing. Try again.'
const slackAppCheckUnavailable = () =>
  answer(503, 'Service Unavailable', {
    code: 'slack_app_check_unavailable',
    error: SLACK_APP_CHECK_TEXT,
  })
const APP_CHECK_ERROR =
  'Evenfire could not check whether another External Channel uses the same Slack app. Try again in a moment.'
/** F-SCOPE: `sendSlackEmailPermissionRefusal`, control-api/src/routes/admin/resources.ts. */
const SLACK_SCOPE_TEXT =
  'The channel was not saved: its Slack app does not have the users:read.email permission, so it ' +
  'cannot be set to "Everyone in Evenfire". Add the permission, reinstall the app and save the bot ' +
  'token again. In a workspace your company does not administer, choose "Only selected members and teams".'
const slackScopeRequired = () =>
  answer(409, 'Conflict', { code: 'slack_email_permission_required', error: SLACK_SCOPE_TEXT })
/** F-SCOPE-UNAVAILABLE: `sendSlackEmailPermissionRefusal`, same file. */
const SLACK_SCOPE_CHECK_TEXT =
  'control-api could not check that the Slack app of this channel has the users:read.email ' +
  'permission: Slack gave no usable answer, or control-api could not read the credentials Secret of ' +
  'this channel. This request saved nothing. Try again.'
const slackScopeCheckUnavailable = () =>
  answer(503, 'Service Unavailable', {
    code: 'slack_email_permission_check_unavailable',
    error: SLACK_SCOPE_CHECK_TEXT,
  })
const SCOPE_CHECK_ERROR =
  "Evenfire could not check whether this channel's Slack app has the users:read.email permission. Try again in a moment."
/** F-ASCII: `validateCommunicationChannelCredentials`, communicationChannelCredentials.ts. */
const SLACK_BOT_TOKEN_ASCII_TEXT =
  'credentials["slack-bot-token"] must contain only printable ASCII characters and no spaces'
const slackBotTokenNotAscii = () =>
  answer(400, 'Bad Request', { error: SLACK_BOT_TOKEN_ASCII_TEXT })
/**
 * F-FOREIGN: `communicationChannelCredentialsSecretRefError`
 * (control-api/src/routes/admin/communicationChannelSpecHelpers.ts), sent by
 * `sendForeignSecretRefError` in communicationChannelCredentials.ts.
 */
function foreignSecretRefText(channel: string, refName: string): string {
  const ownName = `cc-${channel}-credentials`
  return (
    `CommunicationChannel "${channel}" must reference the credentials Secret "${ownName}": ` +
    `"spec.credentialsSecretRef" names "${refName}". The channel reader is granted access to no other ` +
    'Secret. Set "spec.credentialsSecretRef" to ' +
    `{"name":"${ownName}"} with a PUT of the channel, after creating that Secret with the ` +
    'provider credentials of the channel, or omit it on create and supply a "credentials" envelope.'
  )
}
const foreignSecretRef = (channel: string, refName: string) =>
  answer(409, 'Conflict', {
    code: 'communication_channel_credentials_secret_ref_foreign',
    error: foreignSecretRefText(channel, refName),
  })
/** F-REQUIRED: `providerTransitionIssue`, control-api/src/routes/admin/resources.ts. */
const credentialRefusals = Object.values(
  (
    JSON.parse(
      readFileSync(
        resolve(__dirname, '../../../tests/contracts/control-ui-error-codes.json'),
        'utf8'
      )
    ) as { communicationChannel: Record<string, { body: Record<string, unknown> }> }
  ).communicationChannel
).map(({ body }) => body)
function providerRequired(key: string, provider: string): Error {
  const sentence = `credentials["${key}"] is required to enable the ${provider} provider on this CommunicationChannel`
  const body = credentialRefusals.find(({ error }) => error === sentence)
  if (!body) throw new Error(`the contract has no refusal for ${key}`)
  return answer(400, 'Bad Request', body)
}
/**
 * F-CHANGED: the `K8sConflictError` branch of the CommunicationChannel PUT in
 * resources.ts, sent before anything is stored. The page shows its own text for
 * the `resource_changed` reason.
 */
const resourceChanged = () =>
  answer(409, 'Conflict', { error: 'conflict', reason: 'resource_changed' })
const CHANGED_ERROR = 'This channel changed while it was being saved. Save again.'
/** F-CRD: `sendPrunedProviderSettingError`, resources.ts, sent after the write. */
const CRD_OUTDATED_TEXT =
  'CommunicationChannel spec.slackSettings.replyInThreads was not persisted by Kubernetes. ' +
  'Apply the latest clerum-crds before creating or updating this provider.'
const crdOutdated = () =>
  answer(409, 'Conflict', {
    code: 'communication_channel_crd_outdated',
    error: CRD_OUTDATED_TEXT,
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

const MINIKUBE_CHANNEL = parse(
  readFileSync(
    resolve(__dirname, '../../../deploy/overlays/minikube/instances/communicationchannel.yaml'),
    'utf8'
  )
) as { spec: ChannelSpec }

function mockChannel(name: string, spec: ChannelSpec, annotations?: Record<string, string>) {
  navigation.params = { name }
  vi.mocked(api.apiGet).mockImplementation(async path => {
    if (path === '/api/v1/admin/hosts') {
      return { items: [{ metadata: { name: 'agent-a' } }] }
    }
    if (path === `/api/v1/admin/communication-channels/${name}`) {
      return {
        item: {
          metadata: { name, namespace: 'channels', ...(annotations ? { annotations } : {}) },
          spec: { access: { users: [], teams: [] }, hostRef: 'agent-a', ...spec },
        },
      }
    }
    return { items: [] }
  })
}

async function renderLoadedPage() {
  render(
    <ToastProvider>
      <EditCommunicationChannelPage />
    </ToastProvider>
  )
  await waitFor(() => {
    expect(screen.queryByText('Loading communication channel...')).not.toBeInTheDocument()
  })
  fireEvent.click(await screen.findByRole('button', { name: /Provider/ }))
}

function selectProvider(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Communication channel provider' }))
  fireEvent.click(screen.getByRole('option', { name }))
}

const SLACK_CHANNEL_SPEC: ChannelSpec = {
  credentialsSecretRef: { name: 'cc-slack-channel-credentials' },
  slackSettings: { botHandle: 'Evenfire', replyOnlyWhenMentioned: true },
}

/** A Telegram-only channel that still carries a leftover Slack label annotation. */
const LABELLED_TELEGRAM_CHANNEL = 'telegram-labelled'
const LABELLED_TELEGRAM_SPEC: ChannelSpec = {
  telegramSettings: { botHandle: '@ops_bot', replyOnlyWhenMentioned: false },
}
const STALE_SLACK_LABEL = { 'clerum.io/slack-bot-label': 'Evenfire' }
/**
 * The Request URL that channel would get if the gate let an annotation through:
 * base64url of {"namespace":"channels","name":"telegram-labelled"}, which is what
 * the reader decodes. Written out rather than derived so a change to either the
 * gate or the encoding has to be looked at.
 */
const LABELLED_TELEGRAM_REQUEST_URL =
  'https://webhook.example.com/webhooks/slack/slack%3AeyJuYW1lc3BhY2UiOiJjaGFubmVscyIsIm5hbWUiOiJ0ZWxlZ3JhbS1sYWJlbGxlZCJ9'

function saveErrorPart(selector: 'strong' | 'span'): string {
  const cards = screen
    .queryAllByRole('alert')
    .filter(element => !element.closest('.cu-channel-credentials'))
  expect(cards.length).toBeLessThanOrEqual(1)
  return cards[0]?.querySelector(selector)?.textContent ?? ''
}

/** What the save left: the title of its error. */
function saveTitle(): string {
  return saveErrorPart('strong')
}

/** The text of the error, under its title. */
function saveMessage(): string {
  return saveErrorPart('span')
}

describe('EditCommunicationChannelPage', () => {
  it('renders Teams setup details and confirmed conversation metadata', async () => {
    vi.mocked(api.apiGet).mockImplementation(async path => {
      if (path === '/api/v1/admin/hosts') {
        return { items: [{ metadata: { name: 'agent-a' } }] }
      }
      if (path === '/api/v1/admin/communication-channels/teams-channel') {
        return {
          item: {
            metadata: { name: 'teams-channel', namespace: 'channels' },
            spec: {
              access: { users: [], teams: [] },
              hostRef: 'agent-a',
              credentialsSecretRef: { name: 'cc-teams-channel-credentials' },
              teamsSettings: {
                appName: 'evenfire',
                appId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82',
                tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
              },
              teams: [
                {
                  channelId: '19:channel@thread.tacv2',
                  tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
                  conversationType: 'channel',
                  title: 'General',
                  confirmedAt: '2026-07-10T12:00:00Z',
                },
              ],
            },
          },
        }
      }
      return { items: [] }
    })

    render(
      <ToastProvider>
        <EditCommunicationChannelPage />
      </ToastProvider>
    )

    await waitFor(() => {
      expect(screen.queryByText('Loading communication channel...')).not.toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: /Provider/ }))
    expect(screen.getByText('Teams Request URL')).toBeInTheDocument()
    // Scoped to the readonly value field: the placeholder command block below
    // also renders this same path as part of its (marker-origin) endpoint.
    const requestUrlValue = document.querySelector('.cu-readonly-field.cu-copy-field__value')
    expect(requestUrlValue?.textContent ?? '').toMatch(/\/webhooks\/teams\//)
    expect(screen.getByText('General')).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: 'Channel' })).toBeInTheDocument()
  })
})

describe('EditCommunicationChannelPage without the Slack email permission', () => {
  it('says that the channel cannot be opened to everyone, and disables no option', async () => {
    mockChannel('slack-channel', SLACK_CHANNEL_SPEC)
    const answerOther = vi.mocked(api.apiGet).getMockImplementation()!
    vi.mocked(api.apiGet).mockImplementation(async path =>
      path === '/api/v1/admin/communication-channels/slack-channel/slack-email-permission'
        ? { state: 'missing' }
        : answerOther(path)
    )
    await renderLoadedPage()
    const link = await screen.findByRole('link', { name: 'Turn on email linking' })
    expect(link.closest('[role="status"]')).toHaveTextContent(
      'the channel cannot be opened to "Everyone in Evenfire". A channel that is already open stays open.'
    )
    fireEvent.click(screen.getByRole('button', { name: /Access/ }))
    expect(await screen.findByRole('radio', { name: 'Everyone in Evenfire' })).toBeEnabled()
    expect(screen.getByRole('radio', { name: 'Only selected members and teams' })).toBeEnabled()
  })
})

describe('EditCommunicationChannelPage channel credentials', () => {
  const TELEGRAM_ONLY_CHANNEL = 'jose-tg'
  const TELEGRAM_ONLY_SPEC: ChannelSpec = {
    credentialsSecretRef: { name: 'cc-jose-tg-credentials' },
    telegramSettings: { botHandle: '@ops_bot' },
  }

  /** The panel's own copy for a stored-key read that failed, written out rather
   *  than imported: this copy is the fix, so a reworded panel must fail here. */
  const STORED_KEYS_ERROR =
    'Could not check which credentials are stored. You can still rotate a value; deleting one needs a successful read.'

  function credentialReadCount(name: string): number {
    return vi
      .mocked(api.apiGet)
      .mock.calls.filter(
        ([path]) => path === `/api/v1/admin/communication-channels/${name}/credentials`
      ).length
  }

  /** Like mockChannel, but also answers the per-channel credentials read.
   *  Pass an Error to make that read fail, or an array to answer successive
   *  reads in order (the last entry answers every read after it). */
  function mockChannelCredentials(name: string, spec: ChannelSpec, credentials: unknown) {
    navigation.params = { name }
    const answers = Array.isArray(credentials) ? [...credentials] : [credentials]
    vi.mocked(api.apiGet).mockImplementation(async path => {
      if (path === '/api/v1/admin/hosts') {
        return { items: [{ metadata: { name: 'agent-a' } }] }
      }
      if (path === `/api/v1/admin/communication-channels/${name}/credentials`) {
        const answer = answers.length > 1 ? answers.shift() : answers[0]
        if (answer instanceof Error) throw answer
        return answer
      }
      if (path === `/api/v1/admin/communication-channels/${name}`) {
        return {
          item: {
            metadata: { name, namespace: 'channels' },
            spec: { access: { users: [], teams: [] }, hostRef: 'agent-a', ...spec },
          },
        }
      }
      return { items: [] }
    })
  }

  it('marks only the keys the channel Secret holds, without returning their values', async () => {
    // The channel has a Secret, but it holds a Telegram token only. Inferring
    // per-field state from the Secret's existence rendered both Slack fields as
    // populated, so a half-configured channel read as configured.
    mockChannelCredentials(TELEGRAM_ONLY_CHANNEL, TELEGRAM_ONLY_SPEC, {
      name: TELEGRAM_ONLY_CHANNEL,
      secretName: 'cc-jose-tg-credentials',
      namespace: 'channels',
      keys: ['telegram-bot-token'],
    })
    await renderLoadedPage()

    await waitFor(() => {
      expect(
        screen.getByText('A value is stored. Leave this field blank to keep it.')
      ).toBeVisible()
    })
    expect(screen.getByLabelText('Telegram bot token')).toHaveValue('')

    selectProvider('Slack')
    const signingSecret = screen.getByLabelText('Slack Signing Secret') as HTMLInputElement
    expect(signingSecret.value).not.toBe('**********')
    expect(signingSecret.value).toBe('')
    expect(signingSecret.placeholder).toBe('signing secret')
    const botToken = screen.getByLabelText('Slack Bot User OAuth Token') as HTMLInputElement
    expect(botToken.value).toBe('')
    expect(botToken.placeholder).toBe('xoxb-…')
  })

  it('renders no credentials as empty when the Secret holds nothing', async () => {
    mockChannelCredentials(TELEGRAM_ONLY_CHANNEL, TELEGRAM_ONLY_SPEC, {
      name: TELEGRAM_ONLY_CHANNEL,
      secretName: 'cc-jose-tg-credentials',
      namespace: 'channels',
      keys: [],
    })
    await renderLoadedPage()

    await waitFor(() => expect(screen.getByLabelText('Telegram bot token')).toBeEnabled())
    const telegramToken = screen.getByLabelText('Telegram bot token') as HTMLInputElement
    expect(telegramToken.value).toBe('')
    expect(telegramToken.placeholder).toBe('123456789:ABCDEF…')
  })

  it('says the credentials read failed instead of reporting them as empty or pending', async () => {
    // A denied or failed read says nothing about what is stored, so the empty
    // state would report "no credentials" on a channel that has them. The
    // pending state is just as wrong once the request is over: the panel
    // disables every control while it believes a read is in flight, so
    // swallowing the error left the whole panel dead, silently, until a reload
    // — which repeats the failure whenever the cause is not transient.
    mockChannelCredentials(
      TELEGRAM_ONLY_CHANNEL,
      TELEGRAM_ONLY_SPEC,
      new Error('secrets is forbidden')
    )
    await renderLoadedPage()

    await waitFor(() => {
      expect(screen.getByText(STORED_KEYS_ERROR)).toBeInTheDocument()
    })
    // The cause reaches the operator rather than being discarded with the
    // rejected promise.
    expect(screen.getByText('secrets is forbidden')).toBeInTheDocument()

    const telegramToken = screen.getByLabelText('Telegram bot token') as HTMLInputElement
    expect(telegramToken.getAttribute('aria-busy')).toBe(null)
    expect(telegramToken.value).toBe('')
    expect(telegramToken.placeholder).toBe('Stored value unknown')
    // Rotation still works: a PUT overwrites whatever is there and needs to
    // know nothing about it. Deleting an invisible key does not.
    expect(telegramToken).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Clear Telegram bot token' })).toBeDisabled()
    // The page itself still loaded: the read failure is scoped to the panel.
    expect(screen.getByLabelText(/Telegram bot handle/)).toHaveValue('@ops_bot')
  })

  it('retries the credentials read from the panel and recovers', async () => {
    // The failure is reachable from a control-ui newer than control-api (404 on
    // this route, a window on every rolling update) or any transient apiserver
    // failure, so the way out has to be cheaper than a page reload.
    mockChannelCredentials(TELEGRAM_ONLY_CHANNEL, TELEGRAM_ONLY_SPEC, [
      new Error('secrets is forbidden'),
      {
        name: TELEGRAM_ONLY_CHANNEL,
        secretName: 'cc-jose-tg-credentials',
        namespace: 'channels',
        keys: ['telegram-bot-token'],
      },
    ])
    await renderLoadedPage()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    })
    expect(credentialReadCount(TELEGRAM_ONLY_CHANNEL)).toBe(1)

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => {
      expect(
        screen.getByText('A value is stored. Leave this field blank to keep it.')
      ).toBeVisible()
    })
    expect(credentialReadCount(TELEGRAM_ONLY_CHANNEL)).toBe(2)
    expect(screen.queryByText(STORED_KEYS_ERROR)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('treats an unusable credentials response as a failed read, not as no credentials', async () => {
    // 200 with a body that carries no key list is exactly as uninformative as a
    // rejection, and parked the panel in the same permanent pending state.
    mockChannelCredentials(TELEGRAM_ONLY_CHANNEL, TELEGRAM_ONLY_SPEC, {
      name: TELEGRAM_ONLY_CHANNEL,
      namespace: 'channels',
    })
    await renderLoadedPage()

    await waitFor(() => {
      expect(screen.getByText(STORED_KEYS_ERROR)).toBeInTheDocument()
    })
    expect(
      screen.getByText('The credentials response did not list the stored keys.')
    ).toBeInTheDocument()
    const telegramToken = screen.getByLabelText('Telegram bot token') as HTMLInputElement
    expect(telegramToken.placeholder).toBe('Stored value unknown')
    expect(telegramToken).toBeEnabled()
  })

  it('retries an authoritative refresh without resending a successful credential change', async () => {
    navigation.params = { name: TELEGRAM_ONLY_CHANNEL }
    let channelReads = 0
    vi.mocked(api.apiGet).mockImplementation(async path => {
      if (path === '/api/v1/admin/hosts') {
        return { items: [{ metadata: { name: 'agent-a' } }] }
      }
      if (path === `/api/v1/admin/communication-channels/${TELEGRAM_ONLY_CHANNEL}/credentials`) {
        return { keys: ['telegram-bot-token'] }
      }
      if (path === `/api/v1/admin/communication-channels/${TELEGRAM_ONLY_CHANNEL}`) {
        channelReads += 1
        if (channelReads === 3) throw new Error('refresh unavailable')
        return {
          item: {
            metadata: { name: TELEGRAM_ONLY_CHANNEL, namespace: 'channels' },
            spec: {
              access: { users: [], teams: [] },
              hostRef: 'agent-a',
              ...TELEGRAM_ONLY_SPEC,
            },
          },
        }
      }
      return { items: [] }
    })
    await renderLoadedPage()

    fireEvent.change(screen.getByLabelText('Telegram bot token'), {
      target: { value: 'replacement-token' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('authoritative refresh failed')
    )
    expect(api.apiSend).toHaveBeenCalledTimes(1)
    expect(api.apiSend).toHaveBeenCalledWith(
      'PUT',
      `/api/v1/admin/communication-channels/${TELEGRAM_ONLY_CHANNEL}/credentials`,
      { 'telegram-bot-token': 'replacement-token' }
    )

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(navigation.push).toHaveBeenCalledWith('/external-channels'))
    expect(api.apiSend).toHaveBeenCalledTimes(1)
  })

  it('retries only the failed credential operation after a partial parent Save', async () => {
    const channel = 'partial-credential-save'
    mockChannelCredentials(channel, SLACK_CHANNEL_SPEC, { keys: [] })
    let failedBotTokenOnce = false
    vi.mocked(api.apiSend).mockImplementation(async (_method, path, body) => {
      if (
        path.endsWith('/credentials') &&
        typeof body === 'object' &&
        body !== null &&
        'slack-bot-token' in body &&
        !failedBotTokenOnce
      ) {
        failedBotTokenOnce = true
        throw new Error('bot token write failed')
      }
      return {}
    })
    await renderLoadedPage()
    selectProvider('Slack')
    fireEvent.change(screen.getByLabelText('Slack Signing Secret'), {
      target: { value: 'signing-secret-draft' },
    })
    fireEvent.change(screen.getByLabelText('Slack Bot User OAuth Token'), {
      target: { value: 'bot-token-draft' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() =>
      expect(saveMessage()).toBe('Slack Bot User OAuth Token save failed: bot token write failed.')
    )
    expect(screen.getByRole('alert')).not.toHaveTextContent('Retry Save')
    expect(api.apiSend).toHaveBeenCalledTimes(2)
    expect(api.apiSend).toHaveBeenNthCalledWith(
      1,
      'PUT',
      `/api/v1/admin/communication-channels/${channel}/credentials`,
      { 'slack-signing-secret': 'signing-secret-draft' }
    )
    expect(api.apiSend).toHaveBeenNthCalledWith(
      2,
      'PUT',
      `/api/v1/admin/communication-channels/${channel}/credentials`,
      { 'slack-bot-token': 'bot-token-draft' }
    )
    expect(screen.queryByText('signing-secret-draft')).not.toBeInTheDocument()
    expect(screen.queryByText('bot-token-draft')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(navigation.push).toHaveBeenCalledWith('/external-channels'))
    expect(api.apiSend).toHaveBeenCalledTimes(3)
    expect(api.apiSend).toHaveBeenNthCalledWith(
      3,
      'PUT',
      `/api/v1/admin/communication-channels/${channel}/credentials`,
      { 'slack-bot-token': 'bot-token-draft' }
    )
  })

  it('describes credential-only failures without claiming channel settings were saved', async () => {
    const channel = 'credential-only-failure'
    mockChannelCredentials(channel, SLACK_CHANNEL_SPEC, { keys: [] })
    vi.mocked(api.apiSend).mockRejectedValue(new Error('credential write failed'))
    await renderLoadedPage()
    selectProvider('Slack')
    fireEvent.change(screen.getByLabelText('Slack Bot User OAuth Token'), {
      target: { value: 'bot-token-draft' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    const alert = await screen.findByRole('alert')
    expect(saveTitle()).toBe('The credentials may not have been saved')
    expect(saveMessage()).toBe('Slack Bot User OAuth Token save failed: credential write failed.')
    expect(alert).not.toHaveTextContent(/channel settings were saved/i)
    expect(api.apiSend).toHaveBeenCalledTimes(1)
    expect(navigation.push).not.toHaveBeenCalled()
  })

  it('retains credential and refresh failures in the same save error', async () => {
    const channel = 'credential-and-refresh-failure'
    navigation.params = { name: channel }
    let channelReads = 0
    vi.mocked(api.apiGet).mockImplementation(async path => {
      if (path === '/api/v1/admin/hosts') {
        return { items: [{ metadata: { name: 'agent-a' } }] }
      }
      if (path === `/api/v1/admin/communication-channels/${channel}/credentials`) {
        return { keys: [] }
      }
      if (path === `/api/v1/admin/communication-channels/${channel}`) {
        channelReads += 1
        if (channelReads === 3) throw new Error('authoritative channel refresh failed')
        return {
          item: {
            metadata: { name: channel, namespace: 'channels' },
            spec: { access: { users: [], teams: [] }, hostRef: 'agent-a', ...SLACK_CHANNEL_SPEC },
          },
        }
      }
      return { items: [] }
    })
    vi.mocked(api.apiSend).mockRejectedValue(new Error('credential write failed'))
    await renderLoadedPage()
    selectProvider('Slack')
    fireEvent.change(screen.getByLabelText('Slack Bot User OAuth Token'), {
      target: { value: 'bot-token-draft' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    const alert = await screen.findByRole('alert')
    expect(saveTitle()).toBe('The credentials may not have been saved')
    expect(saveMessage()).toBe(
      'The authoritative refresh failed: authoritative channel refresh failed. ' +
        'Slack Bot User OAuth Token save failed: credential write failed.'
    )
    expect(alert).not.toHaveTextContent('Retry Save')
    expect(alert).toHaveTextContent(/authoritative channel refresh failed/i)
    expect(api.apiSend).toHaveBeenCalledTimes(1)
    expect(navigation.push).not.toHaveBeenCalled()
  })
})

/** Both strings are written out rather than imported: this copy IS the feature,
 *  so a reworded page must fail here instead of quietly passing. */
const EMPTY_CONVERSATIONS_COPY =
  'No conversations confirmed yet. Each user links their own by copying the verify command from their profile page and sending it in the conversation they want to link.'
/** The first sentence of the Slack mention rule: a thread the app follows alone. */
const SLACK_SOLE_THREAD_RULE =
  'In a thread this app follows alone, a follow-up that names no other bot is answered without a mention.'

describe('EditCommunicationChannelPage setup guidance', () => {
  it('reads an empty conversation list as the next step, not a broken setup', async () => {
    // A bare "No conversations have been confirmed yet." looks like the channel
    // is broken. Only the end user can confirm one, and nothing on this page
    // used to say so.
    mockChannel(LABELLED_TELEGRAM_CHANNEL, LABELLED_TELEGRAM_SPEC)
    await renderLoadedPage()

    expect(screen.getByText(EMPTY_CONVERSATIONS_COPY)).toBeInTheDocument()
  })

  it('states the thread mention rule on a Slack channel and offers no reply behavior', async () => {
    // The reader decides from the mentions and the thread, not from a stored
    // option, so the page states that rule instead of offering a switch.
    mockChannel('slack-channel', SLACK_CHANNEL_SPEC)
    await renderLoadedPage()

    // Witness: the Slack panel is rendered.
    expect(screen.getByRole('button', { name: 'Slack reply location' })).toBeInTheDocument()
    expect(screen.getByTestId('slack-mention-rule')).toHaveTextContent(SLACK_SOLE_THREAD_RULE)
    expect(screen.queryByRole('button', { name: 'Slack reply behavior' })).not.toBeInTheDocument()
    expect(
      screen.getByText(
        'Install your Slack app in the workspace, then paste the Signing Secret and Bot User OAuth token. ' +
          'The workspace is detected when a user verifies a Slack conversation.'
      )
    ).toBeInTheDocument()
  })

  it('opens a Telegram and Slack channel on the Telegram tab, without rendering the Slack panel', async () => {
    mockChannel('telegram-and-slack', {
      credentialsSecretRef: { name: 'cc-telegram-and-slack-credentials' },
      telegramSettings: { botHandle: '@ops_bot', replyOnlyWhenMentioned: true },
      slackSettings: { botHandle: 'Evenfire', replyOnlyWhenMentioned: false },
    })
    render(
      <ToastProvider>
        <EditCommunicationChannelPage />
      </ToastProvider>
    )
    await screen.findByRole('button', { name: /Provider/ })

    // Witness: the Telegram panel is rendered (hidden on the first step).
    expect(
      screen.getByRole('button', { name: 'Telegram reply behavior', hidden: true })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Slack reply location', hidden: true })
    ).not.toBeInTheDocument()
    expect(screen.queryByTestId('slack-mention-rule')).not.toBeInTheDocument()
  })

  it('keeps the Slack mention rule off a Telegram channel', async () => {
    mockChannel(LABELLED_TELEGRAM_CHANNEL, LABELLED_TELEGRAM_SPEC, STALE_SLACK_LABEL)
    await renderLoadedPage()

    // Witness: the Telegram panel is rendered.
    expect(screen.getByRole('button', { name: 'Telegram reply behavior' })).toBeInTheDocument()
    expect(screen.queryByTestId('slack-mention-rule')).not.toBeInTheDocument()
  })
})

describe('EditCommunicationChannelPage Slack app manifest', () => {
  it('renders the manifest with both request URLs when the webhook is publicly reachable', async () => {
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    mockChannel('slack-channel', SLACK_CHANNEL_SPEC)
    await renderLoadedPage()

    expect(screen.getByText('Slack App Manifest')).toBeInTheDocument()

    const manifest = screen.getByText(/display_information:/).textContent ?? ''
    const requestUrlLines = manifest
      .split('\n')
      .filter(line => line.trim().startsWith('request_url:'))
    expect(requestUrlLines).toHaveLength(2)
    expect(new Set(requestUrlLines).size).toBe(1)
    expect(requestUrlLines[0]).toContain('https://webhook.example.com/webhooks/slack/')
    expect(manifest.split('\n').filter(line => /^\s+(name|display_name):/.test(line))).toEqual([
      '  name: "Evenfire"',
      '    display_name: "Evenfire"',
    ])
  })

  it('warns instead of emitting a manifest when the Request URL is only a path', async () => {
    // No NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL and a non-app.* hostname, which is the
    // minikube case. Slack rejects a relative request_url, so a manifest here would be a broken
    // artifact and would send the operator to debug Slack's generic error.
    mockChannel('slack-channel', SLACK_CHANNEL_SPEC)
    await renderLoadedPage()

    expect(screen.getByText(/^\/webhooks\/slack\//)).toBeInTheDocument()
    expect(screen.getByText(/no public webhook address/)).toBeInTheDocument()
    expect(screen.queryByText('Slack App Manifest')).not.toBeInTheDocument()
    expect(screen.queryByText(/display_information:/)).not.toBeInTheDocument()
  })

  it('renders no manifest and no warning on a channel with no Slack provider', async () => {
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    mockChannel('teams-channel', { teamsSettings: { appName: 'evenfire' } })
    await renderLoadedPage()
    selectProvider('Slack')

    expect(screen.getByText('Slack Request URL')).toBeInTheDocument()
    expect(screen.queryByText('Slack App Manifest')).not.toBeInTheDocument()
    expect(screen.queryByText(/display_information:/)).not.toBeInTheDocument()
    expect(screen.queryByText(/no public webhook address/)).not.toBeInTheDocument()
  })

  it('names the cause and the next step instead of a bare Unavailable', async () => {
    // With the URL guard in place this is the DEFAULT state of the Slack tab, so
    // "Unavailable" with no cause, under a hint telling the operator to use a URL
    // that is not there, is the copy most operators will actually see.
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    mockChannel('teams-channel', { teamsSettings: { appName: 'evenfire' } })
    await renderLoadedPage()
    selectProvider('Slack')

    expect(screen.queryByText('Unavailable')).not.toBeInTheDocument()
    expect(screen.getByText('Available once this channel has a Slack App Name')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Enter the Slack App Name above and this channel gets its Request URL and app manifest.'
      )
    ).toBeInTheDocument()
    expect(
      screen.queryByText('Use this URL for Slack Event Subscriptions and Interactivity.')
    ).not.toBeInTheDocument()
  })

  it('offers the Request URL and manifest as soon as an App Name is typed, before any save', async () => {
    // Slack's order is manifest first, credentials second: the xoxb token only
    // exists once the app the manifest creates has been installed. Deriving the
    // manifest from the PERSISTED spec made it appear only after the operator had
    // already done, by hand, the step the manifest is for.
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    mockChannel('teams-channel', { teamsSettings: { appName: 'evenfire' } })
    await renderLoadedPage()
    selectProvider('Slack')

    expect(screen.queryByText('Slack App Manifest')).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText(/Slack App Name/), { target: { value: 'Ops Bot' } })

    expect(screen.getByText('Slack App Manifest')).toBeInTheDocument()
    const manifest = screen.getByText(/display_information:/).textContent ?? ''
    const lines = manifest.split('\n')
    expect(lines.filter(line => /^\s+(name|display_name):/.test(line))).toEqual([
      '  name: "Ops Bot"',
      '    display_name: "Ops Bot"',
    ])
    const requestUrlLines = lines.filter(line => line.trim().startsWith('request_url:'))
    expect(requestUrlLines).toHaveLength(2)
    expect(new Set(requestUrlLines).size).toBe(1)
    expect(requestUrlLines[0]).toBe(
      `    request_url: ${screen.getByText(/^https:\/\/webhook\.example\.com\/webhooks\/slack\//).textContent}`
    )
    // Nothing was persisted to get here: no PUT, and the manifest is on screen.
    expect(vi.mocked(api.apiSend)).not.toHaveBeenCalled()
  })

  it('gives a Telegram-only channel with a stale Slack label no Request URL and no manifest', async () => {
    // clerum.io/slack-bot-label is a leftover display label, not a Slack provider.
    // Seeding the draft from it made this channel render a full, copyable Request
    // URL and manifest for a Slack app that does not exist, which is the paste-the-
    // wrong-URL failure this whole page guard is for.
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    mockChannel(LABELLED_TELEGRAM_CHANNEL, LABELLED_TELEGRAM_SPEC, STALE_SLACK_LABEL)
    await renderLoadedPage()
    selectProvider('Slack')

    // The annotation still fills the visible field. The URL and the manifest are gated,
    // as are the Slack settings a save writes.
    expect(screen.getByLabelText(/Slack App Name/)).toHaveValue('Evenfire')
    expect(screen.getByText('Available once this channel has a Slack App Name')).toBeInTheDocument()
    expect(screen.queryByText(LABELLED_TELEGRAM_REQUEST_URL)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy' })).toBeDisabled()
    expect(screen.queryByText('Slack App Manifest')).not.toBeInTheDocument()
    expect(screen.queryByText(/display_information:/)).not.toBeInTheDocument()
    expect(screen.queryByText(/no public webhook address/)).not.toBeInTheDocument()
  })

  it('offers the Request URL and manifest once an App Name is typed over a stale Slack label', async () => {
    // The draft gate exists so the manifest is reachable before anything is saved:
    // Slack hands out the xoxb token only after the app the manifest creates has
    // been installed. Excluding the annotation must not cost that.
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    mockChannel(LABELLED_TELEGRAM_CHANNEL, LABELLED_TELEGRAM_SPEC, STALE_SLACK_LABEL)
    await renderLoadedPage()
    selectProvider('Slack')

    expect(screen.queryByText('Slack App Manifest')).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText(/Slack App Name/), { target: { value: 'Ops Bot' } })

    expect(screen.getByText(LABELLED_TELEGRAM_REQUEST_URL)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy' })).toBeEnabled()
    expect(screen.getByText('Slack App Manifest')).toBeInTheDocument()
    const lines = (screen.getByText(/display_information:/).textContent ?? '').split('\n')
    expect(lines.filter(line => /^\s+(name|display_name):/.test(line))).toEqual([
      '  name: "Ops Bot"',
      '    display_name: "Ops Bot"',
    ])
    expect(lines.filter(line => line.trim().startsWith('request_url:'))).toEqual([
      `    request_url: ${LABELLED_TELEGRAM_REQUEST_URL}`,
      `    request_url: ${LABELLED_TELEGRAM_REQUEST_URL}`,
    ])
    // Nothing was persisted to get here: no PUT, and the manifest is on screen.
    expect(vi.mocked(api.apiSend)).not.toHaveBeenCalled()
  })
})

describe('EditCommunicationChannelPage Teams request URL', () => {
  it('shows the Teams request URL from an unsaved draft, before any Teams settings are persisted', async () => {
    mockChannel('teams-support', { hostRef: 'agentjose' })
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')

    // Before typing, the URL should show Unavailable
    expect(screen.getByText('Unavailable')).toBeInTheDocument()
    expect(screen.queryByText(/\/webhooks\/teams\/teams%3A/)).not.toBeInTheDocument()

    await user.type(screen.getByLabelText(/^Name/), 'evenfire-bot')

    // After typing into the bot name field, the URL should appear. Scoped to
    // the readonly value field: the placeholder command block below also
    // renders this same path as part of its (marker-origin) endpoint.
    expect(screen.queryByText('Unavailable')).not.toBeInTheDocument()
    await waitFor(() => {
      const requestUrlValue = document.querySelector('.cu-readonly-field.cu-copy-field__value')
      expect(requestUrlValue?.textContent ?? '').toMatch(/\/webhooks\/teams\/teams%3A/)
    })
  })

  it('tells the operator the URL is a path when no public origin is configured', async () => {
    // Without an origin the field renders a bare path, which Teams cannot accept
    // as a Messaging endpoint. Saying "use this URL" there contradicts the
    // warning directly beneath it, so the hint has three states, not two.
    mockChannel('teams-support', { hostRef: 'agentjose' })
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')

    expect(screen.getByText('Unavailable')).toBeInTheDocument()
    expect(
      screen.getByText('Enter the Name above and this channel gets its Teams Request URL.')
    ).toBeInTheDocument()

    await user.type(screen.getByLabelText(/^Name/), 'evenfire-bot')

    // A URL now exists, but it is relative, so the hint must not claim it is usable.
    expect(
      screen.getByText(
        'This is a path, not a full URL. Prefix it with your public webhook origin before using it as the Messaging endpoint.'
      )
    ).toBeInTheDocument()
    expect(
      screen.queryByText('Use this URL as the Messaging endpoint for the Teams bot app.')
    ).not.toBeInTheDocument()
  })

  it('tells the operator to use the URL directly once a public origin is configured', async () => {
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    mockChannel('teams-support', { hostRef: 'agentjose' })
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')
    await user.type(screen.getByLabelText(/^Name/), 'evenfire-bot')

    expect(
      screen.getByText('Use this URL as the Messaging endpoint for the Teams bot app.')
    ).toBeInTheDocument()
    expect(
      screen.queryByText(
        'This is a path, not a full URL. Prefix it with your public webhook origin before using it as the Messaging endpoint.'
      )
    ).not.toBeInTheDocument()
  })

  it('does not render a Teams request URL for a channel with only the stale teams-app-name annotation', async () => {
    mockChannel(
      'telegram-channel',
      { telegramSettings: { botHandle: '@ops_bot' } },
      {
        'clerum.io/teams-app-name': 'Stale Teams Name',
      }
    )
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')

    expect(screen.getByText('Unavailable')).toBeInTheDocument()
    expect(screen.queryByText(/\/webhooks\/teams\/teams%3A/)).not.toBeInTheDocument()
  })

  it('shows the Teams request URL once an App Name is typed over a stale annotation', async () => {
    mockChannel(
      'telegram-channel',
      { telegramSettings: { botHandle: '@ops_bot' } },
      {
        'clerum.io/teams-app-name': 'Stale Teams Name',
      }
    )
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')

    expect(screen.getByText('Unavailable')).toBeInTheDocument()

    await user.type(screen.getByLabelText(/^Name/), 'New Bot Name')

    // Scoped to the readonly value field: the placeholder command block below
    // also renders this same path as part of its (marker-origin) endpoint.
    expect(screen.queryByText('Unavailable')).not.toBeInTheDocument()
    await waitFor(() => {
      const requestUrlValue = document.querySelector('.cu-readonly-field.cu-copy-field__value')
      expect(requestUrlValue?.textContent ?? '').toMatch(/\/webhooks\/teams\/teams%3A/)
    })
  })
})

/**
 * The `teams app create` command previously existed only on the create page, so
 * an operator returning to fix or recreate a saved Teams channel had no way back
 * to it -- including the repair path when a channel is recreated under a new
 * name, which only needs the Name field retyped to regenerate a correct command.
 */
describe('EditCommunicationChannelPage Teams setup command', () => {
  it('renders the create command with an absolute endpoint once the webhook origin is public', async () => {
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    mockChannel('teams-channel', {
      teamsSettings: { appName: 'evenfire', appId: '', tenantId: '' },
    })
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')

    expect(screen.getByText('Create the Teams bot')).toBeInTheDocument()
    const command = screen.getByText(/teams app create/).closest('pre')
    expect(command).toHaveTextContent('--name "evenfire"')
    expect(command).toHaveTextContent('--endpoint "https://webhook.example.com/webhooks/teams/')
    expect(command).toHaveTextContent('--env .env')
    expect(screen.getByRole('button', { name: 'Copy Teams bot create command' })).toBeEnabled()
    expect(screen.queryByText(/no public webhook origin/)).not.toBeInTheDocument()

    // Repair path: retyping the Name field, as when a channel is recreated under
    // a new name, regenerates the command with the new name and the same origin.
    await user.clear(screen.getByLabelText(/^Name/))
    await user.type(screen.getByLabelText(/^Name/), 'evenfire-bot-2')
    const updatedCommand = screen.getByText(/teams app create/).closest('pre')
    expect(updatedCommand).toHaveTextContent('--name "evenfire-bot-2"')
  })

  it('warns and still renders a placeholder-origin command when the deployment has no public webhook origin', async () => {
    // No NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL and jsdom's hostname is
    // localhost, which is the minikube case: the Teams Request URL above renders
    // as a bare path, and registering a bot against that path would point the
    // CLI at a host that does not exist -- but leaving the operator with
    // nothing to run is worse: the documented minikube workflow is to
    // substitute a real origin for the placeholder by hand, so the command
    // still renders, built from the marker origin.
    mockChannel('teams-channel', {
      teamsSettings: { appName: 'evenfire', appId: '', tenantId: '' },
    })
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')

    const warning = document.querySelector('.cu-banner--warning')
    expect(warning?.textContent ?? '').toMatch(/no public webhook origin/)
    expect(screen.getByText('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL')).toBeInTheDocument()

    const command = screen.getByText(/teams app create/).closest('pre')
    expect(command).toHaveTextContent('--name "evenfire"')
    // Pin the literal placeholder origin: this is what the operator is being
    // told to replace by hand.
    expect(command).toHaveTextContent('--endpoint "https://<public-webhook-origin>/webhooks/teams/')
    expect(screen.getByRole('button', { name: 'Copy Teams bot create command' })).toBeEnabled()
  })

  it('disables Copy on a command with a blank bot name, matching the create page', async () => {
    // hasTeamsConfigForRequestUrl is satisfied by CLIENT_ID or TENANT_ID alone,
    // so a channel with credentials but a blank Name still renders a command --
    // one that buildTeamsAppCreateCommand fills with the literal placeholder
    // <bot-name>. That placeholder must not look copyable and runnable.
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    mockChannel('teams-channel', {
      teamsSettings: { appName: '', appId: '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82', tenantId: '' },
    })
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')

    const command = screen.getByText(/teams app create/).closest('pre')
    expect(command).toHaveTextContent('--name "<bot-name>"')
    expect(screen.getByRole('button', { name: 'Copy Teams bot create command' })).toBeDisabled()

    await user.type(screen.getByLabelText(/^Name/), 'evenfire-bot')

    expect(screen.getByRole('button', { name: 'Copy Teams bot create command' })).toBeEnabled()
  })

  it('renders neither the command nor the warning until this channel has Teams config', async () => {
    // Mirrors the Slack manifest gate: a URL or a command on a channel with no
    // real Teams provider is a copyable dead end, so both wait for the draft to
    // carry actual Teams config.
    mockChannel('telegram-channel', { telegramSettings: { botHandle: '@ops_bot' } })
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')

    expect(screen.getByText('Unavailable')).toBeInTheDocument()
    expect(screen.getByText('Create the Teams bot')).toBeInTheDocument()
    expect(screen.queryByText(/teams app create/)).not.toBeInTheDocument()
    expect(screen.queryByText(/no public webhook origin/)).not.toBeInTheDocument()
  })
})

/**
 * An operator without an authenticated Teams CLI, or without a tenant that
 * permits sideloading, used to hit both assumptions unannounced, only after
 * copying the `teams app create` command. The prerequisites block exists to
 * surface both before that command, and to point at the full guide. Unlike
 * the create page, this section renders unconditionally for the Teams provider
 * (it does not wait for teamsRequestUrl), so no draft setup is needed here.
 */
describe('EditCommunicationChannelPage Teams prerequisites', () => {
  const TEAMS_GUIDE_URL =
    'https://github.com/evenfire-ai/evenfire/blob/main/docs/how-to/connect-teams.md'

  it('shows CLI install/login and the sideloading check for the Teams provider', async () => {
    mockChannel('teams-channel', { teamsSettings: { appName: 'evenfire' } })
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')

    expect(screen.getByText(/npm install -g @microsoft\/teams\.cli/)).toBeInTheDocument()
    expect(screen.getByText('teams login')).toBeInTheDocument()
    expect(screen.getByText('Sideloading: enabled')).toBeInTheDocument()
    // The point of running `teams status` at all: it proves both prerequisites
    // in one shot, and a disabled result means propagation, not breakage.
    expect(screen.getByText(/proves both prerequisites/i)).toBeInTheDocument()
    expect(screen.getByText(/not that anything is broken/i)).toBeInTheDocument()
  })

  it('links to the Teams setup guide', async () => {
    mockChannel('teams-channel', { teamsSettings: { appName: 'evenfire' } })
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')

    const link = screen.getByRole('link', { name: /Teams setup guide/i })
    expect(link).toHaveAttribute('href', TEAMS_GUIDE_URL)
    expect(link).toHaveAttribute('target', '_blank')
  })

  it('does not show the Teams prerequisites on the Slack tab', async () => {
    mockChannel('slack-channel', SLACK_CHANNEL_SPEC)
    await renderLoadedPage()

    expect(screen.queryByText('Sideloading: enabled')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Teams setup guide/i })).not.toBeInTheDocument()
  })
})

/**
 * spec.teamsSettings.appName is a free-form DISPLAY name: the CRD declares it
 * with no pattern (unlike tenantId right below it), control-api checks only
 * non-empty and 80 characters (unlike appId, which carries a UUID regex), and
 * the Teams CLI documents --name the same way. A kebab rule invented in the UI
 * mangled legitimate names as they were typed and, worse, locked an operator out
 * of saving ANY change on a channel whose stored name predated it.
 */
describe('EditCommunicationChannelPage Teams name validation', () => {
  it('keeps a free-form display name exactly as typed', async () => {
    mockChannel('teams-channel', { teamsSettings: { appName: '' } })
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')

    const nameInput = screen.getByLabelText(/^name\b/i) as HTMLInputElement
    // The placeholder is a display name, so it does not imply a kebab rule.
    expect(nameInput.placeholder).toBe('Evenfire Bot')

    await user.type(nameInput, 'My Bot')

    expect(nameInput).toHaveValue('My Bot')
  })

  it('saves an unrelated field on a channel whose stored name has a space', async () => {
    // The regression the invented rule caused: `My Bot` is a legitimate stored
    // appName, and the gate validated the whole hydrated draft, so this channel
    // could not save CLIENT_ID, access, or anything else until the name was
    // rewritten.
    mockChannel('teams-channel', { teamsSettings: { appName: 'My Bot' } })
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')

    await user.type(screen.getByLabelText(/^CLIENT_ID/), '7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82')
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.apiSend).toHaveBeenCalled())
    const [, , body] = vi.mocked(api.apiSend).mock.calls[0] as [string, string, { spec: unknown }]
    const teamsSettings = (body.spec as { teamsSettings: { appName: string; appId: string } })
      .teamsSettings
    expect(teamsSettings.appName).toBe('My Bot')
    expect(teamsSettings.appId).toBe('7e9cdb6c-87e8-4b1e-b291-76f7b8bdbe82')
  })

  it('blocks Save and does not persist a Teams bot name past the server limit', async () => {
    mockChannel('teams-channel', { teamsSettings: { appName: 'evenfire' } })
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')

    const nameInput = screen.getByLabelText(/^name\b/i) as HTMLInputElement
    await user.clear(nameInput)
    // Pasted rather than typed: 81 keystrokes through userEvent is slow, and the
    // field holds what it is given either way.
    fireEvent.change(nameInput, { target: { value: 'a'.repeat(81) } })

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    expect(
      await screen.findByText('Teams bot name must be 80 characters or fewer.')
    ).toBeInTheDocument()
    expect(saveTitle()).toBe('The channel was not saved')
    expect(api.apiSend).not.toHaveBeenCalled()
    expect(navigation.push).not.toHaveBeenCalled()
  })

  it('saves a display name typed over the previous value', async () => {
    mockChannel('teams-channel', { teamsSettings: { appName: 'evenfire' } })
    await renderLoadedPage()

    const user = userEvent.setup()
    selectProvider('Microsoft Teams')

    const nameInput = screen.getByLabelText(/^name\b/i) as HTMLInputElement
    await user.clear(nameInput)
    await user.type(nameInput, 'Evenfire Bot 2')

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.apiSend).toHaveBeenCalled())
    const [, , body] = vi.mocked(api.apiSend).mock.calls[0] as [string, string, { spec: unknown }]
    expect((body.spec as { teamsSettings: { appName: string } }).teamsSettings.appName).toBe(
      'Evenfire Bot 2'
    )
  })
})

/**
 * deleteConversation persists a full spec through persistDraft without going
 * anywhere near handleSave, so a check that lived only in handleSave let it
 * write a value Save would refuse. Both write paths use the shared draft
 * validation before sending their full-spec PUT.
 */
describe('EditCommunicationChannelPage conversation delete validation', () => {
  const TEAMS_CONVERSATION = {
    channelId: '19:channel@thread.tacv2',
    tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
    conversationType: 'channel',
    title: 'General',
    confirmedAt: '2026-07-10T12:00:00Z',
  }

  async function openTeamsProviderWithConversation(appName: string) {
    mockChannel('teams-channel', {
      teamsSettings: { appName, appId: '', tenantId: '' },
      teams: [TEAMS_CONVERSATION],
    })
    await renderLoadedPage()
    const user = userEvent.setup()
    selectProvider('Microsoft Teams')
    return user
  }

  it('deletes a conversation through the same validation as Save', async () => {
    const user = await openTeamsProviderWithConversation('My Bot')

    await user.click(screen.getByRole('button', { name: 'Actions for General' }))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
    await user.click(await screen.findByRole('button', { name: 'Delete conversation' }))

    await waitFor(() => expect(api.apiSend).toHaveBeenCalled())
    const [, , body] = vi.mocked(api.apiSend).mock.calls[0] as [string, string, { spec: unknown }]
    const spec = body.spec as { teams: unknown[]; teamsSettings: { appName: string } }
    expect(spec.teams).toEqual([])
    expect(spec.teamsSettings.appName).toBe('My Bot')
  })

  it('refuses to delete a conversation while the Name field holds a value Save would refuse', async () => {
    const user = await openTeamsProviderWithConversation('evenfire')

    const nameInput = screen.getByLabelText(/^name\b/i) as HTMLInputElement
    await user.clear(nameInput)
    fireEvent.change(nameInput, { target: { value: 'a'.repeat(81) } })

    await user.click(screen.getByRole('button', { name: 'Actions for General' }))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
    await user.click(await screen.findByRole('button', { name: 'Delete conversation' }))

    expect(
      await screen.findByText('Teams bot name must be 80 characters or fewer.')
    ).toBeInTheDocument()
    expect(saveTitle()).toBe('The channel was not saved')
    // The whole point: this path used to persist a spec Save rejects.
    expect(api.apiSend).not.toHaveBeenCalled()
  })
})

/**
 * The helper tests round-trip spec.email through the draft builder. They do
 * not cover the page → request boundary where #386 actually happened: Save
 * is a full-spec PUT, the edit page has no email controls, and control-api
 * preserves only credentialsSecretRef. If persistDraft ever built that PUT
 * without the loaded email groups, the inbox would drop out of the poll set
 * after an unrelated edit.
 */
describe('EditCommunicationChannelPage spec.email preservation on Save', () => {
  const EMAIL_GROUPS = [{ channelId: 'INBOX', emails: ['someone@example.com'] }]

  it('keeps populated spec.email in the PUT when only a modelled field is edited', async () => {
    mockChannel('inbox-channel', {
      email: EMAIL_GROUPS,
      telegram: [{ channelId: '424242', chatType: 'private' }],
      telegramSettings: { botHandle: '@bot', replyOnlyWhenMentioned: true },
    })
    await renderLoadedPage()

    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), {
      target: { value: '@new_bot' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.apiSend).toHaveBeenCalled())
    const [method, path, body] = vi.mocked(api.apiSend).mock.calls[0] as [
      string,
      string,
      { spec: { email?: unknown; telegramSettings?: { botHandle?: string } } },
    ]
    expect(method).toBe('PUT')
    expect(path).toBe('/api/v1/admin/communication-channels/inbox-channel')
    expect(body.spec.email).toEqual(EMAIL_GROUPS)
    expect(body.spec.telegramSettings?.botHandle).toBe('@new_bot')
  })
})

describe('shared channel details layout', () => {
  it.each([
    {
      provider: 'Telegram',
      spec: { telegramSettings: { botHandle: '@fixture_bot' } },
      field: 'Telegram bot token',
    },
    {
      provider: 'Slack',
      spec: { slackSettings: { botHandle: 'Fixture app' } },
      field: 'Slack Signing Secret',
    },
    {
      provider: 'Microsoft Teams',
      spec: { teamsSettings: { appName: 'Fixture bot' } },
      field: 'CLIENT_SECRET',
    },
  ])(
    'uses the same three sections and preserves $provider drafts between sections',
    async ({ provider, spec, field }) => {
      mockChannel('fixture-channel', spec)
      await renderLoadedPage()
      expect(
        screen.getByRole('button', { name: 'Communication channel provider' })
      ).toHaveTextContent(provider)
      fireEvent.change(screen.getByLabelText(field), { target: { value: 'fixture-replacement' } })
      fireEvent.click(screen.getByRole('button', { name: /Access.*Members and teams/ }))
      expect(screen.getByRole('heading', { name: 'Communication access' })).toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: 'Communication channel provider' })
      ).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /Channel.*Name and assign/ }))
      expect(screen.getByRole('textbox', { name: /Channel name/ })).toBeDisabled()
      expect(screen.getByRole('textbox', { name: /Channel name/ })).toHaveValue('fixture-channel')
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
      expect(screen.getByLabelText(field)).toHaveValue('fixture-replacement')
      expect(api.apiSend).not.toHaveBeenCalled()
    }
  )
})

describe('prevent removing the last supported channel provider', () => {
  it('does not start conversation deletion while a validated Save is pending', async () => {
    mockChannel('fixture-pending-save', {
      telegramSettings: { botHandle: '@fixture_bot' },
      telegram: [{ channelId: 'fixture-chat', title: 'Fixture chat', chatType: 'private' }],
    })
    let completeWrite!: (value: unknown) => void
    vi.mocked(api.apiSend).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          completeWrite = resolve
        })
    )
    await renderLoadedPage()
    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), {
      target: { value: '@fixture_replacement' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(api.apiSend).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.apiSend).mock.calls[0]).toEqual([
      'PUT',
      '/api/v1/admin/communication-channels/fixture-pending-save',
      expect.objectContaining({
        spec: expect.objectContaining({
          telegramSettings: expect.objectContaining({ botHandle: '@fixture_replacement' }),
        }),
      }),
    ])
    expect(screen.getByRole('button', { name: 'Saving...' })).toBeDisabled()
    expect(screen.getByLabelText(/Telegram bot handle/)).toBeDisabled()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Actions for Fixture chat' }))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(api.apiSend).toHaveBeenCalledTimes(1)
    completeWrite({})
    await waitFor(() => expect(screen.queryByText('Saving...')).not.toBeInTheDocument())
  })

  it('blocks overlapping Save during deletion and keeps last-provider validation after a failed write', async () => {
    mockChannel('fixture-pending-deletion', {
      telegramSettings: { botHandle: '@fixture_bot' },
      telegram: [{ channelId: 'fixture-chat', title: 'Fixture chat', chatType: 'private' }],
    })
    let failWrite!: (reason: Error) => void
    vi.mocked(api.apiSend).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failWrite = reject
        })
    )
    await renderLoadedPage()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Actions for Fixture chat' }))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
    await user.click(await screen.findByRole('button', { name: 'Delete conversation' }))
    await waitFor(() => expect(api.apiSend).toHaveBeenCalledTimes(1))
    const [method, path, body] = vi.mocked(api.apiSend).mock.calls[0] as [
      string,
      string,
      { spec: ChannelSpec },
    ]
    expect(method).toBe('PUT')
    expect(path).toBe('/api/v1/admin/communication-channels/fixture-pending-deletion')
    expect(body.spec).toHaveProperty('telegramSettings.botHandle', '@fixture_bot')
    expect(body.spec.telegram).toEqual([])
    expect(screen.getByRole('button', { name: 'Saving...' })).toBeDisabled()
    expect(screen.getByLabelText(/Telegram bot handle/)).toBeDisabled()
    // Exercise the handler too, independently of the disabled submit button.
    fireEvent.submit(screen.getByRole('button', { name: 'Saving...' }).closest('form')!)
    expect(api.apiSend).toHaveBeenCalledTimes(1)

    failWrite(
      api.formatApiError(
        new Response(null, { status: 400, statusText: 'Bad Request' }),
        JSON.stringify({ error: 'fixture write failed' })
      )
    )
    expect(await screen.findByText(/fixture write failed/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Actions for Fixture chat' })).toBeEnabled()
    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), { target: { value: '' } })
    await user.click(screen.getByRole('button', { name: 'Actions for Fixture chat' }))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
    await user.click(await screen.findByRole('button', { name: 'Delete conversation' }))
    expect(
      await screen.findByText('Keep at least one channel provider configured before saving.')
    ).toBeVisible()
    expect(api.apiSend).toHaveBeenCalledTimes(1)
  })

  it.each([
    {
      provider: 'Telegram',
      spec: { telegramSettings: { botHandle: '@fixture_bot' } },
      fields: [/Telegram bot handle/],
    },
    {
      provider: 'Slack',
      spec: { slackSettings: { botHandle: 'Fixture app' } },
      fields: [/Slack App Name/],
    },
    {
      provider: 'Microsoft Teams',
      spec: { teamsSettings: { appName: 'Fixture bot' } },
      fields: [/^Name/],
    },
  ])(
    'blocks Save after clearing the last $provider configuration and allows repair',
    async ({ spec, fields }) => {
      mockChannel('fixture-provider-removal', spec)
      await renderLoadedPage()
      for (const field of fields)
        fireEvent.change(screen.getByLabelText(field), { target: { value: '' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
      expect(
        await screen.findByText('Keep at least one channel provider configured before saving.')
      ).toBeVisible()
      expect(api.apiSend).not.toHaveBeenCalled()

      fireEvent.change(screen.getByLabelText(fields[0]), { target: { value: 'fixture_bot' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
      await waitFor(() =>
        expect(api.apiSend).toHaveBeenCalledWith(
          'PUT',
          '/api/v1/admin/communication-channels/fixture-provider-removal',
          expect.objectContaining({ spec: expect.any(Object) })
        )
      )
    }
  )

  it('blocks deleting the last conversation after clearing its provider identity', async () => {
    mockChannel('fixture-provider-removal', {
      telegramSettings: { botHandle: '@fixture_bot' },
      telegram: [{ channelId: 'fixture-chat', title: 'Fixture chat', chatType: 'private' }],
    })
    await renderLoadedPage()
    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), { target: { value: '' } })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Actions for Fixture chat' }))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
    await user.click(await screen.findByRole('button', { name: 'Delete conversation' }))
    expect(
      await screen.findByText('Keep at least one channel provider configured before saving.')
    ).toBeVisible()
    expect(api.apiSend).not.toHaveBeenCalled()
  })

  it('allows removing one provider when another supported provider remains', async () => {
    mockChannel('fixture-multi-provider', {
      telegramSettings: { botHandle: '@fixture_bot' },
      slackSettings: { botHandle: 'Fixture app' },
    })
    await renderLoadedPage()
    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.apiSend).toHaveBeenCalled())
    const [method, path, body] = vi.mocked(api.apiSend).mock.calls[0] as [
      string,
      string,
      { spec: ChannelSpec },
    ]
    expect(method).toBe('PUT')
    expect(path).toBe('/api/v1/admin/communication-channels/fixture-multi-provider')
    expect(body.spec).not.toHaveProperty('telegramSettings')
    expect(body.spec).toHaveProperty('slackSettings.botHandle', 'Fixture app')
  })

  it.each([
    { record: 'email-only', spec: MINIKUBE_CHANNEL.spec },
    { record: 'providerless', spec: { hostRef: 'fixture-old-agent' } },
  ])('keeps a legacy $record record editable through its direct URL', async ({ spec }) => {
    mockChannel('fixture-legacy-channel', spec)
    await renderLoadedPage()
    fireEvent.click(screen.getByRole('button', { name: /Channel.*Name and assign/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Agent\b/i }))
    fireEvent.click(screen.getByRole('option', { name: 'agent-a' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    // Another agent needs another list: this press opens it, the next sends it.
    await screen.findByRole('tab', { name: /^Members/ })
    expect(api.apiSend).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled())
    vi.mocked(api.apiSend).mockResolvedValueOnce({ accessChangeApplied: true })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.apiSend).toHaveBeenCalled())
    const [method, path, body] = vi.mocked(api.apiSend).mock.calls[0] as [
      string,
      string,
      { spec: ChannelSpec },
    ]
    expect(method).toBe('PUT')
    expect(path).toBe('/api/v1/admin/communication-channels/fixture-legacy-channel')
    expect(body.spec.hostRef).toBe('agent-a')
    expect(body.spec).not.toHaveProperty('telegramSettings')
    expect(body.spec).toEqual(expect.objectContaining({ ...spec, hostRef: 'agent-a' }))
  })
})

/**
 * S11 (X18): the page has no control for the Slack or Teams reply option and no
 * consumer of this release reads it, but Save is a full-spec PUT and control-api
 * preserves only credentialsSecretRef. A stored value is carried raw through an
 * unrelated save; an unset one stays unset. The page shows no reply-to-all
 * warning whatever the stored value.
 */
describe('EditCommunicationChannelPage stored reply option (S11)', () => {
  const TEAMS_APP_ID = '00000000-0000-4000-8000-00000000f001'
  const TEAMS_TENANT_ID = '00000000-0000-4000-8000-00000000f002'

  function storedOption(stored: boolean | undefined) {
    return stored === undefined ? {} : { replyOnlyWhenMentioned: stored }
  }

  async function savedSpec(name: string) {
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(api.apiSend).toHaveBeenCalledTimes(1))
    const [method, path, body] = vi.mocked(api.apiSend).mock.calls[0] as [
      string,
      string,
      { spec: ChannelSpec },
    ]
    expect(method).toBe('PUT')
    expect(path).toBe(`/api/v1/admin/communication-channels/${name}`)
    return body.spec
  }

  it.each([{ stored: true }, { stored: false }, { stored: undefined }])(
    'Slack: a stored reply option of $stored survives an unrelated save unchanged',
    async ({ stored }) => {
      mockChannel('slack-channel', {
        credentialsSecretRef: { name: 'cc-slack-channel-credentials' },
        slackSettings: { botHandle: 'Evenfire', ...storedOption(stored) },
      })
      await renderLoadedPage()

      expect(screen.getByTestId('slack-mention-rule')).toHaveTextContent(SLACK_SOLE_THREAD_RULE)
      expect(screen.queryByRole('button', { name: 'Slack reply behavior' })).not.toBeInTheDocument()
      expect(screen.queryByText(/replies to every message/i)).not.toBeInTheDocument()

      fireEvent.change(screen.getByLabelText(/Slack App Name/), {
        target: { value: 'Support Bot' },
      })
      const spec = await savedSpec('slack-channel')

      // Exact object: the edited handle is the witness that this is the saved
      // draft, and the option is present only when it was stored.
      expect(spec.slackSettings).toEqual({
        botHandle: 'Support Bot',
        replyInThreads: false,
        ...storedOption(stored),
      })
    }
  )

  it.each([{ stored: true }, { stored: false }, { stored: undefined }])(
    'Teams: a stored reply option of $stored survives an unrelated save unchanged',
    async ({ stored }) => {
      mockChannel('teams-channel', {
        credentialsSecretRef: { name: 'cc-teams-channel-credentials' },
        teamsSettings: {
          appName: 'evenfire',
          appId: TEAMS_APP_ID,
          tenantId: TEAMS_TENANT_ID,
          ...storedOption(stored),
        },
      })
      await renderLoadedPage()

      // Witness: the Teams panel is rendered, with no reply behavior control.
      expect(screen.getByLabelText(/^Name/)).toHaveValue('evenfire')
      expect(screen.queryByRole('button', { name: 'Reply behavior' })).not.toBeInTheDocument()

      fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'evenfire-two' } })
      const spec = await savedSpec('teams-channel')

      expect(spec.teamsSettings).toEqual({
        appName: 'evenfire-two',
        appId: TEAMS_APP_ID,
        tenantId: TEAMS_TENANT_ID,
        ...storedOption(stored),
      })
    }
  )
})

describe('EditCommunicationChannelPage label-seeded Slack channels (R3-M2)', () => {
  /** Written out, not imported: this copy is what the operator sees. */
  const LAST_PROVIDER_ERROR = 'Keep at least one channel provider configured before saving.'

  it('saves a Slack flag toggled on a label-seeded channel whose spec carries Slack settings', async () => {
    // control-api counts this channel as Slack. The save used to drop its
    // slackSettings, so a toggled flag built the same spec and nothing was saved.
    vi.stubEnv('NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL', 'https://webhook.example.com')
    mockChannel(
      'slack-legacy',
      { slackSettings: { replyOnlyWhenMentioned: true, replyInThreads: true } },
      STALE_SLACK_LABEL
    )
    await renderLoadedPage()
    selectProvider('Slack')

    // The Request URL and the manifest still ignore the annotation (V-01).
    expect(screen.getByLabelText(/Slack App Name/)).toHaveValue('Evenfire')
    expect(screen.getByText('Available once this channel has a Slack App Name')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy' })).toBeDisabled()
    expect(screen.queryByText(/^https:\/\/webhook\.example\.com\/webhooks\/slack\//)).toBeNull()
    expect(screen.queryByText('Slack App Manifest')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Slack reply location' }))
    fireEvent.click(screen.getByRole('option', { name: 'In the conversation' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.apiSend).toHaveBeenCalled())
    const [method, path, body] = vi.mocked(api.apiSend).mock.calls[0] as [
      string,
      string,
      { spec: ChannelSpec },
    ]
    expect(method).toBe('PUT')
    expect(path).toBe('/api/v1/admin/communication-channels/slack-legacy')
    expect(body.spec.slackSettings).toEqual({
      botHandle: 'Evenfire',
      replyOnlyWhenMentioned: true,
      replyInThreads: false,
    })
  })

  it('refuses to save a Telegram channel with a stale Slack label once its bot handle is cleared', async () => {
    mockChannel(LABELLED_TELEGRAM_CHANNEL, LABELLED_TELEGRAM_SPEC, STALE_SLACK_LABEL)
    await renderLoadedPage()

    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    // Witness: only draftValidationError produces this copy.
    expect(await screen.findByText(LAST_PROVIDER_ERROR)).toBeVisible()
    expect(api.apiSend).not.toHaveBeenCalled()
  })
})

describe('EditCommunicationChannelPage with a stored Slack list and no Slack settings', () => {
  const CHANNEL = 'telegram-old-slack-list'
  const SLACK_LIST = [{ channelId: 'C1', workspaceId: 'T1', userIds: ['U1'], title: 'Alpha' }]
  const SPEC: ChannelSpec = {
    telegramSettings: { botHandle: '@ops_bot', replyOnlyWhenMentioned: false },
    slack: SLACK_LIST,
  }

  it('sends the list back untouched and adds no Slack settings', async () => {
    mockChannel(CHANNEL, SPEC)
    await renderLoadedPage()

    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), {
      target: { value: '@next_bot' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.apiSend).toHaveBeenCalledTimes(1))
    const { spec } = vi.mocked(api.apiSend).mock.calls[0][2] as { spec: ChannelSpec }
    expect(spec).toHaveProperty('telegramSettings.botHandle', '@next_bot')
    expect(spec.slack).toEqual(SLACK_LIST)
    expect(spec).not.toHaveProperty('slackSettings')
  })

  it('does not count the list as the last provider', async () => {
    mockChannel(CHANNEL, SPEC)
    await renderLoadedPage()

    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    // Witness: only draftValidationError produces this copy.
    expect(
      await screen.findByText('Keep at least one channel provider configured before saving.')
    ).toBeVisible()
    expect(api.apiSend).not.toHaveBeenCalled()
  })

  it('accepts no new Slack key for a channel that has only the list', async () => {
    mockChannel(CHANNEL, SPEC)
    await renderLoadedPage()
    selectProvider('Slack')

    fireEvent.change(screen.getByLabelText('Slack Bot User OAuth Token'), {
      target: { value: 'xoxb-fixture-token' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    // Witness: the credential plan produces this copy.
    expect(
      await screen.findByText(/^Credential changes are no longer valid for: .*Slack/)
    ).toBeVisible()
    expect(api.apiSend).not.toHaveBeenCalled()
  })
})

/**
 * Z-M7: the edit page validates the readable bot list before any write, as the
 * create page does. Each case goes through the page's real Save or delete and
 * reads the PUT the page sends.
 */
describe('EditCommunicationChannelPage readable bot list (Z-M7)', () => {
  const CHANNEL = 'slack-channel'
  const CHANNEL_PATH = `/api/v1/admin/communication-channels/${CHANNEL}`
  /** Written out, not imported: this copy is what the operator sees. */
  const LEGACY_BOT_ID_ERROR =
    "B0LEGACY001 is a bot ID. Use the bot's member ID (U... or W...) from its Slack profile."
  const TELEGRAM_ALPHA = { channelId: 'chat-1', chatType: 'private', title: 'Alpha' }

  function readableBotsInput() {
    return screen.getByLabelText('Other bots the app may read')
  }

  function putCalls() {
    return vi.mocked(api.apiSend).mock.calls.filter(([method]) => method === 'PUT') as Array<
      [string, string, { spec: ChannelSpec }]
    >
  }

  it('refuses to save a legacy B... bot id before any write, and saves the member id', async () => {
    mockChannel(CHANNEL, SLACK_CHANNEL_SPEC)
    await renderLoadedPage()
    expect(api.apiGet).toHaveBeenCalledWith(CHANNEL_PATH)

    fireEvent.change(readableBotsInput(), { target: { value: 'B0LEGACY001' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    // Witness: only draftValidationError puts this copy in the save banner.
    expect(
      await screen.findByText(LEGACY_BOT_ID_ERROR, { selector: '[role="alert"] span' })
    ).toBeVisible()
    expect(api.apiSend).not.toHaveBeenCalled()

    fireEvent.change(readableBotsInput(), { target: { value: 'U012AB3CD' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.apiSend).toHaveBeenCalledTimes(1))
    const [method, path, body] = putCalls()[0]
    expect(method).toBe('PUT')
    expect(path).toBe(CHANNEL_PATH)
    expect((body.spec.slackSettings as Record<string, unknown>).readableExternalBots).toEqual([
      'U012AB3CD',
    ])
  })

  it('refuses to save a bot list that no Slack App Name would carry', async () => {
    mockChannel(CHANNEL, {
      telegramSettings: { botHandle: '@ops_bot', replyOnlyWhenMentioned: false },
    })
    await renderLoadedPage()
    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), {
      target: { value: '@next_bot' },
    })
    selectProvider('Slack')
    fireEvent.change(readableBotsInput(), { target: { value: 'U012AB3CD' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    expect(
      await screen.findByText(
        'The bots in "Other bots the app may read" are saved only with a Slack App Name. Enter the Slack App Name, or clear that list.',
        { selector: '[role="alert"] *' }
      )
    ).toBeVisible()
    expect(saveTitle()).toBe('The channel was not saved')
    expect(api.apiSend).not.toHaveBeenCalled()

    // The name in the text is the label of the field that lets the list be saved.
    fireEvent.change(screen.getByLabelText(/Slack App Name/), { target: { value: 'Evenfire' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(putCalls()).toHaveLength(1))
    expect(putCalls()[0][2].spec.slackSettings).toMatchObject({
      botHandle: 'Evenfire',
      readableExternalBots: ['U012AB3CD'],
    })
  })

  it('keeps a stored readable bot list when another field is saved', async () => {
    mockChannel(CHANNEL, {
      ...SLACK_CHANNEL_SPEC,
      slackSettings: {
        botHandle: 'Evenfire',
        replyOnlyWhenMentioned: true,
        readableExternalBots: ['U012AB3CD'],
      },
    })
    await renderLoadedPage()
    expect(readableBotsInput()).toHaveValue('U012AB3CD')

    fireEvent.change(screen.getByLabelText(/Slack App Name/), { target: { value: 'Support Bot' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.apiSend).toHaveBeenCalledTimes(1))
    const [method, path, body] = putCalls()[0]
    expect(method).toBe('PUT')
    expect(path).toBe(CHANNEL_PATH)
    expect(body.spec.slackSettings).toEqual({
      botHandle: 'Support Bot',
      replyOnlyWhenMentioned: true,
      replyInThreads: false,
      readableExternalBots: ['U012AB3CD'],
    })
  })

  it('removes the list from the saved spec when the field is emptied', async () => {
    mockChannel(CHANNEL, {
      ...SLACK_CHANNEL_SPEC,
      slackSettings: {
        botHandle: 'Evenfire',
        replyOnlyWhenMentioned: true,
        readableExternalBots: ['U012AB3CD'],
      },
    })
    await renderLoadedPage()
    expect(readableBotsInput()).toHaveValue('U012AB3CD')

    fireEvent.change(readableBotsInput(), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.apiSend).toHaveBeenCalledTimes(1))
    const [method, path, body] = putCalls()[0]
    expect(method).toBe('PUT')
    expect(path).toBe(CHANNEL_PATH)
    // buildCommunicationChannelSpec emits readableExternalBots only when the
    // list holds an id, so the full-spec PUT drops it from the CR.
    expect(body.spec.slackSettings).toEqual({
      botHandle: 'Evenfire',
      replyOnlyWhenMentioned: true,
      replyInThreads: false,
    })
  })

  it('refuses a conversation delete while the list holds a legacy bot id, as Save does', async () => {
    mockChannel(CHANNEL, {
      ...SLACK_CHANNEL_SPEC,
      telegramSettings: { botHandle: '@ops_bot', replyOnlyWhenMentioned: false },
      telegram: [TELEGRAM_ALPHA],
    })
    await renderLoadedPage()
    const user = userEvent.setup()

    async function deleteAlpha() {
      selectProvider('Telegram')
      await user.click(screen.getByRole('button', { name: 'Actions for Alpha' }))
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
      await user.click(await screen.findByRole('button', { name: 'Delete conversation' }))
    }

    selectProvider('Slack')
    fireEvent.change(readableBotsInput(), { target: { value: 'B0LEGACY001' } })
    await deleteAlpha()

    // Witness: only draftValidationError puts this copy in the save banner.
    expect(
      await screen.findByText(LEGACY_BOT_ID_ERROR, { selector: '[role="alert"] span' })
    ).toBeVisible()
    expect(api.apiSend).not.toHaveBeenCalled()

    selectProvider('Slack')
    fireEvent.change(readableBotsInput(), { target: { value: 'U012AB3CD' } })
    await deleteAlpha()

    await waitFor(() => expect(api.apiSend).toHaveBeenCalledTimes(1))
    const [method, path, body] = putCalls()[0]
    expect(method).toBe('PUT')
    expect(path).toBe(CHANNEL_PATH)
    expect(body.spec.telegram).toEqual([])
    expect((body.spec.slackSettings as Record<string, unknown>).readableExternalBots).toEqual([
      'U012AB3CD',
    ])
  })
})

describe('EditCommunicationChannelPage consecutive conversation deletes (R4-L8)', () => {
  const CHANNEL = 'teams-label-two-groups'
  const TENANT = '21e08d37-8d53-4144-87cb-557b8298aed3'
  const TEAMS_ALPHA = { channelId: '19:alpha@thread.tacv2', tenantId: TENANT, title: 'Alpha' }
  const TEAMS_BETA = { channelId: '19:beta@thread.tacv2', tenantId: TENANT, title: 'Beta' }

  /**
   * A server that stores what each PUT writes and answers every later read with
   * it, as control-api does. The channel has Telegram and two Teams
   * conversations, the legacy Teams name annotation, and no teamsSettings.
   */
  function mockStoredChannel() {
    navigation.params = { name: CHANNEL }
    let storedSpec: ChannelSpec = {
      access: { users: [], teams: [] },
      hostRef: 'agent-a',
      telegram: [{ channelId: 'fixture-chat', title: 'Fixture chat', chatType: 'private' }],
      telegramSettings: { botHandle: '@fixture_bot', replyOnlyWhenMentioned: false },
      teams: [TEAMS_ALPHA, TEAMS_BETA],
    }
    vi.mocked(api.apiGet).mockImplementation(async path => {
      if (path === '/api/v1/admin/hosts') {
        return { items: [{ metadata: { name: 'agent-a' } }] }
      }
      if (path === `/api/v1/admin/communication-channels/${CHANNEL}`) {
        return {
          item: {
            metadata: {
              name: CHANNEL,
              namespace: 'channels',
              annotations: { 'clerum.io/teams-app-name': 'Evenfire' },
            },
            spec: storedSpec,
          },
        }
      }
      return { items: [] }
    })
    vi.mocked(api.apiSend).mockImplementation(async (method, path, body) => {
      if (method === 'PUT' && path === `/api/v1/admin/communication-channels/${CHANNEL}`) {
        storedSpec = (body as { spec: ChannelSpec }).spec
      }
      return {}
    })
  }

  async function deleteTeamsConversation(title: string) {
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: `Actions for ${title}` }))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
    await user.click(await screen.findByRole('button', { name: 'Delete conversation' }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: `Actions for ${title}` })).toBeNull()
    )
  }

  function putSpecs(): ChannelSpec[] {
    return vi
      .mocked(api.apiSend)
      .mock.calls.filter(([method]) => method === 'PUT')
      .map(([, , body]) => (body as { spec: ChannelSpec }).spec)
  }

  /** Deletes Alpha, optionally reloads the page, deletes Beta; returns both PUT specs. */
  async function deleteBothConversations(reloadBetween: boolean): Promise<ChannelSpec[]> {
    mockStoredChannel()
    await renderLoadedPage()
    selectProvider('Microsoft Teams')
    await deleteTeamsConversation('Alpha')
    if (reloadBetween) {
      cleanup()
      await renderLoadedPage()
      selectProvider('Microsoft Teams')
    }
    await deleteTeamsConversation('Beta')
    await waitFor(() => expect(putSpecs()).toHaveLength(2))
    return putSpecs()
  }

  it('keeps Teams in the second delete of one page session, as a reload between the deletes does', async () => {
    const [firstInSession, secondInSession] = await deleteBothConversations(false)
    // Witness: the first PUT is the one that writes the label as Teams settings.
    expect(firstInSession.teams).toEqual([TEAMS_BETA])
    expect(firstInSession).toHaveProperty('teamsSettings.appName', 'Evenfire')

    cleanup()
    vi.clearAllMocks()
    const [, secondAfterReload] = await deleteBothConversations(true)

    expect(secondAfterReload.teams).toEqual([])
    expect(secondAfterReload).toHaveProperty('teamsSettings.appName', 'Evenfire')
    expect(secondInSession).toEqual(secondAfterReload)
  })

  it('says the delete was saved when the read-back fails', async () => {
    mockStoredChannel()
    await renderLoadedPage()
    selectProvider('Microsoft Teams')
    const loadReads = vi.mocked(api.apiGet).mock.calls.length
    vi.mocked(api.apiGet).mockRejectedValueOnce(new Error('read failed'))

    await deleteTeamsConversation('Alpha')

    expect(
      await screen.findByText(
        'Channel settings were saved, but the authoritative refresh failed. Retry Save to refresh before changing the channel again.'
      )
    ).toBeVisible()
    // Witness: the delete was written and then read back once.
    expect(putSpecs()).toHaveLength(1)
    expect(vi.mocked(api.apiGet).mock.calls.length).toBe(loadReads + 1)
  })
})

describe('EditCommunicationChannelPage stored credentials of an unconfigured provider (CX-3)', () => {
  const CHANNEL = 'slack-label-stored-keys'

  /** Answers the channel read with the stale Slack label, and the key-list read
   *  with a Secret that holds a Slack bot token. */
  function mockLabelledChannelWithStoredKeys() {
    navigation.params = { name: CHANNEL }
    vi.mocked(api.apiGet).mockImplementation(async path => {
      if (path === '/api/v1/admin/hosts') {
        return { items: [{ metadata: { name: 'agent-a' } }] }
      }
      if (path === `/api/v1/admin/communication-channels/${CHANNEL}/credentials`) {
        return { name: CHANNEL, keys: ['slack-bot-token'] }
      }
      if (path === `/api/v1/admin/communication-channels/${CHANNEL}`) {
        return {
          item: {
            metadata: { name: CHANNEL, namespace: 'channels', annotations: STALE_SLACK_LABEL },
            spec: {
              access: { users: [], teams: [] },
              hostRef: 'agent-a',
              credentialsSecretRef: { name: `cc-${CHANNEL}-credentials` },
            },
          },
        }
      }
      return { items: [] }
    })
  }

  it('clears a stored Slack key on a label-seeded channel with no Slack settings', async () => {
    // The page does not count this channel as Slack (R2-L4), but its Secret
    // holds a Slack token and the credentials API accepts the delete. Refusing
    // it at Save left the operator no way to remove the token from the page.
    mockLabelledChannelWithStoredKeys()
    await renderLoadedPage()
    selectProvider('Slack')

    const clear = screen.getByRole('button', { name: 'Clear Slack Bot User OAuth Token' })
    await waitFor(() => expect(clear).toBeEnabled())
    fireEvent.click(clear)
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() =>
      expect(api.apiSend).toHaveBeenCalledWith(
        'DELETE',
        `/api/v1/admin/communication-channels/${CHANNEL}/credentials/slack-bot-token`
      )
    )
    // The channel spec did not change, so the only write is the delete.
    expect(api.apiSend).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/credential changes are no longer valid/i)).not.toBeInTheDocument()
  })
})

type JsonPatchOperation =
  | { op: 'test'; path: string; value: unknown }
  | { op: 'add'; path: string; value: unknown }

/**
 * Applies a JSON Patch the way the API server applies host-context-controller's
 * status write: `test` compares, and `add` needs the parent of its path to exist.
 */
function applyJsonPatch<T extends object>(resource: T, patch: JsonPatchOperation[]): T {
  const next = structuredClone(resource) as Record<string, unknown>
  for (const operation of patch) {
    const segments = operation.path.split('/').slice(1)
    const key = segments.pop()!
    let parent: Record<string, unknown> = next
    for (const segment of segments) {
      const child = parent[segment]
      if (!child || typeof child !== 'object') {
        throw new Error(`JSON Patch ${operation.op} ${operation.path}: the parent does not exist`)
      }
      parent = child as Record<string, unknown>
    }
    if (operation.op === 'test') {
      if (parent[key] !== operation.value) {
        throw new Error(`JSON Patch test ${operation.path} failed`)
      }
    } else {
      parent[key] = operation.value
    }
  }
  return next as T
}

type SecretResolvedCondition = {
  type: 'SecretResolved'
  status: 'True' | 'False'
  reason: string
  message: string
  lastTransitionTime: string
}

type ChannelResource = {
  metadata: { name: string; namespace: string; resourceVersion: string }
  spec: ChannelSpec
  status?: { conditions: SecretResolvedCondition[] }
}

const STATUS_CHANNEL = 'telegram-alerts'

/**
 * The channel as control-api returns it: the stored object, unwrapped. It names
 * its own Secret, `cc-<name>-credentials`: the only name for which
 * host-context-controller writes SecretFound or SecretNotFound.
 */
function statusChannelResource(resourceVersion = '41'): ChannelResource {
  return {
    metadata: { name: STATUS_CHANNEL, namespace: 'channels', resourceVersion },
    spec: {
      access: { users: [], teams: [] },
      hostRef: 'agent-a',
      credentialsSecretRef: { name: `cc-${STATUS_CHANNEL}-credentials` },
      telegramSettings: { botHandle: '@ops_bot', replyOnlyWhenMentioned: true },
    },
  }
}

/** The channel without a Secret: host-context-controller writes NoSecretRef for it. */
function statusChannelWithoutSecretRef(): ChannelResource {
  const resource = statusChannelResource()
  delete resource.spec.credentialsSecretRef
  return resource
}

/** The channel naming another Secret: the only case that gets ReaderAccessNotGranted. */
function statusChannelWithForeignSecretRef(): ChannelResource {
  const resource = statusChannelResource()
  resource.spec.credentialsSecretRef = { name: 'shared-bot-credentials' }
  return resource
}

/** The status write on a channel that has no status object yet. */
function withFirstStatusWrite(
  resource: ChannelResource,
  condition: SecretResolvedCondition
): ChannelResource {
  return applyJsonPatch(resource, [
    { op: 'test', path: '/metadata/resourceVersion', value: resource.metadata.resourceVersion },
    { op: 'add', path: '/status', value: { conditions: [condition] } },
  ])
}

/** A later status write: the status object exists and its conditions are replaced. */
function withNextStatusWrite(
  resource: ChannelResource,
  condition: SecretResolvedCondition
): ChannelResource {
  const advanced = {
    ...resource,
    metadata: {
      ...resource.metadata,
      resourceVersion: String(Number(resource.metadata.resourceVersion) + 1),
    },
  }
  return applyJsonPatch(advanced, [
    { op: 'test', path: '/metadata/resourceVersion', value: advanced.metadata.resourceVersion },
    { op: 'add', path: '/status/conditions', value: [condition] },
  ])
}

function secretResolved(
  status: 'True' | 'False',
  reason: string,
  message: string
): SecretResolvedCondition {
  return {
    type: 'SecretResolved',
    status,
    reason,
    message,
    lastTransitionTime: '2026-12-07T10:00:00Z',
  }
}

const SECRET_NOT_FOUND = secretResolved(
  'False',
  'SecretNotFound',
  'Secret "channels/cc-telegram-alerts-credentials" was not found for Host "agent-a".'
)
const READER_ACCESS_NOT_GRANTED = secretResolved(
  'False',
  'ReaderAccessNotGranted',
  'Secret "channels/shared-bot-credentials" is not this channel\'s credentials Secret ("channels/cc-telegram-alerts-credentials"). HCC grants the channel reader of Host "agent-a" access to a channel\'s own credentials Secret only, so this reference grants none.'
)
const SECRET_FOUND = secretResolved(
  'True',
  'SecretFound',
  'Secret "channels/cc-telegram-alerts-credentials" is available to the channel reader of Host "agent-a".'
)
const NO_SECRET_REF = secretResolved(
  'True',
  'NoSecretRef',
  'No credentials Secret is referenced; the channel reader of Host "agent-a" needs none.'
)

const CHANNEL_PATH = `/api/v1/admin/communication-channels/${STATUS_CHANNEL}`

/** Serves the page's reads; the channel read answers whatever `channel()` returns. */
function mockStatusChannel(channel: () => Promise<ChannelResource>) {
  navigation.params = { name: STATUS_CHANNEL }
  vi.mocked(api.apiGet).mockImplementation(async path => {
    if (path === '/api/v1/admin/hosts') return { items: [{ metadata: { name: 'agent-a' } }] }
    if (path === `${CHANNEL_PATH}/credentials`) return { keys: ['telegram-bot-token'] }
    if (path === CHANNEL_PATH) return channel()
    return { items: [] }
  })
}

function apiGetCount(path: string): number {
  return vi.mocked(api.apiGet).mock.calls.filter(([calledPath]) => calledPath === path).length
}

function credentialsBadge(label: string): HTMLElement {
  return screen.getByText(label, { selector: '.cu-connector-badge' })
}

describe('EditCommunicationChannelPage credentials badge', () => {
  it.each([
    {
      state: 'SecretNotFound',
      resource: statusChannelResource(),
      condition: SECRET_NOT_FOUND,
      label: 'Missing Secret',
      tone: 'error',
    },
    {
      state: 'ReaderAccessNotGranted',
      resource: statusChannelWithForeignSecretRef(),
      condition: READER_ACCESS_NOT_GRANTED,
      label: 'Reader access failed',
      tone: 'error',
    },
    {
      state: 'SecretFound',
      resource: statusChannelResource(),
      condition: SECRET_FOUND,
      label: 'Credentials ready',
      tone: 'ready',
    },
    {
      state: 'NoSecretRef',
      resource: statusChannelWithoutSecretRef(),
      condition: NO_SECRET_REF,
      label: 'No credentials Secret',
      tone: 'unknown',
    },
  ])(
    'shows $state as $label with the condition message',
    async ({ resource, condition, label, tone }) => {
      mockStatusChannel(async () => withFirstStatusWrite(resource, condition))
      await renderLoadedPage()

      const badge = credentialsBadge(label)
      // Inside the padded block, not against the edges of the panel.
      expect(badge.closest('.cu-channel-edit-form')).not.toBeNull()
      expect(badge).toHaveAttribute('title', condition.message)
      expect(badge).toHaveClass(`cu-connector-badge--status-${tone}`)
      // The message is also text on the page unless the credentials are ready.
      expect(screen.queryAllByText(condition.message)).toHaveLength(tone === 'ready' ? 0 : 1)
    }
  )

  it('shows Unknown for a channel without a status', async () => {
    mockStatusChannel(async () => statusChannelResource())
    await renderLoadedPage()

    const badge = credentialsBadge('Unknown')
    expect(badge).toHaveClass('cu-connector-badge--status-unknown')
    expect(badge).not.toHaveAttribute('title')
  })
})

type PendingChannelRead = {
  resolve: (value: ChannelResource) => void
  reject: (error: Error) => void
}

describe('EditCommunicationChannelPage credentials status poll', () => {
  const POLL_INTERVAL_MS = 10_000

  /** Drains chained microtasks without real timers. */
  async function flush(ticks = 10) {
    for (let i = 0; i < ticks; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await act(async () => {
        await Promise.resolve()
      })
    }
  }

  async function tick() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
    })
    await flush()
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('updates only the badge every 10 s and keeps the draft and the provider tab', async () => {
    let stored = withFirstStatusWrite(statusChannelResource(), SECRET_FOUND)
    let failNextRead: Error | null = null
    mockStatusChannel(async () => {
      if (failNextRead) {
        const error = failNextRead
        failNextRead = null
        throw error
      }
      return stored
    })

    render(
      <ToastProvider>
        <EditCommunicationChannelPage />
      </ToastProvider>
    )
    await flush()
    expect(credentialsBadge('Credentials ready')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Provider/ }))
    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), {
      target: { value: '@draft_bot' },
    })
    selectProvider('Slack')
    expect(screen.getByLabelText('Slack Signing Secret')).toBeInTheDocument()

    const channelReads = apiGetCount(CHANNEL_PATH)
    const hostReads = apiGetCount('/api/v1/admin/hosts')
    const credentialReads = apiGetCount(`${CHANNEL_PATH}/credentials`)

    stored = withNextStatusWrite(stored, SECRET_NOT_FOUND)
    await tick()

    // One channel read per tick, and none of the other reads a page load makes.
    expect(apiGetCount(CHANNEL_PATH)).toBe(channelReads + 1)
    expect(apiGetCount('/api/v1/admin/hosts')).toBe(hostReads)
    expect(apiGetCount(`${CHANNEL_PATH}/credentials`)).toBe(credentialReads)
    expect(credentialsBadge('Missing Secret')).toHaveAttribute('title', SECRET_NOT_FOUND.message)
    expect(screen.queryByLabelText('Communication channel loading')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Slack Signing Secret')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled()

    failNextRead = new Error('Service unavailable')
    await tick()

    expect(apiGetCount(CHANNEL_PATH)).toBe(channelReads + 2)
    expect(credentialsBadge('Status unavailable')).toHaveAttribute('title', 'Service unavailable')
    expect(screen.getByText(/The channel status could not be read\./)).toBeInTheDocument()
    expect(screen.queryByText('Missing Secret')).not.toBeInTheDocument()
    expect(screen.queryByText(SECRET_NOT_FOUND.message)).not.toBeInTheDocument()
    expect(screen.getByLabelText('Slack Signing Secret')).toBeInTheDocument()

    stored = withNextStatusWrite(stored, SECRET_FOUND)
    await tick()

    expect(apiGetCount(CHANNEL_PATH)).toBe(channelReads + 3)
    expect(credentialsBadge('Credentials ready')).toHaveAttribute('title', SECRET_FOUND.message)
    expect(screen.getByLabelText('Slack Signing Secret')).toBeInTheDocument()
    selectProvider('Telegram')
    expect(screen.getByLabelText(/Telegram bot handle/)).toHaveValue('@draft_bot')
  })

  it.each([
    {
      outcome: 'resolves',
      settle: (poll: PendingChannelRead) =>
        poll.resolve(withFirstStatusWrite(statusChannelResource(), SECRET_NOT_FOUND)),
      shown: 'Missing Secret',
    },
    {
      outcome: 'fails',
      settle: (poll: PendingChannelRead) => poll.reject(new Error('Service unavailable')),
      shown: 'Status unavailable',
    },
  ])('a slow poll that $outcome is followed by the next one', async ({ settle, shown }) => {
    const first = withFirstStatusWrite(statusChannelResource(), SECRET_NOT_FOUND)
    const found = withNextStatusWrite(first, SECRET_FOUND)
    let slowPoll!: PendingChannelRead
    const reads = [
      async () => first,
      () =>
        new Promise<ChannelResource>((resolve, reject) => {
          slowPoll = { resolve, reject }
        }),
      async () => found,
    ]
    mockStatusChannel(() => reads.shift()!())

    render(
      <ToastProvider>
        <EditCommunicationChannelPage />
      </ToastProvider>
    )
    await flush()
    expect(credentialsBadge('Missing Secret')).toBeInTheDocument()

    await tick()
    expect(apiGetCount(CHANNEL_PATH)).toBe(2)
    // This tick finds the slow poll still pending and reads nothing.
    await tick()
    expect(apiGetCount(CHANNEL_PATH)).toBe(2)

    settle(slowPoll)
    await flush()
    expect(credentialsBadge(shown)).toBeInTheDocument()

    await tick()
    expect(apiGetCount(CHANNEL_PATH)).toBe(3)
    expect(credentialsBadge('Credentials ready')).toHaveAttribute('title', SECRET_FOUND.message)
  })

  it('a page load that resolves after a poll keeps the newer status', async () => {
    const first = withFirstStatusWrite(statusChannelResource(), SECRET_NOT_FOUND)
    const found = withNextStatusWrite(first, SECRET_FOUND)
    let slowLoad!: PendingChannelRead
    const reads = [
      () =>
        new Promise<ChannelResource>((resolve, reject) => {
          slowLoad = { resolve, reject }
        }),
      async () => found,
    ]
    mockStatusChannel(() => reads.shift()!())

    render(
      <ToastProvider>
        <EditCommunicationChannelPage />
      </ToastProvider>
    )
    await flush()
    await tick()
    expect(apiGetCount(CHANNEL_PATH)).toBe(2)

    slowLoad.resolve(first)
    await flush()

    expect(credentialsBadge('Credentials ready')).toHaveAttribute('title', SECRET_FOUND.message)
    expect(apiGetCount(CHANNEL_PATH)).toBe(2)
  })
})

describe('EditCommunicationChannelPage combined save order', () => {
  const CHANNEL = 'combined-save'
  const CHANNEL_API = `/api/v1/admin/communication-channels/${CHANNEL}`
  const CREDENTIALS_API = `${CHANNEL_API}/credentials`
  const SLACK_ALPHA = {
    channelId: 'C0CHANNEL01',
    workspaceId: 'T0WORKSPACE1',
    userIds: ['U0PERSON001'],
    title: 'Alpha',
  }
  const BASE_SPEC: ChannelSpec = {
    access: { users: [], teams: [] },
    hostRef: 'agent-a',
    credentialsSecretRef: { name: `cc-${CHANNEL}-credentials` },
    telegramSettings: { botHandle: '@ops_bot', replyOnlyWhenMentioned: false },
    slackSettings: { botHandle: 'Evenfire', replyOnlyWhenMentioned: true },
    slack: [SLACK_ALPHA],
  }
  const ALL_KEYS = ['telegram-bot-token', 'slack-signing-secret', 'slack-bot-token']
  /** The keys control-api requires to enable a provider (`PROVIDER_REQUIRED_KEYS`). */
  const REQUIRED_KEYS: Record<string, string[]> = {
    telegramSettings: ['telegram-bot-token'],
    slackSettings: ['slack-bot-token', 'slack-signing-secret'],
  }

  type Fault = { request: string; error?: Error; lands?: boolean }

  /**
   * A control-api that stores what each accepted write writes and answers every
   * read with it. `log` holds every request of the save, in order, as short
   * names ("PUT spec", "PUT key <key>", "DELETE key <key>", "GET channel",
   * "GET keys"), tagged with the submit that sent it. A fault is matched by
   * name, in order: one without an error lets that request through, so a test
   * can fail the second read of a submit. `lands` makes a failed write land
   * anyway (a timeout after the server wrote). The spec `PUT` refuses a newly
   * enabled provider whose keys are not stored, as `providerTransitionIssue` does.
   */
  function fakeControlApi(spec: ChannelSpec = BASE_SPEC, keys: string[] = ALL_KEYS) {
    navigation.params = { name: CHANNEL }
    const server = {
      spec: structuredClone(spec),
      keys: new Set(keys),
      faults: [] as Fault[],
      log: [] as { submit: number; request: string }[],
      submit: 0,
      afterSpecPut: undefined as ((stored: ChannelSpec) => ChannelSpec) | undefined,
    }
    function record(request: string): Fault | undefined {
      server.log.push({ submit: server.submit, request })
      const index = server.faults.findIndex(fault => fault.request === request)
      return index < 0 ? undefined : server.faults.splice(index, 1)[0]
    }
    vi.mocked(api.apiGet).mockImplementation(async (path, _query, options) => {
      if (path === '/api/v1/admin/hosts') return { items: [{ metadata: { name: 'agent-a' } }] }
      const channel = () => ({
        item: {
          metadata: { name: CHANNEL, namespace: 'channels' },
          spec: structuredClone(server.spec),
        },
      })
      // The 10 s status poll is the only read with a signal; it is not a save request.
      if (options?.signal) return channel()
      if (path === CHANNEL_API) {
        const fault = record('GET channel')
        if (fault?.error) throw fault.error
        return channel()
      }
      if (path === CREDENTIALS_API) {
        const fault = record('GET keys')
        if (fault?.error) throw fault.error
        return { keys: ALL_KEYS.filter(key => server.keys.has(key)) }
      }
      return { items: [] }
    })
    vi.mocked(api.apiSend).mockImplementation(async (method, path, body) => {
      let write: () => void
      let request: string
      if (method === 'PUT' && path === CHANNEL_API) {
        request = 'PUT spec'
        write = () => {
          const next = (body as { spec: ChannelSpec }).spec
          for (const [setting, required] of Object.entries(REQUIRED_KEYS)) {
            const missing = required.find(key => !server.keys.has(key))
            if (next[setting] && !server.spec[setting] && missing) {
              throw providerRequired(missing, setting.replace('Settings', ''))
            }
          }
          server.spec = structuredClone(next)
          if (server.afterSpecPut) server.spec = server.afterSpecPut(server.spec)
        }
      } else if (method === 'PUT' && path === CREDENTIALS_API) {
        const [key] = Object.keys(body as Record<string, string>)
        request = `PUT key ${key}`
        write = () => server.keys.add(key)
      } else if (method === 'DELETE' && path.startsWith(`${CREDENTIALS_API}/`)) {
        const key = decodeURIComponent(path.slice(CREDENTIALS_API.length + 1))
        request = `DELETE key ${key}`
        write = () => server.keys.delete(key)
      } else {
        throw new Error(`unexpected request ${method} ${path}`)
      }
      const fault = record(request)
      if (fault?.error && !fault.lands) throw fault.error
      write()
      if (fault?.error) throw fault.error
      return {}
    })
    return server
  }

  type Server = ReturnType<typeof fakeControlApi>

  function requests(server: Server, submit: number): string[] {
    return server.log.filter(entry => entry.submit === submit).map(entry => entry.request)
  }

  function specPuts(): number {
    return vi
      .mocked(api.apiSend)
      .mock.calls.filter(([method, path]) => method === 'PUT' && path === CHANNEL_API).length
  }

  function lastSpecPutBody(): unknown {
    return vi
      .mocked(api.apiSend)
      .mock.calls.filter(([method, path]) => method === 'PUT' && path === CHANNEL_API)
      .at(-1)?.[2]
  }

  /** One submit: Save is pressed and the test waits until the page is no longer saving. */
  async function save(server: Server) {
    server.submit += 1
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Saving...' })).toBeNull())
  }

  function changeSetting(value = '@ops_bot_next') {
    selectProvider('Telegram')
    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), { target: { value } })
  }

  function replaceTelegramToken(value = 'fixture-telegram-token') {
    selectProvider('Telegram')
    fireEvent.change(screen.getByLabelText('Telegram bot token'), { target: { value } })
  }

  function replaceSlackToken(value = 'xoxb-fixture-token') {
    selectProvider('Slack')
    fireEvent.change(screen.getByLabelText('Slack Bot User OAuth Token'), { target: { value } })
  }

  async function clearSigningSecret() {
    selectProvider('Slack')
    const clear = screen.getByRole('button', { name: 'Clear Slack Signing Secret' })
    await waitFor(() => expect(clear).toBeEnabled())
    fireEvent.click(clear)
  }

  async function loadPage(spec?: ChannelSpec, keys?: string[]) {
    const server = fakeControlApi(spec, keys)
    await renderLoadedPage()
    return server
  }

  it('case 1: writes a replaced key before the channel settings', async () => {
    const server = await loadPage()
    replaceTelegramToken()
    changeSetting()
    await save(server)

    expect(requests(server, 1)).toEqual([
      'PUT key telegram-bot-token',
      'PUT spec',
      'GET channel',
      'GET channel',
      'GET keys',
    ])
    expect(navigation.push).toHaveBeenCalledWith('/external-channels')
  })

  it('case 2: a spec refused after the token was stored says only the credentials were saved, with no Retry Save', async () => {
    const server = await loadPage()
    changeSetting()
    replaceSlackToken()
    server.faults.push({ request: 'PUT spec', error: resourceChanged() })
    await save(server)

    expect(requests(server, 1)).toEqual(['PUT key slack-bot-token', 'PUT spec', 'GET keys'])
    expect(saveTitle()).toBe('Some changes were not saved')
    expect(saveMessage()).toBe(
      `Credential changes were saved, but channel settings were not: ${CHANGED_ERROR}`
    )
    expect(saveMessage()).not.toContain('Retry Save')
    expect(navigation.push).not.toHaveBeenCalled()

    // The stored token is no longer dirty: the retry sends the settings alone.
    await save(server)
    expect(requests(server, 2)).toEqual(['PUT spec', 'GET channel', 'GET channel', 'GET keys'])
    expect(navigation.push).toHaveBeenCalledWith('/external-channels')
  })

  it('case 3: a failed replacement still sends the channel settings', async () => {
    const server = await loadPage()
    replaceTelegramToken()
    changeSetting()
    server.faults.push({ request: 'PUT key telegram-bot-token', error: new Error('write failed') })
    await save(server)

    expect(requests(server, 1)).toEqual([
      'PUT key telegram-bot-token',
      'PUT spec',
      'GET channel',
      'GET channel',
      'GET keys',
    ])
    expect(saveTitle()).toBe('Some changes may not have been saved')
    expect(saveMessage()).toBe(
      'Channel settings were saved, but Telegram bot token save failed: write failed.'
    )
    expect(saveMessage()).not.toContain('Retry Save')
  })

  it('case 4: a failed Slack token and a refused spec name both, with no Retry Save', async () => {
    const server = await loadPage()
    changeSetting()
    replaceSlackToken()
    await clearSigningSecret()
    server.faults.push(
      { request: 'PUT key slack-bot-token', error: new Error('write failed') },
      { request: 'PUT spec', error: resourceChanged() }
    )
    await save(server)

    expect(requests(server, 1)).toEqual(['PUT key slack-bot-token', 'PUT spec'])
    expect(saveTitle()).toBe('The channel may not have been saved')
    expect(saveMessage()).toBe(
      `Channel settings were not saved: ${CHANGED_ERROR} Slack Bot User OAuth Token save failed: write failed.`
    )
    expect(saveMessage()).not.toContain('Retry Save')
    expect(server.keys.has('slack-signing-secret')).toBe(true)
  })

  it('a failed credential write and a refused spec say the channel settings were not saved', async () => {
    const server = await loadPage()
    replaceTelegramToken()
    changeSetting()
    server.faults.push(
      { request: 'PUT key telegram-bot-token', error: internalServerError() },
      { request: 'PUT spec', error: resourceChanged() }
    )
    await save(server)

    expect(requests(server, 1)).toEqual(['PUT key telegram-bot-token', 'PUT spec'])
    expect(saveMessage()).toBe(
      `Channel settings were not saved: ${CHANGED_ERROR} Telegram bot token save failed: ${SERVER_ERROR}.`
    )
    expect(saveMessage()).not.toContain('Retry Save')
    // Nothing was saved: the stored spec keeps its handle and the page stays.
    expect(server.spec.telegramSettings).toEqual({
      botHandle: '@ops_bot',
      replyOnlyWhenMentioned: false,
    })
    expect(navigation.push).not.toHaveBeenCalled()
  })

  it('case 5: sends a clear after the channel settings', async () => {
    const server = await loadPage()
    changeSetting()
    await clearSigningSecret()
    await save(server)

    expect(requests(server, 1)).toEqual([
      'PUT spec',
      'GET channel',
      'DELETE key slack-signing-secret',
      'GET channel',
      'GET keys',
    ])
  })

  it('case 6: sends no clear after a refused spec', async () => {
    const server = await loadPage()
    changeSetting()
    await clearSigningSecret()
    server.faults.push({ request: 'PUT spec', error: resourceChanged() })
    await save(server)

    expect(requests(server, 1)).toEqual(['PUT spec'])
    expect(saveTitle()).toBe('The channel was not saved')
    expect(saveMessage()).toBe(CHANGED_ERROR)
    expect(server.keys.has('slack-signing-secret')).toBe(true)
  })

  it('case 7: enables a provider together with its keys, keys first', async () => {
    const server = await loadPage(
      {
        ...BASE_SPEC,
        slackSettings: undefined,
        slack: undefined,
      },
      ['telegram-bot-token']
    )
    selectProvider('Slack')
    fireEvent.change(screen.getByLabelText(/Slack App Name/), { target: { value: 'Evenfire' } })
    fireEvent.change(screen.getByLabelText('Slack Signing Secret'), {
      target: { value: 'fixture-signing-secret' },
    })
    replaceSlackToken()
    await save(server)

    expect(requests(server, 1)).toEqual([
      'PUT key slack-signing-secret',
      'PUT key slack-bot-token',
      'PUT spec',
      'GET channel',
      'GET channel',
      'GET keys',
    ])
    expect(server.spec).toHaveProperty('slackSettings.botHandle', 'Evenfire')
    expect(navigation.push).toHaveBeenCalledWith('/external-channels')
  })

  it('case 8: settings only and credentials only keep the order of the reviewed head', async () => {
    const settingsOnly = await loadPage()
    changeSetting()
    await save(settingsOnly)
    expect(requests(settingsOnly, 1)).toEqual([
      'PUT spec',
      'GET channel',
      'GET channel',
      'GET keys',
    ])

    cleanup()
    vi.clearAllMocks()
    const credentialsOnly = await loadPage()
    replaceTelegramToken()
    await save(credentialsOnly)
    expect(requests(credentialsOnly, 1)).toEqual([
      'GET channel',
      'PUT key telegram-bot-token',
      'GET channel',
      'GET keys',
    ])
  })

  it('case 9: with a clean spec, a replacement for a provider the stored channel lost is refused before any write', async () => {
    const server = await loadPage(BASE_SPEC, ['telegram-bot-token'])
    replaceSlackToken()
    // Another admin removes Slack from the stored channel.
    server.spec = { ...server.spec, slackSettings: undefined, slack: undefined }
    await save(server)

    expect(requests(server, 1)).toEqual(['GET channel'])
    expect(saveTitle()).toBe('The channel was not saved')
    expect(saveMessage()).toBe(
      'Credential changes are no longer valid for: Slack Bot User OAuth Token.'
    )
    expect(server.keys.has('slack-bot-token')).toBe(false)
  })

  it('case 10: with a clean spec, one of two replacements fails', async () => {
    const server = await loadPage()
    replaceTelegramToken()
    replaceSlackToken()
    server.faults.push({ request: 'PUT key slack-bot-token', error: new Error('write failed') })
    await save(server)

    expect(requests(server, 1)).toEqual([
      'GET channel',
      'PUT key telegram-bot-token',
      'PUT key slack-bot-token',
      'GET channel',
      'GET keys',
    ])
    expect(saveTitle()).toBe('Some changes may not have been saved')
    expect(saveMessage()).toBe('Slack Bot User OAuth Token save failed: write failed.')
    expect(saveMessage()).not.toContain('Retry Save')
  })

  it('case 11: a retry refused again shows the server text and never says the settings were saved', async () => {
    const server = await loadPage()
    changeSetting()
    replaceSlackToken()
    server.faults.push({ request: 'PUT spec', error: resourceChanged() })
    await save(server)
    expect(saveMessage()).toMatch(/^Credential changes were saved, but channel settings were not/)

    server.faults.push({ request: 'PUT spec', error: resourceChanged() })
    await save(server)

    expect(requests(server, 2)).toEqual(['PUT spec'])
    expect(saveMessage()).toBe(CHANGED_ERROR)
    expect(saveMessage()).not.toMatch(/Channel settings were saved/i)
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled()
  })

  it('case 12: a failed refresh after a credential-only save says the credentials were saved', async () => {
    const server = await loadPage()
    replaceTelegramToken()
    server.faults.push(
      { request: 'GET channel' },
      { request: 'GET channel', error: new Error('refresh unavailable') }
    )
    await save(server)

    expect(requests(server, 1)).toEqual([
      'GET channel',
      'PUT key telegram-bot-token',
      'GET channel',
      'GET keys',
    ])
    expect(saveTitle()).toBe('The page could not be refreshed after saving')
    expect(saveMessage()).toBe(
      'Credential changes were saved, but the authoritative refresh failed. Retry Save to refresh without resending successful credential changes.'
    )
    // The page still owes the refresh: Save stays available with nothing else dirty.
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled()
  })

  it('a save whose first read fails names the unsaved channel, not a refresh', async () => {
    const server = await loadPage()
    replaceTelegramToken()
    server.faults.push({ request: 'GET channel', error: new Error('read failed') })
    await save(server)
    expect(requests(server, 1)).toEqual(['GET channel'])
    expect(saveTitle()).toBe('The channel was not saved')
    expect(saveMessage()).toBe('read failed')
  })

  it('case 13: a refresh-only retry that fails shows the error alone, after a save and after a conversation delete', async () => {
    const server = await loadPage()
    replaceTelegramToken()
    server.faults.push(
      { request: 'GET channel' },
      { request: 'GET channel', error: new Error('refresh unavailable') }
    )
    await save(server)
    expect(saveMessage()).toMatch(/^Credential changes were saved/)

    server.faults.push({ request: 'GET channel', error: new Error('refresh unavailable again') })
    await save(server)
    expect(requests(server, 2)).toEqual(['GET channel'])
    expect(saveTitle()).toBe('The page could not be refreshed after saving')
    expect(saveMessage()).toBe('refresh unavailable again')
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled()

    cleanup()
    vi.clearAllMocks()
    const afterDelete = await loadPage({
      ...BASE_SPEC,
      telegram: [{ channelId: 'chat-1', chatType: 'private', title: 'Telegram alpha' }],
    })
    afterDelete.faults.push({ request: 'GET channel', error: new Error('read failed') })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Actions for Telegram alpha' }))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
    await user.click(await screen.findByRole('button', { name: 'Delete conversation' }))
    await waitFor(() => expect(saveMessage()).toMatch(/authoritative refresh failed/))
    expect(saveTitle()).toBe('The page could not be refreshed after saving')
    expect(afterDelete.log.map(entry => entry.request)).toContain('PUT spec')

    afterDelete.faults.push({ request: 'GET channel', error: new Error('read failed again') })
    await save(afterDelete)
    expect(requests(afterDelete, 1)).toEqual(['GET channel'])
    expect(saveTitle()).toBe('The page could not be refreshed after saving')
    expect(saveMessage()).toBe('read failed again')
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled()
  })

  it('case 14: a failed clear says clear failed, after an accepted spec', async () => {
    const acceptedSpec = await loadPage()
    changeSetting()
    await clearSigningSecret()
    acceptedSpec.faults.push({
      request: 'DELETE key slack-signing-secret',
      error: internalServerError(),
    })
    await save(acceptedSpec)

    const sent = requests(acceptedSpec, 1)
    expect(sent.indexOf('DELETE key slack-signing-secret')).toBeGreaterThan(
      sent.indexOf('PUT spec')
    )
    expect(sent.indexOf('PUT spec')).toBeGreaterThanOrEqual(0)
    expect(saveTitle()).toBe('Some changes may not have been saved')
    expect(saveMessage()).toBe(
      `Channel settings were saved, but Slack Signing Secret clear failed: ${SERVER_ERROR}.`
    )

    // A failed clear is named after the failed replacements, with the prefix
    // only after an accepted spec.
    cleanup()
    vi.clearAllMocks()
    const server = await loadPage()
    changeSetting()
    replaceTelegramToken()
    await clearSigningSecret()
    server.faults.push(
      { request: 'PUT key telegram-bot-token', error: new Error('write failed') },
      { request: 'DELETE key slack-signing-secret', error: new Error('delete failed') }
    )
    await save(server)
    expect(requests(server, 1)).toEqual([
      'PUT key telegram-bot-token',
      'PUT spec',
      'GET channel',
      'DELETE key slack-signing-secret',
      'GET channel',
      'GET keys',
    ])
    expect(saveMessage()).toBe(
      'Channel settings were saved, but Telegram bot token save failed: write failed. ' +
        'Slack Signing Secret clear failed: delete failed.'
    )

    cleanup()
    vi.clearAllMocks()
    const clearOnly = await loadPage()
    await clearSigningSecret()
    clearOnly.faults.push({
      request: 'DELETE key slack-signing-secret',
      error: new Error('delete failed'),
    })
    await save(clearOnly)
    expect(requests(clearOnly, 1)).toEqual([
      'GET channel',
      'DELETE key slack-signing-secret',
      'GET channel',
      'GET keys',
    ])
    expect(saveTitle()).toBe('The credentials may not have been saved')
    expect(saveMessage()).toBe('Slack Signing Secret clear failed: delete failed.')
  })

  type UnknownVariant = 'failed replacement' | 'stored replacement' | 'no credential operation'

  /** Arranges a dirty spec, a clear, and the variant's replacement, then sends a
   *  spec `PUT` that ends with `error`; returns the server and the first body. */
  async function unknownSpecOutcome(variant: UnknownVariant, error: () => Error) {
    const server = await loadPage()
    changeSetting()
    if (variant !== 'no credential operation') replaceTelegramToken()
    await clearSigningSecret()
    if (variant === 'failed replacement') {
      server.faults.push({
        request: 'PUT key telegram-bot-token',
        error: new Error('write failed'),
      })
    }
    server.faults.push({ request: 'PUT spec', error: error() })
    await save(server)
    return { server, firstBody: lastSpecPutBody() }
  }

  const INCOMPLETE_SAVE =
    "Reload the page to see the channel's access and who has the agent before saving again."

  function expectedUnknownMessage(variant: UnknownVariant, errorSentence: string): string {
    if (errorSentence.endsWith(INCOMPLETE_SAVE)) {
      // Its own next step is to reload, so no "Retry Save" follows it.
      return variant === 'failed replacement'
        ? `${errorSentence} Telegram bot token save failed: write failed.`
        : variant === 'stored replacement'
          ? `Credential changes were saved, but channel settings may not have been saved: ${errorSentence}`
          : errorSentence
    }
    if (variant === 'failed replacement') {
      return `Channel settings may not have been saved: ${errorSentence} Retry Save to send them again. Telegram bot token save failed: write failed.`
    }
    if (variant === 'stored replacement') {
      return `Credential changes were saved, but channel settings may not have been saved: ${errorSentence} Retry Save to send the channel settings again.`
    }
    return `Channel settings may not have been saved: ${errorSentence} Retry Save to send them again.`
  }

  /** The assertions cases 15 to 17 share for an `unknown` spec outcome. */
  async function expectUnknownOutcome(
    server: Server,
    variant: UnknownVariant,
    firstBody: unknown,
    errorSentence: string
  ) {
    const sent = requests(server, 1)
    const afterSpec = sent.slice(sent.indexOf('PUT spec') + 1)
    // Witness: the spec PUT was sent; after it, no clear and no read of the channel.
    expect(sent).toContain('PUT spec')
    expect(afterSpec).toEqual(variant === 'stored replacement' ? ['GET keys'] : [])
    expect(server.keys.has('slack-signing-secret')).toBe(true)
    expect(saveTitle()).toBe(
      variant === 'stored replacement'
        ? 'Some changes may not have been saved'
        : 'The channel may not have been saved'
    )
    expect(saveMessage()).toBe(expectedUnknownMessage(variant, errorSentence))
    expect(saveMessage()).not.toMatch(/were not|Channel settings were saved/)
    expect(navigation.push).not.toHaveBeenCalled()

    // The spec is still dirty: the next submit sends the same PUT again.
    await save(server)
    expect(requests(server, 2)).toContain('PUT spec')
    expect(lastSpecPutBody()).toEqual(firstBody)
    expect(specPuts()).toBe(2)
  }

  const VARIANTS: UnknownVariant[] = [
    'failed replacement',
    'stored replacement',
    'no credential operation',
  ]

  it.each(VARIANTS)('case 15: no answer to the spec PUT, %s', async variant => {
    const { server, firstBody } = await unknownSpecOutcome(variant, noAnswer)
    await expectUnknownOutcome(
      server,
      variant,
      firstBody,
      `Request timed out. Check that Control API is reachable. ${INCOMPLETE_SAVE}`
    )
  })

  /** The two 500 bodies of control-api's error handler (`control-api/src/http/errorHandler.ts`,
   *  unhandled error): production sends no `message`, other environments send the
   *  error's message. The page shows the message as one sentence, so
   *  both give the same text with one final period. */
  const SERVER_ERROR_BODIES: [string, Record<string, unknown>][] = [
    ['production body', { error: 'Internal Server Error', correlationId: 'fixture-correlation' }],
    [
      'body whose message ends with a period',
      {
        error: 'Internal Server Error',
        message: 'Internal Server Error.',
        correlationId: 'fixture-correlation',
      },
    ],
  ]

  it.each(
    VARIANTS.flatMap(variant => SERVER_ERROR_BODIES.map(([label, body]) => [variant, label, body]))
  )('case 16: a 500 answer to the spec PUT, %s, %s', async (variant, _label, body) => {
    const { server, firstBody } = await unknownSpecOutcome(variant as UnknownVariant, () =>
      answer(500, 'Internal Server Error', body as Record<string, unknown>)
    )
    await expectUnknownOutcome(
      server,
      variant as UnknownVariant,
      firstBody,
      `500 Internal Server Error - Internal Server Error. ${INCOMPLETE_SAVE}`
    )
  })

  it.each(VARIANTS)('case 17: the crd_outdated 409 after the write, %s', async variant => {
    const { server, firstBody } = await unknownSpecOutcome(variant, crdOutdated)
    await expectUnknownOutcome(server, variant, firstBody, `409 Conflict - ${CRD_OUTDATED_TEXT}`)
  })

  it('case 18: the 503 Slack app check after a stored token, and after a failed one', async () => {
    const server = await loadPage()
    changeSetting()
    replaceSlackToken()
    server.faults.push({ request: 'PUT spec', error: slackAppCheckUnavailable() })
    await save(server)

    expect(requests(server, 1)).toEqual(['PUT key slack-bot-token', 'PUT spec', 'GET keys'])
    expect(saveMessage()).toBe(
      `Credential changes were saved, but channel settings were not: ${APP_CHECK_ERROR}`
    )
    expect(saveMessage()).not.toContain('Retry Save')
    expect(saveMessage()).not.toContain('may not')
    expect(navigation.push).not.toHaveBeenCalled()

    cleanup()
    vi.clearAllMocks()
    const failed = await loadPage()
    changeSetting()
    replaceSlackToken()
    failed.faults.push(
      { request: 'PUT key slack-bot-token', error: new Error('write failed') },
      { request: 'PUT spec', error: slackAppCheckUnavailable() }
    )
    await save(failed)

    expect(requests(failed, 1)).toEqual(['PUT key slack-bot-token', 'PUT spec'])
    expect(saveMessage()).toBe(
      `Channel settings were not saved: ${APP_CHECK_ERROR} ` +
        'Slack Bot User OAuth Token save failed: write failed.'
    )
    expect(saveMessage()).not.toContain('Retry Save')
    expect(navigation.push).not.toHaveBeenCalled()
  })

  it('a refused Slack app check after a stored token says the credential was saved', async () => {
    const shared = await loadPage()
    changeSetting()
    replaceSlackToken()
    shared.faults.push({ request: 'PUT spec', error: slackAppShared() })
    await save(shared)

    expect(requests(shared, 1)).toEqual(['PUT key slack-bot-token', 'PUT spec', 'GET keys'])
    expect(saveMessage()).toBe(
      `Credential changes were saved, but channel settings were not: ${SHARED_ERROR}`
    )
    expect(saveMessage()).not.toContain('Retry Save')
    expect(navigation.push).not.toHaveBeenCalled()

    cleanup()
    vi.clearAllMocks()
    const rejected = await loadPage()
    changeSetting()
    replaceSlackToken()
    rejected.faults.push({ request: 'PUT spec', error: slackBotTokenRejected() })
    await save(rejected)

    expect(requests(rejected, 1)).toEqual(['PUT key slack-bot-token', 'PUT spec', 'GET keys'])
    expect(saveMessage()).toBe(
      `Credential changes were saved, but channel settings were not: ${SLACK_BOT_REJECTED_TEXT} ` +
        'Enter a valid bot token in the Provider step and save again.'
    )
    expect(saveMessage()).not.toContain('Retry Save')
    expect(navigation.push).not.toHaveBeenCalled()
  })

  /** The page's own text for the missing permission, when no notice on the page names it. */
  const SCOPE_NEEDED =
    '"Everyone in Evenfire" needs a Slack app with the users:read.email permission. Add the permission, ' +
    'reinstall the app and save its bot token again. In a workspace your company does not administer, ' +
    'choose "Only selected members and teams".'

  it('a refusal for the missing permission points to the notice only while the page shows it', async () => {
    const server = fakeControlApi()
    const answerOther = vi.mocked(api.apiGet).getMockImplementation()!
    vi.mocked(api.apiGet).mockImplementation(async path =>
      path === `${CHANNEL_API}/slack-email-permission` ? { state: 'missing' } : answerOther(path)
    )
    await renderLoadedPage()
    expect(await screen.findByText('Email linking is off')).toBeInTheDocument()
    changeSetting()
    server.faults.push({ request: 'PUT spec', error: slackScopeRequired() })
    await save(server)

    expect(saveTitle()).toBe('The channel was not saved')
    expect(saveMessage()).toBe(
      'The channel cannot be set to "Everyone in Evenfire" until email linking is on. See the notice above.'
    )
  })

  it.each([
    ['the missing permission', slackScopeRequired, SCOPE_NEEDED],
    ['a permission check without an answer', slackScopeCheckUnavailable, SCOPE_CHECK_ERROR],
  ])('a spec PUT refused for %s says why', async (_case, refusal, text) => {
    const server = await loadPage()
    changeSetting()
    server.faults.push({ request: 'PUT spec', error: refusal() })
    await save(server)

    expect(requests(server, 1)).toEqual(['PUT spec'])
    expect(saveTitle()).toBe('The channel was not saved')
    expect(saveMessage()).toBe(text)
    expect(navigation.push).not.toHaveBeenCalled()

    // A token stored by the same Save stays stored, and the message says so.
    cleanup()
    vi.clearAllMocks()
    const withToken = await loadPage()
    changeSetting()
    replaceSlackToken()
    withToken.faults.push({ request: 'PUT spec', error: refusal() })
    await save(withToken)

    expect(requests(withToken, 1)).toEqual(['PUT key slack-bot-token', 'PUT spec', 'GET keys'])
    expect(saveTitle()).toBe('Some changes were not saved')
    expect(saveMessage()).toBe(
      `Credential changes were saved, but channel settings were not: ${text}`
    )
    expect(saveMessage()).not.toContain('may not have been saved')
    expect(navigation.push).not.toHaveBeenCalled()
  })

  it('a 503 of the spec PUT without a Slack check code is an unknown outcome that says to reload', async () => {
    const plain503 = () => answer(503, 'Service Unavailable', { error: 'Service Unavailable' })
    const { server, firstBody } = await unknownSpecOutcome('stored replacement', plain503)
    await expectUnknownOutcome(
      server,
      'stored replacement',
      firstBody,
      `503 Service Unavailable - Service Unavailable. ${INCOMPLETE_SAVE}`
    )
  })

  it('case 19: after a refused spec the stored key list is read again, and a failed read shows in the panel', async () => {
    const server = await loadPage(BASE_SPEC, ['slack-signing-secret', 'slack-bot-token'])
    selectProvider('Telegram')
    expect(screen.queryByText('A value is stored. Leave this field blank to keep it.')).toBeNull()
    changeSetting()
    replaceTelegramToken()
    server.faults.push({ request: 'PUT spec', error: resourceChanged() })
    await save(server)

    expect(requests(server, 1)).toEqual(['PUT key telegram-bot-token', 'PUT spec', 'GET keys'])
    selectProvider('Telegram')
    expect(
      await screen.findByText('A value is stored. Leave this field blank to keep it.')
    ).toBeVisible()
    const message = saveMessage()
    expect(message).toMatch(/^Credential changes were saved, but channel settings were not/)

    cleanup()
    vi.clearAllMocks()
    const failedRead = await loadPage(BASE_SPEC, ['slack-signing-secret', 'slack-bot-token'])
    changeSetting()
    replaceTelegramToken()
    failedRead.faults.push(
      { request: 'PUT spec', error: resourceChanged() },
      { request: 'GET keys', error: new Error('secrets is forbidden') }
    )
    await save(failedRead)
    expect(requests(failedRead, 1)).toEqual(['PUT key telegram-bot-token', 'PUT spec', 'GET keys'])
    expect(
      screen.getByText(
        'Could not check which credentials are stored. You can still rotate a value; deleting one needs a successful read.'
      )
    ).toBeInTheDocument()
    expect(screen.getByText('secrets is forbidden')).toBeInTheDocument()
    expect(saveMessage()).toBe(message)
  })

  it('case 20: a failed read of step 5 or 7 says what this submit wrote', async () => {
    // (i): a failed operation, then the final refresh fails.
    const withFailure = await loadPage()
    changeSetting()
    replaceTelegramToken()
    withFailure.faults.push(
      { request: 'PUT key telegram-bot-token', error: new Error('write failed') },
      { request: 'GET channel' },
      { request: 'GET channel', error: new Error('refresh unavailable') }
    )
    await save(withFailure)
    expect(requests(withFailure, 1)).toContain('PUT spec')
    expect(saveTitle()).toBe('Some changes may not have been saved')
    expect(saveMessage()).toBe(
      'Channel settings were saved, but the authoritative refresh failed. Retry Save to refresh without resending successful credential changes. ' +
        'Telegram bot token save failed: write failed.'
    )

    // (j): the accepted spec, then the read of step 5 fails.
    cleanup()
    vi.clearAllMocks()
    const accepted = await loadPage()
    changeSetting()
    accepted.faults.push({ request: 'GET channel', error: new Error('read back unavailable') })
    await save(accepted)
    expect(requests(accepted, 1)).toEqual(['PUT spec', 'GET channel'])
    expect(saveTitle()).toBe('The page could not be refreshed after saving')
    expect(saveMessage()).toBe(
      'Channel settings were saved, but the authoritative refresh failed. Retry Save to refresh without resending successful credential changes.'
    )

    // (k): a clean spec, an accepted operation, then the final refresh fails.
    cleanup()
    vi.clearAllMocks()
    const notSent = await loadPage()
    replaceTelegramToken()
    notSent.faults.push(
      { request: 'GET channel' },
      { request: 'GET keys', error: new Error('keys unavailable') }
    )
    await save(notSent)
    expect(requests(notSent, 1)).toContain('PUT key telegram-bot-token')
    expect(saveTitle()).toBe('The page could not be refreshed after saving')
    expect(saveMessage()).toBe(
      'Credential changes were saved, but the authoritative refresh failed. Retry Save to refresh without resending successful credential changes.'
    )
  })

  it('case 21: a clear whose provider the stored channel lost after the PUT is not sent', async () => {
    const server = await loadPage(BASE_SPEC, ['telegram-bot-token', 'slack-signing-secret'])
    // Submit 1: the clear times out after the server deleted the key, so the key
    // list read at the end no longer holds it while the field stays cleared.
    await clearSigningSecret()
    server.faults.push({
      request: 'DELETE key slack-signing-secret',
      error: noAnswer(),
      lands: true,
    })
    await save(server)
    expect(saveMessage()).toBe(
      `Slack Signing Secret clear failed: ${api.REQUEST_TIMED_OUT_MESSAGE}`
    )
    expect(saveMessage()).not.toContain('Retry Save')

    // Submit 2: another admin removes Slack right after this page's spec PUT.
    changeSetting()
    server.afterSpecPut = stored => ({ ...stored, slackSettings: undefined, slack: undefined })
    await save(server)
    expect(requests(server, 2)).toEqual(['PUT spec', 'GET channel'])
    expect(saveTitle()).toBe('Some changes were not saved')
    expect(saveMessage()).toBe(
      'Channel settings were saved, but credential changes are no longer valid for: Slack Signing Secret.'
    )
  })

  it('F1a: a token replacement refused with slack_app_shared says what to do and has no Retry Save', async () => {
    const server = await loadPage()
    replaceSlackToken()
    server.faults.push({ request: 'PUT key slack-bot-token', error: slackAppShared() })
    await save(server)

    expect(requests(server, 1)).toEqual([
      'GET channel',
      'PUT key slack-bot-token',
      'GET channel',
      'GET keys',
    ])
    expect(saveTitle()).toBe('The credentials were not saved')
    expect(saveMessage()).toBe(`Slack Bot User OAuth Token save failed: ${SHARED_ERROR}`)
    expect(saveMessage()).not.toContain('Retry Save')
    expect(saveMessage()).not.toContain('409')
    expect(navigation.push).not.toHaveBeenCalled()
    expect(screen.queryByText(`Communication channel ${CHANNEL} updated.`)).not.toBeInTheDocument()
    selectProvider('Slack')
    expect(screen.getByLabelText('Slack Bot User OAuth Token')).toHaveValue('xoxb-fixture-token')

    // The refused field stayed dirty: the next Save sends its PUT again.
    await save(server)
    expect(requests(server, 2)).toEqual([
      'GET channel',
      'PUT key slack-bot-token',
      'GET channel',
      'GET keys',
    ])
  })

  it('F1b: a token replacement refused with slack_bot_token_rejected says what to do and has no Retry Save', async () => {
    const server = await loadPage()
    replaceSlackToken()
    server.faults.push({ request: 'PUT key slack-bot-token', error: slackBotTokenRejected() })
    await save(server)

    expect(requests(server, 1)).toEqual([
      'GET channel',
      'PUT key slack-bot-token',
      'GET channel',
      'GET keys',
    ])
    expect(saveTitle()).toBe('The credentials were not saved')
    expect(saveMessage()).toBe(`Slack Bot User OAuth Token save failed: ${REJECTED_ERROR}`)
    expect(saveMessage()).not.toContain('Retry Save')
    expect(saveMessage()).not.toContain('400')
    expect(navigation.push).not.toHaveBeenCalled()
    expect(screen.queryByText(`Communication channel ${CHANNEL} updated.`)).not.toBeInTheDocument()
    selectProvider('Slack')
    expect(screen.getByLabelText('Slack Bot User OAuth Token')).toHaveValue('xoxb-fixture-token')
    expect(screen.getByRole('button', { name: 'Restore Slack Bot User OAuth Token' })).toBeEnabled()
  })

  it('F1c: a refused token with an accepted spec says the settings were saved, then the failure sentence', async () => {
    const server = await loadPage()
    changeSetting()
    replaceSlackToken()
    server.faults.push({ request: 'PUT key slack-bot-token', error: slackAppShared() })
    await save(server)

    expect(requests(server, 1)).toEqual([
      'PUT key slack-bot-token',
      'PUT spec',
      'GET channel',
      'GET channel',
      'GET keys',
    ])
    expect(saveTitle()).toBe('Some changes were not saved')
    expect(saveMessage()).toBe(
      `Channel settings were saved, but Slack Bot User OAuth Token save failed: ${SHARED_ERROR}`
    )
    expect(saveMessage()).not.toContain('Retry Save')
    expect(navigation.push).not.toHaveBeenCalled()
    expect(screen.queryByText(`Communication channel ${CHANNEL} updated.`)).not.toBeInTheDocument()
    selectProvider('Slack')
    expect(screen.getByLabelText('Slack Bot User OAuth Token')).toHaveValue('xoxb-fixture-token')
  })

  it('F1d: a failed Telegram token is named, then the refused Slack token sentence follows', async () => {
    const server = await loadPage()
    replaceTelegramToken()
    replaceSlackToken()
    server.faults.push(
      {
        request: 'PUT key telegram-bot-token',
        error: answer(500, 'Internal Server Error', {
          error: 'Internal Server Error',
          correlationId: 'fixture-correlation',
        }),
      },
      { request: 'PUT key slack-bot-token', error: slackAppShared() }
    )
    await save(server)

    expect(requests(server, 1)).toEqual([
      'GET channel',
      'PUT key telegram-bot-token',
      'PUT key slack-bot-token',
      'GET channel',
      'GET keys',
    ])
    expect(saveMessage()).toBe(
      `Telegram bot token save failed: ${SERVER_ERROR}. ` +
        `Slack Bot User OAuth Token save failed: ${SHARED_ERROR}`
    )
    expect(saveMessage()).not.toContain('Retry Save')
    expect(navigation.push).not.toHaveBeenCalled()
    expect(screen.queryByText(`Communication channel ${CHANNEL} updated.`)).not.toBeInTheDocument()
    selectProvider('Slack')
    expect(screen.getByLabelText('Slack Bot User OAuth Token')).toHaveValue('xoxb-fixture-token')
  })

  it('F1e: a 503 Slack app check on the credentials PUT says to try again and has no Retry Save of the page', async () => {
    const server = await loadPage()
    replaceSlackToken()
    server.faults.push({
      request: 'PUT key slack-bot-token',
      error: slackAppCheckUnavailable(),
    })
    await save(server)

    expect(requests(server, 1)).toEqual([
      'GET channel',
      'PUT key slack-bot-token',
      'GET channel',
      'GET keys',
    ])
    expect(saveMessage()).toBe(`Slack Bot User OAuth Token save failed: ${APP_CHECK_ERROR}`)
    expect(saveMessage()).not.toContain('Retry Save')
    expect(navigation.push).not.toHaveBeenCalled()
  })

  it('a clear the read-back invalidates keeps the failure sentence', async () => {
    const server = await loadPage()
    await clearSigningSecret()
    server.faults.push({
      request: 'DELETE key slack-signing-secret',
      error: noAnswer(),
      lands: true,
    })
    await save(server)
    expect(saveMessage()).toBe(
      `Slack Signing Secret clear failed: ${api.REQUEST_TIMED_OUT_MESSAGE}`
    )
    expect(saveMessage()).not.toContain('Retry Save')

    changeSetting()
    replaceSlackToken()
    server.afterSpecPut = stored => {
      const withoutSlack = { ...stored }
      delete withoutSlack.slackSettings
      delete withoutSlack.slack
      return withoutSlack
    }
    server.faults.push({ request: 'PUT key slack-bot-token', error: slackAppShared() })
    await save(server)

    expect(requests(server, 2)).toEqual(['PUT key slack-bot-token', 'PUT spec', 'GET channel'])
    expect(saveMessage()).toBe(
      'Channel settings were saved, but credential changes are no longer valid for: Slack Signing Secret. ' +
        `Slack Bot User OAuth Token save failed: ${SHARED_ERROR}`
    )
    expect(saveMessage()).not.toContain('409')
    expect(saveMessage()).not.toContain('Retry Save')
    expect(navigation.push).not.toHaveBeenCalled()
    expect(screen.queryByText(`Communication channel ${CHANNEL} updated.`)).not.toBeInTheDocument()
    selectProvider('Slack')
    expect(screen.getByLabelText('Slack Bot User OAuth Token')).toHaveValue('xoxb-fixture-token')
  })

  /** The credentials `PUT` bodies the page sent, in order. */
  function credentialPutBodies(): unknown[] {
    return vi
      .mocked(api.apiSend)
      .mock.calls.filter(([method, path]) => method === 'PUT' && path === CREDENTIALS_API)
      .map(([, , body]) => body)
  }

  /** A Save that adds Slack to a Telegram-only channel: both Slack keys and the settings. */
  async function addSlack(token: string) {
    const server = await loadPage({ ...BASE_SPEC, slackSettings: undefined, slack: undefined }, [
      'telegram-bot-token',
    ])
    selectProvider('Slack')
    fireEvent.change(screen.getByLabelText(/Slack App Name/), { target: { value: 'Evenfire' } })
    fireEvent.change(screen.getByLabelText('Slack Signing Secret'), {
      target: { value: 'fixture-signing-secret' },
    })
    replaceSlackToken(token)
    return server
  }

  const ENTER_TOKEN = 'Enter the Slack Bot User OAuth Token in the Provider step and save again.'

  it('BR-1: a bot token the validator refuses shows the server text and no Retry Save', async () => {
    const server = await loadPage()
    replaceSlackToken('xoxb-fixture token')
    server.faults.push(
      { request: 'PUT key slack-bot-token', error: slackBotTokenNotAscii() },
      { request: 'PUT key slack-bot-token', error: slackBotTokenNotAscii() }
    )
    await save(server)

    expect(saveMessage()).toBe(
      `Slack Bot User OAuth Token save failed: 400 Bad Request - ${SLACK_BOT_TOKEN_ASCII_TEXT}.`
    )
    expect(saveMessage()).not.toContain('Retry Save')
    // Witnesses: the banner names the field, the field keeps its edit, and the
    // next Save sends the same request again.
    expect(saveMessage()).toContain('Slack Bot User OAuth Token')
    selectProvider('Slack')
    expect(screen.getByLabelText('Slack Bot User OAuth Token')).toHaveValue('xoxb-fixture token')
    await save(server)
    expect(requests(server, 2)).toContain('PUT key slack-bot-token')
    const bodies = credentialPutBodies()
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toEqual(bodies[0])
    expect(bodies[0]).toEqual({ 'slack-bot-token': 'xoxb-fixture token' })
  })

  it('a token refused with slack_app_shared names the other channel and no status', async () => {
    const server = await loadPage()
    replaceSlackToken()
    server.faults.push({ request: 'PUT key slack-bot-token', error: slackAppShared() })
    await save(server)

    expect(saveMessage()).toBe(`Slack Bot User OAuth Token save failed: ${SHARED_ERROR}`)
    expect(requests(server, 1).filter(request => request.startsWith('PUT'))).toEqual([
      'PUT key slack-bot-token',
    ])
  })

  it('a token refused with slack_bot_token_rejected asks for a valid one and shows no status', async () => {
    const server = await loadPage()
    replaceSlackToken()
    server.faults.push({ request: 'PUT key slack-bot-token', error: slackBotTokenRejected() })
    await save(server)

    expect(saveMessage()).toBe(`Slack Bot User OAuth Token save failed: ${REJECTED_ERROR}`)
    expect(requests(server, 1).filter(request => request.startsWith('PUT'))).toEqual([
      'PUT key slack-bot-token',
    ])
  })

  it('a 503 of the Slack app check on the token PUT says to try again', async () => {
    const server = await loadPage()
    replaceSlackToken()
    server.faults.push({ request: 'PUT key slack-bot-token', error: slackAppCheckUnavailable() })
    await save(server)

    expect(saveTitle()).toBe('The credentials were not saved')
    expect(saveMessage()).toBe(`Slack Bot User OAuth Token save failed: ${APP_CHECK_ERROR}`)
    expect(saveMessage()).not.toContain('Retry Save')
    expect(saveMessage()).toContain('Slack Bot User OAuth Token')
  })

  it.each([
    ['slack_app_shared', 'xoxb-fixture-token', slackAppShared, SHARED_ERROR],
    [
      'the validator 400',
      'xoxb-fixture token',
      slackBotTokenNotAscii,
      `400 Bad Request - ${SLACK_BOT_TOKEN_ASCII_TEXT}.`,
    ],
  ] as const)(
    'a refused token and the required-key 400 on the spec show both, with no Retry Save (%s)',
    async (_case, token, refusal, tokenError) => {
      const server = await addSlack(token)
      server.faults.push({ request: 'PUT key slack-bot-token', error: refusal() })
      await save(server)

      expect(requests(server, 1)).toEqual([
        'PUT key slack-signing-secret',
        'PUT key slack-bot-token',
        'PUT spec',
        'GET keys',
      ])
      expect(saveMessage()).toBe(
        `Credential changes were saved, but channel settings were not: ${ENTER_TOKEN} ` +
          `Slack Bot User OAuth Token save failed: ${tokenError}`
      )
      expect(saveMessage()).not.toContain('Retry Save')
    }
  )

  it('a 503 token PUT followed by the required-key 400 has no Retry Save of the page', async () => {
    const server = await addSlack('xoxb-fixture-token')
    server.faults.push({ request: 'PUT key slack-bot-token', error: slackAppCheckUnavailable() })
    await save(server)

    expect(requests(server, 1)).toEqual([
      'PUT key slack-signing-secret',
      'PUT key slack-bot-token',
      'PUT spec',
      'GET keys',
    ])
    expect(saveMessage()).toBe(
      `Credential changes were saved, but channel settings were not: ${ENTER_TOKEN} ` +
        `Slack Bot User OAuth Token save failed: ${APP_CHECK_ERROR}`
    )
    expect(saveMessage()).not.toContain('Retry Save')
  })

  it('two failed writes are both named, in send order, with no Retry Save', async () => {
    const server = await loadPage()
    selectProvider('Slack')
    fireEvent.change(screen.getByLabelText('Slack Signing Secret'), {
      target: { value: 'fixture-signing-secret' },
    })
    replaceSlackToken()
    server.faults.push(
      { request: 'PUT key slack-signing-secret', error: internalServerError() },
      { request: 'PUT key slack-bot-token', error: slackAppShared() }
    )
    await save(server)

    expect(requests(server, 1)).toEqual([
      'GET channel',
      'PUT key slack-signing-secret',
      'PUT key slack-bot-token',
      'GET channel',
      'GET keys',
    ])
    expect(saveMessage()).toBe(
      `Slack Signing Secret save failed: ${SERVER_ERROR}. ` +
        `Slack Bot User OAuth Token save failed: ${SHARED_ERROR}`
    )
    expect(saveMessage()).not.toContain('Retry Save')
  })

  it('an unknown spec outcome says to reload and adds the failure sentence', async () => {
    const server = await loadPage()
    changeSetting()
    replaceSlackToken()
    server.faults.push(
      { request: 'PUT key slack-bot-token', error: slackAppShared() },
      { request: 'PUT spec', error: internalServerError() }
    )
    await save(server)

    expect(requests(server, 1)).toEqual(['PUT key slack-bot-token', 'PUT spec'])
    expect(saveMessage()).toBe(
      `${SERVER_ERROR}. ${INCOMPLETE_SAVE} ` +
        `Slack Bot User OAuth Token save failed: ${SHARED_ERROR}`
    )
  })

  it('a credential write with no answer: text shown, no Retry sentence, field dirty, Save enabled', async () => {
    const server = await loadPage()
    replaceSlackToken()
    server.faults.push({ request: 'PUT key slack-bot-token', error: noAnswer() })
    await save(server)

    expect(saveMessage()).toBe(
      'Slack Bot User OAuth Token save failed: Request timed out. Check that Control API is reachable.'
    )
    expect(saveMessage()).not.toContain('Retry Save')
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled()
    selectProvider('Slack')
    expect(screen.getByLabelText('Slack Bot User OAuth Token')).toHaveValue('xoxb-fixture-token')
  })

  it.each([
    [
      'M10: an accepted spec',
      true,
      'Channel settings were saved, but the authoritative refresh failed. Retry Save to refresh without resending successful credential changes. ' +
        `Slack Bot User OAuth Token save failed: ${SHARED_ERROR}`,
    ],
    [
      'M11: a clean spec and a stored key',
      false,
      'Credential changes were saved, but the authoritative refresh failed. Retry Save to refresh without resending successful credential changes. ' +
        `Slack Bot User OAuth Token save failed: ${SHARED_ERROR}`,
    ],
    [
      'M12: a clean spec and no stored key',
      false,
      `The authoritative refresh failed: ${SERVER_ERROR}. ` +
        `Slack Bot User OAuth Token save failed: ${SHARED_ERROR}`,
    ],
  ] as const)('a failed write and a failed refresh (%s)', async (cell, dirtySpec, expected) => {
    const server = await loadPage()
    if (dirtySpec) changeSetting()
    if (cell.startsWith('M11')) replaceTelegramToken()
    replaceSlackToken()
    server.faults.push(
      { request: 'PUT key slack-bot-token', error: slackAppShared() },
      { request: 'GET channel' },
      { request: 'GET channel', error: internalServerError() }
    )
    await save(server)

    const sent = requests(server, 1)
    // Witness: the final refresh was sent after the writes.
    expect(sent.lastIndexOf('GET channel')).toBeGreaterThan(sent.indexOf('PUT key slack-bot-token'))
    expect(saveMessage()).toBe(expected)
    expect(saveTitle()).toBe(
      cell.startsWith('M12') ? 'The credentials were not saved' : 'Some changes were not saved'
    )
    if (cell.startsWith('M12')) expect(saveMessage()).not.toContain('Retry Save')
  })

  it('a key write on a channel with a foreign ref shows the server text', async () => {
    const server = await loadPage({
      ...BASE_SPEC,
      credentialsSecretRef: { name: 'shared-credentials' },
    })
    replaceTelegramToken()
    server.faults.push({
      request: 'PUT key telegram-bot-token',
      error: foreignSecretRef(CHANNEL, 'shared-credentials'),
    })
    await save(server)

    expect(requests(server, 1).filter(request => request.startsWith('PUT'))).toEqual([
      'PUT key telegram-bot-token',
    ])
    expect(saveMessage()).toBe(
      `Telegram bot token save failed: 409 Conflict - ${foreignSecretRefText(CHANNEL, 'shared-credentials')}`
    )
  })
})

describe('EditCommunicationChannelPage — who can talk to the agent', () => {
  const NAME = 'access-channel'
  const PATH = `/api/v1/admin/communication-channels/${NAME}`
  const EVERYONE = 'Everyone in Evenfire'
  const SELECTED = 'Only selected members and teams'
  const CONFIRM = 'Save and give access'
  const holdersFailed = (agent: string) => `Could not load who has the agent ${agent}.`
  const INCOMPLETE_SAVE =
    "Reload the page to see the channel's access and who has the agent before saving again."

  type Access = { mode?: string; users: string[]; teams: string[] }
  type Base = { hostRef: string; mode: string; users: string[]; teams: string[] }
  type AccessChange = {
    base?: Base
    access?: { mode: string; users?: string[]; teams?: string[] }
    grantUsers?: string[]
    grantTeams?: string[]
  }
  type PutBody = {
    spec: ChannelSpec & { hostRef: string; access: Access }
    accessChange: AccessChange
  }

  function person(id: string) {
    return { id, email: `${id}@example.com`, name: null, displayName: `Person ${id}` }
  }
  function failure(status: number, body: Record<string, unknown>, statusText = '') {
    return api.formatApiError(new Response(null, { status, statusText }), JSON.stringify(body))
  }

  /**
   * The channel route as the save contract states it: without `access` the
   * stored agent, mode and list stay; with it they are replaced after `base`
   * matched. `holders` receives the people of `grantUsers`.
   */
  function serveChannel(hostRef: string, access: Access) {
    const server = {
      hostRef,
      access,
      holders: { 'agent-a': ['a1', 'a2'], 'agent-b': ['b1'] } as Record<string, string[]>,
      settings: {
        telegramSettings: { botHandle: '@ops_bot', replyOnlyWhenMentioned: false },
        telegram: [{ channelId: 'chat-1', title: 'Fixture chat', chatType: 'private' }],
      } as ChannelSpec,
      readFailures: 0,
      putFailure: null as Error | null,
      processesAccess: true,
    }
    navigation.params = { name: NAME }
    vi.mocked(api.apiGet).mockImplementation(async (path, _query, options) => {
      if (path === '/api/v1/admin/hosts') {
        return { items: ['agent-a', 'agent-b'].map(name => ({ metadata: { name } })) }
      }
      if (path === `${PATH}/credentials`) return { keys: ['telegram-bot-token'] }
      if (path !== PATH) return { items: [] }
      if (!options?.signal && server.readFailures > 0) {
        server.readFailures -= 1
        throw new Error('read failed')
      }
      return {
        item: {
          metadata: { name: NAME, namespace: 'channels' },
          spec: structuredClone({
            ...server.settings,
            hostRef: server.hostRef,
            access: server.access,
          }),
        },
      }
    })
    vi.mocked(api.apiSend).mockImplementation(async (method, path, body) => {
      if (method !== 'PUT' || path !== PATH) return {}
      if (server.putFailure) throw server.putFailure
      const { spec, accessChange } = structuredClone(body as PutBody)
      const { hostRef: nextHost, access: nextAccess, ...settings } = spec
      if (!server.processesAccess) {
        server.settings = settings
        server.hostRef = nextHost
        server.access = nextAccess
        return {}
      }
      const { base, access: chosen, grantUsers = [] } = accessChange
      let grantedEveryone: { agent: string; users: number } | undefined
      if (chosen) {
        const stored = {
          hostRef: server.hostRef,
          mode: server.access.mode ?? 'members',
          users: [...server.access.users].sort(),
          teams: [...server.access.teams].sort(),
        }
        const seen = { ...base!, users: [...base!.users].sort(), teams: [...base!.teams].sort() }
        if (JSON.stringify(stored) !== JSON.stringify(seen)) {
          throw failure(409, { error: 'conflict', reason: 'access_base_changed' })
        }
        if (chosen.mode === 'workspace') {
          if (stored.mode !== 'workspace' || stored.hostRef !== nextHost) {
            grantedEveryone = { agent: nextHost, users: 5 }
          }
          const kept = stored.hostRef === nextHost ? server.access : { users: [], teams: [] }
          server.access = { mode: 'workspace', users: kept.users, teams: kept.teams }
        } else {
          server.access = { mode: 'members', users: chosen.users!, teams: chosen.teams! }
        }
        server.hostRef = nextHost
        server.holders[nextHost] = [...new Set([...server.holders[nextHost], ...grantUsers])]
      }
      server.settings = settings
      return { accessChangeApplied: true, ...(grantedEveryone ? { grantedEveryone } : {}) }
    })
    vi.mocked(api.getAgentUsers).mockImplementation(async agent => ({
      items: server.holders[agent].map(person),
      activeMembersWithoutAgent: 5,
    }))
    vi.mocked(api.getAgentTeams).mockResolvedValue({ items: [] })
    vi.mocked(api.getAdminUsers).mockResolvedValue({
      items: ['a1', 'a2', 'b1', 'x1'].map(id => ({
        ...person(id),
        picture: null,
        activeTeamCount: 0,
      })),
    })
    vi.mocked(api.getAdminTeams).mockResolvedValue({ items: [] })
    return server
  }

  afterEach(() => {
    vi.mocked(api.apiSend).mockReset().mockResolvedValue({})
    vi.mocked(api.getAgentUsers).mockReset().mockResolvedValue({ items: [] })
    vi.mocked(api.getAgentTeams).mockReset().mockResolvedValue({ items: [] })
    vi.mocked(api.getAdminUsers).mockReset().mockResolvedValue({ items: [] })
    vi.mocked(api.getAdminTeams).mockReset().mockResolvedValue({ items: [] })
  })

  function puts(): PutBody[] {
    return vi
      .mocked(api.apiSend)
      .mock.calls.filter(([method, path]) => method === 'PUT' && path === PATH)
      .map(call => call[2] as PutBody)
  }
  const saveButton = () => screen.getByRole('button', { name: 'Save changes' })
  const openStep = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }))
  const AGENT_STEP = /Name and assign/
  const PROVIDER_STEP = /Connection and credentials/
  const ACCESS_STEP = /Members and teams/
  async function openAccessStep() {
    await renderLoadedPage()
    openStep(ACCESS_STEP)
    await screen.findByRole('radiogroup', { name: 'Who can talk to this agent' })
    await waitFor(() => expect(screen.queryByText('Loading members...')).not.toBeInTheDocument())
  }
  function chooseAgent(name: string) {
    openStep(AGENT_STEP)
    fireEvent.click(screen.getByRole('button', { name: /^Agent\b/i }))
    fireEvent.click(screen.getByRole('option', { name }))
  }
  function changeSetting(value = '@other_bot') {
    openStep(PROVIDER_STEP)
    fireEvent.change(screen.getByLabelText(/Telegram bot handle/), { target: { value } })
  }
  async function pressSave() {
    await waitFor(() => expect(saveButton()).toBeEnabled())
    fireEvent.click(saveButton())
  }
  async function deleteFixtureConversation() {
    openStep(PROVIDER_STEP)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Actions for Fixture chat' }))
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
    await user.click(await screen.findByRole('button', { name: 'Delete conversation' }))
  }
  const left = () => waitFor(() => expect(navigation.push).toHaveBeenCalledTimes(1))

  it('sends the shown access, the loaded one and the marks after a list edit', async () => {
    serveChannel('agent-a', { users: ['a1'], teams: ['team-x'] })
    await openAccessStep()
    fireEvent.click(await screen.findByRole('option', { name: 'Person x1' }))
    await pressSave()
    await left()
    expect(puts()).toHaveLength(1)
    expect(puts()[0].accessChange).toEqual({
      base: { hostRef: 'agent-a', mode: 'members', users: ['a1'], teams: ['team-x'] },
      access: { mode: 'members', users: ['a1', 'x1'], teams: ['team-x'] },
      grantUsers: ['x1'],
      grantTeams: [],
    })
    // An older server stores the list from the spec.
    expect(puts()[0].spec.access).toEqual({
      mode: 'members',
      users: ['a1', 'x1'],
      teams: ['team-x'],
    })
  })

  it('does not save with Enter in the search of members', async () => {
    const user = userEvent.setup()
    serveChannel('agent-a', { users: ['x1'], teams: [] })
    await openAccessStep()
    await user.click(await screen.findByRole('button', { name: 'Give access to Person x1' }))
    await waitFor(() => expect(saveButton()).toBeEnabled())
    await user.type(screen.getByRole('textbox', { name: 'Search members...' }), 'a1{Enter}')
    expect(puts()).toHaveLength(0)

    // The same form saves with its button.
    await user.click(saveButton())
    await left()
    expect(puts()).toHaveLength(1)
  })

  it('can save when "Give access" is the only change', async () => {
    const server = serveChannel('agent-a', { users: ['x1'], teams: [] })
    await openAccessStep()
    expect(saveButton()).toBeDisabled()
    fireEvent.click(await screen.findByRole('button', { name: 'Give access to Person x1' }))
    await pressSave()
    await left()
    expect(puts()[0].accessChange).toMatchObject({
      access: { mode: 'members', users: ['x1'], teams: [] },
      grantUsers: ['x1'],
    })
    expect(server.holders['agent-a']).toContain('x1')
  })

  it('keeps the access another writer stored when only settings were edited', async () => {
    const server = serveChannel('agent-a', { users: ['a1'], teams: [] })
    await renderLoadedPage()
    server.access = { mode: 'members', users: ['a1', 'a2'], teams: ['team-x'] }
    changeSetting()
    await pressSave()
    await left()
    expect(puts()[0].accessChange).toEqual({})
    // The loaded access travels in the spec for an older server only.
    expect(puts()[0].spec).toMatchObject({
      hostRef: 'agent-a',
      access: { mode: 'members', users: ['a1'], teams: [] },
      telegramSettings: { botHandle: '@other_bot' },
    })
    expect(server.access.users).toEqual(['a1', 'a2'])
  })

  it('asks to reload when the stored access changed under an access edit', async () => {
    const server = serveChannel('agent-a', { users: ['a1'], teams: [] })
    await openAccessStep()
    fireEvent.click(await screen.findByRole('option', { name: 'Person a2' }))
    server.access = { mode: 'members', users: ['x1'], teams: [] }
    await pressSave()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "This channel's agent, access mode or list changed while you were editing. Reload the page; your changes were not saved."
    )
    expect(puts()).toHaveLength(1)
    expect(server.access.users).toEqual(['x1'])
    // The edit stays on the page.
    expect(screen.getByRole('button', { name: 'Remove Person a2' })).toBeVisible()
    expect(navigation.push).not.toHaveBeenCalled()
  })

  it.each([
    [
      'the channel changed while saving',
      () => failure(409, { error: 'conflict', reason: 'resource_changed' }),
      'The channel was not saved',
      'This channel changed while it was being saved. Save again.',
    ],
    [
      'a person was deleted',
      () => failure(422, { error: 'access_subject_not_found', userIds: ['a2'], teamIds: [] }),
      'The channel was not saved',
      'Person a2 is no longer active or was deleted. Remove them from the list and save again.',
    ],
    [
      'the server failed',
      () => failure(500, { error: 'Internal Server Error' }, 'Internal Server Error'),
      'The channel may not have been saved',
      `500 Internal Server Error - Internal Server Error. ${INCOMPLETE_SAVE}`,
    ],
    [
      'no answer came',
      () => new Error(api.REQUEST_TIMED_OUT_MESSAGE),
      'The channel may not have been saved',
      `Request timed out. Check that Control API is reachable. ${INCOMPLETE_SAVE}`,
    ],
  ])('keeps the edits and says what to do when %s', async (_label, error, title, text) => {
    const server = serveChannel('agent-a', { users: ['a1'], teams: [] })
    await openAccessStep()
    fireEvent.click(await screen.findByRole('option', { name: 'Person a2' }))
    server.putFailure = error()
    await pressSave()
    await screen.findByRole('alert')
    expect(saveTitle()).toBe(title)
    expect(saveMessage()).toBe(text)
    expect(navigation.push).not.toHaveBeenCalled()
    expect(screen.queryByText(/^Communication channel .* updated/)).not.toBeInTheDocument()

    server.putFailure = null
    await pressSave()
    await left()
    expect(puts()[1]).toEqual(puts()[0])
  })

  it.each([
    [
      'access_base_changed',
      "This channel's agent, access mode or list changed while you were editing. Reload the page; your changes were not saved.",
    ],
    [
      'settings_base_changed',
      "This channel's settings changed while you were editing, so your version of them was not saved. Reload the page and apply your changes again.",
    ],
    [
      'provider_has_conversations',
      'Someone confirmed a new conversation while you were editing, so the channel was not saved. Reload the page to see it and make your changes again. To turn the provider off, delete that conversation too.',
    ],
  ])('says that credentials were saved when the channel was not: %s', async (reason, text) => {
    const server = serveChannel('agent-a', { users: ['a1'], teams: [] })
    await openAccessStep()
    fireEvent.click(await screen.findByRole('option', { name: 'Person a2' }))
    openStep(PROVIDER_STEP)
    fireEvent.change(screen.getByLabelText('Telegram bot token'), {
      target: { value: 'fake-token' },
    })
    server.putFailure = failure(409, { error: 'conflict', reason })
    await pressSave()
    await screen.findByRole('alert')
    expect(saveTitle()).toBe('Some changes were not saved')
    expect(saveMessage()).toBe(
      `Credential changes were saved, but channel settings were not: ${text}`
    )
    expect(puts()).toHaveLength(1)
  })

  describe('deleting a conversation', () => {
    it('leaves the access edits unsaved, and the next Save sends them', async () => {
      const server = serveChannel('agent-a', { users: ['a1'], teams: [] })
      await openAccessStep()
      fireEvent.click(await screen.findByRole('option', { name: 'Person a2' }))
      await deleteFixtureConversation()
      await waitFor(() => expect(screen.queryByText('Fixture chat')).not.toBeInTheDocument())
      expect(puts()[0]).toMatchObject({
        spec: { access: { mode: 'members', users: ['a1'], teams: [] } },
        accessChange: {},
      })
      expect(server.access.users).toEqual(['a1'])

      await pressSave()
      await left()
      expect(puts()[1].accessChange).toMatchObject({
        base: { users: ['a1'] },
        access: { users: ['a1', 'a2'] },
      })
    })

    it('shows the cause and to reload when nothing says whether it was stored', async () => {
      const server = serveChannel('agent-a', { users: ['a1'], teams: [] })
      await openAccessStep()
      server.putFailure = failure(500, { error: 'Internal Server Error' }, 'Internal Server Error')
      await deleteFixtureConversation()

      await screen.findByRole('alert')
      expect(saveTitle()).toBe('The channel may not have been saved')
      expect(saveMessage()).toBe(
        `500 Internal Server Error - Internal Server Error. ${INCOMPLETE_SAVE}`
      )
      expect(puts()).toHaveLength(1)
      expect(screen.getByText('Fixture chat')).toBeInTheDocument()
    })

    it('does not learn the access another writer stored, so a later edit is refused', async () => {
      const server = serveChannel('agent-a', { users: ['a1'], teams: [] })
      await openAccessStep()
      server.access = { mode: 'members', users: ['x1'], teams: [] }
      await deleteFixtureConversation()
      await waitFor(() => expect(screen.queryByText('Fixture chat')).not.toBeInTheDocument())
      expect(server.access.users).toEqual(['x1'])

      openStep(ACCESS_STEP)
      fireEvent.click(await screen.findByRole('option', { name: 'Person a2' }))
      await pressSave()
      expect(await screen.findByRole('alert')).toHaveTextContent(/Reload the page/)
      expect(server.access.users).toEqual(['x1'])
    })

    it.each([true, false])(
      'keeps the access state when its read-back fails (access edited: %s)',
      async edited => {
        const server = serveChannel('agent-a', { users: ['a1'], teams: [] })
        await openAccessStep()
        if (edited) fireEvent.click(await screen.findByRole('option', { name: 'Person a2' }))
        server.readFailures = 1
        // The page falls back to the channel list only on its first load.
        await deleteFixtureConversation()
        expect(await screen.findByRole('alert')).toHaveTextContent(
          /the authoritative refresh failed/
        )
        await pressSave()
        await left()
        expect(
          puts()
            .slice(1)
            .map(put => put.accessChange.access)
        ).toEqual(edited ? [{ mode: 'members', users: ['a1', 'a2'], teams: [] }] : [])
      }
    )
  })

  describe('opening to everyone', () => {
    it('asks first, grants, and reports the number of the answer', async () => {
      const server = serveChannel('agent-a', { users: ['a1'], teams: [] })
      await openAccessStep()
      fireEvent.click(screen.getByRole('radio', { name: EVERYONE }))
      await pressSave()
      const dialog = await screen.findByRole('alertdialog', { name: 'Give agent-a to everyone?' })
      expect(dialog).toHaveAccessibleDescription(/^5 members who do not have the agent agent-a/)
      expect(puts()).toHaveLength(0)
      expect(screen.getByRole('radio', { name: SELECTED, hidden: true })).toBeDisabled()

      fireEvent.click(within(dialog).getByRole('button', { name: CONFIRM }))
      await left()
      expect(puts()).toHaveLength(1)
      expect(puts()[0].accessChange).toEqual({
        base: { hostRef: 'agent-a', mode: 'members', users: ['a1'], teams: [] },
        access: { mode: 'workspace' },
      })
      expect(server.access).toEqual({ mode: 'workspace', users: ['a1'], teams: [] })
      expect(screen.getByText(/5 members got the agent agent-a\.$/)).toBeInTheDocument()
    })

    it('drops the failed load of the holders once the question could read them', async () => {
      serveChannel('agent-a', { users: ['a1'], teams: [] })
      vi.mocked(api.getAgentUsers).mockRejectedValueOnce(new Error('500 Internal Server Error'))
      await openAccessStep()
      expect(await screen.findByText(holdersFailed('agent-a'))).toBeVisible()
      fireEvent.click(screen.getByRole('radio', { name: EVERYONE }))
      await pressSave()
      fireEvent.click(
        within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' })
      )
      await waitFor(() =>
        expect(screen.queryByText(holdersFailed('agent-a'))).not.toBeInTheDocument()
      )
      expect(saveButton()).toHaveFocus()
    })

    it('does not load the holders again when they arrived while the question was open', async () => {
      serveChannel('agent-a', { users: ['a1'], teams: [] })
      vi.mocked(api.getAgentUsers).mockRejectedValueOnce(new Error('500 Internal Server Error'))
      await openAccessStep()
      expect(await screen.findByText(holdersFailed('agent-a'))).toBeVisible()
      fireEvent.click(screen.getByRole('radio', { name: EVERYONE }))
      const holderLoads = () =>
        vi.mocked(api.getAgentUsers).mock.calls.filter(([, options]) => options?.signal)
      const cancel = async () =>
        fireEvent.click(
          within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' })
        )

      // The first question starts a retry, held until the second one is open.
      const answer = await vi.mocked(api.getAgentUsers)('agent-a')
      let arrive!: (value: typeof answer) => void
      await pressSave()
      await screen.findByRole('alertdialog')
      vi.mocked(api.getAgentUsers).mockReturnValueOnce(
        new Promise(resolve => {
          arrive = resolve
        })
      )
      await cancel()
      await waitFor(() => expect(holderLoads()).toHaveLength(2))
      await pressSave()
      await screen.findByRole('alertdialog')
      expect(screen.getByText(holdersFailed('agent-a'))).toBeInTheDocument()
      await act(async () => arrive(answer))
      expect(screen.queryByText(holdersFailed('agent-a'))).not.toBeInTheDocument()

      await cancel()
      await waitFor(() => expect(saveButton()).toHaveFocus())
      expect(holderLoads()).toHaveLength(2)
    })

    it('sends nothing when cancelled or when the count is missing', async () => {
      serveChannel('agent-a', { users: ['a1'], teams: [] })
      await openAccessStep()
      fireEvent.click(screen.getByRole('radio', { name: EVERYONE }))
      await pressSave()
      fireEvent.click(
        within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' })
      )
      await waitFor(() => expect(saveButton()).toHaveFocus())
      expect(screen.getByRole('radio', { name: EVERYONE })).toBeChecked()

      vi.mocked(api.getAgentUsers).mockResolvedValueOnce({ items: [] })
      await pressSave()
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Could not load how many members would get this agent. Try again.'
      )
      expect(saveTitle()).toBe('The channel was not saved')
      expect(puts()).toHaveLength(0)
    })

    it('names the agent an open channel leaves', async () => {
      const server = serveChannel('agent-a', { mode: 'workspace', users: ['old'], teams: [] })
      await renderLoadedPage()
      chooseAgent('agent-b')
      await pressSave()
      const dialog = await screen.findByRole('alertdialog', { name: 'Give agent-b to everyone?' })
      expect(dialog).toHaveAccessibleDescription(/Members keep the access they have to agent-a\.$/)
      fireEvent.click(within(dialog).getByRole('button', { name: CONFIRM }))
      await left()
      expect(puts()[0].spec).toMatchObject({
        hostRef: 'agent-b',
        access: { mode: 'workspace', users: [], teams: [] },
      })
      expect(server.access.users).toEqual([])
    })

    it('says who can talk in a channel that is already open, and does not ask again', async () => {
      serveChannel('agent-a', { mode: 'workspace', users: [], teams: [] })
      await openAccessStep()
      expect(
        screen.getByText(/^Everyone who has the agent agent-a can talk to it here/)
      ).toBeVisible()
      expect(
        screen.getByText('5 active members do not have this agent and cannot talk here.')
      ).toBeVisible()
      changeSetting()
      await pressSave()
      await left()
      expect(puts()[0].accessChange).toEqual({})
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    })
  })

  it('opens the access step instead of saving a list nobody has seen', async () => {
    const server = serveChannel('agent-a', { users: ['a1'], teams: [] })
    await renderLoadedPage()
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
    chooseAgent('agent-b')
    await pressSave()

    expect(
      await screen.findByRole('radiogroup', { name: 'Who can talk to this agent' })
    ).toBeVisible()
    expect(await screen.findByText(/^Everyone who has the agent is selected/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Remove Person b1' })).toBeVisible()
    expect(puts()).toHaveLength(0)

    await pressSave()
    await left()
    expect(puts()[0].accessChange).toEqual({
      base: { hostRef: 'agent-a', mode: 'members', users: ['a1'], teams: [] },
      access: { mode: 'members', users: ['b1'], teams: [] },
    })
    expect(server.hostRef).toBe('agent-b')
  })

  it('cannot save a list that could not be started', async () => {
    serveChannel('agent-a', { users: ['a1'], teams: [] })
    await renderLoadedPage()
    chooseAgent('agent-b')
    vi.mocked(api.getAgentUsers).mockRejectedValue(new Error('holders failed'))
    await pressSave()
    expect(await screen.findByText(holdersFailed('agent-b'))).toBeVisible()
    expect(saveButton()).toBeDisabled()
    fireEvent.submit(saveButton().closest('form')!)
    expect(puts()).toHaveLength(0)
  })

  describe('after an accepted save whose read-back failed', () => {
    it('grants nobody again on the second Save', async () => {
      const server = serveChannel('agent-a', { users: ['x1'], teams: [] })
      await openAccessStep()
      fireEvent.click(await screen.findByRole('button', { name: 'Give access to Person x1' }))
      vi.mocked(api.getAgentUsers).mockClear()
      server.readFailures = 1
      await pressSave()
      expect(await screen.findByRole('alert')).toHaveTextContent(/authoritative refresh failed/)
      expect(server.holders['agent-a']).toContain('x1')
      await waitFor(() => expect(api.getAgentUsers).toHaveBeenCalledTimes(1))

      // Another administrator takes the agent from that person meanwhile.
      server.holders['agent-a'] = ['a1']
      await pressSave()
      await left()
      expect(puts()).toHaveLength(1)
      expect(server.holders['agent-a']).toEqual(['a1'])
    })

    it('starts a restriction with the people the opening gave the agent to', async () => {
      const server = serveChannel('agent-a', { users: ['a1'], teams: [] })
      await openAccessStep()
      fireEvent.click(screen.getByRole('radio', { name: EVERYONE }))
      server.readFailures = 1
      await pressSave()
      server.holders['agent-a'] = ['a1', 'a2', 'x1']
      fireEvent.click(await screen.findByRole('button', { name: CONFIRM }))
      expect(await screen.findByRole('alert')).toHaveTextContent(/authoritative refresh failed/)

      fireEvent.click(await screen.findByRole('radio', { name: SELECTED }))
      expect(await screen.findByText(/^Everyone who has the agent is selected/)).toBeVisible()
      await pressSave()
      await left()
      expect(puts()[1].accessChange).toEqual({
        base: { hostRef: 'agent-a', mode: 'workspace', users: ['a1'], teams: [] },
        access: { mode: 'members', users: ['a1', 'a2', 'x1'], teams: [] },
      })
    })
  })

  it.each([
    [
      SELECTED,
      { mode: 'workspace', users: [], teams: [] },
      'The server saved the channel but did not process the access change. People you added may not have the agent. Reload the page and check.',
    ],
    [
      EVERYONE,
      { users: ['a1'], teams: [] },
      'The server saved the channel but did not give the agent to anyone. Set the channel to selected members, save, then set it to Everyone again.',
    ],
  ])('warns when an older server did not process a change to "%s"', async (mode, stored, text) => {
    const server = serveChannel('agent-a', stored)
    server.processesAccess = false
    await openAccessStep()
    fireEvent.click(screen.getByRole('radio', { name: mode }))
    await pressSave()
    if (mode === EVERYONE) {
      fireEvent.click(await screen.findByRole('button', { name: CONFIRM }))
    }
    await screen.findByRole('alert')
    expect(saveTitle()).toBe('The access change was not processed')
    expect(saveMessage()).toBe(text)
    expect(puts()).toHaveLength(1)
    expect(navigation.push).not.toHaveBeenCalled()
  })

  it('names the unprocessed access change also when the page cannot be refreshed', async () => {
    const server = serveChannel('agent-a', { users: ['a1'], teams: [] })
    server.processesAccess = false
    await openAccessStep()
    fireEvent.click(await screen.findByRole('option', { name: 'Person a2' }))
    server.readFailures = 1
    await pressSave()
    expect(await screen.findByRole('alert')).toHaveTextContent(/authoritative refresh failed/)
    expect(saveTitle()).toBe('The access change was not processed')
  })

  describe('a channel with email', () => {
    const EMAIL = [{ channelId: 'INBOX', emails: ['someone@example.com'] }]
    /** The rule of the server: an email channel cannot be open to everyone. */
    function refuseOpenEmail(server: ReturnType<typeof serveChannel>) {
      const accept = vi.mocked(api.apiSend).getMockImplementation()!
      vi.mocked(api.apiSend).mockImplementation(async (method, path, body, ...rest) => {
        const { spec, accessChange } = body as PutBody
        const mode = accessChange.access?.mode ?? server.access.mode
        if (spec.email && mode === 'workspace') throw failure(422, { error: 'open email channel' })
        return accept(method, path, body, ...rest)
      })
    }

    it('works as a list, with no mode to choose', async () => {
      const server = serveChannel('agent-a', { users: ['a1'], teams: [] })
      server.settings.email = EMAIL
      refuseOpenEmail(server)
      await renderLoadedPage()
      openStep(ACCESS_STEP)
      fireEvent.click(await screen.findByRole('option', { name: 'Person a2' }))
      expect(screen.queryByRole('radio')).not.toBeInTheDocument()
      await pressSave()
      await left()
      expect(puts()[0].accessChange.access).toEqual({
        mode: 'members',
        users: ['a1', 'a2'],
        teams: [],
      })
      expect(puts()[0].spec.email).toEqual(EMAIL)
    })

    it('is saved as a list when it was stored open, and keeps the other edits', async () => {
      const server = serveChannel('agent-a', { mode: 'workspace', users: ['old'], teams: [] })
      server.settings.email = EMAIL
      refuseOpenEmail(server)
      await renderLoadedPage()
      changeSetting()

      // Neither action may send the open access the server refuses.
      await pressSave()
      expect(await screen.findByText(/^Everyone who has the agent is selected/)).toBeVisible()
      expect(screen.queryByRole('radio')).not.toBeInTheDocument()
      openStep(PROVIDER_STEP)
      fireEvent.click(screen.getByRole('button', { name: 'Actions for Fixture chat' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'A channel with email cannot be open to everyone. Review the members and teams, save, and then delete the conversation.'
      )
      expect(saveTitle()).toBe('The channel was not saved')
      expect(await screen.findByText(/^Everyone who has the agent is selected/)).toBeVisible()
      expect(puts()).toHaveLength(0)

      await pressSave()
      await left()
      expect(puts()).toHaveLength(1)
      expect(puts()[0]).toMatchObject({
        spec: { email: EMAIL, telegramSettings: { botHandle: '@other_bot' } },
        accessChange: {
          base: { mode: 'workspace', users: ['old'] },
          access: { mode: 'members', users: ['a1', 'a2'], teams: [] },
        },
      })

      // The channel is a list now, so the deletion goes through.
      await deleteFixtureConversation()
      await waitFor(() => expect(puts()).toHaveLength(2))
      expect(puts()[1].accessChange).toEqual({})
      expect(server.settings.telegram).toEqual([])
    })
  })

  it('shows the holders of after a save when an earlier read is still pending', async () => {
    const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
    const server = serveChannel('agent-a', { mode: 'workspace', users: [], teams: [] })
    // The real reads, with only the network replaced: the reuse of a pending
    // read happens inside them.
    const requests: Array<{ users: string[]; signal?: AbortSignal | null; answer: () => void }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).includes('/users')) return Response.json({ items: [] })
        const users = [...server.holders['agent-a']]
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('cancelled', 'AbortError'))
          )
          requests.push({
            users,
            signal: init?.signal,
            answer: () =>
              resolve(Response.json({ items: users.map(person), activeMembersWithoutAgent: 3 })),
          })
        })
      })
    )
    vi.mocked(api.getAgentUsers).mockImplementation(actual.getAgentUsers)
    vi.mocked(api.getAgentTeams).mockImplementation(actual.getAgentTeams)
    try {
      await renderLoadedPage()
      openStep(ACCESS_STEP)
      await waitFor(() => expect(requests).toHaveLength(1))
      changeSetting()
      server.holders['agent-a'] = ['a1', 'a2', 'x1']
      await pressSave()
      await left()

      openStep(ACCESS_STEP)
      await waitFor(() => expect(requests).toHaveLength(2))
      expect(requests[0].signal?.aborted).toBe(true)
      await act(async () => {
        requests[0].answer()
        requests[1].answer()
      })
      fireEvent.click(screen.getByRole('radio', { name: SELECTED }))
      expect(await screen.findByRole('button', { name: 'Remove Person x1' })).toBeVisible()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('settings base', () => {
  const NAME = 'settings-base-channel'
  const PATH = `/api/v1/admin/communication-channels/${NAME}`
  const CHANGED_TEXT =
    "This channel's settings changed while you were editing, so your version of them was not saved. Reload the page and apply your changes again."
  const SETTINGS = ['telegramSettings', 'slackSettings', 'teamsSettings', 'email'] as const
  const LISTS = ['telegram', 'slack', 'teams'] as const
  const SLACK_LIST = [{ channelId: 'C1', workspaceId: 'T1', userIds: ['U1'] }]
  /** No settings block is what the form would build: one lacks a flag and one is empty. */
  const STORED: ChannelSpec = {
    hostRef: 'agent-a',
    access: { mode: 'members', users: [], teams: [] },
    telegramSettings: { botHandle: '@ops_bot' },
    telegram: [
      { channelId: 'chat-1', chatType: 'private', title: 'Alpha' },
      { channelId: ' chat-1 ', chatType: 'private', title: 'Beta' },
    ],
    teamsSettings: {},
    slack: SLACK_LIST,
    email: [{ channelId: 'inbox', emails: ['a1@example.com'] }],
  }

  type PutBody = {
    spec: ChannelSpec
    settingsBase?: ChannelSpec
    conversationRemoval?: { provider: string; channelId: string }
  }

  function settingsOf(spec: ChannelSpec): ChannelSpec {
    return Object.fromEntries(
      SETTINGS.filter(key => spec[key] !== undefined).map(key => [key, spec[key]])
    )
  }

  /**
   * The channel route. With `settingsBase` it compares the base with the stored
   * settings, takes the lists from the stored channel and applies
   * `conversationRemoval`; without it, and in the `old` route that knows neither
   * field, the lists of the body are stored. It answers the stored channel.
   */
  function serveSettings(stored: ChannelSpec = STORED) {
    navigation.params = { name: NAME }
    const server = {
      spec: structuredClone(stored),
      bodies: [] as PutBody[],
      old: false,
      readFailures: 0,
      /** The next PUT is stored and its answer never arrives. */
      loseAnswer: false,
      answersSpec: true,
    }
    const channel = () => ({
      metadata: { name: NAME, namespace: 'channels' },
      spec: structuredClone(server.spec),
    })
    vi.mocked(api.apiGet).mockImplementation(async (path, _query, options) => {
      if (path === '/api/v1/admin/hosts') return { items: [{ metadata: { name: 'agent-a' } }] }
      if (path === `${PATH}/credentials`) return { keys: ['telegram-bot-token'] }
      if (path !== PATH) return { items: [] }
      // The status poll is the only read with a signal.
      if (!options?.signal && server.readFailures > 0) {
        server.readFailures -= 1
        throw new Error('read failed')
      }
      return { item: channel() }
    })
    vi.mocked(api.apiSend).mockImplementation(async (method, path, sent) => {
      if (method !== 'PUT' || path !== PATH) throw new Error(`unexpected ${method} ${path}`)
      const body = JSON.parse(JSON.stringify(sent)) as PutBody
      server.bodies.push(body)
      const next = body.spec
      if (!server.old && body.settingsBase) {
        if (!isDeepStrictEqual(body.settingsBase, settingsOf(server.spec))) {
          throw answer(409, 'Conflict', { error: 'conflict', reason: 'settings_base_changed' })
        }
        for (const provider of LISTS) {
          const list = server.spec[provider] as { channelId: string }[] | undefined
          const { conversationRemoval: removal } = body
          const carried =
            removal?.provider === provider
              ? list?.filter(entry => entry.channelId !== removal.channelId)
              : list
          delete next[provider]
          if (!carried?.length) continue
          if (provider !== 'slack' && !next[`${provider}Settings`]) {
            throw answer(409, 'Conflict', {
              error: 'conflict',
              reason: 'provider_has_conversations',
            })
          }
          next[provider] = carried
        }
      }
      server.spec = next
      if (server.loseAnswer) {
        server.loseAnswer = false
        throw new Error(api.REQUEST_TIMED_OUT_MESSAGE)
      }
      return { ...(server.answersSpec ? channel() : {}), accessChangeApplied: true }
    })
    return server
  }

  const botHandle = () => screen.getByLabelText(/Telegram bot handle/)

  async function saveHandle(value: string) {
    fireEvent.change(botHandle(), { target: { value } })
    await pressSave()
  }

  async function pressSave() {
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Saving...' })).toBeNull())
  }

  /** Another page saves a new bot handle. */
  function saveElsewhere(server: ReturnType<typeof serveSettings>) {
    server.spec = { ...server.spec, telegramSettings: { botHandle: '@other_bot' } }
  }

  it('sends the settings blocks as the server gave them, and no block the channel lacks', async () => {
    const server = serveSettings()
    await renderLoadedPage()

    await saveHandle('@next_bot')

    expect(server.bodies).toHaveLength(1)
    expect(server.bodies[0].settingsBase).toStrictEqual({
      telegramSettings: { botHandle: '@ops_bot' },
      teamsSettings: {},
      email: STORED.email,
    })
    expect(server.spec).toHaveProperty('telegramSettings.botHandle', '@next_bot')
    expect(navigation.push).toHaveBeenCalled()
  })

  it('is refused when another page changed a setting, and keeps the typed value', async () => {
    const server = serveSettings()
    await renderLoadedPage()
    saveElsewhere(server)

    await saveHandle('@next_bot')

    expect(server.bodies).toHaveLength(1)
    expect(saveMessage()).toBe(CHANGED_TEXT)
    expect(server.spec).toHaveProperty('telegramSettings', { botHandle: '@other_bot' })
    expect(botHandle()).toHaveValue('@next_bot')
    expect(navigation.push).not.toHaveBeenCalled()
  })

  it('comes from the answer of the last save when the read back failed', async () => {
    const server = serveSettings()
    await renderLoadedPage()
    server.readFailures = 1
    await saveHandle('@next_bot')
    expect(saveMessage()).toMatch(/authoritative refresh failed/)
    const stored = settingsOf(server.spec)

    await saveHandle('@third_bot')

    expect(server.bodies).toHaveLength(2)
    expect(server.bodies[1].settingsBase).toStrictEqual(stored)
    expect(server.spec).toHaveProperty('telegramSettings.botHandle', '@third_bot')
  })

  it('still notices another save made after that answer', async () => {
    const server = serveSettings()
    await renderLoadedPage()
    server.readFailures = 1
    await saveHandle('@next_bot')
    expect(saveMessage()).toMatch(/authoritative refresh failed/)
    saveElsewhere(server)

    await saveHandle('@third_bot')

    expect(server.bodies).toHaveLength(2)
    expect(saveMessage()).toBe(CHANGED_TEXT)
    expect(server.spec).toHaveProperty('telegramSettings.botHandle', '@other_bot')
  })

  it('is refused on a second Save after a stored save whose answer never arrived', async () => {
    const server = serveSettings()
    await renderLoadedPage()
    server.loseAnswer = true
    await saveHandle('@next_bot')
    expect(saveTitle()).toBe('The channel may not have been saved')
    expect(saveMessage()).toMatch(/Reload the page to see/)
    expect(server.spec).toHaveProperty('telegramSettings.botHandle', '@next_bot')

    await pressSave()

    expect(server.bodies).toHaveLength(2)
    expect(server.bodies[1]).toEqual(server.bodies[0])
    expect(saveMessage()).toBe(CHANGED_TEXT)
  })

  it('comes from the read back when the answer carries no channel', async () => {
    const server = serveSettings()
    server.answersSpec = false
    await renderLoadedPage()
    await saveHandle('@next_bot')
    const stored = settingsOf(server.spec)
    await saveHandle('@third_bot')
    expect(server.bodies[1].settingsBase).toStrictEqual(stored)
    expect(server.spec).toHaveProperty('telegramSettings.botHandle', '@third_bot')

    // Neither the answer nor the read back says what is stored now.
    server.readFailures = 1
    await saveHandle('@fourth_bot')
    expect(saveMessage()).toMatch(/authoritative refresh failed/)
    await saveHandle('@fifth_bot')
    expect(server.bodies).toHaveLength(4)
    expect(saveMessage()).toBe(CHANGED_TEXT)
    expect(server.spec).toHaveProperty('telegramSettings.botHandle', '@fourth_bot')
  })

  it('leaves a save to an older server as it was, stored Slack list included', async () => {
    const server = serveSettings()
    server.old = true
    await renderLoadedPage()

    await saveHandle('@next_bot')

    expect(server.bodies).toHaveLength(1)
    expect(server.spec).toHaveProperty('telegramSettings.botHandle', '@next_bot')
    expect(server.spec.telegram).toEqual(STORED.telegram)
    expect(server.spec.slack).toEqual(SLACK_LIST)
    expect(navigation.push).toHaveBeenCalled()
  })

  describe('deleting a conversation', () => {
    const [ALPHA] = STORED.telegram as { channelId: string }[]
    const GAMMA = { channelId: 'chat-2', chatType: 'private', title: 'Gamma' }

    async function deleteConversation(title: string) {
      const user = userEvent.setup()
      await user.click(screen.getByRole('button', { name: `Actions for ${title}` }))
      await user.click(screen.getByRole('menuitem', { name: 'Delete' }))
      await user.click(await screen.findByRole('button', { name: 'Delete conversation' }))
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Saving...' })).toBeNull())
    }

    it('names it by its exact id, and keeps the one confirmed after the page loaded', async () => {
      const server = serveSettings()
      await renderLoadedPage()
      server.spec.telegram = [...(STORED.telegram as object[]), GAMMA]

      await deleteConversation('Beta')

      expect(await screen.findByText('Gamma')).toBeVisible()
      expect(server.bodies).toHaveLength(1)
      expect(server.bodies[0].conversationRemoval).toStrictEqual({
        provider: 'telegram',
        channelId: ' chat-1 ',
      })
      expect(server.spec.telegram).toEqual([ALPHA, GAMMA])
      expect(screen.queryByText('Beta')).not.toBeInTheDocument()
    })

    it('stays deleted after a save from the same page', async () => {
      const server = serveSettings()
      await renderLoadedPage()
      await deleteConversation('Beta')
      await waitFor(() => expect(screen.queryByText('Beta')).not.toBeInTheDocument())

      await saveHandle('@next_bot')

      expect(server.bodies).toHaveLength(2)
      expect(server.bodies[1]).not.toHaveProperty('conversationRemoval')
      expect(server.spec).toHaveProperty('telegramSettings.botHandle', '@next_bot')
      expect(server.spec.telegram).toEqual([ALPHA])
    })

    it('leaves a current base for the next save when the read back failed', async () => {
      const server = serveSettings()
      await renderLoadedPage()
      fireEvent.change(botHandle(), { target: { value: '@next_bot' } })
      server.readFailures = 1

      await deleteConversation('Beta')

      await waitFor(() => expect(screen.queryByText('Beta')).not.toBeInTheDocument())
      expect(server.readFailures).toBe(0)
      expect(server.bodies).toHaveLength(1)

      await saveHandle('@third_bot')

      expect(server.bodies).toHaveLength(2)
      expect(server.spec).toHaveProperty('telegramSettings.botHandle', '@third_bot')
      expect(server.spec.telegram).toEqual([ALPHA])
    })

    it('saves the unsaved settings of the form too', async () => {
      const server = serveSettings()
      await renderLoadedPage()
      fireEvent.change(botHandle(), { target: { value: '@next_bot' } })

      await deleteConversation('Beta')

      await waitFor(() => expect(server.bodies).toHaveLength(1))
      expect(server.spec).toHaveProperty('telegramSettings.botHandle', '@next_bot')
      expect(server.spec.telegram).toEqual([ALPHA])
    })

    it('deletes nothing when another page changed a setting', async () => {
      const server = serveSettings()
      await renderLoadedPage()
      saveElsewhere(server)
      fireEvent.change(botHandle(), { target: { value: '@next_bot' } })

      await deleteConversation('Beta')

      await waitFor(() => expect(saveMessage()).toBe(CHANGED_TEXT))
      expect(server.bodies).toHaveLength(1)
      expect(server.spec.telegram).toEqual(STORED.telegram)
      expect(screen.getByText('Beta')).toBeVisible()
      expect(botHandle()).toHaveValue('@next_bot')
    })

    it.each([
      ['telegram', { channelId: 'chat-1', chatType: 'private', title: 'Alpha' }],
      ['teams', { channelId: '19:a@thread.v2', tenantId: 'fixture-tenant', title: 'Alpha' }],
    ])('is refused when it would turn off the last provider: %s', async (provider, entry) => {
      const server = serveSettings({
        hostRef: 'agent-a',
        access: STORED.access,
        [provider]: [entry],
      })
      await renderLoadedPage()

      await deleteConversation('Alpha')

      expect(
        await screen.findByText('Keep at least one channel provider configured before saving.')
      ).toBeVisible()
      expect(server.bodies).toHaveLength(0)
    })

    it('works on an older server, which stores the lists of the body', async () => {
      const server = serveSettings()
      server.old = true
      await renderLoadedPage()

      await deleteConversation('Beta')

      await waitFor(() => expect(screen.queryByText('Beta')).not.toBeInTheDocument())
      expect(server.bodies).toHaveLength(1)
      expect(server.spec.telegram).toEqual([ALPHA])
      expect(server.spec.slack).toEqual(SLACK_LIST)
    })
  })
})

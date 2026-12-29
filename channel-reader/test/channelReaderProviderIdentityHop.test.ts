import { afterEach, describe, expect, it, vi } from 'vitest'
import { TeamsAdapter } from '../src/channels/teams'
import type { ResolvedCredentials } from '../src/credentials'
import type {
  SlackMessageHandoff,
  TeamsEnrollmentHandoff,
  TeamsFileConsentHandoff,
  TeamsMessageHandoff,
} from '../src/handoffServer'
import { ChannelReader } from '../src/main'
import type { ProgressStreamOptions } from '../src/progressClient'
import { RPCClient } from '../src/rpcClient'
import { adapterTestChannel, channelAdapterKey } from '../src/testSupport/channelAdapterBinding'
import type { ChannelAdapter, CommunicationChannelCRD } from '../src/types'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

const progressRuns = vi.hoisted(
  (): Array<{ options: ProgressStreamOptions; closed: boolean }> => []
)
vi.mock('../src/progressClient', () => ({
  createProgressStream: (options: ProgressStreamOptions) => {
    const run = { options, closed: false }
    progressRuns.push(run)
    return {
      close: () => {
        run.closed = true
      },
      get steps() {
        return []
      },
    }
  },
}))

const HOST_REF = 'test-host'
const TENANT_ID = 'fixture-tenant-id'
const OBJECT_ID = 'aAaAaAaA-bBbB-4cCc-8dDd-EeEeEeEeEeEe'
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const CONVERSATION_ID = '19:fixture-conversation@thread.tacv2'
const APPROVAL_REQUEST_ID = '11111111-2222-4333-8444-555555555555'
const WORKFLOW_RESULT_BYTES = Buffer.from('%PDF-1.4 fixture workflow result')
const PROVIDER_TARGET = {
  hostRef: HOST_REF,
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'teams-a',
}

type CapturedRequest = {
  host: string
  path: string
  method: string
  headers: Record<string, string>
  body: Record<string, unknown> & { providerIdentity?: Record<string, unknown> }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function stubHostFetch() {
  const requests: CapturedRequest[] = []
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname === 'login.microsoftonline.com') {
      return json(200, { access_token: 'fixture-access-token', expires_in: 3600 })
    }
    const headers = (init?.headers ?? {}) as Record<string, string>
    let body: CapturedRequest['body'] = {}
    if (typeof init?.body === 'string') {
      body = JSON.parse(init.body) as CapturedRequest['body']
    }
    requests.push({
      host: url.hostname,
      path: url.pathname,
      method: String(init?.method ?? 'GET'),
      headers,
      body,
    })
    switch (url.pathname) {
      case '/v1/runtime/provider-messages/authorize':
        return json(200, { authorized: true })
      case '/v1/runtime/channel-attachments/ingest':
        return json(200, { ok: true, attachmentId: 'attachment-fixture-1' })
      case '/v1/runtime/messages':
        return json(200, { success: true, status: 'pending', taskId: 'task-fixture-1' })
      case '/v1/runtime/tasks/task-fixture-1/result':
        return json(200, { success: true, status: 'completed', response: 'fixture final answer' })
      case '/v1/runtime/workflow-approvals/resolve':
        return json(200, { approvalRequestId: APPROVAL_REQUEST_ID })
      case '/v1/runtime/workflow-approvals/decide':
        return json(200, { success: true })
      case '/v1/runtime/workflow-approval-mediums/link-sessions/confirm':
        return json(200, { ok: true })
      case '/v1/runtime/workflow-results/latest':
        // The attachment mirrors the one mcp-host builds for a workflow result
        // (mcp-host/src/core/tools/workflowReadTools.ts, workflow_result lane).
        return json(200, {
          success: true,
          status: 'completed',
          response: 'fixture workflow result',
          attachments: [
            {
              id: 'workflow-result-result.pdf',
              kind: 'file',
              mimeType: 'application/pdf',
              encoding: 'base64',
              dataBase64: WORKFLOW_RESULT_BYTES.toString('base64'),
              filename: 'result.pdf',
              caption: `Workflow artifact: result.pdf (${WORKFLOW_RESULT_BYTES.byteLength} bytes)`,
              sourceTool: 'workflow_result',
              lane: 'workflow_result',
              artifactName: 'result.pdf',
              sizeBytes: WORKFLOW_RESULT_BYTES.byteLength,
            },
          ],
        })
      default:
        return json(200, { ok: true })
    }
  })
  vi.stubGlobal('fetch', fetchMock)
  return { requests, fetchMock }
}

function teamsChannel(): CommunicationChannelCRD {
  return adapterTestChannel('teams', 'teams-a', {
    spec: { teamsSettings: { appId: 'fixture-app-id', tenantId: TENANT_ID } },
  })
}

async function setupReader() {
  const channel = teamsChannel()
  const sendMessage = vi.fn(
    async (
      _channelId: string,
      _content: string,
      _replyTo?: string,
      _attachments?: unknown,
      _options?: unknown
    ) => 'sent-fixture'
  )
  const editMessage = vi.fn(async () => undefined)
  const downloadAttachment = vi.fn(async () => ({
    ok: true as const,
    bytes: Buffer.from('fixture-attachment-bytes'),
    filename: 'fixture.txt',
    declaredMediaType: 'text/plain',
  }))
  const adapter = new TeamsAdapter()
  adapter.sendMessage = sendMessage as unknown as TeamsAdapter['sendMessage']
  adapter.editMessage = editMessage as unknown as TeamsAdapter['editMessage']
  adapter.downloadAttachment = downloadAttachment as unknown as TeamsAdapter['downloadAttachment']
  const reader = new ChannelReader({
    rpcClient: new RPCClient('http://mcp-host.test'),
    notificationDeliveryClient: null,
    adapters: new Map([
      [channelAdapterKey('teams', channel), adapter as unknown as ChannelAdapter],
    ]),
    channels: [channel],
    sleep: async () => undefined,
  })
  const resolved = new Map<string, ResolvedCredentials>([
    [channel.name, { teamsAppPassword: 'fixture-teams-password' }],
  ])
  await reader.initializeAdapters(resolved)
  expect(
    (reader as unknown as { adapters: Map<string, ChannelAdapter> }).adapters.get(
      channelAdapterKey('teams', channel)
    )
  ).toBe(adapter)
  return { reader, adapter, sendMessage, editMessage, downloadAttachment }
}

async function completeStreams(): Promise<void> {
  for (const run of progressRuns.filter(candidate => !candidate.closed)) {
    await run.options.onTerminal({ taskId: run.options.taskId, status: 'completed' })
  }
}

function teamsHandoff(overrides: Partial<TeamsMessageHandoff> = {}): TeamsMessageHandoff {
  return {
    kind: 'teams.message',
    content: 'fixture hello',
    providerUserId: 'teams-user-fixture',
    providerDirectoryUserId: OBJECT_ID,
    providerWorkspaceId: TENANT_ID,
    providerChannelId: CONVERSATION_ID,
    providerConversationId: CONVERSATION_ID,
    providerReplyToMessageId: 'activity-root-fixture',
    providerChannelType: 'groupChat',
    providerEventId: 'teams:fixture-tenant-id:fixture-event-1',
    providerMessageId: 'activity-fixture-1',
    serviceUrl: SERVICE_URL,
    providerTarget: PROVIDER_TARGET,
    ...overrides,
  }
}

function teamsEnrollment(overrides: Partial<TeamsEnrollmentHandoff> = {}): TeamsEnrollmentHandoff {
  return {
    kind: 'teams.enrollment',
    nonce: '123456',
    providerUserId: 'teams-user-fixture',
    providerDirectoryUserId: OBJECT_ID,
    providerWorkspaceId: TENANT_ID,
    providerChannelId: CONVERSATION_ID,
    providerConversationId: CONVERSATION_ID,
    providerReplyToMessageId: 'activity-root-fixture',
    providerChannelType: 'personal',
    providerEventId: 'teams:fixture-tenant-id:enrollment-event-1',
    providerMessageId: 'activity-fixture-1',
    serviceUrl: SERVICE_URL,
    providerTarget: PROVIDER_TARGET,
    ...overrides,
  }
}

function teamsFileConsent(
  overrides: Partial<TeamsFileConsentHandoff> = {}
): TeamsFileConsentHandoff {
  return {
    kind: 'teams.file-consent',
    action: 'accept',
    workflowRunId: '22222222-3333-4444-8555-666666666666',
    artifactName: 'result.pdf',
    providerUserId: 'teams-user-fixture',
    providerDirectoryUserId: OBJECT_ID,
    providerWorkspaceId: TENANT_ID,
    providerChannelId: CONVERSATION_ID,
    providerConversationId: CONVERSATION_ID,
    providerReplyToMessageId: 'activity-root-fixture',
    providerChannelType: 'personal',
    providerEventId: 'teams:fixture-tenant-id:consent-event-1',
    providerMessageId: 'activity-fixture-1',
    serviceUrl: SERVICE_URL,
    uploadInfo: {
      contentUrl: 'https://tenant.sharepoint.com/result.pdf',
      uploadUrl: 'https://tenant.sharepoint.com/upload/session',
      uniqueId: 'unique-fixture',
      name: 'result.pdf',
      fileType: 'pdf',
    },
    providerTarget: PROVIDER_TARGET,
    ...overrides,
  }
}

function slackHandoff(overrides: Partial<SlackMessageHandoff> = {}): SlackMessageHandoff {
  return {
    kind: 'slack.message',
    content: 'fixture hello',
    providerUserId: 'U0FIXTUREUSER',
    providerWorkspaceId: 'T0FIXTURE',
    providerChannelId: 'C0FIXTURE',
    providerEventId: 'slack:T0FIXTURE:C0FIXTURE:fixture-event-1',
    providerMessageTs: '1764500000.000100',
    providerTarget: {
      hostRef: HOST_REF,
      communicationChannelNamespace: 'channels',
      communicationChannelName: 'teams-a',
    },
    mentionedTargetBot: true,
    ...overrides,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  progressRuns.length = 0
})

describe('channel-reader provider identity hop', () => {
  it('builds the Teams identity with the object id and serviceUrl, and carries both to authorization, send, and the attachment upload metadata header', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { requests } = stubHostFetch()
    const { reader, downloadAttachment } = await setupReader()
    const handoff = teamsHandoff({
      attachments: [
        {
          providerAttachmentId: 'attachment-descriptor-fixture',
          filename: 'fixture.txt',
          declaredMediaType: 'text/plain',
          reportedSizeBytes: 23,
          downloadRef: {
            provider: 'teams',
            mode: 'file_download_info',
            downloadUrl: 'https://files.example.test/fixture.txt',
            uniqueId: 'unique-fixture',
          },
        },
      ],
    })

    await expect(reader.handleTeamsHandoff(handoff)).resolves.toEqual({ ok: true })
    await reader.flushConversationQueues()
    await completeStreams()

    const authorize = requests.filter(
      request => request.path === '/v1/runtime/provider-messages/authorize'
    )
    expect(authorize).toHaveLength(1)
    expect(authorize[0]!.body.providerIdentity).toMatchObject({
      medium: 'teams',
      providerUserId: 'teams-user-fixture',
      providerWorkspaceId: TENANT_ID,
      providerDirectoryUserId: OBJECT_ID,
      providerChannelId: CONVERSATION_ID,
      serviceUrl: SERVICE_URL,
    })

    const ingests = requests.filter(
      request => request.path === '/v1/runtime/channel-attachments/ingest'
    )
    expect(ingests).toHaveLength(1)
    expect(downloadAttachment).toHaveBeenCalledTimes(1)
    const encoded = ingests[0]!.headers['x-clerum-attachment-meta']
    expect(typeof encoded).toBe('string')
    const metadata = JSON.parse(Buffer.from(String(encoded), 'base64url').toString('utf8')) as {
      providerIdentity: Record<string, unknown>
    }
    expect(metadata.providerIdentity).toMatchObject({
      medium: 'teams',
      providerDirectoryUserId: OBJECT_ID,
      serviceUrl: SERVICE_URL,
    })

    const messages = requests.filter(request => request.path === '/v1/runtime/messages')
    expect(messages).toHaveLength(1)
    expect(messages[0]!.body.providerIdentity).toMatchObject({
      providerDirectoryUserId: OBJECT_ID,
      serviceUrl: SERVICE_URL,
    })
    expect(messages[0]!.body.channelAttachmentIds).toEqual(['attachment-fixture-1'])
  })

  it.each([
    ['absent', undefined],
    ['null', null],
  ] as const)(
    'keeps the object id absent when the handoff value is %s, ignoring an object id in card content',
    async (_label, directoryValue) => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined)
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const { requests } = stubHostFetch()
      const { reader } = await setupReader()
      const handoff = teamsHandoff({
        content: JSON.stringify({
          type: 'message',
          value: { from: { aadObjectId: '99999999-8888-4777-8666-555555555555' } },
        }),
        providerDirectoryUserId: directoryValue,
        attachments: [
          {
            providerAttachmentId: 'attachment-descriptor-fixture',
            filename: 'fixture.txt',
            declaredMediaType: 'text/plain',
            reportedSizeBytes: 23,
            downloadRef: {
              provider: 'teams',
              mode: 'file_download_info',
              downloadUrl: 'https://files.example.test/fixture.txt',
              uniqueId: 'unique-fixture',
            },
          },
        ],
      })

      await expect(reader.handleTeamsHandoff(handoff)).resolves.toEqual({ ok: true })
      await reader.flushConversationQueues()
      await completeStreams()

      const authorize = requests.filter(
        request => request.path === '/v1/runtime/provider-messages/authorize'
      )
      expect(authorize).toHaveLength(1)
      const identity = authorize[0]!.body.providerIdentity as Record<string, unknown>
      expect(Object.prototype.hasOwnProperty.call(identity, 'providerDirectoryUserId')).toBe(false)
      expect(identity.serviceUrl).toBe(SERVICE_URL)
      expect(JSON.stringify(identity)).not.toContain('99999999-8888-4777-8666-555555555555')

      const ingests = requests.filter(
        request => request.path === '/v1/runtime/channel-attachments/ingest'
      )
      expect(ingests).toHaveLength(1)
      const metadata = JSON.parse(
        Buffer.from(String(ingests[0]!.headers['x-clerum-attachment-meta']), 'base64url').toString(
          'utf8'
        )
      ) as { providerIdentity: Record<string, unknown> }
      expect(
        Object.prototype.hasOwnProperty.call(metadata.providerIdentity, 'providerDirectoryUserId')
      ).toBe(false)
    }
  )

  it('refuses a non-GUID object id with 400 at every Teams handoff, while the valid or absent handoff is accepted', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { requests } = stubHostFetch()
    const { reader } = await setupReader()

    await expect(
      reader.handleTeamsHandoff(
        teamsHandoff({ providerDirectoryUserId: 'not-a-guid', providerEventId: 'evt-invalid-1' })
      )
    ).resolves.toEqual({ ok: false, status: 400, error: 'invalid_teams_message_handoff' })
    await expect(
      reader.handleTeamsHandoff(teamsEnrollment({ providerDirectoryUserId: 'not-a-guid' }))
    ).resolves.toEqual({ ok: false, status: 400, error: 'invalid_teams_enrollment_handoff' })
    await expect(
      reader.handleTeamsHandoff(teamsFileConsent({ providerDirectoryUserId: 'not-a-guid' }))
    ).resolves.toEqual({ ok: false, status: 400, error: 'invalid_teams_file_consent_handoff' })
    expect(requests).toEqual([])

    // Positive witnesses: the same bodies with a valid GUID pass validation and
    // reach their next hop.
    await expect(reader.handleTeamsHandoff(teamsEnrollment())).resolves.toEqual({ ok: true })
    const confirms = requests.filter(
      request => request.path === '/v1/runtime/workflow-approval-mediums/link-sessions/confirm'
    )
    expect(confirms).toHaveLength(1)
    expect(confirms[0]!.body.providerDirectoryUserId).toBe(OBJECT_ID)

    await expect(reader.handleTeamsHandoff(teamsFileConsent())).resolves.toEqual({ ok: true })
    expect(
      requests.filter(request => request.path === '/v1/runtime/workflow-results/latest')
    ).toHaveLength(1)

    await expect(
      reader.handleTeamsHandoff(teamsHandoff({ providerEventId: 'evt-valid-1' }))
    ).resolves.toEqual({ ok: true })
    await reader.flushConversationQueues()
    await completeStreams()
    expect(
      requests.filter(request => request.path === '/v1/runtime/provider-messages/authorize')
    ).toHaveLength(1)

    // A valid Slack handoff passes validation too (this reader binds no Slack
    // adapter, so it stops at the adapter refusal, not at a 400).
    await expect(
      reader.handleSlackHandoff(slackHandoff({ providerEventId: 'evt-valid-slack' }))
    ).resolves.toEqual({ ok: false, status: 503, error: 'slack_adapter_unavailable' })
  })

  it('a Slack handoff ignores a providerDirectoryUserId key it has no producer for', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    stubHostFetch()
    const { reader } = await setupReader()
    const internals = reader as unknown as {
      slackMessageFromHandoff(
        handoff: SlackMessageHandoff
      ): { providerIdentity?: Record<string, unknown> } | null
    }

    // The reader's Slack bodies (workflow-approval-request-reader
    // channelReaderClient.ts, handoffSlackMessageToChannelReader and
    // handoffSlackEnrollmentToChannelReader) never name the key, so it can only
    // reach channel-reader as an unknown key on the wire.
    for (const [label, wireValue] of [
      ['non-GUID', 'not-a-guid'],
      ['GUID', OBJECT_ID],
    ] as const) {
      const wire = {
        ...slackHandoff({ providerEventId: `evt-slack-unknown-key-${label}` }),
        providerDirectoryUserId: wireValue,
      } as unknown as SlackMessageHandoff

      // Same answer as the producer body above: validation passed and the
      // adapter lookup ran.
      await expect(reader.handleSlackHandoff(wire)).resolves.toEqual({
        ok: false,
        status: 503,
        error: 'slack_adapter_unavailable',
      })

      const built = internals.slackMessageFromHandoff(wire)
      expect(built).not.toBeNull()
      const providerIdentity = built!.providerIdentity as Record<string, unknown>
      expect(providerIdentity.providerUserId).toBe('U0FIXTUREUSER')
      expect(
        Object.prototype.hasOwnProperty.call(providerIdentity, 'providerDirectoryUserId')
      ).toBe(false)
    }

    const enrollment = (providerEventId: string) => ({
      kind: 'slack.enrollment' as const,
      nonce: '123456',
      providerUserId: 'U0FIXTUREUSER',
      providerWorkspaceId: 'T0FIXTURE',
      providerChannelId: 'D0FIXTURE',
      providerChannelType: 'im',
      providerChannelTitle: null,
      providerEventId,
      providerMessageTs: '1764500000.000200',
      responseThreadTs: null,
      providerTarget: {
        hostRef: HOST_REF,
        communicationChannelNamespace: 'channels',
        communicationChannelName: 'teams-a',
      },
    })
    const withoutKey = await reader.handleSlackHandoff(enrollment('evt-slack-enrollment-clean'))
    const withKey = await reader.handleSlackHandoff({
      ...enrollment('evt-slack-enrollment-unknown-key'),
      providerDirectoryUserId: 'not-a-guid',
    } as unknown as Parameters<ChannelReader['handleSlackHandoff']>[0])
    expect(withKey).toEqual(withoutKey)
    expect(withKey).not.toEqual({
      ok: false,
      status: 400,
      error: 'invalid_slack_enrollment_handoff',
    })
  })

  it('sends the object id on the Teams confirm body and carries both fields on decision and pending-search bodies built from the handoff', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { requests } = stubHostFetch()
    const { reader, sendMessage } = await setupReader()

    await expect(reader.handleTeamsHandoff(teamsEnrollment())).resolves.toEqual({ ok: true })
    const confirms = requests.filter(
      request => request.path === '/v1/runtime/workflow-approval-mediums/link-sessions/confirm'
    )
    expect(confirms).toHaveLength(1)
    expect(confirms[0]!.body).toMatchObject({
      medium: 'teams',
      providerDirectoryUserId: OBJECT_ID,
      serviceUrl: SERVICE_URL,
    })

    await expect(
      reader.handleTeamsHandoff(
        teamsHandoff({
          content: '/approve fixture-recipe',
          mentionedTargetBot: true,
          providerEventId: 'teams:fixture-tenant-id:fixture-decision-1',
        })
      )
    ).resolves.toEqual({ ok: true })
    await reader.flushConversationQueues()

    const resolves = requests.filter(
      request => request.path === '/v1/runtime/workflow-approvals/resolve'
    )
    expect(resolves).toHaveLength(1)
    expect(resolves[0]!.body.providerIdentity).toMatchObject({
      providerDirectoryUserId: OBJECT_ID,
      serviceUrl: SERVICE_URL,
    })
    const decisions = requests.filter(
      request => request.path === '/v1/runtime/workflow-approvals/decide'
    )
    expect(decisions).toHaveLength(1)
    expect(decisions[0]!.body.providerIdentity).toMatchObject({
      providerDirectoryUserId: OBJECT_ID,
      serviceUrl: SERVICE_URL,
    })
    const decisionReply = sendMessage.mock.calls.find(
      call => call[1] === 'Approved. Workflow approval recorded.'
    )
    // Positive witness: the decision was recorded and its confirmation posted.
    expect(decisionReply).toBeDefined()
    expect(decisionReply?.[0]).toBe(CONVERSATION_ID)
    expect(sendMessage.mock.calls.some(call => call[1] === 'Teams identity confirmed.')).toBe(true)
  })

  it('forwards the object id and serviceUrl on the file-consent result request and uploads to the consented SharePoint URL', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { requests } = stubHostFetch()
    const { reader, sendMessage } = await setupReader()

    await expect(reader.handleTeamsHandoff(teamsFileConsent())).resolves.toEqual({ ok: true })

    const results = requests.filter(
      request => request.path === '/v1/runtime/workflow-results/latest'
    )
    expect(results).toHaveLength(1)
    expect(results[0]!.body.providerIdentity).toMatchObject({
      medium: 'teams',
      providerUserId: 'teams-user-fixture',
      providerDirectoryUserId: OBJECT_ID,
      providerWorkspaceId: TENANT_ID,
      providerChannelId: CONVERSATION_ID,
      serviceUrl: SERVICE_URL,
      providerTarget: PROVIDER_TARGET,
    })
    expect(results[0]!.body).toMatchObject({
      workflowRunId: '22222222-3333-4444-8555-666666666666',
      artifactName: 'result.pdf',
    })

    // Liveness witness: the real upload path ran, to the consented upload URL,
    // and posted the file card to the conversation's serviceUrl.
    const puts = requests.filter(
      request => request.host === 'tenant.sharepoint.com' && request.method === 'PUT'
    )
    expect(puts).toHaveLength(1)
    expect(puts[0]!.path).toBe('/upload/session')
    const activities = requests.filter(
      request =>
        request.host === 'smba.trafficmanager.net' && request.path.includes('/v3/conversations/')
    )
    expect(activities).toHaveLength(1)
    const activityAttachments = activities[0]!.body.attachments as Array<Record<string, unknown>>
    expect(activityAttachments[0]).toMatchObject({
      contentType: 'application/vnd.microsoft.teams.card.file.info',
      contentUrl: 'https://tenant.sharepoint.com/result.pdf',
      name: 'result.pdf',
    })

    // Neither the download-failed text nor the upload-failed text was sent.
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('omits the object id on the file-consent result request when the handoff has none', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { requests } = stubHostFetch()
    const { reader } = await setupReader()

    await expect(
      reader.handleTeamsHandoff(teamsFileConsent({ providerDirectoryUserId: undefined }))
    ).resolves.toEqual({ ok: true })

    const results = requests.filter(
      request => request.path === '/v1/runtime/workflow-results/latest'
    )
    expect(results).toHaveLength(1)
    const identity = results[0]!.body.providerIdentity as Record<string, unknown>
    expect(identity.serviceUrl).toBe(SERVICE_URL)
    expect(Object.prototype.hasOwnProperty.call(identity, 'providerDirectoryUserId')).toBe(false)
    expect(
      requests.filter(
        request => request.host === 'tenant.sharepoint.com' && request.method === 'PUT'
      )
    ).toHaveLength(1)
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer as createHttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  type TeamsTargetHandoffContext,
  handoffTeamsEnrollmentToChannelReader,
  handoffTeamsFileConsentToChannelReader,
  handoffTeamsMessageToChannelReader,
} from '../src/channelReaderClient.js'
import type { ReaderConfig } from '../src/config.js'
import {
  normalizeTeamsDecision,
  normalizeTeamsEnrollment,
  normalizeTeamsFileConsent,
  normalizeTeamsMessage,
} from '../src/decisionHandler.js'
import { submitMcpHostDecision, submitMcpHostEnrollment } from '../src/mcpHostClient.js'
import {
  TEAMS_FIXTURE,
  teamsBuilderOutputs,
  teamsDecisionActivity,
  teamsEnrollmentActivity,
  teamsFileConsentActivity,
  teamsMessageActivity,
  teamsResultDownloadActivity,
} from './fixtures/teamsActivity.js'

function readerConfig(overrides: Partial<ReaderConfig> = {}): ReaderConfig {
  return {
    port: 0,
    mcpHostBaseUrl: 'http://mcp-host.fixture.invalid',
    mcpHostRef: 'fixture-host',
    mcpHostTargets: [{ hostRef: 'fixture-host', baseUrl: 'http://mcp-host.fixture.invalid' }],
    enabledMedia: new Set(['teams']),
    mcpHostTimeoutMs: 5000,
    mcpHostMessageTimeoutMs: 120_000,
    rateLimitWindowMs: 60_000,
    rateLimitMaxRequests: 120,
    controlApiBaseUrl: '',
    controlApiToken: '',
    controlApiTimeoutMs: 4000,
    channelReaderUrlTemplate: 'http://channel-reader.fixture.invalid/{host}',
    channelReaderHandoffToken: 'test-token',
    channelReaderHandoffTimeoutMs: 4000,
    ...overrides,
  }
}

const TEAMS_TARGET: TeamsTargetHandoffContext = {
  targetId: 'teams:fixture-target',
  hostRef: 'fixture-host',
  communicationChannelRef: 'channels/teams-fixture',
  providerWorkspaceId: TEAMS_FIXTURE.tenantId,
  replyOnlyWhenMentioned: true,
}

type CapturedHandoff = { path: string; body: Record<string, unknown> }

async function startHandoffReceiver(): Promise<{
  urlTemplate: string
  received: CapturedHandoff[]
  close: () => Promise<void>
}> {
  const received: CapturedHandoff[] = []
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      received.push({ path: req.url || '/', body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    urlTemplate: `http://127.0.0.1:${port}/{host}`,
    received,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Teams providerDirectoryUserId', () => {
  const directoryUserId = TEAMS_FIXTURE.directoryUserId

  it('every Teams builder copies from.aadObjectId as received and ignores the card value', () => {
    expect(directoryUserId).not.toBe(TEAMS_FIXTURE.cardDirectoryUserId)
    const rows = [
      {
        name: 'decision',
        command: normalizeTeamsDecision(teamsDecisionActivity()),
        witness: 'decision',
        value: 'approve',
      },
      {
        name: 'enrollment (confirm)',
        command: normalizeTeamsEnrollment(teamsEnrollmentActivity()),
        witness: 'nonce',
        value: '123456',
      },
      {
        name: 'message',
        command: normalizeTeamsMessage(teamsMessageActivity()),
        witness: 'content',
        value: 'hello from the Teams fixture',
      },
      {
        name: 'download message',
        command: normalizeTeamsMessage(teamsResultDownloadActivity()),
        witness: 'workflowRunId',
        value: TEAMS_FIXTURE.workflowRunId,
      },
      {
        name: 'file consent',
        command: normalizeTeamsFileConsent(teamsFileConsentActivity()),
        witness: 'action',
        value: 'accept',
      },
    ]
    let ran = 0
    for (const row of rows) {
      expect(row.command, row.name).not.toBeNull()
      expect(row.command?.[row.witness as keyof typeof row.command], row.name).toBe(row.value)
      expect(row.command?.providerUserId, row.name).toBe(TEAMS_FIXTURE.senderId)
      expect(row.command?.providerDirectoryUserId, row.name).toBe(directoryUserId)
      ran += 1
    }
    expect(ran).toBe(rows.length)

    // The builder-output helper returns the same field for the activity of each kind.
    expect(teamsBuilderOutputs(teamsDecisionActivity()).decision?.providerDirectoryUserId).toBe(
      directoryUserId
    )
    expect(
      teamsBuilderOutputs(teamsEnrollmentActivity()).enrollment?.providerDirectoryUserId
    ).toBe(directoryUserId)
    expect(
      teamsBuilderOutputs(teamsResultDownloadActivity()).message?.providerDirectoryUserId
    ).toBe(directoryUserId)
    expect(
      teamsBuilderOutputs(teamsFileConsentActivity()).fileConsent?.providerDirectoryUserId
    ).toBe(directoryUserId)
  })

  it('an activity without from.aadObjectId yields no providerDirectoryUserId field from any builder', () => {
    const rows = [
      {
        name: 'decision',
        absent: normalizeTeamsDecision(teamsDecisionActivity({ directoryUserId: null })),
        present: normalizeTeamsDecision(teamsDecisionActivity()),
      },
      {
        name: 'enrollment (confirm)',
        absent: normalizeTeamsEnrollment(teamsEnrollmentActivity({ directoryUserId: null })),
        present: normalizeTeamsEnrollment(teamsEnrollmentActivity()),
      },
      {
        name: 'message',
        absent: normalizeTeamsMessage(teamsMessageActivity({ directoryUserId: null })),
        present: normalizeTeamsMessage(teamsMessageActivity()),
      },
      {
        name: 'download message',
        absent: normalizeTeamsMessage(teamsResultDownloadActivity({ directoryUserId: null })),
        present: normalizeTeamsMessage(teamsResultDownloadActivity()),
      },
      {
        name: 'file consent',
        absent: normalizeTeamsFileConsent(teamsFileConsentActivity({ directoryUserId: null })),
        present: normalizeTeamsFileConsent(teamsFileConsentActivity()),
      },
    ]
    let ran = 0
    for (const row of rows) {
      // The card still carries its own aadObjectId-shaped value: it is ignored.
      expect(row.absent, row.name).not.toBeNull()
      expect(row.absent?.providerUserId, row.name).toBe(TEAMS_FIXTURE.senderId)
      expect(
        Object.prototype.hasOwnProperty.call(row.absent, 'providerDirectoryUserId'),
        row.name
      ).toBe(false)
      // Positive witness: the same builder carries the field when from.aadObjectId is present.
      expect(row.present?.providerDirectoryUserId, row.name).toBe(directoryUserId)
      ran += 1
    }
    expect(ran).toBe(rows.length)
  })

  it('a non-GUID from.aadObjectId is refused by every Teams builder', () => {
    const invalid = 'not-a-guid-fixture'
    const rows = [
      {
        name: 'decision',
        invalid: normalizeTeamsDecision(teamsDecisionActivity({ directoryUserId: invalid })),
        valid: normalizeTeamsDecision(teamsDecisionActivity()),
      },
      {
        name: 'enrollment (confirm)',
        invalid: normalizeTeamsEnrollment(teamsEnrollmentActivity({ directoryUserId: invalid })),
        valid: normalizeTeamsEnrollment(teamsEnrollmentActivity()),
      },
      {
        name: 'message',
        invalid: normalizeTeamsMessage(teamsMessageActivity({ directoryUserId: invalid })),
        valid: normalizeTeamsMessage(teamsMessageActivity()),
      },
      {
        name: 'download message',
        invalid: normalizeTeamsMessage(teamsResultDownloadActivity({ directoryUserId: invalid })),
        valid: normalizeTeamsMessage(teamsResultDownloadActivity()),
      },
      {
        name: 'file consent',
        invalid: normalizeTeamsFileConsent(teamsFileConsentActivity({ directoryUserId: invalid })),
        valid: normalizeTeamsFileConsent(teamsFileConsentActivity()),
      },
    ]
    let ran = 0
    for (const row of rows) {
      expect(row.invalid, row.name).toBeNull()
      // Positive witness: the same builder accepts the GUID-shaped value.
      expect(row.valid?.providerDirectoryUserId, row.name).toBe(directoryUserId)
      ran += 1
    }
    expect(ran).toBe(rows.length)
  })

  it('hands the Teams directory user id to channel-reader on message, file-consent and enrollment handoffs', async () => {
    const receiver = await startHandoffReceiver()
    try {
      const cfg = readerConfig({ channelReaderUrlTemplate: receiver.urlTemplate })
      const message = normalizeTeamsMessage(teamsMessageActivity())
      const fileConsent = normalizeTeamsFileConsent(teamsFileConsentActivity())
      const enrollment = normalizeTeamsEnrollment(teamsEnrollmentActivity())
      expect(message).not.toBeNull()
      expect(fileConsent).not.toBeNull()
      expect(enrollment).not.toBeNull()

      await expect(
        handoffTeamsMessageToChannelReader(cfg, TEAMS_TARGET, message!, false)
      ).resolves.toEqual({ ok: true })
      await expect(
        handoffTeamsFileConsentToChannelReader(cfg, TEAMS_TARGET, fileConsent!)
      ).resolves.toEqual({ ok: true })
      await expect(
        handoffTeamsEnrollmentToChannelReader(cfg, TEAMS_TARGET, enrollment!)
      ).resolves.toEqual({ ok: true })

      expect(receiver.received.map(item => item.path)).toEqual([
        '/fixture-host/internal/teams/handoff',
        '/fixture-host/internal/teams/handoff',
        '/fixture-host/internal/teams/handoff',
      ])
      for (const item of receiver.received) {
        expect(item.body.providerUserId).toBe(TEAMS_FIXTURE.senderId)
        expect(item.body.providerDirectoryUserId).toBe(directoryUserId)
      }

      // The same handoffs of activities without from.aadObjectId omit the field.
      const absentMessage = normalizeTeamsMessage(teamsMessageActivity({ directoryUserId: null }))
      const absentConsent = normalizeTeamsFileConsent(
        teamsFileConsentActivity({ directoryUserId: null })
      )
      const absentEnrollment = normalizeTeamsEnrollment(
        teamsEnrollmentActivity({ directoryUserId: null })
      )
      await handoffTeamsMessageToChannelReader(cfg, TEAMS_TARGET, absentMessage!, false)
      await handoffTeamsFileConsentToChannelReader(cfg, TEAMS_TARGET, absentConsent!)
      await handoffTeamsEnrollmentToChannelReader(cfg, TEAMS_TARGET, absentEnrollment!)

      expect(receiver.received).toHaveLength(6)
      for (const item of receiver.received.slice(3)) {
        expect(item.body.providerUserId).toBe(TEAMS_FIXTURE.senderId)
        expect(Object.prototype.hasOwnProperty.call(item.body, 'providerDirectoryUserId')).toBe(
          false
        )
      }
    } finally {
      await receiver.close()
    }
  })

  it('forwards the directory user id on the decision, can-approve and confirm requests to the Host', async () => {
    const decision = normalizeTeamsDecision(teamsDecisionActivity())
    expect(decision).not.toBeNull()
    const command = {
      ...decision!,
      mcpHostRef: 'fixture-host',
      channelAlias: '0123456789abcdef',
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ canApprove: true }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, account: { id: 'account-fixture-1' } }),
      })
    vi.stubGlobal('fetch', fetchMock)
    const cfg = readerConfig({
      controlApiBaseUrl: 'http://control-api.fixture.invalid',
      controlApiToken: 'test-token',
    })

    await expect(submitMcpHostDecision(cfg, command)).resolves.toEqual({
      ok: true,
      duplicate: false,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const canApproveUrl = new URL(String(fetchMock.mock.calls[0]?.[0]))
    expect(canApproveUrl.pathname).toBe(
      `/api/v1/internal/workflow-approval-reader/approvals/${TEAMS_FIXTURE.approvalRequestId}/can-approve`
    )
    expect(canApproveUrl.searchParams.get('providerUserId')).toBe(TEAMS_FIXTURE.senderId)
    expect(canApproveUrl.searchParams.get('providerDirectoryUserId')).toBe(directoryUserId)
    const decisionBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as {
      providerIdentity?: Record<string, unknown>
    }
    expect(decisionBody.providerIdentity).toMatchObject({
      medium: 'teams',
      providerUserId: TEAMS_FIXTURE.senderId,
      providerDirectoryUserId: directoryUserId,
      providerWorkspaceId: TEAMS_FIXTURE.tenantId,
    })

    const enrollment = normalizeTeamsEnrollment(teamsEnrollmentActivity())
    expect(enrollment).not.toBeNull()
    await expect(
      submitMcpHostEnrollment(cfg, {
        ...enrollment!,
        communicationChannelRef: 'channels/teams-fixture',
      })
    ).resolves.toEqual({ ok: true, account: { id: 'account-fixture-1' } })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const confirmBody = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body)) as Record<
      string,
      unknown
    >
    expect(confirmBody).toMatchObject({
      nonce: '123456',
      medium: 'teams',
      providerUserId: TEAMS_FIXTURE.senderId,
      providerDirectoryUserId: directoryUserId,
      providerWorkspaceId: TEAMS_FIXTURE.tenantId,
      communicationChannelRef: 'channels/teams-fixture',
    })
  })

  it('omits providerDirectoryUserId from the Host requests when the activity has none', async () => {
    const decision = normalizeTeamsDecision(teamsDecisionActivity({ directoryUserId: null }))
    expect(decision).not.toBeNull()
    const command = {
      ...decision!,
      mcpHostRef: 'fixture-host',
      channelAlias: '0123456789abcdef',
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ canApprove: true }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, account: { id: 'account-fixture-1' } }),
      })
    vi.stubGlobal('fetch', fetchMock)
    const cfg = readerConfig({
      controlApiBaseUrl: 'http://control-api.fixture.invalid',
      controlApiToken: 'test-token',
    })

    await expect(submitMcpHostDecision(cfg, command)).resolves.toEqual({
      ok: true,
      duplicate: false,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const canApproveUrl = new URL(String(fetchMock.mock.calls[0]?.[0]))
    expect(canApproveUrl.searchParams.get('providerUserId')).toBe(TEAMS_FIXTURE.senderId)
    expect(canApproveUrl.searchParams.has('providerDirectoryUserId')).toBe(false)
    const decisionBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as {
      providerIdentity?: Record<string, unknown>
    }
    expect(decisionBody.providerIdentity?.providerUserId).toBe(TEAMS_FIXTURE.senderId)
    expect(
      Object.prototype.hasOwnProperty.call(
        decisionBody.providerIdentity ?? {},
        'providerDirectoryUserId'
      )
    ).toBe(false)

    const enrollment = normalizeTeamsEnrollment(
      teamsEnrollmentActivity({ directoryUserId: null })
    )
    expect(enrollment).not.toBeNull()
    await expect(
      submitMcpHostEnrollment(cfg, {
        ...enrollment!,
        communicationChannelRef: 'channels/teams-fixture',
      })
    ).resolves.toEqual({ ok: true, account: { id: 'account-fixture-1' } })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const confirmBody = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body)) as Record<
      string,
      unknown
    >
    expect(confirmBody).toMatchObject({
      nonce: '123456',
      medium: 'teams',
      providerUserId: TEAMS_FIXTURE.senderId,
      providerWorkspaceId: TEAMS_FIXTURE.tenantId,
    })
    expect(Object.prototype.hasOwnProperty.call(confirmBody, 'providerDirectoryUserId')).toBe(false)
  })
})

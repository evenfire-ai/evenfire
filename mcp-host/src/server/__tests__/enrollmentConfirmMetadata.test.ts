/**
 * P-02: the link-confirm route forwards the channel metadata its producers send.
 *
 * The bodies below have the key sets of the bodies channel-reader builds in
 * `channel-reader/src/rpcClient.ts` (`confirmTeamsLinkSession`,
 * `confirmSlackLinkSession`) and the approval reader builds in
 * `workflow-approval-request-reader/src/mcpHostClient.ts` (`submitMcpHostEnrollment`).
 * The Teams metadata values are those the reader extracts from a Teams channel
 * activity in `workflow-approval-request-reader/test/decisionHandler.test.ts`;
 * the Slack title has the `#<channel name>` form of
 * `workflow-approval-request-reader/src/decisionHandler.ts`.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import { handleWorkflowApprovalMediumEnrollmentRoute } from '../routes'
import type { WorkflowApprovalMediumEnrollment } from '../types'
import { makeHandlers } from './testHelpers'

const OBJECT_ID = '3f6a7c1e-2b4d-4f8a-9c0e-1a2b3c4d5e6f'
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/'

function makeRes() {
  const captured: { statusCode?: number; jsonBody?: unknown } = {}
  const res = {
    writeHead: vi.fn().mockImplementation((status: number) => {
      captured.statusCode = status
      return res
    }),
    end: vi.fn().mockImplementation((body?: string) => {
      if (typeof body === 'string') captured.jsonBody = JSON.parse(body)
      return res
    }),
  } as unknown as Response
  return { captured, res }
}

function req(body: Record<string, unknown>): Request {
  return { body, params: {}, query: {}, headers: {} } as unknown as Request
}

/** Key set of `confirmTeamsLinkSession`'s body, with a directory object id. */
const teamsProducerBody = {
  nonce: 'fixture-nonce',
  medium: 'teams',
  providerUserId: 'fixture-sender',
  providerDirectoryUserId: OBJECT_ID,
  providerWorkspaceId: 'fixture-tenant',
  providerChannelId: '19:channel-1@thread.tacv2',
  providerChannelType: 'channel',
  providerChannelTitle: 'General',
  providerTeamId: 'team-1',
  providerTeamsChannelId: '19:channel-1@thread.tacv2',
  serviceUrl: SERVICE_URL,
  communicationChannelRef: 'channels/teams-fixture',
}

/** Key set of `confirmSlackLinkSession`'s body. */
const slackProducerBody = {
  nonce: 'fixture-nonce',
  medium: 'slack',
  providerUserId: 'U123',
  providerWorkspaceId: 'T123',
  providerChannelId: 'C123',
  providerChannelType: 'channel',
  providerChannelTitle: '#general',
  communicationChannelRef: 'channels/slack-fixture',
}

/** Key set of `submitMcpHostEnrollment`'s body: none of the three metadata fields. */
const readerDirectBody = {
  nonce: 'fixture-nonce',
  medium: 'teams',
  providerUserId: 'fixture-sender',
  providerWorkspaceId: 'fixture-tenant',
  providerChannelId: '19:channel-1@thread.tacv2',
  providerChannelType: 'channel',
  serviceUrl: SERVICE_URL,
  communicationChannelRef: 'channels/teams-fixture',
}

async function confirm(body: Record<string, unknown>) {
  const handler = vi.fn(async (_input: WorkflowApprovalMediumEnrollment) => ({ ok: true }))
  const { captured, res } = makeRes()
  await handleWorkflowApprovalMediumEnrollmentRoute(
    req(body),
    res,
    makeHandlers({ workflowApprovalMediumEnrollmentHandler: handler }) as never
  )
  return { captured, handler }
}

describe('link-confirm route channel metadata (P-02)', () => {
  it('forwards the Teams team, channel and title metadata the channel-reader confirm body carries', async () => {
    const { captured, handler } = await confirm(teamsProducerBody)

    expect(captured.statusCode).toBe(200)
    // Witness: the route reached the confirm handler.
    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        providerChannelTitle: 'General',
        providerTeamId: 'team-1',
        providerTeamsChannelId: '19:channel-1@thread.tacv2',
      })
    )
    const forwarded = handler.mock.calls[0][0]
    expect(Object.keys(forwarded).sort()).toEqual(Object.keys(teamsProducerBody).sort())
  })

  it('forwards the Slack channel title the channel-reader confirm body carries', async () => {
    const { captured, handler } = await confirm(slackProducerBody)

    expect(captured.statusCode).toBe(200)
    // Witness: the route reached the confirm handler.
    expect(handler).toHaveBeenCalledTimes(1)
    const forwarded = handler.mock.calls[0][0]
    expect(forwarded).toHaveProperty('providerChannelTitle', '#general')
    for (const key of Object.keys(slackProducerBody)) expect(forwarded).toHaveProperty(key)
    expect(forwarded).toHaveProperty('providerTeamId', null)
    expect(forwarded).toHaveProperty('providerTeamsChannelId', null)
  })

  it('forwards null metadata when the body has none, and still reaches the handler', async () => {
    const { captured, handler } = await confirm(readerDirectBody)

    expect(captured.statusCode).toBe(200)
    // Witness: the route reached the confirm handler.
    expect(handler).toHaveBeenCalledTimes(1)
    const forwarded = handler.mock.calls[0][0]
    for (const key of ['providerChannelTitle', 'providerTeamId', 'providerTeamsChannelId']) {
      expect(forwarded).toHaveProperty(key, null)
    }
  })
})

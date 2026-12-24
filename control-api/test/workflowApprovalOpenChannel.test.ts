import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import {
  checkCommunicationChannelAccess,
  loadCommunicationChannelAccessSubject,
} from '../src/services/communicationChannelAccess.js'
import { recordProviderApprovalDecision } from '../src/services/workflowApprovalProviderDecisionService.js'
import type { McpHostControlClaims } from '../src/utils/auth/mcpHostJwtToken.js'

// A workflow approval decided from an open channel, on the real decision,
// identity and access code. The database double keeps the state of one approval
// and throws on any statement this path is not known to send.

const db = vi.hoisted(() => ({ query: vi.fn() }))

vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  pool: { query: db.query },
  withTransaction: async (work: (client: typeof db) => Promise<unknown>) => work(db),
}))

vi.mock('../src/services/tracing/workflowApprovalTraceProjector.js', () => ({
  enqueueWorkflowApprovalTraceProjection: vi.fn(),
}))

const APPROVAL_ID = '00000000-0000-4000-8000-0000000000a1'
const CALLER = 'sandbox-recipes/source-recipe'
const HOST = 'agent-a'
const WORKSPACE = 'T0FIXTURE1'
const SLACK_REF = 'channels/slack-open'
const TELEGRAM_REF = 'channels/telegram-open'
const TELEGRAM_CHAT = '-100700'

const MEMBER = 'user-member'
const APPROVER = 'user-approver'
const SENDERS: Record<string, string> = {
  U0MEMBER: MEMBER,
  U0APPROVER: APPROVER,
  '700000001': MEMBER,
  '700000002': APPROVER,
}

let approval: { status: string; decidedBy: string | null }
let eventResults: string[]
let agentReads: string[]
let holders: Set<string>
let slackAccess: Record<string, unknown>

function channelSpec(name: string): Record<string, unknown> {
  if (name === 'slack-open') {
    return {
      hostRef: HOST,
      credentialsSecretRef: { name: 'cc-slack-open-credentials' },
      slackSettings: { workspaceId: WORKSPACE },
      access: slackAccess,
    }
  }
  if (name === 'telegram-open') {
    return {
      hostRef: HOST,
      credentialsSecretRef: { name: 'cc-telegram-open-credentials' },
      telegramSettings: { botHandle: 'fixture_bot' },
      telegram: [MEMBER, APPROVER].map(confirmedByUserId => ({
        channelId: TELEGRAM_CHAT,
        chatType: 'group',
        confirmedByUserId,
      })),
      access: { mode: 'workspace' },
    }
  }
  throw new Error(`unexpected channel: ${name}`)
}

const gateway = {
  getResource: vi.fn(async (_plural: string, name: string, namespace: string) => ({
    metadata: { name, namespace },
    spec: channelSpec(name),
  })),
}

function answer(sql: string, params: unknown[]): unknown[] {
  if (sql.includes('INSERT INTO workflow_approval_provider_events')) return [{ id: 'event-1' }]
  if (sql.includes('UPDATE workflow_approval_provider_events')) {
    eventResults.push(String(params[2]))
    return []
  }
  if (sql.includes('INSERT INTO notification_deliveries')) return []
  if (sql.includes("payload #>> '{metadata,workflowTrigger,providerBinding")) {
    return [{ ref: SLACK_REF }]
  }
  if (sql.includes('FROM external_channel_identities')) {
    return [{ userId: SENDERS[String(params[2])] }]
  }
  if (sql.includes('FROM workflow_approval_medium_accounts')) {
    return [{ userId: SENDERS[String(params[1])], communicationChannelRef: params[4] }]
  }
  if (sql.includes('FROM user_agents')) {
    agentReads.push(String(params[0]))
    return holders.has(String(params[0])) ? [{ agent_name: HOST }] : []
  }
  if (sql.includes('workflow_approval_trigger_intents')) {
    return [
      {
        status: approval.status,
        isExpired: false,
        recipeNamespace: 'sandbox-recipes',
        recipeName: 'source-recipe',
        targetUserId: APPROVER,
        targetTeamId: null,
        payload: null,
        triggerNamespace: null,
        triggerName: null,
        triggerCaller: null,
        userTriggerAllowed: true,
        teamAllowed: false,
        teamMemberActive: false,
        teamTriggerAllowed: false,
      },
    ]
  }
  if (/FROM team_members/.test(sql)) return []
  if (sql.includes('FROM external_channel_exclusions')) return []
  if (sql.includes('UPDATE workflow_approval_requests')) {
    approval = { status: String(params[1]), decidedBy: String(params[4]) }
    return []
  }
  if (sql.includes('FROM workflow_approval_requests') && sql.includes('FOR UPDATE')) {
    return [
      {
        id: APPROVAL_ID,
        status: approval.status,
        isExpired: false,
        expiresAt: '2030-01-01T00:00:00.000Z',
        requestedAt: '2026-01-01T00:00:00.000Z',
        recipeNamespace: 'sandbox-recipes',
        recipeName: 'source-recipe',
        targetUserId: APPROVER,
        targetTeamId: null,
        triggerAuthorityBindingId: null,
        payload: null,
      },
    ]
  }
  throw new Error(`unexpected statement: ${sql.replace(/\s+/g, ' ').slice(0, 160)}`)
}

const caller: McpHostControlClaims = {
  sub: CALLER,
  recipeNamespace: 'sandbox-recipes',
  recipeName: 'source-recipe',
  hostRefs: [HOST],
  typ: 'service',
  scopes: ['workflow:approval:decide'],
  iss: 'test',
  aud: 'mcp-host',
  jti: 'jti-1',
  exp: Math.floor(Date.now() / 1000) + 3600,
}

function decide(mediumIdentity: Record<string, unknown>, providerEventId: string) {
  return recordProviderApprovalDecision({
    approvalRequestId: APPROVAL_ID,
    mediumIdentity: mediumIdentity as never,
    providerEventId,
    decision: 'deny',
    caller,
    gateway: gateway as never,
  })
}

function slackDecision(providerUserId: string, providerTarget: Record<string, unknown>) {
  return decide(
    {
      medium: 'slack',
      providerUserId,
      providerWorkspaceId: WORKSPACE,
      providerChannelId: 'C0CONV1',
      providerTarget,
    },
    `slack:${WORKSPACE}:C0CONV1:1700000001.000001`
  )
}

/** A click on the notification's button: the target is the alias of the channel. */
const BUTTON_TARGET = {
  communicationChannelAlias: createHash('sha256').update(SLACK_REF).digest('hex').slice(0, 16),
}
const DIRECT_TARGET = {
  hostRef: HOST,
  communicationChannelNamespace: 'channels',
  communicationChannelName: 'slack-open',
}

function telegramDecision(providerUserId: string) {
  return decide(
    {
      medium: 'telegram',
      providerUserId,
      providerChannelId: TELEGRAM_CHAT,
      providerChannelType: 'group',
      providerTarget: {
        hostRef: HOST,
        communicationChannelNamespace: TELEGRAM_REF.split('/')[0],
        communicationChannelName: TELEGRAM_REF.split('/')[1],
      },
    },
    `telegram:${TELEGRAM_CHAT}:42`
  )
}

const NOT_AUTHORIZED = { ok: false, status: 403, error: 'approval_not_authorized' }

beforeEach(() => {
  vi.clearAllMocks()
  approval = { status: 'pending', decidedBy: null }
  eventResults = []
  agentReads = []
  holders = new Set([MEMBER, APPROVER])
  slackAccess = { mode: 'workspace', users: [], teams: [] }
  db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
    const rows = answer(sql, params)
    return { rows, rowCount: rows.length }
  })
})

describe('a member who is not an approver cannot decide', () => {
  it('passes the channel check of an open channel and is refused as not designated', async () => {
    expect(
      checkCommunicationChannelAccess(
        channelSpec('slack-open'),
        await loadCommunicationChannelAccessSubject(MEMBER),
        { medium: 'slack', providerScopeId: WORKSPACE }
      )
    ).toBeNull()
    agentReads = []

    await expect(slackDecision('U0MEMBER', BUTTON_TARGET)).resolves.toEqual(NOT_AUTHORIZED)
    expect(agentReads).toEqual([MEMBER])
    expect(eventResults).toEqual(['forbidden'])
    expect(approval).toEqual({ status: 'pending', decidedBy: null })

    await expect(slackDecision('U0APPROVER', BUTTON_TARGET)).resolves.toMatchObject({ ok: true })
    expect(agentReads).toEqual([MEMBER, APPROVER])
    expect(eventResults).toEqual(['forbidden', 'decided'])
    expect(approval).toEqual({ status: 'denied', decidedBy: APPROVER })
  })

  it('is refused at the channel check when the channel is a list channel without them', async () => {
    slackAccess = { mode: 'members', users: [APPROVER], teams: [] }

    await expect(slackDecision('U0MEMBER', BUTTON_TARGET)).resolves.toEqual({
      ok: false,
      status: 403,
      error: 'medium_identity_not_verified',
    })
    expect(agentReads).toEqual([MEMBER])
    expect(eventResults).toEqual(['unverified_medium'])
    expect(approval).toEqual({ status: 'pending', decidedBy: null })

    await expect(slackDecision('U0APPROVER', BUTTON_TARGET)).resolves.toMatchObject({ ok: true })
    expect(approval).toEqual({ status: 'denied', decidedBy: APPROVER })
  })

  it.each([
    [
      'a Slack decision with a direct reference',
      () => slackDecision('U0MEMBER', DIRECT_TARGET),
      () => slackDecision('U0APPROVER', DIRECT_TARGET),
    ],
    [
      'a Telegram decision',
      () => telegramDecision('700000001'),
      () => telegramDecision('700000002'),
    ],
  ])('%s goes to the approver check without a channel check', async (_label, member, approver) => {
    // Nobody has the agent, so a channel access check would refuse both people.
    holders = new Set()

    await expect(member()).resolves.toEqual(NOT_AUTHORIZED)
    expect(eventResults).toEqual(['forbidden'])
    expect(approval).toEqual({ status: 'pending', decidedBy: null })

    await expect(approver()).resolves.toMatchObject({ ok: true })
    expect(eventResults).toEqual(['forbidden', 'decided'])
    expect(approval).toEqual({ status: 'denied', decidedBy: APPROVER })
    expect(agentReads).toEqual([])
  })
})

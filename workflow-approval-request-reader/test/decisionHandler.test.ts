import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
  normalizeGenericDecision,
  normalizeProviderDecision,
  normalizeProviderEnrollment,
  normalizeProviderMessage,
  normalizeSlackActionEnrollment,
  normalizeSlackActionMessage,
  normalizeSlackDecision,
  normalizeSlackEventEnrollment,
  normalizeSlackEventMessage,
  normalizeTeamsDecision,
  normalizeTeamsFileConsent,
  normalizeTeamsMessage,
  normalizeTelegramDecision,
} from '../src/decisionHandler.js'

const APPROVAL_ID = '99999999-8888-7777-6666-555555555555'
const WORKFLOW_RUN_ID = '11111111-2222-3333-4444-555555555555'
const COMPACT_APPROVAL_ID = Buffer.from(APPROVAL_ID.replace(/-/g, ''), 'hex').toString('base64url')
const RUNTIME_ROUTE_ALIAS = createHash('sha256')
  .update('sandbox-recipes/runtime-recipe')
  .digest('hex')
  .slice(0, 16)

describe('decisionHandler', () => {
  it('normalizes generic provider payloads', () => {
    expect(
      normalizeGenericDecision('telegram', {
        approvalRequestId: APPROVAL_ID,
        providerUserId: '123',
        providerEventId: 'event-1',
        decision: 'approve',
      })
    ).toMatchObject({ approvalRequestId: APPROVAL_ID, providerUserId: '123' })
  })

  it('normalizes Telegram callback queries', () => {
    expect(
      normalizeTelegramDecision({
        callback_query: {
          id: 'tg-event',
          data: `approve:${APPROVAL_ID}:sandbox-recipes/runtime-recipe`,
          from: { id: 123 },
          message: { chat: { id: 456 } },
        },
      })
    ).toMatchObject({
      medium: 'telegram',
      decision: 'approve',
      mcpHostRef: 'sandbox-recipes/runtime-recipe',
      providerUserId: '123',
      providerChannelId: '456',
      providerEventId: 'telegram:456:tg-event',
    })
  })

  it('normalizes compact Telegram callback data under the provider byte limit', () => {
    const callbackData = `a:${COMPACT_APPROVAL_ID}:~${RUNTIME_ROUTE_ALIAS}`
    expect(Buffer.byteLength(callbackData, 'utf8')).toBeLessThanOrEqual(64)
    expect(
      normalizeTelegramDecision({
        callback_query: {
          id: 'tg-event',
          data: callbackData,
          from: { id: 123 },
          message: { chat: { id: 456 } },
        },
      })
    ).toMatchObject({
      medium: 'telegram',
      decision: 'approve',
      approvalRequestId: APPROVAL_ID,
      mcpHostRef: `sandbox-recipes/~${RUNTIME_ROUTE_ALIAS}`,
      providerUserId: '123',
      providerChannelId: '456',
    })
  })

  it('extracts the Figure D channelAlias from the 4th callback_data segment', () => {
    const channelAlias = 'abcdef0123456789' // 16 hex / 64-bit
    const callbackData = `a:${COMPACT_APPROVAL_ID}:~${RUNTIME_ROUTE_ALIAS}:${channelAlias}`
    // 16-hex channelAlias must still fit Telegram's 64-byte callback_data budget.
    expect(Buffer.byteLength(callbackData, 'utf8')).toBeLessThanOrEqual(64)
    const result = normalizeTelegramDecision({
      callback_query: {
        id: 'tg-event',
        data: callbackData,
        from: { id: 123 },
        message: { chat: { id: 456 } },
      },
    })
    expect(result).toMatchObject({
      decision: 'approve',
      approvalRequestId: APPROVAL_ID,
      mcpHostRef: `sandbox-recipes/~${RUNTIME_ROUTE_ALIAS}`,
      channelAlias,
    })
  })

  it('long-form Telegram callback_data carries NO channelAlias (legacy / Figure C)', () => {
    const result = normalizeTelegramDecision({
      callback_query: {
        id: 'tg-event',
        data: `approve:${APPROVAL_ID}:sandbox-recipes/runtime-recipe`,
        from: { id: 123 },
        message: { chat: { id: 456 } },
      },
    })
    expect(result).toMatchObject({
      decision: 'approve',
      mcpHostRef: 'sandbox-recipes/runtime-recipe',
    })
    expect(result?.channelAlias).toBeUndefined()
  })

  it('rejects Telegram action payloads routed to chatllm', () => {
    expect(
      normalizeTelegramDecision({
        callback_query: {
          id: 'tg-event',
          data: `approve:${APPROVAL_ID}:chatllm`,
          from: { id: 123 },
          message: { chat: { id: 456 } },
        },
      })
    ).toBeNull()
  })

  it('rejects Telegram opaque action tokens without a resolvable approval id', () => {
    expect(
      normalizeTelegramDecision({
        callback_query: {
          id: 'tg-event',
          data: 'wa:11111111-1111-4111-8111-111111111111',
          from: { id: 123 },
          message: { chat: { id: 456 } },
        },
      })
    ).toBeNull()
  })

  it('normalizes Slack action payloads', () => {
    const channelAlias = 'abcdef0123456789'
    expect(
      normalizeSlackDecision({
        trigger_id: 'slack-event',
        actions: [{ value: `deny:${APPROVAL_ID}:sandbox-recipes/runtime-recipe:${channelAlias}` }],
        user: { id: 'U123' },
        team: { id: 'T123' },
        channel: { id: 'C123' },
      })
    ).toMatchObject({
      medium: 'slack',
      decision: 'deny',
      mcpHostRef: 'sandbox-recipes/runtime-recipe',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:slack-event',
      channelAlias,
    })
  })

  it('rejects Slack opaque action tokens without a resolvable approval id', () => {
    expect(
      normalizeSlackDecision({
        trigger_id: 'slack-event',
        actions: [{ value: 'wa:11111111-1111-4111-8111-111111111111' }],
        user: { id: 'U123' },
        team: { id: 'T123' },
        channel: { id: 'C123' },
      })
    ).toBeNull()
  })

  it('normalizes Teams Adaptive Card approval decisions', () => {
    const channelAlias = 'abcdef0123456789'
    expect(
      normalizeTeamsDecision({
        type: 'invoke',
        id: 'activity-1',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        from: { id: 'teams-user-1' },
        conversation: {
          id: '19:channel-1@thread.tacv2;messageid=root-post-1',
          conversationType: 'channel',
          tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
        },
        channelData: {
          tenant: { id: '21e08d37-8d53-4144-87cb-557b8298aed3' },
          channel: { id: '19:channel-1@thread.tacv2' },
        },
        value: {
          action: `approve:${APPROVAL_ID}:sandbox-recipes/runtime-recipe:${channelAlias}`,
        },
      })
    ).toMatchObject({
      medium: 'teams',
      decision: 'approve',
      approvalRequestId: APPROVAL_ID,
      mcpHostRef: 'sandbox-recipes/runtime-recipe',
      providerUserId: 'teams-user-1',
      providerWorkspaceId: '21e08d37-8d53-4144-87cb-557b8298aed3',
      providerChannelId: '19:channel-1@thread.tacv2',
      providerChannelType: 'channel',
      providerEventId:
        'teams:21e08d37-8d53-4144-87cb-557b8298aed3:' + '19:channel-1@thread.tacv2:activity-1',
      channelAlias,
    })
  })

  it('normalizes Telegram /start enrollment callbacks', () => {
    expect(
      normalizeProviderEnrollment('telegram', {
        message: {
          text: '/start nonce_1234567890123456',
          from: { id: 123 },
          chat: { id: 456 },
        },
      })
    ).toMatchObject({
      medium: 'telegram',
      nonce: 'nonce_1234567890123456',
      providerUserId: '123',
      providerChannelId: '456',
    })
  })

  it('normalizes Slack link enrollment interactions', () => {
    expect(
      normalizeSlackActionEnrollment({
        actions: [{ value: 'workflow_approval_link:123456' }],
        user: { id: 'U123' },
        team: { id: 'T123' },
        channel: { id: 'D123' },
      })
    ).toMatchObject({
      medium: 'slack',
      nonce: '123456',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'D123',
    })
  })

  it('uses the stable Teams channel id for enrollment and keeps the thread id for replies', () => {
    const result = normalizeProviderEnrollment('teams', {
      type: 'message',
      id: 'activity-1',
      text: '<at>evenfire</at> verify 123456',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: '19:channel-1@thread.tacv2;messageid=post-1',
        conversationType: 'channel',
        tenantId: 'tenant-1',
      },
      channelData: {
        tenant: { id: 'tenant-1' },
        channel: { id: '19:channel-1@thread.tacv2' },
      },
    })

    expect(result).toMatchObject({
      medium: 'teams',
      nonce: '123456',
      providerUserId: 'teams-user-1',
      providerWorkspaceId: 'tenant-1',
      providerChannelId: '19:channel-1@thread.tacv2',
      providerConversationId: '19:channel-1@thread.tacv2;messageid=post-1',
      providerReplyToMessageId: 'post-1',
      providerChannelType: 'channel',
    })
  })

  it('captures Teams conversation metadata during enrollment', () => {
    expect(
      normalizeProviderEnrollment('teams', {
        type: 'message',
        id: 'activity-1',
        text: '<at>evenfire</at> verify 123456',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        from: { id: 'teams-user-1', name: 'Josue Sosa' },
        conversation: {
          id: '19:channel-1@thread.tacv2;messageid=post-1',
          conversationType: 'channel',
          tenantId: 'tenant-1',
        },
        channelData: {
          tenant: { id: 'tenant-1' },
          team: { id: 'team-1', name: 'Engineering' },
          channel: { id: '19:channel-1@thread.tacv2', name: 'General' },
        },
      })
    ).toMatchObject({
      providerChannelTitle: 'General',
      providerTeamId: 'team-1',
      providerTeamsChannelId: '19:channel-1@thread.tacv2',
    })
  })

  it('maps different Teams posts to one verified channel identity', () => {
    const teamsMessage = (postId: string, activityId: string) => ({
      type: 'message',
      id: activityId,
      text: '<at>evenfire</at> hello',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: `19:channel-1@thread.tacv2;messageid=${postId}`,
        conversationType: 'channel',
        tenantId: 'tenant-1',
      },
      channelData: {
        tenant: { id: 'tenant-1' },
        channel: { id: '19:channel-1@thread.tacv2' },
      },
    })

    const first = normalizeProviderMessage('teams', teamsMessage('post-1', 'activity-1'))
    const second = normalizeProviderMessage('teams', teamsMessage('post-2', 'activity-2'))

    expect(first?.providerChannelId).toBe('19:channel-1@thread.tacv2')
    expect(second?.providerChannelId).toBe('19:channel-1@thread.tacv2')
    expect(first?.providerConversationId).toBe('19:channel-1@thread.tacv2;messageid=post-1')
    expect(second?.providerConversationId).toBe('19:channel-1@thread.tacv2;messageid=post-2')
    expect(first?.providerReplyToMessageId).toBe('post-1')
    expect(second?.providerReplyToMessageId).toBe('post-2')
  })

  it('uses the Teams reply root when a message is sent inside an existing post thread', () => {
    const result = normalizeProviderMessage('teams', {
      type: 'message',
      id: 'reply-activity-1',
      replyToId: 'root-post-1',
      text: '<at>evenfire</at> hello',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: '19:channel-1@thread.tacv2',
        conversationType: 'channel',
        tenantId: 'tenant-1',
      },
      channelData: {
        tenant: { id: 'tenant-1' },
        channel: { id: '19:channel-1@thread.tacv2' },
      },
    })

    expect(result?.providerConversationId).toBe('19:channel-1@thread.tacv2')
    expect(result?.providerReplyToMessageId).toBe('root-post-1')
    expect(result?.providerMessageTs).toBe('reply-activity-1')
  })

  it('keeps a personal Teams chat scoped to its conversation', () => {
    const result = normalizeProviderMessage('teams', {
      type: 'message',
      id: 'activity-1',
      text: 'hello',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { id: 'teams-user-1' },
      conversation: {
        id: 'personal-conversation-1',
        conversationType: 'personal',
        tenantId: 'tenant-1',
      },
      channelData: {
        tenant: { id: 'tenant-1' },
      },
    })

    expect(result?.providerChannelId).toBe('personal-conversation-1')
    expect(result?.providerConversationId).toBe('personal-conversation-1')
    expect(result?.providerReplyToMessageId).toBe('activity-1')
  })

  // S25: only the target's own mention may lead a verify command.
  it('a verify command led by another bot\'s mention is not an enrolment', () => {
    const event = (text: string) => ({
      type: 'event_callback',
      team_id: 'T123',
      event: { type: 'message', user: 'U123', channel: 'C123', text, ts: '1710000300.000001' },
    })
    expect(normalizeSlackEventEnrollment(event('<@UB> verify 123456'), { botUserId: 'UA' })).toBeNull()
    expect(
      normalizeSlackEventEnrollment(event('<@UA> verify 123456'), { botUserId: 'UA' })
    ).toMatchObject({ medium: 'slack', nonce: '123456', providerChannelId: 'C123' })
  })

  it('refuses a Slack payload sent through the generic enrolment and message dispatchers', () => {
    const payload = {
      actions: [{ value: 'workflow_approval_link:123456' }],
      user: { id: 'U123' },
      team: { id: 'T123' },
      channel: { id: 'D123' },
    }
    // Witness: the same payload is an enrolment for the action function.
    expect(normalizeSlackActionEnrollment(payload)).toMatchObject({ nonce: '123456' })
    expect(() => normalizeProviderEnrollment('slack', payload)).toThrow(
      'Slack payloads are normalized by the event and action functions'
    )
    expect(() => normalizeProviderMessage('slack', payload)).toThrow(
      'Slack payloads are normalized by the event and action functions'
    )
  })

  it('normalizes Slack message envelopes by message timestamp instead of envelope id', () => {
    const payload = {
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'Ev-envelope-1',
      event: {
        type: 'app_mention',
        user: 'U123',
        channel: 'C123',
        text: '<@UAPP> hello',
        ts: '1710000000.000001',
      },
    }

    expect(normalizeSlackEventMessage(payload, { botUserId: 'UAPP' })).toMatchObject({
      medium: 'slack',
      providerEventId: 'slack:T123:C123:1710000000.000001',
      providerMessageTs: '1710000000.000001',
    })
  })

  it('normalizes Slack workflow result button clicks as download messages', () => {
    expect(
      normalizeSlackActionMessage({
        type: 'block_actions',
        trigger_id: 'trigger-1',
        actions: [{ value: `workflow_result_run:${WORKFLOW_RUN_ID}`, action_ts: '171.0002' }],
        user: { id: 'U123' },
        team: { id: 'T123' },
        channel: { id: 'C123' },
        container: { message_ts: '171.0001' },
        message: { ts: '171.0001', thread_ts: '170.9999' },
      })
    ).toMatchObject({
      medium: 'slack',
      content: 'Download the completed workflow result',
      workflowRunId: WORKFLOW_RUN_ID,
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerEventId: 'slack:T123:C123:trigger-1',
      providerMessageTs: '171.0001',
      threadTs: '170.9999',
    })
  })

  it('normalizes accepted Teams file consent invokes', () => {
    expect(
      normalizeTeamsFileConsent({
        type: 'invoke',
        name: 'fileConsent/invoke',
        id: 'consent-activity-1',
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        from: { id: 'teams-user-1' },
        conversation: {
          id: 'personal-conversation-1',
          conversationType: 'personal',
          tenantId: 'tenant-1',
        },
        channelData: { tenant: { id: 'tenant-1' } },
        value: {
          action: 'accept',
          context: { workflowRunId: WORKFLOW_RUN_ID, artifactName: 'result.pdf' },
          uploadInfo: {
            contentUrl: 'https://tenant.sharepoint.com/result.pdf',
            uploadUrl: 'https://tenant.sharepoint.com/upload-session',
            uniqueId: 'file-1',
            name: 'result.pdf',
            fileType: 'pdf',
          },
        },
      })
    ).toMatchObject({
      action: 'accept',
      workflowRunId: WORKFLOW_RUN_ID,
      artifactName: 'result.pdf',
      providerConversationId: 'personal-conversation-1',
      uploadInfo: {
        uploadUrl: 'https://tenant.sharepoint.com/upload-session',
        uniqueId: 'file-1',
      },
    })
  })

  it('normalizes Slack tool approval buttons as threaded channel messages', () => {
    expect(
      normalizeSlackActionMessage({
        type: 'block_actions',
        trigger_id: 'trigger-tool-1',
        user: { id: 'U123' },
        team: { id: 'T123' },
        channel: { id: 'C123' },
        message: { ts: '1710000000.000002', thread_ts: '1710000000.000001' },
        actions: [{ value: 'tool:l:abcdefghijklmnop' }],
      })
    ).toMatchObject({
      medium: 'slack',
      content: 'tool:l:abcdefghijklmnop',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
      providerMessageTs: '1710000000.000002',
      threadTs: '1710000000.000001',
    })
  })

  it.each(['a', 'l', 'd', 'c', 's'])(
    'normalizes a Slack block_actions tool:%s payload and hands it off',
    code => {
      const value = `tool:${code}:abcdefghijklmnop`
      expect(
        normalizeSlackActionMessage({
          type: 'block_actions',
          trigger_id: `trigger-tool-${code}`,
          user: { id: 'U123' },
          team: { id: 'T123' },
          channel: { id: 'C123' },
          message: { ts: '1710000000.000002', thread_ts: '1710000000.000001' },
          actions: [{ value }],
        })
      ).toMatchObject({
        medium: 'slack',
        content: value,
        providerUserId: 'U123',
        providerWorkspaceId: 'T123',
        providerChannelId: 'C123',
        providerMessageTs: '1710000000.000002',
        threadTs: '1710000000.000001',
      })
    }
  )

  it('does not normalize or hand off an unknown Slack tool action', () => {
    expect(
      normalizeSlackActionMessage({
        type: 'block_actions',
        trigger_id: 'trigger-tool-unknown',
        user: { id: 'U123' },
        team: { id: 'T123' },
        channel: { id: 'C123' },
        message: { ts: '1710000000.000002' },
        actions: [{ value: 'tool:q:abcdefghijklmnop' }],
      })
    ).toBeNull()
  })

  it.each(['c', 's'])(
    'normalizes a Teams tool:%s payload and hands it off',
    async code => {
      const { teamsIsToolApprovalAction } = await import('../src/server.js')
      const action = `tool:${code}:abcdefghijklmnop`
      const payload = {
        type: 'message',
        id: `button-activity-tool-${code}`,
        text: '',
        value: { action },
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        from: { id: 'teams-user-1' },
        conversation: {
          id: '19:channel-1@thread.tacv2',
          conversationType: 'channel',
          tenantId: 'tenant-1',
        },
        replyToId: 'root-post-1',
        channelData: {
          tenant: { id: 'tenant-1' },
          channel: { id: '19:channel-1@thread.tacv2' },
        },
      }
      const labeled = { ...payload, text: 'Allow this command' }

      expect(teamsIsToolApprovalAction(payload)).toBe(true)
      expect(teamsIsToolApprovalAction(labeled)).toBe(true)
      expect(normalizeTeamsMessage(payload)?.content).toBe(action)
      expect(normalizeTeamsMessage(labeled)?.content).toBe(action)
    }
  )

  it.each(['a', 'l', 'd'])('still normalizes a Teams tool:%s action', code => {
    const action = `tool:${code}:abcdefghijklmnop`
    expect(
      normalizeTeamsMessage({
        type: 'message',
        id: `button-activity-tool-${code}`,
        text: 'Approve',
        value: { action },
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        from: { id: 'teams-user-1' },
        conversation: {
          id: '19:channel-1@thread.tacv2',
          conversationType: 'channel',
          tenantId: 'tenant-1',
        },
        replyToId: 'root-post-1',
        channelData: {
          tenant: { id: 'tenant-1' },
          channel: { id: '19:channel-1@thread.tacv2' },
        },
      })
    ).toMatchObject({ content: action })
  })

  it('does not expose Discord as a Figure D provider decision path', () => {
    expect(
      normalizeProviderDecision('discord', {
        id: 'discord-event',
        data: { custom_id: `approve:${APPROVAL_ID}` },
        member: { user: { id: 'D123' } },
        guild_id: 'G123',
        channel_id: 'CH123',
      })
    ).toBeNull()
  })
  describe('strips only the target\'s own leading mention', () => {
    const OWN = '<@UBOTA>'
    const OTHER_BOT = '<@UBOTB>'
    const HUMAN = '<@U123>'
    const rows: Array<{
      name: string
      eventType: 'message' | 'app_mention'
      stripLeadingMention: boolean
      text: string
      content: string
    }> = [
      {
        name: 'app_mention led by a human mention',
        eventType: 'app_mention',
        stripLeadingMention: false,
        text: `${HUMAN} ${OWN} hi`,
        content: `${HUMAN} ${OWN} hi`,
      },
      {
        name: 'app_mention led by the own mention',
        eventType: 'app_mention',
        stripLeadingMention: false,
        text: `${OWN} hi`,
        content: 'hi',
      },
      {
        name: 'app_mention led by the own mention, then another bot',
        eventType: 'app_mention',
        stripLeadingMention: false,
        text: `${OWN} ${OTHER_BOT} hi`,
        content: `${OTHER_BOT} hi`,
      },
      {
        name: 'app_mention led by another bot, then the own mention',
        eventType: 'app_mention',
        stripLeadingMention: false,
        text: `${OTHER_BOT} ${OWN} hi`,
        content: `${OTHER_BOT} ${OWN} hi`,
      },
      {
        name: 'accepted message led by the own mention',
        eventType: 'message',
        stripLeadingMention: true,
        text: `${OWN} hi`,
        content: 'hi',
      },
      {
        name: 'message led by another bot with the strip option',
        eventType: 'message',
        stripLeadingMention: true,
        text: `${OTHER_BOT} hi`,
        content: `${OTHER_BOT} hi`,
      },
      {
        name: 'message without the strip option',
        eventType: 'message',
        stripLeadingMention: false,
        text: `${OWN} hi`,
        content: `${OWN} hi`,
      },
    ]

    it('every row keeps or removes the leading mention as the table says', () => {
      let ran = 0
      for (const row of rows) {
        const result = normalizeSlackEventMessage(
          {
            type: 'event_callback',
            team_id: 'T123',
            event: {
              type: row.eventType,
              user: 'U123',
              channel: 'C123',
              text: row.text,
              ts: `1710000100.00000${ran}`,
            },
          },
          { botUserId: 'UBOTA', stripLeadingMention: row.stripLeadingMention }
        )
        expect(result?.content, row.name).toBe(row.content)
        ran += 1
      }
      expect(rows.length).toBeGreaterThan(0)
      expect(ran).toBe(rows.length)
    })
  })

  // Slack also writes a mention as `<@ID|label>`. It is the same user as `<@ID>`.
  describe('labelled own mention', () => {
    const OWN = '<@UBOTA>'
    const OWN_LABELLED = '<@UBOTA|bot-a>'
    const OTHER_LABELLED = '<@UOTHER|x>'
    const options = { botUserId: 'UBOTA' }
    let sequence = 0
    const event = (eventType: 'message' | 'app_mention', text: string) => {
      sequence += 1
      return {
        type: 'event_callback',
        team_id: 'T123',
        event: {
          type: eventType,
          user: 'U123',
          channel: 'C123',
          text,
          ts: `1710000400.${String(sequence).padStart(6, '0')}`,
        },
      }
    }

    it('leads a verify command as the exact form does', () => {
      // Exact-form control.
      expect(
        normalizeSlackEventEnrollment(event('message', `${OWN} verify 123456`), options)
      ).toMatchObject({ medium: 'slack', nonce: '123456' })
      expect(
        normalizeSlackEventEnrollment(event('message', `${OWN_LABELLED} verify 123456`), options)
      ).toMatchObject({ medium: 'slack', nonce: '123456', providerChannelId: 'C123' })
      // An enrolment is never also a message to hand to the agent.
      expect(
        normalizeSlackEventMessage(event('message', `${OWN_LABELLED} verify 123456`), options)
      ).toBeNull()
      // Witness: the message path reads a labelled mention that leads other text.
      expect(
        normalizeSlackEventMessage(event('message', `${OWN_LABELLED} hi`), options)
      ).toMatchObject({ content: `${OWN_LABELLED} hi` })
    })

    it('a labelled mention of another bot before verify is neither an enrolment nor a message', () => {
      const text = `${OTHER_LABELLED} verify 123456`
      expect(normalizeSlackEventEnrollment(event('message', text), options)).toBeNull()
      expect(normalizeSlackEventMessage(event('message', text), options)).toBeNull()
      // Witness: the same mention before other text is a message.
      expect(
        normalizeSlackEventMessage(event('message', `${OTHER_LABELLED} hi`), options)
      ).toMatchObject({ content: `${OTHER_LABELLED} hi` })
    })

    it('is stripped where the exact form is stripped', () => {
      const rows: Array<{
        name: string
        eventType: 'message' | 'app_mention'
        stripLeadingMention: boolean
        text: string
        content: string
      }> = [
        {
          name: 'exact app_mention',
          eventType: 'app_mention',
          stripLeadingMention: false,
          text: `${OWN} hi`,
          content: 'hi',
        },
        {
          name: 'labelled app_mention',
          eventType: 'app_mention',
          stripLeadingMention: false,
          text: `${OWN_LABELLED} hi`,
          content: 'hi',
        },
        {
          name: 'labelled accepted message',
          eventType: 'message',
          stripLeadingMention: true,
          text: `${OWN_LABELLED}  hi `,
          content: 'hi',
        },
        {
          name: 'labelled message without the strip option',
          eventType: 'message',
          stripLeadingMention: false,
          text: `${OWN_LABELLED} hi`,
          content: `${OWN_LABELLED} hi`,
        },
        {
          name: 'labelled mention of another bot',
          eventType: 'app_mention',
          stripLeadingMention: false,
          text: `${OTHER_LABELLED} hi`,
          content: `${OTHER_LABELLED} hi`,
        },
      ]
      let ran = 0
      for (const row of rows) {
        const result = normalizeSlackEventMessage(event(row.eventType, row.text), {
          ...options,
          stripLeadingMention: row.stripLeadingMention,
        })
        expect(result?.content, row.name).toBe(row.content)
        ran += 1
      }
      expect(ran).toBe(rows.length)
    })

    it('a longer id that starts with the own id is another user', () => {
      expect(
        normalizeSlackEventEnrollment(event('message', '<@UBOTAX> verify 123456'), options)
      ).toBeNull()
      expect(
        normalizeSlackEventEnrollment(event('message', '<@UBOTAX|bot-x> verify 123456'), options)
      ).toBeNull()
      expect(
        normalizeSlackEventMessage(event('app_mention', '<@UBOTAX> hi'), options)?.content
      ).toBe('<@UBOTAX> hi')
      expect(
        normalizeSlackEventMessage(event('app_mention', '<@UBOTAX|bot-x> hi'), options)?.content
      ).toBe('<@UBOTAX|bot-x> hi')
      // Witness: the own id enrols through the same function.
      expect(
        normalizeSlackEventEnrollment(event('message', `${OWN} verify 123456`), options)
      ).toMatchObject({ nonce: '123456' })
    })
  })
})

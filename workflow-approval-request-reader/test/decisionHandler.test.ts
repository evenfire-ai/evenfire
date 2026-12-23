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
  teamsPressAction,
} from '../src/decisionHandler.js'
import { TEAMS_FIXTURE, teamsDecisionActivity } from './fixtures/teamsActivity.js'

const APPROVAL_ID = '99999999-8888-7777-6666-555555555555'
const WORKFLOW_RUN_ID = '11111111-2222-3333-4444-555555555555'
const COMPACT_APPROVAL_ID = Buffer.from(APPROVAL_ID.replace(/-/g, ''), 'hex').toString('base64url')
const RUNTIME_ROUTE_ALIAS = createHash('sha256')
  .update('sandbox-recipes/runtime-recipe')
  .digest('hex')
  .slice(0, 16)
/** The `<at>evenfire</at>` of a text, as the entity Teams sends for a mention of the bot. */
const TEAMS_OWN_MENTION = {
  recipient: { id: '28:evenfire-bot' },
  entities: [
    {
      type: 'mention',
      mentioned: { id: '28:evenfire-bot', name: 'evenfire' },
      text: '<at>evenfire</at>',
    },
  ],
}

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

  it('a Teams decision command carries the service address', () => {
    expect(normalizeTeamsDecision(teamsDecisionActivity())).toMatchObject({
      medium: 'teams',
      decision: 'approve',
      approvalRequestId: TEAMS_FIXTURE.approvalRequestId,
      serviceUrl: TEAMS_FIXTURE.serviceUrl,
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

  it('leaves the channel name of a Slack link click out of the enrollment', () => {
    expect(
      normalizeSlackActionEnrollment({
        type: 'block_actions',
        actions: [{ value: 'workflow_approval_link:123456' }],
        user: { id: 'U123' },
        team: { id: 'T123' },
        channel: { id: 'C123', name: 'general', type: 'channel' },
      })
    ).toEqual({
      medium: 'slack',
      nonce: '123456',
      providerUserId: 'U123',
      providerWorkspaceId: 'T123',
      providerChannelId: 'C123',
    })
  })

  it('uses the stable Teams channel id for enrollment and keeps the thread id for replies', () => {
    const result = normalizeProviderEnrollment('teams', {
      type: 'message',
      id: 'activity-1',
      text: '<at>evenfire</at> verify 123456',
      ...TEAMS_OWN_MENTION,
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
        ...TEAMS_OWN_MENTION,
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
  it("a verify command led by another bot's mention is not an enrolment", () => {
    const event = (text: string) => ({
      type: 'event_callback',
      team_id: 'T123',
      event: { type: 'message', user: 'U123', channel: 'C123', text, ts: '1710000300.000001' },
    })
    expect(
      normalizeSlackEventEnrollment(event('<@UB> verify 123456'), { botUserId: 'UA' })
    ).toBeNull()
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
        type: 'message',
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

  it('an app_mention and its message copy give one command under one provider event id', () => {
    // Key set of a captured Socket Mode app_mention envelope; every value is synthetic.
    const appMention = {
      token: 'fixture-verification-token',
      team_id: 'T123',
      api_app_id: 'A0FIXTURE01',
      event: {
        user: 'U123',
        type: 'app_mention',
        ts: '1710000980.000001',
        client_msg_id: '00000000-0000-4000-8000-0000000000b1',
        text: '<@UBOTID> hola',
        team: 'T123',
        blocks: [
          {
            type: 'rich_text',
            block_id: 'blk01',
            elements: [
              {
                type: 'rich_text_section',
                elements: [
                  { type: 'user', user_id: 'UBOTID' },
                  { type: 'text', text: ' hola' },
                ],
              },
            ],
          },
        ],
        channel: 'C123',
        event_ts: '1710000980.000001',
      },
      type: 'event_callback',
      event_id: 'Ev0FIXTUREB1',
      event_time: 1710000980,
      authorizations: [
        {
          enterprise_id: null,
          team_id: 'T123',
          user_id: 'UBOTID',
          is_bot: true,
          is_enterprise_install: false,
        },
      ],
      is_ext_shared_channel: false,
      event_context: '4-fixture-event-context',
    }
    const ownBot = { botUserId: 'UBOTID' }

    // Slack sends a post that mentions the app as `message` and as `app_mention`
    // with the same client_msg_id: both copies normalize to the same provider
    // event id. The reader hands off both; channel-reader's Slack accept mark runs
    // one of them and answers the other as a duplicate.
    const mentionCommand = normalizeSlackEventMessage(appMention, { botUserId: 'UBOTID' })
    expect(mentionCommand).toMatchObject({
      content: 'hola',
      providerEventId: 'slack:T123:C123:00000000-0000-4000-8000-0000000000b1',
    })

    const sameEnvelopeAsMessage = {
      ...appMention,
      event: { ...appMention.event, type: 'message' },
    }
    const command = normalizeSlackEventMessage(sameEnvelopeAsMessage, ownBot)
    expect(command?.providerEventId).toBe(mentionCommand?.providerEventId)
    expect(command).toMatchObject({
      medium: 'slack',
      content: 'hola',
      providerEventId: 'slack:T123:C123:00000000-0000-4000-8000-0000000000b1',
      providerMessageTs: '1710000980.000001',
      slackEventKind: 'event_callback',
    })
    expect('slackEventType' in (command as object)).toBe(false)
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

  it.each(['c', 's'])('normalizes a Teams tool:%s payload and hands it off', code => {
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

    expect(teamsPressAction(payload)).toBe(action)
    expect(teamsPressAction(labeled)).toBe(action)
    expect(normalizeTeamsMessage(payload)?.content).toBe(action)
    expect(normalizeTeamsMessage(labeled)?.content).toBe(action)
  })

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
  describe("strips only the target's own leading mention", () => {
    const OWN = '<@UBOTA>'
    const OTHER_BOT = '<@UBOTB>'
    const HUMAN = '<@U123>'
    const rows: Array<{
      name: string
      eventType: 'message' | 'app_mention'
      channel: 'C123' | 'D123'
      text: string
      content: string
    }> = [
      {
        name: 'app_mention led by a human mention',
        eventType: 'app_mention',
        channel: 'C123',
        text: `${HUMAN} ${OWN} hi`,
        content: `${HUMAN} ${OWN} hi`,
      },
      {
        name: 'app_mention led by the own mention',
        eventType: 'app_mention',
        channel: 'C123',
        text: `${OWN} hi`,
        content: 'hi',
      },
      {
        name: 'app_mention led by the own mention, then another bot',
        eventType: 'app_mention',
        channel: 'C123',
        text: `${OWN} ${OTHER_BOT} hi`,
        content: `${OTHER_BOT} hi`,
      },
      {
        name: 'app_mention led by another bot, then the own mention',
        eventType: 'app_mention',
        channel: 'C123',
        text: `${OTHER_BOT} ${OWN} hi`,
        content: `${OTHER_BOT} ${OWN} hi`,
      },
      {
        name: 'channel message led by the own mention',
        eventType: 'message',
        channel: 'C123',
        text: `${OWN} hi`,
        content: 'hi',
      },
      {
        name: 'channel message led by another bot',
        eventType: 'message',
        channel: 'C123',
        text: `${OTHER_BOT} hi`,
        content: `${OTHER_BOT} hi`,
      },
      {
        name: '1:1 DM message led by the own mention keeps it',
        eventType: 'message',
        channel: 'D123',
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
              channel: row.channel,
              text: row.text,
              ts: `1710000100.00000${ran}`,
            },
          },
          { botUserId: 'UBOTA' }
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
    const event = (eventType: 'message' | 'app_mention', text: string, channel = 'C123') => {
      sequence += 1
      return {
        type: 'event_callback',
        team_id: 'T123',
        event: {
          type: eventType,
          user: 'U123',
          channel,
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
      // Witness: the message path reads a labelled mention that leads other text, and
      // strips it in a channel as the `app_mention` copy does.
      expect(
        normalizeSlackEventMessage(event('message', `${OWN_LABELLED} hi`), options)
      ).toMatchObject({ content: 'hi' })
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
        channel: 'C123' | 'D123'
        text: string
        content: string
      }> = [
        {
          name: 'exact app_mention',
          eventType: 'app_mention',
          channel: 'C123',
          text: `${OWN} hi`,
          content: 'hi',
        },
        {
          name: 'labelled app_mention',
          eventType: 'app_mention',
          channel: 'C123',
          text: `${OWN_LABELLED} hi`,
          content: 'hi',
        },
        {
          name: 'labelled channel message',
          eventType: 'message',
          channel: 'C123',
          text: `${OWN_LABELLED}  hi `,
          content: 'hi',
        },
        {
          name: 'labelled 1:1 DM message keeps the mention',
          eventType: 'message',
          channel: 'D123',
          text: `${OWN_LABELLED} hi`,
          content: `${OWN_LABELLED} hi`,
        },
        {
          name: 'labelled mention of another bot',
          eventType: 'app_mention',
          channel: 'C123',
          text: `${OTHER_LABELLED} hi`,
          content: `${OTHER_LABELLED} hi`,
        },
      ]
      let ran = 0
      for (const row of rows) {
        const result = normalizeSlackEventMessage(
          event(row.eventType, row.text, row.channel),
          options
        )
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

describe('Slack bot mention strip: the leading mention only (#1699)', () => {
  function slackPayload(type: string, channel: string, text: string): unknown {
    return {
      type: 'event_callback',
      team_id: 'T123',
      event_id: 'Ev-r1h1-unit',
      authorizations: [{ team_id: 'T123', user_id: 'UBOTID', is_bot: true }],
      event: { type, user: 'U123', channel, text, ts: '1710000970.000001' },
    }
  }

  const OWN_BOT = { botUserId: 'UBOTID' }

  // The #1699 rule removes the bot's leading mention only; a mention later in the
  // text stays in the content. Indentation and inner whitespace are kept.
  it.each([
    ['R200', '<@UBOTID> hello', 'hello'],
    ['R202', 'please <@UBOTID> do it', 'please <@UBOTID> do it'],
    ['R203', 'please analyze <@UBOTID>', 'please analyze <@UBOTID>'],
    ['R204', '<@UBOTID> a  b', 'a  b'],
    ['R205', '<@UBOTID> fix:\n    if x:\n        return  1', 'fix:\n    if x:\n        return  1'],
    ['R206', 'x <@UBOTID> y:\nall:\n\tgo build  ./...', 'x <@UBOTID> y:\nall:\n\tgo build  ./...'],
    ['R207', '<@UBOTID|evenfire> hi', 'hi'],
    ['R208', '<@UOTHER> hi <@UBOTID>', '<@UOTHER> hi <@UBOTID>'],
    ['R209', '<@UBOTID>\n\nhello', 'hello'],
    ['R210', '<@UBOTID><@UBOTID> hi', '<@UBOTID> hi'],
    ['R211', 'hi<@UBOTID>there', 'hi<@UBOTID>there'],
    ['R212', 'fix <@UBOTID>\nnext', 'fix <@UBOTID>\nnext'],
  ])('%s removes only the leading bot mention from %j', (_row, text, expected) => {
    expect(
      normalizeSlackEventMessage(slackPayload('message', 'C123', text), OWN_BOT)
    ).toMatchObject({
      content: expected,
    })
  })

  it('R201 gives no command for a post whose text is only the bot mention', () => {
    expect(
      normalizeSlackEventMessage(slackPayload('app_mention', 'C123', '<@UBOTID>'), OWN_BOT)
    ).toBeNull()
    expect(
      normalizeSlackEventMessage(slackPayload('message', 'C123', '<@UBOTID>'), OWN_BOT)
    ).toBeNull()
    // The same payload with text after the mention still produces a command.
    expect(
      normalizeSlackEventMessage(slackPayload('message', 'C123', '<@UBOTID> hello'), OWN_BOT)
    ).toMatchObject({ content: 'hello' })
  })

  it('R213 leaves a 1:1 DM message to the plain trim', () => {
    expect(
      normalizeSlackEventMessage(slackPayload('message', 'D123', '  a  b '), {
        botUserId: 'UBOTID',
      })
    ).toMatchObject({
      content: 'a  b',
    })
  })

  it('S203 strips a mention before a 200_000-blank run in linear time and keeps the run', () => {
    const text = '<@UBOTID> a' + ' '.repeat(200_000) + 'b'
    const started = performance.now()
    const message = normalizeSlackEventMessage(slackPayload('message', 'C123', text), OWN_BOT)
    const elapsedMs = performance.now() - started
    // Measured figure for the evidence log (G2-X200-cost records both variants).
    console.info(`S203 elapsed ${elapsedMs.toFixed(1)} ms`)
    expect(message?.content).toEqual('a' + ' '.repeat(200_000) + 'b')
    expect(message?.content).toHaveLength(200_002)
    expect(elapsedMs).toBeLessThan(1000)
  })
})

describe('Slack file names', () => {
  // A file object with the recorded file_share key set; only id, name and title vary.
  function slackFile(id: string, name: string, title: string): Record<string, unknown> {
    return {
      created: 1710000000,
      display_as_bot: false,
      edit_link: `https://fixture-workspace.slack.com/files/U123/${id}/file/edit`,
      editable: true,
      external_type: '',
      file_access: 'visible',
      filetype: 'text',
      has_rich_preview: false,
      id,
      is_external: false,
      is_modified_by_ai: false,
      is_public: false,
      lines: 1,
      lines_more: 0,
      mimetype: 'text/plain',
      mode: 'snippet',
      name,
      permalink: `https://fixture-workspace.slack.com/files/U123/${id}/file`,
      permalink_public: `https://slack-files.com/T123-${id}-fixture`,
      pretty_type: 'Plain Text',
      preview: 'fixture text',
      preview_highlight: '<div>fixture text</div>',
      preview_is_truncated: false,
      public_url_shared: false,
      size: 12,
      skipped_shares: true,
      timestamp: 1710000000,
      title,
      url_private: `https://files.slack.com/files-pri/T123-${id}/file`,
      url_private_download: `https://files.slack.com/files-pri/T123-${id}/download/file`,
      user: 'U123',
      user_team: 'T123',
      username: '',
    }
  }

  it('a Slack file takes its trimmed name, else its trimmed title', () => {
    const command = normalizeSlackEventMessage(
      {
        type: 'event_callback',
        team_id: 'T123',
        event_id: 'Ev0FILENAMES01',
        event: {
          type: 'message',
          subtype: 'file_share',
          user: 'U123',
          channel: 'D123',
          channel_type: 'im',
          text: '',
          ts: '1710000980.000001',
          event_ts: '1710000980.000001',
          client_msg_id: '00000000-0000-4000-8000-0000000000c1',
          files: [
            slackFile('F0FIXTURE11', '   ', ' Report Q3 '),
            slackFile('F0FIXTURE12', ' a.txt ', 'A text file'),
            slackFile('F0FIXTURE13', '  ', '  '),
          ],
        },
      },
      { botUserId: 'UBOTID' }
    )
    // Same values as the Channel Reader's former file extractor gave for these files.
    expect(command?.attachments?.map(item => [item.providerAttachmentId, item.filename])).toEqual([
      ['F0FIXTURE11', 'Report Q3'],
      ['F0FIXTURE12', 'a.txt'],
      ['F0FIXTURE13', null],
    ])
  })
})

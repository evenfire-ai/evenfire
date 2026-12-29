import { describe, expect, it } from 'vitest'
import { SLACK_SECTION_TEXT_LIMIT } from '../channels/slackText'
import type {
  ApprovalRequestedNotificationDelivery,
  NotificationDelivery,
  PluginWorkloadSdkNotificationDelivery,
  WorkflowRunCompletedNotificationDelivery,
} from '../notificationDeliveryClient'
import { type SlackContextRawMessage, type SlackContextSendersAnswer } from '../slackContextRead'
import type { SlackBlock } from '../types'
import { formatNotificationDelivery } from '../workflowApprovalNotificationFormatter'
import { buildUnnamedSlackContext } from './fixtures/unnamedContextRead'

// S26 (X15): every Slack post the notification formatter builds carries one
// section block whose block_id is `evenfire_notice:<kind>`, so a later context
// read labels it a notice of that kind. Telegram and Teams get no Slack blocks.

const APPROVAL_REQUEST_ID = '11111111-2222-4333-8444-555555555555'
const WORKFLOW_RUN_ID = '66666666-7777-4888-9999-aaaaaaaaaaaa'

function approvalDelivery(
  overrides: Partial<ApprovalRequestedNotificationDelivery> = {},
  payload: Partial<ApprovalRequestedNotificationDelivery['payload']> = {}
): ApprovalRequestedNotificationDelivery {
  return {
    id: 'nd-approval',
    eventType: 'approval.requested',
    attempts: 1,
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'D123',
    payload: {
      approvalRequestId: APPROVAL_REQUEST_ID,
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'due-diligence',
      title: 'Approve',
      body: 'Approve the run',
      ...payload,
    },
    ...overrides,
  }
}

function completedDelivery(
  overrides: Partial<WorkflowRunCompletedNotificationDelivery> = {},
  payload: Partial<WorkflowRunCompletedNotificationDelivery['payload']> = {}
): WorkflowRunCompletedNotificationDelivery {
  return {
    id: 'nd-completed',
    eventType: 'workflow.run.completed',
    attempts: 1,
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'U123',
    payload: {
      workflowRunId: WORKFLOW_RUN_ID,
      approvalRequestId: APPROVAL_REQUEST_ID,
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'due-diligence',
      phase: 'Succeeded',
      providerMedium: 'slack',
      providerChannelId: 'U123',
      hasDownloadableItems: true,
      ...payload,
    },
    ...overrides,
  }
}

function pluginDelivery(
  overrides: Partial<PluginWorkloadSdkNotificationDelivery> = {},
  payload: Partial<PluginWorkloadSdkNotificationDelivery['payload']> = {}
): PluginWorkloadSdkNotificationDelivery {
  return {
    id: 'nd-plugin',
    eventType: 'plugin_workload_sdk.notification',
    attempts: 1,
    medium: 'slack',
    providerUserId: 'U123',
    providerWorkspaceId: 'T123',
    providerChannelId: 'C123',
    payload: {
      notificationId: 'not-1',
      origin: 'plugin_workload_sdk',
      recipeNamespace: 'sandbox-recipes',
      recipeName: 'sdk-recipe',
      callerRef: 'api',
      eventType: 'lead.followup.due',
      title: 'Follow up',
      body: 'Lead is due today',
      ...payload,
    },
    ...overrides,
  }
}

function sections(blocks: SlackBlock[] | undefined) {
  return (blocks ?? []).filter(
    (block): block is Extract<SlackBlock, { type: 'section' }> => block.type === 'section'
  )
}

describe('formatNotificationDelivery Slack notice marker (S26, X15)', () => {
  it.each<{
    name: string
    delivery: NotificationDelivery
    kind: string
    blockTypes: string[]
    // Only a plugin notification's text, written by a plugin author, is sent
    // with `verbatim: true` (J-M1); the other kinds keep the merge-base text object.
    verbatim: boolean
  }>([
    {
      name: 'approval request with approve and deny buttons',
      delivery: approvalDelivery(),
      kind: 'approval_requested',
      blockTypes: ['section', 'actions'],
      verbatim: false,
    },
    {
      name: 'approval request whose actions are not decisions',
      delivery: approvalDelivery({}, { actions: [{ id: 'open:report', label: 'Open' }] }),
      kind: 'approval_requested',
      blockTypes: ['section'],
      verbatim: false,
    },
    {
      name: 'completion in a DM with a download',
      delivery: completedDelivery(),
      kind: 'workflow_run_completed',
      blockTypes: ['section', 'actions'],
      verbatim: false,
    },
    {
      name: 'completion in a DM without downloadable items',
      delivery: completedDelivery({}, { hasDownloadableItems: false }),
      kind: 'workflow_run_completed',
      blockTypes: ['section'],
      verbatim: false,
    },
    {
      name: 'failed completion in a DM',
      delivery: completedDelivery({}, { phase: 'Failed' }),
      kind: 'workflow_run_completed',
      blockTypes: ['section'],
      verbatim: false,
    },
    {
      name: 'completion whose run id is not a UUID',
      delivery: completedDelivery({}, { workflowRunId: 'not-a-uuid' }),
      kind: 'workflow_run_completed',
      blockTypes: ['section'],
      verbatim: false,
    },
    {
      name: 'completion in a shared channel that mentions the user',
      delivery: completedDelivery({ providerChannelId: 'C123' }, { providerChannelId: 'C123' }),
      kind: 'workflow_run_completed',
      blockTypes: ['section', 'actions'],
      verbatim: false,
    },
    {
      name: 'completion in a shared channel whose user id is not a Slack member id',
      delivery: completedDelivery(
        { providerUserId: 'not-a-member', providerChannelId: 'C123' },
        { providerChannelId: 'C123' }
      ),
      kind: 'workflow_run_completed',
      blockTypes: ['section', 'actions'],
      verbatim: false,
    },
    {
      name: 'plugin notification',
      delivery: pluginDelivery(),
      kind: 'plugin_notification',
      blockTypes: ['section'],
      verbatim: true,
    },
  ])('marks the first section of a Slack $name', ({ delivery, kind, blockTypes, verbatim }) => {
    const formatted = formatNotificationDelivery(delivery, {
      communicationChannelRef: 'channels/slack',
    })
    const blocks = formatted.sendOptions?.slackBlocks
    expect(blocks?.map(block => block.type)).toEqual(blockTypes)
    expect(blocks?.[0]).toEqual({
      type: 'section',
      block_id: `evenfire_notice:${kind}`,
      text: { type: 'mrkdwn', text: formatted.content, ...(verbatim ? { verbatim: true } : {}) },
    })
    // Exactly one marker per post.
    expect(blocks?.filter(block => block.block_id?.startsWith('evenfire_notice:'))).toHaveLength(1)
  })

  it('shows a plugin notification longer than one section over several, marking only the first', () => {
    // Escaping makes the Slack text longer than what the plugin wrote; one
    // section holds at most SLACK_SECTION_TEXT_LIMIT characters.
    const body = Array.from({ length: 160 }, (_, index) => `line ${index} & <b>`).join('\n')
    const formatted = formatNotificationDelivery(pluginDelivery({}, { body }))
    const blocks = sections(formatted.sendOptions?.slackBlocks)

    expect(formatted.content.length).toBeGreaterThan(SLACK_SECTION_TEXT_LIMIT)
    expect(blocks.length).toBeGreaterThan(1)
    expect(blocks.map(block => block.text.text).join('')).toBe(formatted.content)
    for (const block of blocks) {
      expect(block.text.text.length).toBeLessThanOrEqual(SLACK_SECTION_TEXT_LIMIT)
    }
    expect(blocks[0]?.block_id).toBe('evenfire_notice:plugin_notification')
    expect(blocks.slice(1).every(block => block.block_id === undefined)).toBe(true)
  })

  it('never cuts an entity or a surrogate pair when a plugin notification has no line break', () => {
    // 2999 characters, then `&amp;` across the limit: the cut moves to the `&`.
    const entityBody = 'a'.repeat(SLACK_SECTION_TEXT_LIMIT - 1 - 'Follow up\n'.length) + '&' + 'b'
    const entityBlocks = sections(
      formatNotificationDelivery(pluginDelivery({}, { body: entityBody })).sendOptions?.slackBlocks
    )
    expect(entityBlocks.map(block => block.text.text.length)).toEqual([
      SLACK_SECTION_TEXT_LIMIT - 1,
      '&amp;b'.length,
    ])
    expect(entityBlocks[1]?.text.text).toBe('&amp;b')

    // An emoji whose two halves straddle the limit stays whole.
    const emojiBody = 'a'.repeat(SLACK_SECTION_TEXT_LIMIT - 1 - 'Follow up\n'.length) + '😀' + 'b'
    const emojiBlocks = sections(
      formatNotificationDelivery(pluginDelivery({}, { body: emojiBody })).sendOptions?.slackBlocks
    )
    expect(emojiBlocks.map(block => block.text.text.length)).toEqual([
      SLACK_SECTION_TEXT_LIMIT - 1,
      '😀b'.length,
    ])
    expect(emojiBlocks[1]?.text.text).toBe('😀b')
  })

  // B-05: a piece whose only `&` before the limit is its first unit, with the
  // first `;` after it beyond the limit, used to give a cut of 0, and the split
  // loop never ended. Production cannot build these texts: a completion text is
  // built from a recipe name, which is a Kubernetes DNS name (no `&`, far under
  // SLACK_SECTION_TEXT_LIMIT characters). They are built here to pin that the
  // split always ends and splits no surrogate pair.
  it.each<{ name: string; recipeName: string; sectionCount: number }>([
    {
      // Piece 1 is cut at the `&`; piece 2 starts with it.
      name: 'an `&` at the start of piece 2',
      recipeName: 'x'.repeat(2000) + '&' + 'y'.repeat(4000) + ';',
      sectionCount: 3,
    },
    {
      // Piece 2 starts with the `&` and holds an emoji across the limit.
      name: 'an emoji across the limit of piece 2',
      recipeName: 'x'.repeat(2000) + '&' + 'y'.repeat(2998) + '😀' + 'y'.repeat(1000) + ';',
      sectionCount: 3,
    },
    {
      // Piece 2 starts with a lone high surrogate, then the `&`.
      name: 'a lone surrogate before the `&`',
      recipeName: 'x'.repeat(2000) + '\uD83D&' + 'y'.repeat(4000) + ';',
      sectionCount: 3,
    },
  ])(
    'splits a completion text with $name into non-empty sections (B-05)',
    ({ recipeName, sectionCount }) => {
      const formatted = formatNotificationDelivery(
        completedDelivery({}, { recipeName, hasDownloadableItems: false })
      )
      const blocks = sections(formatted.sendOptions?.slackBlocks)

      expect(formatted.content.length).toBeGreaterThan(SLACK_SECTION_TEXT_LIMIT)
      expect(blocks).toHaveLength(sectionCount)
      expect(blocks.map(block => block.text.text).join('')).toBe(formatted.content)
      for (const block of blocks) {
        expect(block.text.text.length).toBeGreaterThan(0)
        expect(block.text.text.length).toBeLessThanOrEqual(SLACK_SECTION_TEXT_LIMIT)
      }
      // No section but the last ends with a high surrogate whose low half
      // starts the next section.
      for (const block of blocks.slice(0, -1)) {
        const last = block.text.text.charCodeAt(block.text.text.length - 1)
        expect(last >= 0xd800 && last <= 0xdbff).toBe(false)
      }
      expect(blocks[0]?.block_id).toBe('evenfire_notice:workflow_run_completed')
      expect(blocks.slice(1).every(block => block.block_id === undefined)).toBe(true)
    }
  )

  it.each<{ name: string; delivery: NotificationDelivery }>([
    { name: 'Telegram approval request', delivery: approvalDelivery({ medium: 'telegram' }) },
    {
      name: 'Teams approval request',
      delivery: approvalDelivery({ medium: 'teams' }),
    },
    {
      name: 'Telegram completion',
      delivery: completedDelivery({ medium: 'telegram' }, { providerMedium: 'telegram' }),
    },
    {
      name: 'Teams completion',
      delivery: completedDelivery({ medium: 'teams' }, { providerMedium: 'teams' }),
    },
    { name: 'Telegram plugin notification', delivery: pluginDelivery({ medium: 'telegram' }) },
    { name: 'Teams plugin notification', delivery: pluginDelivery({ medium: 'teams' }) },
  ])('gives a $name no Slack blocks', ({ delivery }) => {
    const formatted = formatNotificationDelivery(delivery)
    // Liveness: the formatter built the post for this medium.
    expect(formatted.content.length).toBeGreaterThan(0)
    expect(formatted.sendOptions?.slackBlocks).toBeUndefined()
  })
})

// Z-L7: the marker the formatter writes is the marker the context read
// recognises. Each Slack post is read back as Slack returns it (`ts`, `user`,
// `text`, `blocks`) and classified by buildSlackChannelContext.
describe('Slack notice marker round trip through the context read (Z-L7)', () => {
  const THIS_BOT = 'UBOT00001'
  const MEMBER = 'UMEMBER01'
  const answer: SlackContextSendersAnswer = {
    members: [MEMBER],
    thisBot: THIS_BOT,
    evenfireBots: [],
    readableExternalBots: [],
  }

  function postedAs(user: string, delivery: NotificationDelivery): SlackContextRawMessage {
    const formatted = formatNotificationDelivery(delivery, {
      communicationChannelRef: 'channels/slack',
    })
    return {
      ts: '1700000000.000100',
      user,
      text: formatted.content,
      blocks: formatted.sendOptions?.slackBlocks,
    }
  }

  it.each<{ name: string; delivery: NotificationDelivery; noticeKind: string }>([
    { name: 'approval request', delivery: approvalDelivery(), noticeKind: 'approval_requested' },
    { name: 'completion', delivery: completedDelivery(), noticeKind: 'workflow_run_completed' },
    {
      name: 'plugin notification',
      delivery: pluginDelivery(),
      noticeKind: 'plugin_notification',
    },
  ])('reads a Slack $name posted by this bot as an Evenfire notice', ({ delivery, noticeKind }) => {
    const message = postedAs(THIS_BOT, delivery)
    // Liveness: the formatter built marked blocks for this post.
    expect(Array.isArray(message.blocks)).toBe(true)

    const context = buildUnnamedSlackContext(
      'channel',
      { root: null, messages: [message], omittedEarlier: 0 },
      answer,
      new Set()
    )
    expect(context.messages).toEqual([
      {
        ts: message.ts,
        author: 'evenfire_notice',
        authorId: THIS_BOT,
        authorName: 'unnamed account',
        text: message.text,
        noticeKind,
      },
    ])

    // The same post from a member is read as the member's message, unlabelled.
    const fromMember = buildUnnamedSlackContext(
      'channel',
      { root: null, messages: [postedAs(MEMBER, delivery)], omittedEarlier: 0 },
      answer,
      new Set()
    )
    expect(fromMember.messages).toEqual([
      {
        ts: message.ts,
        author: 'member',
        authorId: MEMBER,
        authorName: 'unnamed account',
        text: message.text,
      },
    ])
  })
})

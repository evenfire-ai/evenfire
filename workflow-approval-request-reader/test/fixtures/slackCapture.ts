// Slack Events API deliveries shaped like a capture from real Slack: two of our apps
// (A and B) in one private channel, one human. The envelopes keep the fields the
// reader reads, with every id made generic. What the capture showed and these
// builders keep:
// - one human message reaches every app in the channel as a `message` event, and the
//   mentioned app also gets an `app_mention`; every copy carries the same `ts` and
//   `client_msg_id`, while each delivery has its own envelope `event_id`;
// - a mention is written `<@USERID>`, where the id is the bot user id `auth.test`
//   returns for that app's token.

export const SLACK_TEAM_ID = 'T123'
export const SLACK_CHANNEL_ID = 'C123'
export const SLACK_DM_CHANNEL_ID = 'D123'
export const HUMAN_USER_ID = 'U123'
export const OTHER_HUMAN_USER_ID = 'U456'
export const BOT_A_USER_ID = 'UBOTA'
export const BOT_B_USER_ID = 'UBOTB'

export type SlackEventType = 'message' | 'app_mention'

export function mention(userId: string): string {
  return `<@${userId}>`
}

let deliverySequence = 0

/** One Slack delivery of a human message, as one app receives it. */
export function slackHumanEvent(params: {
  eventType: SlackEventType
  text: string
  /** The message's `ts`; also its `client_msg_id` seed, shared by every copy. */
  ts: string
  channel?: string
  user?: string
  threadTs?: string
}): Record<string, unknown> {
  deliverySequence += 1
  const channel = params.channel ?? SLACK_CHANNEL_ID
  return {
    type: 'event_callback',
    team_id: SLACK_TEAM_ID,
    event_id: `Ev${String(deliverySequence).padStart(6, '0')}`,
    event_time: Math.floor(Number(params.ts)),
    event: {
      type: params.eventType,
      user: params.user ?? HUMAN_USER_ID,
      ts: params.ts,
      client_msg_id: `00000000-0000-4000-8000-${params.ts.replace('.', '').padStart(12, '0').slice(-12)}`,
      text: params.text,
      team: SLACK_TEAM_ID,
      channel,
      event_ts: params.ts,
      channel_type: channel.startsWith('D') ? 'im' : 'group',
      ...(params.threadTs ? { thread_ts: params.threadTs } : {}),
    },
  }
}

/** The bot's own post, which Slack sends back to every app with `bot_id` and no subtype. */
export function slackBotPostEvent(params: { ts: string; botUserId: string }): Record<string, unknown> {
  deliverySequence += 1
  return {
    type: 'event_callback',
    team_id: SLACK_TEAM_ID,
    event_id: `Ev${String(deliverySequence).padStart(6, '0')}`,
    event: {
      type: 'message',
      bot_id: 'B123',
      user: params.botUserId,
      team: SLACK_TEAM_ID,
      channel: SLACK_CHANNEL_ID,
      text: 'Workflow finished.',
      ts: params.ts,
      event_ts: params.ts,
      channel_type: 'group',
    },
  }
}

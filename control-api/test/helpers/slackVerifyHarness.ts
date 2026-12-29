import { createHmac, randomUUID } from 'node:crypto'
import request from 'supertest'
import type { createApp } from '../../src/app.js'
import { encodeSlackTargetId } from '../../src/utils/slackTargetId.js'
import type { MockGateway } from '../mockGateway.js'
import type { FakeSlackWebApi } from './fakeSlackWebApi.js'

// Slack apps in a MockGateway and signed calls to the reader's verify route,
// for the thread participation tests. Every id is synthetic.

export const READER_TOKEN = 'dev-wa-reader-token'
export const WORKSPACE_ID = 'T0FIXTURE1'
export const BOT_A = 'U0BOTA00001'
export const BOT_B = 'U0BOTB00002'
export const PERSON = 'U0PERSON001'
export const OTHER_PERSON = 'U0PERSON002'
export const CHANNEL = 'C0CHANNEL01'
export const DM_CHANNEL = 'D0DIRECT001'
const NAMESPACE = 'channels'

export type SlackApp = {
  name: string
  token: string
  signingSecret: string
  botUserId: string
  targetId: string
  ref: string
}

function b64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

export type SlackAppSettings = {
  replyInThreads?: boolean
  replyOnlyWhenMentioned?: boolean
}

/**
 * Seeds one Slack channel (its credentials Secret and its CR) whose bot is
 * `botUserId`, and tells the fake Slack which bot its token belongs to.
 */
export async function seedSlackApp(
  gateway: MockGateway,
  fake: FakeSlackWebApi,
  name: string,
  botUserId: string,
  settings: SlackAppSettings = { replyInThreads: true, replyOnlyWhenMentioned: true }
): Promise<SlackApp> {
  const token = `xoxb-fixture-${randomUUID()}`
  const signingSecret = `fixture-signing-${randomUUID()}`
  gateway.seedSecret(`${name}-credentials`, NAMESPACE, {
    data: { 'slack-bot-token': b64(token), 'slack-signing-secret': b64(signingSecret) },
  })
  await gateway.createResource(
    'communicationchannels',
    {
      metadata: { name },
      spec: {
        credentialsSecretRef: { name: `${name}-credentials` },
        hostRef: `host-${name}`,
        slackSettings: { workspaceId: WORKSPACE_ID, ...settings },
      },
    },
    NAMESPACE
  )
  fake.botIdentity(token, WORKSPACE_ID, botUserId)
  return {
    name,
    token,
    signingSecret,
    botUserId,
    targetId: encodeSlackTargetId(NAMESPACE, name),
    ref: `${NAMESPACE}/${name}`,
  }
}

export type VerifyOptions = {
  /** Omitted when `undefined`; any other value is sent as is. */
  opensThread?: unknown
  botIdentity?: 'required' | 'not_required'
}

/** One signed call to the verify route of `slackApp`, as the reader makes it. */
export function verifySlackEvent(
  app: ReturnType<typeof createApp>,
  slackApp: SlackApp,
  payload: unknown,
  options: VerifyOptions = {}
) {
  const rawBody = Buffer.from(JSON.stringify(payload))
  const timestamp = `${Math.floor(Date.now() / 1000)}`
  const signature = `v0=${createHmac('sha256', slackApp.signingSecret)
    .update(`v0:${timestamp}:${rawBody.toString('utf8')}`)
    .digest('hex')}`
  return request(app)
    .post(
      `/api/v1/internal/workflow-approval-reader/slack-targets/${encodeURIComponent(
        slackApp.targetId
      )}/verify-signature`
    )
    .set('authorization', `Bearer ${READER_TOKEN}`)
    .set('x-service-token', 'workflow-approval-reader')
    .send({
      rawBodyBase64: rawBody.toString('base64'),
      signature,
      timestamp,
      botIdentity: options.botIdentity ?? 'required',
      ...(options.opensThread === undefined ? {} : { opensThread: options.opensThread }),
    })
}

/** The answer of the verify route for `slackApp`, without the participation fields. */
export function verifiedBody(slackApp: SlackApp, settings: SlackAppSettings = {}) {
  return {
    ok: true,
    hostRef: `host-${slackApp.name}`,
    communicationChannelRef: slackApp.ref,
    providerWorkspaceId: WORKSPACE_ID,
    replyOnlyWhenMentioned: settings.replyOnlyWhenMentioned ?? true,
    replyInThreads: settings.replyInThreads ?? true,
    channelName: slackApp.name,
    channelNamespace: NAMESPACE,
  }
}

let tsCounter = 0

/** A fresh Slack message timestamp. */
export function nextTs(): string {
  tsCounter += 1
  return `1765800000.${String(tsCounter).padStart(6, '0')}`
}

export type MessageFields = {
  ts: string
  threadTs?: string
  text: string
  user?: string
  channel?: string
  parentUserId?: string
  rootUser?: string
  subtype?: string
  botId?: string
  files?: unknown[]
  eventType?: 'message' | 'app_mention'
}

function messageObject(fields: MessageFields): Record<string, unknown> {
  return {
    ...(fields.subtype ? { subtype: fields.subtype } : {}),
    ts: fields.ts,
    ...(fields.threadTs ? { thread_ts: fields.threadTs } : {}),
    text: fields.text,
    ...(fields.botId ? { bot_id: fields.botId } : {}),
    ...(fields.user === '' ? {} : { user: fields.user ?? PERSON }),
    ...(fields.parentUserId ? { parent_user_id: fields.parentUserId } : {}),
    ...(fields.rootUser ? { root: { user: fields.rootUser, ts: fields.threadTs } } : {}),
    ...(fields.files ? { files: fields.files } : {}),
  }
}

/** An `event_callback` carrying a message or an `app_mention`. */
export function slackMessage(fields: MessageFields) {
  return {
    type: 'event_callback',
    team_id: WORKSPACE_ID,
    event: {
      type: fields.eventType ?? 'message',
      channel: fields.channel ?? CHANNEL,
      ...messageObject(fields),
    },
  }
}

/** An `event_callback` carrying a `message_changed` edit of `fields`. */
export function slackEdit(fields: MessageFields & { previousText: string }) {
  return {
    type: 'event_callback',
    team_id: WORKSPACE_ID,
    event: {
      type: 'message',
      subtype: 'message_changed',
      channel: fields.channel ?? CHANNEL,
      ts: nextTs(),
      message: {
        ...messageObject(fields),
        edited: { user: fields.user ?? PERSON, ts: nextTs() },
      },
      previous_message: { ...messageObject(fields), text: fields.previousText },
    },
  }
}

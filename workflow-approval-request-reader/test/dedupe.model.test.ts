// Model-based test of provider event dedupe across channels. fast-check drives sequences
// of Slack and Teams deliveries to two Slack targets and a Teams pair; every Slack target
// and the first Teams target are also reachable through a second target id of the same
// channel (an alias URL). Its scheduler
// decides the order in which the control-api signature checks answer, which is the gap
// between a delivery's arrival and its dedupe mark. Every request runs through the real
// reader server and the real control-api and channel-reader clients; only the two HTTP
// peers are fakes, plus the Teams token check, which would otherwise fetch Microsoft's
// signing keys. The invariants are checked at rest against a reference model written
// from the gate and command definitions, not from the reader's code.
import fc from 'fast-check'
import { readFileSync } from 'node:fs'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { SLACK_ACK_BUDGET_MS, SLACK_LAST_RETRY_NUM, type ReaderConfig } from '../src/config.js'
import {
  BOT_A_USER_ID,
  BOT_B_USER_ID,
  HUMAN_USER_ID,
  OTHER_HUMAN_USER_ID,
  SLACK_CHANNEL_ID,
  SLACK_DM_CHANNEL_ID,
  SLACK_TEAM_ID,
  type SlackEventType,
  mention,
  slackBotPostEvent,
  slackHumanEvent,
} from './fixtures/slackCapture.js'
import {
  type FakeChannelReader,
  type FakeControlApi,
  type FakeSlackTarget,
  type FakeTeamsTarget,
  startFakeChannelReader,
  startFakeControlApi,
} from './helpers/fakeBoundaries.js'

vi.mock('../src/teamsAuth.js', () => ({
  verifyTeamsAuthorization: vi.fn().mockResolvedValue({ ok: true }),
}))

type BotKey = 'A' | 'B'

function slackTarget(bot: BotKey, replyOnlyWhenMentioned: boolean): FakeSlackTarget {
  const suffix = `${bot.toLowerCase()}-${replyOnlyWhenMentioned ? 'gated' : 'open'}`
  return {
    targetId: `slack:model-${suffix}`,
    hostRef: `host-model-${suffix}`,
    namespace: 'channels',
    name: `slack-model-${suffix}`,
    botUserId: bot === 'A' ? BOT_A_USER_ID : BOT_B_USER_ID,
    providerWorkspaceId: SLACK_TEAM_ID,
    replyOnlyWhenMentioned,
  }
}

const SLACK_TARGETS = {
  A: { gated: slackTarget('A', true), open: slackTarget('A', false) },
  B: { gated: slackTarget('B', true), open: slackTarget('B', false) },
}

/**
 * A second target id for a target's channel: control-api resolves it to the same
 * channel ref, so it is another URL spelling of the same channel.
 */
function aliasOf<T extends { targetId: string }>(target: T): T {
  return { ...target, targetId: `${target.targetId}-alias` }
}

const SLACK_ALIASES = new Map(
  [SLACK_TARGETS.A.gated, SLACK_TARGETS.A.open, SLACK_TARGETS.B.gated, SLACK_TARGETS.B.open].map(
    target => [target.targetId, aliasOf(target)]
  )
)
/** The other URL of a delivery's channel: the alias of a target, the target of an alias. */
const SLACK_OTHER_URL = new Map<string, FakeSlackTarget>(
  [SLACK_TARGETS.A.gated, SLACK_TARGETS.A.open, SLACK_TARGETS.B.gated, SLACK_TARGETS.B.open].flatMap(
    target => {
      const alias = SLACK_ALIASES.get(target.targetId)!
      return [
        [target.targetId, alias],
        [alias.targetId, target],
      ] as Array<[string, FakeSlackTarget]>
    }
  )
)

const TEAMS_TARGETS: FakeTeamsTarget[] = [
  {
    targetId: 'teams:model-one',
    hostRef: 'host-model-teams-one',
    namespace: 'channels',
    name: 'teams-model-one',
    providerWorkspaceId: 'tenant-1',
    replyOnlyWhenMentioned: true,
    appId: 'teams-app-model-one',
  },
  {
    targetId: 'teams:model-two',
    hostRef: 'host-model-teams-two',
    namespace: 'channels',
    name: 'teams-model-two',
    providerWorkspaceId: 'tenant-1',
    replyOnlyWhenMentioned: true,
    appId: 'teams-app-model-two',
  },
]
const TEAMS_CONVERSATION_ID = '19:model-channel@thread.tacv2'
/** The Teams targets a delivery can name: the two targets and an alias of the first. */
const TEAMS_DELIVERY_TARGETS: FakeTeamsTarget[] = [...TEAMS_TARGETS, aliasOf(TEAMS_TARGETS[0]!)]

/** The channel ref control-api resolves for a target: one per channel, whatever the URL. */
function channelRef(target: { namespace: string; name: string }): string {
  return `${target.namespace}/${target.name}`
}

// ---------------------------------------------------------------------------
// Reference model, from the definitions: the own mention is `<@botUserId>`; the command
// text is the event text with every own mention removed, whitespace collapsed, trimmed;
// the commands are six literals plus `/approve|/deny <workflow>` (or `\`) where the
// workflow name is neither `always` nor a UUID.
// ---------------------------------------------------------------------------

const COMMAND_LITERALS = new Set([
  '/approve',
  '/approve always',
  '/deny',
  '\\approve',
  '\\approve always',
  '\\deny',
])
const WORKFLOW_NAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function modelCommandText(text: string, botUserId: string): string {
  return text.split(mention(botUserId)).join(' ').replace(/\s+/g, ' ').trim()
}

function modelIsCommand(text: string, botUserId: string): boolean {
  const commandText = modelCommandText(text, botUserId).toLowerCase()
  if (COMMAND_LITERALS.has(commandText)) return true
  const words = commandText.split(' ')
  if (words.length !== 2) return false
  const [verb, name] = words as [string, string]
  if (!['/approve', '/deny', '\\approve', '\\deny'].includes(verb)) return false
  return WORKFLOW_NAME.test(name) && name !== 'always' && !UUID.test(name)
}

function modelLeadsWithOwnMention(text: string, botUserId: string): boolean {
  const own = mention(botUserId)
  return text.startsWith(own) && (text.length === own.length || /\s/.test(text[own.length]!))
}

type SlackMessageSpec = { text: string; dm: boolean }
type SlackMessage = SlackMessageSpec & { ts: string; channel: string }

type SlackDelivery = {
  target: FakeSlackTarget
  eventType: SlackEventType
  payload: Record<string, unknown>
  /** Absent for a bot's own post. */
  message?: SlackMessage
  /** Delivered with `x-slack-retry-num: 1`. */
  retry: boolean
}

function modelPassesGate(delivery: SlackDelivery): boolean {
  const { target, eventType, message } = delivery
  if (!message) return false
  if (modelIsCommand(message.text, target.botUserId)) return true
  if (!target.replyOnlyWhenMentioned) return eventType === 'message'
  if (message.dm) return true
  // Outside a DM an app_mention counts only when its text mentions this target's bot.
  if (eventType === 'app_mention') return message.text.includes(mention(target.botUserId))
  return modelLeadsWithOwnMention(message.text, target.botUserId)
}

function modelContent(delivery: SlackDelivery): string {
  const { target, eventType } = delivery
  const message = delivery.message!
  const own = mention(target.botUserId)
  if (modelIsCommand(message.text, target.botUserId)) {
    return modelCommandText(message.text, target.botUserId)
  }
  const stripsLeadingMention =
    eventType === 'app_mention' ||
    (target.replyOnlyWhenMentioned &&
      !message.dm &&
      modelLeadsWithOwnMention(message.text, target.botUserId))
  if (stripsLeadingMention && message.text.startsWith(own)) {
    return message.text.slice(own.length).trim()
  }
  return message.text.trim()
}

/** The envelope id Slack gives each delivery; a Slack retry repeats it. */
function modelEnvelopeId(delivery: SlackDelivery): string {
  return String(delivery.payload.event_id)
}

/**
 * The hand-offs one (channel, event) key may produce, from PR01 X3: the first delivery
 * the reader decides owns the key and is handed off; a later Slack retry of the owner's
 * envelope is handed off again; every other delivery is ignored. The order of the
 * decisions is the scheduler's, so the owner is any admitted delivery. Returns whether
 * some owner explains `total` hand-offs of which `firstDeliveries` carry retry number 0.
 */
function modelKeyHandoffsPossible(
  admitted: SlackDelivery[],
  total: number,
  firstDeliveries: number
): boolean {
  return admitted.some(owner => {
    const forwarded = admitted.filter(
      delivery =>
        delivery !== owner &&
        delivery.retry &&
        modelEnvelopeId(delivery) === modelEnvelopeId(owner)
    ).length
    return total === 1 + forwarded && firstDeliveries === (owner.retry ? 0 : 1)
  })
}

/** The provider event id as before this change: workspace, channel and Slack's message id. */
function modelProviderEventId(delivery: SlackDelivery): string {
  const event = delivery.payload.event as { channel: string; client_msg_id: string }
  return `slack:${SLACK_TEAM_ID}:${event.channel}:${event.client_msg_id}`
}

// ---------------------------------------------------------------------------
// Generated inputs
// ---------------------------------------------------------------------------

const COMMANDS = [
  '/approve',
  '/approve always',
  '/deny',
  '\\approve',
  '\\approve always',
  '\\deny',
  '/approve nightly-build',
  '\\deny release.v2',
  // Not commands: channel-reader would not act on them either.
  '/deny always',
  '/approve 123e4567-e89b-42d3-a456-426614174000',
]
const BOT_IDS = [BOT_A_USER_ID, BOT_B_USER_ID]
const SPACING = [' ', '   ', ' \t ']

const mentionedCommandArb = fc
  .record({
    bot: fc.constantFrom(...BOT_IDS),
    command: fc.constantFrom(...COMMANDS),
    position: fc.constantFrom('leading', 'trailing', 'between'),
    gap: fc.constantFrom(...SPACING),
  })
  .map(({ bot, command, position, gap }) => {
    const own = mention(bot)
    if (position === 'leading') return `${own}${gap}${command}`
    if (position === 'trailing') return `${command}${gap}${own}`
    const [verb, ...rest] = command.split(' ')
    return rest.length === 0 ? `${own}${gap}${verb}` : `${verb}${gap}${own}${gap}${rest.join(' ')}`
  })

const textArb = fc.oneof(
  fc.constant('status of the nightly build please'),
  fc.constantFrom(...BOT_IDS).map(bot => `${mention(bot)} status please`),
  fc.constantFrom(...BOT_IDS).map(bot => `${mention(OTHER_HUMAN_USER_ID)} ${mention(bot)} hi`),
  fc.constant(`${mention('UBOTZ')} hi`),
  fc.constantFrom(...COMMANDS),
  mentionedCommandArb,
  fc.constantFrom(...COMMANDS).map(
    command => `${mention(BOT_A_USER_ID)} ${mention(BOT_B_USER_ID)} ${command}`
  )
)

const messageSpecArb: fc.Arbitrary<SlackMessageSpec> = fc.record({
  text: textArb,
  dm: fc.oneof(
    { weight: 4, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) }
  ),
})

type Model = {
  slackTargets: Record<BotKey, FakeSlackTarget>
  messages: SlackMessage[]
  slackDeliveries: SlackDelivery[]
  teamsDeliveries: Array<{ target: FakeTeamsTarget; activityId: string }>
  teamsActivityIds: string[]
}

type Pending = Promise<{ status: number; body: unknown }>
type Real = { pending: Pending[] }

let readerBaseUrl = ''
let botPostSequence = 0

function postToReader(
  medium: 'slack' | 'teams',
  targetId: string,
  payload: Record<string, unknown>,
  headers: Record<string, string>
): Pending {
  return fetch(`${readerBaseUrl}/webhooks/${medium}/${encodeURIComponent(targetId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  }).then(async response => ({ status: response.status, body: await response.json() }))
}

function slackHeaders(retry: boolean): Record<string, string> {
  return {
    'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
    'x-slack-signature': 'v0=fake-signature',
    ...(retry ? { 'x-slack-retry-num': '1', 'x-slack-retry-reason': 'http_timeout' } : {}),
  }
}

class DeliverSlackMessage implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly messageIndex: number,
    readonly bot: BotKey,
    readonly eventType: SlackEventType
  ) {}
  check(): boolean {
    return true
  }
  async run(model: Model, real: Real): Promise<void> {
    const message = model.messages[this.messageIndex % model.messages.length]!
    const target = model.slackTargets[this.bot]
    const payload = slackHumanEvent({
      eventType: this.eventType,
      text: message.text,
      ts: message.ts,
      channel: message.channel,
      user: HUMAN_USER_ID,
    })
    model.slackDeliveries.push({ target, eventType: this.eventType, payload, message, retry: false })
    real.pending.push(postToReader('slack', target.targetId, payload, slackHeaders(false)))
  }
  toString(): string {
    return `deliver(message ${this.messageIndex}, ${this.bot}, ${this.eventType})`
  }
}

class RetrySlackDelivery implements fc.AsyncCommand<Model, Real> {
  constructor(readonly deliveryIndex: number) {}
  check(model: Readonly<Model>): boolean {
    return model.slackDeliveries.length > 0
  }
  async run(model: Model, real: Real): Promise<void> {
    const original = model.slackDeliveries[this.deliveryIndex % model.slackDeliveries.length]!
    model.slackDeliveries.push({ ...original, retry: true })
    real.pending.push(
      postToReader('slack', original.target.targetId, original.payload, slackHeaders(true))
    )
  }
  toString(): string {
    return `retry(delivery ${this.deliveryIndex})`
  }
}

class RedeliverToOtherUrl implements fc.AsyncCommand<Model, Real> {
  constructor(readonly deliveryIndex: number) {}
  check(model: Readonly<Model>): boolean {
    return model.slackDeliveries.length > 0
  }
  async run(model: Model, real: Real): Promise<void> {
    const original = model.slackDeliveries[this.deliveryIndex % model.slackDeliveries.length]!
    const target = SLACK_OTHER_URL.get(original.target.targetId)!
    model.slackDeliveries.push({ ...original, target, retry: false })
    real.pending.push(postToReader('slack', target.targetId, original.payload, slackHeaders(false)))
  }
  toString(): string {
    return `otherUrl(delivery ${this.deliveryIndex})`
  }
}

class DeliverBotPost implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly receiver: BotKey,
    readonly author: BotKey
  ) {}
  check(): boolean {
    return true
  }
  async run(model: Model, real: Real): Promise<void> {
    const target = model.slackTargets[this.receiver]
    botPostSequence += 1
    const payload = slackBotPostEvent({
      ts: `${1950000000 + botPostSequence}.000200`,
      botUserId: model.slackTargets[this.author].botUserId,
    })
    model.slackDeliveries.push({ target, eventType: 'message', payload, retry: false })
    real.pending.push(postToReader('slack', target.targetId, payload, slackHeaders(false)))
  }
  toString(): string {
    return `botPost(to ${this.receiver}, by ${this.author})`
  }
}

class DeliverTeamsActivity implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly activityIndex: number,
    readonly targetIndex: number
  ) {}
  check(): boolean {
    return true
  }
  async run(model: Model, real: Real): Promise<void> {
    const target = TEAMS_DELIVERY_TARGETS[this.targetIndex]!
    const activityId = model.teamsActivityIds[this.activityIndex]!
    model.teamsDeliveries.push({ target, activityId })
    real.pending.push(
      postToReader(
        'teams',
        target.targetId,
        {
          type: 'message',
          id: activityId,
          text: '<at>one</at> <at>two</at> status please',
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
          from: { id: 'teams-user-1' },
          conversation: {
            id: TEAMS_CONVERSATION_ID,
            conversationType: 'channel',
            tenantId: 'tenant-1',
          },
          replyToId: 'root-post-1',
          channelData: { tenant: { id: 'tenant-1' }, channel: { id: TEAMS_CONVERSATION_ID } },
        },
        { authorization: 'Bearer teams-fake-token' }
      )
    )
  }
  toString(): string {
    return `teams(activity ${this.activityIndex}, target ${this.targetIndex})`
  }
}

/**
 * Lets every delivery sent so far get its answer before the next command, through the
 * run's scheduler. Only the fixed example uses it: generated runs keep every delivery in
 * flight together.
 */
class SettleDeliveries implements fc.AsyncCommand<Model, Real> {
  constructor(readonly scheduler: fc.Scheduler) {}
  check(): boolean {
    return true
  }
  async run(_model: Model, real: Real): Promise<void> {
    await this.scheduler.waitFor(Promise.all(real.pending))
  }
  toString(): string {
    return 'settle()'
  }
}

const botArb = fc.constantFrom<BotKey>('A', 'B')
const commandsArb = fc.commands(
  [
    fc
      .tuple(fc.nat(), botArb, fc.constantFrom<SlackEventType>('message', 'app_mention'))
      .map(([index, bot, eventType]) => new DeliverSlackMessage(index, bot, eventType)),
    fc.nat().map(index => new RetrySlackDelivery(index)),
    fc.nat().map(index => new RedeliverToOtherUrl(index)),
    fc.tuple(botArb, botArb).map(([receiver, author]) => new DeliverBotPost(receiver, author)),
    fc
      .tuple(fc.nat({ max: 1 }), fc.nat({ max: 2 }))
      .map(([activity, target]) => new DeliverTeamsActivity(activity, target)),
  ],
  { maxCommands: 14 }
)

async function waitUntil(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`Timed out waiting for ${what}`)
}

describe('provider event dedupe across channels, under any verification order', () => {
  let controlApi: FakeControlApi
  let channelReader: FakeChannelReader
  let reader: http.Server
  let messageSequence = 0
  let teamsSequence = 0

  beforeAll(async () => {
    const { createServer } = await import('../src/server.js')
    controlApi = await startFakeControlApi({
      slackTargets: [
        SLACK_TARGETS.A.gated,
        SLACK_TARGETS.A.open,
        SLACK_TARGETS.B.gated,
        SLACK_TARGETS.B.open,
        ...SLACK_ALIASES.values(),
      ],
      teamsTargets: TEAMS_DELIVERY_TARGETS,
    })
    channelReader = await startFakeChannelReader()
    const cfg: ReaderConfig = {
      port: 0,
      mcpHostBaseUrl: 'http://wf-model-mcp-host.sandbox-recipes.svc.cluster.local:8080',
      mcpHostRef: 'sandbox-recipes/model',
      mcpHostTargets: [],
      enabledMedia: new Set(['slack', 'teams']),
      mcpHostTimeoutMs: 5000,
      mcpHostMessageTimeoutMs: 120_000,
      rateLimitWindowMs: 60_000,
      rateLimitMaxRequests: 1_000_000,
      controlApiBaseUrl: controlApi.baseUrl,
      controlApiToken: 'control-api-test-token',
      controlApiTimeoutMs: 10_000,
      channelReaderUrlTemplate: channelReader.urlTemplate,
      channelReaderHandoffToken: 'handoff-test-token',
      channelReaderHandoffTimeoutMs: 10_000,
    }
    reader = createServer(cfg)
    await new Promise<void>(resolve => reader.listen(0, '127.0.0.1', resolve))
    const url = new URL('http://127.0.0.1')
    url.port = String((reader.address() as AddressInfo).port)
    readerBaseUrl = url.toString().replace(/\/+$/, '')
  })

  afterAll(async () => {
    reader.closeAllConnections()
    await new Promise<void>(resolve => reader.close(() => resolve()))
    await controlApi.close()
    await channelReader.close()
  })

  it('hands off each delivery once per channel, never blocks another channel and keeps ids', async () => {
    let runs = 0
    let handoffsChecked = 0
    let identityRequestsChecked = 0
    let plainRequestsChecked = 0
    let admittedAliasDeliveries = 0
    let forwardedRetriesChecked = 0
    const exampleScheduler = fc.schedulerFor([1, 2])
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          gatedA: fc.boolean(),
          gatedB: fc.boolean(),
          messages: fc.array(messageSpecArb, { minLength: 1, maxLength: 4 }),
          commands: commandsArb,
          scheduler: fc.scheduler(),
        }),
        async ({ gatedA, gatedB, messages, commands, scheduler }) => {
          runs += 1
          controlApi.slackVerifyCalls.length = 0
          controlApi.slackVerifyRequests.length = 0
          controlApi.teamsResolveCalls.length = 0
          channelReader.handoffs.length = 0
          controlApi.setSlackVerifyGate(targetId =>
            scheduler.schedule(Promise.resolve(), `verify ${targetId}`)
          )

          const model: Model = {
            slackTargets: {
              A: gatedA ? SLACK_TARGETS.A.gated : SLACK_TARGETS.A.open,
              B: gatedB ? SLACK_TARGETS.B.gated : SLACK_TARGETS.B.open,
            },
            messages: messages.map(spec => {
              messageSequence += 1
              return {
                ...spec,
                ts: `${1900000000 + messageSequence}.000100`,
                channel: spec.dm ? SLACK_DM_CHANNEL_ID : SLACK_CHANNEL_ID,
              }
            }),
            slackDeliveries: [],
            teamsDeliveries: [],
            teamsActivityIds: [0, 1].map(() => {
              teamsSequence += 1
              return `model-activity-${teamsSequence}`
            }),
          }
          const real: Real = { pending: [] }
          await fc.asyncModelRun(() => ({ model, real }), commands)

          // Every signature check is held until the scheduler releases it, so all of
          // them are pending before the first one answers.
          await waitUntil(
            () => controlApi.slackVerifyCalls.length === model.slackDeliveries.length,
            `${model.slackDeliveries.length} signature check(s)`
          )
          const responses = await scheduler.waitFor(Promise.all(real.pending))

          // Reference: which (target, event) pairs must be handed off, with what.
          type Expected = {
            target: FakeSlackTarget
            message: SlackMessage
            contents: Set<string>
            gateAllowedBy: SlackDelivery[]
          }
          const expected = new Map<string, Expected>()
          for (const delivery of model.slackDeliveries) {
            if (!modelPassesGate(delivery)) continue
            const message = delivery.message!
            const key = `${channelRef(delivery.target)} ${modelProviderEventId(delivery)}`
            if (delivery.target.targetId.endsWith('-alias')) admittedAliasDeliveries += 1
            const entry = expected.get(key) ?? {
              target: delivery.target,
              message,
              contents: new Set<string>(),
              gateAllowedBy: [],
            }
            entry.contents.add(modelContent(delivery))
            entry.gateAllowedBy.push(delivery)
            expected.set(key, entry)
          }
          const expectedTeams = new Set(
            model.teamsDeliveries.map(
              ({ target, activityId }) =>
                `${channelRef(target)} teams:tenant-1:${TEAMS_CONVERSATION_ID}:${activityId}`
            )
          )
          const expectedCount = expected.size + expectedTeams.size

          // At rest: every hand-off the reader started has reached channel-reader.
          await waitUntil(
            () => channelReader.handoffs.length >= expectedCount,
            `${expectedCount} hand-off(s)`
          )
          await new Promise(resolve => setTimeout(resolve, 30))

          // Every delivery, used or not, is acknowledged with a 2xx.
          expect(responses.map(response => response.status)).toEqual(
            real.pending.map(() => 200)
          )
          // One signature check per Slack delivery, at the delivery's own target.
          expect([...controlApi.slackVerifyCalls].sort()).toEqual(
            model.slackDeliveries.map(delivery => delivery.target.targetId).sort()
          )
          // Each check asks for the bot identity exactly when the delivery carries a human
          // message, the only payload the reader matches against the bot's mentions.
          const verifiedTargets = (botIdentity: string) =>
            controlApi.slackVerifyRequests
              .filter(request => request.botIdentity === botIdentity)
              .map(request => request.targetId)
              .sort()
          const modelTargets = (withMessage: boolean) =>
            model.slackDeliveries
              .filter(delivery => (delivery.message !== undefined) === withMessage)
              .map(delivery => delivery.target.targetId)
              .sort()
          expect(verifiedTargets('required')).toEqual(modelTargets(true))
          expect(verifiedTargets('not_required')).toEqual(modelTargets(false))
          identityRequestsChecked += verifiedTargets('required').length
          plainRequestsChecked += verifiedTargets('not_required').length

          const slackHandoffs = channelReader.handoffs.filter(
            handoff => handoff.body.kind === 'slack.message'
          )
          const teamsHandoffs = channelReader.handoffs.filter(
            handoff => handoff.body.kind === 'teams.message'
          )
          expect(slackHandoffs.length + teamsHandoffs.length).toBe(channelReader.handoffs.length)

          // Hand-offs per (channel, event) the gate admits, whatever the other channel
          // received, whichever URL of the channel delivered it, and in whatever order the
          // checks answered: one for the owner, plus one per Slack retry of the owner's
          // envelope (PR01 X3).
          const handoffChannelRef = (handoff: (typeof channelReader.handoffs)[number]) => {
            const providerTarget = handoff.body.providerTarget as {
              communicationChannelNamespace: string
              communicationChannelName: string
            }
            return `${providerTarget.communicationChannelNamespace}/${providerTarget.communicationChannelName}`
          }
          const actualKeys = slackHandoffs.map(
            handoff => `${handoffChannelRef(handoff)} ${String(handoff.body.providerEventId)}`
          )
          expect([...new Set(actualKeys)].sort()).toEqual([...expected.keys()].sort())
          for (const [key, entry] of expected) {
            const keyHandoffs = slackHandoffs.filter(
              (_handoff, index) => actualKeys[index] === key
            )
            const firstDeliveries = keyHandoffs.filter(
              handoff => handoff.body.slackRetryNum === 0
            ).length
            // Every Events API hand-off carries 0 or the retry header's 1.
            expect(
              keyHandoffs.every(handoff => [0, 1].includes(Number(handoff.body.slackRetryNum)))
            ).toBe(true)
            expect(
              modelKeyHandoffsPossible(entry.gateAllowedBy, keyHandoffs.length, firstDeliveries)
            ).toBe(true)
            forwardedRetriesChecked += keyHandoffs.length - 1
          }
          const actualTeamsKeys = teamsHandoffs.map(
            handoff => `${handoffChannelRef(handoff)} ${String(handoff.body.providerEventId)}`
          )
          expect(new Set(actualTeamsKeys).size).toBe(actualTeamsKeys.length)
          expect([...actualTeamsKeys].sort()).toEqual([...expectedTeams].sort())

          for (const handoff of slackHandoffs) {
            const entry = expected.get(
              `${handoffChannelRef(handoff)} ${String(handoff.body.providerEventId)}`
            )!
            const { target, message } = entry
            // At a mention-only target outside a DM, a hand-off needs an app_mention,
            // a leading own mention or a text approval command.
            if (target.replyOnlyWhenMentioned && !message.dm) {
              expect(
                entry.gateAllowedBy.some(
                  delivery =>
                    delivery.eventType === 'app_mention' ||
                    modelLeadsWithOwnMention(message.text, target.botUserId) ||
                    modelIsCommand(message.text, target.botUserId)
                )
              ).toBe(true)
            }
            // The hand-off carries its own target and its own bot's mention flag.
            expect(handoff.body.providerTarget).toEqual({
              hostRef: target.hostRef,
              communicationChannelNamespace: target.namespace,
              communicationChannelName: target.name,
            })
            expect(handoff.body.mentionedTargetBot).toBe(
              message.text.includes(mention(target.botUserId))
            )
            // The event id is the unchanged provider string for this payload.
            expect(handoff.body.providerEventId).toBe(modelProviderEventId(entry.gateAllowedBy[0]!))
            expect(entry.contents.has(String(handoff.body.content))).toBe(true)
            handoffsChecked += 1
          }
          for (const handoff of teamsHandoffs) {
            const target = TEAMS_TARGETS.find(candidate => candidate.hostRef === handoff.host)!
            expect(handoff.body.providerTarget).toEqual({
              hostRef: target.hostRef,
              communicationChannelNamespace: target.namespace,
              communicationChannelName: target.name,
            })
          }
          controlApi.setSlackVerifyGate(null)
        }
      ),
      {
        numRuns: 60,
        // Every run of the file checks a forwarded retry (PR01 X3): the first delivery of a
        // message to an open target gets its answer, so it owns its key, then Slack retries
        // the same envelope with retry header 1, which the reader forwards.
        examples: [
          [
            {
              gatedA: false,
              gatedB: false,
              messages: [{ text: `${mention(BOT_A_USER_ID)} status please`, dm: false }],
              commands: [
                new DeliverSlackMessage(0, 'A', 'message'),
                new SettleDeliveries(exampleScheduler),
                new RetrySlackDelivery(0),
              ],
              scheduler: exampleScheduler,
            },
          ],
        ],
      }
    )
    expect(runs).toBeGreaterThanOrEqual(60)
    // Liveness witness: the property saw real hand-offs, not only ignored deliveries.
    expect(handoffsChecked).toBeGreaterThan(0)
    // Liveness witness: both kinds of signature check were compared with the model.
    expect(identityRequestsChecked).toBeGreaterThan(0)
    expect(plainRequestsChecked).toBeGreaterThan(0)
    // Liveness witness: some event the gate admits reached a channel through its alias URL.
    expect(admittedAliasDeliveries).toBeGreaterThan(0)
    // Liveness witness: some Slack retry was forwarded to channel-reader (PR01 X3).
    expect(forwardedRetriesChecked).toBeGreaterThan(0)
  }, 120_000)
})

// ---------------------------------------------------------------------------
// PR01 X2, X3, X17: Slack acknowledgement and the reader's dedupe entries
// ---------------------------------------------------------------------------

/**
 * What the fake channel-reader answers to one hand-off, from the answers r8's
 * channel-reader gives (it never answers `transient` or `provider_event_in_flight`):
 * - `ok`: accepted (a message or click is queued);
 * - `definitive`: a 400 refusal;
 * - `saturated`: 429 `conversation_queue_saturated`, a full conversation queue
 *   (channel-reader/src/main.ts:1615, :1637); only a message or a click is queued, so
 *   an enrollment hand-off gets the 400 instead;
 * - `unavailable`: the 503 `slack_adapter_unavailable` refusal before acceptance (X205
 *   for a message or a click, main.ts:1752, :1762; the enrollment check, :1928);
 * - `drop`: the connection closes with no answer.
 */
type AckAnswer = 'ok' | 'definitive' | 'saturated' | 'unavailable' | 'drop'
/**
 * The retry header a delivery carries: none, a number Slack sends, a number above Slack's
 * last retry, or a malformed value.
 */
type AckRetryHeader = 'absent' | '0' | '1' | '2' | '3' | '7' | 'malformed'
type AckKind = 'message' | 'twin' | 'click' | 'enrollment'

const ACK_ANSWERS: readonly AckAnswer[] = ['ok', 'definitive', 'saturated', 'unavailable', 'drop']
const ACK_RETRYABLE = new Set<AckAnswer>(['unavailable', 'drop'])

// channel-reader's own 503 and 429 answers, produced by its real hand-off server
// (channel-reader/src/__tests__/handoffResponseFixtures.test.ts).
const MESSAGE_ADAPTER_UNAVAILABLE = JSON.parse(
  readFileSync(
    new URL(
      '../../channel-reader/src/__tests__/fixtures/slack-handoff-response-message-adapter-unavailable.json',
      import.meta.url
    ),
    'utf8'
  )
) as { status: number; body: unknown }
const ENROLLMENT_ADAPTER_UNAVAILABLE = JSON.parse(
  readFileSync(
    new URL(
      '../../channel-reader/src/__tests__/fixtures/slack-handoff-response-enrollment-adapter-unavailable.json',
      import.meta.url
    ),
    'utf8'
  )
) as { status: number; body: unknown }
const QUEUE_SATURATED = JSON.parse(
  readFileSync(
    new URL(
      '../../channel-reader/src/__tests__/fixtures/slack-handoff-response-conversation-queue-saturated.json',
      import.meta.url
    ),
    'utf8'
  )
) as { status: number; body: unknown }
const ACK_POLICY_SIZE = 16

/** One event of the run: its tag, which every hand-off of it carries, and its envelopes. */
type AckEvent = {
  kind: 'message' | 'click' | 'enrollment'
  tag: string
  /** Envelopes, as Slack sends each one again on a retry; a message also has its twin. */
  envelope: Record<string, unknown>
  twin?: Record<string, unknown>
}

type AckDelivery = {
  event: AckEvent
  kind: AckKind
  retry: AckRetryHeader
  sentAt: number
}

type AckModel = { events: AckEvent[]; deliveries: AckDelivery[] }
type AckReal = { pending: Pending[] }

/** The retry number C0 reads from a header, or null for a malformed one. */
function modelRetryNum(retry: AckRetryHeader): number | null {
  if (retry === 'malformed') return null
  return retry === 'absent' ? 0 : Number(retry)
}

/**
 * A capped delivery (pr01-jozer-r2-fix C0): an Events API delivery (a message, its twin or
 * an enrollment event, never a `block_actions` click) at or above Slack's last retry.
 */
function modelCapped(event: AckEvent, retryNum: number): boolean {
  return event.kind !== 'click' && retryNum >= SLACK_LAST_RETRY_NUM
}

/**
 * The policy key of a hand-off: its event's tag and, for an Events API message, its retry
 * number.
 */
function modelPolicyKey(event: AckEvent, retryNum: number | null): string {
  return event.kind === 'message' ? `${event.tag}#${retryNum}` : `${event.tag}#none`
}

function modelAnswerFor(policy: readonly AckAnswer[], key: string): AckAnswer {
  let hash = 0
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) % 1_000_003
  return policy[hash % policy.length]!
}

/** The policy key of a hand-off as the fake channel-reader received it. */
function handoffPolicyKey(body: Record<string, unknown>): string {
  if (body.kind === 'slack.enrollment') return `${String(body.nonce)}#none`
  const tag = String(body.content).split(' ').at(-1)
  return 'slackRetryNum' in body ? `${tag}#${String(body.slackRetryNum)}` : `${tag}#none`
}

function ackHeaders(retry: AckRetryHeader): Record<string, string> {
  return {
    'x-slack-request-timestamp': `${Math.floor(Date.now() / 1000)}`,
    'x-slack-signature': 'v0=fake-signature',
    ...(retry === 'absent'
      ? {}
      : { 'x-slack-retry-num': retry === 'malformed' ? '1, 2' : retry }),
  }
}

const ACK_TARGET: FakeSlackTarget = {
  targetId: 'slack:model-ack',
  hostRef: 'host-model-ack',
  namespace: 'channels',
  name: 'slack-model-ack',
  botUserId: BOT_A_USER_ID,
  providerWorkspaceId: SLACK_TEAM_ID,
  replyOnlyWhenMentioned: true,
}
/**
 * One target id per run, all for ACK_TARGET's channel: the reader keys its rate-limit
 * bucket by target id, so each run starts with an empty bucket (K-3).
 */
const ACK_RUN_TARGETS: FakeSlackTarget[] = Array.from({ length: 1000 }, (_, run) => ({
  ...ACK_TARGET,
  targetId: `${ACK_TARGET.targetId}-run-${run}`,
}))
/** More than a run can spend: 12 deliveries and one probe per event. */
const ACK_BUCKET_CAPACITY = 24

let ackReaderBaseUrl = ''
let ackTargetId = ''

function postAck(payload: Record<string, unknown>, kind: AckKind, retry: AckRetryHeader): Pending {
  const form = kind === 'click'
  return fetch(`${ackReaderBaseUrl}/webhooks/slack/${encodeURIComponent(ackTargetId)}`, {
    method: 'POST',
    headers: {
      'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      ...ackHeaders(retry),
    },
    body: form
      ? new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
      : JSON.stringify(payload),
  }).then(async response => ({ status: response.status, body: await response.json() }))
}

class DeliverAck implements fc.AsyncCommand<AckModel, AckReal> {
  constructor(
    readonly eventIndex: number,
    readonly twin: boolean,
    readonly retry: AckRetryHeader
  ) {}
  check(): boolean {
    return true
  }
  async run(model: AckModel, real: AckReal): Promise<void> {
    const event = model.events[this.eventIndex % model.events.length]!
    const kind: AckKind = event.kind === 'message' && this.twin ? 'twin' : event.kind
    const payload = kind === 'twin' ? event.twin! : event.envelope
    model.deliveries.push({ event, kind, retry: this.retry, sentAt: Date.now() })
    real.pending.push(postAck(payload, kind, this.retry))
  }
  toString(): string {
    return `deliver(event ${this.eventIndex}, ${this.twin ? 'twin' : 'own'}, ${this.retry})`
  }
}

const ackCommandsArb = fc.commands(
  [
    fc
      .tuple(
        fc.nat(),
        fc.boolean(),
        fc.constantFrom<AckRetryHeader>('absent', '0', '1', '2', '3', '7', 'malformed')
      )
      .map(([index, twin, retry]) => new DeliverAck(index, twin, retry)),
  ],
  { maxCommands: 12 }
)

describe('slack ack and marks', () => {
  let controlApi: FakeControlApi
  let channelReader: FakeChannelReader
  let reader: http.Server
  let eventSequence = 0

  beforeAll(async () => {
    const { createServer } = await import('../src/server.js')
    controlApi = await startFakeControlApi({ slackTargets: ACK_RUN_TARGETS })
    channelReader = await startFakeChannelReader()
    reader = createServer({
      port: 0,
      mcpHostBaseUrl: 'http://wf-model-mcp-host.sandbox-recipes.svc.cluster.local:8080',
      mcpHostRef: 'sandbox-recipes/model',
      mcpHostTargets: [],
      enabledMedia: new Set(['slack']),
      mcpHostTimeoutMs: 5000,
      mcpHostMessageTimeoutMs: 120_000,
      rateLimitWindowMs: 60_000,
      rateLimitMaxRequests: ACK_BUCKET_CAPACITY,
      controlApiBaseUrl: controlApi.baseUrl,
      controlApiToken: 'control-api-test-token',
      controlApiTimeoutMs: 10_000,
      channelReaderUrlTemplate: channelReader.urlTemplate,
      channelReaderHandoffToken: 'handoff-test-token',
      channelReaderHandoffTimeoutMs: 10_000,
    })
    await new Promise<void>(resolve => reader.listen(0, '127.0.0.1', resolve))
    const url = new URL('http://127.0.0.1')
    url.port = String((reader.address() as AddressInfo).port)
    ackReaderBaseUrl = url.toString().replace(/\/+$/, '')
  })

  afterAll(async () => {
    reader.closeAllConnections()
    await new Promise<void>(resolve => reader.close(() => resolve()))
    await controlApi.close()
    await channelReader.close()
  })

  /** Builds the run's events with tags no other run uses. */
  function ackEvents(kinds: Array<AckEvent['kind']>): AckEvent[] {
    return kinds.map(kind => {
      eventSequence += 1
      const ts = `${1950000000 + eventSequence}.000400`
      if (kind === 'click') {
        // A tool-approval action value carries a 16-character id.
        const tag = `mdlClick${String(eventSequence).padStart(8, '0')}`
        const value = `tool:a:${tag}`
        return {
          kind,
          tag: value,
          envelope: {
            type: 'block_actions',
            trigger_id: `model-trigger-${eventSequence}`,
            user: { id: HUMAN_USER_ID },
            team: { id: SLACK_TEAM_ID },
            channel: { id: SLACK_CHANNEL_ID },
            message: { ts },
            actions: [{ value }],
          },
        }
      }
      if (kind === 'enrollment') {
        const nonce = String(100000 + eventSequence)
        return {
          kind,
          tag: nonce,
          envelope: slackHumanEvent({
            eventType: 'message',
            text: `${mention(BOT_A_USER_ID)} verify ${nonce}`,
            ts,
          }),
        }
      }
      const tag = `note${eventSequence}`
      const text = `${mention(BOT_A_USER_ID)} model ${tag}`
      return {
        kind,
        tag,
        // Slack's twin envelopes: an app_mention and a message for one post, each with
        // its own event_id and the same client_msg_id.
        envelope: slackHumanEvent({ eventType: 'message', text, ts }),
        twin: slackHumanEvent({ eventType: 'app_mention', text, ts }),
      }
    })
  }

  /** A fresh delivery of the event's key, answered at once, to read whether an entry is live. */
  async function probeIsIgnored(event: AckEvent): Promise<boolean> {
    let payload: Record<string, unknown>
    if (event.kind === 'click') {
      payload = event.envelope
    } else {
      const inner = event.envelope.event as { type: SlackEventType; text: string; ts: string }
      payload = slackHumanEvent({ eventType: 'message', text: inner.text, ts: inner.ts })
    }
    const answer = await postAck(payload, event.kind === 'click' ? 'click' : 'message', 'absent')
    if (answer.status === 200 && (answer.body as { ignored?: boolean }).ignored === true) {
      return true
    }
    expect(answer).toEqual({ status: 200, body: { ok: true } })
    return false
  }

  /**
   * K-3: spends the rest of the run's bucket with fresh messages, each handed off at once,
   * and returns how many requests the bucket had counted before.
   */
  async function bucketCount(): Promise<number> {
    for (let accepted = 0; accepted <= ACK_BUCKET_CAPACITY; accepted += 1) {
      eventSequence += 1
      const answer = await postAck(
        slackHumanEvent({
          eventType: 'message',
          text: `${mention(BOT_A_USER_ID)} model drain${eventSequence}`,
          ts: `${1950000000 + eventSequence}.000400`,
        }),
        'message',
        'absent'
      )
      if (answer.status === 429) {
        expect(answer.body).toEqual({ error: 'rate_limited' })
        return ACK_BUCKET_CAPACITY - accepted
      }
      expect(answer).toEqual({ status: 200, body: { ok: true } })
    }
    throw new Error(`the bucket of ${ackTargetId} never refused a request`)
  }

  it('answers each Slack delivery from its handoff and keeps acknowledged entries', async () => {
    let runs = 0
    let bucketChecks = 0
    let bucketChecksWithRetry = 0
    let retryAnswers = 0
    let saturatedAnswers = 0
    let retryHandoffs = 0
    let ownerKeptChecks = 0
    let probesIgnored = 0
    let probesHandedOff = 0
    let malformedRefused = 0
    let cappedAnswers = 0
    let probesHandedOffAfterCapped = 0
    let cappedClickRefusals = 0
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          kinds: fc.array(fc.constantFrom<AckEvent['kind']>('message', 'click', 'enrollment'), {
            minLength: 1,
            maxLength: 3,
          }),
          policy: fc.array(fc.constantFrom(...ACK_ANSWERS), {
            minLength: ACK_POLICY_SIZE,
            maxLength: ACK_POLICY_SIZE,
          }),
          commands: ackCommandsArb,
          scheduler: fc.scheduler(),
        }),
        async ({ kinds, policy, commands, scheduler }) => {
          const runTarget = ACK_RUN_TARGETS[runs]
          if (!runTarget) throw new Error(`no target id left for run ${runs}`)
          runs += 1
          ackTargetId = runTarget.targetId
          controlApi.slackVerifyCalls.length = 0
          controlApi.slackVerifyRequests.length = 0
          channelReader.handoffs.length = 0
          channelReader.endings.length = 0
          controlApi.setSlackVerifyGate(targetId =>
            scheduler.schedule(Promise.resolve(), `verify ${targetId}`)
          )
          channelReader.setResponder(handoff => {
            const answer = modelAnswerFor(policy, handoffPolicyKey(handoff.body))
            const enrollment = handoff.body.kind === 'slack.enrollment'
            if (answer === 'saturated' && !enrollment) saturatedAnswers += 1
            const response =
              answer === 'drop'
                ? ('destroy' as const)
                : answer === 'ok'
                  ? { status: 200, body: { ok: true } }
                  : answer === 'unavailable'
                    ? enrollment
                      ? ENROLLMENT_ADAPTER_UNAVAILABLE
                      : MESSAGE_ADAPTER_UNAVAILABLE
                    : answer === 'saturated' && !enrollment
                      ? QUEUE_SATURATED
                      : { status: 400, body: { ok: false, error: 'invalid_handoff' } }
            return scheduler.schedule(Promise.resolve(response), `answer ${answer}`)
          })

          const model: AckModel = { events: ackEvents(kinds), deliveries: [] }
          const real: AckReal = { pending: [] }
          await fc.asyncModelRun(() => ({ model, real }), commands)
          await waitUntil(
            () => controlApi.slackVerifyCalls.length === model.deliveries.length,
            `${model.deliveries.length} signature check(s)`
          )
          const responses = await scheduler.waitFor(Promise.all(real.pending))
          const answeredAt = Date.now()
          controlApi.setSlackVerifyGate(null)
          channelReader.setResponder(null)

          const handoffs = [...channelReader.handoffs]
          const deliveryKeys = new Set(
            model.deliveries.map(delivery =>
              modelPolicyKey(delivery.event, modelRetryNum(delivery.retry))
            )
          )
          for (const handoff of handoffs) {
            // L-6: a message hand-off carries the retry number of a delivery of its event;
            // a click and an enrollment carry none.
            expect(deliveryKeys.has(handoffPolicyKey(handoff.body))).toBe(true)
            const click = /^tool:/.test(String(handoff.body.content))
            if (handoff.body.kind === 'slack.enrollment' || click) {
              expect(handoff.body).not.toHaveProperty('slackRetryNum')
            } else {
              expect(typeof handoff.body.slackRetryNum).toBe('number')
              if (Number(handoff.body.slackRetryNum) >= 1) retryHandoffs += 1
            }
          }

          /**
           * A delivery that answered 200 after its own retryable hand-off, which only a
           * capped delivery does (S-b).
           */
          const cappedRetryableEnd = (
            delivery: AckDelivery,
            response: { status: number; body: unknown }
          ): boolean => {
            const retryNum = modelRetryNum(delivery.retry)
            return (
              retryNum !== null &&
              response.status === 200 &&
              (response.body as { ignored?: boolean }).ignored !== true &&
              modelCapped(delivery.event, retryNum) &&
              ACK_RETRYABLE.has(modelAnswerFor(policy, modelPolicyKey(delivery.event, retryNum)))
            )
          }

          for (const [index, delivery] of model.deliveries.entries()) {
            const response = responses[index]!
            // K-1: within the budget of its arrival.
            expect(answeredAt - delivery.sentAt).toBeLessThan(SLACK_ACK_BUDGET_MS)
            const retryNum = modelRetryNum(delivery.retry)
            if (retryNum === null) {
              // S-9: a malformed header is refused and never handed off.
              expect(response).toEqual({ status: 400, body: { error: 'invalid_slack_retry_num' } })
              malformedRefused += 1
              continue
            }
            const ownRetryable = ACK_RETRYABLE.has(
              modelAnswerFor(policy, modelPolicyKey(delivery.event, retryNum))
            )
            const capped = modelCapped(delivery.event, retryNum)
            if (response.status === 200) {
              // S-b: a non-ignored 200 after the delivery's own retryable hand-off is a
              // capped delivery.
              if ((response.body as { ignored?: boolean }).ignored !== true && ownRetryable) {
                expect(capped).toBe(true)
                cappedAnswers += 1
              }
              continue
            }
            // S-a: a non-2xx comes only from the delivery's own retryable hand-off, and
            // never from a capped delivery.
            expect(response).toEqual({ status: 503, body: { error: 'channel_reader_retry' } })
            expect(ownRetryable).toBe(true)
            expect(capped).toBe(false)
            retryAnswers += 1
            if (delivery.event.kind === 'click' && retryNum >= SLACK_LAST_RETRY_NUM) {
              cappedClickRefusals += 1
            }
          }
          // S-9: hand-offs per policy key never outnumber the well-formed deliveries.
          for (const key of new Set(handoffs.map(handoff => handoffPolicyKey(handoff.body)))) {
            const sent = model.deliveries.filter(
              delivery =>
                modelRetryNum(delivery.retry) !== null &&
                modelPolicyKey(delivery.event, modelRetryNum(delivery.retry)) === key
            ).length
            expect(
              handoffs.filter(handoff => handoffPolicyKey(handoff.body) === key).length
            ).toBeLessThanOrEqual(sent)
          }

          // At rest, a probe per event reads whether its key holds an entry.
          for (const event of model.events) {
            const delivered = model.deliveries
              .map((delivery, index) => ({ delivery, response: responses[index]! }))
              .filter(({ delivery }) => delivery.event === event)
            const acknowledged = delivered.filter(
              ({ response }) =>
                response.status === 200 &&
                (response.body as { ignored?: boolean }).ignored !== true
            )
            const ignored = await probeIsIgnored(event)
            if (ignored) probesIgnored += 1
            else probesHandedOff += 1
            // A capped retryable end deleted the entry it owned, as a 503 does.
            const kept = acknowledged.filter(
              ({ delivery, response }) => !cappedRetryableEnd(delivery, response)
            )
            // S-d (S-7, L-1): an entry exists only if a delivery of the event answered 200
            // after its hand-off, and that end was not a capped retryable one.
            if (ignored) expect(kept.length).toBeGreaterThan(0)
            // L3: when every acknowledged delivery of the event was a capped retryable
            // end, no entry is left and the probe is handed off.
            if (acknowledged.length > 0 && kept.length === 0) {
              expect(ignored).toBe(false)
              probesHandedOffAfterCapped += 1
            }
            // S-8 (owner-kept): a delivery that cannot be a forwarded retry (retry number 0,
            // or any click or enrollment) and answered 200 after its hand-off, other than a
            // capped retryable end, owned the key and kept its entry; no retry, twin or
            // later failure removed it.
            const owners = kept.filter(
              ({ delivery }) => event.kind !== 'message' || modelRetryNum(delivery.retry) === 0
            )
            if (owners.length > 0) {
              expect(ignored).toBe(true)
              ownerKeptChecks += 1
            }
          }

          // K-3: the run's bucket counted each request the reader handed off, a forwarded
          // retry once, and none of the others (ignored, twin, malformed header).
          const handedOff = channelReader.handoffs.length
          expect(await bucketCount()).toBe(handedOff)
          bucketChecks += 1
          if (handoffs.some(handoff => Number(handoff.body.slackRetryNum) >= 1)) {
            bucketChecksWithRetry += 1
          }
        }
      ),
      { numRuns: 80 }
    )
    // Liveness witnesses: the runs saw 503 answers, 429 queue refusals, hand-offs of Slack
    // retries, refused headers, entries kept by their owner, and probes of both outcomes.
    expect(retryAnswers).toBeGreaterThan(0)
    expect(saturatedAnswers).toBeGreaterThan(0)
    expect(retryHandoffs).toBeGreaterThan(0)
    expect(malformedRefused).toBeGreaterThan(0)
    expect(ownerKeptChecks).toBeGreaterThan(0)
    expect(probesIgnored).toBeGreaterThan(0)
    expect(probesHandedOff).toBeGreaterThan(0)
    // Retry-cap witnesses: capped deliveries answered 200, events left with only capped
    // ends were handed off again, and clicks with a forged header 3 or 7 still got 503.
    expect(cappedAnswers).toBeGreaterThan(0)
    expect(probesHandedOffAfterCapped).toBeGreaterThan(0)
    expect(cappedClickRefusals).toBeGreaterThan(0)
    // K-3 witnesses: every run checked its bucket, some with a retry handed off.
    expect(bucketChecks).toBe(runs)
    expect(bucketChecksWithRetry).toBeGreaterThan(0)
  }, 120_000)
})

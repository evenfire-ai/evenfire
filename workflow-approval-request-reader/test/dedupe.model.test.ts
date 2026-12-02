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
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ReaderConfig } from '../src/config.js'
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
      { numRuns: 60 }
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

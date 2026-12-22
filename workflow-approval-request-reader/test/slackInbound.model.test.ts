// Model-based test of the reader's inbound Slack and Teams handling (PR01 M-RD). fast-check
// drives sequences of Slack and Teams deliveries to two Slack targets and a Teams pair;
// every Slack target and the first Teams target are also reachable through a second target
// id of the same channel (an alias URL), and the reader can restart between deliveries.
// Its scheduler decides the order in which the control-api signature checks and the
// channel-reader answers arrive. The reader keeps no Slack state: every Slack delivery that
// passes admission is handed off, and channel-reader decides whether its event was already
// accepted. Teams events are still marked once per reader process. Every request runs
// through the real reader server and the real control-api and channel-reader clients; only
// the two HTTP peers are fakes, plus the Teams token check, which would otherwise fetch
// Microsoft's signing keys. The invariants are checked at rest against a reference model
// written from the gate, the command definitions and C0, not from the reader's code.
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
import { teamsMention } from './fixtures/teamsActivities.js'
import {
  type FakeChannelReader,
  type FakeControlApi,
  type FakeSlackTarget,
  type FakeTeamsTarget,
  type FakeThreadState,
  startFakeChannelReader,
  startFakeControlApi,
} from './helpers/fakeBoundaries.js'

vi.mock('../src/teamsAuth.js', () => ({
  verifyTeamsAuthorization: vi.fn().mockResolvedValue({ ok: true }),
}))

type BotKey = 'A' | 'B'

/**
 * A Slack target with the stored option on or off. control-api still sends the option for
 * one release; the reader's gate never reads it, so the model ignores it.
 */
function slackTarget(bot: BotKey, replyOnlyWhenMentioned: boolean): FakeSlackTarget {
  const suffix = `${bot.toLowerCase()}-${replyOnlyWhenMentioned ? 'option-on' : 'option-off'}`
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
/** Every Slack target id the model's deliveries can name, aliases included. */
const SLACK_MODEL_TARGET_IDS = [
  SLACK_TARGETS.A.gated,
  SLACK_TARGETS.A.open,
  SLACK_TARGETS.B.gated,
  SLACK_TARGETS.B.open,
  ...SLACK_ALIASES.values(),
].map(target => target.targetId)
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
/** The id Microsoft gives the bot of an app. */
const teamsBotId = (target: FakeTeamsTarget): string => `28:${target.appId}`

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

/**
 * The gate for the model's messages, which are all top-level: a text approval command, a
 * one-to-one DM, or the target bot's own mention in any position. A top-level message is
 * never admitted for its thread state, and the stored option is never read.
 */
function modelPassesGate(delivery: SlackDelivery): boolean {
  const { target, message } = delivery
  if (!message) return false
  if (modelIsCommand(message.text, target.botUserId)) return true
  if (message.dm) return true
  return message.text.includes(mention(target.botUserId))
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
    (!message.dm && modelLeadsWithOwnMention(message.text, target.botUserId))
  if (stripsLeadingMention && message.text.startsWith(own)) {
    return message.text.slice(own.length).trim()
  }
  return message.text.trim()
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
  /** How many times the reader restarted during the run. */
  restarts: number
}

type Pending = Promise<{ status: number; body: unknown }>
/** What each request in `pending` delivered, at the same index. */
type Origin =
  | { medium: 'slack'; delivery: SlackDelivery }
  | { medium: 'teams'; key: string; process: number }
type Real = { pending: Pending[]; origins: Origin[]; scheduler: fc.Scheduler }

let readerBaseUrl = ''
let botPostSequence = 0
/** Stops the running reader and starts a new process of it; set by the model's suite. */
let restartReader: () => Promise<void> = async () => {
  throw new Error('the reader has not started')
}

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
    const delivery: SlackDelivery = { target, eventType: this.eventType, payload, message, retry: false }
    model.slackDeliveries.push(delivery)
    real.origins.push({ medium: 'slack', delivery })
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
    const delivery: SlackDelivery = { ...original, retry: true }
    model.slackDeliveries.push(delivery)
    real.origins.push({ medium: 'slack', delivery })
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
    const delivery: SlackDelivery = { ...original, target, retry: false }
    model.slackDeliveries.push(delivery)
    real.origins.push({ medium: 'slack', delivery })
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
    const delivery: SlackDelivery = { target, eventType: 'message', payload, retry: false }
    model.slackDeliveries.push(delivery)
    real.origins.push({ medium: 'slack', delivery })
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
    real.origins.push({
      medium: 'teams',
      key: `${channelRef(target)} teams:tenant-1:${TEAMS_CONVERSATION_ID}:${activityId}`,
      process: model.restarts,
    })
    real.pending.push(
      postToReader(
        'teams',
        target.targetId,
        {
          type: 'message',
          id: activityId,
          text: '<at>one</at> <at>two</at> status please',
          // Teams sends each mentioned bot its own copy, with that bot as the recipient.
          recipient: { id: teamsBotId(target) },
          entities: [
            teamsMention(teamsBotId(TEAMS_TARGETS[0]!), 'one'),
            teamsMention(teamsBotId(TEAMS_TARGETS[1]!), 'two'),
          ],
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

/**
 * Lets every delivery sent so far get its answer, then restarts the reader. The new process
 * starts with no Teams marks; it has no Slack state to lose.
 */
class RestartReader implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true
  }
  async run(model: Model, real: Real): Promise<void> {
    await real.scheduler.waitFor(Promise.all(real.pending))
    await restartReader()
    model.restarts += 1
  }
  toString(): string {
    return 'restart()'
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
    fc.constant(new RestartReader()),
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

describe('inbound Slack and Teams deliveries across channels, under any verification order', () => {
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
    // A restart loads the server module again, so the new process starts with the module's
    // state (the Teams marks) empty, as a new pod does.
    const startReader = async (load: typeof createServer): Promise<void> => {
      reader = load(cfg)
      await new Promise<void>(resolve => reader.listen(0, '127.0.0.1', resolve))
      const url = new URL('http://127.0.0.1')
      url.port = String((reader.address() as AddressInfo).port)
      readerBaseUrl = url.toString().replace(/\/+$/, '')
    }
    restartReader = async () => {
      reader.closeAllConnections()
      await new Promise<void>(resolve => reader.close(() => resolve()))
      vi.resetModules()
      await startReader((await import('../src/server.js')).createServer)
    }
    await startReader(createServer)
  })

  afterAll(async () => {
    reader.closeAllConnections()
    await new Promise<void>(resolve => reader.close(() => resolve()))
    await controlApi.close()
    await channelReader.close()
  })

  it('hands off every admitted Slack delivery, marks each Teams event once per process and keeps ids', async () => {
    let runs = 0
    let handoffsChecked = 0
    let identityRequestsChecked = 0
    let plainRequestsChecked = 0
    let admittedAliasDeliveries = 0
    let repeatedDeliveriesHandedOff = 0
    let slackGateIgnored = 0
    let teamsRepeatsIgnored = 0
    let restarts = 0
    let soleRuns = 0
    const exampleScheduler = fc.schedulerFor([1, 2])
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          gatedA: fc.boolean(),
          gatedB: fc.boolean(),
          threadState: fc.constantFrom<FakeThreadState>('none', 'sole', 'shared'),
          messages: fc.array(messageSpecArb, { minLength: 1, maxLength: 4 }),
          commands: commandsArb,
          scheduler: fc.scheduler(),
        }),
        async ({ gatedA, gatedB, threadState, messages, commands, scheduler }) => {
          runs += 1
          // Every model message is top-level, so the state control-api answers must not
          // change what the gate admits (SF-10).
          for (const targetId of SLACK_MODEL_TARGET_IDS) {
            controlApi.setSlackThreadState(targetId, threadState)
          }
          if (threadState === 'sole') soleRuns += 1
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
            restarts: 0,
          }
          const real: Real = { pending: [], origins: [], scheduler }
          await fc.asyncModelRun(() => ({ model, real }), commands)
          restarts += model.restarts

          // Every signature check is held until the scheduler releases it, so all of
          // them are pending before the first one answers.
          await waitUntil(
            () => controlApi.slackVerifyCalls.length === model.slackDeliveries.length,
            `${model.slackDeliveries.length} signature check(s)`
          )
          const responses = await scheduler.waitFor(Promise.all(real.pending))

          // Reference: the (channel, event) keys the gate admits, with the content of each
          // admitted delivery. The reader keeps no Slack state, so every admitted delivery
          // is handed off: a repeat, a Slack retry or a delivery through the channel's other
          // URL as much as the first (PR01 X5).
          type Expected = {
            target: FakeSlackTarget
            message: SlackMessage
            contents: string[]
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
              contents: [],
              gateAllowedBy: [],
            }
            entry.contents.push(modelContent(delivery))
            entry.gateAllowedBy.push(delivery)
            expected.set(key, entry)
          }
          // Teams: the reader marks a (channel, event) key once per process, so each key is
          // handed off once in every process that received it.
          const teamsGroups = new Map<string, number[]>()
          for (const [index, origin] of real.origins.entries()) {
            if (origin.medium !== 'teams') continue
            const group = `${origin.process} ${origin.key}`
            teamsGroups.set(group, [...(teamsGroups.get(group) ?? []), index])
          }
          const expectedTeamsKeys = [...teamsGroups.keys()].map(group =>
            group.slice(group.indexOf(' ') + 1)
          )
          const expectedSlackCount = [...expected.values()].reduce(
            (total, entry) => total + entry.gateAllowedBy.length,
            0
          )
          const expectedCount = expectedSlackCount + expectedTeamsKeys.length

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
          // S-c: a Slack delivery is answered `ignored` only when the gate refuses it, never
          // as a repeat; a Teams key is handed off once per process and every other
          // delivery of it in that process is answered `ignored`.
          for (const [index, origin] of real.origins.entries()) {
            if (origin.medium !== 'slack') continue
            if (modelPassesGate(origin.delivery)) {
              expect(responses[index]).toEqual({ status: 200, body: { ok: true } })
            } else {
              expect(responses[index]).toEqual({ status: 200, body: { ok: true, ignored: true } })
              slackGateIgnored += 1
            }
          }
          for (const indexes of teamsGroups.values()) {
            const ignored = indexes.filter(
              index => (responses[index]!.body as { ignored?: boolean }).ignored === true
            )
            expect(ignored).toHaveLength(indexes.length - 1)
            for (const index of ignored) {
              expect(responses[index]).toEqual({ status: 200, body: { ok: true, ignored: true } })
            }
            teamsRepeatsIgnored += ignored.length
          }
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
          // checks answered: one per admitted delivery, each with that delivery's content.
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
            expect(keyHandoffs).toHaveLength(entry.gateAllowedBy.length)
            expect(keyHandoffs.map(handoff => String(handoff.body.content)).sort()).toEqual(
              [...entry.contents].sort()
            )
            repeatedDeliveriesHandedOff += keyHandoffs.length - 1
          }
          const actualTeamsKeys = teamsHandoffs.map(
            handoff => `${handoffChannelRef(handoff)} ${String(handoff.body.providerEventId)}`
          )
          expect([...actualTeamsKeys].sort()).toEqual([...expectedTeamsKeys].sort())

          for (const handoff of slackHandoffs) {
            const entry = expected.get(
              `${handoffChannelRef(handoff)} ${String(handoff.body.providerEventId)}`
            )!
            const { target, message } = entry
            // Outside a DM, whatever the stored option and the thread state, a top-level
            // hand-off needs the target bot's own mention or a text approval command.
            if (!message.dm) {
              expect(
                message.text.includes(mention(target.botUserId)) ||
                  modelIsCommand(message.text, target.botUserId)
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
        examples: [
          // Every run of the file hands off a Slack retry: the first delivery of a message
          // to an open target gets its answer, then Slack retries the same envelope with
          // retry header 1, which the reader hands off too.
          [
            {
              gatedA: false,
              gatedB: false,
              threadState: 'sole' as const,
              messages: [{ text: `${mention(BOT_A_USER_ID)} status please`, dm: false }],
              commands: [
                new DeliverSlackMessage(0, 'A', 'message'),
                new SettleDeliveries(exampleScheduler),
                new RetrySlackDelivery(0),
              ],
              scheduler: exampleScheduler,
            },
          ],
          // Every run of the file restarts the reader: a Teams event marked by the first
          // process is handed off again by the second, which then answers its repeat
          // `ignored`.
          [
            {
              gatedA: false,
              gatedB: false,
              threadState: 'sole' as const,
              messages: [{ text: 'status of the nightly build please', dm: false }],
              commands: [
                new DeliverTeamsActivity(0, 0),
                new RestartReader(),
                new DeliverTeamsActivity(0, 2),
                new DeliverTeamsActivity(0, 0),
              ],
              scheduler: fc.schedulerFor([]),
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
    // Liveness witnesses for S-c: some key was handed off more than once, the gate answered
    // some Slack delivery `ignored`, some Teams repeat was answered `ignored`, and the
    // reader restarted.
    expect(repeatedDeliveriesHandedOff).toBeGreaterThan(0)
    expect(slackGateIgnored).toBeGreaterThan(0)
    expect(teamsRepeatsIgnored).toBeGreaterThan(0)
    expect(restarts).toBeGreaterThan(0)
    // Liveness witness for SF-10: some run answered `sole` to every top-level message.
    expect(soleRuns).toBeGreaterThan(0)
  }, 120_000)
})

// ---------------------------------------------------------------------------
// PR01 X5, X6: every acted-on Slack delivery is handed off once or refused 429, and its
// answer is a function of the hand-off result and the retry number only
// ---------------------------------------------------------------------------

/**
 * What the fake channel-reader answers to every hand-off of one event, from the answers r8's
 * channel-reader gives (it never answers `transient` or `provider_event_in_flight`):
 * - `ok`: accepted (a message or click is queued);
 * - `definitive`: a 400 refusal;
 * - `saturated`: 429 `conversation_queue_saturated`, a full conversation queue
 *   (channel-reader/src/main.ts:1658, :1680); only a message or a click is queued, so
 *   an enrollment hand-off gets the 400 instead;
 * - `unavailable`: the 503 `slack_adapter_unavailable` refusal before acceptance (X205
 *   for a message or a click, main.ts:1805, :1818; the enrollment check, :1991);
 * - `drop`: the connection closes with no answer;
 * - `hang`: no answer at all; the reader stops waiting at the end of its budget.
 * Its `500`, for a handler that threw, is covered in server.slackAck.test.ts.
 */
type AckAnswer = 'ok' | 'definitive' | 'saturated' | 'unavailable' | 'drop' | 'hang'
/**
 * The retry header a delivery carries: none, a number Slack sends, a number above Slack's
 * last retry, or a malformed value.
 */
type AckRetryHeader = 'absent' | '0' | '1' | '2' | '3' | '7' | 'malformed'
type AckKind = 'message' | 'twin' | 'click' | 'enrollment'

const ACK_RETRYABLE = new Set<AckAnswer>(['unavailable', 'drop', 'hang'])
/** A hang is rare in generated runs: each one holds its run for the whole budget. */
const ackAnswerArb: fc.Arbitrary<AckAnswer> = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom<AckAnswer>('ok', 'definitive', 'saturated') },
  { weight: 4, arbitrary: fc.constantFrom<AckAnswer>('unavailable', 'drop') },
  { weight: 1, arbitrary: fc.constant<AckAnswer>('hang') }
)
/** How late after its budget the reader may answer a delivery whose hand-off hung. */
const ACK_HANG_MARGIN_MS = 250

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

/**
 * One event of the run: its tag, which every hand-off of it carries, what channel-reader
 * answers to its hand-offs, and its envelopes.
 */
type AckEvent = {
  kind: 'message' | 'click' | 'enrollment'
  tag: string
  answer: AckAnswer
  /** Envelopes, as Slack sends each one again on a retry; a message also has its twin. */
  envelope: Record<string, unknown>
  twin?: Record<string, unknown>
}

type AckDelivery = {
  event: AckEvent
  kind: AckKind
  retry: AckRetryHeader
  /** The URL spelling of the run's channel the delivery used. */
  target: FakeSlackTarget
  sentAt: number
}

type AckResponse = { status: number; body: unknown; answeredAt: number }
type AckModel = { events: AckEvent[]; deliveries: AckDelivery[] }
type AckReal = { pending: Array<Promise<AckResponse>> }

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
 * C0's answer to a well-formed delivery that was handed off: 503 after a retryable
 * hand-off unless the delivery is capped, 200 otherwise. Nothing else decides it.
 */
function modelAnswer(event: AckEvent, retryNum: number): { status: number; body: unknown } {
  if (ACK_RETRYABLE.has(event.answer) && !modelCapped(event, retryNum)) {
    return { status: 503, body: { error: 'channel_reader_retry' } }
  }
  return { status: 200, body: { ok: true } }
}

/** The event tag of a hand-off as the fake channel-reader received it. */
function handoffTag(body: Record<string, unknown>): string {
  if (body.kind === 'slack.enrollment') return String(body.nonce)
  return String(String(body.content).split(' ').at(-1))
}

/**
 * The rate-limit bucket a delivery spends: the reader keys it by the channel control-api
 * resolved (pr01-slack-accept-mark X8), so a target id and its alias share one bucket.
 */
function modelBucketKey(target: FakeSlackTarget): string {
  return channelRef(target)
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
 * One channel per run, each with two URL spellings (a target id and its alias), so each run
 * starts with empty rate-limit buckets.
 */
const ACK_RUN_TARGETS: Array<[FakeSlackTarget, FakeSlackTarget]> = Array.from(
  { length: 200 },
  (_, run) => {
    const target = {
      ...ACK_TARGET,
      targetId: `${ACK_TARGET.targetId}-run-${run}`,
      name: `${ACK_TARGET.name}-run-${run}`,
    }
    return [target, aliasOf(target)]
  }
)
/** Fewer than a run can send, so the limiter refuses some deliveries. */
const ACK_BUCKET_CAPACITY = 5

let ackReaderBaseUrl = ''
let ackTargets: [FakeSlackTarget, FakeSlackTarget] = ACK_RUN_TARGETS[0]!

function postAck(
  payload: Record<string, unknown>,
  kind: AckKind,
  retry: AckRetryHeader,
  target: FakeSlackTarget
): Promise<AckResponse> {
  const form = kind === 'click'
  return fetch(`${ackReaderBaseUrl}/webhooks/slack/${encodeURIComponent(target.targetId)}`, {
    method: 'POST',
    headers: {
      'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
      ...ackHeaders(retry),
    },
    body: form
      ? new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
      : JSON.stringify(payload),
  }).then(async response => ({
    status: response.status,
    body: await response.json(),
    answeredAt: Date.now(),
  }))
}

class DeliverAck implements fc.AsyncCommand<AckModel, AckReal> {
  constructor(
    readonly eventIndex: number,
    readonly twin: boolean,
    readonly retry: AckRetryHeader,
    readonly spelling: 0 | 1
  ) {}
  check(): boolean {
    return true
  }
  async run(model: AckModel, real: AckReal): Promise<void> {
    const event = model.events[this.eventIndex % model.events.length]!
    const kind: AckKind = event.kind === 'message' && this.twin ? 'twin' : event.kind
    const payload = kind === 'twin' ? event.twin! : event.envelope
    const target = ackTargets[this.spelling]
    model.deliveries.push({ event, kind, retry: this.retry, target, sentAt: Date.now() })
    real.pending.push(postAck(payload, kind, this.retry, target))
  }
  toString(): string {
    return `deliver(event ${this.eventIndex}, ${this.twin ? 'twin' : 'own'}, ${this.retry}, spelling ${this.spelling})`
  }
}

const ackCommandsArb = fc.commands(
  [
    fc
      .tuple(
        fc.nat(),
        fc.boolean(),
        fc.constantFrom<AckRetryHeader>('absent', '0', '1', '2', '3', '7', 'malformed'),
        fc.constantFrom<0 | 1>(0, 1)
      )
      .map(([index, twin, retry, spelling]) => new DeliverAck(index, twin, retry, spelling)),
  ],
  { maxCommands: 12 }
)

describe('slack answers from the hand-off result and the retry number', () => {
  let controlApi: FakeControlApi
  let channelReader: FakeChannelReader
  let reader: http.Server
  let eventSequence = 0

  beforeAll(async () => {
    const { createServer } = await import('../src/server.js')
    controlApi = await startFakeControlApi({ slackTargets: ACK_RUN_TARGETS.flat() })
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
  function ackEvents(specs: Array<{ kind: AckEvent['kind']; answer: AckAnswer }>): AckEvent[] {
    return specs.map(({ kind, answer }) => {
      eventSequence += 1
      const ts = `${1950000000 + eventSequence}.000400`
      if (kind === 'click') {
        // A tool-approval action value carries a 16-character id.
        const tag = `mdlClick${String(eventSequence).padStart(8, '0')}`
        const value = `tool:a:${tag}`
        return {
          kind,
          tag: value,
          answer,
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
          answer,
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
        answer,
        // Slack's twin envelopes: an app_mention and a message for one post, each with
        // its own event_id and the same client_msg_id.
        envelope: slackHumanEvent({ eventType: 'message', text, ts }),
        twin: slackHumanEvent({ eventType: 'app_mention', text, ts }),
      }
    })
  }

  /**
   * C-c: spends the rest of a bucket with fresh messages through `target`, each handed off
   * at once, and returns how many requests the bucket had counted before.
   */
  async function bucketCount(target: FakeSlackTarget): Promise<number> {
    for (let accepted = 0; accepted <= ACK_BUCKET_CAPACITY; accepted += 1) {
      eventSequence += 1
      const answer = await postAck(
        slackHumanEvent({
          eventType: 'message',
          text: `${mention(BOT_A_USER_ID)} model drain${eventSequence}`,
          ts: `${1950000000 + eventSequence}.000400`,
        }),
        'message',
        'absent',
        target
      )
      if (answer.status === 429) {
        expect(answer.body).toEqual({ error: 'rate_limited' })
        return ACK_BUCKET_CAPACITY - accepted
      }
      expect({ status: answer.status, body: answer.body }).toEqual({
        status: 200,
        body: { ok: true },
      })
    }
    throw new Error(`the bucket of ${target.targetId} never refused a request`)
  }

  it('hands off each acted-on Slack delivery once or refuses it 429, and answers it from the hand-off result and the retry number', async () => {
    let runs = 0
    let bucketChecks = 0
    let handoffsChecked = 0
    let retryAnswers = 0
    let saturatedAnswers = 0
    let hangAnswers = 0
    let malformedRefused = 0
    let rateLimited = 0
    let cappedAnswers = 0
    let cappedClickRefusals = 0
    let repeatsHandedOff = 0
    let spellingsHandedOff = 0
    let sharedBucketChecks = 0
    let runsWithBuckets = 0
    const hangScheduler = fc.schedulerFor([1])
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          events: fc.array(
            fc.record({
              kind: fc.constantFrom<AckEvent['kind']>('message', 'click', 'enrollment'),
              answer: ackAnswerArb,
            }),
            { minLength: 1, maxLength: 3 }
          ),
          commands: ackCommandsArb,
          scheduler: fc.scheduler(),
        }),
        async ({ events, commands, scheduler }) => {
          const runTargets = ACK_RUN_TARGETS[runs]
          if (!runTargets) throw new Error(`no channel left for run ${runs}`)
          runs += 1
          ackTargets = runTargets
          controlApi.slackVerifyCalls.length = 0
          controlApi.slackVerifyRequests.length = 0
          channelReader.handoffs.length = 0
          channelReader.endings.length = 0
          controlApi.setSlackVerifyGate(targetId =>
            scheduler.schedule(Promise.resolve(), `verify ${targetId}`)
          )
          const model: AckModel = { events: ackEvents(events), deliveries: [] }
          channelReader.setResponder(handoff => {
            const tag = handoffTag(handoff.body)
            const event = model.events.find(candidate => candidate.tag === tag)
            if (!event) throw new Error(`a hand-off of no event of the run: ${tag}`)
            const enrollment = handoff.body.kind === 'slack.enrollment'
            if (event.answer === 'hang') return new Promise<never>(() => undefined)
            if (event.answer === 'saturated' && !enrollment) saturatedAnswers += 1
            const response =
              event.answer === 'drop'
                ? ('destroy' as const)
                : event.answer === 'ok'
                  ? { status: 200, body: { ok: true } }
                  : event.answer === 'unavailable'
                    ? enrollment
                      ? ENROLLMENT_ADAPTER_UNAVAILABLE
                      : MESSAGE_ADAPTER_UNAVAILABLE
                    : event.answer === 'saturated' && !enrollment
                      ? QUEUE_SATURATED
                      : { status: 400, body: { ok: false, error: 'invalid_handoff' } }
            return scheduler.schedule(Promise.resolve(response), `answer ${event.answer}`)
          })

          const real: AckReal = { pending: [] }
          await fc.asyncModelRun(() => ({ model, real }), commands)
          await waitUntil(
            () => controlApi.slackVerifyCalls.length === model.deliveries.length,
            `${model.deliveries.length} signature check(s)`
          )
          const responses = await scheduler.waitFor(Promise.all(real.pending))
          controlApi.setSlackVerifyGate(null)
          channelReader.setResponder(null)
          const handoffs = [...channelReader.handoffs]

          const actedOn = new Map<AckEvent, AckDelivery[]>()
          const spentPerBucket = new Map<string, number>()
          for (const [index, delivery] of model.deliveries.entries()) {
            const response = responses[index]!
            // K-1: within the budget of its arrival; a hung hand-off ends at the budget.
            expect(response.answeredAt - delivery.sentAt).toBeLessThan(
              SLACK_ACK_BUDGET_MS + (delivery.event.answer === 'hang' ? ACK_HANG_MARGIN_MS : 0)
            )
            const answer = { status: response.status, body: response.body }
            const retryNum = modelRetryNum(delivery.retry)
            if (retryNum === null) {
              // S-d: a malformed header is refused before the limiter and the hand-off.
              expect(answer).toEqual({ status: 400, body: { error: 'invalid_slack_retry_num' } })
              malformedRefused += 1
              continue
            }
            const bucket = modelBucketKey(delivery.target)
            if (answer.status === 429) {
              expect(answer.body).toEqual({ error: 'rate_limited' })
              rateLimited += 1
              continue
            }
            spentPerBucket.set(bucket, (spentPerBucket.get(bucket) ?? 0) + 1)
            actedOn.set(delivery.event, [...(actedOn.get(delivery.event) ?? []), delivery])
            // S-d: the answer is C0's function of the hand-off result and the retry number.
            expect(answer).toEqual(modelAnswer(delivery.event, retryNum))
            const retryable = ACK_RETRYABLE.has(delivery.event.answer)
            if (answer.status === 503) retryAnswers += 1
            if (retryable && answer.status === 200) cappedAnswers += 1
            if (delivery.event.answer === 'hang') hangAnswers += 1
            if (retryable && delivery.event.kind === 'click' && retryNum >= SLACK_LAST_RETRY_NUM) {
              cappedClickRefusals += 1
            }
          }

          // S-c: exactly one hand-off per delivery the limiter let through, with the
          // delivery's event; none for a malformed header or a 429.
          expect(handoffs).toHaveLength(
            [...actedOn.values()].reduce((total, deliveries) => total + deliveries.length, 0)
          )
          for (const event of model.events) {
            const delivered = actedOn.get(event) ?? []
            expect(handoffs.filter(handoff => handoffTag(handoff.body) === event.tag)).toHaveLength(
              delivered.length
            )
            if (delivered.length > 1) repeatsHandedOff += 1
            if (new Set(delivered.map(delivery => delivery.target.targetId)).size > 1) {
              spellingsHandedOff += 1
            }
            handoffsChecked += delivered.length
          }

          // C-b and C-c: each bucket let through at most its capacity, refused only once
          // spent, and counted each delivery it let through once.
          const touched = new Map<string, FakeSlackTarget>()
          for (const delivery of model.deliveries) {
            if (modelRetryNum(delivery.retry) === null) continue
            touched.set(modelBucketKey(delivery.target), delivery.target)
          }
          // X8: one channel per run, so a run that reached the limiter touched one bucket.
          expect(touched.size).toBeLessThanOrEqual(1)
          if (touched.size > 0) runsWithBuckets += 1
          for (const [bucket, target] of touched) {
            const reached = model.deliveries.filter(
              delivery =>
                modelRetryNum(delivery.retry) !== null && modelBucketKey(delivery.target) === bucket
            ).length
            const spent = spentPerBucket.get(bucket) ?? 0
            expect(spent).toBe(Math.min(reached, ACK_BUCKET_CAPACITY))
            expect(await bucketCount(target)).toBe(spent)
            bucketChecks += 1
            // X8: both spellings of the channel reached this one bucket.
            const spellings = new Set(
              model.deliveries
                .filter(
                  delivery =>
                    modelRetryNum(delivery.retry) !== null &&
                    modelBucketKey(delivery.target) === bucket
                )
                .map(delivery => delivery.target.targetId)
            )
            if (spellings.size > 1) sharedBucketChecks += 1
          }
        }
      ),
      {
        numRuns: 80,
        // Every run of the file hands off a message whose hand-off hangs past the wait.
        examples: [
          [
            {
              events: [{ kind: 'message', answer: 'hang' }],
              commands: [new DeliverAck(0, false, 'absent', 0)],
              scheduler: hangScheduler,
            },
          ],
        ],
      }
    )
    // Liveness witnesses: the runs saw hand-offs, 503 answers, 429 queue refusals, hung
    // hand-offs, refused headers, limiter refusals, repeats and both spellings handed off.
    expect(handoffsChecked).toBeGreaterThan(0)
    expect(retryAnswers).toBeGreaterThan(0)
    expect(saturatedAnswers).toBeGreaterThan(0)
    expect(hangAnswers).toBeGreaterThan(0)
    expect(malformedRefused).toBeGreaterThan(0)
    expect(rateLimited).toBeGreaterThan(0)
    expect(repeatsHandedOff).toBeGreaterThan(0)
    expect(spellingsHandedOff).toBeGreaterThan(0)
    // Retry-cap witnesses: capped deliveries answered 200 after a retryable hand-off, and
    // clicks with a forged header 3 or 7 still got 503.
    expect(cappedAnswers).toBeGreaterThan(0)
    expect(cappedClickRefusals).toBeGreaterThan(0)
    // C-c witness: every bucket a run touched was counted, and some were reached through
    // both spellings of their channel.
    expect(runsWithBuckets).toBeGreaterThan(0)
    expect(bucketChecks).toBe(runsWithBuckets)
    expect(sharedBucketChecks).toBeGreaterThan(0)
  }, 180_000)
})

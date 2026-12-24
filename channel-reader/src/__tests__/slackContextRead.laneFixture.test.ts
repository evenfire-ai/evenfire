/**
 * PR11 E2E-0, M1-M6: the Slack bot identity lane's context fixtures
 * (scripts/e2e/fake-slack-provider/envelopes.json), replayed without a cluster.
 * The lane's fake Slack provider (`server.cjs` `serve`) answers over HTTP; a
 * real SlackAdapter per app, with the real Slack WebClient rooted at the fake,
 * supplies the pages, the `users.info` lookups and the names of
 * `readSlackContext`, bound as `main.ts` binds them. Only the sender classification (control-api through
 * mcp-host) is a stub, built like control-api's answer from the fixture's
 * directory. Every context scenario must give exactly what envelopes.json
 * expects (`expectForwards`, `expectContext`, `expectNames`,
 * `expectReadFailure`, `expectSlackCalls`), checked as `evaluate.cjs` checks the lane's run, so a
 * fixture that drifts from channel-reader fails here before a cluster run.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { SlackAdapter } from '../channels/slack'
import { DEFAULT_SLACK_CONTEXT_MAX_MESSAGES } from '../config'
import {
  type SlackChannelContextV1,
  type SlackContextReadResult,
  type SlackContextSendersRequest,
  readSlackContext,
  slackContextFailureReplyText,
  slackContextReadKind,
} from '../slackContextRead'
import { type SlackConversation, slackMentionedIds } from '../slackNames'
import {
  type ContextSendersDirectory,
  contextSendersAnswer,
} from './fixtures/contextSendersAnswers'

/** The fake's Web API root, set once it listens; every WebClient is rooted there. */
const fakeSlack = vi.hoisted(() => ({ apiUrl: null as string | null }))

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

// channel-reader has no setting for the Slack API root (the lane redirects its
// https calls with slack-api-redirect.mjs), so the real WebClient is given the
// fake's root here, with the adapter's own options otherwise unchanged.
vi.mock('@slack/web-api', async importOriginal => {
  const actual = await importOriginal<typeof import('@slack/web-api')>()
  class FakeRootedWebClient extends actual.WebClient {
    constructor(token?: string, options: import('@slack/web-api').WebClientOptions = {}) {
      if (!fakeSlack.apiUrl) throw new Error('the fake Slack provider is not listening yet')
      super(token, { ...options, slackApiUrl: fakeSlack.apiUrl })
    }
  }
  return { ...actual, WebClient: FakeRootedWebClient }
})

type AppKey = 'A' | 'B'
const APP_KEYS: readonly AppKey[] = ['A', 'B']

type SlackEvent = {
  type: string
  channel: string
  ts: string
  thread_ts?: string
  user: string
  text: string
}
type Delivery = { app: AppKey; expect: string; payload: { event: SlackEvent } }
type ExpectedContext = {
  scope: string
  authors: unknown[]
  omittedOutside: number
  omittedEarlier: number
  unmentioned?: true
}
type Scenario = {
  name: string
  deliveries: Delivery[]
  expectForwards?: number
  expectContext?: ExpectedContext
  expectNames?: {
    sender: string
    authors: string[]
    channels: string[]
    lookups: string[]
    conversation: SlackConversation | null
  }
  expectReadFailure?: string
  expectReplyAsk?: 'message'
  expectSlackCalls?: { history: number; replies: number; usersInfo: string[] }
}
type Fixture = {
  fixtureEpochSeconds: number
  workspace: { teamId: string; users: Record<string, unknown> }
  apps: Record<AppKey, { botUserId: string }>
  scenarios: Scenario[]
  context: { readableExternalBots: string[] }
}
type AppsConfig = {
  readerOrigin: string
  apps: Record<AppKey, { token: string; signingSecret: string; namespace: string; name: string }>
}
type FakeProvider = {
  serve(fixture: Fixture, apps: AppsConfig, port: number, runEpoch: number): Server
  validateAppsConfig(apps: AppsConfig): AppsConfig
  shiftEnvelope(
    payload: Delivery['payload'],
    fixtureEpochSeconds: number,
    runEpoch: number
  ): Delivery['payload']
  slackProviderEventId(payload: Delivery['payload']): string
  replyClass(text: string): string
  replyAsk(text: string): 'message' | undefined
}

const LANE_DIR = resolve(__dirname, '../../../scripts/e2e/fake-slack-provider')
const provider = require(resolve(LANE_DIR, 'server.cjs')) as FakeProvider
const fixture = JSON.parse(readFileSync(resolve(LANE_DIR, 'envelopes.json'), 'utf8')) as Fixture
const runEpoch = Math.floor(Date.now() / 1000)

/** One record of the fake's JSON log (its reads, lookups and chat posts). */
type FakeRecord = {
  event: string
  app?: AppKey | null
  ok?: boolean
  error?: string
  method?: string
  user?: string
  channel?: string
}

/** One context read: the first hand-off of each (app, provider event) of a scenario. */
type ReadOutcome = {
  app: AppKey
  event: SlackEvent
  result: SlackContextReadResult
  senderCalls: SlackContextSendersRequest[]
  records: FakeRecord[]
}

function fakeApp(key: AppKey) {
  const id = key.toLowerCase()
  return {
    token: `xoxb-fake-${id}-${randomBytes(8).toString('hex')}`,
    signingSecret: randomBytes(16).toString('hex'),
    namespace: 'channels',
    name: `lane-slack-${id}`,
  }
}

/**
 * Who control-api links, recognises as an Evenfire bot, or allowlists in the
 * lane, as seen by the app that reads: the fixture's linked humans (the lane
 * links them by email), the other app's bot, and the channel's allowlist.
 */
function laneDirectory(app: AppKey): ContextSendersDirectory {
  const other: AppKey = app === 'A' ? 'B' : 'A'
  return {
    members: Object.keys(fixture.workspace.users),
    thisBot: fixture.apps[app].botUserId,
    evenfireBots: [fixture.apps[other].botUserId],
    readableExternalBots: fixture.context.readableExternalBots,
  }
}

/** Whether the event mentions the app that got it, as the reader tells channel-reader. */
function mentionsApp(read: ReadOutcome): boolean {
  return read.event.text.includes(`<@${fixture.apps[read.app].botUserId}>`)
}

/**
 * The lane-witness shape of a forwarded context (slack-api-redirect.mjs);
 * `main.ts` adds `unmentioned` to what `readSlackContext` returns.
 */
function witnessContext(context: SlackChannelContextV1, mentioned: boolean): ExpectedContext {
  return {
    scope: context.scope,
    authors: context.messages.map(message =>
      message.root === true
        ? [message.author, message.authorId, true]
        : [message.author, message.authorId]
    ),
    omittedOutside: context.omittedOutside,
    omittedEarlier: context.omittedEarlier,
    ...(mentioned ? {} : { unmentioned: true as const }),
  }
}

const contextScenarios = fixture.scenarios.filter(scenario => scenario.expectForwards !== undefined)

describe('the Slack lane context fixtures through readSlackContext', () => {
  let server: Server
  let apps: AppsConfig
  const fakeLog: FakeRecord[] = []
  const adapters = new Map<AppKey, SlackAdapter>()
  const outcomes = new Map<string, ReadOutcome[]>()

  beforeAll(async () => {
    // The fake logs one JSON line per call; the lane reads the same lines from
    // its pod log. Other console.log output (the adapter's) is dropped.
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      if (typeof args[0] !== 'string' || !args[0].startsWith('{')) return
      const record = JSON.parse(args[0]) as FakeRecord
      if (typeof record.event === 'string') fakeLog.push(record)
    })
    apps = provider.validateAppsConfig({
      readerOrigin: 'http://reader.example.test',
      apps: { A: fakeApp('A'), B: fakeApp('B') },
    })
    server = provider.serve(fixture, apps, 0, runEpoch)
    await new Promise<void>((resolveListen, reject) => {
      server.once('listening', resolveListen)
      server.once('error', reject)
    })
    const root = new URL('http://localhost/api/')
    root.port = String((server.address() as AddressInfo).port)
    fakeSlack.apiUrl = root.href

    for (const app of APP_KEYS) {
      const adapter = new SlackAdapter()
      await adapter.connect({ slackBotToken: apps.apps[app].token })
      adapters.set(app, adapter)
    }

    for (const scenario of contextScenarios) {
      const reads: ReadOutcome[] = []
      const seen = new Set<string>()
      for (const delivery of scenario.deliveries) {
        if (delivery.expect !== 'handoff') continue
        // channel-reader drops a later hand-off of the same provider event to
        // the same app as an `accepted:` duplicate before any read.
        const key = `${delivery.app}:${provider.slackProviderEventId(delivery.payload)}`
        if (seen.has(key)) continue
        seen.add(key)
        const event = provider.shiftEnvelope(
          delivery.payload,
          fixture.fixtureEpochSeconds,
          runEpoch
        ).event
        const kind = slackContextReadKind({
          channelId: event.channel,
          inboundThreadTs: event.thread_ts,
          messageTs: event.ts,
        })
        if (kind === 'none') throw new Error(`${scenario.name}: a hand-off with no context read`)
        const adapter = adapters.get(delivery.app)!
        const senderCalls: SlackContextSendersRequest[] = []
        const logStart = fakeLog.length
        const result = await readSlackContext(
          {
            kind,
            channelId: event.channel,
            inboundThreadTs: event.thread_ts ?? null,
            messageTs: event.ts,
            maxMessages: DEFAULT_SLACK_CONTEXT_MAX_MESSAGES,
            providerTarget: {
              hostRef: 'chatllm',
              communicationChannelNamespace: apps.apps[delivery.app].namespace,
              communicationChannelName: apps.apps[delivery.app].name,
            },
            providerWorkspaceId: fixture.workspace.teamId,
            senderId: event.user,
            text: event.text,
          },
          {
            readThread: adapter.readThread.bind(adapter),
            readHistory: adapter.readHistory.bind(adapter),
            contextSenders: async request => {
              senderCalls.push(request)
              return {
                ok: true,
                answer: contextSendersAnswer(request.senderIds, laneDirectory(delivery.app)),
              }
            },
            userAccounts: adapter.readUserAccounts.bind(adapter),
          },
          adapter.lookUpNames.bind(adapter)
        )
        reads.push({
          app: delivery.app,
          event,
          result,
          senderCalls,
          records: fakeLog.slice(logStart),
        })
      }
      outcomes.set(scenario.name, reads)
    }
  })

  afterAll(async () => {
    for (const adapter of adapters.values()) await adapter.disconnect()
    fakeSlack.apiUrl = null
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolveClose, reject) =>
        server.close(err => (err ? reject(err) : resolveClose()))
      )
    }
    vi.restoreAllMocks()
  })

  it('connects both apps through the fake and reads every context scenario', () => {
    for (const app of APP_KEYS) {
      expect(adapters.get(app)!.connectedTeamId(), `app ${app} connected`).toBe(
        fixture.workspace.teamId
      )
      expect(fakeLog).toContainEqual(expect.objectContaining({ event: 'auth.test', app, ok: true }))
    }
    // Liveness: every context scenario of the fixture was replayed, with at
    // least one read, each of which reached the fake.
    expect(contextScenarios.length).toBeGreaterThan(0)
    expect([...outcomes.keys()]).toEqual(contextScenarios.map(scenario => scenario.name))
    for (const scenario of contextScenarios) {
      const reads = outcomes.get(scenario.name)!
      expect(reads.length, `${scenario.name}: reads`).toBeGreaterThan(0)
      for (const read of reads) {
        expect(
          read.records.filter(
            record =>
              record.event === 'conversations.history' || record.event === 'conversations.replies'
          ).length,
          `${scenario.name}: app ${read.app} read Slack through the fake`
        ).toBeGreaterThan(0)
      }
    }
  })

  it.each(contextScenarios.map(scenario => [scenario.name, scenario] as const))(
    '%s',
    (_name, scenario) => {
      const reads = outcomes.get(scenario.name)!
      const forwards = reads.filter(read => read.result.ok)
      const failures = reads.flatMap(read => (read.result.ok ? [] : [read.result.reason]))

      // expectForwards and expectContext: each forward carries the context the
      // lane's witness line must show.
      expect(forwards).toHaveLength(scenario.expectForwards!)
      for (const forward of forwards) {
        if (!forward.result.ok) throw new Error('unreachable: filtered on ok')
        const { channelContext, names } = forward.result
        expect(witnessContext(channelContext, mentionsApp(forward))).toEqual(scenario.expectContext)
        // expectNames, and no mention token left in what the model reads.
        if (scenario.expectNames) {
          expect([
            names.labelOf(forward.event.user),
            ...channelContext.messages.map(message => message.authorName),
          ]).toEqual([scenario.expectNames.sender, ...scenario.expectNames.authors])
          expect(names.conversation()).toEqual(scenario.expectNames.conversation)
        }
        expect(forward.event.text.includes('<@')).toBe(!scenario.expectContext?.unmentioned)
        for (const text of [
          names.replaceMentions(forward.event.text),
          ...channelContext.messages.map(message => message.text),
        ]) {
          expect(text).not.toMatch(/<[@#!]/)
        }
      }

      // expectReadFailure: one failure, whose reply the fake classifies as the
      // lane's verdict does; no sender classification is asked for. Otherwise no
      // failure reply.
      if (scenario.expectReadFailure) {
        expect(failures).toEqual([scenario.expectReadFailure])
        // The reply channel-reader posts (main.ts sendReply), as the fake's chat
        // log classifies it.
        const reply = slackContextFailureReplyText(failures[0]!, mentionsApp(reads[0]!))
        expect(provider.replyClass(reply)).toBe(`context_read_failed:${scenario.expectReadFailure}`)
        expect(provider.replyAsk(reply)).toBe(scenario.expectReplyAsk)
        expect(reads.flatMap(read => read.senderCalls)).toEqual([])
      } else {
        expect(failures).toEqual([])
      }

      // The classification call that had to precede a context naming senders
      // names all of them (the lane's lane_context_senders harness check).
      const senders = (scenario.expectContext?.authors ?? []).map(
        author => (author as [string, string])[1]
      )
      if (senders.length) {
        expect(
          reads.some(read =>
            read.senderCalls.some(call => senders.every(id => call.senderIds.includes(id)))
          ),
          `${scenario.name}: a classification call names every author`
        ).toBe(true)
      }

      const records = reads.flatMap(read => read.records)
      const lookedUp = records
        .filter(record => record.event === 'users.info' && record.method === 'POST')
        .map(record => record.user)
        .sort()
      for (const channel of scenario.expectNames?.channels ?? []) {
        expect(records).toContainEqual(
          expect.objectContaining({ event: 'conversations.info', channel, ok: true })
        )
      }
      const calls = scenario.expectSlackCalls
      const accountChecks = new Set(calls?.usersInfo)
      // The other lookups ask for a name, and only of the sender, an included
      // author of this scenario, or an account its own messages mention.
      const nameable = new Set([
        ...senders,
        ...reads.map(read => read.event.user),
        ...reads.flatMap(read => slackMentionedIds([read.event.text]).userIds),
      ])
      for (const user of lookedUp) {
        expect(accountChecks.has(user!) || nameable.has(user!), user).toBe(true)
      }
      if (calls) {
        // The reads of the scenario's own channel, as the lane counts them.
        const channel = scenario.deliveries[0]!.payload.event.channel
        const channelReads = (method: string) =>
          records.filter(record => record.event === method && record.channel === channel)
        const history = channelReads('conversations.history')
        const replies = channelReads('conversations.replies')
        expect(history).toHaveLength(calls.history)
        expect(replies).toHaveLength(calls.replies)
        const answer = scenario.expectReadFailure
          ? { ok: false, error: scenario.expectReadFailure }
          : { ok: true }
        for (const read of [...history, ...replies]) {
          expect({ ok: read.ok, ...(answer.ok ? {} : { error: read.error }) }).toEqual(answer)
        }
        // The account checks, once each: exactly the expected ids.
        expect(lookedUp.filter(user => accountChecks.has(user!))).toEqual(
          [...calls.usersInfo].sort()
        )
      } else {
        // A scenario that names no Slack calls reads a context with no sender
        // to check (its expectContext has no author).
        expect(scenario.expectContext?.authors ?? []).toEqual([])
      }
    }
  )

  it('asks for the listed names, and for no other', () => {
    const checked = new Set(contextScenarios.flatMap(s => s.expectSlackCalls?.usersInfo ?? []))
    const listed = new Set(contextScenarios.flatMap(s => s.expectNames?.lookups ?? []))
    const asked = fakeLog
      .filter(record => record.event === 'users.info' && record.method === 'POST')
      .map(record => record.user!)
    expect(new Set(asked.filter(user => !checked.has(user)))).toEqual(listed)
  })
})

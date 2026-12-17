import { afterEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { SlackAdapter } from '../channels/slack'
import { TelegramAdapter } from '../channels/telegram'
import type { ResolvedCredentials } from '../credentials'
import { ChannelReader, type ChannelReaderOptions } from '../main'
import type { MessageResponse } from '../rpcClient'
import { initializeFromResolver } from '../testSupport/channelAdapterBinding'
import type { AdapterCredentials, ChannelAdapter, CommunicationChannelCRD } from '../types'
import type { NotificationPollTarget } from '../workflowApprovalProviderChannels'

vi.mock('../progressClient', () => ({
  createProgressStream: vi.fn(),
}))

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

/**
 * Model test of the workflow approval poll targets across the reader's
 * lifecycle: the start's adapter initialization, restarts, poll cycles and one
 * stop, with `fc.scheduler()` ordering every adapter connect and disconnect and
 * every delivery fetch, so a stop or a restart lands in each await of a run or
 * a poll. The real ChannelReader and coordinator run; the adapters' network
 * calls, the credentials resolver and the delivery client are fakes.
 *
 * Checked on every claim: the claim matches a target of the list installed by
 * the last build, through the channel's own adapter, and no shutdown began
 * after that build. Checked on every build: the targets are exactly the
 * channels the run bound and connected (Slack: with a team), and each other
 * channel gets exactly one exclusion line. Checked at rest: the list is the
 * last build's when no shutdown followed it, otherwise empty, and no exclusion
 * line was written outside a build.
 *
 * A stop that overlaps a restart before the restart's adapter initialization
 * starts (its credential reads, its drain or its own shutdown) is excluded: that window is accepted
 * as is and described at the reader's generation field.
 */

type ChannelParams = {
  present: boolean
  hasToken: boolean
  /** Slack only: the team `auth.test` returns; null or '' means none. */
  team: string | null
}

type Params = { channels: ChannelParams[]; startThrowAt: number | null }

const POOL: Array<{ name: string; medium: 'telegram' | 'slack' }> = [
  { name: 'tg-0', medium: 'telegram' },
  { name: 'sl-0', medium: 'slack' },
  { name: 'tg-1', medium: 'telegram' },
  { name: 'sl-1', medium: 'slack' },
]

/**
 * `revision` changes the spec without changing the channel's claim. The faked
 * `connect` leaves every adapter unable to send (`canDeliver()` false), so a
 * restart swaps the adapters even when their plan stays the same.
 */
function channelCrd(entry: (typeof POOL)[number], revision: number): CommunicationChannelCRD {
  return entry.medium === 'telegram'
    ? {
        name: entry.name,
        namespace: 'channels',
        spec: {
          hostRef: 'chatllm',
          telegram: [{ channelId: `chat-${entry.name}`, userIds: [`${123456 + revision}`] }],
        },
      }
    : {
        name: entry.name,
        namespace: 'channels',
        spec: { hostRef: 'chatllm', slackSettings: { botHandle: `bot-${entry.name}-${revision}` } },
      }
}

function tokenOf(name: string): string {
  return `fixture-${name}-token`
}

function expectedClaim(entry: (typeof POOL)[number], team: string | null) {
  return entry.medium === 'telegram'
    ? {
        medium: 'telegram',
        providerChannelIds: [`chat-${entry.name}`],
        providerWorkspaceId: null,
        hostRef: 'chatllm',
      }
    : {
        medium: 'slack',
        providerChannelIds: [],
        providerWorkspaceId: team,
        communicationChannelRef: `channels/${entry.name}`,
        hostRef: 'chatllm',
      }
}

type Run = {
  id: number
  throwAt: number | null
  connectCalls: number
  /** Channel name to the adapter whose connect resolved in this run. */
  connected: Map<string, ChannelAdapter>
  installs: number
  ended: boolean
}

type Event = { kind: 'shutdown' } | { kind: 'install'; targets: readonly NotificationPollTarget[] }

const completedResponse: MessageResponse = {
  success: true,
  status: 'completed',
  response: 'ok',
}

function rpcClient(): NonNullable<ChannelReaderOptions['rpcClient']> {
  return {
    healthCheck: vi.fn(async () => true),
    sendMessage: vi.fn(async () => completedResponse),
    getBaseUrl: vi.fn(() => 'http://mcp-host.test'),
    getTaskResult: vi.fn(async () => completedResponse),
    sendApproval: vi.fn(async () => ({ success: true as const })),
    sendDenial: vi.fn(async () => ({ success: true as const })),
    sendWorkflowApprovalDecision: vi.fn(async () => ({ success: true })),
    resolveWorkflowApproval: vi.fn(async () => null),
    fetchDeliveries: vi.fn(async () => []),
    acknowledge: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    confirmTelegramChallenge: vi.fn(async () => ({
      ok: true as const,
      accountId: 'account-1',
      userEmail: 'user@example.com',
    })),
    getCronResults: vi.fn(async () => []),
    acknowledgeCronResult: vi.fn(async () => undefined),
  }
}

class World {
  readonly reader: ChannelReader
  readonly events: Event[] = []
  readonly runs: Run[] = []
  readonly violations: string[] = []
  readonly ops: Array<Promise<unknown>> = []
  currentRun: Run | null = null
  inSync: 'init' | 'shutdown' | null = null
  initSyncSets = 0
  loopBusy = false
  restartBeforeInit = false
  stopStarted = false
  rejectNextDisconnect = false
  pendingThrowAt: number | null = null
  /** Raised by a restart whose CommunicationChannels changed. */
  revision = 0
  claims = 0
  rejectedDisconnects = 0
  expectedSkipLines = 0
  private targets: readonly NotificationPollTarget[] = []
  private readonly present: Array<(typeof POOL)[number]>
  private readonly adapterChannel = new Map<ChannelAdapter, string>()

  constructor(
    readonly s: fc.Scheduler,
    readonly params: Params
  ) {
    this.present = POOL.filter((_, index) => params.channels[index]!.present)
    const channels = () => this.present.map(entry => channelCrd(entry, this.revision))
    const credentials: Record<string, ResolvedCredentials> = {}
    this.present.forEach(entry => {
      const index = POOL.indexOf(entry)
      if (!params.channels[index]!.hasToken) return
      credentials[entry.name] =
        entry.medium === 'telegram'
          ? { telegramBotToken: tokenOf(entry.name) }
          : { slackBotToken: tokenOf(entry.name) }
    })
    this.reader = new ChannelReader({
      rpcClient: rpcClient(),
      channels: channels(),
      credentialsResolver: {
        resolve: async (channel: CommunicationChannelCRD) => credentials[channel.name] ?? {},
      },
      notificationDeliveryClient: {
        fetchDeliveries: (claim: unknown) => this.onFetch(claim),
        acknowledge: async () => undefined,
        fail: async () => undefined,
      },
    })
    ;(this.reader as unknown as { watcher: unknown }).watcher = {
      getChannels: channels,
      stopWatch: () => undefined,
    }
    this.instrumentReader()
  }

  private instrumentReader(): void {
    const reader = this.reader as unknown as {
      notificationPollTargets: readonly NotificationPollTarget[]
      initializeAdapters: (resolved: Map<string, ResolvedCredentials>) => Promise<void>
      shutdownAdapters: () => Promise<void>
    }
    this.targets = reader.notificationPollTargets
    Object.defineProperty(reader, 'notificationPollTargets', {
      configurable: true,
      get: () => this.targets,
      set: (value: readonly NotificationPollTarget[]) => {
        this.targets = value
        if (this.inSync === 'shutdown') return
        if (this.inSync === 'init') {
          // The first set of a run is its reset; a second set in the same
          // synchronous step is a build that ran before the run's first await.
          this.initSyncSets += 1
          if (this.initSyncSets === 1) return
        }
        this.onInstall(value)
      },
    })

    const initialize = reader.initializeAdapters.bind(reader)
    reader.initializeAdapters = resolved => {
      const run: Run = {
        id: this.runs.length,
        throwAt: this.pendingThrowAt,
        connectCalls: 0,
        connected: new Map(),
        installs: 0,
        ended: false,
      }
      this.pendingThrowAt = null
      this.runs.push(run)
      this.currentRun = run
      this.restartBeforeInit = false
      this.inSync = 'init'
      this.initSyncSets = 0
      let promise: Promise<void>
      try {
        promise = initialize(resolved)
      } finally {
        this.inSync = null
      }
      return promise.finally(() => {
        run.ended = true
      })
    }

    const shutdown = reader.shutdownAdapters.bind(reader)
    reader.shutdownAdapters = () => {
      this.events.push({ kind: 'shutdown' })
      this.inSync = 'shutdown'
      try {
        return shutdown()
      } finally {
        this.inSync = null
      }
    }
  }

  installFakes(): void {
    const world = this
    const connect = async function (
      this: ChannelAdapter,
      credentials?: AdapterCredentials
    ): Promise<void> {
      const token = credentials?.telegramBotToken ?? credentials?.slackBotToken
      const entry = POOL.find(candidate => tokenOf(candidate.name) === token)
      if (!entry) throw new Error(`connect with an unknown token`)
      const run = world.currentRun!
      const index = run.connectCalls
      run.connectCalls += 1
      await world.s.schedule(Promise.resolve(), `connect ${entry.name}`)
      if (run.throwAt === index) throw new Error(`connect ${entry.name} failed`)
      world.adapterChannel.set(this, entry.name)
      run.connected.set(entry.name, this)
    }
    const disconnect = async function (this: ChannelAdapter): Promise<void> {
      const reject = world.rejectNextDisconnect
      world.rejectNextDisconnect = false
      await world.s.schedule(Promise.resolve(), 'disconnect')
      if (reject) {
        world.rejectedDisconnects += 1
        throw new Error('disconnect failed')
      }
    }
    vi.spyOn(TelegramAdapter.prototype, 'connect').mockImplementation(connect)
    vi.spyOn(TelegramAdapter.prototype, 'disconnect').mockImplementation(disconnect)
    vi.spyOn(TelegramAdapter.prototype, 'fetchMessages').mockResolvedValue([])
    vi.spyOn(SlackAdapter.prototype, 'connect').mockImplementation(connect)
    vi.spyOn(SlackAdapter.prototype, 'disconnect').mockImplementation(disconnect)
    vi.spyOn(SlackAdapter.prototype, 'fetchMessages').mockResolvedValue([])
    vi.spyOn(SlackAdapter.prototype, 'connectedTeamId').mockImplementation(function (
      this: SlackAdapter
    ) {
      const name = world.adapterChannel.get(this)
      if (!name) return null
      return world.params.channels[POOL.findIndex(entry => entry.name === name)]!.team
    })
  }

  private included(run: Run): Array<(typeof POOL)[number]> {
    return this.present.filter(entry => {
      if (!run.connected.has(entry.name)) return false
      if (entry.medium === 'telegram') return true
      return Boolean(this.params.channels[POOL.indexOf(entry)]!.team)
    })
  }

  private onInstall(targets: readonly NotificationPollTarget[]): void {
    const run = this.currentRun
    if (!run) {
      this.violations.push('a build outside any adapter initialization')
      return
    }
    run.installs += 1
    this.events.push({ kind: 'install', targets })
    const expected = (['telegram', 'slack'] as const).flatMap(medium =>
      this.included(run)
        .filter(entry => entry.medium === medium)
        .map(entry => ({
          channel: entry.name,
          claim: expectedClaim(entry, this.params.channels[POOL.indexOf(entry)]!.team),
          ownAdapter: true,
        }))
    )
    const actual = targets.map(target => ({
      channel: target.channelRef.name,
      claim: target.claim,
      ownAdapter: target.adapter === run.connected.get(target.channelRef.name),
    }))
    try {
      expect(actual).toEqual(expected)
    } catch {
      this.violations.push(
        `run ${run.id} built ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`
      )
    }
    this.expectedSkipLines += this.present.length - expected.length
  }

  private onFetch(claim: unknown): Promise<never[]> {
    this.claims += 1
    const last = this.events[this.events.length - 1]
    if (!last || last.kind !== 'install' || last.targets !== this.targets) {
      this.violations.push(`claim ${JSON.stringify(claim)} after a shutdown began`)
    }
    const { limit: _limit, ...withoutLimit } = claim as Record<string, unknown>
    const match = this.targets.find(target => {
      try {
        expect(withoutLimit).toEqual(target.claim)
        return true
      } catch {
        return false
      }
    })
    const run = this.currentRun
    if (!match) {
      this.violations.push(`claim ${JSON.stringify(claim)} is not in the installed targets`)
    } else if (!run || match.adapter !== run.connected.get(match.channelRef.name)) {
      this.violations.push(`claim ${JSON.stringify(claim)} through another adapter`)
    }
    return this.s.schedule(Promise.resolve([] as never[]), 'fetchDeliveries')
  }

  track(promise: Promise<unknown>): void {
    this.ops.push(promise.catch(() => undefined))
  }

  currentTargets(): readonly NotificationPollTarget[] {
    return this.targets
  }
}

type Model = Record<string, never>

class RestartCommand implements fc.AsyncCommand<Model, World> {
  constructor(
    readonly changed: boolean,
    readonly throwAt: number | null,
    readonly rejectDisconnect: boolean
  ) {}
  check(): boolean {
    return true
  }
  async run(_model: Model, world: World): Promise<void> {
    if (world.loopBusy || world.stopStarted) return
    world.loopBusy = true
    world.restartBeforeInit = true
    // An unchanged set is swapped only after a swap that did not complete; that
    // rebuild gets no injected failure.
    if (this.changed) {
      world.revision += 1
      world.pendingThrowAt = this.throwAt
      if (this.rejectDisconnect) world.rejectNextDisconnect = true
    }
    world.track(
      world.reader.restart().finally(() => {
        world.loopBusy = false
        world.restartBeforeInit = false
      })
    )
  }
  toString(): string {
    return `restart(changed=${this.changed}, throwAt=${this.throwAt}, rejectDisconnect=${this.rejectDisconnect})`
  }
}

class PollCommand implements fc.AsyncCommand<Model, World> {
  check(): boolean {
    return true
  }
  async run(_model: Model, world: World): Promise<void> {
    if (world.loopBusy) return
    world.loopBusy = true
    world.track(
      world.reader.pollCycle().finally(() => {
        world.loopBusy = false
      })
    )
  }
  toString(): string {
    return 'pollCycle'
  }
}

class StopCommand implements fc.AsyncCommand<Model, World> {
  constructor(readonly rejectDisconnect: boolean) {}
  check(): boolean {
    return true
  }
  async run(_model: Model, world: World): Promise<void> {
    if (world.stopStarted || world.restartBeforeInit) return
    world.stopStarted = true
    if (this.rejectDisconnect) world.rejectNextDisconnect = true
    world.track(world.reader.stop())
    // Let stop() reach its shutdown (its handoff-server close and queue drain
    // wait on no scheduled call), so the next step lands after it began.
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  toString(): string {
    return `stop(rejectDisconnect=${this.rejectDisconnect})`
  }
}

class StepCommand implements fc.AsyncCommand<Model, World> {
  check(): boolean {
    return true
  }
  async run(_model: Model, world: World): Promise<void> {
    if (world.s.count() > 0) await world.s.waitOne()
  }
  toString(): string {
    return 'step'
  }
}

const throwAtArb = fc.option(fc.integer({ min: 0, max: 3 }), { nil: null })
const commandArb = fc.oneof(
  {
    arbitrary: fc
      .tuple(fc.boolean(), throwAtArb, fc.boolean())
      .map(([c, t, r]) => new RestartCommand(c, t, r)),
    weight: 2,
  },
  { arbitrary: fc.constant(new PollCommand()), weight: 3 },
  { arbitrary: fc.boolean().map(r => new StopCommand(r)), weight: 1 },
  { arbitrary: fc.constant(new StepCommand()), weight: 6 }
)
const paramsArb: fc.Arbitrary<Params> = fc.record({
  channels: fc.array(
    fc.record({
      present: fc.boolean(),
      hasToken: fc.boolean(),
      team: fc.constantFrom<string | null>('TAAA1', 'TBBB2', null, ''),
    }),
    { minLength: POOL.length, maxLength: POOL.length }
  ),
  startThrowAt: throwAtArb,
})

/** Releases every scheduled call until every started operation has settled. */
async function drainToRest(world: World): Promise<void> {
  let settled = false
  void Promise.all(world.ops).then(() => {
    settled = true
  })
  for (let round = 0; !settled; round += 1) {
    if (round > 1000) throw new Error('the reader did not come to rest')
    if (world.s.count() > 0) await world.s.waitAll()
    else await new Promise(resolve => setTimeout(resolve, 0))
  }
  if (world.s.count() > 0) throw new Error('a scheduled call is still pending at rest')
}

function skipLineCount(warn: { mock: { calls: unknown[][] } }): number {
  return warn.mock.calls.filter(call => {
    try {
      return (
        (JSON.parse(String(call[0])) as { msg?: unknown }).msg ===
        'workflow_notification_group_skipped'
      )
    } catch {
      return false
    }
  }).length
}

describe('notification poll targets model', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('claims only through the targets of the last build, and a shutdown ends them', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const witnesses = {
      runs: 0,
      installs: 0,
      claims: 0,
      superseded: 0,
      rejectedDisconnects: 0,
      rebuilds: 0,
    }

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        paramsArb,
        fc.commands([commandArb], { maxCommands: 30, size: 'max' }),
        async (s, params, cmds) => {
          warn.mockClear()
          const world = new World(s, params)
          world.installFakes()
          // The start's adapter initialization is the loop's first operation.
          world.loopBusy = true
          world.pendingThrowAt = params.startThrowAt
          world.track(
            initializeFromResolver(world.reader).finally(() => {
              world.loopBusy = false
            })
          )
          await fc.asyncModelRun(() => ({ model: {}, real: world }), cmds)
          await drainToRest(world)

          expect(world.violations).toEqual([])
          const last = world.events[world.events.length - 1]
          if (last?.kind === 'install') {
            expect(world.currentTargets()).toBe(last.targets)
          } else {
            expect(world.currentTargets()).toEqual([])
          }
          expect(skipLineCount(warn)).toBe(world.expectedSkipLines)

          witnesses.runs += 1
          witnesses.installs += world.events.filter(event => event.kind === 'install').length
          witnesses.claims += world.claims
          witnesses.superseded += world.runs.filter(run => run.ended && run.installs === 0).length
          witnesses.rejectedDisconnects += world.rejectedDisconnects
          witnesses.rebuilds += Math.max(0, world.runs.length - 1)
        }
      ),
      { numRuns: 300 }
    )

    // Witnesses: the property exercised builds, claims, superseded runs,
    // rejected disconnects and rebuilds by a restart.
    expect(witnesses.runs).toBe(300)
    expect(witnesses.installs).toBeGreaterThan(0)
    expect(witnesses.claims).toBeGreaterThan(0)
    expect(witnesses.superseded).toBeGreaterThan(0)
    expect(witnesses.rejectedDisconnects).toBeGreaterThan(0)
    expect(witnesses.rebuilds).toBeGreaterThan(0)
  })
})

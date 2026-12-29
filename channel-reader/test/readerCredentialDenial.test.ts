import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ChannelReader,
  NoReadableChannelCredentialsError,
  RESTART_QUEUE_DRAIN_TIMEOUT_MS,
} from '../src/main'
import type { CommunicationChannelCRD } from '../src/types'
import {
  bindDirect,
  channelNames,
  connectCalls,
  denialLogs,
  disconnectCalls,
  expectDenialNamed,
  fireWatch,
  gate,
  internals,
  loopDriver,
  makeResolver,
  makeRpc,
  ownSecret,
  readNamespacedSecret,
  readSeconds,
  resetState,
  secretReads,
  state,
  telegramAdapterOf,
  telegramChannel,
  telegramMessage,
  tokenOf,
  until,
  useProductionConfig,
} from './readerHarness'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

vi.mock('../src/k8sClient', async () => (await import('./readerHarness')).fakeWatcherModule())
vi.mock('../src/channels', async () => (await import('./readerHarness')).fakeChannelsModule())

const S0 = ownSecret('c0')
const S1 = ownSecret('c1')
const S2 = ownSecret('c2')
const S3 = ownSecret('c3')
/** A Secret no channel of the Host owns. */
const FOREIGN = 'shared-credentials'

let restoreConfig: () => void
let errorSpy: ReturnType<typeof vi.spyOn>
let warnSpy: ReturnType<typeof vi.spyOn>
let logSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  resetState()
  restoreConfig = useProductionConfig()
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.useRealTimers()
  restoreConfig()
  vi.restoreAllMocks()
})

function newReader(rpc = makeRpc()): ChannelReader {
  return new ChannelReader({
    rpcClient: rpc as never,
    credentialsResolver: makeResolver(),
  })
}

/** A copy of `channel` with its single Telegram group's sender list replaced. */
function withUserIds(channel: CommunicationChannelCRD, userIds: string[]): CommunicationChannelCRD {
  return {
    ...channel,
    spec: {
      ...channel.spec,
      telegram: channel.spec.telegram!.map(group => ({ ...group, userIds })),
    },
  }
}

/** A copy of `channel` naming another credentials Secret. */
function withSecret(channel: CommunicationChannelCRD, secret: string): CommunicationChannelCRD {
  return { ...channel, spec: { ...channel.spec, credentialsSecretRef: { name: secret } } }
}

function fetchedChats(): string[] {
  return state.adapters.flatMap(adapter =>
    adapter.fetchMessages.mock.calls.map(([chat]) => String(chat))
  )
}

function changeLogs(): number {
  return logSpy.mock.calls.filter(([line]: unknown[]) =>
    String(line).includes('CommunicationChannel CRDs changed')
  ).length
}

/** JSON log lines `reader_restart_failed` written to console.error. */
function restartFailures(): Array<Record<string, unknown>> {
  return errorSpy.mock.calls
    .map(([line]: unknown[]) => String(line))
    .filter((line: string) => line.includes('"reader_restart_failed"'))
    .map((line: string) => JSON.parse(line) as Record<string, unknown>)
}

function drainSpy(reader: ChannelReader) {
  return vi.spyOn(
    reader as unknown as { drainConversationQueuesWithTimeout: (ms: number) => Promise<unknown> },
    'drainConversationQueuesWithTimeout'
  )
}

/** Records `job:done` when a queued message's handling finishes. */
function recordJobs(reader: ChannelReader): void {
  const handle = reader.handleMessages.bind(reader)
  reader.handleMessages = async messages => {
    await handle(messages)
    state.events.push(`job:done:${messages.map(message => message.channelId).join(',')}`)
  }
}

describe('reader credential denial', () => {
  it('restart leaves out a new channel whose Secret is forbidden', async () => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    state.secrets.set(S1, 'granted').set(S2, 403)
    const reader = newReader()
    await bindDirect(reader, [c1])
    const c1Adapter = telegramAdapterOf(reader, 'c1')!
    expect(c1Adapter.connect).toHaveBeenCalledTimes(1)

    state.view = [c1, c2]
    await expect(reader.restart()).resolves.toBeUndefined()
    expect(c1Adapter.disconnect).not.toHaveBeenCalled()
    expect(c1Adapter.connect).toHaveBeenCalledTimes(1)
    expect(channelNames(reader)).toEqual(['c1'])
    expect(internals(reader).needsRestart).toBe(true)
    expectDenialNamed(denialLogs(errorSpy), 'c2', S2)
    expect(secretReads(S2)).toBe(1)

    state.secrets.set(S2, 'granted')
    await reader.restart()
    expect(channelNames(reader)).toEqual(['c1', 'c2'])
    expect(telegramAdapterOf(reader, 'c1')).toBeDefined()
    expect(telegramAdapterOf(reader, 'c2')).toBeDefined()
    expect(internals(reader).needsRestart).toBe(false)
    expect(secretReads(S2)).toBe(2)
  })

  it('start serves the granted channels when one Secret is forbidden', async () => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    state.view = [c1, c2]
    state.secrets.set(S1, 'granted').set(S2, 403)
    const reader = newReader()
    const loop = loopDriver(reader)

    // The start pass plus the first loop iteration, which is too early for a retry.
    await loop.start()
    expect(channelNames(reader)).toEqual(['c1'])
    expect(internals(reader).needsRestart).toBe(true)
    const c1Adapter = telegramAdapterOf(reader, 'c1')
    expect(c1Adapter?.connect).toHaveBeenCalledTimes(1)
    expect(connectCalls()).toBe(1)
    expectDenialNamed(denialLogs(errorSpy), 'c2', S2)

    // The second loop iteration.
    await loop.cycle()
    expect(disconnectCalls()).toBe(0)
    expect(channelNames(reader)).toEqual(['c1'])
    expect(internals(reader).needsRestart).toBe(true)
    // Witness: the second iteration retried the denied Secret.
    expect(secretReads(S2)).toBe(2)
    expect(loop.outcomes).toEqual([{ ok: true }])
    await loop.end()
  })

  it('existing channels keep running while the new Secret stays forbidden', async () => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    state.view = [c1]
    state.secrets.set(S1, 'granted').set(S2, 403)
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()
    const c1Adapter = telegramAdapterOf(reader, 'c1')!
    const fetchesBefore = c1Adapter.fetchMessages.mock.calls.length

    const from = Date.now()
    fireWatch([c1, c2])
    for (let cycle = 0; cycle < 4; cycle += 1) await loop.cycle()
    expect(c1Adapter.fetchMessages.mock.calls.length - fetchesBefore).toBe(4)
    expect(c1Adapter.disconnect).not.toHaveBeenCalled()
    expect(channelNames(reader)).toEqual(['c1'])
    // The event's pass on the first cycle, then retries after 2 s and 4 s.
    expect(readSeconds(S2, from)).toEqual([2, 4, 8])
    await loop.end()
  })

  it('a swap that fails after the shutdown is retried although the set is equal', async () => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    state.view = [c1]
    state.secrets.set(S1, 'granted').set(S2, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()
    const oldC1Adapter = telegramAdapterOf(reader, 'c1')!

    state.connectFailures.set(tokenOf(S2), 1)
    fireWatch([c1, c2])
    await loop.cycle()
    expect(loop.outcomes.at(-1)).toMatchObject({ ok: false })
    expect(internals(reader).needsRestart).toBe(true)
    expect(oldC1Adapter.disconnect).toHaveBeenCalledTimes(1)
    const rejectedConnects = state.adapters.filter(
      adapter => adapter.credentials?.telegramBotToken === tokenOf(S2)
    )
    expect(rejectedConnects).toHaveLength(1)
    await expect(rejectedConnects[0]!.connect.mock.results[0]!.value).rejects.toThrow(
      'fixture connect failure'
    )

    // Same view: the swap runs again because the last one did not complete.
    const connectsBeforeRetry = connectCalls()
    await loop.cycle()
    expect(loop.outcomes.at(-1)).toEqual({ ok: true })
    expect(connectCalls()).toBeGreaterThan(connectsBeforeRetry)
    expect(telegramAdapterOf(reader, 'c2')).toBeDefined()
    expect(channelNames(reader)).toEqual(['c1', 'c2'])

    // A third pass over the same view keeps the adapters: the retried swap completed.
    const connects = connectCalls()
    const disconnects = disconnectCalls()
    const passes = loop.outcomes.length
    fireWatch([c1, c2])
    await loop.cycle()
    expect(loop.outcomes).toHaveLength(passes + 1)
    expect(loop.outcomes.at(-1)).toEqual({ ok: true })
    expect(connectCalls()).toBe(connects)
    expect(disconnectCalls()).toBe(disconnects)
    await loop.end()
  })

  it('a CC event during a restart causes one more pass (the event lands in a restart Secret read)', async () => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    const c3 = telegramChannel('c3', S3)
    state.view = [c1]
    state.secrets.set(S1, 'granted').set(S2, 'granted').set(S3, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()

    const held = gate()
    state.heldSecrets.set(S2, held.promise)
    fireWatch([c1, c2])
    const sleepsBefore = loop.sleeps
    loop.release()
    await until(() => secretReads(S2) === 1, 'the restart to read s2')
    fireWatch([c1, c2, c3])
    held.release()
    await loop.untilSleep(sleepsBefore + 1)
    expect(loop.outcomes.at(-1)).toEqual({ ok: true })
    expect(channelNames(reader)).toEqual(['c1', 'c2'])
    expect(internals(reader).needsRestart).toBe(true)

    await loop.cycle()
    expect(channelNames(reader)).toEqual(['c1', 'c2', 'c3'])
    expect(internals(reader).needsRestart).toBe(false)
    await loop.end()
  })

  it('a CC event during a restart causes one more pass (the event lands in a start Secret read)', async () => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    const c3 = telegramChannel('c3', S3)
    state.view = [c1, c2]
    state.secrets.set(S1, 'granted').set(S2, 'granted').set(S3, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    const held = gate()
    state.heldSecrets.set(S2, held.promise)

    const started = loop.start()
    await until(() => secretReads(S2) === 1, 'start to read s2')
    fireWatch([c1, c2, c3])
    state.heldSecrets.delete(S2)
    held.release()
    await started
    // The loop's first iteration ran a restart, which applied the newer view.
    expect(loop.outcomes).toEqual([{ ok: true }])
    expect(channelNames(reader)).toEqual(['c1', 'c2', 'c3'])
    expect(internals(reader).needsRestart).toBe(false)
    await loop.end()
  })

  it('a shrinking set swaps without resolving the removed CC', async () => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    state.view = [c1, c2]
    state.secrets.set(S1, 'granted').set(S2, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()
    const s1Before = secretReads(S1)
    const s2Before = secretReads(S2)

    fireWatch([c1])
    await loop.cycle()
    expect(secretReads(S2)).toBe(s2Before)
    expect(secretReads(S1)).toBe(s1Before + 1)
    expect([...internals(reader).adapters.keys()]).toEqual(['telegram:channels/c1'])
    expect(channelNames(reader)).toEqual(['c1'])
    await loop.end()
  })

  it('a missing Secret is not a denial', async () => {
    const c1 = telegramChannel('c1', S1)
    state.view = [c1]
    state.secrets.set(S1, 404)
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()
    expect(channelNames(reader)).toEqual(['c1'])
    expect(internals(reader).needsRestart).toBe(false)
    expect(denialLogs(errorSpy)).toEqual([])
    expect(secretReads(S1)).toBe(1)
    expect(
      warnSpy.mock.calls.some(([line]: unknown[]) =>
        String(line).includes(`references missing Secret ${S1}`)
      )
    ).toBe(true)
    await loop.end()
  })

  it('the retry after the grant swaps to the full view', async () => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    state.view = [c1, c2]
    state.secrets.set(S1, 'granted').set(S2, 403)
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()
    const firstC1Adapter = telegramAdapterOf(reader, 'c1')!
    expect(state.errorsBySecret.has(S2)).toBe(true)

    state.secrets.set(S2, 'granted')
    await loop.cycle()
    expect(channelNames(reader)).toEqual(['c1', 'c2'])
    expect(telegramAdapterOf(reader, 'c1')).toBeDefined()
    expect(telegramAdapterOf(reader, 'c2')).toBeDefined()
    expect(firstC1Adapter.disconnect).toHaveBeenCalledTimes(1)
    expect(internals(reader).needsRestart).toBe(false)

    const reads = readNamespacedSecret.mock.calls.length
    const c1Adapter = telegramAdapterOf(reader, 'c1')!
    const c1Fetches = c1Adapter.fetchMessages.mock.calls.length
    await loop.cycle()
    expect(readNamespacedSecret.mock.calls.length).toBe(reads)
    expect(c1Adapter.fetchMessages.mock.calls.length).toBe(c1Fetches + 1)
    await loop.end()
  })

  it('start rejects when every credentialed Secret is forbidden', async () => {
    state.view = [
      telegramChannel('c1', S1),
      telegramChannel('c2', S2),
      telegramChannel('c3', undefined),
    ]
    state.secrets.set(S1, 403).set(S2, 403)
    const reader = newReader()
    const started = reader.start()
    await expect(started).rejects.toBeInstanceOf(NoReadableChannelCredentialsError)
    const message = await started.catch((error: Error) => error.message)
    for (const name of ['channels/c1', S1, 'channels/c2', S2]) {
      expect(message).toContain(name)
    }
    expect(connectCalls()).toBe(0)
    expect(secretReads(S1)).toBe(1)
    expect(secretReads(S2)).toBe(1)
  })

  it('start succeeds and reads no Secret when no channel configures a medium', async () => {
    const noMedium = telegramChannel('c1', S1)
    noMedium.spec = {
      hostRef: noMedium.spec.hostRef,
      credentialsSecretRef: noMedium.spec.credentialsSecretRef,
    }
    state.view = [noMedium]
    state.secrets.set(S1, 403)
    const reader = newReader()
    const loop = loopDriver(reader)

    await loop.start()

    // Liveness witness: start() serves the channel that names the forbidden Secret.
    expect(channelNames(reader)).toEqual(['c1'])
    expect(secretReads(S1)).toBe(0)
    expect(connectCalls()).toBe(0)
    await loop.end()
  })

  it.each([500, 401] as const)(
    'start rejects on an error that is not a denial (%s)',
    async code => {
      state.view = [telegramChannel('c1', S1), telegramChannel('c2', S2)]
      state.secrets.set(S1, 'granted').set(S2, code)
      const reader = newReader()
      const started = reader.start()
      await expect(started).rejects.toBeDefined()
      const error = await started.catch((err: unknown) => err)
      expect(error).toBe(state.errorsBySecret.get(S2))
      expect(connectCalls()).toBe(0)
      expect(secretReads(S2)).toBe(1)
    }
  )

  it('an excluded channel is not polled, bound or claimed', async () => {
    const c1 = telegramChannel('c1', S1, { chatType: 'group' })
    const c2 = telegramChannel('c2', S2, { chatType: 'group' })
    state.view = [c1, c2]
    state.secrets.set(S1, 'granted').set(S2, 403)
    const rpc = makeRpc()
    const reader = newReader(rpc)
    const loop = loopDriver(reader)
    await loop.start()

    expect(fetchedChats()).toContain('chat-c1')
    expect(fetchedChats()).not.toContain('chat-c2')
    const c1Connect = telegramAdapterOf(reader, 'c1')!.connect.mock.calls[0]![0] as {
      providerTargets: Array<{ communicationChannelName: string }>
    }
    expect(c1Connect.providerTargets.map(target => target.communicationChannelName)).toEqual(['c1'])
    const claimed = (rpc.fetchDeliveries.mock.calls as unknown[][]).flatMap(
      ([params]) => (params as { providerChannelIds: string[] }).providerChannelIds
    )
    expect(claimed).toContain('chat-c1')
    expect(claimed).not.toContain('chat-c2')
    expect(telegramAdapterOf(reader, 'c2')).toBeUndefined()
    await loop.end()
  })

  it.each(['c1 is deleted', "c3's userIds are edited"])(
    'a sibling change applies while another channel is denied (%s)',
    async change => {
      const c1 = telegramChannel('c1', S1)
      const c2 = telegramChannel('c2', S2)
      const c3 = telegramChannel('c3', S3)
      state.view = [c1, c2, c3]
      state.secrets.set(S1, 'granted').set(S2, 403).set(S3, 'granted')
      const reader = newReader()
      const loop = loopDriver(reader)
      await loop.start()
      const c1Adapter = telegramAdapterOf(reader, 'c1')!
      const oldC3Adapter = telegramAdapterOf(reader, 'c3')!
      const s2Before = secretReads(S2)

      const editedC3 = withUserIds(c3, ['222'])
      const view = change === 'c1 is deleted' ? [c2, c3] : [c1, c2, editedC3]
      fireWatch(view)
      await loop.cycle()
      expect(channelNames(reader)).toEqual(
        view.filter(channel => channel.name !== 'c2').map(channel => channel.name)
      )
      if (change === 'c1 is deleted') {
        expect(c1Adapter.disconnect).toHaveBeenCalledTimes(1)
      } else {
        expect(internals(reader).channels.find(c => c.name === 'c3')).toEqual(editedC3)
      }
      const c3Adapter = telegramAdapterOf(reader, 'c3')!
      expect(c3Adapter.connect).toHaveBeenCalledTimes(1)
      // Another list of users needs no other connection; a channel that left does.
      if (change === 'c1 is deleted') expect(c3Adapter).not.toBe(oldC3Adapter)
      else expect(c3Adapter).toBe(oldC3Adapter)

      const connects = connectCalls()
      const disconnects = disconnectCalls()
      // Retries on the first and the third of these cycles.
      await loop.cycle()
      await loop.cycle()
      await loop.cycle()
      expect(connectCalls()).toBe(connects)
      expect(disconnectCalls()).toBe(disconnects)
      expect(internals(reader).needsRestart).toBe(true)
      expect(secretReads(S2)).toBe(s2Before + 3)
      await loop.end()
    }
  )

  it('a running channel whose Secret becomes forbidden stops at the next swap', async () => {
    const c0 = telegramChannel('c0', S0)
    const c1 = telegramChannel('c1', S1)
    state.view = [c0, c1]
    state.secrets.set(S0, 'granted').set(S1, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()
    const c1Adapter = telegramAdapterOf(reader, 'c1')!
    const s1Before = secretReads(S1)

    state.secrets.set(S1, 403)
    const edited = withUserIds(c1, ['222'])
    fireWatch([c0, edited])
    await loop.cycle()
    expect(channelNames(reader)).toEqual(['c0'])
    expect(c1Adapter.disconnect).toHaveBeenCalledTimes(1)
    const c0Adapter = telegramAdapterOf(reader, 'c0')!
    expect(c0Adapter.connect).toHaveBeenCalledTimes(1)
    expect(c0Adapter.disconnect).not.toHaveBeenCalled()
    expect(secretReads(S1)).toBe(s1Before + 1)
    expectDenialNamed(denialLogs(errorSpy), 'c1', S1)

    state.secrets.set(S1, 'granted')
    await loop.cycle()
    expect(internals(reader).channels).toEqual([c0, edited])
    expect(telegramAdapterOf(reader, 'c1')?.credentials?.telegramBotToken).toBe(tokenOf(S1))
    await loop.end()
  })

  it('a running channel that starts to name a foreign Secret stops until its own ref returns', async () => {
    const c0 = telegramChannel('c0', S0)
    const c1 = telegramChannel('c1', S1)
    state.view = [c0, c1]
    state.secrets.set(S0, 'granted').set(S1, 'granted').set(FOREIGN, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()
    const c1Adapter = telegramAdapterOf(reader, 'c1')!

    fireWatch([c0, withSecret(c1, FOREIGN)])
    await loop.cycle()
    expect(channelNames(reader)).toEqual(['c0'])
    expect(c1Adapter.disconnect).toHaveBeenCalledTimes(1)
    expect(telegramAdapterOf(reader, 'c0')!.connect).toHaveBeenCalledTimes(1)
    expect(internals(reader).needsRestart).toBe(false)
    expectDenialNamed(denialLogs(errorSpy), 'c1', FOREIGN)
    expect(secretReads(FOREIGN)).toBe(0)

    fireWatch([c0, c1])
    await loop.cycle()
    expect(channelNames(reader)).toEqual(['c0', 'c1'])
    expect(telegramAdapterOf(reader, 'c1')?.credentials?.telegramBotToken).toBe(tokenOf(S1))
    expect(internals(reader).needsRestart).toBe(false)
    expect(secretReads(FOREIGN)).toBe(0)
    await loop.end()
  })

  it("a channel that names another channel's Secret is left out although the API grants the read", async () => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S1)
    state.view = [c1, c2]
    state.secrets.set(S1, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()

    expect(channelNames(reader)).toEqual(['c1'])
    expect(telegramAdapterOf(reader, 'c1')?.credentials?.telegramBotToken).toBe(tokenOf(S1))
    expect(telegramAdapterOf(reader, 'c2')).toBeUndefined()
    expect(fetchedChats()).toContain('chat-c1')
    expect(fetchedChats()).not.toContain('chat-c2')
    expectDenialNamed(denialLogs(errorSpy), 'c2', S1)
    expect(denialLogs(errorSpy).every(log => log.communicationChannel === 'channels/c2')).toBe(true)
    expect(internals(reader).needsRestart).toBe(false)
    // One read of the Secret per pass: c1's.
    expect(secretReads(S1)).toBe(state.viewReads.length)
    await loop.end()
  })

  it('no shutdown while only the denied channel differs', async () => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    state.view = [c1, c2]
    state.secrets.set(S1, 'granted').set(S2, 403)
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()
    const connects = connectCalls()
    let s2Reads = secretReads(S2)
    let denials = denialLogs(errorSpy).length

    fireWatch([c1, withUserIds(c2, ['333'])])
    for (let cycle = 0; cycle < 2; cycle += 1) {
      await loop.cycle()
      expect(secretReads(S2)).toBe(s2Reads + 1)
      expect(denialLogs(errorSpy).length).toBe(denials + 1)
      expect(internals(reader).needsRestart).toBe(true)
      s2Reads += 1
      denials += 1
    }

    fireWatch([c1])
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await loop.cycle()
      expect(secretReads(S2)).toBe(s2Reads)
      expect(internals(reader).needsRestart).toBe(false)
    }
    expect(disconnectCalls()).toBe(0)
    expect(connectCalls()).toBe(connects)
    expect(channelNames(reader)).toEqual(['c1'])
    await loop.end()
  })

  it.each(['its grant is withdrawn', 'a denied credentialed c2 is also added'])(
    'restart keeps the running set when every credentialed Secret is forbidden and no running channel changed (%s)',
    async variant => {
      const c1 = telegramChannel('c1', S1)
      const c2 = telegramChannel('c2', S2)
      state.view = [c1]
      state.secrets.set(S1, 'granted').set(S2, 403)
      const reader = newReader()
      const loop = loopDriver(reader)
      await loop.start()
      const s1Before = secretReads(S1)

      state.secrets.set(S1, 403)
      fireWatch(variant === 'its grant is withdrawn' ? [c1] : [c1, c2])
      await loop.cycle()
      const outcome = loop.outcomes.at(-1)!
      expect(outcome.ok).toBe(false)
      expect((outcome as { error: unknown }).error).toBeInstanceOf(
        NoReadableChannelCredentialsError
      )
      expect(disconnectCalls()).toBe(0)
      expect(channelNames(reader)).toEqual(['c1'])
      expect(internals(reader).needsRestart).toBe(true)
      expect(secretReads(S1)).toBe(s1Before + 1)
      if (variant !== 'its grant is withdrawn') expect(secretReads(S2)).toBe(1)
      await loop.end()
    }
  )

  it('restart keeps the running set on an error that is not a denial (a new channel)', async () => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    state.view = [c1]
    state.secrets.set(S1, 'granted').set(S2, 500)
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()

    fireWatch([c1, c2])
    await loop.cycle()
    const outcome = loop.outcomes.at(-1) as { ok: false; error: unknown }
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toBe(state.errorsBySecret.get(S2))
    expect(disconnectCalls()).toBe(0)
    expect(channelNames(reader)).toEqual(['c1'])
    expect(internals(reader).needsRestart).toBe(true)
    expect(secretReads(S2)).toBe(1)
    await loop.end()
  })

  it('restart keeps the running set on an error that is not a denial (a running channel left)', async () => {
    const c0 = telegramChannel('c0', S0)
    const c1 = telegramChannel('c1', S1)
    state.view = [c0, c1]
    state.secrets.set(S0, 'granted').set(S1, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()
    const c0Adapter = telegramAdapterOf(reader, 'c0')!
    const s1Before = secretReads(S1)

    state.secrets.set(S1, 500)
    fireWatch([c1])
    await loop.cycle()
    expect(loop.outcomes.at(-1)).toMatchObject({ ok: false })
    expect(disconnectCalls()).toBe(0)
    expect(channelNames(reader)).toEqual(['c0', 'c1'])
    expect(secretReads(S1)).toBe(s1Before + 1)

    state.secrets.set(S1, 'granted')
    await loop.cycle()
    expect(loop.outcomes.at(-1)).toEqual({ ok: true })
    expect(channelNames(reader)).toEqual(['c1'])
    expect(c0Adapter.disconnect).toHaveBeenCalledTimes(1)
    await loop.end()
  })

  it('restart keeps the running set on an error that is not a denial (a running channel was edited)', async () => {
    const c1 = telegramChannel('c1', S1)
    state.view = [c1]
    state.secrets.set(S1, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()
    const s1Before = secretReads(S1)

    const edited = withUserIds(c1, [])
    state.secrets.set(S1, 500)
    fireWatch([edited])
    await loop.cycle()
    expect(loop.outcomes.at(-1)).toMatchObject({ ok: false })
    expect(disconnectCalls()).toBe(0)
    expect(internals(reader).channels[0]!.spec.telegram![0]!.userIds).toEqual(['111'])
    expect(secretReads(S1)).toBe(s1Before + 1)

    state.secrets.set(S1, 'granted')
    await loop.cycle()
    expect(loop.outcomes.at(-1)).toEqual({ ok: true })
    expect(internals(reader).channels).toEqual([edited])
    await loop.end()
  })

  it.each([
    ['c1 is deleted', 'deleted'],
    ['c1 moves to another Host and the watcher drops it', 'moved'],
  ])(
    'a running channel that left the view stops while only denied channels remain (%s)',
    async () => {
      const c1 = telegramChannel('c1', S1)
      const c2 = telegramChannel('c2', S2)
      state.view = [c1, c2]
      state.secrets.set(S1, 'granted').set(S2, 403)
      const reader = newReader()
      const loop = loopDriver(reader)
      await loop.start()
      const c1Adapter = telegramAdapterOf(reader, 'c1')!
      expect(c1Adapter.connect).toHaveBeenCalledTimes(1)
      const s1ReadsBefore = secretReads(S1)
      const s2ReadsBefore = secretReads(S2)
      const denialsBefore = denialLogs(errorSpy).length

      // Either way the watcher's view no longer holds c1.
      fireWatch([c2])
      await loop.cycle()
      expect(channelNames(reader)).toEqual([])
      expect(c1Adapter.disconnect).toHaveBeenCalledTimes(1)
      expect(internals(reader).needsRestart).toBe(true)
      expect(denialLogs(errorSpy).length).toBe(denialsBefore + 1)
      expectDenialNamed(denialLogs(errorSpy).slice(denialsBefore), 'c2', S2)

      const connectsAfterSwap = connectCalls()
      const passesAfterSwap = loop.outcomes.length
      // Retries on the first and the third of these cycles.
      await loop.cycle()
      await loop.cycle()
      await loop.cycle()
      const failures = loop.outcomes.slice(passesAfterSwap)
      expect(failures).toHaveLength(2)
      for (const outcome of failures) {
        expect(outcome.ok).toBe(false)
        const error = (outcome as { error: unknown }).error
        expect(error).toBeInstanceOf(NoReadableChannelCredentialsError)
        expect(String((error as Error).message)).toContain('channels/c2')
        expect(String((error as Error).message)).toContain(S2)
      }
      expect(connectCalls()).toBe(connectsAfterSwap)
      expect(disconnectCalls()).toBe(1)
      expect(channelNames(reader)).toEqual([])

      state.secrets.set(S2, 'granted')
      // The next retry comes 8 s after the last one.
      for (let cycle = 0; cycle < 4; cycle += 1) await loop.cycle()
      expect(channelNames(reader)).toEqual(['c2'])
      expect(internals(reader).needsRestart).toBe(false)
      expect(telegramAdapterOf(reader, 'c2')?.connect).toHaveBeenCalledTimes(1)

      // Witness: c2's Secret was read on each of the four passes; c1's never again.
      expect(secretReads(S2)).toBe(s2ReadsBefore + 4)
      expect(secretReads(S1)).toBe(s1ReadsBefore)
      await loop.end()
    }
  )

  it("an edited running channel stops while every credentialed Secret is denied (c1's userIds are edited)", async () => {
    const c1 = telegramChannel('c1', S1)
    state.view = [c1]
    state.secrets.set(S1, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()
    const c1Adapter = telegramAdapterOf(reader, 'c1')!
    const s1Before = secretReads(S1)
    const changes = changeLogs()

    state.secrets.set(S1, 403)
    const edited = withUserIds(c1, ['444'])
    fireWatch([edited])
    expect(changeLogs()).toBe(changes + 1)
    await loop.cycle()
    expect(channelNames(reader)).toEqual([])
    expect(c1Adapter.disconnect).toHaveBeenCalledTimes(1)
    expect(internals(reader).needsRestart).toBe(true)
    expect(secretReads(S1)).toBe(s1Before + 1)

    state.secrets.set(S1, 'granted')
    await loop.cycle()
    expect(internals(reader).channels).toEqual([edited])
    await loop.end()
  })

  it("an edited running channel stops while every credentialed Secret is denied (c1's ref is changed to another channel's Secret)", async () => {
    const c1 = telegramChannel('c1', S1)
    state.view = [c1]
    state.secrets.set(S1, 'granted').set(S2, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()
    const c1Adapter = telegramAdapterOf(reader, 'c1')!
    const changes = changeLogs()

    fireWatch([withSecret(c1, S2)])
    expect(changeLogs()).toBe(changes + 1)
    await loop.cycle()
    expect(channelNames(reader)).toEqual([])
    expect(c1Adapter.disconnect).toHaveBeenCalledTimes(1)
    expect(internals(reader).needsRestart).toBe(false)
    expectDenialNamed(denialLogs(errorSpy), 'c1', S2)
    expect(secretReads(S2)).toBe(0)

    fireWatch([c1])
    await loop.cycle()
    expect(internals(reader).channels).toEqual([c1])
    expect(internals(reader).needsRestart).toBe(false)
    expect(secretReads(S2)).toBe(0)
    await loop.end()
  })

  it('an edited running channel stops while every credentialed Secret is denied (a channel without credentials is edited)', async () => {
    const g = telegramChannel('g', undefined)
    const c1 = telegramChannel('c1', S1)
    state.view = [g, c1]
    state.secrets.set(S1, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()
    const c1Adapter = telegramAdapterOf(reader, 'c1')!
    const s1Before = secretReads(S1)
    const changes = changeLogs()

    state.secrets.set(S1, 403)
    const editedG = withUserIds(g, ['555'])
    fireWatch([editedG, c1])
    expect(changeLogs()).toBe(changes + 1)
    await loop.cycle()
    expect(internals(reader).channels).toEqual([editedG])
    expect(c1Adapter.disconnect).toHaveBeenCalledTimes(1)

    const connects = connectCalls()
    const disconnects = disconnectCalls()
    // Retries on the first and the third of these cycles.
    await loop.cycle()
    await loop.cycle()
    await loop.cycle()
    expect(connectCalls()).toBe(connects)
    expect(disconnectCalls()).toBe(disconnects)
    expect(secretReads(S1)).toBe(s1Before + 3)
    await loop.end()
  })

  it.each([
    ['a Secret no channel owns', FOREIGN],
    ["another channel's Secret", S0],
  ])('a channel that names %s is not retried', async (_label, ref) => {
    const c0 = telegramChannel('c0', S0)
    const c1 = telegramChannel('c1', ref)
    state.view = [c0, c1]
    state.secrets.set(S0, 'granted').set(FOREIGN, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    await loop.start()
    const c0Adapter = telegramAdapterOf(reader, 'c0')!
    const fetches = c0Adapter.fetchMessages.mock.calls.length
    for (let cycle = 0; cycle < 40; cycle += 1) await loop.cycle()
    expect(c0Adapter.fetchMessages.mock.calls.length).toBe(fetches + 40)
    expect(denialLogs(errorSpy)).toHaveLength(1)
    expectDenialNamed(denialLogs(errorSpy), 'c1', ref)
    expect(secretReads(S0)).toBe(1)
    expect(secretReads(FOREIGN)).toBe(0)
    expect(loop.outcomes).toHaveLength(0)
    expect(internals(reader).needsRestart).toBe(false)
    await loop.end()
  })

  it('a restart that reads no Secret because the only credentialed channel names a foreign one fails once', async () => {
    const g = telegramChannel('g', undefined)
    const c2 = telegramChannel('c2', FOREIGN)
    state.view = [g]
    state.secrets.set(FOREIGN, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    const from = Date.now()
    await loop.start()
    fireWatch([g, c2])
    for (let cycle = 0; cycle < 40; cycle += 1) await loop.cycle()
    expect(Date.now() - from).toBe(80_000)
    expect(restartFailures()).toHaveLength(1)
    expect(restartFailures()[0]).toMatchObject({ name: 'NoReadableChannelCredentialsError' })
    expect(denialLogs(errorSpy)).toHaveLength(1)
    expect(loop.outcomes).toHaveLength(1)
    expect(internals(reader).needsRestart).toBe(false)
    expect(channelNames(reader)).toEqual(['g'])
    await loop.end()
  })

  it('a foreign ref beside a forbidden Secret keeps the schedule and stops once the 403 clears', async () => {
    const c0 = telegramChannel('c0', S0)
    const c1 = telegramChannel('c1', FOREIGN)
    const c2 = telegramChannel('c2', S2)
    state.view = [c0, c1, c2]
    state.secrets.set(S0, 'granted').set(FOREIGN, 'granted').set(S2, 403)
    const reader = newReader()
    const loop = loopDriver(reader)
    const from = Date.now()
    await loop.start()
    for (let cycle = 0; cycle < 70; cycle += 1) await loop.cycle()
    expect(readSeconds(S2, from)).toEqual([0, 2, 6, 14, 30, 62, 122])
    const c1Logs = () =>
      denialLogs(errorSpy).filter(log => log.communicationChannel === 'channels/c1').length
    expect(c1Logs()).toBe(7)
    state.secrets.set(S2, 'granted')
    let cycles = 0
    while (!channelNames(reader).includes('c2')) {
      cycles += 1
      expect(cycles).toBeLessThanOrEqual(30)
      await loop.cycle()
    }
    const logs = c1Logs()
    const s2Reads = secretReads(S2)
    for (let cycle = 0; cycle < 40; cycle += 1) await loop.cycle()
    expect(c1Logs()).toBe(logs)
    expect(secretReads(S2)).toBe(s2Reads)
    expect(internals(reader).needsRestart).toBe(false)
    await loop.end()
  })

  it('a forbidden Secret is read again after a delay that doubles up to 60 s', async () => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    state.view = [c1, c2]
    state.secrets.set(S1, 'granted').set(S2, 403)
    const reader = newReader()
    const loop = loopDriver(reader)
    const from = Date.now()
    await loop.start()
    const c1Adapter = telegramAdapterOf(reader, 'c1')!

    for (let cycle = 1; cycle <= 70; cycle += 1) {
      const fetches = c1Adapter.fetchMessages.mock.calls.length
      await loop.cycle()
      expect(c1Adapter.fetchMessages.mock.calls.length).toBe(fetches + 1)
    }
    expect(Date.now() - from).toBe(140_000)
    expect(readSeconds(S2, from)).toEqual([0, 2, 6, 14, 30, 62, 122])
    expect(denialLogs(errorSpy)).toHaveLength(7)
    expect(telegramAdapterOf(reader, 'c1')).toBe(c1Adapter)
    expect(connectCalls()).toBe(1)
    await loop.end()
  })

  it('a channel event during the delay is applied on the next cycle and starts the delay over', async () => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    state.view = [c1, c2]
    state.secrets.set(S1, 'granted').set(S2, 403)
    const reader = newReader()
    const loop = loopDriver(reader)
    const from = Date.now()
    await loop.start()
    await loop.cycle()
    expect(readSeconds(S2, from)).toEqual([0, 2])

    // Without the event the next pass would run at 6 s.
    const edited = withUserIds(c1, ['222'])
    fireWatch([edited, c2])
    await loop.cycle()
    expect(internals(reader).channels).toEqual([edited])
    expect(readSeconds(S2, from)).toEqual([0, 2, 4])

    for (let cycle = 0; cycle < 3; cycle += 1) await loop.cycle()
    expect(readSeconds(S2, from)).toEqual([0, 2, 4, 6, 10])
    await loop.end()
  })

  it('a restart that can read no Secret because of a 403 is logged and retried with the same delays', async () => {
    const c1 = telegramChannel('c1', S1)
    state.view = [c1]
    state.secrets.set(S1, 'granted')
    const reader = newReader()
    const loop = loopDriver(reader)
    const from = Date.now()
    await loop.start()

    state.secrets.set(S1, 403)
    fireWatch([c1])
    const failedAt: number[] = []
    for (let cycle = 1; cycle <= 8; cycle += 1) {
      const failures = restartFailures().length
      await loop.cycle()
      if (restartFailures().length > failures) failedAt.push((Date.now() - from) / 1000)
    }
    expect(failedAt).toEqual([2, 4, 8, 16])
    expect(restartFailures()).toHaveLength(4)
    for (const line of restartFailures()) {
      expect(line).toMatchObject({ name: 'NoReadableChannelCredentialsError' })
    }
    expect(readSeconds(S1, from)).toEqual([0, 2, 4, 8, 16])
    expect(channelNames(reader)).toEqual(['c1'])
    await loop.end()
  })

  it.each([
    ['alone', false],
    ['after a denial in the same pass', true],
  ])('a Secret read that fails with 500 is retried every cycle (%s)', async (_label, denial) => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    const c3 = telegramChannel('c3', S3)
    state.view = [c1]
    state.secrets.set(S1, 'granted').set(S2, 403).set(S3, 500)
    const reader = newReader()
    const loop = loopDriver(reader)
    const from = Date.now()
    await loop.start()

    fireWatch(denial ? [c1, c2, c3] : [c1, c3])
    for (let cycle = 1; cycle <= 4; cycle += 1) {
      await loop.cycle()
      expect((loop.outcomes.at(-1) as { error: unknown }).error).toBe(state.errorsBySecret.get(S3))
      expect(secretReads(S3)).toBe(cycle)
    }
    expect(readSeconds(S3, from)).toEqual([2, 4, 6, 8])
    expect(readSeconds(S2, from)).toEqual(denial ? [2, 4, 6, 8] : [])
    await loop.end()
  })

  it.each([
    'the view equals the running set',
    "c1's grant is withdrawn",
    "c1's Secret read fails with 500",
  ])('a pass that skips or throws does not wait for a busy queue (%s)', async variant => {
    const c1 = telegramChannel('c1', S1)
    state.secrets.set(S1, 'granted')
    const held = gate()
    let authorizeSettled = false
    const rpc = makeRpc({
      authorizeProviderMessage: vi.fn(async () => {
        await held.promise
        authorizeSettled = true
        return { authorized: true }
      }),
    })
    const reader = newReader(rpc)
    await bindDirect(reader, [c1])
    const c1Adapter = telegramAdapterOf(reader, 'c1')!
    state.pendingMessages.set('chat-c1', [telegramMessage(c1, 'm1')])
    await reader.pollCycle()
    await until(() => rpc.authorizeProviderMessage.mock.calls.length === 1, 'the job to start')
    const drain = drainSpy(reader)
    const s1Before = secretReads(S1)

    if (variant === "c1's grant is withdrawn") {
      state.secrets.set(S1, 403)
      fireWatch([c1])
      await expect(reader.restart()).rejects.toBeInstanceOf(NoReadableChannelCredentialsError)
    } else if (variant === "c1's Secret read fails with 500") {
      state.secrets.set(S1, 500)
      await expect(reader.restart()).rejects.toBe(state.errorsBySecret.get(S1))
    } else {
      await expect(reader.restart()).resolves.toBeUndefined()
    }
    expect(drain).not.toHaveBeenCalled()
    expect(c1Adapter.disconnect).not.toHaveBeenCalled()
    expect(secretReads(S1)).toBe(s1Before + 1)
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledTimes(1)
    expect(authorizeSettled).toBe(false)

    held.release()
    await reader.flushConversationQueues()
  })

  it('a swap lets an in-flight job of an excluded CC finish before the teardown', async () => {
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    state.secrets.set(S1, 'granted').set(S2, 'granted')
    const held = gate()
    const rpc = makeRpc({
      authorizeProviderMessage: vi.fn(async () => {
        await held.promise
        return { authorized: true }
      }),
    })
    const reader = newReader(rpc)
    recordJobs(reader)
    await bindDirect(reader, [c1, c2])
    const c2Adapter = telegramAdapterOf(reader, 'c2')!
    c2Adapter.disconnect.mockImplementation(async () => {
      state.events.push('disconnect:c2')
    })
    state.pendingMessages.set('chat-c2', [telegramMessage(c2, 'm1')])
    await reader.pollCycle()
    await until(() => rpc.authorizeProviderMessage.mock.calls.length === 1, 'the job to start')

    state.secrets.set(S2, 403)
    fireWatch([c1, c2])
    const restarting = reader.restart()
    await until(() => secretReads(S2) === 2, 'the pass to read s2')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(c2Adapter.disconnect).not.toHaveBeenCalled()

    held.release()
    await restarting
    expect(
      state.events.filter(event => event === 'job:done:chat-c2' || event === 'disconnect:c2')
    ).toEqual(['job:done:chat-c2', 'disconnect:c2'])
    expect(channelNames(reader)).toEqual(['c1'])
    expect(state.errorsBySecret.has(S2)).toBe(true)
    expect(rpc.authorizeProviderMessage).toHaveBeenCalledWith(
      expect.objectContaining({ providerChannelId: 'chat-c2' }),
      { id: 'm1', text: 'message m1' }
    )
  })

  it('a swap lets an in-flight job of an excluded CC finish before the teardown (a job that never settles)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const c1 = telegramChannel('c1', S1)
    const c2 = telegramChannel('c2', S2)
    state.secrets.set(S1, 'granted').set(S2, 'granted')
    const rpc = makeRpc({
      authorizeProviderMessage: vi.fn(() => new Promise<never>(() => undefined)),
    })
    const reader = newReader(rpc)
    await bindDirect(reader, [c1, c2])
    const c2Adapter = telegramAdapterOf(reader, 'c2')!
    state.pendingMessages.set('chat-c2', [telegramMessage(c2, 'm1')])
    await reader.pollCycle()
    await until(() => rpc.authorizeProviderMessage.mock.calls.length === 1, 'the job to start')

    state.secrets.set(S2, 403)
    fireWatch([c1, c2])
    const restarting = reader.restart()
    await until(() => secretReads(S2) === 2, 'the pass to read s2')
    await vi.advanceTimersByTimeAsync(RESTART_QUEUE_DRAIN_TIMEOUT_MS - 100)
    expect(c2Adapter.disconnect).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(100)
    await restarting
    expect(c2Adapter.disconnect).toHaveBeenCalledTimes(1)
    expect(channelNames(reader)).toEqual(['c1'])
  })
})

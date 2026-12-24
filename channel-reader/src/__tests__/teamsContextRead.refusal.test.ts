/**
 * What happens to a Teams question whose adapter is replaced while its
 * conversation is read, and to the text that tells the person about it. The
 * rebuild is the real `restart()`; only HTTP is replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamsAdapter } from '../channels/teams'
import { config } from '../config'
import type { TeamsMessageHandoff } from '../handoffServer'
import {
  type TeamsReadAnswers,
  graphConversation,
  teamsQuestion,
  teamsReadHarness,
} from '../testSupport/teamsReadHarness'
import { TEAMS_GRAPH, graphError, graphMessage, graphUser } from './fixtures/teamsGraph'

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = 'test-host'
})

const UNAVAILABLE =
  'I could not read this conversation (teams_unavailable). Send your question again and mention me.'
const CONVERSATION = graphConversation([
  graphMessage(
    '1700000000010',
    graphUser(TEAMS_GRAPH.personId, TEAMS_GRAPH.personName),
    '<p>Yes, B.</p>'
  ),
])

let savedDevMode: boolean
let warn: ReturnType<typeof vi.spyOn>
let error: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  savedDevMode = config.devMode
  config.devMode = false
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => {
  vi.useRealTimers()
  config.devMode = savedDevMode
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

const lines = (spy: ReturnType<typeof vi.spyOn>, event: string) =>
  spy.mock.calls.filter((call: unknown[]) => String(call[0]).includes(event))

/** Holds the first answer of one service until the test releases it. */
function heldAnswer(answer: () => Response | Promise<Response>) {
  const arrived = deferred()
  const release = deferred()
  let first = true
  return {
    arrived: arrived.promise,
    release: release.resolve,
    answer: async () => {
      if (first) {
        first = false
        arrived.resolve()
        await release.promise
      }
      return answer()
    },
  }
}

/** Only the clock of `setTimeout` is replaced: a rebuild waits 10 s for the queues. */
const useFakeTimeouts = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
const RESTART_DRAIN_MS = 10_000

const isProcessed = (
  h: Awaited<ReturnType<typeof teamsReadHarness>>,
  handoff: TeamsMessageHandoff
) =>
  [
    ...(
      h.reader as unknown as { processedProviderEvents: Map<string, unknown> }
    ).processedProviderEvents.keys(),
  ].some(key => key.endsWith(handoff.providerEventId))

/**
 * Asks in a chat, holds one answer of the read, and rebuilds the adapters while it
 * is held. `connect` of the new adapter is held too, so the rebuild is still in
 * progress when the read fails.
 */
async function rebuildDuringRead(options: {
  hold: 'token' | 'graph' | 'senders'
  channels?: Parameters<Awaited<ReturnType<typeof teamsReadHarness>>['rebuild']>[0]
  connect?: 'held' | 'fails'
}) {
  const answers: Pick<TeamsReadAnswers, 'token' | 'graph' | 'senders'> = {
    token: () => Response.json({ access_token: 'fake-test-token', expires_in: 3600 }),
    graph: CONVERSATION,
    senders: () => Response.json({ members: [], thisBot: null, evenfireBots: [] }),
  }
  const held = heldAnswer(() => answers[options.hold]('' as never))
  const h = await teamsReadHarness({ ...answers, [options.hold]: held.answer })
  useFakeTimeouts()
  const handoff = teamsQuestion('chat')
  const asked = h.reader.handleTeamsHandoff(handoff)
  await held.arrived

  const connecting = deferred()
  const allowConnect = deferred()
  const connect = TeamsAdapter.prototype.connect
  const connectSpy = vi.spyOn(TeamsAdapter.prototype, 'connect').mockImplementation(async function (
    this: TeamsAdapter,
    credentials
  ) {
    connecting.resolve()
    await allowConnect.promise
    if (options.connect === 'fails') throw new Error('fixture connect failure')
    return connect.call(this, credentials)
  })
  const rebuilt = h.rebuild(options.channels).then(
    () => null,
    (reason: unknown) => reason
  )
  await vi.advanceTimersByTimeAsync(RESTART_DRAIN_MS)
  if (options.channels?.length !== 0) await connecting.promise
  return { h, handoff, asked, held, allowConnect, rebuilt, connectSpy }
}

describe('the refusal text and a rebuild', () => {
  it.each(['token', 'graph', 'senders'] as const)(
    'a rebuild while the read waits for its %s answer: no turn, and the text waits for the new adapter',
    async hold => {
      const run = await rebuildDuringRead({ hold })
      run.held.release()
      await vi.waitFor(() => expect(lines(warn, 'teams_context_read_failed')).toHaveLength(1))
      // Witness: the read has failed, and nothing is posted before the rebuild ends.
      expect(run.h.of('post')).toEqual([])

      run.allowConnect.resolve()
      expect(await run.rebuilt).toBeNull()
      await run.asked

      expect(run.h.posted()).toEqual([UNAVAILABLE])
      // The channel stores no conversation: the address is the one of the question.
      expect(run.h.of('post')[0]!.path).toContain(
        `/amer/v3/conversations/${run.handoff.providerConversationId}/activities`
      )
      expect(run.h.forwarded()).toEqual([])
    }
  )

  it('the channel is gone after the rebuild: the text is lost, with one log line', async () => {
    const run = await rebuildDuringRead({ hold: 'graph', channels: [] })
    run.held.release()
    await run.rebuilt
    await run.asked

    expect(lines(warn, 'teams_context_read_failed')).toHaveLength(1)
    expect(lines(warn, 'No adapter found for teams')).toHaveLength(1)
    expect(run.h.of('post')).toEqual([])
    expect(run.h.forwarded()).toEqual([])
  })
})

describe('known gap: the text of a failed read is lost', () => {
  it('the rebuild it waits for ends with an error', async () => {
    const run = await rebuildDuringRead({ hold: 'graph', connect: 'fails' })
    run.held.release()
    await vi.waitFor(() => expect(lines(warn, 'teams_context_read_failed')).toHaveLength(1))
    run.allowConnect.resolve()
    expect(await run.rebuilt).toBeInstanceOf(Error)
    await run.asked

    expect(lines(warn, 'No adapter found for teams')).toHaveLength(1)
    expect(run.h.of('post')).toEqual([])
    expect(run.h.forwarded()).toEqual([])
    expect(isProcessed(run.h, run.handoff)).toBe(true)
  })

  it('the Bot Connector refuses the token request of the text', async () => {
    const h = await teamsReadHarness({
      graph: () => Response.json(graphError('Fixture'), { status: 500 }),
      token: scope =>
        scope.includes('graph.microsoft.com')
          ? Response.json({ access_token: 'fake-test-token', expires_in: 3600 })
          : Response.json({ error: 'invalid_client' }, { status: 401 }),
    })
    const handoff = teamsQuestion('chat')
    await h.reader.handleTeamsHandoff(handoff)

    expect(lines(warn, 'teams_context_read_failed')).toHaveLength(1)
    expect(lines(error, 'reply_send_failed')).toHaveLength(1)
    expect(h.of('post')).toEqual([])
    expect(h.forwarded()).toEqual([])
    expect(isProcessed(h, handoff)).toBe(true)
  })

  it('a rebuild starts while the text waits for its token', async () => {
    const held = heldAnswer(() =>
      Response.json({ access_token: 'fake-test-token', expires_in: 3600 })
    )
    const h = await teamsReadHarness({
      graph: () => Response.json(graphError('Fixture'), { status: 500 }),
      token: scope =>
        scope.includes('graph.microsoft.com')
          ? Response.json({ access_token: 'fake-test-token', expires_in: 3600 })
          : held.answer(),
    })
    useFakeTimeouts()
    const handoff = teamsQuestion('chat')
    const asked = h.reader.handleTeamsHandoff(handoff)
    await held.arrived
    const rebuilt = h.rebuild()
    await vi.advanceTimersByTimeAsync(RESTART_DRAIN_MS)
    await rebuilt
    held.release()
    await asked

    expect(lines(warn, 'teams_context_read_failed')).toHaveLength(1)
    expect(lines(error, 'reply_send_failed')).toHaveLength(1)
    expect(h.of('post')).toEqual([])
    expect(h.forwarded()).toEqual([])
    expect(isProcessed(h, handoff)).toBe(true)
  })

  it('a rebuild while the person is being authorized: no read starts', async () => {
    const held = heldAnswer(() => Response.json({ authorized: true }))
    const h = await teamsReadHarness({ graph: CONVERSATION, authorize: held.answer })
    useFakeTimeouts()
    const asked = h.reader.handleTeamsHandoff(teamsQuestion('chat'))
    await held.arrived
    const rebuilt = h.rebuild([])
    await vi.advanceTimersByTimeAsync(RESTART_DRAIN_MS)
    await rebuilt
    held.release()
    await asked

    expect(lines(warn, 'provider_event_skipped_no_adapter')).toHaveLength(1)
    expect(h.of('graph')).toEqual([])
    expect(h.of('post')).toEqual([])
    expect(h.forwarded()).toEqual([])
  })
})

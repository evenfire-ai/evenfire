// @vitest-environment jsdom
/**
 * D-4: opening a catalog session hydrates it into the local index with the
 * server's activity as `updatedAt`. Opening is not activity of this device
 * (L1, E20), so once the index is read again (restart, new scope) that entry
 * must not count as a local candidate (DEC-7): a head that does not list the
 * session takes it out of the list, and a team switch never brings another
 * team's sessions into the new team's list.
 *
 * Real controller, real chat store, the contract's catalog pages; only `Date`
 * is faked so the server activity sits inside the lag grace.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import type { SessionCatalogDbRow } from '@clerum/session-catalog-contract'
import { CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import { dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import type { CatalogSessionsQuery } from '../../../../../src/types'
import {
  type RenderAppControllerResult,
  installAppControllerClerum,
  renderAppController,
} from './__fixtures__/appControllerHarness'
import { serverSessionMessages } from './__fixtures__/catalogFixtures'
import { type FakeCatalogServer, createFakeCatalogServer } from './__fixtures__/fakeCatalogServer'
import { type MockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const A = 'agent-a'
const B = 'agent-b'
const C = 'agent-c'
const MINUTE = 60_000
type Team = 'team-1' | 'team-2'

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

function visible(app: RenderAppControllerResult) {
  return app.result.current.latestChatSessions.map(s => `${s.agentRef}:${s.id}`)
}

function selectedList(app: RenderAppControllerResult) {
  return app.result.current.chatList.map(s => s.id)
}

/** A finished turn at the catalog row's activity: what an opening hydrates. */
function transcriptOf(servers: Record<Team, FakeCatalogServer>) {
  return async (_host: string, agent: string, chatId: string) => {
    const row = [...servers['team-1'].rows(), ...servers['team-2'].rows()].find(
      r => r.hostRef === agent && r.chatId === chatId
    )
    if (!row) return serverSessionMessages(agent, chatId, { state: 'idle' })
    const at = Number(row.lastActivityAt)
    return serverSessionMessages(agent, chatId, {
      state: 'idle',
      totalTurns: 1,
      turns: [
        {
          number: 1,
          user_input: `question in ${chatId}`,
          response: `answer in ${chatId}`,
          started_at: new Date(at - MINUTE).toISOString(),
          completed_at: new Date(at).toISOString(),
        },
      ],
    })
  }
}

interface World {
  clerum: MockClerum
  servers: Record<Team, FakeCatalogServer>
  team: { current: Team }
  app: RenderAppControllerResult
}

async function boot(
  rows: Record<Team, SessionCatalogDbRow[]>,
  agentsOf: Record<Team, string[]>
): Promise<World> {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined)
  const { clerum, handle } = installAppControllerClerum({ agentNames: agentsOf['team-1'] })
  const team = { current: 'team-1' as Team }
  const servers: Record<Team, FakeCatalogServer> = {
    'team-1': clerum.catalogServer,
    'team-2': createFakeCatalogServer(),
  }
  servers['team-1'].setRows(rows['team-1'])
  servers['team-2'].setRows(rows['team-2'])
  clerum.catalog.listSessions.mockImplementation((query: CatalogSessionsQuery = {}) =>
    servers[team.current].listSessions(query)
  )
  clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
  clerum.rpc.loadSessionMessages.mockImplementation(transcriptOf(servers))
  const switchSession = handle.switchTeam.getMockImplementation() as (
    id: string
  ) => Promise<unknown>
  handle.switchTeam.mockImplementation(async (teamId: string) => {
    const session = await switchSession(teamId)
    team.current = teamId === 'team-2' ? 'team-2' : 'team-1'
    return session
  })
  const original = handle.refreshCatalog.getMockImplementation() as () => Promise<unknown>
  handle.refreshCatalog.mockImplementation(async () => {
    const catalog = (await original()) as Record<string, unknown>
    const names = agentsOf[team.current]
    return { ...catalog, agentNames: [...names], userAgentNames: [...names] }
  })
  const app = renderAppController()
  const world = { clerum, servers, team, app }
  await bootedWithHead(world)
  return world
}

async function bootedWithHead(world: World) {
  const calls = world.servers[world.team.current].calls.length
  await waitFor(() => expect(world.app.result.current.isAuthenticated).toBe(true), {
    timeout: 10_000,
  })
  await waitFor(() => expect(world.app.result.current.initialExperienceLoading).toBe(false), {
    timeout: 10_000,
  })
  await waitFor(
    () => expect(world.servers[world.team.current].calls.length).toBeGreaterThan(calls),
    { timeout: 10_000 }
  )
  await settle()
}

/** E3 on a catalog session, until the hydration has written the index entry. */
async function openAndHydrate(world: World, agent: string, chatId: string) {
  act(() => {
    world.app.result.current.handleSelectChatAgent(agent, { chatId })
  })
  await waitFor(
    async () => {
      const index = await world.clerum.readIndex(agent)
      expect(index.chats.some(c => c.id === chatId)).toBe(true)
    },
    { timeout: 10_000 }
  )
  await settle()
  return (await world.clerum.readIndex(agent)).chats.find(c => c.id === chatId)!
}

describe('D-4: a hydrated index entry is not local activity after the index is read again', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
    uninstallMockClerum()
  })

  it('(a) same team: a restart inside the grace does not keep an opened session the catalog no longer lists', async () => {
    const t0 = Date.now()
    const opened = dbRow(A, 't1-opened', t0 - MINUTE)
    const other = dbRow(A, 't1-other', t0 - 2 * MINUTE)
    const world = await boot(
      { 'team-1': [opened, other], 'team-2': [] },
      { 'team-1': [A, B], 'team-2': [A, B] }
    )
    expect(visible(world.app)).toContain(`${A}:t1-opened`)

    const entry = await openAndHydrate(world, A, 't1-opened')
    // The hydration wrote the server's activity, not the moment it was opened.
    expect(Date.parse(entry.updatedAt)).toBe(t0 - MINUTE)

    // Leave it, so the open chat is not what keeps the row.
    await openAndHydrate(world, A, 't1-other')
    expect(world.app.result.current.activeChatId).toBe('t1-other')

    // Hidden on the server (another device), then a restart inside the grace.
    world.servers['team-1'].hideWhere(r => r.chatId === 't1-opened')
    vi.setSystemTime(t0 + 31_000)
    expect(Date.now() - (t0 - MINUTE)).toBeLessThan(CATALOG_LAG_GRACE_MS)
    world.app.unmount()
    await settle()
    world.app = renderAppController()
    await bootedWithHead(world)
    // The index read and the head both landed; nothing is in flight.
    await waitFor(() => expect(world.servers['team-1'].pending()).toHaveLength(0))
    await settle()

    expect(world.app.result.current.activeChatId).not.toBe('t1-opened')
    expect(visible(world.app)).not.toContain(`${A}:t1-opened`)
    expect(selectedList(world.app)).not.toContain('t1-opened')
  })

  it("(b) team switch: the new team's list holds no session of the previous team", async () => {
    const t0 = Date.now()
    const shared = dbRow(A, 't1-shared-agent', t0 - MINUTE)
    const onlyT1 = dbRow(C, 't1-only-agent', t0 - 2 * MINUTE)
    const t2Row = dbRow(B, 't2-s0', t0 - 3 * MINUTE)
    const world = await boot(
      { 'team-1': [shared, onlyT1], 'team-2': [t2Row] },
      // A is a personal agent (both teams), C is team-1's only.
      { 'team-1': [A, C], 'team-2': [A, B] }
    )
    // The shared agent's session first: the open chat at the switch is one of
    // an agent team-2 does not have, so it is not what keeps a row.
    await openAndHydrate(world, A, 't1-shared-agent')
    await openAndHydrate(world, C, 't1-only-agent')

    vi.setSystemTime(t0 + 31_000)
    let done = false
    act(() => {
      void world.app.result.current.handleEnsureTeamContext({ teamId: 'team-2' }).finally(() => {
        done = true
      })
    })
    await waitFor(() => expect(done).toBe(true), { timeout: 10_000 })
    await waitFor(() => expect(world.servers['team-2'].calls.length).toBeGreaterThan(0), {
      timeout: 10_000,
    })
    await waitFor(() => expect(world.servers['team-2'].pending()).toHaveLength(0))
    await settle(12)

    expect(world.team.current).toBe('team-2')
    expect(world.app.result.current.activeChatId).not.toBe('t1-shared-agent')
    const list = visible(world.app)
    const t2Agents = new Set([A, B])
    expect(list.filter(key => key.split(':')[1]!.startsWith('t1-'))).toEqual([])
    expect(list.filter(key => !t2Agents.has(key.split(':')[0]!))).toEqual([])
    expect(list).toContain(`${B}:t2-s0`)
  })
  it('(c) a send in a hydrated chat is local activity: it stays a candidate after a restart inside the grace', async () => {
    const t0 = Date.now()
    const sent = dbRow(A, 't1-sent', t0 - MINUTE)
    const other = dbRow(A, 't1-other', t0 - 2 * MINUTE)
    const world = await boot(
      { 'team-1': [sent, other], 'team-2': [] },
      { 'team-1': [A, B], 'team-2': [A, B] }
    )
    await openAndHydrate(world, A, 't1-sent')

    world.clerum.rpc.invokeHostMessage.mockResolvedValue({ taskId: 'task-c' })
    act(() => {
      void world.app.result.current.handleSendAgentMessage('a local message')
    })
    // The send's index write is what this case is about; the terminal never
    // arrives before the restart.
    await waitFor(
      async () => {
        const entry = (await world.clerum.readIndex(A)).chats.find(c => c.id === 't1-sent')
        expect(Date.parse(entry!.updatedAt)).toBeGreaterThan(t0 - MINUTE)
      },
      { timeout: 10_000 }
    )
    await settle()

    await openAndHydrate(world, A, 't1-other')
    expect(world.app.result.current.activeChatId).toBe('t1-other')

    // The catalog's outbox lags behind the send: the head does not list it.
    world.servers['team-1'].hideWhere(r => r.chatId === 't1-sent')
    vi.setSystemTime(t0 + 31_000)
    world.app.unmount()
    await settle()
    world.app = renderAppController()
    await bootedWithHead(world)
    await waitFor(() => expect(world.servers['team-1'].pending()).toHaveLength(0))
    await settle()

    expect(world.app.result.current.activeChatId).not.toBe('t1-sent')
    expect(visible(world.app)).toContain(`${A}:t1-sent`)
  })

  it('(d) a terminal in a hydrated chat is local activity: it stays a candidate after a restart inside the grace', async () => {
    const t0 = Date.now()
    const live = dbRow(A, 't1-live', t0 - MINUTE, { state: 'processing', activeTaskId: 'task-d' })
    const other = dbRow(A, 't1-other', t0 - 2 * MINUTE)
    const world = await boot(
      { 'team-1': [live, other], 'team-2': [] },
      { 'team-1': [A, B], 'team-2': [A, B] }
    )
    // The session is running on the server: opening it rejoins the live task.
    const loadTranscript = world.clerum.rpc.loadSessionMessages.getMockImplementation()!
    world.clerum.rpc.loadSessionMessages.mockImplementation(
      async (host: string, agent: string, chatId: string) =>
        chatId === 't1-live'
          ? serverSessionMessages(agent, chatId, {
              state: 'processing',
              activeTaskId: 'task-d',
              totalTurns: 1,
              turns: [
                {
                  number: 1,
                  user_input: 'question in t1-live',
                  started_at: new Date(t0 - MINUTE).toISOString(),
                },
              ],
            })
          : loadTranscript(host, agent, chatId)
    )
    world.clerum.rpc.getTaskResult.mockResolvedValue({ response: 'the answer' })
    const entry = await openAndHydrate(world, A, 't1-live')
    expect(entry.updatedAtFromServer).toBe(true)
    await waitFor(() => expect(world.clerum.hasProgressHandler('task-d')).toBe(true), {
      timeout: 10_000,
    })

    // The terminal lands here: the reply is this device's only write to the chat.
    await act(async () => {
      world.clerum.emitTaskProgress('task-d', { type: 'open', taskId: 'task-d', hostRef: A })
      world.clerum.emitTaskProgress('task-d', {
        type: 'terminal',
        data: { taskId: 'task-d', status: 'completed' },
      })
    })
    // Wait for the append's index step, not just the call: a restart that read
    // the index first would see the entry as it was before the terminal.
    await waitFor(
      async () => {
        const indexed = (await world.clerum.readIndex(A)).chats.find(c => c.id === 't1-live')
        expect(Date.parse(indexed!.updatedAt)).toBeGreaterThan(t0 - MINUTE)
      },
      { timeout: 10_000 }
    )
    expect(world.clerum.chat.appendMessages.mock.calls.some(call => call[1] === 't1-live')).toBe(
      true
    )
    await settle()
    expect(world.clerum.chat.upsertMessages.mock.calls.some(call => call[1] === 't1-live')).toBe(
      false
    )

    await openAndHydrate(world, A, 't1-other')
    expect(world.app.result.current.activeChatId).toBe('t1-other')

    // The catalog's outbox lags behind the terminal: the head does not list it.
    world.servers['team-1'].hideWhere(r => r.chatId === 't1-live')
    vi.setSystemTime(t0 + 31_000)
    world.app.unmount()
    await settle()
    world.app = renderAppController()
    await bootedWithHead(world)
    await waitFor(() => expect(world.servers['team-1'].pending()).toHaveLength(0))
    await settle()

    expect(world.app.result.current.activeChatId).not.toBe('t1-live')
    expect(visible(world.app)).toContain(`${A}:t1-live`)
  })
})

/**
 * S-85 for a hydrated entry: the index adds the server activity it recorded at
 * the opening to a row the head already brought, whichever arrives first.
 */
describe('a hydrated entry orders the list the same whether the index or the head lands first', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
    uninstallMockClerum()
  })

  async function orderAfterRestart(indexFirst: boolean) {
    const t0 = Date.now()
    const peer = dbRow(A, 'peer', t0 - 2 * MINUTE)
    const world = await boot({ 'team-1': [peer], 'team-2': [] }, { 'team-1': [A], 'team-2': [A] })
    // Opened by id before the catalog lists it: the hydration records the
    // transcript's last turn as the server activity.
    const loadTranscript = world.clerum.rpc.loadSessionMessages.getMockImplementation()!
    world.clerum.rpc.loadSessionMessages.mockImplementation(
      async (host: string, agent: string, chatId: string) =>
        chatId === 'linked'
          ? serverSessionMessages(agent, chatId, {
              state: 'idle',
              totalTurns: 1,
              turns: [
                {
                  number: 1,
                  user_input: 'question',
                  response: 'answer',
                  started_at: new Date(t0 - 2 * MINUTE).toISOString(),
                  completed_at: new Date(t0 - MINUTE).toISOString(),
                },
              ],
            })
          : loadTranscript(host, agent, chatId)
    )
    const entry = await openAndHydrate(world, A, 'linked')
    expect(entry.updatedAtFromServer).toBe(true)
    expect(Date.parse(entry.updatedAt)).toBe(t0 - MINUTE)
    await openAndHydrate(world, A, 'peer')

    // The catalog then lists it with an older activity (its outbox lags).
    world.servers['team-1'].addRows([dbRow(A, 'linked', t0 - 3 * MINUTE)])
    vi.setSystemTime(t0 + 31_000)
    world.app.unmount()
    await settle()

    let releaseIndex!: () => void
    const indexGate = new Promise<void>(resolve => {
      releaseIndex = resolve
    })
    world.clerum.chat.getIndex.mockImplementation(async (agentRef: string) => {
      if (!indexFirst) await indexGate
      return world.clerum.readIndex(agentRef)
    })
    world.app = renderAppController()
    await bootedWithHead(world)
    await waitFor(() => expect(world.servers['team-1'].pending()).toHaveLength(0))
    await settle()
    // The head was published before the index read resolved.
    if (!indexFirst) expect(visible(world.app)).toContain(`${A}:linked`)
    releaseIndex()
    await settle(12)
    return visible(world.app)
  }

  it('index read after the head', async () => {
    expect(await orderAfterRestart(false)).toEqual([`${A}:linked`, `${A}:peer`])
  })

  it('index read before the head', async () => {
    expect(await orderAfterRestart(true)).toEqual([`${A}:linked`, `${A}:peer`])
  })
})

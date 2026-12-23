/**
 * Model-based test of the People page. The operator moves between two channels
 * while a scheduler orders the answers of the two reads of every opening, any
 * of which may fail. The reference holds the last channel opened and what its
 * own two reads answered. Only `fetch` is replaced.
 */
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import fc from 'fast-check'
import ExternalChannelPeoplePage from '../../app/communication-channels/[name]/people/page'

const navigation = vi.hoisted(() => ({ name: '' }))

vi.mock('next/navigation', () => ({
  useParams: () => ({ name: navigation.name }),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@components/AuthGate', () => ({
  AuthGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('@components/DashboardLayout', () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

const LISTS = ['linked-people', 'unlinked-senders'] as const
type List = (typeof LISTS)[number]
type Channel = 'channel-a' | 'channel-b'
/** What one table shows: a wait, or the one row or error stamped by its read. */
type Shown = 'loading' | string

type Reference = {
  channel: Channel | null
  /** Counts the openings, so that two of one channel have different rows. */
  opening: number
  shown: Record<List, Shown>
}
type Real = {
  scheduler: fc.Scheduler
  page: ReturnType<typeof render> | null
  /** The list whose read fails in the opening being made. */
  failing: List | null
}
type Cmd = fc.AsyncCommand<Reference, Real>

const counts: Record<string, number> = {}
function count(name: string) {
  counts[name] = (counts[name] ?? 0) + 1
}

function body(list: List, stamp: string) {
  const at = '2026-12-18T12:00:00.000Z'
  const account = { medium: 'slack', providerWorkspaceId: 'T0EXAMPLE', providerAccountId: stamp }
  const item =
    list === 'linked-people'
      ? {
          ...account,
          userId: 'user-1',
          name: 'Person One',
          email: 'one@example.com',
          linkedBy: 'email',
          linkedSince: at,
        }
      : { ...account, outcome: 'no_user_match', matchedUser: null, lastSeenAt: at }
  return { items: [item], more: false }
}

function installFetch(model: Reference, real: Real) {
  // The abort signal is ignored: an answer already on its way still arrives.
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const [channel, list] = String(input).split('/').slice(-2) as [Channel, List]
    const { opening } = model
    const fails = real.failing === list
    const stamp = `${channel}#${opening}`
    expect(LISTS).toContain(list)
    await real.scheduler.schedule(Promise.resolve(), `${list} ${stamp}${fails ? ' fails' : ''}`)
    // The reference learns an answer only when it belongs to the last opening.
    if (opening === model.opening) model.shown[list] = fails ? `failed ${stamp}` : stamp
    else count('late answer of an earlier opening')
    return new Response(
      JSON.stringify(fails ? { error: 'internal', message: `failed ${stamp}` } : body(list, stamp)),
      { status: fails ? 500 : 200, headers: { 'content-type': 'application/json' } }
    )
  })
}

async function flush() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

function shownBy(list: List): Shown {
  const table = screen.getByRole('table', {
    name: list === 'linked-people' ? 'Linked people' : 'Senders without a link',
  })
  if (within(table).queryByRole('status')) return 'loading'
  const alert = within(table).queryByRole('alert')
  if (alert) return alert.textContent!.replace(/^Could not load [^:]+: /, '')
  const rows = within(table).getAllByRole('row').slice(1)
  expect(rows).toHaveLength(1)
  return within(rows[0]).getAllByRole('cell')[list === 'linked-people' ? 2 : 0].textContent!
}

/** F6: both tables hold what the reads of the last opening answered, and nothing else. */
async function check(model: Reference) {
  await flush()
  if (!model.channel) return
  expect(screen.getByRole('heading', { name: model.channel })).toBeInTheDocument()
  for (const list of LISTS) expect(shownBy(list)).toBe(model.shown[list])
}

class Open implements Cmd {
  constructor(
    readonly channel: Channel,
    readonly failing: List | null
  ) {}
  check = (model: Reference) => model.channel !== this.channel
  async run(model: Reference, real: Real) {
    // The reference moves first: the page starts its reads during the render.
    model.channel = this.channel
    model.opening += 1
    model.shown = { 'linked-people': 'loading', 'unlinked-senders': 'loading' }
    real.failing = this.failing
    navigation.name = this.channel
    // The same mounted page moves to the other channel, as its effect must cope with it.
    if (real.page) real.page.rerender(<ExternalChannelPeoplePage />)
    else real.page = render(<ExternalChannelPeoplePage />)
    if (model.opening > 2) count('return to a channel')
    if (this.failing) count('opening with a failed read')
    await check(model)
  }
  toString = () => `open(${this.channel}, ${this.failing})`
}

class Answer implements Cmd {
  check = () => true
  async run(model: Reference, real: Real) {
    if (real.scheduler.count() === 0) return
    await act(async () => {
      await real.scheduler.waitOne()
    })
    await check(model)
  }
  toString = () => 'answer'
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('shows only what the reads of the last opening answered, in any order', async () => {
  const failing = fc.constantFrom(null, null, ...LISTS)
  await fc.assert(
    fc
      .asyncProperty(
        fc.scheduler(),
        fc.commands(
          [
            failing.map(list => new Open('channel-a', list)),
            failing.map(list => new Open('channel-b', list)),
            fc.constant(new Answer()),
          ],
          { maxCommands: 14 }
        ),
        async (scheduler, commands) => {
          const model: Reference = {
            channel: null,
            opening: 0,
            shown: { 'linked-people': 'loading', 'unlinked-senders': 'loading' },
          }
          const real: Real = { scheduler, page: null, failing: null }
          installFetch(model, real)
          await fc.asyncModelRun(() => ({ model, real }), commands)
          // At rest: every read has answered.
          while (scheduler.count() > 0) await new Answer().run(model, real)
          await check(model)
          if (model.channel) {
            expect(Object.values(model.shown)).not.toContain('loading')
            count('at rest')
          }
        }
      )
      .afterEach(() => {
        cleanup()
      }),
    { numRuns: 100 }
  )
  // The interesting moments did happen.
  for (const moment of [
    'late answer of an earlier opening',
    'return to a channel',
    'opening with a failed read',
    'at rest',
  ]) {
    expect(counts[moment] ?? 0, moment).toBeGreaterThan(0)
  }
}, 60_000)

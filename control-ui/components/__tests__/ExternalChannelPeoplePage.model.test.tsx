/**
 * Model-based test of the People page. The operator moves between two channels
 * while a scheduler orders the answers of the three reads of every opening, any
 * of which may fail. The reference holds the last channel opened and what its
 * own three reads answered. Only `fetch` is replaced.
 */
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import fc from 'fast-check'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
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

const PARTS = ['header', 'linked-people', 'unlinked-senders'] as const
type Part = (typeof PARTS)[number]
type Channel = 'channel-a' | 'channel-b'
/** What one part shows: a wait, or the agent, the row or the error stamped by its read. */
type Shown = 'loading' | string

type Reference = {
  channel: Channel | null
  /** Counts the openings, so that two of one channel have different rows. */
  opening: number
  shown: Record<Part, Shown>
}
type Real = {
  scheduler: fc.Scheduler
  page: ReturnType<typeof render> | null
  /** The part whose read fails in the opening being made. */
  failing: Part | null
}
type Cmd = fc.AsyncCommand<Reference, Real>

const counts: Record<string, number> = {}
function count(name: string) {
  counts[name] = (counts[name] ?? 0) + 1
}

const allLoading = (): Reference['shown'] => ({
  header: 'loading',
  'linked-people': 'loading',
  'unlinked-senders': 'loading',
})

/** control-api's test of the two lists gets the same answers from the routes. */
const contract = JSON.parse(
  readFileSync(resolve(__dirname, '../../../tests/contracts/external-channel-people.json'), 'utf8')
) as Record<'linkedPeople' | 'unlinkedSenders', { items: Array<Record<string, unknown>> }>

function body(part: Part, stamp: string) {
  if (part === 'header') {
    return {
      metadata: { name: stamp.split('#')[0], namespace: 'channels' },
      spec: { hostRef: stamp, slackSettings: { workspaceId: 'T0EXAMPLE' } },
    }
  }
  const list = part === 'linked-people' ? contract.linkedPeople : contract.unlinkedSenders
  return { ...list, items: [{ ...list.items[0], providerAccountId: stamp }] }
}

function installFetch(model: Reference, real: Real) {
  // The abort signal is ignored: an answer already on its way still arrives.
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    // Not one of the page's three reads: its notice has its own tests.
    if (String(input).endsWith('/slack-email-permission')) {
      return new Response(JSON.stringify({ state: 'granted' }), { status: 200 })
    }
    const [channel, part = 'header'] = String(input)
      .split('/communication-channels/')[1]
      .split('/') as [Channel, Part?]
    const { opening } = model
    const fails = real.failing === part
    const stamp = `${channel}#${opening}`
    expect(PARTS).toContain(part)
    await real.scheduler.schedule(Promise.resolve(), `${part} ${stamp}${fails ? ' fails' : ''}`)
    // The reference learns an answer only when it belongs to the last opening.
    if (opening === model.opening) model.shown[part] = fails ? `failed ${stamp}` : stamp
    else count('late answer of an earlier opening')
    return new Response(
      JSON.stringify(fails ? { error: 'internal', message: `failed ${stamp}` } : body(part, stamp)),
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

/**
 * Reads the page with selectors: a query by role computes the accessibility of
 * the whole page, and this runs about a thousand times. The page test queries
 * by role.
 */
function shownBy(part: Part): Shown {
  if (part === 'header') {
    const agent = screen.queryByText(/^Agent: /)
    const error = screen.queryByText(/^Could not load the channel details: /)
    // The chip belongs to the same answer as the agent.
    expect(document.querySelectorAll('.cu-chip')).toHaveLength(agent ? 1 : 0)
    expect(agent && error).toBeNull()
    return (agent ?? error)?.textContent!.replace(/^[^:]+: /, '') ?? 'loading'
  }
  const label = part === 'linked-people' ? 'Linked people' : 'Senders without a link'
  const tables = document.querySelectorAll(`table[aria-label="${label}"]`)
  expect(tables).toHaveLength(1)
  const [table] = tables
  if (table.querySelector('[role="status"]')) return 'loading'
  const alert = table.querySelector('[role="alert"]')
  if (alert) return alert.textContent!.replace(/^Could not load [^:]+: /, '')
  const rows = table.querySelectorAll('tbody tr')
  expect(rows).toHaveLength(1)
  return rows[0].querySelectorAll('td')[part === 'linked-people' ? 2 : 0].textContent!
}

/** The header and both tables hold what the reads of the last opening answered, and nothing else. */
async function check(model: Reference) {
  await flush()
  if (!model.channel) return
  const headings = [...document.querySelectorAll('h1, h2')].map(heading => heading.textContent)
  expect(headings).toContain(model.channel)
  for (const part of PARTS) expect(shownBy(part)).toBe(model.shown[part])
}

class Open implements Cmd {
  constructor(
    readonly channel: Channel,
    readonly failing: Part | null
  ) {}
  check = (model: Reference) => model.channel !== this.channel
  async run(model: Reference, real: Real) {
    // The reference moves first: the page starts its reads during the render.
    model.channel = this.channel
    model.opening += 1
    model.shown = allLoading()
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
  const failing = fc.constantFrom(null, null, null, ...PARTS)
  await fc.assert(
    fc
      .asyncProperty(
        fc.scheduler(),
        fc.commands(
          [
            failing.map(part => new Open('channel-a', part)),
            failing.map(part => new Open('channel-b', part)),
            fc.constant(new Answer()),
          ],
          { maxCommands: 18 }
        ),
        async (scheduler, commands) => {
          const model: Reference = {
            channel: null,
            opening: 0,
            shown: allLoading(),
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

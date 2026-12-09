import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import fc from 'fast-check'
import { getAdminUsers, putGfsGrant } from '@lib/api'
import { GfsGrantPanel } from '../GfsGrantPanel'
import { ToastProvider } from '../Toast'
import fixture from './fixtures/evendrive-active-users.json'

const { directory } = fixture
vi.mock('@lib/api', () => ({
  apiGet: vi.fn().mockResolvedValue({ resourceId: 'fixture-root', path: '/', kind: 'file' }),
  getAdminUsers: vi.fn(),
  getAdminTeams: vi.fn().mockResolvedValue({ items: [] }),
  getHosts: vi.fn().mockResolvedValue({ items: [] }),
  getRecipes: vi.fn().mockResolvedValue({ items: [] }),
  getGfsGrants: vi.fn().mockResolvedValue({ items: [] }),
  getGfsShares: vi.fn().mockResolvedValue({ items: [] }),
  deleteGfsGrant: vi.fn(),
  deleteGfsShare: vi.fn(),
  putGfsGrant: vi.fn(),
}))

const active = directory.active[0]
const retired = directory.historical.find(user => user.id === directory.retiredId)!
type Query = 'all' | 'active' | 'retired'
type Model = { mounted: boolean; ready: boolean; selected: boolean; query: Query }
type Real = { scheduler: fc.Scheduler; view: ReturnType<typeof render> | null }
function compare(m: Model) {
  if (!m.mounted) return
  expect(Boolean(screen.queryByRole('button', { name: `Remove ${active.name}` }))).toBe(m.selected)
  if (!m.ready) return
  fireEvent.focus(screen.getByRole('combobox', { name: 'Add people, teams, agents, or workflows' }))
  const list = screen.getByRole('listbox', { name: 'Available grant subjects' })
  expect(Boolean(within(list).queryByRole('option', { name: active.name! }))).toBe(
    !m.selected && m.query !== 'retired'
  )
  expect(within(list).queryByRole('option', { name: retired.name! })).toBeNull()
}
class Open implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>) {
    return !m.mounted
  }
  async run(m: Model, r: Real) {
    await act(async () => {
      r.view = render(
        <ToastProvider>
          <GfsGrantPanel
            resource={{
              resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
              name: 'fixture',
              gfsUri: 'gfs://main/fixture',
              kind: 'file',
            }}
          />
        </ToastProvider>
      )
    })
    Object.assign(m, { mounted: true, ready: false, selected: false, query: 'all' })
    compare(m)
  }
  toString() {
    return 'open'
  }
}
class Settle implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>) {
    return m.mounted && !m.ready
  }
  async run(m: Model, r: Real) {
    await act(async () => {
      await r.scheduler.waitAll()
    })
    m.ready = true
    compare(m)
  }
  toString() {
    return 'settle directory'
  }
}
class Search implements fc.AsyncCommand<Model, Real> {
  constructor(readonly query: Query) {}
  check(m: Readonly<Model>) {
    return m.mounted && m.ready
  }
  async run(m: Model) {
    const value =
      this.query === 'active' ? active.email : this.query === 'retired' ? retired.email : ''
    fireEvent.change(
      screen.getByRole('combobox', { name: 'Add people, teams, agents, or workflows' }),
      { target: { value } }
    )
    m.query = this.query
    compare(m)
  }
  toString() {
    return `search ${this.query}`
  }
}
class Select implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>) {
    return m.mounted && m.ready && !m.selected && m.query !== 'retired'
  }
  async run(m: Model) {
    fireEvent.click(screen.getByRole('option', { name: active.name! }))
    m.selected = true
    m.query = 'all'
    compare(m)
  }
  toString() {
    return 'select active'
  }
}
class Remove implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>) {
    return m.mounted && m.selected
  }
  async run(m: Model) {
    fireEvent.click(screen.getByRole('button', { name: `Remove ${active.name}` }))
    m.selected = false
    m.query = 'all'
    compare(m)
  }
  toString() {
    return 'remove active'
  }
}
class Back implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>) {
    return m.mounted && m.selected
  }
  async run(m: Model) {
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    m.selected = false
    compare(m)
  }
  toString() {
    return 'back'
  }
}
class Submit implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>) {
    return m.mounted && m.selected
  }
  async run(m: Model) {
    const before = vi.mocked(putGfsGrant).mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Share' }))
    await waitFor(() => expect(vi.mocked(putGfsGrant)).toHaveBeenCalledTimes(before + 1))
    expect(vi.mocked(putGfsGrant).mock.calls[before][0].subjects).toEqual([
      { type: 'user', id: active.id },
    ])
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: `Remove ${active.name}` })).toBeNull()
    )
    m.selected = false
    compare(m)
  }
  toString() {
    return 'submit active grant'
  }
}
class Close implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>) {
    return m.mounted
  }
  async run(m: Model, r: Real) {
    await act(async () => {
      r.view?.unmount()
    })
    r.view = null
    m.mounted = false
    m.ready = false
    m.selected = false
    m.query = 'all'
  }
  toString() {
    return 'close'
  }
}
afterEach(cleanup)
it('matches active candidate visibility through generated picker lifecycles', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.commands(
        [
          fc.constant(new Open()),
          fc.constant(new Settle()),
          fc.constant(new Search('all')),
          fc.constant(new Search('active')),
          fc.constant(new Search('retired')),
          fc.constant(new Select()),
          fc.constant(new Remove()),
          fc.constant(new Back()),
          fc.constant(new Submit()),
          fc.constant(new Close()),
        ],
        { maxCommands: 12 }
      ),
      async (scheduler, commands) => {
        vi.mocked(putGfsGrant).mockReset().mockResolvedValue({
          ok: true,
          resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          updated: [],
          count: 1,
        })
        vi.mocked(getAdminUsers)
          .mockReset()
          .mockImplementation((() =>
            scheduler.schedule(
              Promise.resolve({ items: directory.historical }),
              'directory'
            )) as typeof getAdminUsers)
        const model: Model = { mounted: false, ready: false, selected: false, query: 'all' }
        const real: Real = { scheduler, view: null }
        try {
          await new Open().run(model, real)
          await new Settle().run(model, real)
          await new Select().run(model)
          await new Submit().run(model)
          await fc.asyncModelRun(() => ({ model, real }), commands)
        } finally {
          await act(async () => {
            real.view?.unmount()
            await scheduler.waitAll()
          })
          cleanup()
        }
      }
    ),
    { numRuns: 40 }
  )
}, 30000)

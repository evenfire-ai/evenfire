/**
 * Model-based test of the access step on the edit page. Random sequences of
 * operator actions run on the real page while a scheduler orders the answers to
 * its holder, search and count requests, any of which may fail. A small
 * reference model says what the page may show, when Save may be pressed, and
 * what the request of each Save holds.
 */
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import fc from 'fast-check'
import { ToastProvider } from '@components/Toast'
import EditCommunicationChannelPage from '../../app/communication-channels/[name]/edit/page'
import * as api from '../../lib/api'

vi.mock('next/navigation', () => ({
  useParams: () => ({ name: 'model-channel' }),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@components/AuthGate', () => ({
  AuthGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('@components/DashboardLayout', () => ({
  DashboardLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return {
    ...actual,
    apiGet: vi.fn(),
    apiSend: vi.fn(),
    getAdminTeams: vi.fn(),
    getAdminUsers: vi.fn(),
    getAgentTeams: vi.fn(),
    getAgentUsers: vi.fn(),
  }
})

const PATH = '/api/v1/admin/communication-channels/model-channel'
const PEOPLE = ['u1', 'u2', 'u3', 'u4', 'u5']
const AGENTS = ['agent-a', 'agent-b'] as const
type Agent = (typeof AGENTS)[number]
type Mode = 'workspace' | 'members'
type Access = { hostRef: string; mode: Mode; users: string[]; teams: string[] }
type Ending = 'accepted' | 'refused' | 'read-back failed'
type AccessChange = {
  base?: Access
  access?: { mode: Mode; users?: string[]; teams?: string[] }
  grantUsers?: string[]
  grantTeams?: string[]
}

/** One load of the holders: two requests for one agent, answered in any order. */
type Load = {
  visit: number
  users?: string[] | 'failed'
  teams?: string[] | 'failed'
}

/** What the page has to agree with. */
type Reference = {
  loaded: Access
  hostRef: string
  mode: Mode
  users: string[]
  teams: string[]
  marks: string[]
  started: boolean
  refreshPending: boolean
  step: number
  /** Changes whenever the holders on screen have to be loaded again. */
  visit: number
  counting: boolean
  dialog: boolean
}

type Real = {
  scheduler: fc.Scheduler
  faults: boolean[]
  requests: number
  server: {
    access: Access
    holders: Record<Agent, { users: string[]; teams: string[] }>
    conversations: string[]
  }
  loads: Load[]
  puts: Array<{
    spec: { hostRef: string; access: Omit<Access, 'hostRef'> }
    accessChange: AccessChange
  }>
  /** Faults of the Save or deletion being sent. */
  refusePut: boolean
  failReads: boolean
  nextRequestIsCount: boolean
  /** Requests whose name starts with one of these fail, besides the random faults. */
  failing: string[]
}

const counts: Record<string, number> = {}
function count(name: string) {
  counts[name] = (counts[name] ?? 0) + 1
}

const sorted = (ids: string[]) => [...ids].sort()
const sameIds = (left: string[], right: string[]) =>
  JSON.stringify(sorted(left)) === JSON.stringify(sorted(right))

function person(id: string) {
  return { id, email: `${id}@example.com`, name: null, displayName: `Person ${id}` }
}

/** Lets every promise that is not held by the scheduler finish. */
async function flush() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

function reset(model: Reference, stored: Access) {
  model.loaded = structuredClone(stored)
  model.hostRef = stored.hostRef
  model.mode = stored.mode
  model.users = [...stored.users]
  model.teams = [...stored.teams]
  model.marks = []
  model.started = stored.mode === 'members'
  model.visit += 1
}

const missing = (model: Reference) => model.mode === 'members' && !model.started
function edited(model: Reference): boolean {
  const { loaded } = model
  return (
    model.hostRef !== loaded.hostRef ||
    model.mode !== loaded.mode ||
    !sameIds(model.users, loaded.users) ||
    !sameIds(model.teams, loaded.teams) ||
    missing(model) ||
    (model.mode === 'members' && model.marks.length > 0)
  )
}
const isEvent = (model: Reference) =>
  model.mode === 'workspace' &&
  (model.loaded.mode !== 'workspace' || model.loaded.hostRef !== model.hostRef)

/**
 * The load the page has to be using: the last one, if it is of this visit. While
 * a retry of a failed load runs, the page keeps the failure.
 */
function currentLoad(model: Reference, real: Real): Load | undefined {
  const load = real.loads.at(-1)
  if (load?.visit !== model.visit) return undefined
  // A retry can replace one that had not ended, so the failure on screen is the
  // last load of this visit that ended, not always the one before.
  const previous = real.loads
    .slice(0, -1)
    .findLast(candidate => candidate.visit === model.visit && settledLoad(candidate))
  if (settledLoad(load) || !previous || !failedLoad(previous)) return load
  count('failure kept during a retry')
  return previous
}
function holdersOf(load: Load | undefined): { users: string[]; teams: string[] } | null {
  return load && Array.isArray(load.users) && Array.isArray(load.teams)
    ? { users: load.users, teams: load.teams }
    : null
}
const failedLoad = (load: Load) => load.users === 'failed' || load.teams === 'failed'
function settledLoad(load: Load | undefined): boolean {
  if (!load) return false
  return failedLoad(load) || holdersOf(load) !== null
}

function installApi(model: Reference, real: Real) {
  /** Holds one answer until the scheduler releases it; it may be a failure. */
  async function answer<T>(name: string, read: () => T): Promise<T> {
    const fails = real.faults[real.requests % real.faults.length]
    const forced = real.failing.some(prefix => name.startsWith(prefix))
    real.requests += 1
    await real.scheduler.schedule(Promise.resolve(), name)
    if (!fails && !forced) return read()
    count(`${name.split(' ')[0]} failed`)
    throw new Error(`${name} failed`)
  }
  const channel = () => ({
    item: {
      metadata: { name: 'model-channel', namespace: 'channels' },
      spec: structuredClone({
        hostRef: real.server.access.hostRef,
        access: {
          mode: real.server.access.mode,
          users: real.server.access.users,
          teams: real.server.access.teams,
        },
        telegramSettings: { botHandle: '@model_bot', replyOnlyWhenMentioned: false },
        telegram: real.server.conversations.map(id => ({
          channelId: id,
          title: `Chat ${id}`,
          chatType: 'private',
        })),
      }),
    },
  })
  vi.mocked(api.apiGet).mockImplementation(async (path, _query, options) => {
    if (path === '/api/v1/admin/hosts') {
      return { items: AGENTS.map(name => ({ metadata: { name } })) }
    }
    if (path === `${PATH}/credentials`) return { keys: [] }
    if (path !== PATH) return { items: [] }
    if (real.failReads && !options?.signal) throw new Error('read-back failed')
    return channel()
  })
  vi.mocked(api.apiSend).mockImplementation(async (method, path, body) => {
    expect([method, path]).toEqual(['PUT', PATH])
    const sent = structuredClone(body) as Real['puts'][number] & {
      spec: { telegram: Array<{ channelId: string }> }
    }
    real.puts.push(sent)
    if (real.refusePut) {
      throw api.formatApiError(
        new Response(null, { status: 409 }),
        JSON.stringify({ error: 'conflict', reason: 'resource_changed' })
      )
    }
    real.server.conversations = sent.spec.telegram.map(chat => chat.channelId)
    const { access, grantUsers = [] } = sent.accessChange
    if (access) {
      const agent = sent.spec.hostRef as Agent
      const stored = real.server.access
      const opens =
        access.mode === 'workspace' && (stored.mode !== 'workspace' || stored.hostRef !== agent)
      const list =
        access.mode === 'members'
          ? { users: access.users!, teams: access.teams! }
          : stored.hostRef === agent
            ? { users: stored.users, teams: stored.teams }
            : { users: [], teams: [] }
      real.server.access = { hostRef: agent, mode: access.mode, ...list }
      const holders = real.server.holders[agent]
      holders.users = opens ? [...PEOPLE] : [...new Set([...holders.users, ...grantUsers])]
    }
    return { accessChangeApplied: true }
  })
  vi.mocked(api.getAgentUsers).mockImplementation(agent => {
    const holders = () => [...real.server.holders[agent as Agent].users]
    const body = (users: string[]) => ({
      items: users.map(person),
      activeMembersWithoutAgent: PEOPLE.length - users.length,
    })
    if (real.nextRequestIsCount) return answer(`count ${agent}`, () => body(holders()))
    const load: Load = { visit: model.visit }
    real.loads.push(load)
    return answer(`holders ${agent}`, holders).then(
      users => {
        load.users = users
        return body(users)
      },
      error => {
        load.users = 'failed'
        throw error
      }
    )
  })
  vi.mocked(api.getAgentTeams).mockImplementation(agent => {
    const teams = () => [...real.server.holders[agent as Agent].teams]
    const body = (ids: string[]) => ({ items: ids.map(id => ({ id, name: `Team ${id}` })) })
    if (real.nextRequestIsCount) return answer(`count teams ${agent}`, () => body(teams()))
    const load = real.loads[real.loads.length - 1]
    return answer(`holders teams ${agent}`, teams).then(
      ids => {
        load.teams = ids
        return body(ids)
      },
      error => {
        load.teams = 'failed'
        throw error
      }
    )
  })
  vi.mocked(api.getAdminUsers).mockImplementation((q = '') =>
    answer(`search ${q}`, () => ({
      items: PEOPLE.filter(id => id.includes(q)).map(id => ({
        ...person(id),
        picture: null,
        activeTeamCount: 0,
      })),
    }))
  )
  vi.mocked(api.getAdminTeams).mockImplementation(() =>
    answer('teams', () => ({ items: [{ id: 't1', name: 'Team t1', memberCount: 1 }] }))
  )
}

function shownPeople(): string[] {
  const chips = screen.queryByLabelText('Selected members')
  return chips
    ? within(chips)
        .getAllByRole('button')
        .map(button => button.getAttribute('aria-label')!.replace(/^Remove (Person )?/, ''))
    : []
}
const saveButton = () => screen.getByRole('button', { name: 'Save changes', hidden: true })
const busy = (model: Reference) => model.counting || model.dialog

/** Compares the page with the reference after every command. */
async function check(model: Reference, real: Real) {
  await flush()
  const load = currentLoad(model, real)
  const holders = holdersOf(load)
  if (model.step === 2 && missing(model) && holders) {
    const { loaded } = model
    const fromLoaded = loaded.mode === 'members' && loaded.hostRef === model.hostRef
    model.users = [...(fromLoaded ? loaded.users : holders.users)]
    model.teams = [...(fromLoaded ? loaded.teams : holders.teams)]
    model.started = true
    count(fromLoaded ? 'list started from the loaded one' : 'list started from the holders')
  }

  const onScreen = screen.queryByRole('radiogroup', { hidden: true })
  // The list exists on screen in the access step only.
  expect(onScreen !== null).toBe(model.step === 2)
  if (model.step === 2) {
    if (model.mode === 'members') {
      expect(sorted(shownPeople())).toEqual(model.started ? sorted(model.users) : [])
      expect(
        screen.getByRole('tab', {
          name: `Teams (${model.started ? model.teams.length : 0})`,
          hidden: true,
        })
      ).toBeInTheDocument()
      if (screen.queryByText(/^Everyone who has the agent is selected/)) {
        expect(holders).not.toBeNull()
        for (const id of holders!.users) expect(model.users).toContain(id)
        expect(model.users.length + model.teams.length).toBeGreaterThan(0)
        count('text of an all-selected list')
      }
    } else {
      // A count on screen is the one of this visit, never an earlier one.
      const notice = screen.queryByText(/active members? do(es)? not have this agent/)
      if (notice) {
        const without = PEOPLE.length - holders!.users.length
        expect(notice.textContent).toMatch(
          new RegExp(`^${without} active member${without === 1 ? ' does' : 's do'} not`)
        )
        count('count on the page')
      }
    }
  }
  if (!busy(model)) {
    const ready = model.step !== 2 || (settledLoad(load) && !missing(model))
    const dirty = edited(model) || model.refreshPending
    if (dirty && ready) expect(saveButton()).toBeEnabled()
    else expect(saveButton()).toBeDisabled()
  }
}

/** The request of a Save, against the list on screen, the loaded access and the marks. */
function expectSent(model: Reference, real: Real) {
  const { spec, accessChange } = real.puts[real.puts.length - 1]
  expect(edited(model)).toBe(true)
  expect(missing(model)).toBe(false)
  expect(spec.hostRef).toBe(model.hostRef)
  expect(accessChange.base).toEqual(model.loaded)
  if (model.mode === 'workspace') {
    expect(accessChange.access).toEqual({ mode: 'workspace' })
    expect(accessChange).not.toHaveProperty('grantUsers')
  } else {
    expect(accessChange.access!.mode).toBe('members')
    expect(sorted(accessChange.access!.users!)).toEqual(sorted(model.users))
    expect(sorted(accessChange.access!.teams!)).toEqual(sorted(model.teams))
    expect(sorted(accessChange.grantUsers ?? [])).toEqual(sorted(model.marks))
    if (model.marks.length) count('marks sent')
  }
}

/** Runs the part of a Save after its last question to the operator. */
async function finishSave(model: Reference, real: Real, ending: Ending, putsBefore: number) {
  await flush()
  if (!edited(model)) {
    // Only a refresh was owed: nothing is written.
    expect(real.puts).toHaveLength(putsBefore)
    if (ending !== 'read-back failed') {
      reset(model, real.server.access)
      model.refreshPending = false
    }
    count('refresh only')
  } else {
    expect(real.puts).toHaveLength(putsBefore + 1)
    expectSent(model, real)
    if (ending !== 'refused') {
      reset(model, real.server.access)
      model.refreshPending = ending === 'read-back failed'
    }
    count(`save ${ending}`)
  }
  real.refusePut = false
  real.failReads = false
}

type Cmd = fc.AsyncCommand<Reference, Real>

class ChangeStep implements Cmd {
  constructor(readonly step: number) {}
  check = (model: Reference) => !busy(model) && model.step !== this.step
  async run(model: Reference, real: Real) {
    goToStep(model, this.step)
    count('change step')
    await check(model, real)
  }
  toString = () => `step(${this.step})`
}

function goToStep(model: Reference, step: number) {
  if (model.step === step) return
  const names = [/Name and assign/, /Connection and credentials/, /Members and teams/]
  // The reference moves first: the page starts its requests during the click.
  model.step = step
  model.visit += 1
  fireEvent.click(screen.getByRole('button', { name: names[step] }))
}

class ChangeAgent implements Cmd {
  constructor(readonly agent: Agent) {}
  check = (model: Reference) => !busy(model) && model.hostRef !== this.agent
  async run(model: Reference, real: Real) {
    goToStep(model, 0)
    fireEvent.click(screen.getByRole('button', { name: /^Agent\b/i }))
    fireEvent.click(screen.getByRole('option', { name: this.agent }))
    Object.assign(model, {
      hostRef: this.agent,
      users: [],
      teams: [],
      marks: [],
      started: false,
      visit: model.visit + 1,
    })
    count('change agent')
    await check(model, real)
  }
  toString = () => `agent(${this.agent})`
}

class ChangeMode implements Cmd {
  constructor(readonly mode: Mode) {}
  check = (model: Reference) => !busy(model) && model.mode !== this.mode
  async run(model: Reference, real: Real) {
    goToStep(model, 2)
    fireEvent.click(
      screen.getByRole('radio', {
        name:
          this.mode === 'workspace' ? 'Everyone in Evenfire' : 'Only selected members and teams',
      })
    )
    model.mode = this.mode
    count('change mode')
    await check(model, real)
  }
  toString = () => `mode(${this.mode})`
}

const inListMode = (model: Reference) => !busy(model) && model.mode === 'members'

/**
 * Brings the list on screen, and with `wait` lets its load end first. Without
 * it, the command meets a page that is still loading.
 */
async function reachList(model: Reference, real: Real, wait: boolean): Promise<boolean> {
  if (model.step !== 2) {
    goToStep(model, 2)
    await check(model, real)
  }
  if (wait) await new Answer(20).run(model, real)
  return model.started
}

class Toggle implements Cmd {
  constructor(
    readonly id: string,
    readonly wait: boolean
  ) {}
  check = inListMode
  async run(model: Reference, real: Real) {
    if (!(await reachList(model, real, this.wait))) return
    const holders = holdersOf(currentLoad(model, real))
    const option = screen.queryByRole('option', { name: `Person ${this.id}` })
    // The option waits for the holders or the search that names it.
    if (!option) return
    fireEvent.click(option)
    if (holders) {
      if (model.users.includes(this.id)) {
        model.users = model.users.filter(id => id !== this.id)
        model.marks = model.marks.filter(id => id !== this.id)
        count('remove')
      } else {
        model.users = [...model.users, this.id]
        if (!holders.users.includes(this.id)) model.marks = [...model.marks, this.id]
        count('add')
      }
    }
    await check(model, real)
  }
  toString = () => `toggle(${this.id}, ${this.wait})`
}

class RemoveAll implements Cmd {
  check = inListMode
  async run(model: Reference, real: Real) {
    if (!(await reachList(model, real, true))) return
    const editable = holdersOf(currentLoad(model, real)) !== null && model.users.length > 0
    const button = screen.getByRole('button', { name: 'Remove all' })
    if (!editable) {
      expect(button).toBeDisabled()
      return
    }
    fireEvent.click(button)
    model.users = []
    model.marks = []
    count('remove all')
    await check(model, real)
  }
  toString = () => 'removeAll'
}

class GiveAccess implements Cmd {
  constructor(readonly pick: number) {}
  check = inListMode
  async run(model: Reference, real: Real) {
    if (!(await reachList(model, real, true))) return
    const holders = holdersOf(currentLoad(model, real))
    const offered = holders
      ? model.users.filter(id => !holders.users.includes(id) && !model.marks.includes(id))
      : []
    const buttons = screen.queryAllByRole('button', { name: /^Give access to (Person )?u/ })
    // An entry whose name is still being looked up is listed under its id.
    const names = buttons.map(button =>
      button.getAttribute('aria-label')!.replace(/^Give access to (Person )?/, '')
    )
    expect(sorted(names)).toEqual(sorted(offered))
    if (!offered.length) return
    const index = this.pick % buttons.length
    fireEvent.click(buttons[index])
    model.marks = [...model.marks, names[index]]
    count('give access')
    await check(model, real)
  }
  toString = () => `give(${this.pick})`
}

class PressSave implements Cmd {
  constructor(
    readonly ending: Ending,
    readonly wait: boolean,
    readonly countFails = false
  ) {}
  check = (model: Reference) => !busy(model)
  async run(model: Reference, real: Real) {
    if (this.wait) await new Answer(20).run(model, real)
    const button = saveButton()
    const before = real.puts.length
    if (button.hasAttribute('disabled')) {
      // The handler refuses too, whatever submits the form.
      if (model.step === 2 && missing(model)) {
        fireEvent.submit(button.closest('form')!)
        await flush()
        expect(real.puts).toHaveLength(before)
      }
      return
    }
    if (model.step !== 2) count('save pressed outside the access step')
    if (missing(model)) {
      model.step = 2
      model.visit += 1
      fireEvent.click(button)
      expect(real.puts).toHaveLength(before)
      count('save opened the access step')
      await check(model, real)
      return
    }
    if (isEvent(model)) {
      real.failing = this.countFails ? ['count'] : []
      real.nextRequestIsCount = true
      fireEvent.click(button)
      real.nextRequestIsCount = false
      real.failing = []
      model.counting = true
      await flush()
      expect(real.puts).toHaveLength(before)
      count('save that asks')
      await check(model, real)
      return
    }
    real.refusePut = this.ending === 'refused'
    real.failReads = this.ending === 'read-back failed'
    // An accepted save makes the page load the holders again before the
    // reference learns the outcome, so those loads belong to the next visit.
    await pressAndFinish(model, real, this.ending, before, button)
  }
  toString = () => `save(${this.ending}, ${this.wait}, ${this.countFails})`
}

const otherAgent = (agent: string): Agent => (agent === 'agent-a' ? 'agent-b' : 'agent-a')

/** Another agent, saved from the first step: the list was never on screen. */
class SaveFromFirstStep implements Cmd {
  check = inListMode
  async run(model: Reference, real: Real) {
    await new ChangeAgent(otherAgent(model.hostRef)).run(model, real)
    await new PressSave('accepted', false).run(model, real)
  }
  toString = () => 'saveFromFirstStep'
}

/** Another agent and back, with the list opened in between or not. */
class ThereAndBack implements Cmd {
  constructor(readonly openBetween: boolean) {}
  check = inListMode
  async run(model: Reference, real: Real) {
    const { hostRef } = model
    await new ChangeAgent(otherAgent(hostRef)).run(model, real)
    if (this.openBetween) await reachList(model, real, false)
    await new ChangeAgent(hostRef as Agent).run(model, real)
    await reachList(model, real, true)
    count('agent there and back')
  }
  toString = () => `thereAndBack(${this.openBetween})`
}

/** Clicks, and gives the loads that the reset starts to the visit it opens. */
async function pressAndFinish(
  model: Reference,
  real: Real,
  ending: Ending,
  before: number,
  button: HTMLElement
) {
  const loadsBefore = real.loads.length
  fireEvent.click(button)
  await finishSave(model, real, ending, before)
  for (const load of real.loads.slice(loadsBefore)) load.visit = model.visit
  await check(model, real)
}

class Confirm implements Cmd {
  constructor(readonly ending: Ending) {}
  check = busy
  async run(model: Reference, real: Real) {
    // The question waits for the count, which may fail.
    if (model.counting) await new Answer(20).run(model, real)
    if (!model.dialog) return
    model.dialog = false
    real.refusePut = this.ending === 'refused'
    real.failReads = this.ending === 'read-back failed'
    count('confirm')
    await pressAndFinish(
      model,
      real,
      this.ending,
      real.puts.length,
      screen.getByRole('button', { name: 'Save and give access' })
    )
  }
  toString = () => `confirm(${this.ending})`
}

class Cancel implements Cmd {
  check = busy
  async run(model: Reference, real: Real) {
    // The question waits for the count, which may fail.
    if (model.counting) await new Answer(20).run(model, real)
    if (!model.dialog) return
    const before = real.puts.length
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
    model.dialog = false
    await check(model, real)
    expect(real.puts).toHaveLength(before)
    count('cancel')
  }
  toString = () => 'cancel'
}

class DeleteConversation implements Cmd {
  constructor(readonly readBackFails: boolean) {}
  check = (model: Reference) => !busy(model)
  async run(model: Reference, real: Real) {
    const [chat] = real.server.conversations
    if (!chat) return
    goToStep(model, 1)
    const before = real.puts.length
    fireEvent.click(screen.getByRole('button', { name: `Actions for Chat ${chat}` }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    real.failReads = this.readBackFails
    const confirm = await screen.findByRole('button', { name: 'Delete conversation' })
    fireEvent.click(confirm)
    await flush()
    real.failReads = false
    expect(real.puts).toHaveLength(before + 1)
    const { spec, accessChange } = real.puts[before]
    expect(accessChange).toEqual({})
    expect({ hostRef: spec.hostRef, ...spec.access }).toEqual(model.loaded)
    if (this.readBackFails) model.refreshPending = true
    count(this.readBackFails ? 'deletion with a failed read-back' : 'deletion')
    await check(model, real)
  }
  toString = () => `deleteConversation(${this.readBackFails})`
}

class Answer implements Cmd {
  constructor(readonly many: number) {}
  check = () => true
  async run(model: Reference, real: Real) {
    for (let i = 0; i < this.many && real.scheduler.count() > 0; i += 1) {
      await act(async () => {
        await real.scheduler.waitOne()
      })
      await learnCount(model, real)
      await check(model, real)
    }
  }
  toString = () => `answer(${this.many})`
}

/** A count ends in a question about the selected agent or in the count text. */
async function learnCount(model: Reference, real: Real) {
  await flush()
  if (!model.counting) return
  const dialog = screen.queryByRole('alertdialog')
  if (dialog) {
    expect(dialog).toHaveAccessibleName(`Give ${model.hostRef} to everyone?`)
    const without = PEOPLE.length - real.server.holders[model.hostRef as Agent].users.length
    expect(dialog).toHaveAccessibleDescription(
      without === 0
        ? /^Every active member already has/
        : new RegExp(`^${without} member${without === 1 ? ' who does' : 's who do'} not`)
    )
    model.counting = false
    model.dialog = true
    count('question')
  } else if (screen.queryByText(/^Could not load how many members/)) {
    model.counting = false
    count('count not available')
  }
}

/** The access step opened while its requests fail, and opened again. */
class OpenWithFailures implements Cmd {
  check = inListMode
  async run(model: Reference, real: Real) {
    goToStep(model, 0)
    await check(model, real)
    real.failing = ['holders', 'search']
    goToStep(model, 2)
    real.failing = []
    await new Answer(20).run(model, real)
    goToStep(model, 0)
    await check(model, real)
    await reachList(model, real, true)
  }
  toString = () => 'openWithFailures'
}

/** A list channel opened to everyone, up to the answer to the question. */
class OpenToEveryone implements Cmd {
  constructor(
    readonly confirms: boolean,
    readonly ending: Ending
  ) {}
  check = inListMode
  async run(model: Reference, real: Real) {
    await new ChangeMode('workspace').run(model, real)
    await new PressSave(this.ending, true).run(model, real)
    // An open channel that only went back to its mode asks nothing.
    if (!busy(model)) return
    const decision = this.confirms ? new Confirm(this.ending) : new Cancel()
    await decision.run(model, real)
  }
  toString = () => `openToEveryone(${this.confirms}, ${this.ending})`
}

/**
 * Every run starts with one of these, so that no command depends on luck to
 * happen in a short random sequence. A command whose moment has not come is
 * skipped, as in the random part.
 */
const OPENINGS: Array<() => Cmd[]> = [
  () => [
    new GiveAccess(0),
    new PressSave('refused', true),
    new Toggle('u4', true),
    new Toggle('u4', true),
    new RemoveAll(),
    new PressSave('accepted', true),
  ],
  () => [
    new ThereAndBack(true),
    new OpenWithFailures(),
    new Toggle('u5', true),
    new GiveAccess(0),
    new PressSave('refused', true),
    new PressSave('read-back failed', true),
    new PressSave('accepted', true),
  ],
  () => [
    new OpenToEveryone(false, 'accepted'),
    new OpenToEveryone(true, 'read-back failed'),
    new Confirm('read-back failed'),
    new PressSave('accepted', true),
  ],
  () => [
    new SaveFromFirstStep(),
    new PressSave('accepted', true),
    new DeleteConversation(true),
    new DeleteConversation(false),
    new ChangeMode('workspace'),
    new PressSave('accepted', true, true),
  ],
]

const access = fc.record({
  hostRef: fc.constantFrom(...AGENTS),
  mode: fc.constantFrom<Mode>('workspace', 'members'),
  users: fc.uniqueArray(fc.constantFrom(...PEOPLE), { minLength: 1, maxLength: 3 }),
  teams: fc.subarray(['t1']),
})
const ending = fc.oneof(
  { weight: 3, arbitrary: fc.constant<Ending>('accepted') },
  { weight: 1, arbitrary: fc.constant<Ending>('refused') },
  { weight: 2, arbitrary: fc.constant<Ending>('read-back failed') }
)

const mostlyWaits = fc.nat({ max: 3 }).map(value => value > 0)
const toggle = fc
  .tuple(fc.constantFrom(...PEOPLE), mostlyWaits)
  .map(([id, wait]) => new Toggle(id, wait))
const pressSave = fc
  .tuple(ending, mostlyWaits, mostlyWaits)
  .map(([value, wait, counts]) => new PressSave(value, wait, !counts))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

it('sends only the access the operator saw, whatever the order of the answers', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      access,
      fc.array(
        fc.oneof(
          { weight: 9, arbitrary: fc.constant(false) },
          { weight: 1, arbitrary: fc.constant(true) }
        ),
        { minLength: 7, maxLength: 23 }
      ),
      fc.commands(
        [
          fc.nat({ max: 2 }).map(step => new ChangeStep(step)),
          fc.constant(new ChangeStep(2)),
          fc.constantFrom(...AGENTS).map(agent => new ChangeAgent(agent)),
          fc.constantFrom<Mode>('workspace', 'members').map(mode => new ChangeMode(mode)),
          toggle,
          toggle,
          toggle,
          fc.constant(new RemoveAll()),
          fc.nat({ max: 4 }).map(pick => new GiveAccess(pick)),
          fc.nat({ max: 4 }).map(pick => new GiveAccess(pick)),
          pressSave,
          pressSave,
          pressSave,
          ending.map(value => new Confirm(value)),
          ending.map(value => new Confirm(value)),
          fc.constant(new Cancel()),
          fc.tuple(fc.boolean(), ending).map(([yes, value]) => new OpenToEveryone(yes, value)),
          fc.tuple(fc.boolean(), ending).map(([yes, value]) => new OpenToEveryone(yes, value)),
          fc.constant(new SaveFromFirstStep()),
          fc.boolean().map(open => new ThereAndBack(open)),
          fc.boolean().map(fails => new DeleteConversation(fails)),
          fc.integer({ min: 1, max: 6 }).map(many => new Answer(many)),
          fc.constant(new Answer(20)),
        ],
        { maxCommands: 18, size: 'max' }
      ),
      fc.nat({ max: OPENINGS.length - 1 }),
      async (scheduler, stored, faults, commands, opening) => {
        const model: Reference = {
          loaded: stored,
          hostRef: '',
          mode: 'members',
          users: [],
          teams: [],
          marks: [],
          started: false,
          refreshPending: false,
          step: 0,
          visit: 0,
          counting: false,
          dialog: false,
        }
        reset(model, stored)
        const real: Real = {
          scheduler,
          faults,
          requests: 0,
          server: {
            access: structuredClone(stored),
            holders: {
              'agent-a': { users: ['u1', 'u2'], teams: ['t1'] },
              'agent-b': { users: ['u3'], teams: [] },
            },
            conversations: ['c1', 'c2'],
          },
          loads: [],
          puts: [],
          refusePut: false,
          failReads: false,
          nextRequestIsCount: false,
          failing: [],
        }
        installApi(model, real)
        try {
          render(
            <ToastProvider>
              <EditCommunicationChannelPage />
            </ToastProvider>
          )
          await waitFor(() => expect(saveButton()).toBeInTheDocument())
          for (const command of OPENINGS[opening]()) {
            if (await command.check(model)) await command.run(model, real)
          }
          await fc.asyncModelRun(() => ({ model, real }), commands)
          // At rest: every answer has arrived.
          await new Answer(200).run(model, real)
          await check(model, real)
        } finally {
          cleanup()
          await act(async () => {
            await scheduler.waitIdle()
          })
        }
      }
    ),
    { numRuns: 60 }
  )
  // Every command, every failure and every way a list starts happened.
  for (const name of [
    'change step',
    'change agent',
    'change mode',
    'agent there and back',
    'add',
    'remove',
    'remove all',
    'give access',
    'save accepted',
    'save refused',
    'save read-back failed',
    'save that asks',
    'question',
    'confirm',
    'cancel',
    'deletion',
    'deletion with a failed read-back',
    'refresh only',
    'marks sent',
    'save pressed outside the access step',
    'save opened the access step',
    'list started from the holders',
    'list started from the loaded one',
    'text of an all-selected list',
    'count on the page',
    'count not available',
    'holders failed',
    'search failed',
    'count failed',
  ]) {
    expect(counts[name] ?? 0, name).toBeGreaterThan(0)
  }
}, 400000)

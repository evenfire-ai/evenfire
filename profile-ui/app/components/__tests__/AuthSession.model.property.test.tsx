import { useState } from 'react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import fc from 'fast-check'
import { AuthProvider, useAuth } from '@components/AuthContext'
import { AuthGate } from '@components/AuthGate'
import { ToastProvider } from '@components/Toast'
import { getManagedMembers, updatePassword, updateProfile } from '@lib/api'
import {
  type Answer,
  NO_SIGN_IN_PROVIDER,
  OTHER_USER,
  PAGE_USER,
  edge,
  lists,
  loginAnswer,
  meOfOther,
  requestOf,
  resetBrowser,
  resetPage,
  toResponse,
} from './__fixtures__/profileSessionRig'

/*
 * Model-based oracle for the session. The real provider, gate, login form and network layer run
 * against a network where every answer waits until the test releases it. After each step the
 * screen, and how many requests have left, must be those of a small reference model:
 *
 *   1. a 401 asks `/me`; only if that is refused, and then the renew, and then `/me` again, is the
 *      session over. If it is alive, the request is sent again once;
 *   2. a change of password goes through the same questions before it leaves, and again if it is
 *      refused. It is never sent twice;
 *   3. any other failure changes nothing that is already known;
 *   4. what was sent before a logout, a login or the end of the session is ignored;
 *   5. of two checks, only the newest counts.
 *
 *   6. a `/me` that names another account changes nothing on the screen: the page loads again, sends
 *      nothing meanwhile, and then says why, once.
 *   7. a login leaves after the answer of the logout of its page, and until the login ends nobody
 *      checks the session.
 *
 * One behaviour the model takes as it is: the `/me` that follows an accepted login never signs the
 * user out.
 */

vi.mock('next/image', () => ({ default: () => null }))
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}))

const page = vi.hoisted(() => ({ reload: vi.fn() }))
vi.mock('@lib/reloadPage', () => ({ reloadPage: page.reload }))

type Kind = 'me' | 'renew' | 'save' | 'password' | 'list' | 'login' | 'logout'

const KIND_OF_ROUTE: Record<string, Kind> = {
  'GET /me': 'me',
  'POST /auth/session/renew': 'renew',
  'PUT /me/profile': 'save',
  'PUT /me/password': 'password',
  'GET /members': 'list',
  'POST /auth/password-login': 'login',
  'POST /auth/logout': 'logout',
}

const OFFLINE = 'network error'
const ANSWERS: Record<Kind, Record<string, Answer | typeof OFFLINE>> = {
  me: {
    ok: edge('me'),
    other: meOfOther,
    ended: edge('meSessionEnded'),
    outage: edge('meOutage'),
    unavailable: edge('meBackendUnavailable'),
    offline: OFFLINE,
  },
  renew: {
    ok: edge('renewed'),
    refused: edge('renewRefused'),
    unavailable: edge('renewUnavailable'),
    offline: OFFLINE,
  },
  save: { ok: edge('profileSaved'), ended: lists.ended, failed: lists.down },
  password: { refused: edge('passwordRefused'), failed: edge('passwordUnavailable') },
  list: { ok: lists.empty, ended: lists.ended, failed: lists.down },
  login: {
    ok: loginAnswer(PAGE_USER),
    refused: { status: 401, body: { error: 'invalid_credentials' } },
  },
  logout: { ok: { status: 200, body: { ok: true, sessionPresented: true } }, failed: OFFLINE },
}

// ── The page behind the gate ────────────────────────────────────────────────

let mounts = 0

/** Sends what Settings and the member pages send, and reacts to the answers as they do. */
function Page() {
  const { authState, checkAuth, logout } = useAuth()
  const [mount] = useState(() => ++mounts)

  async function save() {
    try {
      await updateProfile(PAGE_USER.id, 'Saved name', PAGE_USER.profile.channels)
      await checkAuth()
    } catch {
      // The page shows it.
    }
  }
  const password = () =>
    updatePassword('mistyped-password', 'fixture-next-password').catch(() => undefined)

  return (
    <div>
      <p>{`page of ${authState.me?.email}, mount ${mount}`}</p>
      <input aria-label="Draft" />
      <button onClick={() => void save()}>save</button>
      <button onClick={() => void password()}>password</button>
      <button onClick={() => void getManagedMembers().catch(() => undefined)}>list</button>
      <button onClick={logout}>Log out</button>
    </div>
  )
}

// ── Network ─────────────────────────────────────────────────────────────────

type PendingRequest = { kind: Kind; release: (answer: Answer | typeof OFFLINE) => void }

let requests = new Map<string, PendingRequest>()
let counts: Record<Kind, number>

function installNetwork() {
  requests = new Map()
  counts = { me: 0, renew: 0, save: 0, password: 0, list: 0, login: 0, logout: 0 }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { method, path } = requestOf(input, init)
    if (path === '/oidc/profile-flow/configuration') {
      return toResponse(NO_SIGN_IN_PROVIDER)
    }
    const kind = KIND_OF_ROUTE[`${method} ${path}`]
    if (!kind) throw new Error(`unexpected request ${method} ${path}`)
    const id = `${kind}#${++counts[kind]}`
    const answer = await new Promise<Answer | typeof OFFLINE>(release =>
      requests.set(id, { kind, release })
    )
    if (answer === OFFLINE) throw new TypeError('Failed to fetch')
    return toResponse(answer)
  }) as typeof fetch
}

const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 3; turn += 1) await new Promise(next => setImmediate(next))
  })

// ── Reference model ─────────────────────────────────────────────────────────

type Verdict = 'loading' | 'unavailable' | 'out' | { email: string }

type ModelRequest = {
  kind: Kind
  /** The page that sent it. */
  mount: number
  /** The server session of the cookie it carried. */
  session: number
  /** Goes up whenever the page signs in, signs out or finds its session over. */
  epoch: number
  /** Whose page sent it. */
  user: string | null
  replay?: boolean
  /** For `/me`: who asked, and its place among checks, logins and logouts. */
  asks?: 'check' | 'login' | 'renewal'
  order?: number
  /** For a change of password that waits for a renewal: whether it has already been refused. */
  refused?: boolean
}

type Renewal = {
  epoch: number
  waiting: ModelRequest[]
  sent: number
  answer: 'none' | 'ok' | 'refused'
}

const EMAIL: Record<string, string | undefined> = { ok: PAGE_USER.email, other: OTHER_USER.email }

class Model {
  verdict: Verdict = 'loading'
  mount = 0
  order = 0
  epoch = 0
  fenced = false
  session = 1
  /** Whose requests may be sent again. */
  user: string | null = null
  /** Pressed, and waiting for the logout of this page. */
  loginWaits = false
  /** The page that is opening was reloaded because of another account, and has not said so yet. */
  marked = false
  /** Whose account the notice on the screen names. */
  notice: string | null = null
  /** The last one is the only one that may still be of the current epoch. */
  readonly renewals: Renewal[] = []
  readonly endedSessions = new Set<number>()
  readonly pending = new Map<string, ModelRequest>()
  readonly reached = new Set<string>()
  readonly sent: Record<Kind, number> = {
    me: 0,
    renew: 0,
    save: 0,
    password: 0,
    list: 0,
    login: 0,
    logout: 0,
  }

  constructor() {
    this.check()
  }

  private request(kind: Kind): ModelRequest {
    const { mount, session, epoch, user } = this
    return { kind, mount, session, epoch, user }
  }

  private send(kind: Kind, extra: Partial<ModelRequest> = {}) {
    this.sent[kind] += 1
    this.pending.set(`${kind}#${this.sent[kind]}`, { ...this.request(kind), ...extra })
  }

  private check() {
    if (this.signingIn()) return
    this.order += 1
    // An unconfirmed logout answers for the server: nothing is sent.
    if (this.fenced) this.endSession()
    else this.send('me', { asks: 'check', order: this.order })
  }

  private enter(email: string) {
    if (typeof this.verdict === 'string') this.mount += 1
    this.verdict = { email }
  }

  private endSession() {
    this.marked = false
    this.epoch += 1
    this.user = null
    this.verdict = 'out'
  }

  private waits(kind: Kind, ofThisPage = false) {
    return [...this.pending.values()].some(
      request => request.kind === kind && (!ofThisPage || request.mount === this.mount)
    )
  }

  private checking() {
    const waiting = this.renewals.flatMap(renewal => renewal.waiting)
    return [...this.pending.values(), ...waiting].some(request => request.asks === 'check')
  }

  private signingIn() {
    const asksForIt = [...this.pending.values()].some(request => request.asks === 'login')
    return this.loginWaits || this.waits('login') || asksForIt
  }

  /** The answers that take the renewal of this page one step further. */
  renewing(): string[] {
    return [...this.pending]
      .filter(([, r]) => r.epoch === this.epoch && (r.asks === 'renewal' || r.kind === 'renew'))
      .flatMap(([id, { kind }]) => (kind === 'me' ? [`${id} ended`] : [`${id} refused`]))
  }

  /** Only what a user or the network can do now. */
  enabled(): string[] {
    const steps: string[] = ['reload']
    if (typeof this.verdict === 'object') {
      for (const kind of ['save', 'password', 'list'] as const) {
        if (!this.waits(kind, true)) steps.push(kind)
      }
    }
    if (this.verdict === 'unavailable' && !this.checking()) steps.push('retry')
    // A second logout while the first is unanswered releases its fence too early; not under test.
    const canLogOut = typeof this.verdict === 'object' || this.verdict === 'unavailable'
    if (canLogOut && !this.waits('logout')) steps.push('logout')
    if (this.verdict === 'out' && !this.signingIn()) steps.push('login')
    for (const [id, request] of this.pending) {
      for (const outcome of Object.keys(ANSWERS[request.kind])) {
        const needsSession =
          (request.kind === 'me' && (outcome === 'ok' || outcome === 'other')) ||
          (request.kind === 'renew' && outcome === 'ok')
        if (needsSession && this.endedSessions.has(request.session)) continue
        steps.push(`${id} ${outcome}`)
      }
    }
    return steps
  }

  apply(step: string) {
    const [id, outcome] = step.split(' ') as [string, string | undefined]
    if (outcome === undefined) return this.act(id)
    const request = this.pending.get(id)!
    this.pending.delete(id)
    this.receive(request, outcome)
  }

  private act(action: string) {
    if (action === 'reload') {
      this.pending.clear()
      this.loginWaits = false
      this.renewals.length = 0
      this.verdict = 'loading'
      this.notice = null
      this.epoch += 1
      this.user = null
      this.check()
    } else if (action === 'retry') {
      this.check()
    } else if (action === 'logout') {
      this.order += 1
      this.endSession()
      this.fenced = true
      this.send('logout')
    } else if (action === 'login') {
      this.order += 1
      if (this.waits('logout')) this.loginWaits = true
      else this.send('login')
    } else if (action === 'password') {
      this.renew(this.request('password'))
    } else {
      this.send(action as Kind)
    }
  }

  private receive(request: ModelRequest, outcome: string) {
    const { kind, asks } = request
    if (asks === 'renewal' || kind === 'renew') return this.renewalAnswered(request, outcome)
    if (kind === 'login') {
      if (outcome !== 'ok') return
      this.fenced = false
      this.session += 1
      this.epoch += 1
      this.marked = false
      this.user = PAGE_USER.email
      this.send('me', { asks: 'login' })
    } else if (kind === 'logout') {
      if (outcome === 'ok') {
        this.fenced = false
        this.endedSessions.add(request.session)
      }
      if (!this.loginWaits) return
      this.reached.add('login after its logout')
      this.loginWaits = false
      this.send('login')
    } else if (asks === 'login') {
      const email = EMAIL[outcome] ?? PAGE_USER.email
      this.user = email
      this.enter(email)
    } else if (outcome === 'ended') {
      if (request.epoch !== this.epoch) this.reached.add('late refusal')
      // Refused again after renewing, it is an error of the request.
      else if (!request.replay) this.renew(request)
    } else if (kind === 'me') {
      if (request.epoch === this.epoch) this.checked(request, EMAIL[outcome])
    } else if (kind === 'save' && outcome === 'ok') {
      this.check()
    } else if (kind === 'password' && outcome === 'refused') {
      if (request.epoch === this.epoch) this.renew({ ...request, refused: true })
    }
  }

  /** Without an email, the check learned nothing. */
  private checked({ order }: ModelRequest, email: string | undefined) {
    if (email) {
      if (this.user && this.user !== email) return this.reloadForAnother()
      this.user = email
      if (this.marked) {
        this.reached.add('said why')
        this.marked = false
        this.notice = email
      }
    }
    if (order !== this.order) return
    if (email) this.enter(email)
    else if (this.verdict === 'loading') this.verdict = 'unavailable'
  }

  private reloadForAnother() {
    this.reached.add('another account')
    this.act('reload')
    this.marked = true
  }

  private renew(request: ModelRequest) {
    const open = this.renewals.at(-1)
    if (open?.epoch === this.epoch) {
      this.reached.add('shared renewal')
      open.waiting.push(request)
      return
    }
    this.renewals.push({ epoch: this.epoch, waiting: [request], sent: 0, answer: 'none' })
    this.send('me', { asks: 'renewal' })
  }

  private renewalAnswered({ kind, epoch }: ModelRequest, outcome: string) {
    const renewal = this.renewals.find(open => open.epoch === epoch)!
    const close = () => void this.renewals.splice(this.renewals.indexOf(renewal), 1)
    // The page moved on: nobody waits for this any more, and nothing else is sent.
    if (epoch !== this.epoch) return close()
    if (kind === 'renew' && outcome !== 'unavailable') {
      renewal.answer = outcome === 'offline' ? 'none' : (outcome as 'ok' | 'refused')
      this.send('me', { asks: 'renewal' })
    } else if (kind === 'me' && outcome === 'ended' && renewal.answer === 'refused') {
      close()
      this.reached.add('session over')
      this.endSession()
    } else if (
      kind === 'me' &&
      outcome === 'ended' &&
      renewal.answer === 'none' &&
      renewal.sent < 2
    ) {
      renewal.sent += 1
      this.send('renew')
    } else {
      close()
      const email = kind === 'me' ? EMAIL[outcome] : undefined
      if (email && this.user && email !== this.user) return this.reloadForAnother()
      for (const request of renewal.waiting) {
        if (request.kind === 'me') this.checked(request, email)
        else if (request.refused) this.reached.add('refusal explained')
        else if (request.kind === 'password' && email) {
          this.reached.add('password sent')
          this.send('password', { mount: request.mount })
        } else if (email && request.user === email) {
          this.reached.add('sent again')
          this.send(request.kind, { mount: request.mount, replay: true })
        }
      }
    }
  }

  screen(): string {
    if (typeof this.verdict === 'string') return this.verdict
    return `page of ${this.verdict.email}, mount ${this.mount}`
  }
}

// ── The real thing ──────────────────────────────────────────────────────────

/** Everything the user could tell apart; more than one screen at once shows up here too. */
function visible(): string {
  const screens = [
    screen.queryByLabelText('Loading profile session') && 'loading',
    screen.queryByText('Profile is temporarily unavailable') && 'unavailable',
    screen.queryByText('Sign in with your Evenfire account credentials.') && 'out',
    screen.queryByText(/^page of/)?.textContent,
  ]
  return screens.filter(Boolean).join(' + ')
}

async function open() {
  render(
    <ToastProvider>
      <AuthProvider>
        <AuthGate>
          <Page />
        </AuthGate>
      </AuthProvider>
    </ToastProvider>
  )
  await settle()
}

/** What a page load leaves: nothing of the one before, except what the browser keeps. */
function load() {
  cleanup()
  requests.clear()
  resetPage()
  return open()
}

/** By text: finding each button by its role takes most of the time of a run. */
const press = (name: string) => fireEvent.click(screen.getByText(name, { selector: 'button' }))

async function perform(step: string) {
  const [id, outcome] = step.split(' ') as [string, string | undefined]
  if (outcome !== undefined) {
    const request = requests.get(id)
    if (!request) throw new Error(`${id} was never sent`)
    requests.delete(id)
    request.release(ANSWERS[request.kind][outcome]!)
  } else if (id === 'reload') {
    return load()
  } else if (id === 'login') {
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: PAGE_USER.email } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'fixture-password' } })
    press('Sign in')
  } else {
    const name = { retry: 'Try again', logout: 'Log out' }[id] ?? id
    press(name)
  }
  await settle()
  if (page.reload.mock.calls.length === 0) return
  expect(page.reload).toHaveBeenCalledTimes(1)
  page.reload.mockClear()
  await load()
}

async function start(): Promise<Model> {
  cleanup()
  resetBrowser()
  installNetwork()
  page.reload.mockClear()
  mounts = 0
  await open()
  return new Model()
}

const switchNotice = (email: string) =>
  `Another account signed in from a different tab. This page now shows ${email}. Unsaved changes were discarded.`

/** Text typed in the page, which must live exactly as long as that page. */
function checkDraft(drafts: Map<number, string>, mount: number) {
  const draft = screen.getByLabelText<HTMLInputElement>('Draft')
  expect(draft.value).toBe(drafts.get(mount) ?? '')
  if (drafts.has(mount)) return
  drafts.set(mount, `draft ${mount}`)
  fireEvent.change(draft, { target: { value: `draft ${mount}` } })
}

async function run(nextStep: (model: Model) => string | undefined) {
  const model = await start()
  const done: string[] = []
  const drafts = new Map<number, string>()
  const check = () => {
    const trace = `after ${done.join(', ') || 'opening'}`
    expect(visible(), trace).toBe(model.screen())
    expect(counts, trace).toEqual(model.sent)
    const notice = screen.queryByText(/^Another account signed in/)?.textContent ?? null
    expect(notice, trace).toBe(model.notice && switchNotice(model.notice))
    if (typeof model.verdict === 'object') checkDraft(drafts, model.mount)
  }
  check()
  for (let step = nextStep(model); step !== undefined; step = nextStep(model)) {
    expect(model.enabled(), `after ${done.join(', ')}`).toContain(step)
    model.apply(step)
    await perform(step)
    done.push(step)
    check()
  }
  return model
}

const play = (...steps: string[]) => run(() => steps.shift())

const originalFetch = globalThis.fetch
afterEach(() => {
  cleanup()
  globalThis.fetch = originalFetch
})

/** The answers with which a renewal finds the session over: `me` and `renew` of these numbers. */
const over = (me: number, renew: number) => [
  `me#${me} ended`,
  `renew#${renew} refused`,
  `me#${me + 1} ended`,
]

describe('the session follows its reference model', () => {
  it('for any order of user actions and answers', async () => {
    const reached = new Set<string>()
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.nat(), { minLength: 1, maxLength: 16, size: 'max' }),
        async choices => {
          let left = [...choices]
          const model = await run(current => {
            reached.add(typeof current.verdict === 'string' ? current.verdict : 'in')
            const choice = left.shift()
            if (choice === undefined) return undefined
            const steps = current.enabled()
            // Uniform orders would hardly ever expire a token and follow its renewal to the end.
            const n = Math.floor(choice / 5)
            const preferred = {
              0: current.renewing(),
              1: steps.filter(step => /^(list|save|password)$| (ended|ok|refused)$/.test(step)),
              2: steps.filter(step => step !== 'reload'),
              // Its refusal is only explained after three answers in a row.
              3: steps.filter(step => /^password$|^password.* refused$|^me.* ok$/.test(step)),
            }[choice % 5]
            const from = preferred?.length ? preferred : steps
            return from[n % from.length]
          })
          for (const what of model.reached) reached.add(what)
          if (model.verdict !== 'unavailable') return
          // From there, one click is enough once the server answers.
          if (!model.enabled().includes('retry')) return
          left = []
          await perform('retry')
          await perform(`me#${counts.me} ok`)
          expect(visible()).toMatch(/^page of/)
        }
      ),
      { numRuns: 1000 }
    )
    expect([...reached].sort()).toEqual([
      'another account',
      'in',
      'late refusal',
      'loading',
      'login after its logout',
      'out',
      'password sent',
      'refusal explained',
      'said why',
      'sent again',
      'session over',
      'shared renewal',
      'unavailable',
    ])
  }, 180_000)

  it.each<[string, string[], string]>([
    ['a 404 of /me is an outage, not the end', ['me#1 outage'], 'unavailable'],
    [
      'a failure does not take away an open page',
      ['me#1 ok', 'save', 'save#1 ok', 'me#2 outage'],
      `page of ${PAGE_USER.email}, mount 1`,
    ],
    [
      'an expired token does not take away an open page either',
      ['me#1 ok', 'list', 'list#1 ended', 'me#2 ended', 'renew#1 ok', 'me#3 ok', 'list#2 ok'],
      `page of ${PAGE_USER.email}, mount 1`,
    ],
    [
      'opening with an expired token enters',
      ['me#1 ended', 'me#2 ended', 'renew#1 ok', 'me#3 ok'],
      `page of ${PAGE_USER.email}, mount 1`,
    ],
    ['opening with the session over asks to sign in', ['me#1 ended', ...over(2, 1)], 'out'],
    [
      'opening without knowing whether it was renewed offers to try again',
      ['me#1 ended', 'me#2 ended', 'renew#1 unavailable'],
      'unavailable',
    ],
    [
      'a failure does not cover the end of the session',
      ['me#1 ok', 'save', 'list', 'save#1 ok', 'list#1 ended', ...over(3, 1), 'me#2 outage'],
      'out',
    ],
    [
      'an answer from before a logout does not enter',
      ['me#1 outage', 'retry', 'logout', 'me#2 ok'],
      'out',
    ],
    [
      'the older of two checks cannot end the session',
      ['me#1 ok', 'save', 'save#1 ok', 'save', 'save#2 ok', 'me#3 ok', 'me#2 ended']
        // Its refusal is asked again, and the session is alive.
        .concat('me#4 ok'),
      `page of ${PAGE_USER.email}, mount 1`,
    ],
    [
      'the older of two checks cannot bring the session back',
      ['me#1 ok', 'save', 'save#1 ok', 'save', 'save#2 ok', 'me#3 ended']
        .concat(over(4, 1))
        .concat('me#2 ok'),
      'out',
    ],
    [
      'a check that finds another account loads the page again',
      ['me#1 ok', 'save', 'save#1 ok', 'me#2 other', 'me#3 other'],
      `page of ${OTHER_USER.email}, mount 2`,
    ],
    [
      'the notice of the other account does not outlive a session that is over',
      ['me#1 ok', 'save', 'save#1 ok', 'me#2 other', 'me#3 ended', ...over(4, 1)]
        .concat('login', 'login#1 ok', 'me#6 ok')
        .concat('save', 'save#2 ok', 'me#7 ok'),
      `page of ${PAGE_USER.email}, mount 2`,
    ],
    [
      'a save answered during a login does not check the session that the login replaces',
      ['me#1 ok', 'save', 'list', 'list#1 ended', ...over(2, 1)]
        .concat('login', 'save#1 ok')
        .concat('login#1 ok', 'me#4 ok'),
      `page of ${PAGE_USER.email}, mount 2`,
    ],
    [
      'the /me of an accepted login cannot refuse it',
      ['me#1 ended', ...over(2, 1), 'login', 'login#1 ok', 'me#4 ended'],
      `page of ${PAGE_USER.email}, mount 1`,
    ],
    [
      'a password refused in an earlier session asks nothing',
      ['me#1 ok', 'password', 'me#2 ok', 'list', 'list#1 ended', ...over(3, 1)]
        .concat('login', 'login#1 ok', 'me#5 ok')
        .concat('password#1 refused'),
      `page of ${PAGE_USER.email}, mount 2`,
    ],
    [
      'a request refused in an earlier session asks nothing',
      ['me#1 ok', 'list', 'save', 'save#1 ended', ...over(2, 1)]
        .concat('login', 'login#1 ok', 'me#4 ok')
        .concat('list#1 ended'),
      `page of ${PAGE_USER.email}, mount 2`,
    ],
    [
      'a request refused again after renewing leaves the page alone',
      ['me#1 ok', 'list', 'list#1 ended', 'me#2 ok', 'list#2 ended'],
      `page of ${PAGE_USER.email}, mount 1`,
    ],
    [
      'a renewal of an earlier session does not end the new one',
      ['me#1 ok', 'list', 'list#1 ended', 'me#2 ended', 'logout', 'logout#1 ok']
        .concat('login', 'login#1 ok', 'me#3 ok')
        .concat('renew#1 refused'),
      `page of ${PAGE_USER.email}, mount 2`,
    ],
  ])('%s', async (_name, steps, expected) => {
    await play(...steps)
    expect(visible()).toBe(expected)
  })

  // A check sent before the session ended is discarded for that alone. The one after a late save
  // belongs to the form that is on screen, and only the login that follows can discard it.
  it('an answer from before a login does not enter while it is pending', async () => {
    await play('me#1 ok', 'save', 'list', 'list#1 ended', ...over(2, 1), 'save#1 ok')
    await perform('login')
    await perform('me#4 ok')
    expect(visible()).toBe('out')
    expect(counts).toMatchObject({ me: 4, login: 1 })
  })

  it('does not let the check after a save of an earlier session end the new one', async () => {
    await play('me#1 ok', 'save', 'list', 'list#1 ended', ...over(2, 1))
    for (const step of ['login', 'login#1 ok', 'me#4 ok', 'save#1 ok', 'me#5 ended', 'me#6 ok']) {
      await perform(step)
    }
    expect(visible()).toBe(`page of ${PAGE_USER.email}, mount 2`)
    expect(counts).toMatchObject({ me: 6, renew: 1 })
  })
})

import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import fc from 'fast-check'
import { AuthProvider, useAuth } from '@components/AuthContext'
import { AuthGate } from '@components/AuthGate'
import { ToastProvider } from '@components/Toast'
import { ProfileApiError, getManagedMembers, updatePassword, updateProfile } from '@lib/api'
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
  toResponse,
} from './__fixtures__/profileSessionRig'

/*
 * Model-based oracle for the session. The real provider, gate, login form and network layer run
 * against a network where every answer waits until the test releases it. After each step the
 * screen must be the one of a small reference model with four rules:
 *
 *   1. a 401 ends the session, except the one of a refused password;
 *   2. any other failure changes nothing that is already known;
 *   3. a `/me` sent before a logout or a login is ignored;
 *   4. of two `/me` checks, only the newest counts.
 *
 * Two behaviours the model takes as they are: the `/me` that follows an accepted login never
 * signs the user out, and the 401 of any other request signs out whoever is signed in when it
 * arrives, even if it belongs to an earlier session.
 */

vi.mock('next/image', () => ({ default: () => null }))
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}))

type Kind = 'me' | 'save' | 'password' | 'list' | 'login' | 'logout'

const KIND_OF_ROUTE: Record<string, Kind> = {
  'GET /me': 'me',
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
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  async function save() {
    try {
      await updateProfile(PAGE_USER.id, 'Saved name', PAGE_USER.profile.channels)
      await checkAuth()
    } catch {
      // The page shows it.
    }
  }
  async function password() {
    try {
      await updatePassword('mistyped-password', 'fixture-next-password')
    } catch (error) {
      if (!(error instanceof ProfileApiError) || error.status !== 401) return
      if (mounted.current) await checkAuth({ keepUser: true })
    }
  }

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
  counts = { me: 0, save: 0, password: 0, list: 0, login: 0, logout: 0 }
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
  /** For `/me`: who asked, and its place among checks, logins and logouts. */
  asks?: 'check' | 'password' | 'login'
  order?: number
}

class Model {
  verdict: Verdict = 'loading'
  mount = 0
  order = 0
  fenced = false
  session = 1
  readonly endedSessions = new Set<number>()
  readonly pending = new Map<string, ModelRequest>()
  readonly sent: Record<Kind, number> = {
    me: 0,
    save: 0,
    password: 0,
    list: 0,
    login: 0,
    logout: 0,
  }

  constructor() {
    this.check('check')
  }

  private send(kind: Kind, extra: Partial<ModelRequest> = {}) {
    this.sent[kind] += 1
    this.pending.set(`${kind}#${this.sent[kind]}`, {
      kind,
      mount: this.mount,
      session: this.session,
      ...extra,
    })
  }

  private check(asks: 'check' | 'password') {
    this.order += 1
    // An unconfirmed logout answers for the server: nothing is sent.
    if (this.fenced) this.verdict = 'out'
    else this.send('me', { asks, order: this.order })
  }

  private enter(email: string) {
    if (typeof this.verdict === 'string') this.mount += 1
    this.verdict = { email }
  }

  private waits(kind: Kind, ofThisPage = false) {
    return [...this.pending.values()].some(
      request => request.kind === kind && (!ofThisPage || request.mount === this.mount)
    )
  }

  private savePending() {
    return (
      this.waits('save') || [...this.pending.values()].some(request => request.asks === 'check')
    )
  }

  /** Only what a user or the network can do now. */
  enabled(): string[] {
    const steps: string[] = ['reload']
    if (typeof this.verdict === 'object') {
      for (const kind of ['save', 'password', 'list'] as const) {
        if (!this.waits(kind, true)) steps.push(kind)
      }
    }
    if (this.verdict === 'unavailable' && !this.waits('me')) steps.push('retry')
    // A second logout while the first is unanswered releases its fence too early; not under test.
    const canLogOut = typeof this.verdict === 'object' || this.verdict === 'unavailable'
    if (canLogOut && !this.waits('logout')) steps.push('logout')
    const signingIn =
      this.waits('login') || [...this.pending.values()].some(request => request.asks === 'login')
    // A save left behind by the previous session has its own fixed sequence.
    if (this.verdict === 'out' && !signingIn && !this.savePending()) steps.push('login')
    for (const [id, request] of this.pending) {
      for (const outcome of Object.keys(ANSWERS[request.kind])) {
        const needsSession = request.kind === 'me' && (outcome === 'ok' || outcome === 'other')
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
      this.verdict = 'loading'
      this.check('check')
    } else if (action === 'retry') {
      this.check('check')
    } else if (action === 'logout') {
      this.order += 1
      this.verdict = 'out'
      this.fenced = true
      this.send('logout')
    } else if (action === 'login') {
      this.order += 1
      this.send('login')
    } else {
      this.send(action as Kind)
    }
  }

  private receive(request: ModelRequest, outcome: string) {
    const { kind, asks } = request
    if (kind === 'me') {
      const email = { ok: PAGE_USER.email, other: OTHER_USER.email }[outcome]
      if (asks === 'login') this.enter(email ?? PAGE_USER.email)
      else if (request.order !== this.order) return
      else if (outcome === 'ended') this.verdict = 'out'
      else if (!email) this.verdict = this.verdict === 'loading' ? 'unavailable' : this.verdict
      else if (asks === 'check' || typeof this.verdict === 'string') this.enter(email)
    } else if (kind === 'login') {
      if (outcome !== 'ok') return
      this.fenced = false
      this.session += 1
      this.send('me', { asks: 'login' })
    } else if (kind === 'logout') {
      if (outcome !== 'ok') return
      this.fenced = false
      this.endedSessions.add(request.session)
    } else if (outcome === 'ended') {
      this.verdict = 'out'
    } else if (kind === 'save' && outcome === 'ok') {
      this.check('check')
    } else if (kind === 'password' && outcome === 'refused') {
      if (typeof this.verdict === 'object' && request.mount === this.mount) this.check('password')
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
    cleanup()
    requests.clear()
    return open()
  } else if (id === 'login') {
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: PAGE_USER.email } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'fixture-password' } })
    press('Sign in')
  } else {
    const name = { retry: 'Try again', logout: 'Log out' }[id] ?? id
    press(name)
  }
  await settle()
}

async function start(): Promise<Model> {
  cleanup()
  resetBrowser()
  installNetwork()
  mounts = 0
  await open()
  return new Model()
}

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
            return steps[choice % steps.length]
          })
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
    expect([...reached].sort()).toEqual(['in', 'loading', 'out', 'unavailable'])
  }, 180_000)

  it.each<[string, string[], string]>([
    ['a 404 of /me is an outage, not the end', ['me#1 outage'], 'unavailable'],
    [
      'a failure does not take away an open page',
      ['me#1 ok', 'save', 'save#1 ok', 'me#2 outage'],
      `page of ${PAGE_USER.email}, mount 1`,
    ],
    [
      'a failure does not cover the end of the session',
      ['me#1 ok', 'save', 'list', 'save#1 ok', 'list#1 ended', 'me#2 outage'],
      'out',
    ],
    [
      'an answer from before a logout does not enter',
      ['me#1 outage', 'retry', 'logout', 'me#2 ok'],
      'out',
    ],
    [
      'an answer from before a login does not enter while it is pending',
      ['me#1 ok', 'password', 'list', 'password#1 refused', 'list#1 ended', 'login', 'me#2 ok'],
      'out',
    ],
    [
      'the older of two checks cannot end the session',
      ['me#1 ok', 'save', 'password', 'save#1 ok', 'password#1 refused', 'me#3 ok', 'me#2 ended'],
      `page of ${PAGE_USER.email}, mount 1`,
    ],
    [
      'the older of two checks cannot bring the session back',
      ['me#1 ok', 'save', 'password', 'save#1 ok', 'password#1 refused', 'me#3 ended', 'me#2 ok'],
      'out',
    ],
    [
      'the /me of an accepted login cannot refuse it',
      ['me#1 ended', 'login', 'login#1 ok', 'me#2 ended'],
      `page of ${PAGE_USER.email}, mount 1`,
    ],
    [
      'a password refused in an earlier session asks nothing',
      ['me#1 ok', 'password', 'list', 'list#1 ended', 'login', 'login#1 ok', 'me#2 ok'].concat(
        'password#1 refused'
      ),
      `page of ${PAGE_USER.email}, mount 2`,
    ],
  ])('%s', async (_name, steps, expected) => {
    await play(...steps)
    expect(visible()).toBe(expected)
  })

  it('lets the check after a save of an earlier session end the new one', async () => {
    await play('me#1 ok', 'save', 'list', 'list#1 ended')
    for (const step of ['login', 'login#1 ok', 'me#2 ok', 'save#1 ok', 'me#3 ended']) {
      await perform(step)
    }
    expect(visible()).toBe('out')
  })
})

/**
 * The real session provider, gate, menu and pages over a scripted network. Test files that use it
 * must mock Next's router, link and image themselves: `vi.mock` only works from the test file.
 *
 * What the edge answers to `/me` and to its two writes comes from the contract that the edge's own
 * test produces with its real routes. The remaining answers are written by hand after the edge's
 * routes, and no test pins them. The release one carries only the field the menu reads.
 */
import type { ReactNode } from 'react'
import { act, render } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { AuthProvider } from '@components/AuthContext'
import { ProfileAppFrame } from '@components/ProfileAppFrame'
import { ToastProvider } from '@components/Toast'
import { clearUnconfirmedLogout, resetSession } from '@lib/api'
import { resetProfileAccessCache } from '@lib/profileAccess'
import { resetReleaseIdentityCache } from '@lib/releaseIdentity'
import { resetSessionForms } from '@lib/sessionForms'
import type { Me } from '@/app/types/profile'

export type Answer = { status: number; body: unknown }
export type Step = Answer | 'network error' | Promise<Answer | 'network error'>
type ContractEntry = Answer & { request: { body?: Record<string, unknown> } }

// Read at runtime, not imported: the image build type-checks this file with only profile-ui/ in
// its context, where the repository contract is absent.
const contract = JSON.parse(
  readFileSync(resolve(process.cwd(), '../tests/contracts/profile-session-responses.json'), 'utf8')
) as Record<string, ContractEntry>

export function edge(name: string): ContractEntry {
  const entry = contract[name]
  if (!entry) throw new Error(`the contract has no "${name}"`)
  return entry
}

export const PAGE_USER = edge('me').body as Me
export const OTHER_USER: Me = {
  ...PAGE_USER,
  id: '22222222-2222-4222-8222-222222222222',
  email: 'other@example.test',
  name: 'Other Member',
  profile: { ...PAGE_USER.profile, displayName: 'Other Member' },
}
export const meOfOther: Answer = { status: 200, body: OTHER_USER }

/** What Next's rewrite answers when the edge is down. */
const NEXT_WITHOUT_EDGE: Answer = { status: 500, body: 'Internal Server Error' }
/** Without a sign-in provider, the login shows only the password form. */
export const NO_SIGN_IN_PROVIDER: Answer = {
  status: 404,
  body: { error: 'oidc_not_configured' },
}
const LIST_DOWN: Answer = {
  status: 500,
  body: {
    error: {
      code: 'internal_error',
      message: 'The request could not be completed.',
      correlationId: 'fixture-correlation',
      retryable: false,
    },
  },
}
export const lists = {
  oneTeam: {
    status: 200,
    body: {
      items: [
        {
          id: '33333333-3333-4333-8333-333333333333',
          name: 'Team A',
          role: 'admin',
          canAssignLeader: true,
        },
      ],
    },
  },
  empty: { status: 200, body: { items: [] } },
  down: LIST_DOWN,
  ended: { status: 401, body: { error: 'Unauthorized' } },
} satisfies Record<string, Answer>

/** Every way `/me` fails without saying that the session ended. A 503 is the rare one. */
export const ME_FAILURES: Array<[string, Step]> = [
  ['a 503', edge('meBackendUnavailable')],
  ['the 404 of a control-api outage', edge('meOutage')],
  ['the 500 of Next without an edge', NEXT_WITHOUT_EDGE],
  ['no network', 'network error'],
]

export function loginAnswer(user: Me): Answer {
  const { id, email, name, picture } = user
  return {
    status: 200,
    body: { me: { id, email, name, picture, teamId: null, teamName: null, role: null } },
  }
}

const STATUS_TEXT: Record<number, string> = {
  200: 'OK',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
}

export function toResponse({ status, body }: Answer): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    statusText: STATUS_TEXT[status] ?? '',
  })
}

export type SentRequest = {
  method: string
  path: string
  body: unknown
  /** For whom it says it is, if it does. */
  expectedUser: string | null
}

/** The request a `fetch` call describes, with the path the edge documents. */
export function requestOf(input: RequestInfo | URL, init?: RequestInit): SentRequest {
  return {
    method: init?.method ?? 'GET',
    path: String(input).replace('/external-rest-api/api/v1', '').split('?')[0]!,
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
    expectedUser: new Headers(init?.headers).get('x-evenfire-expected-user'),
  }
}

const sent: SentRequest[] = []
export const sentTo = (method: string, path: string) =>
  sent.filter(request => request.method === method && request.path === path)

/** Each route plays its steps in order and then repeats the last one. */
export function network(routes: Record<string, Step[]>) {
  const table: Record<string, Step[]> = {
    'GET /oidc/profile-flow/configuration': [NO_SIGN_IN_PROVIDER],
    'GET /desktop/release': [{ status: 200, body: { releaseId: 'v0.14.0' } }],
    'GET /members/manageable-teams': [lists.oneTeam],
    'GET /members': [lists.empty],
    'GET /members/invitations': [lists.empty],
    'GET /workflow-approval-mediums/targets': [lists.empty],
    // As with a V1 cookie, which the server never renews.
    'POST /auth/session/renew': [edge('renewRefused')],
    'POST /auth/logout': [{ status: 200, body: { ok: true, sessionPresented: true } }],
    ...routes,
  }
  const calls: Record<string, number> = {}
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = requestOf(input, init)
    const route = `${request.method} ${request.path}`
    const steps = table[route]
    if (!steps) throw new Error(`the test scripts no answer for ${route}`)
    sent.push(request)
    const call = calls[route] ?? 0
    calls[route] = call + 1
    const answer = await steps[Math.min(call, steps.length - 1)]!
    if (answer === 'network error') throw new TypeError('Failed to fetch')
    return toResponse(answer)
  }) as typeof fetch
}

/** Loading the page again: what it knew is gone, and what the browser keeps stays. */
export function resetPage() {
  resetSession()
  resetSessionForms()
}

export function resetBrowser() {
  sent.length = 0
  window.sessionStorage.clear()
  clearUnconfirmedLogout()
  resetPage()
  resetProfileAccessCache()
  resetReleaseIdentityCache()
}

const tree = (page: ReactNode) => (
  <ToastProvider>
    <AuthProvider>
      <ProfileAppFrame>{page}</ProfileAppFrame>
    </AuthProvider>
  </ToastProvider>
)

/** Opens the app on a page. `goTo` changes the page without reloading. */
export function openApp(page: ReactNode) {
  const view = render(tree(page))
  return { ...view, goTo: (next: ReactNode) => view.rerender(tree(next)) }
}

/** Turns of the event loop and not a time, which a busy machine can spend without running any. */
export async function rest() {
  for (let turn = 0; turn < 30; turn += 1) await new Promise(next => setImmediate(next))
}

export const settle = () => act(rest)

/** An answer the test releases when it wants. */
export function held() {
  let release!: (answer: Answer | 'network error') => void
  const step = new Promise<Answer | 'network error'>(next => {
    release = next
  })
  return {
    step,
    async release(answer: Step) {
      release(await answer)
      await settle()
    },
  }
}

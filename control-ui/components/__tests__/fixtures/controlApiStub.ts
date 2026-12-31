import { vi } from 'vitest'

type Body = Record<string, unknown>

export type StubbedRequest = {
  /** Method and path as control-api has them, such as `GET /admin/control-admins`. */
  route: string
  body: Body | undefined
  headers: Record<string, string>
}

type Answer = { status?: number; body: unknown }
type Handler = Answer | ((request: StubbedRequest) => Answer | Promise<Answer>)

const PREFIX = '/control-api/api/v1'

/** An answer that stays open until `resolve` or `reject` is called. */
export function held() {
  let resolve!: (answer: Answer) => void
  let reject!: (error: Error) => void
  const answer = new Promise<Answer>((onAnswer, onError) => {
    resolve = onAnswer
    reject = onError
  })
  return { answer: () => answer, resolve, reject }
}

/** The error of an API request that got no answer in time, see fetchWithTimeout. */
export const timedOut = () => Object.assign(new Error('aborted'), { name: 'AbortError' })

/**
 * Answers the requests of a page in place of control-api and keeps what was sent. A route
 * can be given again with `on`. A request without an answer fails the test that made it.
 */
export function stubControlApi(routes: Record<string, Handler>) {
  const handlers = new Map(Object.entries(routes))
  const requests: StubbedRequest[] = []
  const unexpected: string[] = []

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const path = String(input).replace(PREFIX, '')
      const request: StubbedRequest = {
        route: `${init.method ?? 'GET'} ${path}`,
        body: init.body ? (JSON.parse(String(init.body)) as Body) : undefined,
        headers: { ...(init.headers as Record<string, string>) },
      }
      requests.push(request)
      const handler = handlers.get(request.route)
      if (!handler) {
        unexpected.push(request.route)
        return new Response(JSON.stringify({ error: 'no answer in this test' }), { status: 500 })
      }
      const { status = 200, body } =
        typeof handler === 'function' ? await handler(request) : handler
      return new Response(JSON.stringify(body), { status })
    })
  )

  return {
    unexpected,
    on: (route: string, handler: Handler) => void handlers.set(route, handler),
    sent: (route: string) => requests.filter(request => request.route === route),
    /** Everything that changes something. */
    writes: () => requests.filter(({ route }) => !route.startsWith('GET ')),
    routes: () => requests.map(({ route }) => route),
  }
}

// Stands for the administrator sign-in of control-api in the tests of the two
// sign-in helpers. It records every request, and answers from a plan that a test
// can change between two requests.
//
// The answers have the shape of control-api/src/routes/admin/auth.ts: the session
// is in the cookie only, and an administrator with unified accounts has the email
// address as username.
//
// As a program it takes a folder: it writes `port` and `requests` there, one
// request in a line, and reads the plan from `plan` before every answer.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const SESSION = 'fixture-header.fixture-claims.fixture-signature_-'

const ATTRIBUTES = 'Path=/; HttpOnly; SameSite=Lax'
const set = `control_ui_admin_session=${SESSION}; Max-Age=3600; ${ATTRIBUTES}`
const clear = `control_ui_admin_session=; Max-Age=0; ${ATTRIBUTES}`
const earlier = `control_ui_admin_session=fixture-earlier; Max-Age=3600; ${ATTRIBUTES}`
// The session is the last value that is not empty of the cookie with exactly this name. All
// readers have to find the same, so the tests of both helpers use each of these answers.
const COOKIES = {
  usual: ['other=1; Path=/', set],
  'clear-then-set': [clear, set],
  'set-then-clear': [set, clear],
  'set-twice': [earlier, set],
  'name-inside-another': [
    set,
    'x_control_ui_admin_session=fixture-other; Path=/',
    'control_ui_admin_session_2=fixture-other; Path=/',
    'other=control_ui_admin_session=fixture-other; Path=/',
  ],
}
export const COOKIE_ANSWERS = Object.keys(COOKIES)

const id = '00000000-0000-4000-8000-000000000001'
const LEGACY_ME = { id, username: 'fixture-admin', email: 'admin@example.test', role: 'admin' }
const CANONICAL_ME = { ...LEGACY_ME, username: LEGACY_ME.email, name: 'Fixture Admin' }

const json = (status, body, headers = {}) => ({ status, headers, body: JSON.stringify(body) })
const signedIn = (me, cookies = COOKIES.usual) => json(200, { me }, { 'Set-Cookie': cookies })

const CAPABILITIES = {
  legacy: json(200, { identityMode: 'legacy', setup: 'done' }),
  'legacy-setup': json(200, { identityMode: 'legacy', setup: 'pending' }),
  canonical: json(200, { identityMode: 'canonical', setup: 'done' }),
  'canonical-setup': json(200, { identityMode: 'canonical', setup: 'pending' }),
  unavailable: json(200, { identityMode: 'unavailable', setup: 'done' }),
  unknown: json(200, { identityMode: 'fixture-later-mode', setup: 'done' }),
  'no-json': { status: 200, headers: {}, body: '<html></html>' },
  // The answer of a release from before the route.
  missing: json(404, { error: 'Not Found' }),
  unauthorized: json(401, { error: 'Unauthorized' }),
  broken: json(503, { error: 'Service Unavailable' }),
  empty: { status: 502, headers: {}, body: '' },
}

/**
 * `plan.mode` is a key of CAPABILITIES, or another word for no answer at all.
 * `plan.answer` is the status for a request with the password, a key of COOKIES, or
 * `no-session`; without it, the request signs in. `plan.seconds` is the time that a refusal
 * names, such as a 429. In the file they are words with a space between.
 */
export function answerTo(plan, method, url) {
  // Control UI passes `/control-api` on.
  const asked = url.replace(/^\/control-api(?=\/)/, '')
  if (asked === '/api/v1/admin/auth/capabilities' && method === 'GET')
    return CAPABILITIES[plan.mode]
  if (method === 'GET') return json(200, { fixture: true })
  if (plan.answer === 'no-session') return json(200, { me: LEGACY_ME })
  const cookies = COOKIES[plan.answer]
  if (plan.answer && !cookies) {
    if (!plan.seconds) return json(Number(plan.answer), { error: 'Unauthorized' })
    const retryAfterSeconds = JSON.parse(plan.seconds)
    return json(Number(plan.answer), { error: 'rate_limited', retryAfterSeconds })
  }
  return signedIn(plan.mode.startsWith('canonical') ? CANONICAL_ME : LEGACY_ME, cookies)
}

/** `answer` undefined ends the connection without an answer. */
export async function startServer({ plan, record }) {
  const server = http.createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', part => (body += part))
    req.on('end', () => {
      const { cookie, authorization } = req.headers
      record({
        method: req.method,
        url: req.url,
        ...(cookie ? { cookie } : {}),
        ...(authorization ? { authorization } : {}),
        ...(body ? { body } : {}),
      })
      const answer = answerTo(plan(), req.method, req.url)
      if (!answer) {
        req.socket.destroy()
        return
      }
      res.writeHead(answer.status, { 'Content-Type': 'application/json', ...answer.headers })
      res.end(answer.body)
    })
  })
  // Not `localhost`: that can be ::1 alone, which not every program finds under that name on
  // a computer without an IPv6 address of its own.
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return server
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const folder = process.argv[2]
  const file = name => path.join(folder, name)
  const server = await startServer({
    plan: () => {
      const [mode, answer, seconds] = existsSync(file('plan'))
        ? readFileSync(file('plan'), 'utf8').split(' ')
        : []
      return { mode, answer, seconds }
    },
    record: request => appendFileSync(file('requests'), `${JSON.stringify(request)}\n`),
  })
  writeFileSync(file('port.new'), String(server.address().port))
  renameSync(file('port.new'), file('port'))
}

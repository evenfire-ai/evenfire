// tests/e2e/helpers/adminLogin.ts against a server that records what it gets.
// scripts/tests/test-admin-login-helper.sh has the same cases for the shell helper.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import {
  AdminLoginError,
  adminLogin,
  adminSetup,
  adminSignInName,
  adminSignInNameOn,
  readAdminCapabilities,
  sendWithPlaywright,
} from '../../tests/e2e/helpers/adminLogin.ts'
import { COOKIE_ANSWERS, SESSION, startServer } from './lib/admin-login-server.mjs'

const CAPABILITIES = 'GET /api/v1/admin/auth/capabilities'
const LOGIN = 'POST /api/v1/admin/auth/login'
const SETUP = 'POST /api/v1/admin/auth/setup'
// What a shell, JSON or a URL could change.
const password = ` fixture "q" 'q' \\n \\ $HOME \`id\` %41 é end `

let server, requests, plan, account
const paths = () => requests.map(({ method, url }) => `${method} ${url}`)
const sent = () => JSON.parse(requests.at(-1).body)

beforeEach(async () => {
  requests = []
  plan = { mode: 'legacy' }
  server = await startServer({ plan: () => plan, record: request => requests.push(request) })
  account = {
    baseUrl: `http://localhost:${server.address().port}`,
    username: 'fixture-admin',
    email: 'admin@example.test',
    password,
  }
  delete process.env.ADMIN_EMAIL
})
afterEach(async () => {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
})

const refusal = (pattern, status) => error => {
  assert.ok(error instanceof AdminLoginError, String(error))
  assert.match(error.message, pattern)
  assert.equal(error.status, status)
  assert.ok(!error.message.includes('fixture "q"'), 'the password is in the message')
  return true
}

test('sends a username with the old accounts, and an email address with unified ones', async () => {
  const old = await adminLogin(account)
  assert.deepEqual(paths(), [CAPABILITIES, LOGIN])
  assert.deepEqual(sent(), { username: 'fixture-admin', password })
  assert.equal(old.mode, 'legacy')

  plan = { mode: 'canonical' }
  const unified = await adminLogin(account)
  assert.deepEqual(paths(), [CAPABILITIES, LOGIN, CAPABILITIES, LOGIN])
  assert.deepEqual(sent(), { email: 'admin@example.test', password })
  assert.equal(unified.mode, 'canonical')

  for (const signedIn of [old, unified]) {
    assert.equal(signedIn.session, SESSION)
    assert.equal(signedIn.cookie, `control_ui_admin_session=${SESSION}`)
    assert.equal(signedIn.me.email, 'admin@example.test')
  }
})

test('takes a 404 for a release with the old accounts', async () => {
  plan = { mode: 'missing' }
  assert.equal((await adminLogin(account)).mode, 'legacy')
  assert.deepEqual(sent(), { username: 'fixture-admin', password })
})

for (const [mode, message] of Object.entries({
  unavailable: /sign-in of this installation is unavailable/,
  unknown: /a kind of administrator accounts that this test does not know/,
  'no-json': /a kind of administrator accounts that this test does not know/,
  unauthorized: /does not say how an administrator signs in \(HTTP 401\)/,
  broken: /does not say how an administrator signs in \(HTTP 503\)/,
  empty: /does not say how an administrator signs in \(HTTP 502\)/,
  silent: /gives no answer to GET \/api\/v1\/admin\/auth\/capabilities/,
})) {
  test(`stops with a clear message and sends no password when the answer is: ${mode}`, async () => {
    plan = { mode }
    for (const attempt of [adminLogin, adminSetup, adminSignInName]) {
      requests.length = 0
      await assert.rejects(attempt({ ...account, name: 'Fixture Admin' }), refusal(message))
      assert.deepEqual(paths(), [CAPABILITIES])
    }
  })
}

test('stops when nobody listens', async () => {
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  await assert.rejects(
    adminLogin({ ...account, baseUrl: `http://localhost:${port}` }),
    refusal(/gives no answer .*ECONNREFUSED/)
  )
})

test('asks for the one name that is needed, and names its variable', async () => {
  await adminLogin({ ...account, email: undefined })
  await assert.rejects(
    adminLogin({ ...account, username: undefined, usernameVariable: 'TEST_ADMIN_USERNAME' }),
    refusal(/^TEST_ADMIN_USERNAME is not set/)
  )
  plan = { mode: 'canonical' }
  await adminLogin({ ...account, username: undefined })
  requests.length = 0
  await assert.rejects(
    adminLogin({ ...account, email: undefined }),
    refusal(/^ADMIN_EMAIL is not set/)
  )
  await assert.rejects(adminLogin({ ...account, password: '' }), refusal(/password .* is not set/))
  assert.deepEqual(paths(), [CAPABILITIES, CAPABILITIES])

  process.env.ADMIN_EMAIL = 'other@example.test'
  await adminLogin({ ...account, email: undefined })
  assert.equal(sent().email, 'other@example.test')
})

test('says what to type into the sign-in form', async () => {
  assert.equal(await adminSignInName(account), 'fixture-admin')
  plan = { mode: 'canonical' }
  assert.equal(await adminSignInName(account), 'admin@example.test')
  assert.deepEqual(paths(), [CAPABILITIES, CAPABILITIES])
})

test('asks through Control UI for the form that is open in a browser page', async () => {
  process.env.ADMIN_EMAIL = 'other@example.test'
  const page = { url: () => `${account.baseUrl}/login?next=%2Fagents` }
  assert.equal(await adminSignInNameOn(page, 'fixture-admin'), 'fixture-admin')
  plan = { mode: 'canonical' }
  assert.equal(await adminSignInNameOn(page, 'fixture-admin'), 'other@example.test')
  const asked = 'GET /control-api/api/v1/admin/auth/capabilities'
  assert.deepEqual(paths(), [asked, asked])
})

test('says whether the first setup is still to come, and nothing for an older release', async () => {
  plan = { mode: 'canonical-setup' }
  assert.deepEqual(await readAdminCapabilities(account), { mode: 'canonical', setup: 'pending' })
  plan = { mode: 'legacy' }
  assert.deepEqual(await readAdminCapabilities(account), { mode: 'legacy', setup: 'done' })
  plan = { mode: 'missing' }
  assert.deepEqual(await readAdminCapabilities(account), { mode: 'legacy' })
})

test('sets up the first administrator with what each kind of accounts takes', async () => {
  const setup = { ...account, name: 'Fixture Admin', seedDesktopPassword: true }
  plan = { mode: 'legacy-setup' }
  assert.equal((await adminSetup(setup)).session, SESSION)
  assert.deepEqual(paths(), [CAPABILITIES, SETUP])
  assert.deepEqual(sent(), {
    email: 'admin@example.test',
    username: 'fixture-admin',
    password,
    seedDesktopPassword: true,
  })
  plan = { mode: 'canonical-setup' }
  assert.equal((await adminSetup(setup)).session, SESSION)
  assert.deepEqual(sent(), { email: 'admin@example.test', name: 'Fixture Admin', password })
  requests.length = 0
  await assert.rejects(adminSetup(account), refusal(/name of the first administrator is not set/))
  assert.deepEqual(paths(), [CAPABILITIES])
})

for (const answer of COOKIE_ANSWERS) {
  test(`finds the session in several cookies: ${answer}`, async () => {
    plan = { mode: 'legacy', answer }
    assert.equal((await adminLogin(account)).session, SESSION)
  })
}

test('reports a refusal with its status, and an answer without a session', async () => {
  plan = { mode: 'legacy', answer: '401' }
  await assert.rejects(
    adminLogin(account),
    refusal(/^the administrator sign-in was refused \(HTTP 401: Unauthorized\)$/, 401)
  )
  plan = { mode: 'legacy', answer: 'no-session' }
  await assert.rejects(adminLogin(account), refusal(/gave no session/))
})

const busy = retryAfterSeconds => ({
  status: 429,
  setCookies: [],
  body: JSON.stringify({ error: 'fixture_busy', retryAfterSeconds }),
})
const accepted = {
  status: 200,
  setCookies: [`control_ui_admin_session=${SESSION}; Path=/`],
  body: '{"me":{}}',
}

/** Signs in against these answers to the password. The waits are noted, and not waited for. */
async function signInAgainst(...answers) {
  const waits = []
  const passwords = []
  const timer = mock.method(globalThis, 'setTimeout', (done, ms) => {
    waits.push(ms)
    queueMicrotask(done)
  })
  try {
    const result = await adminLogin({
      ...account,
      send: async ({ method, body }) => {
        if (method === 'GET') {
          return { status: 200, setCookies: [], body: '{"identityMode":"canonical"}' }
        }
        passwords.push(JSON.parse(body).password)
        return answers.shift()
      },
    }).catch(error => error)
    assert.deepEqual(new Set(passwords), new Set([password]))
    return { result, waits, attempts: passwords.length }
  } finally {
    timer.mock.restore()
  }
}

test('waits as long as a 429 says, and sends the password again', async () => {
  const once = await signInAgainst(busy(8), accepted)
  assert.equal(once.result.session, SESSION)
  assert.deepEqual([once.waits, once.attempts], [[8000], 2])

  const twice = await signInAgainst(busy(60), busy(8), accepted)
  assert.equal(twice.result.session, SESSION)
  assert.deepEqual([twice.waits, twice.attempts], [[60_000, 8000], 3])
})

test('reports a 429 after two waits, and at once when waiting would take too long', async () => {
  for (const [name, answers, waits] of [
    ['three in a row', [busy(8), busy(8), busy(8), accepted], [8000, 8000]],
    ['longer than the limit together', [busy(60), busy(60), accepted], [60_000]],
    ['a locked account', [busy(900), accepted], []],
    ['no time in the answer', [busy(undefined), accepted], []],
    ['no time that can be waited', [busy(-1), accepted], []],
  ]) {
    const seen = await signInAgainst(...answers)
    refusal(/was refused \(HTTP 429: fixture_busy\)/, 429)(seen.result)
    assert.deepEqual([seen.waits, seen.attempts], [waits, waits.length + 1], name)
  }
})

test('sends through a Playwright context, without its error text', async () => {
  const seen = []
  // As APIRequestContext of Playwright: headersArray keeps every Set-Cookie.
  const context = {
    async fetch(url, { data, ...options }) {
      seen.push(options.method)
      const answer = await fetch(url, { ...options, body: data })
      const headers = [...answer.headers].map(([name, value]) => ({ name, value }))
      const text = await answer.text()
      return { status: () => answer.status, headersArray: () => headers, text: async () => text }
    },
  }
  const signedIn = await adminLogin({ ...account, send: sendWithPlaywright(context) })
  assert.equal(signedIn.session, SESSION)
  assert.deepEqual(seen, ['GET', 'POST'])
  assert.deepEqual(sent(), { username: 'fixture-admin', password })

  const failing = {
    fetch: async (_url, { data }) => {
      throw new Error(`apiRequestContext.fetch: Call log: ${data}`)
    },
  }
  await assert.rejects(
    adminLogin({ ...account, send: sendWithPlaywright(failing) }),
    refusal(/gives no answer .*\(Error\)/)
  )
})

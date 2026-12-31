/**
 * How a test signs in to control-api as the administrator.
 *
 * An installation has the old administrator accounts, which sign in with a
 * username, or unified accounts, where an administrator is a member and signs in
 * with the email address. Only this file and scripts/lib/admin-login.sh know what
 * each of them expects. scripts/tests/admin-login-callers.test.mjs refuses any
 * other file that posts to the sign-in or to the first setup.
 *
 * Control UI and Desktop tests and scripts/*.mjs import this file too, and Node
 * loads it without a build. So it imports nothing, and has only types that can be
 * stripped.
 */

export type AdminIdentityMode = 'legacy' | 'canonical'

/** Whose sign-in it is. Which of the two names is needed, control-api says first. */
export type AdminAccount = {
  /** The address of control-api, or of Control UI with `/control-api` at the end. */
  baseUrl: string
  /** Needed with the old accounts only. */
  username?: string
  /** Needed with unified accounts only. `ADMIN_EMAIL` of the environment unless given. */
  email?: string
  /** What the caller calls the username, for the message when it is missing. */
  usernameVariable?: string
  send?: AdminTransport
}

export type AdminSession = {
  mode: AdminIdentityMode
  /** The value of the session cookie. With neither kind of accounts is there a token in the answer. */
  session: string
  /** For a `Cookie` header. The administrator routes refuse an `Authorization` header. */
  cookie: string
  me: { id: string; username: string; email: string | null; role: string }
}

export type AdminRequest = { method: 'GET' | 'POST'; url: string; body?: string }
export type AdminAnswer = { status: number; setCookies: string[]; body: string }
export type AdminTransport = (request: AdminRequest) => Promise<AdminAnswer>

export const ADMIN_SESSION_COOKIE = 'control_ui_admin_session'

const REQUEST_TIMEOUT_MS = 30_000

// With unified accounts control-api checks one password after the other, about one in 8
// seconds in the whole installation, and five a minute from one source. A refused request
// counts too, so this does not try often. An account that is locked says 15 minutes.
const MAX_WAITS = 2
const MAX_WAITING_MS = 75_000

/** `status` is the HTTP status of a refusal, and undefined when nothing was asked or answered. */
export class AdminLoginError extends Error {
  readonly status: number | undefined

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'AdminLoginError'
    this.status = status
  }
}

const sendWithFetch: AdminTransport = async ({ method, url, body }) => {
  const answer = await fetch(url, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body }),
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  return {
    status: answer.status,
    setCookies: answer.headers.getSetCookie(),
    body: await answer.text(),
  }
}

/** The part of Playwright's `APIRequestContext` that is used here. */
type BrowserRequests = {
  fetch(
    url: string,
    options: {
      method: string
      headers?: Record<string, string>
      data?: string
      maxRedirects: number
      timeout: number
    }
  ): Promise<{
    status(): number
    headersArray(): Array<{ name: string; value: string }>
    text(): Promise<string>
  }>
}

/** Sends through a Playwright context, so that its cookie jar gets the session as well. */
export const sendWithPlaywright =
  (requests: BrowserRequests): AdminTransport =>
  async ({ method, url, body }) => {
    const answer = await requests.fetch(url, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'Content-Type': 'application/json' }, data: body }),
      maxRedirects: 0,
      timeout: REQUEST_TIMEOUT_MS,
    })
    return {
      status: answer.status(),
      setCookies: answer
        .headersArray()
        .filter(header => header.name.toLowerCase() === 'set-cookie')
        .map(header => header.value),
      body: await answer.text(),
    }
  }

const urlOf = (baseUrl: string, path: string) =>
  `${baseUrl.replace(/\/+$/, '')}/api/v1/admin/auth/${path}`

/** Null for what is no JSON object. Every caller treats that as an answer it does not know. */
function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

async function ask(send: AdminTransport, request: AdminRequest): Promise<AdminAnswer> {
  try {
    return await send(request)
  } catch (error) {
    // Not the error itself: what Playwright throws lists the request with its body.
    const { cause, name } = error as { cause?: { code?: unknown }; name?: unknown }
    throw new AdminLoginError(
      `control-api gives no answer to ${request.method} ${new URL(request.url).pathname} (${String(cause?.code ?? name)})`
    )
  }
}

/**
 * Asks which accounts the installation has. Anything but a clear answer is an
 * error, and nobody guesses: the password would go out in the wrong shape, and a
 * wrong attempt counts towards a lock of the account.
 */
export async function readAdminCapabilities({
  baseUrl,
  send = sendWithFetch,
}: Pick<AdminAccount, 'baseUrl' | 'send'>): Promise<{
  mode: AdminIdentityMode
  /** Undefined for an older release, which does not say it. */
  setup?: 'pending' | 'done'
}> {
  const answer = await ask(send, { method: 'GET', url: urlOf(baseUrl, 'capabilities') })
  // A release from before this route has the old accounts. No other failure says
  // anything about the accounts.
  if (answer.status === 404) return { mode: 'legacy' }
  if (answer.status !== 200) {
    throw new AdminLoginError(
      `control-api does not say how an administrator signs in (HTTP ${answer.status})`
    )
  }
  const { identityMode, setup } = parseObject(answer.body) ?? {}
  if (identityMode === 'unavailable') {
    throw new AdminLoginError(
      'the administrator sign-in of this installation is unavailable: control-api cannot verify which accounts administer it'
    )
  }
  if (identityMode !== 'legacy' && identityMode !== 'canonical') {
    throw new AdminLoginError(
      'control-api names a kind of administrator accounts that this test does not know'
    )
  }
  return { mode: identityMode, ...(setup === 'pending' || setup === 'done' ? { setup } : {}) }
}

function nameFor(mode: AdminIdentityMode, account: AdminAccount): string {
  const email = account.email ?? process.env.ADMIN_EMAIL
  if (mode === 'canonical') {
    if (email) return email
    throw new AdminLoginError(
      'ADMIN_EMAIL is not set. This installation has unified accounts, and there an administrator signs in with an email address.'
    )
  }
  if (account.username) return account.username
  throw new AdminLoginError(
    `${account.usernameVariable ?? 'ADMIN_USER'} is not set. This installation has the old administrator accounts, which have a username.`
  )
}

/** What to type into the first field of the sign-in form of Control UI. */
export async function adminSignInName(account: AdminAccount): Promise<string> {
  const { mode } = await readAdminCapabilities(account)
  return nameFor(mode, account)
}

/**
 * The same for the form that is open in a browser page. Control UI passes
 * `/control-api` on to control-api. The first field of the form has the id
 * `cu-login-user` with both kinds of accounts, while its label differs.
 */
export function adminSignInNameOn(
  page: { url(): string },
  username: string | undefined
): Promise<string> {
  return adminSignInName({ baseUrl: `${new URL(page.url()).origin}/control-api`, username })
}

async function sendPassword(
  what: string,
  mode: AdminIdentityMode,
  { baseUrl, send = sendWithFetch }: AdminAccount,
  path: 'login' | 'setup',
  body: Record<string, unknown> & { password: string }
): Promise<AdminSession> {
  if (!body.password) throw new AdminLoginError('the password of the administrator is not set')
  const request: AdminRequest = {
    method: 'POST',
    url: urlOf(baseUrl, path),
    body: JSON.stringify(body),
  }
  let answer = await ask(send, request)
  for (let waits = 0, waitedMs = 0; answer.status === 429 && waits < MAX_WAITS; waits += 1) {
    const seconds = parseObject(answer.body)?.retryAfterSeconds
    if (typeof seconds !== 'number' || seconds < 0) break
    const waitMs = seconds * 1000
    if (waitedMs + waitMs > MAX_WAITING_MS) break
    await new Promise(resolve => setTimeout(resolve, waitMs))
    waitedMs += waitMs
    answer = await ask(send, request)
  }
  const parsed = parseObject(answer.body)
  if (answer.status !== 200) {
    const reason = typeof parsed?.error === 'string' ? `: ${parsed.error}` : ''
    throw new AdminLoginError(`${what} was refused (HTTP ${answer.status}${reason})`, answer.status)
  }
  const prefix = `${ADMIN_SESSION_COOKIE}=`
  // The last value that is not empty, as in scripts/lib/admin-login.sh.
  const session = answer.setCookies
    .filter(cookie => cookie.startsWith(prefix))
    .map(cookie => cookie.slice(prefix.length).split(';')[0])
    .filter(Boolean)
    .at(-1)
  if (!session) throw new AdminLoginError(`control-api accepted ${what} and gave no session`)
  return { mode, session, cookie: `${prefix}${session}`, me: parsed?.me as AdminSession['me'] }
}

/**
 * Signs in. Do it once and keep the session: with unified accounts every sign-in
 * counts for the limits that a member has too. When control-api says that it cannot
 * check the password yet, this waits and sends it again, for 75 seconds at most.
 */
export async function adminLogin(
  account: AdminAccount & { password: string }
): Promise<AdminSession> {
  const { mode } = await readAdminCapabilities(account)
  const name = nameFor(mode, account)
  return sendPassword('the administrator sign-in', mode, account, 'login', {
    ...(mode === 'canonical' ? { email: name } : { username: name }),
    password: account.password,
  })
}

/** Creates the first administrator and signs them in. */
export async function adminSetup(
  account: AdminAccount & {
    password: string
    /** The name of the person. Needed with unified accounts only. */
    name?: string
    /** For the old accounts only: with unified ones a person has one password. */
    seedDesktopPassword?: boolean
  }
): Promise<AdminSession> {
  const { mode } = await readAdminCapabilities(account)
  const { name, password, seedDesktopPassword } = account
  const email = nameFor('canonical', account)
  if (mode === 'canonical' && !name) {
    throw new AdminLoginError('the name of the first administrator is not set')
  }
  return sendPassword('the first setup', mode, account, 'setup', {
    email,
    ...(mode === 'canonical'
      ? { name }
      : {
          username: nameFor(mode, account),
          ...(seedDesktopPassword === undefined ? {} : { seedDesktopPassword }),
        }),
    password,
  })
}

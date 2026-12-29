/**
 * S19 (D-R2-1): the `users.info` failures of a context read, taken from the
 * real `@slack/web-api` WebClient rather than built by hand. A local HTTP
 * server answers `users.info` per user id; a real SlackAdapter, whose clients
 * are rooted at that server with the adapter's own options (15 s timeout
 * shortened here, no retries, rate-limited calls rejected), runs
 * `readUserAccounts`. Each row checks the verdict of the closed "no answer"
 * list: unanswered rows resolve without a key and log the warn line with
 * their code; every other failure rejects with its `slackErrorCode`. The rows
 * of tests/contracts/slack-user-account-kinds.json are served the same way, so
 * the S16 verdicts hold on what the real client hands the parser (R2-L8).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { SlackAdapter } from '../channels/slack'
import { slackErrorCode } from '../channels/slackDelivery'
import { isFullWorkspaceMember } from '../slackContextRead'
import { newSlackUserLookupBudget } from '../slackNames'

/** The server's Web API root, set once it listens; every WebClient is rooted there. */
const fakeSlack = vi.hoisted(() => ({ apiUrl: null as string | null }))

/** The read client's timeout in this file: long enough for a local answer, short enough for a held one. */
const READ_TIMEOUT_MS = 400

vi.hoisted(() => {
  process.env.CLERUM_HOST_REF = process.env.CLERUM_HOST_REF ?? 'test-host'
})

// channel-reader has no setting for the Slack API root, so the real WebClient
// is given the local server's root here (the pattern of
// slackContextRead.laneFixture.test.ts). A client built with a timeout (the
// bounded clients, the context-read client among them) gets a shorter one, so
// a held response times out within the test.
vi.mock('@slack/web-api', async importOriginal => {
  const actual = await importOriginal<typeof import('@slack/web-api')>()
  class LocalRootedWebClient extends actual.WebClient {
    constructor(token?: string, options: import('@slack/web-api').WebClientOptions = {}) {
      if (!fakeSlack.apiUrl) throw new Error('the local Slack server is not listening yet')
      super(token, {
        ...options,
        slackApiUrl: fakeSlack.apiUrl,
        ...(options.timeout ? { timeout: READ_TIMEOUT_MS } : {}),
      })
    }
  }
  return { ...actual, WebClient: LocalRootedWebClient }
})

const WORKSPACE_ID = 'T0SDKFIXTURE'

type Answer = (res: ServerResponse) => void

function json(status: number, body: object, headers: Record<string, string> = {}): Answer {
  return res => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(JSON.stringify(body))
  }
}

/** Per user id, what the server answers to `users.info`. */
const ANSWERS: Record<string, Answer> = {
  U0LIMITED30: json(429, { ok: false, error: 'ratelimited' }, { 'retry-after': '30' }),
  U0LIMITEDNOHDR: json(429, { ok: false, error: 'ratelimited' }),
  U0LIMITEDSOON: json(429, { ok: false, error: 'ratelimited' }, { 'retry-after': 'soon' }),
  U0STATUS500: json(500, { ok: false }),
  U0STATUS503: json(503, { ok: false }),
  U0STATUS504: json(504, { ok: false }),
  U0STATUS404: json(404, { ok: false }),
  U0BODYLIMIT: json(200, { ok: false, error: 'ratelimited' }),
  U0BODYINTERNAL: json(200, { ok: false, error: 'internal_error' }),
  U0BODYSCOPE: json(200, { ok: false, error: 'missing_scope' }),
  U0NOTFOUND: json(200, { ok: false, error: 'user_not_found' }),
  U0DESTROYED: res => res.socket?.destroy(),
  U0HELD: () => {
    // Never answered: the client's timeout ends the call.
  },
}

type AccountKindRow = {
  name: string
  botWorkspaceId: string
  user: Record<string, unknown> & { id: string }
  fullMember: boolean
}

const ACCOUNT_KIND_ROWS = (
  JSON.parse(
    readFileSync(
      path.join(__dirname, '../../../tests/contracts/slack-user-account-kinds.json'),
      'utf8'
    )
  ) as { rows: AccountKindRow[] }
).rows
for (const row of ACCOUNT_KIND_ROWS) ANSWERS[row.user.id] = json(200, { ok: true, user: row.user })

/** Unanswered rows: the call ends with no answer; the id has no key. */
const UNANSWERED_ROWS = [
  ['HTTP 429 with Retry-After: 30', 'U0LIMITED30', 'slack_webapi_rate_limited_error'],
  ['HTTP 500', 'U0STATUS500', 'slack_webapi_http_error'],
  ['HTTP 503', 'U0STATUS503', 'slack_webapi_http_error'],
  ['HTTP 504', 'U0STATUS504', 'slack_webapi_http_error'],
  ['ok:false ratelimited', 'U0BODYLIMIT', 'ratelimited'],
  ['a destroyed socket', 'U0DESTROYED', 'slack_webapi_request_error'],
  ['a response held past the client timeout', 'U0HELD', 'slack_webapi_request_error'],
] as const

/** Read-failing rows: the read rejects with this `slackErrorCode`. */
const READ_FAILING_ROWS = [
  // A 429 whose Retry-After does not parse is a plain Error (WebClient.js:501),
  // whose message also names the URL and the header value.
  [
    'HTTP 429 without Retry-After',
    'U0LIMITEDNOHDR',
    /^Retry header did not contain a valid timeout \(/,
  ],
  [
    'HTTP 429 with Retry-After: soon',
    'U0LIMITEDSOON',
    /^Retry header did not contain a valid timeout \(/,
  ],
  ['HTTP 404', 'U0STATUS404', /^slack_webapi_http_error$/],
  ['ok:false internal_error', 'U0BODYINTERNAL', /^internal_error$/],
  ['ok:false missing_scope', 'U0BODYSCOPE', /^missing_scope$/],
] as const

const requests = new Map<string, number>()
let server: Server

function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', chunk => {
      body += chunk
    })
    req.on('end', () => resolve(new URLSearchParams(body)))
    req.on('error', reject)
  })
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://local.invalid').pathname
    if (path.endsWith('/auth.test')) {
      json(200, { ok: true, user: 'bot', user_id: 'U0SDKBOT', team_id: WORKSPACE_ID })(res)
      return
    }
    if (path.endsWith('/users.info')) {
      const user = (await readForm(req)).get('user') ?? ''
      requests.set(user, (requests.get(user) ?? 0) + 1)
      const answer = ANSWERS[user]
      if (answer) answer(res)
      else json(500, { ok: false, error: `no answer for ${user}` })(res)
      return
    }
    json(404, { ok: false, error: 'unknown_method' })(res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  fakeSlack.apiUrl = `http://127.0.0.1:${port}/api/`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function connectedAdapter(): Promise<SlackAdapter> {
  const adapter = new SlackAdapter()
  await adapter.connect({ slackBotToken: 'xoxb-fixture-token' })
  expect(adapter.connectedTeamId()).toBe(WORKSPACE_ID)
  return adapter
}

function unansweredWarnLines(warn: {
  mock: { calls: unknown[][] }
}): Array<Record<string, unknown>> {
  const lines: Array<Record<string, unknown>> = []
  for (const [line] of warn.mock.calls) {
    if (typeof line !== 'string' || !line.startsWith('{')) continue
    const parsed = JSON.parse(line) as Record<string, unknown>
    if (parsed.msg === 'slack_context_user_lookup_unanswered') lines.push(parsed)
  }
  return lines
}

describe("S19 the real WebClient's users.info errors are classified as the list says", () => {
  it.each(UNANSWERED_ROWS)('%s: no answer, no key, one warn line', async (_name, id, code) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const adapter = await connectedAdapter()
    const before = requests.get(id) ?? 0

    const accounts = await adapter.readUserAccounts([id], newSlackUserLookupBudget())

    expect(accounts.has(id)).toBe(false)
    // Witness: the server saw exactly one users.info request for the row.
    expect((requests.get(id) ?? 0) - before).toBe(1)
    expect(unansweredWarnLines(warn)).toEqual([
      expect.objectContaining({ asked: 1, unanswered: 1, notAsked: 0, errorCodes: code }),
    ])
  })

  it.each(READ_FAILING_ROWS)('%s: the read rejects', async (_name, id, code) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const adapter = await connectedAdapter()
    const before = requests.get(id) ?? 0

    const error = await adapter.readUserAccounts([id], newSlackUserLookupBudget()).then(
      () => null,
      (rejected: unknown) => rejected
    )

    expect(error).not.toBeNull()
    expect(slackErrorCode(error)).toMatch(code)
    expect((requests.get(id) ?? 0) - before).toBe(1)
    expect(unansweredWarnLines(warn)).toEqual([])
  })

  it('user_not_found: Slack answered, the id has the key null', async () => {
    const adapter = await connectedAdapter()
    const before = requests.get('U0NOTFOUND') ?? 0
    const accounts = await adapter.readUserAccounts(['U0NOTFOUND'], newSlackUserLookupBudget())
    expect(accounts.has('U0NOTFOUND')).toBe(true)
    expect(accounts.get('U0NOTFOUND')).toBeNull()
    expect((requests.get('U0NOTFOUND') ?? 0) - before).toBe(1)
  })
})

describe('the account kinds contract through the real WebClient (R2-L8)', () => {
  it('the table has rows of both verdicts', () => {
    expect(ACCOUNT_KIND_ROWS.length).toBeGreaterThanOrEqual(10)
    expect(ACCOUNT_KIND_ROWS.some(row => row.fullMember)).toBe(true)
    expect(ACCOUNT_KIND_ROWS.some(row => !row.fullMember)).toBe(true)
  })

  it.each(ACCOUNT_KIND_ROWS.map(row => [row.name, row] as const))(
    '%s gets the same verdict as S16',
    async (_name, row) => {
      const adapter = await connectedAdapter()
      const before = requests.get(row.user.id) ?? 0

      const accounts = await adapter.readUserAccounts([row.user.id], newSlackUserLookupBudget())

      // Witness: the server answered one users.info call and an account was parsed.
      expect((requests.get(row.user.id) ?? 0) - before).toBe(1)
      const account = accounts.get(row.user.id)
      expect(account).toBeTruthy()
      expect(isFullWorkspaceMember(account!, row.botWorkspaceId)).toBe(row.fullMember)
    }
  )
})

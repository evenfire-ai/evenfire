import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const laneDir = path.resolve(here, '../e2e/fake-slack-provider')
const server = require(path.join(laneDir, 'server.cjs'))
const fixture = JSON.parse(fs.readFileSync(path.join(laneDir, 'envelopes.json'), 'utf8'))

const RUN_EPOCH = 1800000000
// The channels of the context-read scenarios M1-M6, one each.
const CONTEXT_CHANNELS = ['C0CTX0001', 'C0CTX0002', 'C0CTX0003', 'C0CTX0004', 'C0CTX0005', 'C0CTX0006']

function fakeAppsConfig() {
  return server.validateAppsConfig({
    readerOrigin: `http://reader.example.test:8098`,
    apps: {
      A: {
        token: `xoxb-fake-a-${crypto.randomBytes(8).toString('hex')}`,
        signingSecret: crypto.randomBytes(16).toString('hex'),
        namespace: 'channels',
        name: 'lane-slack-a',
      },
      B: {
        token: `xoxb-fake-b-${crypto.randomBytes(8).toString('hex')}`,
        signingSecret: crypto.randomBytes(16).toString('hex'),
        namespace: 'channels',
        name: 'lane-slack-b',
      },
    },
  })
}

function allDeliveries() {
  return fixture.scenarios.flatMap(scenario => scenario.deliveries)
}

test('the signature is v0= HMAC-SHA256 of v0:<timestamp>:<raw body>', () => {
  const secret = crypto.randomBytes(16).toString('hex')
  const body = Buffer.from('{"type":"event_callback"}')
  const expected = crypto
    .createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from('v0:1700000000:'), body]))
    .digest('hex')
  assert.equal(server.signSlackRequest(secret, '1700000000', body), `v0=${expected}`)
  assert.notEqual(server.signSlackRequest(secret, '1700000001', body), `v0=${expected}`)
})

test('the target id decodes to the CommunicationChannel namespace and name', () => {
  const id = server.slackTargetId('channels', 'slack-support')
  assert.ok(id.startsWith('slack:'))
  const decoded = Buffer.from(id.slice('slack:'.length), 'base64url').toString('utf8')
  assert.deepEqual(JSON.parse(decoded), { namespace: 'channels', name: 'slack-support' })
  const url = server.webhookUrl(fakeAppsConfig(), 'A')
  assert.match(url, /\/webhooks\/slack\/slack%3A[A-Za-z0-9_-]+$/)
  assert.equal(
    decodeURIComponent(url.split('/webhooks/slack/')[1]),
    server.slackTargetId('channels', 'lane-slack-a')
  )
})

test('auth.test answers each app with its own user_id and one team_id', () => {
  const apps = fakeAppsConfig()
  const cases = [
    { token: apps.apps.A.token, app: 'A', userId: 'U0000000A', botId: 'B0000000A' },
    { token: apps.apps.B.token, app: 'B', userId: 'U0000000B', botId: 'B0000000B' },
  ]
  for (const row of cases) {
    const answer = server.authTestAnswer(fixture, apps, row.token)
    assert.equal(answer.app, row.app)
    assert.equal(answer.body.ok, true)
    assert.equal(answer.body.user_id, row.userId)
    assert.equal(answer.body.bot_id, row.botId)
    assert.equal(answer.body.team_id, 'T00000001')
  }
  assert.equal(cases.length, 2)
  for (const token of [null, '', 'xoxb-fake-unknown-token']) {
    const answer = server.authTestAnswer(fixture, apps, token)
    assert.deepEqual(answer, { app: null, body: { ok: false, error: 'invalid_auth' } })
  }
})

test('the token is read from a bearer header, a form body or a JSON body', () => {
  const token = 'xoxb-fake-test-token'
  const cases = [
    [{ authorization: `Bearer ${token}` }, ''],
    [{ 'content-type': 'application/x-www-form-urlencoded' }, `token=${token}`],
    [{ 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ token })],
  ]
  for (const [headers, body] of cases) {
    assert.equal(server.tokenFromRequest(headers, Buffer.from(body)), token)
  }
  assert.equal(cases.length, 3)
  assert.equal(server.tokenFromRequest({}, Buffer.from('')), null)
})

test('the apps config refuses a missing field and a shared token', () => {
  const apps = fakeAppsConfig()
  assert.throws(
    () => server.validateAppsConfig({ ...apps, readerOrigin: '' }),
    /no readerOrigin/
  )
  const missing = structuredClone(apps)
  delete missing.apps.B.signingSecret
  assert.throws(() => server.validateAppsConfig(missing), /app B has no signingSecret/)
  const shared = structuredClone(apps)
  shared.apps.B.token = shared.apps.A.token
  assert.throws(() => server.validateAppsConfig(shared), /same token/)
})

// The fake provider over HTTP, as control-api calls it. `serve` listens on
// a free port; requests carry the bot token as a bearer header. auth.test is
// POST and users.info is GET with `?user=`, as control-api's `callSlack` sends
// them; the form-body case is the POST form Slack also accepts.
const EMAIL_SCOPE = 'users:read.email'
const HUMAN = fixture.workspace.humanUserId
const HUMAN_EMAIL = fixture.workspace.users[HUMAN].email

async function withFakeProvider(fixtureForRun, run) {
  const apps = fakeAppsConfig()
  const listener = server.serve(fixtureForRun, apps, 0, RUN_EPOCH)
  await new Promise((resolve, reject) => {
    listener.once('listening', resolve)
    listener.once('error', reject)
  })
  const root = `http://localhost:${listener.address().port}/api`
  try {
    await run({ apps, root })
  } finally {
    await new Promise(resolve => listener.close(resolve))
  }
}

async function slackCall(root, method, token, { query = '', form = null } = {}) {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  const init = { method: method === 'auth.test' ? 'POST' : 'GET', headers }
  if (form) {
    init.method = 'POST'
    init.body = new URLSearchParams(form).toString()
    headers['content-type'] = 'application/x-www-form-urlencoded'
  }
  const response = await fetch(`${root}/${method}${query}`, init)
  return { status: response.status, scopes: response.headers.get('x-oauth-scopes'), body: await response.json() }
}

test('the fixture links the human by an email and grants both apps users:read.email', () => {
  assert.equal(HUMAN_EMAIL, 'admin@evenfire.local')
  for (const key of ['A', 'B']) assert.ok(fixture.apps[key].scopes.includes(EMAIL_SCOPE), key)
})

test('auth.test carries each app scopes in x-oauth-scopes', async () => {
  await withFakeProvider(fixture, async ({ apps, root }) => {
    for (const key of ['A', 'B']) {
      const answer = await slackCall(root, 'auth.test', apps.apps[key].token)
      assert.equal(answer.status, 200)
      assert.equal(answer.body.ok, true)
      assert.equal(answer.body.user_id, fixture.apps[key].botUserId)
      assert.equal(answer.scopes, fixture.apps[key].scopes.join(','))
      assert.ok(answer.scopes.split(',').includes(EMAIL_SCOPE))
    }
    const refused = await slackCall(root, 'auth.test', 'xoxb-fake-unknown-token')
    assert.deepEqual(refused.body, { ok: false, error: 'invalid_auth' })
    assert.equal(refused.scopes, null)
  })
})

test('users.info answers the human email and team_id, by query or form body', async () => {
  await withFakeProvider(fixture, async ({ apps, root }) => {
    const token = apps.apps.A.token
    const answers = [
      await slackCall(root, 'users.info', token, { query: `?user=${HUMAN}` }),
      await slackCall(root, 'users.info', token, { form: { user: HUMAN } }),
      await slackCall(root, 'users.info', apps.apps.B.token, { query: `?user=${HUMAN}` }),
    ]
    for (const answer of answers) {
      assert.equal(answer.status, 200)
      assert.equal(answer.body.ok, true)
      assert.equal(answer.body.user.id, HUMAN)
      assert.equal(answer.body.user.team_id, fixture.workspace.teamId)
      assert.equal(answer.body.user.profile.email, HUMAN_EMAIL)
      assert.ok(answer.scopes.split(',').includes(EMAIL_SCOPE))
    }
    const bot = await slackCall(root, 'users.info', token, { query: `?user=${fixture.apps.B.botUserId}` })
    assert.equal(bot.body.ok, true)
    assert.equal(bot.body.user.is_bot, true)
    assert.equal(bot.body.user.team_id, fixture.workspace.teamId)
    assert.equal('email' in bot.body.user.profile, false)
    const unknown = await slackCall(root, 'users.info', token, { query: '?user=U0000000Z' })
    assert.deepEqual(unknown.body, { ok: false, error: 'user_not_found' })
    const noUser = await slackCall(root, 'users.info', token)
    assert.deepEqual(noUser.body, { ok: false, error: 'user_not_found' })
    const refused = await slackCall(root, 'users.info', 'xoxb-fake-unknown-token', { query: `?user=${HUMAN}` })
    assert.deepEqual(refused.body, { ok: false, error: 'invalid_auth' })
  })
})

test('an app without users:read.email gets no email and no such scope, as Slack answers', async () => {
  const narrowed = structuredClone(fixture)
  narrowed.apps.A.scopes = narrowed.apps.A.scopes.filter(scope => scope !== EMAIL_SCOPE)
  await withFakeProvider(narrowed, async ({ apps, root }) => {
    const auth = await slackCall(root, 'auth.test', apps.apps.A.token)
    assert.equal(auth.body.ok, true)
    assert.equal(auth.scopes.split(',').includes(EMAIL_SCOPE), false)
    assert.ok(auth.scopes.split(',').includes('users:read'))
    const info = await slackCall(root, 'users.info', apps.apps.A.token, { query: `?user=${HUMAN}` })
    // Witness: the user was found and answered, only the email is withheld.
    assert.equal(info.body.ok, true)
    assert.equal(info.body.user.team_id, fixture.workspace.teamId)
    assert.equal('email' in info.body.user.profile, false)
    const other = await slackCall(root, 'users.info', apps.apps.B.token, { query: `?user=${HUMAN}` })
    assert.equal(other.body.user.profile.email, HUMAN_EMAIL)
  })
})

test('the shift tags ids with the run and keeps shared ids shared', () => {
  const deliveries = allDeliveries()
  assert.ok(deliveries.length > 0)
  const hex = RUN_EPOCH.toString(16)
  const byFixtureId = new Map()
  const channels = ['C00000001', ...CONTEXT_CHANNELS]
  for (const delivery of deliveries) {
    const shifted = server.shiftEnvelope(delivery.payload, fixture.fixtureEpochSeconds, RUN_EPOCH)
    const id = server.slackProviderEventId(shifted)
    const event = shifted.event
    assert.ok(channels.includes(event.channel), event.channel)
    assert.ok(id.startsWith(`slack:T00000001:${event.channel}:`), id)
    for (const ts of [event.ts, event.event_ts].filter(Boolean)) {
      const seconds = Number(ts.split('.')[0])
      assert.ok(seconds < RUN_EPOCH && seconds > RUN_EPOCH - 3600, ts)
    }
    if (event.client_msg_id) assert.ok(event.client_msg_id.startsWith(hex))
    assert.ok(shifted.event_id.startsWith(`Ev${hex.toUpperCase()}`))
    const fixtureId = server.slackProviderEventId(delivery.payload)
    const seen = byFixtureId.get(fixtureId)
    if (seen) assert.equal(id, seen)
    byFixtureId.set(fixtureId, id)
    assert.notEqual(
      id,
      server.slackProviderEventId(
        server.shiftEnvelope(delivery.payload, fixture.fixtureEpochSeconds, RUN_EPOCH + 1)
      )
    )
  }
  assert.ok(byFixtureId.size > 0 && byFixtureId.size < deliveries.length)
  // The fixture is not modified by the shift.
  assert.equal(deliveries[0].payload.event.ts, '1700000010.000001')
})

test('the reader answer maps to handoff, ignored, the known 400 or unexpected', () => {
  const cases = [
    [200, { ok: true }, 'handoff'],
    [200, { ok: true, ignored: true }, 'ignored'],
    [400, { error: 'invalid_decision_payload' }, 'rejected'],
    [400, { error: 'slack_target_required' }, 'unexpected'],
    [401, { error: 'invalid_provider_signature' }, 'unexpected'],
    [403, { error: 'slack_workspace_mismatch' }, 'unexpected'],
    [200, { unparsedResponse: 'x', parseError: 'SyntaxError' }, 'unexpected'],
  ]
  for (const [status, body, verdict] of cases) {
    assert.equal(server.readerVerdict(status, body), verdict, `${status} ${JSON.stringify(body)}`)
  }
  assert.equal(cases.length, 7)
})

test('replay posts every delivery in order, signed for the receiving app', async () => {
  const apps = fakeAppsConfig()
  const posted = []
  const post = async (url, secret, rawBody) => {
    posted.push({ url, secret, rawBody })
    return { status: 200, body: { ok: true, ignored: true } }
  }
  const result = await server.replay(fixture, apps, RUN_EPOCH, post)
  const deliveries = allDeliveries()
  assert.ok(deliveries.length > 0)
  assert.equal(posted.length, deliveries.length)
  assert.equal(result.deliveries.length, deliveries.length)
  assert.equal(result.scenarios.length, fixture.scenarios.length)
  deliveries.forEach((delivery, i) => {
    const app = apps.apps[delivery.app]
    assert.equal(posted[i].secret, app.signingSecret)
    assert.equal(posted[i].url, server.webhookUrl(apps, delivery.app))
    const body = JSON.parse(posted[i].rawBody.toString('utf8'))
    assert.equal(body.api_app_id, fixture.apps[delivery.app].appId)
    assert.equal(result.deliveries[i].providerEventId, server.slackProviderEventId(body))
    assert.equal(result.deliveries[i].verdict, 'ignored')
  })
})

test('a transport error is recorded as an unexpected verdict, not thrown', async () => {
  const post = async () => {
    throw new Error('connect refused')
  }
  const result = await server.replay(fixture, fakeAppsConfig(), RUN_EPOCH, post)
  assert.ok(result.deliveries.length > 0)
  for (const delivery of result.deliveries) {
    assert.equal(delivery.status, 0)
    assert.equal(delivery.verdict, 'unexpected')
    assert.equal(delivery.error, 'connect refused')
  }
})

test('the fixture carries only generic Slack ids', () => {
  const allowed = new Set([
    'T00000001',
    'C00000001',
    'U00000001',
    'U00000002',
    'A0000000A',
    'A0000000B',
    'U0000000A',
    'U0000000B',
    'B0000000A',
    'B0000000B',
    // The second team of the Slack Connect sender and the context channels.
    'T00000002',
    ...CONTEXT_CHANNELS,
  ])
  const payloads = [...allDeliveries().map(delivery => delivery.payload), fixture.admission.payload]
  const contexts = payloads.map(payload => {
    const raw = payload.event_context.slice(2)
    return Buffer.from(raw, 'base64url').toString('utf8')
  })
  const text = [JSON.stringify(fixture), ...contexts].join('\n')
  const ids = text.match(/\b[TCUAB][A-Z0-9]{8,10}\b/g) || []
  assert.ok(ids.length > 0)
  for (const id of ids) assert.ok(allowed.has(id), `non-generic id ${id}`)
  const sources = new Set(allDeliveries().map(delivery => delivery.source))
  assert.deepEqual([...sources].sort(), ['capture', 'synthetic'])
})

const laneObjects = require(path.join(laneDir, 'lane-objects.cjs'))
const ACCESS_USER_ID = '00000000-0000-4000-8000-000000000001'

test('the lane objects give the fake provider and each channel the same per-run credentials', () => {
  const list = laneObjects.buildLaneObjects(fixture, {
    namespace: 'channels',
    hostRef: 'chatllm',
    readerOrigin: 'http://reader.example.test:8098',
    accessUserId: ACCESS_USER_ID,
  })
  assert.equal(list.kind, 'List')
  assert.equal(list.items.length, 1 + 2 * laneObjects.APPS.length)
  const appsSecret = list.items.find(item => item.metadata.name === 'fake-slack-provider-apps')
  const apps = server.validateAppsConfig(JSON.parse(appsSecret.stringData['apps.json']))
  assert.equal(laneObjects.APPS.length, 2)
  for (const { key, channel } of laneObjects.APPS) {
    const secret = list.items.find(
      item => item.kind === 'Secret' && item.metadata.name === laneObjects.credentialsSecretName(channel)
    )
    assert.equal(secret.stringData['slack-bot-token'], apps.apps[key].token)
    assert.equal(secret.stringData['slack-signing-secret'], apps.apps[key].signingSecret)
    assert.ok(apps.apps[key].token.startsWith(`xoxb-fake-${key.toLowerCase()}-`))
    const cc = list.items.find(item => item.kind === 'CommunicationChannel' && item.metadata.name === channel)
    assert.equal(apps.apps[key].name, channel)
    assert.equal(cc.spec.hostRef, 'chatllm')
    assert.deepEqual(cc.spec.access, { users: [ACCESS_USER_ID] })
    assert.equal(cc.spec.credentialsSecretRef.name, secret.metadata.name)
    assert.equal(cc.spec.slackSettings.replyOnlyWhenMentioned, true)
    assert.equal(cc.spec.slackSettings.workspaceId, 'T00000001')
    // The workspace channel, then each context-read channel, all for the one
    // linked person: channel-reader reads a mention only on a listed channel.
    assert.deepEqual(
      cc.spec.slack,
      ['C00000001', ...CONTEXT_CHANNELS].map(channelId => ({
        channelId,
        workspaceId: 'T00000001',
        userIds: ['U00000001'],
      }))
    )
    // Only app A reads the allowlisted external bot's messages (M1).
    assert.deepEqual(
      cc.spec.slackSettings.readableExternalBots,
      key === 'A' ? fixture.context.readableExternalBots : undefined
    )
    // auth.test resolves the token this channel will hold to its own bot.
    assert.equal(server.authTestAnswer(fixture, apps, secret.stringData['slack-bot-token']).app, key)
  }
  const other = laneObjects.buildLaneObjects(fixture, {
    namespace: 'channels',
    hostRef: 'chatllm',
    readerOrigin: 'http://reader.example.test:8098',
    accessUserId: ACCESS_USER_ID,
  })
  assert.notEqual(
    JSON.parse(other.items[0].stringData['apps.json']).apps.A.token,
    apps.apps.A.token
  )
  assert.throws(
    () => laneObjects.buildLaneObjects(fixture, { namespace: 'channels', hostRef: '', readerOrigin: 'x' }),
    /hostRef is required/
  )
  assert.throws(
    () =>
      laneObjects.buildLaneObjects(fixture, {
        namespace: 'channels',
        hostRef: 'chatllm',
        readerOrigin: 'http://reader.example.test:8098',
      }),
    /accessUserId is required/
  )
})

// The lane creates the Secrets before the fake pod and the channels last, with
// two runs of lane-objects.cjs. The credentials are generated per run, so the
// channels phase must not need them.
test('lane-objects.cjs prints the Secrets and the channels as two phases', () => {
  const run = (...phase) =>
    spawnSync(
      process.execPath,
      [path.join(laneDir, 'lane-objects.cjs'), path.join(laneDir, 'envelopes.json'), 'channels', 'chatllm', 'http://reader.example.test:8098', ACCESS_USER_ID, ...phase],
      { encoding: 'utf8' }
    )
  const secretsRun = run('secrets')
  assert.equal(secretsRun.status, 0, secretsRun.stderr)
  const secrets = JSON.parse(secretsRun.stdout)
  assert.equal(secrets.kind, 'List')
  assert.deepEqual(secrets.items.map(item => item.kind), ['Secret', 'Secret', 'Secret'])
  const channelsRun = run('channels')
  assert.equal(channelsRun.status, 0, channelsRun.stderr)
  const channels = JSON.parse(channelsRun.stdout)
  assert.equal(channels.kind, 'List')
  assert.deepEqual(channels.items.map(item => item.kind), ['CommunicationChannel', 'CommunicationChannel'])
  assert.equal(channelsRun.stdout.includes('xoxb-'), false, 'the channels phase prints no token')
  const secretNames = secrets.items.map(item => item.metadata.name)
  for (const channel of channels.items) {
    assert.ok(secretNames.includes(channel.spec.credentialsSecretRef.name), channel.metadata.name)
    assert.deepEqual(channel.spec.access, { users: [ACCESS_USER_ID] }, channel.metadata.name)
  }
  for (const phase of [[], ['both']]) {
    const refused = run(...phase)
    assert.equal(refused.status, 1, `phase '${phase}' is refused`)
    assert.equal(refused.stdout, '')
    assert.match(refused.stderr, /<secrets\|channels>/)
  }
})

const preload = require(path.join(laneDir, 'reader-preload.cjs'))
const redirectSource = fs.readFileSync(path.join(laneDir, 'slack-api-redirect.mjs'), 'utf8')

// startFake: the fake provider as the pod runs it (`node server.cjs serve`), on
// a free port of this host. Its stdout is the log `kubectl logs` would print.
async function startFake(t, apps) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-slack-'))
  const appsPath = path.join(dir, 'apps.json')
  fs.writeFileSync(appsPath, JSON.stringify(apps), { mode: 0o600 })
  // run.json as the lane writes it into the fake's ConfigMap.
  const runPath = path.join(dir, 'run.json')
  fs.writeFileSync(runPath, `${JSON.stringify({ runEpoch: RUN_EPOCH })}\n`)
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address()
      probe.close(() => resolve(free))
    })
  })
  const child = spawn(process.execPath, [path.join(laneDir, 'server.cjs'), 'serve'], {
    env: {
      PATH: process.env.PATH,
      FIXTURE_PATH: path.join(laneDir, 'envelopes.json'),
      APPS_PATH: appsPath,
      RUN_PATH: runPath,
      PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => (log += chunk))
  const exited = new Promise(resolve => child.on('exit', resolve))
  t.after(async () => {
    child.kill('SIGKILL')
    await exited
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const origin = `http://127.0.0.1:${port}`
  for (let waited = 0; ; waited += 50) {
    const answered = await fetch(`${origin}/healthz`).then(
      response => response.status,
      () => null
    )
    if (answered !== null) break
    assert.ok(waited < 10_000 && child.exitCode === null, `the fake provider did not start\n${log}`)
    await sleep(50)
  }
  return { origin, log: () => log }
}

// runWithPreload: a Node process that loads the rendered module through
// NODE_OPTIONS, as channel-reader's pod does, and resolves packages from
// channel-reader. It prints one JSON document.
async function runWithPreload(origin, script, options = {}) {
  return JSON.parse((await runWithPreloadRaw(origin, script, options)).out)
}

// The same process, returning its stdout and stderr as text: the lane witness
// lines go to stdout, as channel-reader's console output goes to its pod log.
async function runWithPreloadRaw(origin, script, { token = '', before = '' } = {}) {
  const imports = before ? `--import=data:text/javascript;base64,${Buffer.from(before).toString('base64')} ` : ''
  const child = spawn(process.execPath, ['-e', script], {
    cwd: path.resolve(here, '../../channel-reader'),
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_OPTIONS: `${imports}${preload.buildNodeOptions(redirectSource, origin)}`,
      FAKE_APP_TOKEN: token,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  })
  let out = ''
  let err = ''
  child.stdout.on('data', chunk => (out += chunk))
  child.stderr.on('data', chunk => (err += chunk))
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  assert.equal(code, 0, `the child failed\n${out}\n${err}`)
  return { out, err }
}

test("channel-reader's Slack SDK reaches the fake provider through the preload", async t => {
  const apps = fakeAppsConfig()
  const fake = await startFake(t, apps)
  const result = await runWithPreload(
    fake.origin,
    `(async () => {
      const { WebClient } = require('@slack/web-api')
      const client = new WebClient(process.env.FAKE_APP_TOKEN, { retryConfig: { retries: 0 } })
      const auth = await client.auth.test()
      const posted = await client.chat.postMessage({ channel: 'C00000009', text: 'working' })
      const updated = await client.chat.update({ channel: posted.channel, ts: posted.ts, text: 'done' })
      const notice = await client.chat.postEphemeral({ channel: posted.channel, user: 'U00000002', text: 'no' })
      console.log(JSON.stringify({ auth, posted, updated, notice }))
    })().catch(error => { console.error(error); process.exit(1) })`,
    { token: apps.apps.A.token }
  )
  assert.equal(result.auth.user, fixture.apps.A.userName)
  assert.equal(result.auth.user_id, fixture.apps.A.botUserId)
  assert.equal(result.posted.ok, true)
  assert.equal(result.posted.channel, 'C00000009')
  assert.match(result.posted.ts, /^\d{10}\.\d{6}$/)
  assert.equal(result.updated.ok, true)
  assert.equal(result.updated.ts, result.posted.ts)
  // Slack answers chat.postEphemeral with message_ts and no ts.
  assert.equal(result.notice.ok, true)
  assert.match(result.notice.message_ts, /^\d{10}\.\d{6}$/)
  // The chat lines name the channel and, for a post, the reply class of its
  // text ('other': not a context-read failure reply), never the text.
  const expectedLines = [
    { event: 'auth.test', app: 'A', ok: true },
    { event: 'chat.postMessage', app: 'A', ok: true, channel: 'C00000009', replyClass: 'other' },
    { event: 'chat.update', app: 'A', ok: true, channel: 'C00000009' },
  ]
  for (const line of expectedLines) {
    assert.ok(fake.log().includes(`${JSON.stringify(line)}\n`), `${line.event}\n${fake.log()}`)
  }
  assert.equal(fake.log().includes('working'), false, 'no log line holds a message text')
  assert.equal(evaluator.countNotices('U00000002', fake.log()), 1, fake.log())
  assert.equal(evaluator.countNotices('U00000001', fake.log()), 0)
})

test('the preload redirects requests for exactly slack.com and no other', async t => {
  const apps = fakeAppsConfig()
  const fake = await startFake(t, apps)
  const result = await runWithPreload(
    fake.origin,
    `const https = require('node:https')
    const body = new URLSearchParams({ token: process.env.FAKE_APP_TOKEN }).toString()
    const headers = { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) }
    const other = [
      [{ hostname: 'files.slack.com', path: '/api/auth.test' }],
      [{ host: 'api.slack.com', path: '/api/auth.test' }],
      [{ hostname: 'slack.com.example', path: '/api/auth.test' }],
      [new URL('https://slack.com/api/auth.test'), { method: 'POST' }],
    ]
    const returned = other.map(args => https.request(...args))
    const same = globalThis.recorded.every((args, i) => args.length === other[i].length && args.every((arg, j) => arg === other[i][j]))
    https.request({ hostname: 'slack.com', port: 443, method: 'POST', path: '/api/auth.test', headers }, res => {
      let text = ''
      res.on('data', chunk => (text += chunk))
      res.on('end', () => console.log(JSON.stringify({ returned, same, recorded: globalThis.recorded.length, answer: JSON.parse(text) })))
    }).end(body)`,
    {
      token: apps.apps.B.token,
      // Loaded before the redirect, so it stands where the real https.request is.
      before: `import https from 'node:https'
        globalThis.recorded = []
        https.request = (...args) => globalThis.recorded.push(args)`,
    }
  )
  assert.deepEqual(result.returned, [1, 2, 3, 4], 'the caller gets what the real https.request returned')
  assert.equal(result.recorded, 4)
  assert.equal(result.same, true, 'the arguments are passed on untouched')
  // Witness: the redirect was active in the same process.
  assert.equal(result.answer.user_id, fixture.apps.B.botUserId)
  assert.equal(fake.log().split('\n').filter(line => line.includes('"auth.test"')).length, 1, fake.log())
})

test('the fake provider answers the chat calls as Slack does and logs no token', async t => {
  const apps = fakeAppsConfig()
  const fake = await startFake(t, apps)
  const call = async (pathname, body, type = 'application/json; charset=utf-8') => {
    const response = await fetch(`${fake.origin}${pathname}`, { method: 'POST', headers: { 'content-type': type }, body })
    return { status: response.status, body: await response.json() }
  }
  const stranger = 'xoxb-fake-stranger-0000'
  const invalid = { status: 200, body: { ok: false, error: 'invalid_auth' } }
  assert.deepEqual(await call('/api/chat.postMessage', JSON.stringify({ token: stranger, channel: 'C1' })), invalid)
  assert.deepEqual(await call('/api/chat.postMessage', '{'), invalid)
  assert.deepEqual(await call('/api/users.list', JSON.stringify({ token: apps.apps.A.token })), {
    status: 200,
    body: { ok: false, error: 'unknown_method' },
  })
  assert.equal((await call('/other', '{}')).status, 404)
  // The next request after the malformed body is still answered, from a form too.
  const form = new URLSearchParams({ token: apps.apps.B.token, channel: 'C00000002' }).toString()
  const posted = await call('/api/chat.postMessage', form, 'application/x-www-form-urlencoded')
  assert.equal(posted.status, 200)
  assert.equal(posted.body.ok, true)
  assert.equal(posted.body.channel, 'C00000002')
  const again = await call('/api/chat.postMessage', form, 'application/x-www-form-urlencoded')
  assert.notEqual(again.body.ts, posted.body.ts, 'each message gets its own ts')
  const lines = fake.log().split('\n')
  const has = entry => lines.includes(JSON.stringify(entry))
  assert.ok(has({ event: 'chat.postMessage', app: null, ok: false }), fake.log())
  assert.ok(has({ event: 'chat.postMessage', error: 'SyntaxError' }), fake.log())
  assert.ok(has({ event: 'chat.postMessage', app: 'B', ok: true, channel: 'C00000002', replyClass: 'none' }), fake.log())
  assert.equal(lines.filter(line => line.includes('unknown_method')).length, 2, fake.log())
  for (const token of [stranger, apps.apps.A.token, apps.apps.B.token]) {
    assert.equal(fake.log().includes(token), false, 'no log line holds a token')
  }
})

test('the preload is rendered only from one placeholder and an http origin with a port', () => {
  const origin = 'http://fake-slack-provider.channels.svc.cluster.local:8080'
  const value = preload.buildNodeOptions(redirectSource, origin)
  assert.match(value, /^--import=data:text\/javascript;base64,[A-Za-z0-9+/]+=*$/)
  assert.throws(() => preload.buildNodeOptions('no placeholder', origin), /exactly once, found 0/)
  assert.throws(() => preload.buildNodeOptions(redirectSource + redirectSource, origin), /exactly once, found 2/)
  for (const bad of [origin.replace('http:', 'https:'), origin.replace(':8080', ''), `${origin}/api`]) {
    assert.throws(() => preload.buildNodeOptions(redirectSource, bad), /must be http:\/\/<host>:<port>/, bad)
  }
})

test('S52: the manifests open both ends of the channel-reader to fake hop, for the lane Host only', () => {
  const yaml = createRequire(path.resolve(here, '../../control-api/package.json'))('yaml')
  const documents = yaml.parseAllDocuments(fs.readFileSync(path.join(laneDir, 'manifests.yaml'), 'utf8'))
  const policies = documents.map(document => document.toJS()).filter(object => object.kind === 'NetworkPolicy')
  assert.equal(policies.length, 6)
  const policy = name => policies.find(object => object.metadata.name === name)
  const reader = { matchLabels: { app: 'channel-reader', 'clerum.io/host': 'chatllm' } }
  const fake = { matchLabels: { app: 'fake-slack-provider' } }
  const ports = [{ port: 8080, protocol: 'TCP' }]
  const egress = policy('allow-channel-reader-to-fake-slack-provider-egress')
  assert.equal(egress.metadata.namespace, 'channels')
  assert.deepEqual(egress.spec, {
    podSelector: reader,
    policyTypes: ['Egress'],
    egress: [{ to: [{ podSelector: fake }], ports }],
  })
  const ingress = policy('allow-fake-slack-provider-ingress-from-channel-reader')
  assert.equal(ingress.metadata.namespace, 'channels')
  assert.deepEqual(ingress.spec, {
    podSelector: fake,
    policyTypes: ['Ingress'],
    ingress: [{ from: [{ podSelector: reader }], ports }],
  })
})

const evaluator = require(path.join(laneDir, 'evaluate.cjs'))
const { greenRunEvidence } = require(path.join(here, 'fixtures/slack-lane-green-run.cjs'))

// Replays with a reader stand-in that answers each delivery as the fixture
// expects, and builds channel-reader's log lines for the expected hand-offs:
// `log` has one Provider Event line per distinct Key (the receiving channel's
// namespace/name and the provider event id), and `accepted` one
// `accepted:<Key>` duplicate line per further hand-off of a Key (a twin of a
// message channel-reader already accepted). `witness` holds the lane witness
// lines channel-reader logs for the context reads and `fake` the fake
// provider's log of a green run (fixtures/slack-lane-green-run.cjs). A test
// that expects red evaluates all of them, so it is red only for the reason it
// injects.
async function headRun() {
  const answers = { handoff: { ok: true }, ignored: { ok: true, ignored: true } }
  let i = 0
  const deliveries = allDeliveries()
  const post = async () => ({ status: 200, body: answers[deliveries[i++].expect] })
  const apps = fakeAppsConfig()
  const results = await server.replay(fixture, apps, RUN_EPOCH, post)
  const log = []
  const accepted = []
  const keys = new Set()
  for (const delivery of results.deliveries.filter(d => d.expect === 'handoff')) {
    const { namespace, name } = apps.apps[delivery.app]
    const key = `${namespace}/${name}:${delivery.providerEventId}`
    if (keys.has(key)) {
      accepted.push(`[Main] Duplicate provider message ignored: accepted:${key}`)
    } else {
      keys.add(key)
      log.push(`[Main]   Provider Event: ${delivery.providerEventId}`)
    }
  }
  const { witness, fake } = greenRunEvidence(fixture, results, apps)
  return { results, log, accepted, witness, fake }
}

function scenarioId(results, name) {
  const ids = new Set(results.deliveries.filter(d => d.scenario === name).map(d => d.providerEventId))
  assert.equal(ids.size, 1, name)
  return [...ids][0]
}

const SCENARIO_1 = 'a mention of bot A reaches both apps, B first'
const SCENARIO_BARE_APPROVE = 'a bare /approve reaches both apps'
const M1 = 'M1 a channel mention reads mixed senders'
const M2 = 'M2 a thread mention reads the thread'
const M3 = 'M3 a channel of 55 unknown senders looks up the newest 50'
const M4 = 'M4 a history read refused with missing_scope fails closed'
const M5 = 'M5 a reply without a mention in a followed thread reads the thread'
const M6 = 'M6 a refused thread read asks for the message again, not for a mention'
const MENTION_SCENARIOS = [SCENARIO_1, 'a human mention leads, then a mention of bot A', 'a message that mentions both bots']

const fixtureScenario = name => fixture.scenarios.find(scenario => scenario.name === name)
const passLine = scenario =>
  `SCENARIO PASS: ${scenario.name} (${scenario.expectProviderEvents} Provider Event line(s), ` +
  `${scenario.expectAcceptDuplicates} accepted: Duplicate line(s)` +
  `${scenario.expectForwards === undefined ? '' : `, ${scenario.expectForwards} forward(s)`})`
const redLines = verdict => verdict.lines.filter(line => line.startsWith('SCENARIO FAIL'))

// Evaluates a head run after `edit` changed its lines: edit({ log, accepted,
// witness, fake }) gets each list as an array of lines and returns them.
async function evaluateEdited(edit = lines => lines) {
  const run = await headRun()
  const lines = edit({
    log: run.log,
    accepted: run.accepted,
    witness: run.witness,
    fake: run.fake.split('\n').filter(Boolean),
  })
  const text = [...lines.log, ...lines.accepted, ...lines.witness].join('\n')
  return { run, verdict: evaluator.evaluate(run.results, text, `${lines.fake.join('\n')}\n`) }
}

const witnessRecord = line => JSON.parse(line.slice('[lane-witness] '.length))
const witnessLine = record => `[lane-witness] ${JSON.stringify(record)}`

test('a run that matches every expectation is green', async () => {
  const { results, log, accepted, witness, fake } = await headRun()
  const expected = fixture.scenarios.reduce((sum, s) => sum + s.expectProviderEvents, 0)
  assert.ok(expected > 0)
  assert.equal(log.length, expected)
  const expectedAccepted = fixture.scenarios.reduce((sum, s) => sum + s.expectAcceptDuplicates, 0)
  assert.ok(expectedAccepted > 0)
  assert.equal(accepted.length, expectedAccepted)
  const otherRun = [
    '[Main]   Provider Event: slack:T00000001:C00000001:not-this-run',
    '[Main] Duplicate provider message ignored: provider:channels/lane-slack-a:slack:T00000001:C00000001:not-this-run',
  ]
  const text = [...otherRun, ...log, ...accepted, ...witness].join('\n')
  const verdict = evaluator.evaluate(results, text, fake)
  assert.equal(verdict.exitCode, 0, verdict.lines.join('\n'))
  const passes = verdict.lines.filter(line => line.startsWith('SCENARIO PASS'))
  assert.equal(passes.length, fixture.scenarios.length)
  assert.equal(fixture.scenarios.length, 13)
  assert.ok(verdict.lines.includes('scenarios: 13 passed, 0 failed'), verdict.lines.join('\n'))
  assert.ok(verdict.lines.some(line => /^CHECK PASS: every users\.info \(POST\) lookup is an expected account check \(59 ids\) or a listed name lookup \(4 ids\)$/.test(line)))
  assert.equal(evaluator.countProviderEvents(results, text), expected)
  assert.throws(() => evaluator.evaluate(results, text), /the fake provider log is required/)
})

test('a shared dedupe key that drops one bot is a red scenario', async () => {
  const { results, log, accepted, witness, fake } = await headRun()
  const bare = results.deliveries.filter(d => d.scenario === 'a bare /approve reaches both apps')
  assert.equal(bare.length, 2)
  bare[1].verdict = 'ignored'
  const dropped = `[Main]   Provider Event: ${bare[1].providerEventId}`
  const withoutOne = [...log]
  withoutOne.splice(withoutOne.lastIndexOf(dropped), 1)
  const verdict = evaluator.evaluate(results, [...withoutOne, ...accepted, ...witness].join('\n'), fake)
  assert.equal(verdict.exitCode, 1)
  const red = redLines(verdict)
  assert.equal(red.length, 1)
  assert.match(red[0], /bare \/approve.*expected handoff, reader answered ignored.*saw 1/)
})

test('a provider: Duplicate line for a run id is red, in both key forms', async () => {
  for (const prefix of ['provider:', 'provider:channels/lane-slack-a:']) {
    const { results, log, accepted, witness, fake } = await headRun()
    const id = scenarioId(results, SCENARIO_1)
    const line = `[Main] Duplicate provider message ignored: ${prefix}${id}`
    // One more line, next to the expected accepted: lines.
    const added = evaluator.evaluate(results, [...log, ...accepted, ...witness, line].join('\n'), fake)
    assert.equal(added.exitCode, 1, prefix)
    assert.ok(added.lines.some(l => /^Provider Event lines for this run: [1-9]/.test(l)))
    assert.deepEqual(redLines(added), [
      `SCENARIO FAIL: ${SCENARIO_1}: expected no provider: Duplicate provider message line, saw 1`,
    ])
    // The same line in place of the scenario's accepted: line: the duplicate
    // count stays the same, the prefix is what makes it red.
    const own = accepted.filter(l => l.endsWith(`:${id}`))
    assert.equal(own.length, 1)
    const swapped = accepted.filter(l => l !== own[0])
    const replaced = evaluator.evaluate(results, [...log, ...swapped, ...witness, line].join('\n'), fake)
    assert.equal(replaced.exitCode, 1, prefix)
    assert.deepEqual(redLines(replaced), [
      `SCENARIO FAIL: ${SCENARIO_1}: expected 1 accepted: Duplicate provider message line(s), saw 0; ` +
        'expected no provider: Duplicate provider message line, saw 1',
    ])
  }
})

test('accepted: Duplicate lines are green at the expected count, red with one more', async () => {
  const { results, log, accepted, witness, fake } = await headRun()
  const exact = evaluator.evaluate(results, [...log, ...accepted, ...witness].join('\n'), fake)
  assert.equal(exact.exitCode, 0, exact.lines.join('\n'))
  // Every scenario's PASS line, the forward count of the context scenarios
  // included.
  for (const scenario of fixture.scenarios) {
    assert.ok(exact.lines.includes(passLine(scenario)), `${scenario.name}\n${exact.lines.join('\n')}`)
  }
  assert.ok(fixture.scenarios.filter(s => s.expectAcceptDuplicates > 0).length > 0)
  // One more accepted: line for a scenario that expects one, and for one that
  // expects none.
  const id1 = scenarioId(results, SCENARIO_1)
  const extra1 = accepted.find(l => l.endsWith(`:${id1}`))
  assert.ok(extra1)
  const red1 = evaluator.evaluate(results, [...log, ...accepted, extra1, ...witness].join('\n'), fake)
  assert.equal(red1.exitCode, 1)
  assert.deepEqual(redLines(red1), [
    `SCENARIO FAIL: ${SCENARIO_1}: expected 1 accepted: Duplicate provider message line(s), saw 2`,
  ])
  const id2 = scenarioId(results, SCENARIO_BARE_APPROVE)
  const extra2 = `[Main] Duplicate provider message ignored: accepted:channels/lane-slack-a:${id2}`
  const red2 = evaluator.evaluate(results, [...log, ...accepted, extra2, ...witness].join('\n'), fake)
  assert.equal(red2.exitCode, 1)
  assert.deepEqual(redLines(red2), [
    `SCENARIO FAIL: ${SCENARIO_BARE_APPROVE}: expected 0 accepted: Duplicate provider message line(s), saw 1`,
  ])
})

test('the known 400 is a red scenario, any other error status is a harness failure', async () => {
  const { results, log, accepted, witness, fake } = await headRun()
  const text = [...log, ...accepted, ...witness].join('\n')
  const edit = results.deliveries.find(d => d.scenario === 'an edit reaches both apps')
  Object.assign(edit, { status: 400, body: { error: 'invalid_decision_payload' }, verdict: 'rejected' })
  const red = evaluator.evaluate(results, text, fake)
  assert.equal(red.exitCode, 1)
  const failed = redLines(red)
  assert.equal(failed.length, 1)
  assert.match(failed[0], /^SCENARIO FAIL: an edit reaches both apps: #\d app [AB]: expected ignored, reader answered rejected \(400\)$/)
  Object.assign(edit, { status: 401, body: { error: 'invalid_provider_signature' }, verdict: 'unexpected' })
  const harness = evaluator.evaluate(results, text, fake)
  assert.equal(harness.exitCode, 2)
  assert.ok(harness.lines.some(line => /HARNESS FAIL: .*status 401/.test(line)))
})

test('zero Provider Event lines is a harness failure, not a red scenario', async () => {
  const { results, fake } = await headRun()
  const verdict = evaluator.evaluate(results, '[Main] Channel-reader handoff server listening on 8099\n', fake)
  assert.equal(verdict.exitCode, 2)
  assert.ok(verdict.lines.some(line => /no Provider Event line/.test(line)))
  assert.equal(verdict.lines.some(line => line.startsWith('SCENARIO')), false)
})

// ---------------------------------------------------------------------------
// The access checks: the second person's messages, the reading of channel-reader's
// answer to one of them, and the admin API calls.
// ---------------------------------------------------------------------------

test('the second person is not the first one, and each message is a new event for app A', async () => {
  const { userId, payload } = fixture.admission
  assert.notEqual(userId, HUMAN)
  assert.notEqual(fixture.workspace.users[userId].email, HUMAN_EMAIL)
  const apps = fakeAppsConfig()
  const scenarioIds = (await headRun()).results.deliveries.map(delivery => delivery.providerEventId)
  const ids = []
  for (const number of [1, 2, 3, 4]) {
    let posted
    const post = async (url, secret, rawBody) => {
      posted = { url, secret, body: JSON.parse(rawBody.toString('utf8')) }
      return { status: 200, body: { ok: true } }
    }
    const record = await server.sendAdmissionMessage(fixture, apps, RUN_EPOCH, number, post)
    assert.equal(posted.url, server.webhookUrl(apps, 'A'))
    assert.equal(posted.secret, apps.apps.A.signingSecret)
    assert.equal(posted.body.event.user, userId)
    assert.equal(posted.body.event.text, payload.event.text)
    assert.equal(posted.body.event.ts, posted.body.event.event_ts)
    assert.ok(Number(posted.body.event.ts) < RUN_EPOCH)
    assert.equal(record.providerEventId, server.slackProviderEventId(posted.body))
    assert.equal(record.verdict, 'handoff')
    ids.push(record.providerEventId, posted.body.event_id, posted.body.event.ts)
  }
  assert.equal(new Set(ids).size, 12, 'every message has its own ids and time')
  assert.equal(ids.some(id => scenarioIds.includes(id)), false)
  await assert.rejects(server.sendAdmissionMessage(fixture, apps, RUN_EPOCH, 0), /message number/)
})

test('the outcome of a message is read only from the lines after its own Provider Event line', () => {
  const id = 'slack:T00000001:C00000001:own'
  const own = `[Main]   Provider Event: ${id}`
  const other = '[Main]   Provider Event: slack:T00000001:C00000001:other'
  const admitted = '[Main] Forwarding message to mcp-host...'
  const refused = '[Main] Ignoring unauthorized slack message from U00000002 in C00000001'
  // The line logCaughtError writes for it (channel-reader/src/safeLog.ts).
  const readFailed = JSON.stringify({ level: 'warn', msg: 'slack_context_read_failed', reason: 'slack_unavailable' })
  const noise = `[Main] Duplicate provider message ignored: accepted:channels/lane-slack-a:${id}`
  const cases = [
    [[own, noise, admitted], 'admitted'],
    [[own, noise, refused], 'refused'],
    [[other, admitted, own, refused], 'refused'],
    [[other, refused, own, admitted], 'admitted'],
    [[own, readFailed], 'read-failed'],
    [[other, readFailed, own, admitted], 'admitted'],
    [[own], 'none'],
    [[other, admitted], 'none'],
    [[admitted, own], 'none'],
    [[own, other, admitted], 'none'],
    [[noise, admitted], 'none'],
    [[own, '[Main] Ignoring unauthorized teams message from x in y'], 'none'],
    [[], 'none'],
  ]
  for (const [lines, outcome] of cases) {
    assert.equal(evaluator.admissionOutcome({ providerEventId: id }, lines.join('\n')), outcome, lines.join(' | '))
  }
  assert.equal(cases.length, 13)
  assert.throws(() => evaluator.admissionOutcome({}, own), /no providerEventId/)
})

// runAdminOperation: the program the lane pipes into `node -` of the control-api
// pod, run the same way against `answer(request)`, an HTTP stand-in for
// control-api. Returns the requests, the output and the status.
async function runAdminOperation(operation, input, secret, answer) {
  const requests = []
  const api = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => (body += chunk))
    req.on('end', () => {
      const request = { method: req.method, path: req.url, headers: req.headers, body: body ? JSON.parse(body) : null }
      requests.push(request)
      const { status = 200, headers = {}, json } = answer(request)
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(JSON.stringify(json))
    })
  })
  await new Promise(resolve => api.listen(0, 'localhost', resolve))
  const args = [path.join(laneDir, 'admin-operations.cjs'), 'program', operation, String(api.address().port)]
  if (input) args.push(JSON.stringify(input))
  try {
    const program = spawnSync(process.execPath, args, { input: secret, encoding: 'utf8' })
    assert.equal(program.status, 0, program.stderr)
    const child = spawn(process.execPath, ['-'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => (stdout += chunk))
    child.stderr.on('data', chunk => (stderr += chunk))
    child.stdin.end(program.stdout)
    const status = await new Promise(resolve => child.on('close', resolve))
    return { requests, stdout, stderr, status }
  } finally {
    api.closeAllConnections()
    await new Promise(resolve => api.close(resolve))
  }
}

const SESSION = 'fixture-admin-session'
const MEMBER_ID = '00000000-0000-4000-8000-000000000002'
const callsOf = requests => requests.map(({ method, path: url }) => `${method} ${url.replace('/api/v1/admin', '')}`)

test('the admin login sends the credentials in the body and prints the session cookie', async () => {
  const secret = 'fixture-admin "password" \\ with $signs'
  const ok = await runAdminOperation('login', null, `admin\0${secret}`, () => ({
    headers: { 'set-cookie': `control_ui_admin_session=${SESSION}; Path=/; HttpOnly` },
    json: { me: {} },
  }))
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(ok.stdout, `${SESSION}\n`)
  assert.deepEqual(callsOf(ok.requests), ['POST /auth/login'])
  assert.deepEqual(ok.requests[0].body, { username: 'admin', password: secret })
  const refused = await runAdminOperation('login', null, `admin\0${secret}`, () => ({
    status: 401,
    json: { error: 'Unauthorized' },
  }))
  assert.equal(refused.status, 1)
  assert.equal(refused.stdout, '')
  assert.equal(refused.stderr, 'admin-operations: POST /api/v1/admin/auth/login: HTTP 401 Unauthorized\n')
})

// channelApi: a stand-in for the channel routes that stores what the PUT asks for,
// by the server's rules: `members` replaces the list, `workspace` keeps it.
function channelApi(access, { applied = true } = {}) {
  let spec = { hostRef: 'chatllm', access, slack: [{ channelId: 'C00000001' }], credentialsSecretRef: { name: 'x' } }
  return ({ method, body }) => {
    if (method === 'GET') return { json: { metadata: { name: 'lane-slack-a' }, spec } }
    const next = body.accessChange.access
    spec = { ...body.spec, access: next.mode === 'workspace' ? { ...spec.access, mode: 'workspace' } : next }
    return { json: { spec, ...(applied ? { accessChangeApplied: true } : {}) } }
  }
}

test('set-access saves the channel as the edit page does after an access edit', async () => {
  const channelPath = '/communication-channels/lane-slack-a'
  const closing = await runAdminOperation(
    'set-access',
    { channel: 'lane-slack-a', mode: 'members' },
    SESSION,
    channelApi({ users: ['u1'] })
  )
  assert.equal(closing.status, 0, closing.stderr)
  assert.deepEqual(callsOf(closing.requests), [`GET ${channelPath}`, `PUT ${channelPath}`, `GET ${channelPath}`])
  for (const request of closing.requests) assert.equal(request.headers.cookie, `control_ui_admin_session=${SESSION}`)
  assert.deepEqual(closing.requests[1].body, {
    spec: {
      hostRef: 'chatllm',
      access: { mode: 'members', users: [], teams: [] },
      slack: [{ channelId: 'C00000001' }],
      credentialsSecretRef: { name: 'x' },
    },
    accessChange: {
      base: { hostRef: 'chatllm', mode: 'members', users: ['u1'], teams: [] },
      access: { mode: 'members', users: [], teams: [] },
    },
  })
  const opening = await runAdminOperation(
    'set-access',
    { channel: 'lane-slack-a', mode: 'workspace' },
    SESSION,
    channelApi({ mode: 'members', users: [], teams: [] })
  )
  assert.equal(opening.status, 0, opening.stderr)
  // The list is not sent with `workspace`: the server refuses it.
  assert.deepEqual(opening.requests[1].body.accessChange, {
    base: { hostRef: 'chatllm', mode: 'members', users: [], teams: [] },
    access: { mode: 'workspace' },
  })
})

test('set-access fails when the server ignores accessChange, keeps a list or refuses the save', async () => {
  const input = { channel: 'lane-slack-a', mode: 'workspace' }
  const ignored = await runAdminOperation('set-access', input, SESSION, channelApi({ users: [] }, { applied: false }))
  assert.match(ignored.stderr, /did not process accessChange/)
  const keeps = await runAdminOperation('set-access', input, SESSION, channelApi({ users: ['u1'] }))
  assert.match(keeps.stderr, /mode workspace, 1 user\(s\) and 0 team\(s\), not workspace with an empty list/)
  const api = channelApi({ users: [] })
  const refused = await runAdminOperation('set-access', input, SESSION, request =>
    request.method === 'PUT'
      ? { status: 409, json: { error: 'conflict', reason: 'access_base_changed', detail: 'body text' } }
      : api(request)
  )
  assert.equal(
    refused.stderr,
    'admin-operations: PUT /api/v1/admin/communication-channels/lane-slack-a: HTTP 409 conflict access_base_changed\n'
  )
  for (const result of [ignored, keeps, refused]) {
    assert.equal(result.status, 1)
    assert.ok(result.requests.some(request => request.method === 'PUT'), 'witness: the save was sent')
    assert.equal(result.stdout, '')
    assert.equal(result.stderr.includes(SESSION), false)
  }
})

test('revoke-agent takes one agent and keeps the others, on the state it read', async () => {
  const input = { userId: MEMBER_ID, agent: 'chatllm' }
  const revoked = await runAdminOperation('revoke-agent', input, SESSION, ({ method, body }) => ({
    json:
      method === 'GET'
        ? { agentNames: ['chatllm', 'other'], deletedAgentNames: ['gone'] }
        : { agentNames: body.agentNames },
  }))
  assert.equal(revoked.status, 0, revoked.stderr)
  assert.deepEqual(callsOf(revoked.requests), [`GET /users/${MEMBER_ID}/agents`, `PUT /users/${MEMBER_ID}/agents`])
  assert.deepEqual(revoked.requests[1].body, {
    agentNames: ['other'],
    expectedCurrentAgentNames: ['chatllm', 'other', 'gone'],
  })
  const missing = await runAdminOperation('revoke-agent', input, SESSION, () => ({ json: { agentNames: ['other'] } }))
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /does not hold chatllm/)
  assert.equal(missing.requests.length, 1)
})

test('create-user prints the id, and retire-user retires only the active user with that email', async () => {
  const email = 'slack-lane-member-1800000000@evenfire.local'
  const created = await runAdminOperation('create-user', { email, name: 'Slack lane member' }, SESSION, () => ({
    status: 201,
    json: { id: MEMBER_ID, email, name: 'Slack lane member', picture: null },
  }))
  assert.equal(created.status, 0, created.stderr)
  assert.equal(created.stdout, `{"id":"${MEMBER_ID}"}\n`)
  assert.deepEqual(callsOf(created.requests), ['POST /users'])
  assert.deepEqual(created.requests[0].body, { email, name: 'Slack lane member' })

  const input = { email, idempotencyKey: 'slack-lane-1800000000' }
  const near = { id: 'other', email: `x${email}`, lifecycleState: 'active' }
  const retire = lifecycleState =>
    runAdminOperation('retire-user', input, SESSION, ({ method }) => ({
      json:
        method === 'GET'
          ? { items: [near, { id: MEMBER_ID, email, lifecycleState }] }
          : { deleted: true, id: MEMBER_ID },
    }))
  const retired = await retire('active')
  assert.equal(retired.status, 0, retired.stderr)
  assert.deepEqual(callsOf(retired.requests), [`GET /users?q=${encodeURIComponent(email)}`, `DELETE /users/${MEMBER_ID}`])
  assert.equal(retired.requests[1].headers['idempotency-key'], input.idempotencyKey)
  assert.ok(retired.requests[1].body.reason)
  const none = await retire('retired')
  assert.equal(none.status, 0, none.stderr)
  assert.equal(none.stdout, '{"retired":null}\n')
  assert.equal(none.requests.length, 1, 'witness: the users were read, and nothing was deleted')
})

// ---------------------------------------------------------------------------
// Context reads (PR11): the fake provider's conversations.* and users.info
// answers, the lane witness in the preload, and the evaluator's context checks.
// ---------------------------------------------------------------------------

const contextAnswer = (apps, method, fields, token = apps.apps.A.token) =>
  server.contextReadAnswer(fixture, apps, RUN_EPOCH, method, token, fields)
const shiftedTs = ts => server.shiftEnvelope({ ts }, fixture.fixtureEpochSeconds, RUN_EPOCH).ts

test('conversations.history answers a context channel newest first, shifted into the run', () => {
  const apps = fakeAppsConfig()
  const m1 = contextAnswer(apps, 'conversations.history', { channel: 'C0CTX0001' })
  assert.equal(m1.app, 'A')
  assert.equal(m1.body.ok, true)
  assert.equal(m1.body.has_more, false)
  assert.deepEqual(m1.body.response_metadata, { next_cursor: '' })
  const listed = fixture.context.channels.C0CTX0001.history
  assert.equal(m1.body.messages.length, listed.length)
  assert.deepEqual(
    m1.body.messages.map(message => [message.user, message.ts, message.bot_id]),
    listed.map(message => [message.user, shiftedTs(message.ts), message.bot_id])
  )
  const seconds = m1.body.messages.map(message => Number(message.ts.split('.')[0]))
  assert.deepEqual([...seconds].sort((a, b) => b - a), seconds, 'newest first')
  for (const second of seconds) assert.ok(second < RUN_EPOCH && second > RUN_EPOCH - 3600, second)
  // The trigger is part of the history, as Slack lists it.
  const trigger = fixtureScenario(M1).deliveries.find(d => d.payload.event.type === 'app_mention').payload.event
  assert.equal(m1.body.messages[0].ts, shiftedTs(trigger.ts))
  // M3: the listed trigger, then UCAP55 down to UCAP01, one second apart.
  const m3 = contextAnswer(apps, 'conversations.history', { channel: 'C0CTX0003' })
  assert.equal(m3.body.messages.length, 56)
  assert.deepEqual(
    m3.body.messages.slice(1).map(message => message.user),
    Array.from({ length: 55 }, (_, i) => `UCAP${String(55 - i).padStart(2, '0')}`)
  )
  assert.equal(m3.body.messages[55].ts, shiftedTs('1700000200.000100'))
  assert.equal(m3.body.messages.some(message => message.text.includes('xoxb')), false)
  // The identity scenarios' channel has an empty history: the read succeeds.
  assert.deepEqual(contextAnswer(apps, 'conversations.history', { channel: 'C00000001' }).body.messages, [])
})

test('conversations.* refuse an unknown channel, a stranger and a channel without channels:history', () => {
  const apps = fakeAppsConfig()
  assert.deepEqual(contextAnswer(apps, 'conversations.history', { channel: 'C0000000Z' }), {
    app: 'A',
    body: { ok: false, error: 'channel_not_found' },
  })
  assert.deepEqual(contextAnswer(apps, 'conversations.history', { channel: 'C0CTX0001' }, 'xoxb-fake-stranger'), {
    app: null,
    body: { ok: false, error: 'invalid_auth' },
  })
  for (const method of ['conversations.history', 'conversations.replies']) {
    const refused = contextAnswer(apps, method, { channel: 'C0CTX0004', ts: '1.1' }, apps.apps.B.token)
    assert.deepEqual(refused, {
      app: 'B',
      body: {
        ok: false,
        error: 'missing_scope',
        needed: 'channels:history',
        provided: fixture.apps.B.scopes.join(','),
      },
    })
  }
})

test('conversations.replies answers the thread whose shifted root ts is asked, and only it', () => {
  const apps = fakeAppsConfig()
  const [rootTs, listed] = Object.entries(fixture.context.channels.C0CTX0002.threads)[0]
  const thread = contextAnswer(apps, 'conversations.replies', { channel: 'C0CTX0002', ts: shiftedTs(rootTs) })
  assert.equal(thread.body.ok, true)
  assert.deepEqual(
    thread.body.messages.map(message => [message.user, message.ts, message.thread_ts]),
    listed.map(message => [message.user, shiftedTs(message.ts), shiftedTs(rootTs)])
  )
  for (const ts of [rootTs, shiftedTs(listed[1].ts)]) {
    assert.deepEqual(contextAnswer(apps, 'conversations.replies', { channel: 'C0CTX0002', ts }).body, {
      ok: false,
      error: 'thread_not_found',
    })
  }
})

// What a context read of each scenario's channel returns, against what the
// scenario expects channel-reader to forward: every message but the trigger is
// an author of the forwarded context or one of the omitted ones.
test('each context scenario channel answers the read its expectations need', () => {
  const apps = fakeAppsConfig()
  const scenarios = fixture.scenarios.filter(scenario => scenario.expectForwards !== undefined)
  assert.equal(scenarios.length, 9)
  for (const scenario of scenarios) {
    const trigger = scenario.deliveries.find(d => d.app === 'A' && d.expect === 'handoff').payload.event
    const thread = trigger.thread_ts && trigger.thread_ts !== trigger.ts
    const answer = thread
      ? contextAnswer(apps, 'conversations.replies', { channel: trigger.channel, ts: shiftedTs(trigger.thread_ts) })
      : contextAnswer(apps, 'conversations.history', { channel: trigger.channel })
    if (scenario.expectReadFailure) {
      assert.deepEqual([answer.body.ok, answer.body.error], [false, scenario.expectReadFailure], scenario.name)
      continue
    }
    assert.equal(answer.body.ok, true, `${scenario.name}: ${JSON.stringify(answer.body)}`)
    const others = answer.body.messages.filter(message => message.ts !== shiftedTs(trigger.ts))
    const context = scenario.expectContext
    assert.equal(
      others.length,
      context.authors.length + context.omittedOutside + context.omittedEarlier,
      scenario.name
    )
    const senders = new Set(others.map(message => message.user))
    for (const [, authorId] of context.authors) assert.ok(senders.has(authorId), `${scenario.name} ${authorId}`)
    for (const user of (scenario.expectSlackCalls || { usersInfo: [] }).usersInfo) {
      assert.ok(senders.has(user), `${scenario.name} looks up ${user}, a sender of the read`)
    }
  }
})

// users.info as channel-reader's adapter calls it: @slack/web-api, a POST form,
// through the preload. The flags are the ones slackContextUserAccount reads
// (channel-reader/src/channels/slack.ts).
test('users.info answers each context sender kind with the flags Slack sets, logged with POST', async t => {
  const apps = fakeAppsConfig()
  const fake = await startFake(t, apps)
  const ids = ['U1FULL', 'U1GUEST', 'U1ULTRA', 'U1CONN', 'U1DEL', 'U1GONE', 'U1EXTBOT', 'UCAP01', 'UCAP55', 'UCAP56']
  const result = await runWithPreload(
    fake.origin,
    `(async () => {
      const { WebClient } = require('@slack/web-api')
      const client = new WebClient(process.env.FAKE_APP_TOKEN, { retryConfig: { retries: 0 } })
      const answers = {}
      for (const user of ${JSON.stringify(ids)}) {
        try {
          answers[user] = (await client.users.info({ user })).user
        } catch (error) {
          answers[user] = { error: error.data && error.data.error }
        }
      }
      console.log(JSON.stringify(answers))
    })().catch(error => { console.error(error); process.exit(1) })`,
    { token: apps.apps.A.token }
  )
  const flags = user =>
    user.error
      ? user.error
      : [user.team_id, user.is_bot, user.is_restricted, user.is_ultra_restricted, user.deleted]
  assert.deepEqual(Object.fromEntries(Object.entries(result).map(([id, user]) => [id, flags(user)])), {
    U1FULL: ['T00000001', false, false, false, false],
    U1GUEST: ['T00000001', false, true, false, false],
    U1ULTRA: ['T00000001', false, true, true, false],
    U1CONN: ['T00000002', false, false, false, false],
    U1DEL: ['T00000001', false, false, false, true],
    U1GONE: 'user_not_found',
    U1EXTBOT: ['T00000001', true, false, false, false],
    UCAP01: ['T00000001', false, false, false, false],
    UCAP55: ['T00000001', false, false, false, false],
    UCAP56: 'user_not_found',
  })
  assert.equal(result.U1FULL.id, 'U1FULL')
  const lines = fake.log().split('\n')
  for (const user of ids) {
    const found = !['U1GONE', 'UCAP56'].includes(user)
    const line = { event: 'users.info', app: 'A', ok: found, error: found ? undefined : 'user_not_found', method: 'POST', user }
    assert.ok(lines.includes(JSON.stringify(line)), `${user}\n${fake.log()}`)
  }
})

test('the fake serves conversations.* to the Slack SDK through the preload and logs ids and counts only', async t => {
  const apps = fakeAppsConfig()
  const fake = await startFake(t, apps)
  const rootTs = shiftedTs(Object.keys(fixture.context.channels.C0CTX0002.threads)[0])
  const result = await runWithPreload(
    fake.origin,
    `(async () => {
      const { WebClient } = require('@slack/web-api')
      const client = new WebClient(process.env.FAKE_APP_TOKEN, { retryConfig: { retries: 0 } })
      const history = await client.conversations.history({ channel: 'C0CTX0001', limit: 999 })
      const replies = await client.conversations.replies({ channel: 'C0CTX0002', ts: ${JSON.stringify(rootTs)}, limit: 1000 })
      let refused = null
      try {
        await client.conversations.history({ channel: 'C0CTX0004', limit: 999 })
      } catch (error) {
        refused = error.data
      }
      for (const [channel, ask] of [['C0CTX0004', 'Mention me'], ['C0CTX0006', 'Send your message']]) {
        await client.chat.postMessage({ channel, text: 'I could not read this conversation (missing_scope). ' + ask + ' again.' })
      }
      console.log(JSON.stringify({ history: history.messages.length, replies: replies.messages.length, refused }))
    })().catch(error => { console.error(error); process.exit(1) })`,
    { token: apps.apps.A.token }
  )
  assert.equal(result.history, 12)
  assert.equal(result.replies, 4)
  assert.equal(result.refused.error, 'missing_scope')
  assert.equal(result.refused.needed, 'channels:history')
  const lines = fake.log().split('\n')
  for (const line of [
    { event: 'conversations.history', app: 'A', channel: 'C0CTX0001', ok: true, messages: 12 },
    { event: 'conversations.replies', app: 'A', channel: 'C0CTX0002', ok: true, thread_ts: rootTs, messages: 4 },
    { event: 'conversations.history', app: 'A', channel: 'C0CTX0004', ok: false, error: 'missing_scope' },
    { event: 'chat.postMessage', app: 'A', ok: true, channel: 'C0CTX0004', replyClass: 'context_read_failed:missing_scope' },
    { event: 'chat.postMessage', app: 'A', ok: true, channel: 'C0CTX0006', replyClass: 'context_read_failed:missing_scope', replyAsk: 'message' },
  ]) {
    assert.ok(lines.includes(JSON.stringify(line)), `${JSON.stringify(line)}\n${fake.log()}`)
  }
  assert.equal(fake.log().includes('m1 context read'), false, 'no log line holds a message text')
  assert.equal(fake.log().includes(apps.apps.A.token), false, 'no log line holds a token')
})

// The fake classifies chat.postMessage texts with the reply channel-reader
// sends when a context read fails. Pinned to the literal text and the failure
// reasons in channel-reader's source, so a change there turns this red.
test('replyClass names the context-read failure replies channel-reader sends', () => {
  const source = fs.readFileSync(path.resolve(here, '../../channel-reader/src/slackContextRead.ts'), 'utf8')
  const requests = ['Mention me again.', 'Send your message again.']
  for (const request of requests) {
    const template = 'return `I could not read this conversation (${reason}). ' + request + '`'
    assert.ok(source.includes(template), `slackContextFailureReplyText keeps its text: ${request}`)
  }
  const tooLong = 'This thread is too long for me to read. Mention me in a new thread or in the channel.'
  assert.ok(source.includes(`return '${tooLong}'`), 'the thread_too_long reply keeps its text')
  const list = /export const SLACK_CONTEXT_READ_FAILURE_REASONS = \[([^\]]*)\] as const/.exec(source)
  assert.ok(list, 'the failure reasons list is in the source')
  const reasons = [...list[1].matchAll(/'([a-z_]+)'/g)].map(match => match[1])
  assert.equal(reasons.length, 8)
  assert.ok(reasons.includes('missing_scope') && reasons.includes('thread_too_long'))
  for (const reason of reasons.filter(reason => reason !== 'thread_too_long')) {
    for (const request of requests) {
      const text = `I could not read this conversation (${reason}). ${request}`
      assert.equal(server.replyClass(text), `context_read_failed:${reason}`)
      assert.equal(server.replyAsk(text), request === 'Send your message again.' ? 'message' : undefined)
    }
  }
  assert.equal(server.replyClass(tooLong), 'context_read_failed:thread_too_long')
  assert.equal(server.replyClass(tooLong + ' More'), 'other')
  assert.equal(server.replyClass('Working on it...'), 'other')
  assert.equal(server.replyClass('I could not read this conversation (missing_scope). Mention me again. More'), 'other')
  assert.equal(server.replyClass(undefined), 'none')
  for (const text of [tooLong, 'Send your message again.', undefined]) assert.equal(server.replyAsk(text), undefined)
})

test('the request fields come from the query, then a form or a JSON body', () => {
  const form = { 'content-type': 'application/x-www-form-urlencoded' }
  const json = { 'content-type': 'application/json; charset=utf-8' }
  assert.deepEqual(server.requestFields('/api/x?channel=C1&limit=1', {}, Buffer.from('')), { channel: 'C1', limit: '1' })
  assert.deepEqual(server.requestFields('/api/x?limit=1', form, Buffer.from('channel=C2&ts=1.2')), {
    limit: '1',
    channel: 'C2',
    ts: '1.2',
  })
  assert.deepEqual(server.requestFields('/api/x', json, Buffer.from('{"channel":"C3"}')), { channel: 'C3' })
  assert.throws(() => server.requestFields('/api/x', json, Buffer.from('{')), SyntaxError)
})

test('serve refuses an invalid epoch and a fixture without its context users', () => {
  const apps = fakeAppsConfig()
  for (const epoch of [0, -1, 1.5, '1800000000']) {
    assert.throws(() => server.serve(fixture, apps, 0, epoch), /run epoch must be a positive integer/)
  }
  const noContext = structuredClone(fixture)
  delete noContext.context
  assert.throws(() => server.serve(noContext, apps, 0, RUN_EPOCH), /fixture has no context section/)
  const badKind = structuredClone(fixture)
  badKind.context.users.U1FULL = 'member'
  assert.throws(() => server.serve(badKind, apps, 0, RUN_EPOCH), /U1FULL has unknown kind member/)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-slack-run-'))
  try {
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ runEpoch: RUN_EPOCH }))
    assert.equal(server.readRunEpoch(path.join(dir, 'run.json')), RUN_EPOCH)
    fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ runEpoch: '1800000000' }))
    assert.throws(() => server.readRunEpoch(path.join(dir, 'bad.json')), /run epoch must be a positive integer/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// control-api's slackAuthTest.fakeSlackProvider.test.ts calls serve(fixture,
// apps, port) with no epoch and reads only auth.test and users.info: those
// answer as with an epoch, and a context read is refused, never shifted by a
// guessed epoch.
test('serve without an epoch answers auth.test and refuses a context read', async () => {
  const apps = fakeAppsConfig()
  const listener = server.serve(fixture, apps, 0)
  await new Promise((resolve, reject) => {
    listener.once('listening', resolve)
    listener.once('error', reject)
  })
  const root = `http://localhost:${listener.address().port}/api`
  try {
    const identity = await slackCall(root, 'auth.test', apps.apps.A.token)
    assert.equal(identity.body.ok, true)
    assert.equal(identity.body.user_id, fixture.apps.A.botUserId)
    const read = await fetch(`${root}/conversations.history`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apps.apps.A.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'C0CTX0001' }),
    })
    assert.equal(read.status, 200)
    assert.deepEqual(await read.json(), { ok: false, error: 'run_epoch_not_configured' })
  } finally {
    await new Promise(resolve => listener.close(resolve))
  }
})

// The lane witness: the preload wraps fetch for two mcp-host paths. A stand-in
// mcp-host answers on a free port; the child calls it as rpcClient.ts does (a
// string URL and a JSON string body), with a URL object and a Request too.
test('the preload logs one lane witness line per mcp-host context call and passes the answer through', async t => {
  const apps = fakeAppsConfig()
  const fake = await startFake(t, apps)
  const received = []
  const host = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => (body += chunk))
    req.on('end', () => {
      received.push({ path: req.url, body })
      const pathname = new URL(req.url, 'http://host.invalid').pathname
      if (pathname === '/v1/runtime/provider-messages/context-senders') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ members: ['U00000001'], thisBot: 'U0000000A', evenfireBots: [], readableExternalBots: ['U1EXTBOT'] }))
      } else if (pathname === '/v1/runtime/messages' && req.headers['x-lane-raw'] === '1') {
        res.writeHead(502, { 'content-type': 'text/plain' })
        res.end('bad gateway')
      } else if (pathname === '/v1/runtime/messages') {
        res.writeHead(202, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ success: true, taskId: 'task-1' }))
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ other: true }))
      }
    })
  })
  await new Promise(resolve => host.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => host.close(resolve)))
  const hostOrigin = `http://127.0.0.1:${host.address().port}`
  const message = {
    channelId: 'C0CTX0002',
    providerIdentity: {
      providerEventId: 'slack:T00000001:C0CTX0002:1700000153.000100',
      providerTarget: { hostRef: 'chatllm', communicationChannelNamespace: 'channels', communicationChannelName: 'lane-slack-a' },
    },
    channelContext: {
      kind: 'slack_channel_context',
      scope: 'thread',
      messages: [
        { ts: '1.1', author: 'workspace_member', authorId: 'U2FULL', authorName: 'Thread Owner', text: 'private root words <#C0CTX0002|private>', root: true },
        { ts: '1.2', author: 'member', authorId: 'U00000001', text: 'private reply words' },
      ],
      omittedOutside: 1,
      omittedEarlier: 0,
    },
    content: 'private trigger words',
    senderName: 'Lane Person',
    // A channel by name, two tokens left behind, and a link and a date, which are no tokens.
    readableContent:
      'private #lane-thread <!subteam^S0GROUP001> <!here> <https://example.com|private> <!date^1^x|private>',
    channelConversation: { kind: 'channel', name: 'lane-thread' },
    // The read has no list, which is logged as an empty one.
    mentions: [{ kind: 'channel', text: '#lane-thread' }],
  }
  const { out } = await runWithPreloadRaw(
    fake.origin,
    `(async () => {
      const origin = ${JSON.stringify(hostOrigin)}
      const message = ${JSON.stringify(JSON.stringify(message))}
      const post = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body })
      const answers = []
      const keep = async response => answers.push({ status: response.status, text: await response.text() })
      await keep(await fetch(origin + '/v1/runtime/provider-messages/context-senders', post(JSON.stringify({ senderIds: ['U00000001', 'U0000000A', 'U1EXTBOT', 'U2FULL'] }))))
      await keep(await fetch(new URL(origin + '/v1/runtime/messages?wait=1'), post(message)))
      await keep(await fetch(new Request(origin + '/v1/runtime/messages', post(message))))
      await keep(await fetch(origin + '/v1/runtime/messages', { ...post(message), headers: { 'x-lane-raw': '1' } }))
      await keep(await fetch(origin + '/v1/other', post('{}')))
      const unmentioned = JSON.parse(message)
      unmentioned.channelContext.unmentioned = true
      await keep(await fetch(origin + '/v1/runtime/messages', post(JSON.stringify(unmentioned))))
      process.stderr.write(JSON.stringify(answers))
    })().catch(error => { console.error(error); process.exit(1) })`
  )
  // The calls reached mcp-host's stand-in unchanged.
  assert.deepEqual(
    received.map(r => r.path),
    ['/v1/runtime/provider-messages/context-senders', '/v1/runtime/messages?wait=1', '/v1/runtime/messages', '/v1/runtime/messages', '/v1/other', '/v1/runtime/messages']
  )
  assert.equal(received[1].body, JSON.stringify(message))
  const lines = out.split('\n').filter(line => line.startsWith('[lane-witness] '))
  assert.deepEqual(lines.map(witnessRecord), [
    {
      event: 'lane_context_senders',
      status: 200,
      senderIds: ['U00000001', 'U0000000A', 'U1EXTBOT', 'U2FULL'],
      members: ['U00000001'],
      thisBot: 'U0000000A',
      evenfireBots: [],
      readableExternalBots: ['U1EXTBOT'],
    },
    {
      event: 'lane_runtime_message',
      status: 202,
      providerEventId: message.providerIdentity.providerEventId,
      target: 'lane-slack-a',
      channelId: 'C0CTX0002',
      success: true,
      senderName: 'Lane Person',
      authorNames: ['Thread Owner', null],
      mentions: { own: [{ kind: 'channel', text: '#lane-thread' }], read: [] },
      channelConversation: { kind: 'channel', name: 'lane-thread' },
      mentionTokens: 3,
      context: {
        scope: 'thread',
        authors: [['workspace_member', 'U2FULL', true], ['member', 'U00000001']],
        omittedOutside: 1,
        omittedEarlier: 0,
      },
    },
    // A Request carries its body inside: the wrapper does not read it.
    { event: 'lane_runtime_message', status: 202, witnessError: 'body_not_string' },
    {
      event: 'lane_runtime_message',
      status: 502,
      providerEventId: message.providerIdentity.providerEventId,
      target: 'lane-slack-a',
      channelId: 'C0CTX0002',
      success: null,
      senderName: 'Lane Person',
      authorNames: ['Thread Owner', null],
      mentions: { own: [{ kind: 'channel', text: '#lane-thread' }], read: [] },
      channelConversation: { kind: 'channel', name: 'lane-thread' },
      mentionTokens: 3,
      context: {
        scope: 'thread',
        authors: [['workspace_member', 'U2FULL', true], ['member', 'U00000001']],
        omittedOutside: 1,
        omittedEarlier: 0,
      },
      answerError: 'SyntaxError',
    },
    // The same message marked as one that does not mention the app.
    {
      event: 'lane_runtime_message',
      status: 202,
      providerEventId: message.providerIdentity.providerEventId,
      target: 'lane-slack-a',
      channelId: 'C0CTX0002',
      success: true,
      senderName: 'Lane Person',
      authorNames: ['Thread Owner', null],
      mentions: { own: [{ kind: 'channel', text: '#lane-thread' }], read: [] },
      channelConversation: { kind: 'channel', name: 'lane-thread' },
      mentionTokens: 3,
      context: {
        scope: 'thread',
        authors: [['workspace_member', 'U2FULL', true], ['member', 'U00000001']],
        omittedOutside: 1,
        omittedEarlier: 0,
        unmentioned: true,
      },
    },
  ])
  assert.equal(out.includes('private'), false, 'no witness line holds a message text')
})

// The evaluator's context checks, each red for the one line a test changes.
test('a context read failure reply in the mention scenarios channel is red for each of them', async () => {
  const { verdict } = await evaluateEdited(lines => ({
    ...lines,
    fake: [
      ...lines.fake,
      JSON.stringify({ event: 'chat.postMessage', app: 'A', ok: true, channel: 'C00000001', replyClass: 'context_read_failed:slack_unavailable' }),
    ],
  }))
  assert.equal(verdict.exitCode, 1)
  assert.deepEqual(
    redLines(verdict),
    MENTION_SCENARIOS.map(
      name =>
        `SCENARIO FAIL: ${name}: expected no context read failure reply in C00000001, saw ["context_read_failed:slack_unavailable"]`
    )
  )
  // Witness: the other scenarios still pass, so the evaluator read the lines.
  assert.ok(verdict.lines.includes('scenarios: 10 passed, 3 failed'), verdict.lines.join('\n'))
})

test('a missing, an extra or a refused forward to mcp-host is red', async () => {
  // M1's forward is the only one that carries M1's context.
  const m1Context = JSON.stringify(fixtureScenario(M1).expectContext)
  const without = await evaluateEdited(lines => ({
    ...lines,
    witness: lines.witness.filter(line => !(line.includes('lane_runtime_message') && line.includes(m1Context))),
  }))
  assert.equal(without.verdict.exitCode, 1)
  assert.deepEqual(redLines(without.verdict), [`SCENARIO FAIL: ${M1}: expected 1 forward(s) to mcp-host, saw 0`])
  const twice = await evaluateEdited(lines => ({
    ...lines,
    witness: [...lines.witness, lines.witness.find(line => line.includes('lane_runtime_message') && line.includes(m1Context))],
  }))
  assert.deepEqual(redLines(twice.verdict), [`SCENARIO FAIL: ${M1}: expected 1 forward(s) to mcp-host, saw 2`])
  const refused = await evaluateEdited(lines => ({
    ...lines,
    witness: lines.witness.map(line => {
      if (!(line.includes('lane_runtime_message') && line.includes(m1Context))) return line
      return witnessLine({ ...witnessRecord(line), status: 400, success: null })
    }),
  }))
  assert.deepEqual(redLines(refused.verdict), [
    `SCENARIO FAIL: ${M1}: mcp-host answered 400 to the forward of lane-slack-a`,
  ])
})

test('a forward mcp-host answered without success: true is red (CDX-08)', async () => {
  const m1Context = JSON.stringify(fixtureScenario(M1).expectContext)
  for (const success of [false, null]) {
    const { verdict } = await evaluateEdited(lines => ({
      ...lines,
      witness: lines.witness.map(line => {
        if (!(line.includes('lane_runtime_message') && line.includes(m1Context))) return line
        return witnessLine({ ...witnessRecord(line), status: 200, success })
      }),
    }))
    assert.equal(verdict.exitCode, 1)
    assert.deepEqual(redLines(verdict), [
      `SCENARIO FAIL: ${M1}: mcp-host answered 200 with success ${JSON.stringify(success)} to the forward of lane-slack-a`,
    ])
  }
})

test('a forward that reaches mcp-host for the wrong CommunicationChannel is red (CDX-09)', async () => {
  const DUAL = 'a message that mentions both bots'
  const apps = fakeAppsConfig()
  const { results } = await headRun()
  const dualIds = new Set(results.deliveries.filter(d => d.scenario === DUAL).map(d => d.providerEventId))
  const expected = [
    ...new Set(
      results.deliveries
        .filter(d => d.scenario === DUAL && d.expect === 'handoff')
        .map(d => `${apps.apps[d.app].name}:${d.providerEventId}`)
    ),
  ].sort()
  assert.equal(expected.length, 2)
  const bothToA = await evaluateEdited(lines => ({
    ...lines,
    witness: lines.witness.map(line => {
      const record = witnessRecord(line)
      if (record.event !== 'lane_runtime_message' || !dualIds.has(record.providerEventId)) return line
      return witnessLine({ ...record, target: 'lane-slack-a' })
    }),
  }))
  const saw = expected.map(key => `lane-slack-a:${key.slice(key.indexOf(':') + 1)}`).sort()
  assert.deepEqual(redLines(bothToA.verdict), [
    `SCENARIO FAIL: ${DUAL}: forward targets: expected ${JSON.stringify(expected)}, saw ${JSON.stringify(saw)}`,
  ])
  const m1Id = scenarioId(results, M1)
  const m1ToB = await evaluateEdited(lines => ({
    ...lines,
    witness: lines.witness.map(line => {
      const record = witnessRecord(line)
      if (record.event !== 'lane_runtime_message' || record.providerEventId !== m1Id) return line
      return witnessLine({ ...record, target: 'lane-slack-b' })
    }),
  }))
  assert.deepEqual(redLines(m1ToB.verdict), [
    `SCENARIO FAIL: ${M1}: forward targets: expected ["lane-slack-a:${m1Id}"], saw ["lane-slack-b:${m1Id}"]`,
  ])
})

test('M4 is red with any other post in its channel (CDX-12)', async () => {
  const other = JSON.stringify({ event: 'chat.postMessage', app: 'A', ok: true, channel: 'C0CTX0004', replyClass: 'other' })
  const { verdict } = await evaluateEdited(lines => ({ ...lines, fake: [...lines.fake, other] }))
  assert.deepEqual(redLines(verdict), [
    `SCENARIO FAIL: ${M4}: expected one context_read_failed:missing_scope reply in C0CTX0004, saw ["context_read_failed:missing_scope","other"]`,
  ])
})

test('a forwarded context that differs from the expected one is red: a guest as a member, a dropped bot', async () => {
  const m1Context = fixtureScenario(M1).expectContext
  const cases = [
    // users.info answered the guest as a full member.
    { ...m1Context, authors: [...m1Context.authors, ['workspace_member', 'U1GUEST']], omittedOutside: 5 },
    // The allowlisted bot's post was dropped.
    { ...m1Context, authors: m1Context.authors.filter(author => author[1] !== 'U1EXTBOT'), omittedOutside: 7 },
  ]
  for (const changed of cases) {
    const { verdict } = await evaluateEdited(lines => ({
      ...lines,
      witness: lines.witness.map(line => {
        const record = witnessRecord(line)
        if (record.event !== 'lane_runtime_message' || JSON.stringify(record.context) !== JSON.stringify(m1Context)) return line
        return witnessLine({ ...record, context: changed })
      }),
    }))
    assert.equal(verdict.exitCode, 1)
    assert.deepEqual(redLines(verdict), [
      `SCENARIO FAIL: ${M1}: forward of lane-slack-a: expected context ${JSON.stringify(m1Context)}, saw ${JSON.stringify(changed)}`,
    ])
  }
  // A thread root that lost its root flag.
  const m2Context = fixtureScenario(M2).expectContext
  const flat ={ ...m2Context, authors: m2Context.authors.map(author => author.slice(0, 2)) }
  const { verdict } = await evaluateEdited(lines => ({
    ...lines,
    witness: lines.witness.map(line => {
      const record = witnessRecord(line)
      if (record.event !== 'lane_runtime_message' || JSON.stringify(record.context) !== JSON.stringify(m2Context)) return line
      return witnessLine({ ...record, context: flat })
    }),
  }))
  assert.deepEqual(redLines(verdict), [
    `SCENARIO FAIL: ${M2}: forward of lane-slack-a: expected context ${JSON.stringify(m2Context)}, saw ${JSON.stringify(flat)}`,
  ])
})

// One lane_runtime_message line of a scenario, changed.
const editForward = (scenario, change) =>
  evaluateEdited(lines => ({
    ...lines,
    witness: lines.witness.map(line => {
      const record = witnessRecord(line)
      const expected = JSON.stringify(fixtureScenario(scenario).expectContext)
      if (record.event !== 'lane_runtime_message' || JSON.stringify(record.context) !== expected) return line
      return witnessLine({ ...record, ...change })
    }),
  }))

test('a forward with a wrong name, a wrong mention kind, without names or with a mention token left is red', async () => {
  const names = fixtureScenario(M1).expectNames
  const expected = JSON.stringify([names.sender, ...names.authors])
  const swapped = ['Full Member', 'Lane Person', ...names.authors.slice(2)]
  const mentions = JSON.stringify(names.mentions)
  const conversation = JSON.stringify(names.conversation)
  const [bot, channel] = names.mentions.read
  assert.deepEqual([bot.kind, channel.kind], ['bot', 'channel'])
  const wrongKind = { own: [], read: [{ ...bot, kind: 'person' }, channel] }
  for (const [change, line] of [
    [{ authorNames: swapped }, `expected names ${expected}, saw ${JSON.stringify([names.sender, ...swapped])}`],
    [{ senderName: null }, `expected names ${expected}, saw ${JSON.stringify([null, ...names.authors])}`],
    [{ mentions: wrongKind }, `expected mentions ${mentions}, saw ${JSON.stringify(wrongKind)}`],
    [{ mentions: { own: [], read: [] } }, `expected mentions ${mentions}, saw {"own":[],"read":[]}`],
    [{ mentions: undefined }, `expected mentions ${mentions}, saw undefined`],
    [
      { channelConversation: { kind: 'direct' } },
      `expected conversation ${conversation}, saw {"kind":"direct"}`,
    ],
    [{ channelConversation: null }, `expected conversation ${conversation}, saw null`],
    [{ channelConversation: undefined }, `expected conversation ${conversation}, saw undefined`],
    [{ mentionTokens: 1 }, 'expected no mention token in the texts, saw 1'],
    [{ mentionTokens: undefined }, 'expected no mention token in the texts, saw undefined'],
  ]) {
    const { verdict } = await editForward(M1, change)
    assert.equal(verdict.exitCode, 1)
    assert.deepEqual(redLines(verdict), [`SCENARIO FAIL: ${M1}: forward of lane-slack-a: ${line}`])
  }
  const unasked = await evaluateEdited(lines => ({
    ...lines,
    fake: lines.fake.filter(line => !line.includes('"conversations.info"')),
  }))
  assert.equal(unasked.verdict.exitCode, 1)
  assert.deepEqual(redLines(unasked.verdict), [
    `SCENARIO FAIL: ${M1}: expected a conversations.info answer for C0CTX0002, saw none`,
  ])
})

test('a thread forward that does not say its channel is red', async () => {
  const expected = '{"kind":"channel","name":"lane-thread"}'
  for (const [channelConversation, saw] of [
    [null, 'null'],
    [{ kind: 'channel', name: 'other' }, '{"kind":"channel","name":"other"}'],
  ]) {
    const { verdict } = await editForward(M2, { channelConversation })
    assert.equal(verdict.exitCode, 1)
    assert.deepEqual(redLines(verdict), [
      `SCENARIO FAIL: ${M2}: forward of lane-slack-a: expected conversation ${expected}, saw ${saw}`,
    ])
  }
})

test('users.info and conversations.info answer the names of the fixture', () => {
  const apps = fakeAppsConfig()
  const profile = id => server.usersInfoAnswer(fixture, apps, apps.apps.A.token, id).body.user.profile
  assert.equal(profile('U00000001').display_name, 'Lane Person')
  assert.equal(profile('U1FULL').display_name, 'Full Member')
  assert.equal(profile('UCAP01').display_name, '')
  assert.deepEqual(profile('U0000000B'), { display_name: '', real_name: 'fake_bot_b' })
  const info = (channel, token = apps.apps.A.token) => server.channelInfoAnswer(fixture, apps, token, channel).body
  assert.equal(info('C0CTX0002').channel.name, 'lane-thread')
  assert.equal(info('C0CTX0002').channel.is_private, false)
  assert.deepEqual(info('C0000000Z'), { ok: false, error: 'channel_not_found' })
  assert.deepEqual(info('C0CTX0002', 'xoxb-fake-stranger'), { ok: false, error: 'invalid_auth' })
})

const lookupLine = user => JSON.stringify({ event: 'users.info', app: 'A', ok: true, method: 'POST', user })
const UCAP = n => `UCAP${String(n).padStart(2, '0')}`

test('M3 is red unless users.info looked up exactly the newest 50 senders, once each', async () => {
  // One lookup short.
  const short = await evaluateEdited(lines => ({ ...lines, fake: lines.fake.filter(line => line !== lookupLine(UCAP(30))) }))
  assert.equal(short.verdict.exitCode, 1)
  assert.equal(redLines(short.verdict).length, 1)
  assert.match(redLines(short.verdict)[0], new RegExp(`^SCENARIO FAIL: ${M3}: expected users\\.info \\(POST\\) once each for \\[.*\\], saw \\[.*\\]$`))
  // One sender looked up twice.
  const twice = await evaluateEdited(lines => ({ ...lines, fake: [...lines.fake, lookupLine(UCAP(30))] }))
  assert.equal(twice.verdict.exitCode, 1)
  assert.equal(redLines(twice.verdict).length, 1)
  assert.match(redLines(twice.verdict)[0], new RegExp(`^SCENARIO FAIL: ${M3}: expected users\\.info`))
  // All 55 looked up, as before the per-read cap: the five oldest are stray.
  const all = await evaluateEdited(lines => ({ ...lines, fake: [...lines.fake, ...[1, 2, 3, 4, 5].map(n => lookupLine(UCAP(n)))] }))
  assert.equal(all.verdict.exitCode, 1)
  assert.deepEqual(redLines(all.verdict), [])
  assert.ok(
    all.verdict.lines.includes('CHECK FAIL: users.info (POST) for ids no scenario expects: ["UCAP01","UCAP02","UCAP03","UCAP04","UCAP05"]'),
    all.verdict.lines.join('\n')
  )
  // The oldest 50 instead of the newest 50.
  const newest = [51, 52, 53, 54, 55].map(n => lookupLine(UCAP(n)))
  const oldest = await evaluateEdited(lines => ({
    ...lines,
    fake: [...lines.fake.filter(line => !newest.includes(line)), ...[1, 2, 3, 4, 5].map(n => lookupLine(UCAP(n)))],
  }))
  assert.equal(oldest.verdict.exitCode, 1)
  assert.equal(redLines(oldest.verdict).length, 1)
  assert.match(redLines(oldest.verdict)[0], new RegExp(`^SCENARIO FAIL: ${M3}:`))
})

test('users.info is asked for every listed name, and for no other id', async () => {
  // The green run asks for the names of the member, the app bots and the allowlisted bot.
  const green = await evaluateEdited(lines => {
    for (const user of ['U00000001', 'U0000000A', 'U0000000B', 'U1EXTBOT']) {
      assert.ok(lines.fake.includes(lookupLine(user)), user)
    }
    return lines
  })
  assert.equal(green.verdict.exitCode, 0, green.verdict.lines.join('\n'))
  assert.ok(
    green.verdict.lines.includes(
      'CHECK PASS: every users.info (POST) lookup is an expected account check (59 ids) or a listed name lookup (4 ids)'
    ),
    green.verdict.lines.join('\n')
  )
  const stranger = await evaluateEdited(lines => ({ ...lines, fake: [...lines.fake, lookupLine('U0STRANGER')] }))
  assert.equal(stranger.verdict.exitCode, 1)
  assert.deepEqual(redLines(stranger.verdict), [])
  assert.ok(
    stranger.verdict.lines.includes('CHECK FAIL: users.info (POST) for ids no scenario expects: ["U0STRANGER"]')
  )
  // An author of a read is no exception: the scenario has to list the lookup.
  const { run } = green
  const results = structuredClone(run.results)
  for (const { expectNames } of results.scenarios.filter(scenario => scenario.expectNames)) {
    expectNames.lookups = expectNames.lookups.filter(user => user !== 'U1EXTBOT')
  }
  const text = [...run.log, ...run.accepted, ...run.witness].join('\n')
  const unlisted = evaluator.evaluate(results, text, run.fake)
  assert.equal(unlisted.exitCode, 1)
  assert.deepEqual(redLines(unlisted), [])
  assert.ok(
    unlisted.lines.includes('CHECK FAIL: users.info (POST) for ids no scenario expects: ["U1EXTBOT"]'),
    unlisted.lines.join('\n')
  )
  const missing = await evaluateEdited(lines => ({
    ...lines,
    fake: lines.fake.filter(line => line !== lookupLine('U0000000B')),
  }))
  assert.equal(missing.verdict.exitCode, 1)
  assert.deepEqual(redLines(missing.verdict), [
    `SCENARIO FAIL: ${M1}: expected a users.info (POST) answer for the name of U0000000B, saw none`,
  ])
  // control-api's own lookup is a GET and is not counted.
  const { verdict } = await evaluateEdited(lines => ({
    ...lines,
    fake: [...lines.fake, JSON.stringify({ event: 'users.info', app: 'B', ok: true, method: 'GET', user: 'U00000001' })],
  }))
  assert.equal(verdict.exitCode, 0, verdict.lines.join('\n'))
})

test('M4 is red without its one missing_scope reply, with another reason, or with a forward', async () => {
  const failure = JSON.stringify({
    event: 'chat.postMessage',
    app: 'A',
    ok: true,
    channel: 'C0CTX0004',
    replyClass: 'context_read_failed:missing_scope',
  })
  const none = await evaluateEdited(lines => ({ ...lines, fake: lines.fake.filter(line => line !== failure) }))
  assert.deepEqual(redLines(none.verdict), [
    `SCENARIO FAIL: ${M4}: expected one context_read_failed:missing_scope reply in C0CTX0004, saw []`,
  ])
  const other = await evaluateEdited(lines => ({
    ...lines,
    fake: lines.fake.map(line => (line === failure ? line.replace('missing_scope', 'slack_unavailable') : line)),
  }))
  assert.deepEqual(redLines(other.verdict), [
    `SCENARIO FAIL: ${M4}: expected one context_read_failed:missing_scope reply in C0CTX0004, saw ["context_read_failed:slack_unavailable"]`,
  ])
  const two = await evaluateEdited(lines => ({ ...lines, fake: [...lines.fake, failure] }))
  assert.deepEqual(redLines(two.verdict), [
    `SCENARIO FAIL: ${M4}: expected one context_read_failed:missing_scope reply in C0CTX0004, saw ` +
      '["context_read_failed:missing_scope","context_read_failed:missing_scope"]',
  ])
  // A forward of M4's own provider event id.
  const run = await headRun()
  const m4Id = scenarioId(run.results, M4)
  const withForward = evaluator.evaluate(
    run.results,
    [...run.log, ...run.accepted, ...run.witness, witnessLine({ event: 'lane_runtime_message', status: 202, providerEventId: m4Id, target: 'lane-slack-a', channelId: 'C0CTX0004', success: true, mentionTokens: 0, context: null })].join('\n'),
    run.fake
  )
  assert.deepEqual(redLines(withForward), [`SCENARIO FAIL: ${M4}: expected 0 forward(s) to mcp-host, saw 1`])
  // M4's history read answered ok is red too: the read must be the refused one.
  const read = await evaluateEdited(lines => ({
    ...lines,
    fake: lines.fake.map(line =>
      line.includes('"channel":"C0CTX0004"') && line.includes('conversations.history')
        ? JSON.stringify({ event: 'conversations.history', app: 'A', channel: 'C0CTX0004', ok: true, messages: 1 })
        : line
    ),
  }))
  assert.deepEqual(redLines(read.verdict), [
    `SCENARIO FAIL: ${M4}: conversations.history of C0CTX0004: expected {"ok":false,"error":"missing_scope"}, saw {"ok":true}`,
  ])
})

test('M5 is red when the reply is not marked as unmentioned, reads no thread, or is not handed off', async () => {
  const context = fixtureScenario(M5).expectContext
  assert.equal(context.unmentioned, true)
  const { unmentioned: _dropped, ...asMention } = context
  const run = await headRun()
  const m5Id = scenarioId(run.results, M5)
  const isForward = line => line.includes('lane_runtime_message') && witnessRecord(line).providerEventId === m5Id
  assert.equal(run.witness.filter(isForward).length, 1)
  const marked = await evaluateEdited(lines => ({
    ...lines,
    witness: lines.witness.map(line => (isForward(line) ? witnessLine({ ...witnessRecord(line), context: asMention }) : line)),
  }))
  assert.deepEqual(redLines(marked.verdict), [
    `SCENARIO FAIL: ${M5}: forward of lane-slack-a: expected context ${JSON.stringify(context)}, saw ${JSON.stringify(asMention)}`,
  ])
  // Without this PR the reply is forwarded with no read and no context.
  const noRead = await evaluateEdited(lines => ({
    ...lines,
    witness: lines.witness.map(line => (isForward(line) ? witnessLine({ ...witnessRecord(line), context: null }) : line)),
    fake: lines.fake.filter(line => !(line.includes('conversations.replies') && line.includes('"channel":"C0CTX0005"'))),
  }))
  assert.equal(noRead.verdict.exitCode, 2)
  assert.ok(
    noRead.verdict.lines.includes(`HARNESS FAIL: ${M5}: the fake provider served no context read of C0CTX0005`),
    noRead.verdict.lines.join('\n')
  )
  // The reader's gate: bot A ignores the reply.
  const ignored = structuredClone(run.results)
  const delivery = ignored.deliveries.find(entry => entry.scenario === M5 && entry.app === 'A')
  Object.assign(delivery, { verdict: 'ignored', body: { ok: true, ignored: true } })
  const verdict = evaluator.evaluate(ignored, [...run.log, ...run.accepted, ...run.witness].join('\n'), run.fake)
  assert.deepEqual(redLines(verdict), [
    `SCENARIO FAIL: ${M5}: #1 app A: expected handoff, reader answered ignored (200)`,
  ])
})

test('M6 and M4 are red when the failure reply asks for the other thing', async () => {
  const ofChannel = channel => line => line.includes('chat.postMessage') && line.includes(`"channel":"${channel}"`)
  const swap = (channel, replyAsk) => lines => ({
    ...lines,
    fake: lines.fake.map(line => (ofChannel(channel)(line) ? JSON.stringify({ ...JSON.parse(line), replyAsk }) : line)),
  })
  const run = await headRun()
  for (const channel of ['C0CTX0004', 'C0CTX0006']) {
    assert.equal(run.fake.split('\n').filter(ofChannel(channel)).length, 1, channel)
  }
  const m6 = await evaluateEdited(swap('C0CTX0006', undefined))
  assert.deepEqual(redLines(m6.verdict), [
    `SCENARIO FAIL: ${M6}: expected the reply in C0CTX0006 to ask for the message again, saw mention`,
  ])
  const m4 = await evaluateEdited(swap('C0CTX0004', 'message'))
  assert.deepEqual(redLines(m4.verdict), [
    `SCENARIO FAIL: ${M4}: expected the reply in C0CTX0004 to ask for the mention again, saw message`,
  ])
})

test('a context scenario read the wrong way or more than once is red', async () => {
  const historyOf = channel => line => line.includes('"event":"conversations.history"') && line.includes(`"channel":"${channel}"`)
  const twice = await evaluateEdited(lines => ({ ...lines, fake: [...lines.fake, lines.fake.find(historyOf('C0CTX0001'))] }))
  assert.deepEqual(redLines(twice.verdict), [`SCENARIO FAIL: ${M1}: expected 1 conversations.history read(s) of C0CTX0001, saw 2`])
  // M2 read as a channel instead of its thread.
  const asChannel = await evaluateEdited(lines => ({
    ...lines,
    fake: lines.fake.map(line =>
      line.includes('"event":"conversations.replies"') && line.includes('"channel":"C0CTX0002"')
        ? JSON.stringify({ event: 'conversations.history', app: 'A', channel: 'C0CTX0002', ok: true, messages: 4 })
        : line
    ),
  }))
  assert.deepEqual(redLines(asChannel.verdict), [
    `SCENARIO FAIL: ${M2}: expected 0 conversations.history read(s) of C0CTX0002, saw 1; expected 1 conversations.replies read(s) of C0CTX0002, saw 0`,
  ])
})

test('a context scenario with no read of its channel, or no sender classification, is a harness failure', async () => {
  const historyOf = channel => line => line.includes('"event":"conversations.history"') && line.includes(`"channel":"${channel}"`)
  const unread = await evaluateEdited(lines => ({ ...lines, fake: lines.fake.filter(line => !historyOf('C0CTX0001')(line)) }))
  assert.equal(unread.verdict.exitCode, 2)
  assert.deepEqual(
    unread.verdict.lines.filter(line => line.startsWith('HARNESS FAIL')),
    [`HARNESS FAIL: ${M1}: the fake provider served no context read of C0CTX0001`]
  )
  assert.equal(unread.verdict.lines.some(line => line.startsWith('SCENARIO')), false)
  const unclassified = await evaluateEdited(lines => ({
    ...lines,
    witness: lines.witness.filter(line => !(line.includes('lane_context_senders') && line.includes('U1FULL'))),
  }))
  assert.equal(unclassified.verdict.exitCode, 2)
  assert.deepEqual(
    unclassified.verdict.lines.filter(line => line.startsWith('HARNESS FAIL')),
    [`HARNESS FAIL: ${M1}: no lane_context_senders witness line names its senders`]
  )
  // A witness line that does not parse stops the evaluation.
  const run = await headRun()
  assert.throws(
    () => evaluator.evaluate(run.results, [...run.log, '[lane-witness] {nope}'].join('\n'), run.fake),
    SyntaxError
  )
})

test('pending counts the context scenarios whose forward or failure reply has not arrived', async () => {
  const run = await headRun()
  const text = [...run.log, ...run.accepted, ...run.witness].join('\n')
  assert.deepEqual(evaluator.pendingScenarios(run.results, text, run.fake), [])
  const contextNames = fixture.scenarios.filter(s => s.expectForwards !== undefined).map(s => s.name)
  assert.deepEqual(evaluator.pendingScenarios(run.results, run.log.join('\n'), ''), contextNames)
  const noReplies = run.fake.split('\n').filter(line => !line.includes('context_read_failed:missing_scope')).join('\n')
  assert.deepEqual(evaluator.pendingScenarios(run.results, text, noReplies), [M6, M4])
  // Scenario 3 expects two forwards: one is not enough.
  const third = 'a message that mentions both bots'
  const ids = new Set(run.results.deliveries.filter(d => d.scenario === third).map(d => d.providerEventId))
  let kept = false
  const oneOfTwo = run.witness.filter(line => {
    const record = witnessRecord(line)
    if (record.event !== 'lane_runtime_message' || !ids.has(record.providerEventId) || kept) return true
    kept = true
    return false
  })
  assert.ok(kept)
  assert.deepEqual(evaluator.pendingScenarios(run.results, [...run.log, ...oneOfTwo].join('\n'), run.fake), [third])
})

test('evaluate.cjs pending and verdict read the fake log path and refuse to run without it', async () => {
  const run = await headRun()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-lane-eval-'))
  try {
    const file = name => path.join(dir, name)
    fs.writeFileSync(file('replay.json'), JSON.stringify(run.results))
    fs.writeFileSync(file('channel-reader.log'), [...run.log, ...run.accepted, ...run.witness].join('\n'))
    fs.writeFileSync(file('fake.log'), run.fake)
    fs.writeFileSync(file('empty.log'), '')
    fs.writeFileSync(file('no-witness.log'), [...run.log, ...run.accepted].join('\n'))
    const cli = (...args) => spawnSync(process.execPath, [path.join(laneDir, 'evaluate.cjs'), ...args], { encoding: 'utf8' })
    const verdict = cli('verdict', file('replay.json'), file('channel-reader.log'), file('fake.log'))
    assert.equal(verdict.status, 0, verdict.stdout + verdict.stderr)
    assert.match(verdict.stdout, /scenarios: 13 passed, 0 failed/)
    const pending = cli('pending', file('replay.json'), file('no-witness.log'), file('empty.log'))
    assert.equal(pending.status, 0, pending.stderr)
    assert.equal(pending.stdout, '9\n')
    assert.equal(pending.stderr.split('\n').filter(line => line.startsWith('pending: ')).length, 9)
    // With every forward logged, only M6 and M4 wait: their signal is in the fake log.
    const refusedReads = cli('pending', file('replay.json'), file('channel-reader.log'), file('empty.log'))
    assert.equal(refusedReads.stdout, '2\n')
    assert.equal(refusedReads.stderr, `pending: ${M6}\npending: ${M4}\n`)
    const none = cli('pending', file('replay.json'), file('channel-reader.log'), file('fake.log'))
    assert.equal(none.stdout, '0\n')
    for (const command of ['pending', 'verdict']) {
      const refused = cli(command, file('replay.json'), file('channel-reader.log'))
      assert.equal(refused.status, 2, command)
      assert.match(refused.stderr, /usage: evaluate\.cjs/)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Signals during the lane's exit trap (S22, S22t, S22b, S22p). The lane runs in
// its own process group against the stateful kubectl stub
// (fixtures/slack-lane-kubectl-stub.pl), first on PATH, so no case can reach a
// cluster. A case blocks the stub in one call, waits for the stub's marker and
// signals the whole group, as T2's runner does. The verdict each signal gets
// comes from the probe table (fixtures/kubectl-signal-probe.txt).
// ---------------------------------------------------------------------------

const repoRoot = path.resolve(here, '../..')
const lanePath = path.join(repoRoot, 'scripts/e2e/e2e-slack-bot-identity.sh')
const laneRealDir = fs.realpathSync(laneDir)
const stubSource = path.join(here, 'fixtures/slack-lane-kubectl-stub.pl')
const probeTablePath = path.join(here, 'fixtures/kubectl-signal-probe.txt')
const LANE_CONTEXT = 'clerum-slack-lane-0123abcd'
const ROOT_ENV = 'WORKFLOW_APPROVAL_SLACK_API_ROOT'
const FAIL_LINE = 'FAIL: cleanup did not restore the profile; inspect it before the next run'
const RESTORING = 'cleanup: restoring the profile'
const AGAIN = 'ended while a signal arrived; running it again'
const EMPTY_STATE = {
  env: '',
  objects: {},
  revision: 'rev-before',
  nodeOptions: '',
  slackConnected: [],
  counters: {},
}
const EXIT_BY_SIGNAL = { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 }
const LANE_RUN_LIMIT_MS = 90_000

const fakeImage = /^\s*image:\s*(\S+)/m.exec(fs.readFileSync(path.join(laneDir, 'manifests.yaml'), 'utf8'))[1]

function laneShells() {
  const shells = ['/bin/bash']
  const onPath = execFileSync('/bin/sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim()
  if (fs.realpathSync(onPath) !== fs.realpathSync('/bin/bash')) shells.push(onPath)
  return shells
}

function readProbeTable() {
  const rows = new Map()
  for (const line of fs.readFileSync(probeTablePath, 'utf8').split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue
    const [verb, signal, shape, verdict] = line.trim().split(/\s+/)
    rows.set(`${verb} ${signal} ${shape}`, verdict)
  }
  return rows
}

const LINES = {
  rootRead: `-n control-plane get deployment control-api -o jsonpath={.spec.template.spec.containers[?(@.name=="control-api")].env[?(@.name=="${ROOT_ENV}")].value}`,
  unset: `-n control-plane set env deployment/control-api -c control-api ${ROOT_ENV}-`,
  capiRollout: '-n control-plane rollout status deployment/control-api --timeout=90s',
  crRollout: '-n channels rollout status deployment/channel-reader-chatllm --timeout=90s',
  crRevisionRead:
    '-n channels get deployment channel-reader-chatllm -o jsonpath={.spec.template.metadata.annotations.clerum\\.io/credentials-revision}',
  readerRemove:
    '-n channels patch configmap clerum-channel-reader-config --type=merge -p {"data":{"NODE_OPTIONS":null}}',
  readerRead: '-n channels get configmap clerum-channel-reader-config -o jsonpath={.data.NODE_OPTIONS}',
  fakeRollout: '-n channels rollout status deployment/fake-slack-provider --timeout=120s',
}

// The 14 calls of cleanup in stub mode A: name, verb class, command line
// (without the context) and its occurrence in the run. The NODE_OPTIONS read and
// the credentials revision read also run once in the preconditions, and the root
// read twice before cleanup (precondition, and after control-api's rollout);
// every other line runs only in cleanup.
const CLEANUP_CALLS = [
  ['remove NODE_OPTIONS', 'patch', LINES.readerRemove, 1],
  ['NODE_OPTIONS read', 'get', LINES.readerRead, 2],
  ['delete channel lane-slack-a', 'delete', '-n channels delete communicationchannel lane-slack-a --ignore-not-found --timeout=20s', 1],
  ['delete secret cc-lane-slack-a-credentials', 'delete', '-n channels delete secret cc-lane-slack-a-credentials --ignore-not-found', 1],
  ['delete channel lane-slack-b', 'delete', '-n channels delete communicationchannel lane-slack-b --ignore-not-found --timeout=20s', 1],
  ['delete secret cc-lane-slack-b-credentials', 'delete', '-n channels delete secret cc-lane-slack-b-credentials --ignore-not-found', 1],
  ['delete secret fake-slack-provider-apps', 'delete', '-n channels delete secret fake-slack-provider-apps --ignore-not-found', 1],
  ['unset', 'set-env', LINES.unset, 1],
  ['control-api rollout', 'rollout-status', LINES.capiRollout, 1],
  ['root read', 'get', LINES.rootRead, 3],
  ['delete -f', 'delete', `delete -f ${path.join(laneRealDir, 'manifests.yaml')} --ignore-not-found --timeout=20s`, 1],
  ['delete configmap', 'delete', '-n channels delete configmap fake-slack-provider --ignore-not-found', 1],
  ['channel-reader revision read', 'get', LINES.crRevisionRead, 2],
  ['channel-reader rollout', 'rollout-status', LINES.crRollout, 1],
].map(([name, verbClass, line, occurrence]) => ({ name, verbClass, line, occurrence }))

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

// runLane: one lane run in stub mode A, or in `mode` with `files` in the stub
// directory. `during(run)` drives the case while the
// lane runs: run.waitMarker(n), run.signal(name), run.closeOutput(), run.exited().
async function runLane({ shell, actions = [], state = EMPTY_STATE, pipes = false, mode = 'A', files = {}, during }) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-lane-signal-'))
  const bin = path.join(work, 'bin')
  const stubDir = path.join(work, 'stub')
  const evidence = path.join(work, 'evidence')
  const tmp = path.join(work, 'tmp')
  for (const dir of [bin, stubDir, evidence, tmp]) fs.mkdirSync(dir)
  fs.copyFileSync(stubSource, path.join(bin, 'kubectl'))
  fs.chmodSync(path.join(bin, 'kubectl'), 0o755)
  fs.writeFileSync(path.join(stubDir, 'state.json'), JSON.stringify(state))
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(stubDir, name), text)
  fs.writeFileSync(path.join(stubDir, 'actions'), actions.map(line => `${line}\n`).join(''))
  const env = {
    HOME: process.env.HOME,
    PATH: `${bin}:${process.env.PATH}`,
    SLACK_LANE_STUB_DIR: stubDir,
    SLACK_LANE_STUB_TABLE: probeTablePath,
    SLACK_LANE_STUB_MODE: mode,
    SLACK_LANE_STUB_IMAGE: fakeImage,
    KUBECONTEXT: LANE_CONTEXT,
    MINIKUBE_PROFILE: LANE_CONTEXT,
    T2_HEALTHCHECK_KILL_GRACE_SECONDS: '300',
    SLACK_LANE_EVIDENCE_DIR: evidence,
    // A fixture password, and the developer's .env is not read.
    E2E_DISABLE_CANONICAL_DOTENV: 'true',
    ADMIN_PASSWORD: 'fixture-admin-password',
    TMPDIR: `${tmp}/`,
  }
  const outFd = fs.openSync(path.join(work, 'out.txt'), 'w')
  const child = spawn(shell, [lanePath], {
    detached: true,
    env,
    stdio: pipes ? ['ignore', 'pipe', 'pipe'] : ['ignore', outFd, outFd],
  })
  if (pipes) {
    child.stdout.on('data', chunk => fs.writeSync(outFd, chunk))
    child.stderr.on('data', chunk => fs.writeSync(outFd, chunk))
  }
  let exit = null
  const exited = new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      exit = { code, signal }
      resolve(exit)
    })
  })
  const run = {
    pid: child.pid,
    exited: () => exit !== null,
    signal: name => process.kill(-child.pid, name),
    closeOutput: () => {
      child.stdout.destroy()
      child.stderr.destroy()
    },
    async waitMarker(n, limit = 30_000) {
      const marker = path.join(stubDir, `marker-${n}`)
      for (let waited = 0; waited < limit; waited += 50) {
        if (fs.existsSync(marker)) {
          const pid = Number(fs.readFileSync(marker, 'utf8').trim())
          if (pid > 0) return pid
        }
        if (exit !== null) throw new Error(`the lane exited before marker-${n}`)
        await sleep(50)
      }
      throw new Error(`no marker-${n} after ${limit} ms`)
    },
  }
  let timer
  try {
    const watchdog = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`the lane did not exit within ${LANE_RUN_LIMIT_MS} ms`)), LANE_RUN_LIMIT_MS)
    })
    const [, result] = await Promise.all([
      during ? during(run) : Promise.resolve(),
      Promise.race([exited, watchdog]),
    ])
    clearTimeout(timer)
    const calls = fs
      .readFileSync(path.join(stubDir, 'calls.log'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => line.replace(new RegExp(`^(\\w+) --context ${LANE_CONTEXT} `), '$1 '))
    const runs = fs.readdirSync(evidence).filter(name => name.startsWith('run-'))
    assert.equal(runs.length, 1, 'one run directory')
    const cleanupLogPath = path.join(evidence, runs[0], 'cleanup.log')
    const cleanupLog = fs.existsSync(cleanupLogPath) ? fs.readFileSync(cleanupLogPath, 'utf8') : null
    const finalState = JSON.parse(fs.readFileSync(path.join(stubDir, 'state.json'), 'utf8'))
    fs.closeSync(outFd)
    const output = fs.readFileSync(path.join(work, 'out.txt'), 'utf8')
    const temporary = fs.readdirSync(tmp)
    fs.rmSync(work, { recursive: true, force: true })
    return { ...result, calls, cleanupLog, state: finalState, output, temporary }
  } catch (error) {
    clearTimeout(timer)
    if (exit === null) process.kill(-child.pid, 'SIGKILL')
    error.message += `\n(work directory kept: ${work})`
    throw error
  }
}

const count = (calls, entry) => calls.filter(line => line === entry).length
const againLines = cleanupLog => cleanupLog.split('\n').filter(line => line.endsWith(AGAIN)).length

function explain(result) {
  return `exit ${result.code} signal ${result.signal}\n--- stub log:\n${result.calls.join('\n')}\n--- cleanup.log:\n${result.cleanupLog}\n--- output:\n${result.output}`
}

// RESTORED for a mode A run, whose four run flags are all true at its end (a
// signal during setup may come before NODE_OPTIONS is set).
function assertRestored(result) {
  const why = explain(result)
  assert.equal(result.state.env, '', `the env value is removed\n${why}`)
  assert.equal(result.state.nodeOptions, '', `NODE_OPTIONS is removed\n${why}`)
  assert.deepEqual(result.state.objects, {}, `no lane object is left\n${why}`)
  assert.ok(result.calls.includes(`done ${LINES.capiRollout}`), `the control-api rollout completed\n${why}`)
  assert.ok(result.calls.includes(`done ${LINES.crRollout}`), `the channel-reader rollout completed\n${why}`)
}

function assertNoFailLine(result) {
  assert.ok(result.cleanupLog !== null, `cleanup.log exists\n${explain(result)}`)
  assert.equal(result.cleanupLog.includes(FAIL_LINE), false, `no FAIL line\n${explain(result)}`)
}

function assertEndedByCode(result, code) {
  assert.equal(result.signal, null, `the lane ends by an exit code, not by a signal\n${explain(result)}`)
  assert.equal(result.code, code, `exit code ${code}\n${explain(result)}`)
}

const probeRows = readProbeTable()
const shells = laneShells()

test('the probe table has the 40 rows the stub and these cases read', () => {
  assert.equal(probeRows.size, 40)
  for (const call of CLEANUP_CALLS) {
    for (const signal of ['HUP', 'INT', 'QUIT', 'TERM']) {
      assert.ok(probeRows.has(`${call.verbClass} ${signal} B`), `${call.verbClass} ${signal} B`)
    }
  }
})

function s22Cases() {
  const cases = []
  for (const call of CLEANUP_CALLS) cases.push({ call, signal: 'TERM' })
  for (const name of ['unset', 'root read', 'control-api rollout']) {
    const call = CLEANUP_CALLS.find(candidate => candidate.name === name)
    for (const signal of ['HUP', 'INT', 'QUIT']) cases.push({ call, signal })
  }
  return cases
}

test('S22: one graceful signal inside a cleanup call does not stop the restore', { concurrency: 6 }, async t => {
  const cases = s22Cases()
  assert.equal(cases.length, 23)
  await Promise.all(
    shells.flatMap(shell =>
      cases.map(({ call, signal }) => {
        const verdict = probeRows.get(`${call.verbClass} ${signal} B`)
        const survives = verdict === 'running'
        return t.test(`${shell}: ${signal} during ${call.name} (probe: ${verdict})`, async () => {
          let markerSeen = false
          let aliveAfterSignal = null
          const result = await runLane({
            shell,
            actions: [`block=3 ${call.occurrence} ${call.line}`],
            async during(run) {
              const stubPid = await run.waitMarker(1)
              markerSeen = true
              run.signal(`SIG${signal}`)
              if (survives) {
                await sleep(1000)
                aliveAfterSignal = !run.exited() && processAlive(stubPid)
              }
            },
          })
          const why = explain(result)
          assert.equal(markerSeen, true, 'witness: the marker existed before the signal')
          const starts = count(result.calls, `start ${call.line}`) - (call.occurrence - 1)
          const dones = count(result.calls, `done ${call.line}`) - (call.occurrence - 1)
          if (survives) {
            assert.equal(aliveAfterSignal, true, `witness: the lane and the call still run 1 s after the signal\n${why}`)
            assert.equal(starts, 1, `one start\n${why}`)
            assert.equal(dones, 1, `one done\n${why}`)
            assert.equal(againLines(result.cleanupLog), 0, `no second attempt\n${why}`)
          } else {
            assert.equal(starts, 2, `two starts\n${why}`)
            assert.equal(dones, 1, `one done\n${why}`)
            assert.equal(againLines(result.cleanupLog), 1, `one "running it again" line\n${why}`)
          }
          assertRestored(result)
          const unsetDone = result.calls.lastIndexOf(`done ${LINES.unset}`)
          assert.ok(unsetDone >= 0, `the unset is done\n${why}`)
          assert.ok(result.calls.lastIndexOf(`done ${LINES.rootRead}`) > unsetDone, `the root read is done after the unset\n${why}`)
          assertNoFailLine(result)
          assertEndedByCode(result, 2)
        })
      }),
    ),
  )
})

test('S22t, S22b, S22p: signals in both attempts, during setup, and with closed output', { concurrency: 6 }, async t => {
  const subtests = []
  for (const shell of shells) {
    subtests.push(
      t.test(`${shell}: S22t TERM in both attempts of the unset`, async () => {
        const markers = []
        const result = await runLane({
          shell,
          actions: [`block=3 1 ${LINES.unset}`, `block=3 2 ${LINES.unset}`],
          async during(run) {
            markers.push(await run.waitMarker(1))
            run.signal('SIGTERM')
            markers.push(await run.waitMarker(2))
            run.signal('SIGTERM')
          },
        })
        const why = explain(result)
        assert.equal(markers.length, 2, 'witness: two markers')
        assertEndedByCode(result, 2)
        assert.ok(result.cleanupLog.includes(FAIL_LINE), `FAIL line\n${why}`)
        assert.notEqual(result.state.env, '', `the env value is still set\n${why}`)
        assert.equal(count(result.calls, `start ${LINES.unset}`), 2, `two starts for the unset\n${why}`)
        assert.equal(count(result.calls, `done ${LINES.unset}`), 0, `no done for the unset\n${why}`)
      }),
    )
    for (const signal of ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM']) {
      subtests.push(
        t.test(`${shell}: S22b ${signal} during the setup rollout`, async () => {
          let markerSeen = false
          const result = await runLane({
            shell,
            actions: [`block=3 1 ${LINES.fakeRollout}`],
            async during(run) {
              await run.waitMarker(1)
              markerSeen = true
              run.signal(signal)
            },
          })
          assert.equal(markerSeen, true, 'witness: the marker')
          assertEndedByCode(result, EXIT_BY_SIGNAL[signal])
          assertRestored(result)
          assertNoFailLine(result)
        }),
      )
    }
    for (const withTerm of [true, false]) {
      subtests.push(
        t.test(`${shell}: S22p closed stdout and stderr, ${withTerm ? 'then TERM' : 'no signal'}`, async () => {
          let markerSeen = false
          const result = await runLane({
            shell,
            pipes: true,
            actions: [`block=3 1 ${LINES.fakeRollout}`],
            async during(run) {
              await run.waitMarker(1)
              markerSeen = true
              run.closeOutput()
              if (withTerm) run.signal('SIGTERM')
            },
          })
          const why = explain(result)
          assert.equal(markerSeen, true, 'witness: the marker')
          assert.ok(result.cleanupLog !== null && result.cleanupLog.length > 0, `witness: cleanup.log is not empty\n${why}`)
          // With stdout and stderr closed, bash reports the TERM-killed child on
          // the closed stderr, which raises SIGPIPE; bash runs the pending PIPE
          // trap (13) before the TERM trap (15), so both cases end with 141
          // under /bin/bash and bash 5.
          assertEndedByCode(result, 141)
          assertRestored(result)
          if (withTerm) {
            assert.ok(result.cleanupLog.includes(RESTORING), `cleanup.log holds the restoring line\n${why}`)
            assertNoFailLine(result)
          }
        }),
      )
    }
  }
  assert.equal(subtests.length, shells.length * 7)
  await Promise.all(subtests)
})

test('a signal during the access checks still removes the person, the grants and the session', { concurrency: 4 }, async t => {
  const { results, log, accepted, witness, fake } = await headRun()
  const files = {
    'replay.json': `${JSON.stringify(results)}\n`,
    'channel-reader.log': `${[...log, ...accepted, ...witness].join('\n')}\n`,
    'fake-slack-provider.log': fake,
  }
  const adminLine = '-n control-plane exec deployment/control-api -i -c control-api -- node -'
  // The user create is the fourth admin call; the second message comes after it.
  const points = [
    ['TERM during the user create', 'SIGTERM', `block=3 4 ${adminLine}`],
    ['INT during the second message', 'SIGINT', 'block=3 2 node /app/server.cjs admission'],
  ]
  const subtests = shells.flatMap(shell =>
    points.map(([name, signal, action]) =>
      t.test(`${shell}: ${name}`, async () => {
        const result = await runLane({
          shell,
          mode: 'C',
          files,
          state: { ...EMPTY_STATE, slackConnected: ['fake_bot_a', 'fake_bot_b'] },
          actions: [
            action,
            `revision=rev-lane 3 ${LINES.crRevisionRead}`,
            `revision=rev-before 5 ${LINES.crRevisionRead}`,
          ],
          async during(run) {
            await run.waitMarker(1, 60_000)
            run.signal(signal)
          },
        })
        const why = explain(result)
        assertEndedByCode(result, EXIT_BY_SIGNAL[signal])
        assert.equal(result.output.includes('LANE_EXIT='), false, `the lane was stopped\n${why}`)
        const { admission } = result.state
        assert.ok(admission.operations.includes('set-access workspace'), `witness: the channel was opened\n${why}`)
        assert.equal(admission.operations.at(-1), 'retire-user', why)
        assert.equal(admission.member, undefined, `the person is retired\n${why}`)
        assert.equal(admission.openedAt, undefined, `the grants are deleted\n${why}`)
        assert.deepEqual(result.temporary, [], `no session is left on disk\n${why}`)
        assertRestored(result)
        assertNoFailLine(result)
      })
    )
  )
  assert.equal(subtests.length, shells.length * 2)
  await Promise.all(subtests)
})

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
  const listener = server.serve(fixtureForRun, apps, 0)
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
  for (const delivery of deliveries) {
    const shifted = server.shiftEnvelope(delivery.payload, fixture.fixtureEpochSeconds, RUN_EPOCH)
    const id = server.slackProviderEventId(shifted)
    assert.ok(id.startsWith('slack:T00000001:C00000001:'), id)
    const event = shifted.event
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
    assert.deepEqual(cc.spec.slack, [
      { channelId: 'C00000001', workspaceId: 'T00000001', userIds: ['U00000001'] },
    ])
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
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address()
      probe.close(() => resolve(free))
    })
  })
  const child = spawn(process.execPath, [path.join(laneDir, 'server.cjs'), 'serve'], {
    env: { PATH: process.env.PATH, FIXTURE_PATH: path.join(laneDir, 'envelopes.json'), APPS_PATH: appsPath, PORT: String(port) },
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
async function runWithPreload(origin, script, { token = '', before = '' } = {}) {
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
  return JSON.parse(out)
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
  for (const event of ['auth.test', 'chat.postMessage', 'chat.update']) {
    assert.ok(fake.log().includes(`${JSON.stringify({ event, app: 'A', ok: true })}\n`), `${event}\n${fake.log()}`)
  }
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
  assert.ok(has({ event: 'chat.postMessage', app: 'B', ok: true }), fake.log())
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

// Replays with a reader stand-in that answers each delivery as the fixture
// expects, and builds channel-reader's log lines for the expected hand-offs:
// `log` has one Provider Event line per distinct Key (the receiving channel's
// namespace/name and the provider event id), and `accepted` one
// `accepted:<Key>` duplicate line per further hand-off of a Key (a twin of a
// message channel-reader already accepted). A test that expects red evaluates
// both lists, so it is red only for the reason it injects.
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
  return { results, log, accepted }
}

function scenarioId(results, name) {
  const ids = new Set(results.deliveries.filter(d => d.scenario === name).map(d => d.providerEventId))
  assert.equal(ids.size, 1, name)
  return [...ids][0]
}

const SCENARIO_1 = 'a mention of bot A reaches both apps, B first'
const SCENARIO_BARE_APPROVE = 'a bare /approve reaches both apps'

test('a run that matches every expectation is green', async () => {
  const { results, log, accepted } = await headRun()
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
  const text = [...otherRun, ...log, ...accepted].join('\n')
  const verdict = evaluator.evaluate(results, text)
  assert.equal(verdict.exitCode, 0, verdict.lines.join('\n'))
  const passes = verdict.lines.filter(line => line.startsWith('SCENARIO PASS'))
  assert.equal(passes.length, fixture.scenarios.length)
  assert.equal(evaluator.countProviderEvents(results, text), expected)
})

test('a shared dedupe key that drops one bot is a red scenario', async () => {
  const { results, log, accepted } = await headRun()
  const bare = results.deliveries.filter(d => d.scenario === 'a bare /approve reaches both apps')
  assert.equal(bare.length, 2)
  bare[1].verdict = 'ignored'
  const dropped = `[Main]   Provider Event: ${bare[1].providerEventId}`
  const withoutOne = [...log]
  withoutOne.splice(withoutOne.lastIndexOf(dropped), 1)
  const verdict = evaluator.evaluate(results, [...withoutOne, ...accepted].join('\n'))
  assert.equal(verdict.exitCode, 1)
  const red = verdict.lines.filter(line => line.startsWith('SCENARIO FAIL'))
  assert.equal(red.length, 1)
  assert.match(red[0], /bare \/approve.*expected handoff, reader answered ignored.*saw 1/)
})

test('a provider: Duplicate line for a run id is red, in both key forms', async () => {
  for (const prefix of ['provider:', 'provider:channels/lane-slack-a:']) {
    const { results, log, accepted } = await headRun()
    const id = scenarioId(results, SCENARIO_1)
    const line = `[Main] Duplicate provider message ignored: ${prefix}${id}`
    // One more line, next to the expected accepted: lines.
    const added = evaluator.evaluate(results, [...log, ...accepted, line].join('\n'))
    assert.equal(added.exitCode, 1, prefix)
    assert.ok(added.lines.some(l => /^Provider Event lines for this run: [1-9]/.test(l)))
    const addedRed = added.lines.filter(l => l.startsWith('SCENARIO FAIL'))
    assert.deepEqual(addedRed, [
      `SCENARIO FAIL: ${SCENARIO_1}: expected no provider: Duplicate provider message line, saw 1`,
    ])
    // The same line in place of the scenario's accepted: line: the duplicate
    // count stays the same, the prefix is what makes it red.
    const own = accepted.filter(l => l.endsWith(`:${id}`))
    assert.equal(own.length, 1)
    const swapped = accepted.filter(l => l !== own[0])
    const replaced = evaluator.evaluate(results, [...log, ...swapped, line].join('\n'))
    assert.equal(replaced.exitCode, 1, prefix)
    const replacedRed = replaced.lines.filter(l => l.startsWith('SCENARIO FAIL'))
    assert.deepEqual(replacedRed, [
      `SCENARIO FAIL: ${SCENARIO_1}: expected 1 accepted: Duplicate provider message line(s), saw 0; ` +
        'expected no provider: Duplicate provider message line, saw 1',
    ])
  }
})

test('accepted: Duplicate lines are green at the expected count, red with one more', async () => {
  const { results, log, accepted } = await headRun()
  const exact = evaluator.evaluate(results, [...log, ...accepted].join('\n'))
  assert.equal(exact.exitCode, 0, exact.lines.join('\n'))
  for (const scenario of fixture.scenarios.filter(s => s.expectAcceptDuplicates > 0)) {
    assert.ok(
      exact.lines.includes(
        `SCENARIO PASS: ${scenario.name} (${scenario.expectProviderEvents} Provider Event line(s), ` +
          `${scenario.expectAcceptDuplicates} accepted: Duplicate line(s))`
      ),
      scenario.name
    )
  }
  // One more accepted: line for a scenario that expects one, and for one that
  // expects none.
  const id1 = scenarioId(results, SCENARIO_1)
  const extra1 = accepted.find(l => l.endsWith(`:${id1}`))
  assert.ok(extra1)
  const red1 = evaluator.evaluate(results, [...log, ...accepted, extra1].join('\n'))
  assert.equal(red1.exitCode, 1)
  assert.deepEqual(red1.lines.filter(l => l.startsWith('SCENARIO FAIL')), [
    `SCENARIO FAIL: ${SCENARIO_1}: expected 1 accepted: Duplicate provider message line(s), saw 2`,
  ])
  const id2 = scenarioId(results, SCENARIO_BARE_APPROVE)
  const extra2 = `[Main] Duplicate provider message ignored: accepted:channels/lane-slack-a:${id2}`
  const red2 = evaluator.evaluate(results, [...log, ...accepted, extra2].join('\n'))
  assert.equal(red2.exitCode, 1)
  assert.deepEqual(red2.lines.filter(l => l.startsWith('SCENARIO FAIL')), [
    `SCENARIO FAIL: ${SCENARIO_BARE_APPROVE}: expected 0 accepted: Duplicate provider message line(s), saw 1`,
  ])
})

test('the known 400 is a red scenario, any other error status is a harness failure', async () => {
  const { results, log, accepted } = await headRun()
  const text = [...log, ...accepted].join('\n')
  const edit = results.deliveries.find(d => d.scenario === 'an edit reaches both apps')
  Object.assign(edit, { status: 400, body: { error: 'invalid_decision_payload' }, verdict: 'rejected' })
  const red = evaluator.evaluate(results, text)
  assert.equal(red.exitCode, 1)
  const redLines = red.lines.filter(line => line.startsWith('SCENARIO FAIL'))
  assert.equal(redLines.length, 1)
  assert.match(redLines[0], /^SCENARIO FAIL: an edit reaches both apps: #\d app [AB]: expected ignored, reader answered rejected \(400\)$/)
  Object.assign(edit, { status: 401, body: { error: 'invalid_provider_signature' }, verdict: 'unexpected' })
  const harness = evaluator.evaluate(results, text)
  assert.equal(harness.exitCode, 2)
  assert.ok(harness.lines.some(line => /HARNESS FAIL: .*status 401/.test(line)))
})

test('zero Provider Event lines is a harness failure, not a red scenario', async () => {
  const { results } = await headRun()
  const verdict = evaluator.evaluate(results, '[Main] Channel-reader handoff server listening on 8099\n')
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
  const noise = `[Main] Duplicate provider message ignored: accepted:channels/lane-slack-a:${id}`
  const cases = [
    [[own, noise, admitted], 'admitted'],
    [[own, noise, refused], 'refused'],
    [[other, admitted, own, refused], 'refused'],
    [[other, refused, own, admitted], 'admitted'],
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
  assert.equal(cases.length, 11)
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
  const { results, log, accepted } = await headRun()
  const files = {
    'replay.json': `${JSON.stringify(results)}\n`,
    'channel-reader.log': `${[...log, ...accepted].join('\n')}\n`,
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

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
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
    'A0000000A',
    'A0000000B',
    'U0000000A',
    'U0000000B',
    'B0000000A',
    'B0000000B',
  ])
  const contexts = allDeliveries().map(delivery => {
    const raw = delivery.payload.event_context.slice(2)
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

test('the lane objects give the fake provider and each channel the same per-run credentials', () => {
  const list = laneObjects.buildLaneObjects(fixture, {
    namespace: 'channels',
    hostRef: 'chatllm',
    readerOrigin: 'http://reader.example.test:8098',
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
  })
  assert.notEqual(
    JSON.parse(other.items[0].stringData['apps.json']).apps.A.token,
    apps.apps.A.token
  )
  assert.throws(
    () => laneObjects.buildLaneObjects(fixture, { namespace: 'channels', hostRef: '', readerOrigin: 'x' }),
    /hostRef is required/
  )
})

const evaluator = require(path.join(laneDir, 'evaluate.cjs'))

// Replays with a reader stand-in that answers each delivery as the fixture
// expects, and builds the channel-reader log of one Provider Event line per
// expected hand-off.
async function headRun() {
  const answers = { handoff: { ok: true }, ignored: { ok: true, ignored: true } }
  let i = 0
  const deliveries = allDeliveries()
  const post = async () => ({ status: 200, body: answers[deliveries[i++].expect] })
  const results = await server.replay(fixture, fakeAppsConfig(), RUN_EPOCH, post)
  const log = results.deliveries
    .filter(delivery => delivery.expect === 'handoff')
    .map(delivery => `[Main]   Provider Event: ${delivery.providerEventId}`)
  return { results, log }
}

test('a run that matches every expectation is green', async () => {
  const { results, log } = await headRun()
  const expected = fixture.scenarios.reduce((sum, s) => sum + s.expectProviderEvents, 0)
  assert.ok(expected > 0)
  assert.equal(log.length, expected)
  const otherRun = '[Main]   Provider Event: slack:T00000001:C00000001:not-this-run'
  const verdict = evaluator.evaluate(results, [otherRun, ...log].join('\n'))
  assert.equal(verdict.exitCode, 0, verdict.lines.join('\n'))
  const passes = verdict.lines.filter(line => line.startsWith('SCENARIO PASS'))
  assert.equal(passes.length, fixture.scenarios.length)
  assert.equal(evaluator.countProviderEvents(results, [otherRun, ...log].join('\n')), expected)
})

test('a shared dedupe key that drops one bot is a red scenario', async () => {
  const { results, log } = await headRun()
  const bare = results.deliveries.filter(d => d.scenario === 'a bare /approve reaches both apps')
  assert.equal(bare.length, 2)
  bare[1].verdict = 'ignored'
  const dropped = `[Main]   Provider Event: ${bare[1].providerEventId}`
  const withoutOne = [...log]
  withoutOne.splice(withoutOne.lastIndexOf(dropped), 1)
  const verdict = evaluator.evaluate(results, withoutOne.join('\n'))
  assert.equal(verdict.exitCode, 1)
  const red = verdict.lines.filter(line => line.startsWith('SCENARIO FAIL'))
  assert.equal(red.length, 1)
  assert.match(red[0], /bare \/approve.*expected handoff, reader answered ignored.*saw 1/)
})

test('a Duplicate line for a run id is red, whatever the key prefix', async () => {
  for (const prefix of ['provider:', 'provider:channels/lane-slack-b:']) {
    const { results, log } = await headRun()
    const id = results.deliveries.find(d => d.expect === 'handoff').providerEventId
    const line = `[Main] Duplicate provider message ignored: ${prefix}${id}`
    const verdict = evaluator.evaluate(results, [...log, line].join('\n'))
    assert.equal(verdict.exitCode, 1, prefix)
    assert.ok(verdict.lines.some(l => /no Duplicate provider message line, saw 1/.test(l)))
    assert.ok(verdict.lines.some(l => /^Provider Event lines for this run: [1-9]/.test(l)))
  }
})

test('the known 400 is a red scenario, any other error status is a harness failure', async () => {
  const { results, log } = await headRun()
  const edit = results.deliveries.find(d => d.scenario === 'an edit reaches both apps')
  Object.assign(edit, { status: 400, body: { error: 'invalid_decision_payload' }, verdict: 'rejected' })
  const red = evaluator.evaluate(results, log.join('\n'))
  assert.equal(red.exitCode, 1)
  Object.assign(edit, { status: 401, body: { error: 'invalid_provider_signature' }, verdict: 'unexpected' })
  const harness = evaluator.evaluate(results, log.join('\n'))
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

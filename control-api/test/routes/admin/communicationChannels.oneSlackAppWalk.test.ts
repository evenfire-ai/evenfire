import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Express } from 'express'
import { ApiException } from '@kubernetes/client-node'
import { once } from 'node:events'
import { Agent, type Server, createServer } from 'node:http'
import request from 'supertest'
import { config } from '../../../src/config.js'
import { clerumErrorHandler } from '../../../src/http/errorHandler.js'
import type { K8sGateway } from '../../../src/k8s.js'
import { createAdminResourcesRouter } from '../../../src/routes/admin/resources.js'
import { type FakeSlackAuthTest, startFakeSlackAuthTest } from '../../helpers/fakeSlackAuthTest.js'
import { fixtureBotToken, slackSpec } from '../../helpers/fakeSlackChannelCluster.js'

// A channel DELETE also disables the channel's account rows: a database with
// no rows answers those statements.
vi.mock('../../../src/db.js', async importOriginal => {
  const query = async () => ({ rows: [], rowCount: 0 })
  return {
    ...(await importOriginal<typeof import('../../../src/db.js')>()),
    pool: { query },
    withTransaction: (work: (db: { query: typeof query }) => Promise<unknown>) => work({ query }),
  }
})

/**
 * No sequence of admin requests, one at a time and without Kubernetes
 * failures, ends with two channels that have Slack on and hold bot tokens of
 * one Slack app.
 *
 * The walk starts from an empty cluster and sends every operation of a fixed
 * set to every state it reaches, through the real admin routes and the real
 * one-app check, with a fake Slack that knows two apps. The cluster is kept in
 * this file because it has to store what the real replace stores: an absent
 * `spec` leaves the channel without one.
 */

type ChannelName = 'x' | 'y'
type AppName = 'A' | 'B'
type SecretData = Record<string, string>
/** What is stored for one channel name: its object, and its own Secret. */
type Stored = { channel: { spec?: Record<string, unknown> } | null; secret: SecretData | null }
type ClusterState = Record<ChannelName, Stored>

type Operation = {
  label: string
  method: 'delete' | 'post' | 'put'
  path: string
  body?: Record<string, unknown>
}

const NAMESPACE = 'channels'
const NAMES: ChannelName[] = ['x', 'y']
const APPS: AppName[] = ['A', 'B']
const WORKSPACE = 'T0FIXTURE1'
const BOT_USERS: Record<AppName, string> = { A: 'U0BOTA00001', B: 'U0BOTB00002' }
const SPEC_REQUIRED = { errors: [{ field: 'spec', message: 'spec is required' }] }
const MAX_REQUESTS = 40_000

const secretName = (name: ChannelName) => `cc-${name}-credentials`
const emptyState = (): ClusterState => ({
  x: { channel: null, secret: null },
  y: { channel: null, secret: null },
})
const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64')

function kubernetesError(status: number, reason: string): ApiException<unknown> {
  return new ApiException(
    status,
    reason,
    { kind: 'Status', apiVersion: 'v1', status: 'Failure', message: reason, reason, code: status },
    { 'content-type': 'application/json' }
  )
}
const notFound = () => kubernetesError(404, 'NotFound')
const alreadyExists = () => kubernetesError(409, 'AlreadyExists')

/** The gateway methods the channel and credentials routes call, over `state`. */
function walkCluster() {
  let state = emptyState()

  const stored = (name: string): Stored => {
    const entry = state[name as ChannelName]
    if (!entry) throw new Error(`the walk has no channel ${name}`)
    return entry
  }
  const ownerOf = (secret: string): Stored => {
    const owner = NAMES.find(name => secretName(name) === secret)
    if (!owner) throw new Error(`the walk has no Secret ${secret}`)
    return state[owner]
  }
  const channelObject = (name: string) => ({
    metadata: { name, namespace: NAMESPACE, uid: `uid-${name}`, resourceVersion: '1' },
    ...structuredClone(stored(name).channel),
  })
  const secretMetadata = (name: string) => ({
    name,
    namespace: NAMESPACE,
    uid: `uid-${name}`,
    resourceVersion: '1',
  })
  const encode = (data: SecretData = {}) =>
    Object.fromEntries(Object.entries(data).map(([key, value]) => [key, b64(value)]))

  const gateway = {
    async listResource(plural: string, namespace: string) {
      if (plural !== 'communicationchannels' || namespace !== NAMESPACE) {
        throw new Error(`unexpected list of ${plural} in ${namespace}`)
      }
      return NAMES.filter(name => state[name].channel).map(channelObject)
    },
    async getResource(_plural: string, name: string) {
      if (!stored(name).channel) throw notFound()
      return channelObject(name)
    },
    async createResource(
      _plural: string,
      body: { metadata: { name: string }; spec?: Record<string, unknown> }
    ) {
      const entry = stored(body.metadata.name)
      if (entry.channel) throw alreadyExists()
      entry.channel = structuredClone({ spec: body.spec })
      return channelObject(body.metadata.name)
    },
    async updateResource(_plural: string, name: string, body: { spec?: Record<string, unknown> }) {
      const entry = stored(name)
      if (!entry.channel) throw notFound()
      entry.channel = structuredClone({ spec: body.spec })
      return channelObject(name)
    },
    async mutateResource(
      _plural: string,
      name: string,
      mutate: (current: { spec?: Record<string, unknown> }) => { spec: Record<string, unknown> }
    ) {
      const entry = stored(name)
      if (!entry.channel) throw notFound()
      entry.channel = structuredClone({ spec: mutate(channelObject(name)).spec })
      return channelObject(name)
    },
    async deleteResource(_plural: string, name: string) {
      const entry = stored(name)
      if (!entry.channel) throw notFound()
      entry.channel = null
      return { status: 'Success' }
    },
    async getSecret(name: string) {
      const { secret } = ownerOf(name)
      if (!secret) throw notFound()
      return { metadata: secretMetadata(name), data: { ...secret } }
    },
    async createSecret(req: { name: string; stringData?: SecretData }) {
      const entry = ownerOf(req.name)
      if (entry.secret) throw alreadyExists()
      entry.secret = encode(req.stringData)
      return { metadata: secretMetadata(req.name) }
    },
    async mergeSecret(req: { name: string; stringData?: SecretData }) {
      const entry = ownerOf(req.name)
      if (!entry.secret) throw notFound()
      entry.secret = { ...entry.secret, ...encode(req.stringData) }
      return {}
    },
    async removeSecretKey(req: { name: string; key: string }) {
      const entry = ownerOf(req.name)
      if (!entry.secret) throw notFound()
      const { [req.key]: _removed, ...rest } = entry.secret
      entry.secret = rest
      return {}
    },
    async deleteSecret(name: string) {
      const entry = ownerOf(name)
      if (!entry.secret) throw notFound()
      entry.secret = null
    },
  }

  const app: Express = express()
  app.use(express.json())
  app.use(createAdminResourcesRouter(gateway as unknown as K8sGateway))
  app.use(clerumErrorHandler)

  return {
    app,
    snapshot: () => structuredClone(state),
    restore(next: ClusterState) {
      state = structuredClone(next)
    },
  }
}

/** One key per state, whatever the order in which its properties were written. */
function stateKey(state: ClusterState): string {
  return JSON.stringify(state, (_key, value: unknown) =>
    value === null || typeof value !== 'object' || Array.isArray(value)
      ? value
      : Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
  )
}

describe('one Slack app per External channel over every request sequence', () => {
  let fake: FakeSlackAuthTest
  let previousSlackApiRoot: string
  let server: Server
  let cluster: ReturnType<typeof walkCluster>
  // One kept-alive connection: a new connection per request would use up the
  // ephemeral ports of the machine during the walk.
  const connection = new Agent({ keepAlive: true, maxSockets: 1 })
  const tokens: Record<AppName, string> = {
    A: fixtureBotToken('app-a'),
    B: fixtureBotToken('app-b'),
  }
  const signingSecret = `fixture-signing-${Date.now()}`
  const telegramToken = `fixture-telegram-${Date.now()}`

  beforeAll(async () => {
    fake = await startFakeSlackAuthTest()
    previousSlackApiRoot = config.workflowApprovalSlackApiRoot
    config.workflowApprovalSlackApiRoot = fake.baseUrl
    cluster = walkCluster()
    server = createServer(cluster.app)
    server.listen(0)
    await once(server, 'listening')
  })

  afterAll(async () => {
    config.workflowApprovalSlackApiRoot = previousSlackApiRoot
    connection.destroy()
    await new Promise<void>((resolve, reject) =>
      server.close(err => (err ? reject(err) : resolve()))
    )
    await fake.close()
  })

  beforeEach(() => {
    fake.reset()
    for (const app of APPS) fake.identity(tokens[app], WORKSPACE, BOT_USERS[app])
    cluster.restore(emptyState())
  })

  const credentials = (app: AppName) => ({
    'slack-bot-token': tokens[app],
    'slack-signing-secret': signingSecret,
    'telegram-bot-token': telegramToken,
  })

  async function send(operation: Operation) {
    const pending = request(server)[operation.method](operation.path).agent(connection)
    return operation.body === undefined ? pending : pending.send(operation.body)
  }

  const channelPath = (name: ChannelName) => `/admin/communicationchannels/${name}`
  const credentialsPath = (name: ChannelName) => `/admin/communication-channels/${name}/credentials`

  const put = (name: ChannelName, label: string, body: Record<string, unknown>): Operation => ({
    label: `PUT ${name} with ${label}`,
    method: 'put',
    path: channelPath(name),
    body,
  })
  const post = (name: ChannelName, label: string, body: Record<string, unknown>): Operation => ({
    label: `POST ${name} with ${label}`,
    method: 'post',
    path: '/admin/communicationchannels',
    body: { metadata: { name }, ...body },
  })

  function operationsOf(name: ChannelName): Operation[] {
    const specs: Array<[string, Record<string, unknown>]> = [
      ['a Slack spec', slackSpec({ flag: true })],
      [
        'a Telegram spec',
        {
          hostRef: 'agent-a',
          telegram: [{ channelId: '-1001', chatType: 'group', userIds: ['123'] }],
        },
      ],
      ['spec {}', {}],
    ]
    const references: Array<[string, Record<string, unknown>]> = [
      ['no reference', {}],
      ['its own reference', { credentialsSecretRef: { name: secretName(name) } }],
      ['reference null', { credentialsSecretRef: null }],
      ['reference {}', { credentialsSecretRef: {} }],
    ]

    return [
      ...specs.flatMap(([specLabel, spec]) =>
        references.flatMap(([referenceLabel, reference]) => {
          const label = `${specLabel} and ${referenceLabel}`
          const body = { spec: { ...spec, ...reference } }
          return [put(name, label, body), post(name, label, body)]
        })
      ),
      ...specs.flatMap(([specLabel, spec]) =>
        APPS.map(app =>
          post(name, `${specLabel} and a token of app ${app}`, {
            spec,
            credentials: credentials(app),
          })
        )
      ),
      ...APPS.map(
        (app): Operation => ({
          label: `credentials PUT ${name} with a token of app ${app}`,
          method: 'put',
          path: credentialsPath(name),
          body: { 'slack-bot-token': tokens[app] },
        })
      ),
      {
        label: `DELETE the Slack bot token of ${name}`,
        method: 'delete',
        path: `${credentialsPath(name)}/slack-bot-token`,
      },
      { label: `DELETE ${name}`, method: 'delete', path: channelPath(name) },
      put(name, 'body {}', {}),
      ...[null, 'x', [], 7].map(spec => put(name, `spec ${JSON.stringify(spec)}`, { spec })),
      post(name, 'no spec', {}),
      post(name, 'no spec and a token of app A', { credentials: credentials('A') }),
    ]
  }

  /** Whether the stored spec has Slack on: a non-empty `slack` list or any Slack setting. */
  function hasSlackOn(spec: Record<string, unknown> | undefined): boolean {
    if (!spec) return false
    if (Array.isArray(spec.slack) && spec.slack.length > 0) return true
    const settings = spec.slackSettings
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false
    return ['workspaceId', 'botHandle', 'replyOnlyWhenMentioned', 'replyInThreads'].some(
      key => (settings as Record<string, unknown>)[key] !== undefined
    )
  }

  /**
   * The app of the bot token a stored channel holds through its reference,
   * when the channel has Slack on.
   */
  function appHeldBy(state: ClusterState, name: ChannelName): AppName | null {
    const spec = state[name].channel?.spec
    if (!hasSlackOn(spec)) return null
    const reference = spec?.credentialsSecretRef as { name?: string } | null | undefined
    const owner = NAMES.find(candidate => secretName(candidate) === reference?.name)
    const token = owner && state[owner].secret?.['slack-bot-token']
    return APPS.find(app => b64(tokens[app]) === token) ?? null
  }

  function sharesOneApp(state: ClusterState): boolean {
    const held = appHeldBy(state, 'x')
    return held !== null && held === appHeldBy(state, 'y')
  }

  it('the sequence that detached a token is refused at its second step', async () => {
    const slackCreate = (name: ChannelName) =>
      post(name, 'a Slack spec and a token of app A', {
        spec: slackSpec({ flag: true }),
        credentials: credentials('A'),
      })

    const createdX = await send(slackCreate('x'))
    expect(createdX.status).toBe(201)
    const afterCreate = cluster.snapshot()
    expect(appHeldBy(afterCreate, 'x')).toBe('A')

    const detach = await send(put('x', 'body {}', {}))
    expect(detach.status).toBe(422)
    expect(detach.body).toEqual(SPEC_REQUIRED)
    expect(cluster.snapshot()).toEqual(afterCreate)

    const createdY = await send(slackCreate('y'))
    expect(createdY.status).toBe(409)
    expect(createdY.body).toMatchObject({
      code: 'slack_app_shared',
      conflictingChannels: [`${NAMESPACE}/x`],
    })
    expect(cluster.snapshot()).toEqual(afterCreate)

    // The two creates asked Slack; the spec PUT does not.
    const slackRequests = fake.requests.length
    expect(slackRequests).toBeGreaterThan(0)
    const settings = { flag: false, botHandle: 'Renamed Fixture Bot' }
    const saved = await send(put('x', 'a Slack spec', { spec: slackSpec(settings) }))
    expect(saved.status).toBe(200)
    expect(fake.requests).toHaveLength(slackRequests)
    expect(cluster.snapshot().x.channel?.spec).toEqual(
      slackSpec({ ...settings, secret: secretName('x') })
    )
  })

  it('no sequence of requests through the channel and credentials routes ends with two channels on one Slack app', async () => {
    const operations = NAMES.flatMap(operationsOf)

    /** Every state reached, with the request that first led to it. */
    const reached = new Map<string, { from: string | null; label: string }>()
    const answers = new Map<string, number>()
    const count = (answer: string) => answers.set(answer, (answers.get(answer) ?? 0) + 1)
    const start = emptyState()
    const queue: ClusterState[] = [start]
    reached.set(stateKey(start), { from: null, label: 'the empty cluster' })
    let requests = 0
    let sharing: string[] = []

    /** The requests that led from the empty cluster to a state. */
    const pathTo = (key: string): string[] => {
      const step = reached.get(key)
      return step?.from == null ? [] : [...pathTo(step.from), step.label]
    }

    walk: for (let state = queue.shift(); state; state = queue.shift()) {
      const from = stateKey(state)
      for (const operation of operations) {
        if (requests >= MAX_REQUESTS) break walk
        cluster.restore(state)
        const res = await send(operation)
        requests += 1
        const answer = `${operation.method} ${res.status}`
        count(answer)
        if (res.body?.code) count(`${answer} ${res.body.code}`)
        if (JSON.stringify(res.body) === JSON.stringify(SPEC_REQUIRED)) {
          count(`${answer} spec is required`)
        }
        const next = cluster.snapshot()
        const key = stateKey(next)
        if (reached.has(key)) continue
        reached.set(key, { from, label: `${operation.label} (${res.status})` })
        if (sharesOneApp(next)) {
          sharing = pathTo(key)
          break walk
        }
        queue.push(next)
      }
    }

    // First, so that a sharing is reported as the requests that led to it.
    expect(sharing).toEqual([])
    expect(requests).toBeLessThan(MAX_REQUESTS)
    // Witnesses: the walk covered many states, and each kind of answer occurred.
    expect(reached.size).toBeGreaterThan(100)
    expect(requests).toBe(reached.size * operations.length)
    // Slack always answers here, so a 5xx is a call the fake cluster lacks.
    expect([...answers.keys()].filter(answer => / 5\d\d/.test(answer))).toEqual([])
    for (const answer of [
      'post 201',
      'post 409 slack_app_shared',
      'post 422 spec is required',
      'put 200',
      'put 409 slack_app_shared',
      'put 422 spec is required',
      'delete 200',
    ]) {
      expect(answers.get(answer) ?? 0, answer).toBeGreaterThan(0)
    }
  }, 120_000)
})

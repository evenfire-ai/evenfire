import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { config } from '../../../src/config.js'
import { type FakeSlackAuthTest, startFakeSlackAuthTest } from '../../helpers/fakeSlackAuthTest.js'
import {
  fakeSlackChannelCluster,
  fixtureBotToken,
  slackSpec,
} from '../../helpers/fakeSlackChannelCluster.js'

/**
 * Body rule for CommunicationChannel writes: a create or a PUT whose body
 * carries no `spec` object answers 422 before anything is read or written. A
 * PUT without it would replace the stored spec, `credentialsSecretRef`
 * included, by nothing.
 */

const SPEC_REQUIRED = { errors: [{ field: 'spec', message: 'spec is required' }] }
const ALIASES = ['/admin/communicationchannels', '/admin/communication-channels']
const WORKSPACE = 'T0FIXTURE1'
const BOT_A = 'U0BOTA00001'
const BOT_B = 'U0BOTB00002'

/** Every body part that is not a `spec` object; the first one has no `spec` key. */
const NOT_A_SPEC: Array<[string, { spec?: unknown }]> = [
  ['no spec', {}],
  ['spec null', { spec: null }],
  ["spec 'x'", { spec: 'x' }],
  ["spec ''", { spec: '' }],
  ['spec 7', { spec: 7 }],
  ['spec 0', { spec: 0 }],
  ['spec false', { spec: false }],
  ['spec []', { spec: [] }],
]
const CASES = ALIASES.flatMap(path => NOT_A_SPEC.map(([label, body]) => ({ path, label, body })))

let fake: FakeSlackAuthTest
let previousSlackApiRoot: string

beforeAll(async () => {
  fake = await startFakeSlackAuthTest()
  previousSlackApiRoot = config.workflowApprovalSlackApiRoot
  config.workflowApprovalSlackApiRoot = fake.baseUrl
})

afterAll(async () => {
  config.workflowApprovalSlackApiRoot = previousSlackApiRoot
  await fake.close()
})

beforeEach(() => {
  fake.reset()
})

/** The fake cluster, plus the `mergeSecret` a credentials PUT calls. */
function clusterWithMergeSecret() {
  const cluster = fakeSlackChannelCluster()
  const mergeSecret = vi.fn(async () => ({}))
  Object.assign(cluster.gateway, { mergeSecret })
  return { cluster, mergeSecret }
}

function slackCredentials(botToken: string) {
  return { 'slack-bot-token': botToken, 'slack-signing-secret': `fixture-signing-${Date.now()}` }
}

describe('CommunicationChannel body rule', () => {
  it.each(CASES)(
    'a channel PUT without a spec object answers 422 and reads and writes nothing ($path, $label)',
    async ({ path, body }) => {
      const { cluster, mergeSecret } = clusterWithMergeSecret()
      cluster.addSlackSecret('cc-a-credentials', fixtureBotToken('a'))
      cluster.addChannel('a', slackSpec({ flag: true, secret: 'cc-a-credentials' }))
      const storedSecret = await cluster.gateway.getSecret('cc-a-credentials')
      cluster.gateway.getSecret.mockClear()
      const storedChannel = structuredClone(cluster.channel('a'))

      const refused = await request(cluster.app()).put(`${path}/a`).send(body)

      expect(refused.status).toBe(422)
      expect(refused.body).toEqual(SPEC_REQUIRED)
      expect(cluster.gateway.getResource).not.toHaveBeenCalled()
      expect(cluster.gateway.getSecret).not.toHaveBeenCalled()
      expect(cluster.gateway.updateResource).not.toHaveBeenCalled()
      expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
      expect(mergeSecret).not.toHaveBeenCalled()
      expect(fake.requests).toHaveLength(0)
      expect(cluster.channel('a')).toEqual(storedChannel)
      expect(await cluster.gateway.getSecret('cc-a-credentials')).toEqual(storedSecret)

      // Witnesses: the same channel accepts a PUT with a spec object, and a
      // token sent for it reaches the fake Slack.
      const saved = await request(cluster.app())
        .put(`${path}/a`)
        .send({ spec: slackSpec({ flag: false }) })
      expect(saved.status).toBe(200)
      expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
      const rotatedToken = fixtureBotToken('a-rotated')
      fake.identity(rotatedToken, WORKSPACE, BOT_B)
      const rotated = await request(cluster.app())
        .put('/admin/communication-channels/a/credentials')
        .send({ 'slack-bot-token': rotatedToken })
      expect(rotated.status).toBe(200)
      expect(mergeSecret).toHaveBeenCalledOnce()
      expect(fake.requests).toHaveLength(1)
    }
  )

  it.each(
    CASES.flatMap(entry => [
      { ...entry, envelope: 'without credentials' },
      { ...entry, envelope: 'with credentials' },
    ])
  )(
    'a channel create without a spec object answers 422 and creates nothing ($path, $label, $envelope)',
    async ({ path, body, envelope }) => {
      const { cluster } = clusterWithMergeSecret()
      const token = fixtureBotToken('new')
      fake.identity(token, WORKSPACE, BOT_A)
      const credentials = slackCredentials(token)

      const refused = await request(cluster.app())
        .post(path)
        .send({
          metadata: { name: 'new' },
          ...body,
          ...(envelope === 'with credentials' ? { credentials } : {}),
        })

      expect(refused.status).toBe(422)
      expect(refused.body).toEqual(SPEC_REQUIRED)
      expect(cluster.gateway.createSecret).not.toHaveBeenCalled()
      expect(cluster.gateway.createResource).not.toHaveBeenCalled()
      expect(cluster.gateway.getSecret).not.toHaveBeenCalled()
      expect(cluster.gateway.listResource).not.toHaveBeenCalled()
      expect(fake.requests).toHaveLength(0)

      // Witness: the same create with a spec object is checked and stored.
      const created = await request(cluster.app())
        .post(path)
        .send({ metadata: { name: 'new' }, spec: slackSpec({ flag: true }), credentials })
      expect(created.status).toBe(201)
      expect(cluster.gateway.createSecret).toHaveBeenCalledOnce()
      expect(cluster.gateway.createResource).toHaveBeenCalledOnce()
      expect(fake.requests.length).toBeGreaterThan(0)
    }
  )

  it('a channel create with an invalid name and no spec answers the name error first', async () => {
    const { cluster } = clusterWithMergeSecret()

    const invalidName = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({ metadata: { name: 'Not A Name' } })
    expect(invalidName.status).toBe(422)
    expect(invalidName.body.error).toBe('invalid_name')
    expect(invalidName.body).not.toEqual(SPEC_REQUIRED)

    const validName = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({ metadata: { name: 'a-name' } })
    expect(validName.status).toBe(422)
    expect(validName.body).toEqual(SPEC_REQUIRED)
  })

  it('spec {} stays allowed on create and on PUT', async () => {
    const { cluster } = clusterWithMergeSecret()

    const created = await request(cluster.app())
      .post('/admin/communicationchannels')
      .send({ metadata: { name: 'empty' }, spec: {} })
    expect(created.status).toBe(201)
    expect(cluster.gateway.createResource).toHaveBeenCalledOnce()

    const saved = await request(cluster.app())
      .put('/admin/communicationchannels/empty')
      .send({ spec: {} })
    expect(saved.status).toBe(200)
    expect(cluster.gateway.updateResource).toHaveBeenCalledOnce()
  })

  it('a PUT without a spec object to a channel that does not exist answers 422, not 404', async () => {
    const { cluster } = clusterWithMergeSecret()

    const withoutSpec = await request(cluster.app())
      .put('/admin/communicationchannels/missing')
      .send({})
    expect(withoutSpec.status).toBe(422)
    expect(withoutSpec.body).toEqual(SPEC_REQUIRED)
    expect(cluster.gateway.getResource).not.toHaveBeenCalled()
    expect(cluster.gateway.updateResource).not.toHaveBeenCalled()

    // Witness: with a spec object, the missing channel is what the answer names.
    const withSpec = await request(cluster.app())
      .put('/admin/communicationchannels/missing')
      .send({ spec: slackSpec({ flag: true }) })
    expect(withSpec.status).toBe(404)
  })
})

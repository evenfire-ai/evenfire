import { beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import request from 'supertest'
import type { SlackAuthTestResult } from '../src/services/slackAuthTest.js'
import type { SlackAppPerChannelVerdict } from '../src/services/slackSharedWorkspaceCheck.js'
import { channelSaveCluster } from './helpers/channelSaveCluster.js'

/**
 * The Control UI reads the same file: each answer below comes from the real
 * route, and the page picks its text by these names and values. The database,
 * the verdict of the Slack app check and Slack's answer about the bot token are
 * replaced.
 */
type Answer = { status: number; body: Record<string, unknown> }
const contract = JSON.parse(
  readFileSync(
    new URL('../../tests/contracts/communication-channel-access-save.json', import.meta.url),
    'utf8'
  )
) as { accepted: Answer; refusals: Record<string, Answer> }

type Spec = Record<string, unknown>
type Exchange = { body: { spec: Spec }; answer: Answer }
/** The page builds the same bodies in its own contract test. */
const visit = JSON.parse(
  readFileSync(
    new URL('../../tests/contracts/communication-channel-settings-save.json', import.meta.url),
    'utf8'
  )
) as {
  stored: { spec: Spec }
  save: Exchange
  confirmed: { channelId: string }
  deletion: Exchange
}

const state = vi.hoisted(() => ({
  missing: new Set<string>(),
  slackVerdict: { kind: 'unique' } as SlackAppPerChannelVerdict,
  slackAnswer: null as SlackAuthTestResult | null,
}))

vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  pool: {
    query: async (_sql: string, [ids]: [string[]]) => ({
      rows: ids.filter(id => !state.missing.has(id)).map(id => ({ id })),
    }),
  },
  withTransaction: async (work: (db: unknown) => Promise<unknown>) =>
    work({ query: async () => ({ rows: [], rowCount: 0 }) }),
}))
vi.mock('../src/services/directory/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/directory/index.js')>()),
  grantAgentAdditively: async () => ({ usersGranted: 7, teamsGranted: 0 }),
}))
vi.mock('../src/services/slackSharedWorkspaceCheck.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/slackSharedWorkspaceCheck.js')>()),
  checkAttachedSlackApp: async () => state.slackVerdict,
}))
vi.mock('../src/services/slackAuthTest.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/slackAuthTest.js')>()),
  slackAuthTest: async () => {
    if (!state.slackAnswer) throw new Error('this save must not ask Slack')
    return state.slackAnswer
  },
}))

const STORED = { hostRef: 'agent-a', access: { mode: 'members', users: [], teams: [] } }
const BASE = { hostRef: 'agent-a', ...STORED.access }
const SPEC = { hostRef: 'agent-a' }
const OPEN = { spec: SPEC, accessChange: { base: BASE, access: { mode: 'workspace' } } }

let cluster: ReturnType<typeof channelSaveCluster>

beforeEach(() => {
  state.missing = new Set()
  state.slackVerdict = { kind: 'unique' }
  state.slackAnswer = null
  cluster = channelSaveCluster()
  cluster.addHost('agent-a')
  cluster.addChannel('support', STORED)
})

const put = (body: object) =>
  request(cluster.app()).put('/admin/communication-channels/support').send(body)

/** Opens a Slack channel whose stored bot token Slack answers with `answer`. */
async function openSlackChannel(answer: SlackAuthTestResult): Promise<Answer> {
  // Stored without Slack, so its token is not checked until the save opens it.
  const created = await request(cluster.app())
    .post('/admin/communication-channels')
    .send({
      metadata: { name: 'slack-support' },
      spec: STORED,
      credentials: {
        'slack-bot-token': `fixture-${randomUUID()}`,
        'slack-signing-secret': 'fixture-signing',
      },
    })
  expect(created.status).toBe(201)
  state.slackAnswer = answer
  return request(cluster.app())
    .put('/admin/communication-channels/slack-support')
    .send({ ...OPEN, spec: { ...SPEC, slackSettings: { botHandle: 'Evenfire' } } })
}

const { userIds, teamIds } = contract.refusals.access_subject_not_found!.body as {
  userIds: string[]
  teamIds: string[]
}
/** For each refusal of the contract, a save that gets it. */
const refusedSaves: Record<string, () => PromiseLike<Answer>> = {
  access_base_changed: () =>
    put({ ...OPEN, accessChange: { ...OPEN.accessChange, base: { ...BASE, users: userIds } } }),
  access_change_required: () => put({ spec: { ...SPEC, access: { mode: 'workspace' } } }),
  resource_changed: () => {
    cluster.on('replace', 'before', () => cluster.setSpec('support', STORED))
    return put(OPEN)
  },
  access_subject_not_found: () => {
    state.missing = new Set([...userIds, ...teamIds])
    const access = { mode: 'members', users: userIds, teams: teamIds }
    return put({
      spec: SPEC,
      accessChange: { base: BASE, access, grantUsers: userIds, grantTeams: teamIds },
    })
  },
  communication_channel_crd_outdated: () => {
    cluster.useCrdWithoutAccessMode()
    return put(OPEN)
  },
  slack_app_check_unavailable: () => {
    state.slackVerdict = { kind: 'slackUnavailable', unansweredChannels: [] }
    return put(OPEN)
  },
  slack_email_permission_required: () =>
    openSlackChannel({ ok: true, userId: 'U1', teamId: 'T1', scopes: ['chat:write'] }),
  slack_email_permission_check_unavailable: () =>
    openSlackChannel({
      ok: false,
      providerError: 'timeout',
      httpStatus: null,
      retryAfterSeconds: null,
    }),
  settings_base_changed: () =>
    put({ spec: SPEC, accessChange: {}, settingsBase: { slackSettings: { botHandle: 'Old' } } }),
  provider_has_conversations: () => {
    cluster.setSpec('support', {
      ...STORED,
      telegram: [{ channelId: '-1', chatType: 'group' }],
    })
    return put({ spec: SPEC, accessChange: {}, settingsBase: {} })
  },
}

describe('a visit to the edit page', () => {
  /** Kubernetes sets the rest of the metadata, and it changes on every write. */
  const answered = ({ status, body }: Answer) => {
    const { name } = body.metadata as { name: string }
    return { status, body: { ...body, metadata: { name } } }
  }

  it('stores the settings of the save and deletes only the named conversation', async () => {
    cluster.setSpec('support', visit.stored.spec)

    const saved = await put(visit.save.body)
    expect(answered(saved)).toEqual(visit.save.answer)
    expect(cluster.spec('support')).toEqual(visit.save.answer.body.spec)

    const telegram = [...(saved.body.spec.telegram as unknown[]), visit.confirmed]
    cluster.setSpec('support', { ...saved.body.spec, telegram })

    const deleted = await put(visit.deletion.body)
    expect(answered(deleted)).toEqual(visit.deletion.answer)
    expect(cluster.spec('support')).toEqual(visit.deletion.answer.body.spec)
  })

  it('refuses the same save again, because its base is no longer the stored one', async () => {
    cluster.setSpec('support', visit.stored.spec)
    expect((await put(visit.save.body)).status).toBe(200)

    const again = await put(visit.save.body)
    expect({ status: again.status, body: again.body }).toEqual(
      contract.refusals.settings_base_changed
    )
    expect(cluster.spec('support')).toEqual(visit.save.answer.body.spec)
  })
})

describe('the answers of a channel access save', () => {
  it('has a save for every refusal of the contract', () => {
    expect(Object.keys(contract.refusals).length).toBeGreaterThan(0)
    expect(Object.keys(refusedSaves).sort()).toEqual(Object.keys(contract.refusals).sort())
  })

  it('answers an accepted save with the fields of the contract', async () => {
    const res = await put(OPEN)
    expect(res.status).toBe(contract.accepted.status)
    const { metadata: _metadata, spec, ...added } = res.body
    expect(spec).toMatchObject({ hostRef: 'agent-a', access: { mode: 'workspace' } })
    expect(added).toEqual(contract.accepted.body)
  })

  it.each(Object.entries(contract.refusals))(
    'refuses with the body of %s',
    async (name, answer) => {
      const res = await refusedSaves[name]!()
      expect({ status: res.status, body: res.body }).toEqual(answer)
      expect(cluster.pendingHooks()).toEqual([])
    }
  )
})

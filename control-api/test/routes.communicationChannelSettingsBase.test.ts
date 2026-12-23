import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import request from 'supertest'
import {
  addSlackTargetAssociation,
  listSlackApprovalTargets,
} from '../src/services/workflowApprovalMediumSlackVerificationService.js'
import { channelSaveCluster } from './helpers/channelSaveCluster.js'

/**
 * A page sends with its save the settings it loaded. The saves go through the
 * real route, and the code confirmations through the real services, over one
 * in-memory apiserver. The database, the write of the grants and Slack's answer
 * about the bot token are replaced.
 */
const state = vi.hoisted(() => ({
  transactions: 0,
  grants: [] as unknown[],
  commitFails: false,
  slackCalls: 0,
}))

vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  pool: {
    query: async (sql: string) => {
      if (sql.includes('FROM user_agents')) {
        return { rows: [{ agent_name: 'agent-a' }], rowCount: 1 }
      }
      if (sql.includes('FROM team_members') || sql.includes('FROM external_channel_exclusions')) {
        return { rows: [], rowCount: 0 }
      }
      throw new Error(`unexpected statement: ${sql}`)
    },
  },
  withTransaction: async (work: (db: unknown) => Promise<unknown>) => {
    state.transactions += 1
    const result = await work({ query: async () => ({ rows: [], rowCount: 0 }) })
    if (state.commitFails) throw new Error('the connection was lost at commit')
    return result
  },
}))
vi.mock('../src/services/directory/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/directory/index.js')>()),
  grantAgentAdditively: async (grant: unknown) => {
    state.grants.push(grant)
    return { usersGranted: 1, teamsGranted: 0 }
  },
}))
vi.mock('../src/services/slackAuthTest.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/slackAuthTest.js')>()),
  slackAuthTest: async () => {
    state.slackCalls += 1
    return { ok: true, teamId: WORKSPACE, userId: 'U0FIXTURE1', scopes: ['users:read.email'] }
  },
}))

type Spec = Record<string, unknown>
type Answer = { status: number; body: Spec }

const { refusals } = JSON.parse(
  readFileSync(
    new URL('../../tests/contracts/communication-channel-access-save.json', import.meta.url),
    'utf8'
  )
) as { refusals: Record<string, Answer> }

const CHANNEL = 'support'
const SECRET = 'cc-support-credentials'
const PERSON = 'user-a'
const WORKSPACE = 'T0FIXTURE1'
const TENANT = '11111111-1111-4111-8111-111111111111'
const TEAMS_APP = '22222222-2222-4222-8222-222222222222'

const LIST = { mode: 'members', users: [PERSON], teams: [] }
const COMMON = {
  hostRef: 'agent-a',
  credentialsSecretRef: { name: SECRET },
  access: LIST,
}
const TELEGRAM = { telegramSettings: { botHandle: '@fixture_bot', replyOnlyWhenMentioned: false } }
const TEAMS = {
  teamsSettings: { appName: 'Fixture app', appId: TEAMS_APP, tenantId: TENANT },
}
const SLACK = {
  slackSettings: {
    botHandle: 'Fixture',
    workspaceId: WORKSPACE,
    replyInThreads: true,
    readableExternalBots: ['U0FIXTUREA', 'U0FIXTUREB'],
  },
}
const EMAIL = { email: [{ channelId: 'inbox', emails: ['person@example.test'] }] }

const chat = (channelId: string) => ({ channelId, chatType: 'group', confirmedByUserId: 'user-z' })
const conversation = (channelId: string) => ({
  channelId,
  tenantId: TENANT,
  userIds: ['29:other'],
})
const slackEntry = (channelId: string, userIds = ['U0OTHER001']) => ({
  channelId,
  workspaceId: WORKSPACE,
  userIds,
})

/** A channel with the three providers and one conversation of another person in each. */
const STORED: Spec = {
  ...COMMON,
  ...TELEGRAM,
  ...TEAMS,
  ...SLACK,
  telegram: [chat('-1')],
  teams: [conversation('19:one')],
  slack: [slackEntry('C0FIXTURE1')],
}

let cluster: ReturnType<typeof channelSaveCluster>

const put = (body: object, name = CHANNEL): PromiseLike<Answer> =>
  request(cluster.app()).put(`/admin/communication-channels/${name}`).send(body)
const stored = () => cluster.spec(CHANNEL)!
const writes = () => cluster.calls.filter(call => /^(create|replace|delete)/.test(call))

function expectRefusal(res: Answer, reason: string): void {
  expect({ status: res.status, body: res.body }).toEqual(refusals[reason])
}

function without(spec: Spec, ...keys: string[]): Spec {
  return Object.fromEntries(Object.entries(spec).filter(([key]) => !keys.includes(key)))
}

/** The settings blocks a page finds in the channel it loaded. */
function settingsOf(spec: Spec): Spec {
  const blocks = ['telegramSettings', 'slackSettings', 'teamsSettings', 'email']
  return Object.fromEntries(blocks.filter(key => key in spec).map(key => [key, spec[key]]))
}

/** A page: it keeps the channel the server gave it and builds each save from it. */
async function openPage() {
  const loaded = await request(cluster.app()).get(`/admin/communication-channels/${CHANNEL}`)
  expect(loaded.status).toBe(200)
  let spec = loaded.body.spec as Spec
  return {
    /** Saves the loaded spec with `edits` and without the keys of `drop`. */
    async save(edits: Spec = {}, { drop = [], ...extra }: { drop?: string[] } & Spec = {}) {
      const res = await put({
        spec: { ...without(spec, ...drop), ...edits },
        accessChange: {},
        settingsBase: settingsOf(spec),
        ...extra,
      })
      if (res.status === 200) spec = res.body.spec as Spec
      return res
    },
  }
}

/** A person confirms a code: the write of the real confirmation. */
const confirm = {
  async slackWorkspace() {
    const { items } = await listSlackApprovalTargets({ gateway: cluster.gateway, userId: PERSON })
    const refused = await addSlackTargetAssociation(cluster.gateway, items[0]!, {
      userId: PERSON,
      providerUserId: 'U0PERSON01',
      providerWorkspaceId: WORKSPACE,
      providerChannelId: 'C0FIXTURE2',
    })
    expect(refused).toBeNull()
    expect(stored().slackSettings).toMatchObject({ workspaceId: WORKSPACE })
  },
}

beforeEach(async () => {
  Object.assign(state, { transactions: 0, grants: [], commitFails: false, slackCalls: 0 })
  cluster = channelSaveCluster()
  cluster.addHost('agent-a')
  cluster.addHost('agent-b')
  // No key for Teams: a save that turns it on is refused.
  await cluster.gateway.createSecret({
    name: SECRET,
    stringData: {
      'telegram-bot-token': 'fixture-telegram',
      'slack-bot-token': 'fixture-slack',
      'slack-signing-secret': 'fixture-signing',
    },
  } as never)
  cluster.calls.length = 0
})

describe('settings base', () => {
  const edited = {
    telegramSettings: { ...TELEGRAM.telegramSettings, replyOnlyWhenMentioned: true },
    slackSettings: { ...SLACK.slackSettings, replyInThreads: false },
    teamsSettings: { ...TEAMS.teamsSettings, appName: 'Renamed app' },
    email: [{ channelId: 'inbox', emails: ['other@example.test'] }],
  }

  it.each(['telegramSettings', 'slackSettings', 'teamsSettings', 'email'] as const)(
    'refuses a save when another page changed %s after the load',
    async block => {
      cluster.addChannel(CHANNEL, { ...STORED, ...EMAIL })
      const first = await openPage()
      const second = await openPage()
      const mine =
        block === 'telegramSettings'
          ? { teamsSettings: edited.teamsSettings }
          : { telegramSettings: edited.telegramSettings }

      expect((await first.save({ [block]: edited[block] })).status).toBe(200)
      const saved = stored()
      expect(saved[block]).toEqual(edited[block])
      cluster.calls.length = 0

      expectRefusal(await second.save(mine), 'settings_base_changed')
      expect(cluster.calls).toEqual([`get ${CHANNEL}`])
      expect(stored()).toEqual(saved)

      // The same edit from a page that loaded the current settings is stored.
      expect((await (await openPage()).save(mine)).status).toBe(200)
      expect(writes()).toEqual([`replace ${CHANNEL}`])
      expect(stored()).toEqual({ ...saved, ...mine })
    }
  )

  it('keeps the settings of one page and the access of the other', async () => {
    cluster.addChannel(CHANNEL, STORED)
    const settingsPage = await openPage()
    const accessPage = await openPage()
    const access = { ...LIST, users: [PERSON, 'user-b'] }
    const accessChange = { base: { hostRef: 'agent-a', ...LIST }, access }
    expect((await accessPage.save({}, { accessChange })).status).toBe(200)

    const { telegramSettings } = edited
    expect((await settingsPage.save({ telegramSettings })).status).toBe(200)
    expect(stored()).toEqual({ ...STORED, access, telegramSettings })
  })

  it('refuses once when an access save rewrote the settings in the form of the page', async () => {
    // Stored by a client that leaves out a flag which the page always sends.
    const { replyOnlyWhenMentioned: _flag, ...bare } = TELEGRAM.telegramSettings
    cluster.addChannel(CHANNEL, { ...STORED, telegramSettings: bare })
    const settingsPage = await openPage()
    const accessPage = await openPage()
    expect((await accessPage.save(TELEGRAM)).status).toBe(200)

    const mine = { teamsSettings: edited.teamsSettings }
    expectRefusal(await settingsPage.save(mine), 'settings_base_changed')
    expect((await (await openPage()).save(mine)).status).toBe(200)
  })

  it.each(['access', 'agent'])(
    'refuses a save that changes only the %s after another one changed the settings',
    async what => {
      cluster.addChannel(CHANNEL, STORED)
      const page = await openPage()
      const { slackSettings } = edited
      expect((await (await openPage()).save({ slackSettings })).status).toBe(200)
      const saved = stored()
      const access = what === 'access' ? { ...LIST, users: ['user-b'] } : LIST
      const accessChange = { base: { hostRef: 'agent-a', ...LIST }, access }
      const edits = what === 'agent' ? { hostRef: 'agent-b' } : {}

      expectRefusal(await page.save(edits, { accessChange }), 'settings_base_changed')
      expect(stored()).toEqual(saved)

      expect((await (await openPage()).save(edits, { accessChange })).status).toBe(200)
      expect(stored()).toEqual({ ...saved, ...edits, access })
    }
  )

  it('answers for the access when both the access and the settings changed', async () => {
    cluster.addChannel(CHANNEL, STORED)
    const page = await openPage()
    const accessChange = {
      base: { hostRef: 'agent-a', ...LIST },
      access: { ...LIST, users: ['user-b'] },
    }
    const changed = { ...STORED, slackSettings: edited.slackSettings }
    cluster.setSpec(CHANNEL, { ...changed, access: { ...LIST, users: ['user-c'] } })
    expectRefusal(await page.save({}, { accessChange }), 'access_base_changed')

    // With the access of the page back, only the settings are left to answer for.
    cluster.setSpec(CHANNEL, changed)
    expectRefusal(await page.save({}, { accessChange }), 'settings_base_changed')
    expect(writes()).toEqual([])
  })

  it.each<[string, Spec]>([
    ['nothing in the spec, as a status write', STORED],
    ['the Secret reference', without(STORED, 'credentialsSecretRef')],
  ])('accepts a save after a write that changed %s', async (_what, written) => {
    cluster.addChannel(CHANNEL, STORED)
    const page = await openPage()
    const before = cluster.version(CHANNEL)
    cluster.setSpec(CHANNEL, written)
    expect(cluster.version(CHANNEL)).not.toBe(before)

    const { telegramSettings } = edited
    expect((await page.save({ telegramSettings })).status).toBe(200)
    expect(stored()).toEqual({ ...STORED, telegramSettings })
  })

  it('accepts a save when the settings changed and came back to the same values', async () => {
    cluster.addChannel(CHANNEL, STORED)
    const page = await openPage()
    const other = await openPage()
    expect((await other.save({ slackSettings: edited.slackSettings })).status).toBe(200)
    expect((await other.save(SLACK)).status).toBe(200)

    const { telegramSettings } = edited
    expect((await page.save({ telegramSettings })).status).toBe(200)
    expect(stored()).toEqual({ ...STORED, telegramSettings })
  })

  it('accepts a second save that takes the answer of the first as its base', async () => {
    cluster.addChannel(CHANNEL, STORED)
    const page = await openPage()
    const { slackSettings, telegramSettings } = edited
    expect((await page.save({ slackSettings })).status).toBe(200)
    expect((await page.save({ telegramSettings })).status).toBe(200)
    expect(stored()).toEqual({ ...STORED, slackSettings, telegramSettings })
  })

  const bots = SLACK.slackSettings.readableExternalBots
  it.each<[string, Spec, Spec, 200 | 409]>([
    ['an absent block with an empty one', {}, { telegramSettings: {} }, 409],
    ['an empty block with an absent one', { telegramSettings: {} }, {}, 409],
    ['two empty blocks', { telegramSettings: {} }, { telegramSettings: {} }, 200],
    ['an absent email list with an empty one', {}, { email: [] }, 409],
    [
      'an absent flag with a false one',
      { telegramSettings: {} },
      { telegramSettings: { replyOnlyWhenMentioned: false } },
      409,
    ],
    [
      'an absent text with an empty one',
      { telegramSettings: {} },
      { telegramSettings: { botHandle: '' } },
      409,
    ],
    [
      'an array in another order',
      { slackSettings: { readableExternalBots: bots } },
      { slackSettings: { readableExternalBots: [...bots].reverse() } },
      409,
    ],
    [
      'keys in another order',
      { slackSettings: { botHandle: 'Fixture', replyInThreads: true } },
      { slackSettings: { replyInThreads: true, botHandle: 'Fixture' } },
      200,
    ],
  ])('compares %s', async (_what, storedBlocks, settingsBase, status) => {
    const channel = { ...COMMON, telegram: [chat('-1')] }
    cluster.addChannel(CHANNEL, { ...channel, ...storedBlocks })

    const res = await put({ spec: { ...channel, ...TELEGRAM }, accessChange: {}, settingsBase })

    expect(res.status).toBe(status)
    if (status === 409) expectRefusal(res, 'settings_base_changed')
    expect(stored()).toEqual({ ...channel, ...(status === 200 ? TELEGRAM : storedBlocks) })
  })

  it('refuses before it asks Slack or grants the agent to anybody', async () => {
    cluster.addChannel(CHANNEL, STORED)
    const page = await openPage()
    const { teamsSettings } = edited
    expect((await (await openPage()).save({ teamsSettings })).status).toBe(200)
    const saved = stored()
    const base = { hostRef: 'agent-a', ...LIST }
    const open = { accessChange: { base, access: { mode: 'workspace' } } }

    expectRefusal(await page.save({}, open), 'settings_base_changed')
    expect(state).toMatchObject({ transactions: 0, grants: [], slackCalls: 0 })
    expect(stored()).toEqual(saved)

    expect((await (await openPage()).save({}, open)).status).toBe(200)
    expect(state).toMatchObject({ transactions: 1, slackCalls: 1 })
    expect(state.grants).toHaveLength(1)
    expect(stored().access).toMatchObject({ mode: 'workspace' })
  })

  it('refuses a save that would erase the workspace a Slack confirmation stored', async () => {
    const { workspaceId: _workspace, ...slackSettings } = SLACK.slackSettings
    cluster.addChannel(CHANNEL, { ...STORED, slackSettings })
    const page = await openPage()
    await confirm.slackWorkspace()

    const { telegramSettings } = edited
    expectRefusal(await page.save({ telegramSettings }), 'settings_base_changed')
    expect(stored()).toEqual(STORED)
  })

  it('makes the same Kubernetes calls as a save without a base', async () => {
    const calls = async (extra: Spec) => {
      cluster.setSpec(CHANNEL, STORED)
      cluster.calls.length = 0
      const spec = { ...STORED, telegramSettings: edited.telegramSettings }
      expect((await put({ spec, accessChange: {}, ...extra })).status).toBe(200)
      return [...cluster.calls]
    }
    cluster.addChannel(CHANNEL, STORED)
    const withoutBase = await calls({})
    expect(withoutBase).toEqual([`get ${CHANNEL}`, `get ${CHANNEL}`, `replace ${CHANNEL}`])
    const settingsBase = settingsOf(STORED)
    expect(await calls({ settingsBase })).toEqual(withoutBase)
  })
})

describe('a write between the read and the save', () => {
  const edit = { telegramSettings: { ...TELEGRAM.telegramSettings, replyOnlyWhenMentioned: true } }

  /** Runs once the save has read the channel. */
  const afterTheRead = (run: () => Promise<void>) => cluster.on('get', 'after', run)

  it('refuses the save, and then its retry, when another page changed the settings', async () => {
    cluster.addChannel(CHANNEL, STORED)
    const page = await openPage()
    const other = await openPage()
    const slackSettings = { ...SLACK.slackSettings, replyInThreads: false }
    afterTheRead(async () => {
      expect((await other.save({ slackSettings })).status).toBe(200)
    })

    expectRefusal(await page.save(edit), 'resource_changed')
    expect(cluster.pendingHooks()).toEqual([])
    expectRefusal(await page.save(edit), 'settings_base_changed')
    expect(stored()).toEqual({ ...STORED, slackSettings })
  })

  it('refuses the retry when the confirmation stored a Slack workspace', async () => {
    const { workspaceId: _workspace, ...slackSettings } = SLACK.slackSettings
    cluster.addChannel(CHANNEL, { ...STORED, slackSettings })
    const page = await openPage()
    afterTheRead(confirm.slackWorkspace)

    expectRefusal(await page.save(edit), 'resource_changed')
    expect(cluster.pendingHooks()).toEqual([])
    expectRefusal(await page.save(edit), 'settings_base_changed')
    expect(stored()).toEqual(STORED)
  })
})

describe('malformed requests', () => {
  const settingsBase = settingsOf(STORED)
  const withBase = (block: Spec) => ({ settingsBase: { ...settingsBase, ...block } })

  it.each<[string, Spec, string]>([
    ['a null base', { settingsBase: null }, 'settingsBase'],
    ['a text as base', { settingsBase: 'telegramSettings' }, 'settingsBase'],
    ['a list as base', { settingsBase: [] }, 'settingsBase'],
    ['an unknown block', withBase({ telegram: [] }), 'settingsBase.telegram'],
    [
      'null Telegram settings',
      withBase({ telegramSettings: null }),
      'settingsBase.telegramSettings',
    ],
    ['a text as Slack settings', withBase({ slackSettings: 'on' }), 'settingsBase.slackSettings'],
    ['a list as Teams settings', withBase({ teamsSettings: [] }), 'settingsBase.teamsSettings'],
    ['an object as email', withBase({ email: {} }), 'settingsBase.email'],
    ['a null email', withBase({ email: null }), 'settingsBase.email'],
  ])('refuses %s before any read', async (_what, fields, field) => {
    cluster.addChannel(CHANNEL, STORED)
    const body = { spec: STORED, accessChange: {} }

    const res = await put({ ...body, ...fields })

    expect(res.status).toBe(422)
    expect(res.body).toEqual({ errors: [{ field, message: expect.any(String) }] })
    expect(cluster.calls).toEqual([])
    expect(stored()).toEqual(STORED)

    // The corrected request is read and stored.
    expect((await put({ ...body, settingsBase })).status).toBe(200)
    expect(cluster.calls).toContain(`get ${CHANNEL}`)
    expect(writes()).toEqual([`replace ${CHANNEL}`])
  })

  it('names every malformed field in one answer', async () => {
    cluster.addChannel(CHANNEL, STORED)
    const res = await put({
      spec: STORED,
      settingsBase: { access: {}, email: 'x' },
    })
    expect(res.status).toBe(422)
    expect((res.body.errors as Array<{ field: string }>).map(({ field }) => field)).toEqual([
      'settingsBase.access',
      'settingsBase.email',
    ])
  })

  it('still ignores an unknown key of the body', async () => {
    cluster.addChannel(CHANNEL, STORED)
    const res = await put({ spec: STORED, accessChange: {}, settingsBase, note: 'x' })
    expect(res.status).toBe(200)
    expect(stored()).toEqual(STORED)
  })
})

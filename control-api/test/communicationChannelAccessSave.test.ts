import { beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { channelSaveCluster } from './helpers/channelSaveCluster.js'

/**
 * What a channel save writes, through the real route and the real
 * ResourceService. The database is replaced: `existing` holds the ids it knows,
 * and `grants` records what each transaction granted.
 */
const database = vi.hoisted(() => ({
  existing: new Set<string>(),
  transactions: 0,
  grants: [] as Array<Record<string, unknown>>,
}))

vi.mock('../src/db.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  pool: {
    query: async (_sql: string, [ids]: [string[]]) => ({
      rows: ids.filter(id => database.existing.has(id)).map(id => ({ id })),
    }),
  },
  withTransaction: async (work: (db: unknown) => Promise<unknown>) => {
    database.transactions += 1
    return work({ query: async () => ({ rows: [], rowCount: 0 }) })
  },
}))
vi.mock('../src/services/directory/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/directory/index.js')>()),
  grantAgentAdditively: async ({ db: _db, ...grant }: Record<string, unknown>) => {
    database.grants.push(grant)
    return { usersGranted: 7, teamsGranted: 0 }
  },
}))

type Spec = Record<string, unknown>
type Access = { mode?: string; users?: string[]; teams?: string[] }

const U1 = randomUUID()
const U2 = randomUUID()
const U3 = randomUUID()
const T1 = randomUUID()
const T2 = randomUUID()

let cluster: ReturnType<typeof channelSaveCluster>

beforeEach(() => {
  database.existing = new Set([U1, U2, U3, T1, T2])
  database.transactions = 0
  database.grants = []
  cluster = channelSaveCluster()
  cluster.addHost('agent-a', 'context-a')
  cluster.addHost('agent-b')
})

const channel = (hostRef: string, access?: Access): Spec => ({
  hostRef,
  ...(access ? { access } : {}),
})
const baseOf = (hostRef: string, access: Access = {}) => ({
  hostRef,
  mode: access.mode ?? 'members',
  users: access.users ?? [],
  teams: access.teams ?? [],
})
const put = (body: object, name = 'support') =>
  request(cluster.app()).put(`/admin/communication-channels/${name}`).send(body)
const post = (body: object) =>
  request(cluster.app())
    .post('/admin/communication-channels')
    .send({ metadata: { name: 'support' }, ...body })
const everyone = (agentName: string, contextRef: string | null) => ({
  agentName,
  contextRef,
  subjects: { kind: 'every_active_user' },
  operatorSub: cluster.adminSub,
  detailRef: null,
})
const writes = () => cluster.calls.filter(call => /^(create|replace|delete)/.test(call))

function expectNothingWritten(stored?: Spec): void {
  expect(writes()).toEqual([])
  expect(database.transactions).toBe(0)
  expect(database.grants).toEqual([])
  expect(cluster.spec('support')).toEqual(stored)
}

/** The answer to a save that would grant everyone and does not say what access it saw. */
function expectAccessChangeRequired(
  res: { status: number; body: Record<string, unknown> },
  stored: Spec
): void {
  expect(res.status).toBe(409)
  expect(res.body).toEqual({
    error: 'conflict',
    reason: 'access_change_required',
    message:
      'This save would give the agent to every active member. Reload the page and save again.',
  })
  expect(cluster.calls).toContain('get support')
  expectNothingWritten(stored)
}

describe('event table', () => {
  type Row = {
    title: string
    stored: Spec
    next: { hostRef: string; mode: 'workspace' | 'members' }
    granted: string | null
  }
  const OPEN_A = channel('agent-a', { mode: 'workspace', users: [U1], teams: [] })
  const rows: Row[] = [
    {
      title: 'opening a list channel',
      stored: channel('agent-a', { mode: 'members', users: [U1], teams: [] }),
      next: { hostRef: 'agent-a', mode: 'workspace' },
      granted: 'agent-a',
    },
    {
      title: 'opening a channel stored without a mode',
      stored: channel('agent-a', { users: [U1] }),
      next: { hostRef: 'agent-a', mode: 'workspace' },
      granted: 'agent-a',
    },
    {
      title: 'opening a list channel on another agent',
      stored: channel('agent-a', { mode: 'members', users: [], teams: [] }),
      next: { hostRef: 'agent-b', mode: 'workspace' },
      granted: 'agent-b',
    },
    {
      title: 'moving an open channel to another agent',
      stored: OPEN_A,
      next: { hostRef: 'agent-b', mode: 'workspace' },
      granted: 'agent-b',
    },
    {
      title: 'saving an open channel as it is',
      stored: OPEN_A,
      next: { hostRef: 'agent-a', mode: 'workspace' },
      granted: null,
    },
    {
      title: 'restricting an open channel',
      stored: OPEN_A,
      next: { hostRef: 'agent-a', mode: 'members' },
      granted: null,
    },
    {
      title: 'saving a list channel',
      stored: channel('agent-a', { mode: 'members', users: [U1], teams: [] }),
      next: { hostRef: 'agent-b', mode: 'members' },
      granted: null,
    },
  ]

  describe.each(rows)('$title', ({ stored, next, granted }) => {
    const access = next.mode === 'members' ? { mode: next.mode, users: [U2], teams: [] } : next
    const expectation = async (body: object) => {
      const other = channel(next.hostRef, { mode: 'members', users: [U3], teams: [] })
      cluster.addChannel('other', other)
      cluster.addChannel('support', stored)

      const res = await put(body)

      expect(res.status).toBe(200)
      expect(writes()).toEqual(['replace support'])
      expect(cluster.spec('support')).toMatchObject({
        hostRef: next.hostRef,
        access: { mode: next.mode },
      })
      expect(cluster.spec('other')).toEqual(other)
      if (granted) {
        expect(database.grants).toEqual([
          everyone(granted, granted === 'agent-a' ? 'context-a' : null),
        ])
        expect(res.body.grantedEveryone).toEqual({ agent: granted, users: 7 })
      } else {
        // A save that grants nothing reads no Host and opens no transaction.
        expect(database.transactions).toBe(0)
        expect(database.grants).toEqual([])
        expect(cluster.calls.filter(call => call.includes('hosts/'))).toEqual([])
        expect(res.body).not.toHaveProperty('grantedEveryone')
      }
      return res
    }

    it('with accessChange', async () => {
      const res = await expectation({
        spec: { hostRef: next.hostRef },
        accessChange: {
          base: baseOf('agent-a', stored.access as Access),
          access: next.mode === 'workspace' ? { mode: next.mode } : access,
        },
      })
      expect(res.body.accessChangeApplied).toBe(true)
    })

    const body = {
      spec: { hostRef: next.hostRef, access: { mode: next.mode, users: [U2], teams: [] } },
    }
    if (granted) {
      it('is refused from a client that does not send accessChange', async () => {
        cluster.addChannel('support', stored)
        expectAccessChangeRequired(await put(body), stored)
      })
      return
    }

    it('from a client that does not send accessChange', async () => {
      const res = await expectation(body)
      expect(res.body).not.toHaveProperty('accessChangeApplied')
      expect((cluster.spec('support')!.access as Access).users).toEqual([U2])
    })
  })

  it('empties the stored list when an open channel moves to another agent', async () => {
    cluster.addChannel(
      'support',
      channel('agent-a', { mode: 'workspace', users: [U1], teams: [T1] })
    )
    const res = await put({
      spec: { hostRef: 'agent-b' },
      accessChange: {
        base: baseOf('agent-a', { mode: 'workspace', users: [U1], teams: [T1] }),
        access: { mode: 'workspace' },
      },
    })
    expect(res.status).toBe(200)
    expect(cluster.spec('support')!.access).toEqual({ mode: 'workspace', users: [], teams: [] })
  })

  it('keeps the mode of an open channel when the body has no mode, and grants nobody', async () => {
    cluster.addChannel('support', OPEN_A)
    const res = await put({ spec: { hostRef: 'agent-a', access: { users: [U2], teams: [] } } })
    expect(res.status).toBe(200)
    expect(cluster.spec('support')!.access).toEqual({ mode: 'workspace', users: [U2], teams: [] })
    expect(database.transactions).toBe(0)
  })

  it.each([
    ['moves an open channel to another agent', OPEN_A, { hostRef: 'agent-b' }],
    [
      'opens a list channel',
      channel('agent-a', { mode: 'members', users: [U1], teams: [] }),
      { hostRef: 'agent-a', access: { mode: 'workspace' } },
    ],
  ])(
    'refuses a save without accessChange that %s, and accepts it with one',
    async (_title, stored, spec) => {
      cluster.addChannel('support', stored)
      expectAccessChangeRequired(await put({ spec }), stored)

      const res = await put({
        spec,
        accessChange: {
          base: baseOf('agent-a', stored.access as Access),
          access: { mode: 'workspace' },
        },
      })
      expect(res.status).toBe(200)
      expect(cluster.spec('support')).toMatchObject({
        hostRef: spec.hostRef,
        access: { mode: 'workspace' },
      })
      expect(database.grants).toEqual([
        everyone(spec.hostRef, spec.hostRef === 'agent-a' ? 'context-a' : null),
      ])
    }
  )

  it.each([
    ['has no agent', {}],
    ['is invalid in another field', { hostRef: 'agent-b', telegram: 'not-a-list' }],
  ])('asks for accessChange before it checks a spec that %s', async (_title, spec) => {
    cluster.addChannel('support', OPEN_A)
    expectAccessChangeRequired(await put({ spec }), OPEN_A)
  })

  it('does not add a mode to a channel that has none', async () => {
    cluster.addChannel('support', channel('agent-a', { users: [U1] }))
    const res = await put({ spec: { hostRef: 'agent-a', access: { users: [U2] } } })
    expect(res.status).toBe(200)
    expect(cluster.spec('support')!.access).toEqual({ users: [U2] })
  })

  it('opening again after a restriction is an event again', async () => {
    cluster.addChannel('support', OPEN_A)
    const restricted = { mode: 'members', users: [U2], teams: [] }
    await put({
      spec: { hostRef: 'agent-a' },
      accessChange: { base: baseOf('agent-a', OPEN_A.access as Access), access: restricted },
    }).expect(200)
    expect(cluster.spec('support')!.access).toEqual(restricted)
    expect(database.grants).toEqual([])

    await put({
      spec: { hostRef: 'agent-a' },
      accessChange: { base: baseOf('agent-a', restricted), access: { mode: 'workspace' } },
    }).expect(200)
    expect(database.grants).toEqual([everyone('agent-a', 'context-a')])
  })

  it.each([
    ['without credentials', {}],
    ['with credentials', { credentials: { 'telegram-bot-token': 'fixture-token' } }],
  ])('creating an open channel %s grants everyone its agent', async (_title, extra) => {
    const res = await post({ spec: channel('agent-a', { mode: 'workspace' }), ...extra })
    expect(res.status).toBe(201)
    expect(res.body.grantedEveryone).toEqual({ agent: 'agent-a', users: 7 })
    expect(cluster.spec('support')!.access).toEqual({ mode: 'workspace' })
    expect(database.grants).toEqual([everyone('agent-a', 'context-a')])
  })

  it('creating a channel without a mode makes a list channel and grants nobody', async () => {
    const res = await post({ spec: channel('agent-a', { users: [U1], teams: [] }) })
    expect(res.status).toBe(201)
    expect(cluster.spec('support')!.access).toEqual({ users: [U1], teams: [] })
    expect(res.body).not.toHaveProperty('grantedEveryone')
    expect(database.transactions).toBe(0)
  })

  it('refuses an event and a grant on an agent that does not exist', async () => {
    const stored = channel('agent-a', { mode: 'members', users: [], teams: [] })
    cluster.addChannel('support', stored)
    const save = (access: object, extra: object = {}) =>
      put({
        spec: { hostRef: 'gone' },
        accessChange: { base: baseOf('agent-a'), access, ...extra },
      })

    const attempts = [
      await save({ mode: 'workspace' }),
      await save({ mode: 'members', users: [U1], teams: [] }, { grantUsers: [U1] }),
    ]
    for (const res of attempts) {
      expect(res.status).toBe(422)
      expect(res.body.errors).toEqual([expect.objectContaining({ field: 'spec.hostRef' })])
    }
    expect(cluster.calls.filter(call => call === 'get hosts/gone')).toHaveLength(2)
    expectNothingWritten(stored)
  })

  it('refuses to create an open channel on a missing agent before it stores the Secret', async () => {
    const res = await post({
      spec: channel('gone', { mode: 'workspace' }),
      credentials: { 'telegram-bot-token': 'fixture-token' },
    })
    expect(res.status).toBe(422)
    expect(cluster.calls).toEqual(['get hosts/gone'])
    expect(cluster.secret('cc-support-credentials')).toBeUndefined()
    expectNothingWritten()
  })
})

describe('access kept or replaced whole', () => {
  const STORED = channel('agent-a', { mode: 'members', users: [U1], teams: [T1] })

  it.each([
    ['a list channel', STORED],
    ['an open channel', channel('agent-a', { mode: 'workspace', users: [U1], teams: [] })],
    ['a channel without a mode', channel('agent-a', { users: [U1] })],
    ['a channel without access', channel('agent-a')],
  ])('without access, %s keeps its agent, mode and list', async (_title, stored) => {
    cluster.addChannel('support', stored)
    const res = await put({
      spec: {
        hostRef: 'agent-b',
        access: { mode: 'workspace', users: [U3], teams: [T2] },
        telegramSettings: { replyOnlyWhenMentioned: true },
      },
      accessChange: {},
    })
    expect(res.status).toBe(200)
    expect(res.body.accessChangeApplied).toBe(true)
    expect(cluster.spec('support')).toEqual({
      ...stored,
      telegramSettings: { replyOnlyWhenMentioned: true },
    })
    expect(database.transactions).toBe(0)
  })

  it('without access, keeps what another writer changed since the page loaded', async () => {
    cluster.addChannel('support', STORED)
    const changed = channel('agent-b', { mode: 'workspace', users: [U3], teams: [] })
    cluster.setSpec('support', changed)
    await put({ spec: STORED, accessChange: {} }).expect(200)
    expect(cluster.spec('support')).toEqual(changed)
  })

  it('without access, refuses to add email to a stored open channel', async () => {
    const stored = channel('agent-a', { mode: 'workspace' })
    cluster.addChannel('support', stored)
    const email = [{ channelId: 'INBOX', emails: ['member@example.test'] }]
    const res = await put({ spec: { hostRef: 'agent-a', email }, accessChange: {} })
    expect(res.status).toBe(422)
    expect(res.body.errors).toEqual([expect.objectContaining({ field: 'spec.access.mode' })])
    expectNothingWritten(stored)
  })

  const lists: Access[] = [
    { users: [], teams: [] },
    { users: [U1], teams: [T1] },
    { users: [U1, U2], teams: [T2] },
  ]
  const pairs = ['agent-a', 'agent-b'].flatMap(hostRef =>
    lists.flatMap(from => lists.map(to => ({ hostRef, from, to })))
  )
  it.each(pairs)('stores exactly the list sent (case %#)', async ({ hostRef, from, to }) => {
    cluster.addChannel('support', channel('agent-a', { mode: 'members', ...from }))
    const res = await put({
      // A list in the spec is for an older server: this one ignores it.
      spec: { hostRef, access: { mode: 'workspace', users: [U3], teams: [] } },
      accessChange: { base: baseOf('agent-a', from), access: { mode: 'members', ...to } },
    })
    expect(res.status).toBe(200)
    expect(cluster.spec('support')).toEqual(channel(hostRef, { mode: 'members', ...to }))
    expect(database.transactions).toBe(0)
  })

  it('restricting an open channel drops the entries that were not selected', async () => {
    const access = { mode: 'workspace', users: [U1, U2], teams: [T1] }
    cluster.addChannel('support', channel('agent-a', access))
    await put({
      spec: { hostRef: 'agent-a' },
      accessChange: {
        base: baseOf('agent-a', access),
        access: { mode: 'members', users: [U2, U3], teams: [] },
      },
    }).expect(200)
    expect(cluster.spec('support')!.access).toEqual({
      mode: 'members',
      users: [U2, U3],
      teams: [],
    })
  })

  it('opening a channel on the same agent leaves its list in the resource', async () => {
    cluster.addChannel('support', STORED)
    await put({
      spec: { hostRef: 'agent-a' },
      accessChange: {
        base: baseOf('agent-a', STORED.access as Access),
        access: { mode: 'workspace' },
      },
    }).expect(200)
    expect(cluster.spec('support')!.access).toEqual({
      mode: 'workspace',
      users: [U1],
      teams: [T1],
    })
  })

  it('accepts a base that the stored access came back to', async () => {
    cluster.addChannel('support', STORED)
    cluster.setSpec('support', channel('agent-b', { mode: 'workspace' }))
    cluster.setSpec('support', STORED)
    await put({
      spec: { hostRef: 'agent-a' },
      accessChange: {
        base: baseOf('agent-a', STORED.access as Access),
        access: { mode: 'workspace' },
      },
    }).expect(200)
    expect(database.grants).toEqual([everyone('agent-a', 'context-a')])
  })

  it('compares the lists of the base as sets', async () => {
    const access = { users: [U1, U2], teams: [] }
    cluster.addChannel('support', channel('agent-a', access))
    await put({
      spec: { hostRef: 'agent-a' },
      accessChange: {
        base: baseOf('agent-a', { users: [U2, U1, U2] }),
        access: { mode: 'members', users: [U3], teams: [] },
      },
    }).expect(200)
    expect(cluster.spec('support')!.access).toMatchObject({ users: [U3] })
  })

  it('grants only the marked people and teams of the list, on the agent being written', async () => {
    cluster.addChannel('support', STORED)
    const access = { mode: 'members', users: [U1, U2], teams: [T1, T2] }
    const res = await put({
      spec: { hostRef: 'agent-b' },
      accessChange: {
        base: baseOf('agent-a', STORED.access as Access),
        access,
        grantUsers: [U1, U1],
        grantTeams: [T2],
      },
    })
    expect(res.status).toBe(200)
    expect(cluster.spec('support')).toEqual({ hostRef: 'agent-b', access })
    expect(database.grants).toEqual([
      {
        agentName: 'agent-b',
        contextRef: null,
        subjects: { kind: 'listed', userIds: [U1], teamIds: [T2] },
        operatorSub: cluster.adminSub,
        detailRef: null,
      },
    ])
    expect(res.body).not.toHaveProperty('grantedEveryone')
  })
})

describe('refusals', () => {
  const STORED = channel('agent-a', { mode: 'members', users: [U1], teams: [T1] })
  const BASE = baseOf('agent-a', STORED.access as Access)
  const ACCESS = { mode: 'members', users: [U1, U2], teams: [T1] }

  beforeEach(() => cluster.addChannel('support', STORED))

  const save = (accessChange: unknown) => put({ spec: { hostRef: 'agent-a' }, accessChange })

  /** Each refusal ends with a save of the same page that goes through. */
  async function expectValidSaveWrites(): Promise<void> {
    await save({ base: BASE, access: ACCESS }).expect(200)
    expect(writes()).toEqual(['replace support'])
    expect(cluster.spec('support')).toEqual(channel('agent-a', ACCESS))
  }

  it.each([
    ['agent', { ...BASE, hostRef: 'agent-b' }],
    ['mode', { ...BASE, mode: 'workspace' }],
    ['users', { ...BASE, users: [U1, U2] }],
    ['teams', { ...BASE, teams: [] }],
  ])('answers 409 when the stored %s is not the one the page loaded', async (_field, base) => {
    const res = await save({ base, access: ACCESS })
    expect(res.status).toBe(409)
    expect(res.body).toEqual({ error: 'conflict', reason: 'access_base_changed' })
    expect(cluster.calls).toEqual(['get support'])
    expectNothingWritten(STORED)
    await expectValidSaveWrites()
  })

  const { users: _users, ...baseWithoutUsers } = BASE
  it.each<[string, unknown, string]>([
    ['is null', null, 'accessChange'],
    ['is an array', [], 'accessChange'],
    ['has a key the contract does not name', { acess: ACCESS }, 'accessChange.acess'],
    ['has access without base', { access: ACCESS }, 'accessChange.base'],
    [
      'has a base without a list',
      { base: baseWithoutUsers, access: ACCESS },
      'accessChange.base.users',
    ],
    [
      'has an unknown mode',
      { base: BASE, access: { ...ACCESS, mode: 'all' } },
      'accessChange.access.mode',
    ],
    ['has no mode', { base: BASE, access: { users: [], teams: [] } }, 'accessChange.access.mode'],
    [
      'has mode members without users',
      { base: BASE, access: { mode: 'members', teams: [] } },
      'accessChange.access.users',
    ],
    [
      'has mode members without teams',
      { base: BASE, access: { mode: 'members', users: [] } },
      'accessChange.access.teams',
    ],
    [
      'has a blank id',
      { base: BASE, access: { mode: 'members', users: [' '], teams: [] } },
      'accessChange.access.users',
    ],
    [
      'has mode workspace with a list',
      { base: BASE, access: { mode: 'workspace', users: [] } },
      'accessChange.access.users',
    ],
    ['grants without access', { grantUsers: [U1] }, 'accessChange.grantUsers'],
    [
      'grants with mode workspace',
      { base: BASE, access: { mode: 'workspace' }, grantTeams: [T1] },
      'accessChange.grantTeams',
    ],
    [
      'grants a person outside the list',
      { base: BASE, access: ACCESS, grantUsers: [U3] },
      'accessChange.grantUsers',
    ],
    [
      'grants a team outside the list',
      { base: BASE, access: ACCESS, grantTeams: [T2] },
      'accessChange.grantTeams',
    ],
    [
      'grants something that is not an array',
      { base: BASE, access: ACCESS, grantUsers: U1 },
      'accessChange.grantUsers',
    ],
  ])('answers 422 when accessChange %s', async (_rule, accessChange, field) => {
    const res = await save(accessChange)
    expect(res.status).toBe(422)
    expect(res.body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ field })]))
    expectNothingWritten(STORED)
    await expectValidSaveWrites()
  })

  it('answers 422 with every id that is not an active user or a team', async () => {
    const unknownUser = randomUUID()
    const unknownTeam = randomUUID()
    const upperCase = U1.toUpperCase()
    const access = {
      mode: 'members',
      users: [U2, unknownUser, 'not-a-uuid', upperCase],
      teams: [T1, unknownTeam],
    }
    const res = await save({
      base: BASE,
      access,
      grantUsers: access.users,
      grantTeams: access.teams,
    })
    expect(res.status).toBe(422)
    expect(res.body).toEqual({
      error: 'access_subject_not_found',
      userIds: [unknownUser, 'not-a-uuid', upperCase],
      teamIds: [unknownTeam],
    })
    expectNothingWritten(STORED)

    const onlyTeam = await save({ base: BASE, access, grantUsers: [U2], grantTeams: [unknownTeam] })
    expect(onlyTeam.body).toEqual({
      error: 'access_subject_not_found',
      userIds: [],
      teamIds: [unknownTeam],
    })
    await expectValidSaveWrites()
  })

  it('stores a person without the agent who is not marked, and grants nobody', async () => {
    const unknown = randomUUID()
    const access = { mode: 'members', users: [U1, unknown], teams: [] }
    await save({ base: BASE, access }).expect(200)
    expect(cluster.spec('support')!.access).toEqual(access)
    expect(database.transactions).toBe(0)
  })

  it('answers 404 for a missing channel, whatever the base says', async () => {
    const res = await put(
      { spec: { hostRef: 'agent-a' }, accessChange: { base: BASE, access: { mode: 'workspace' } } },
      'missing'
    )
    expect(res.status).toBe(404)
    expect(cluster.calls).toEqual(['get missing'])
    expectNothingWritten(STORED)
  })

  it.each<[string, unknown, string]>([
    ['base', { base: BASE }, 'accessChange.base'],
    ['access', { access: ACCESS }, 'accessChange.access'],
    ['a person outside the list', { grantUsers: [U3] }, 'accessChange.grantUsers'],
  ])('a POST refuses %s', async (_title, accessChange, field) => {
    const spec = channel('agent-a', { mode: 'members', users: [U1], teams: [] })
    const create = (change: unknown) =>
      request(cluster.app())
        .post('/admin/communication-channels')
        .send({ metadata: { name: 'created' }, spec, accessChange: change })

    const res = await create(accessChange)
    expect(res.status).toBe(422)
    expect(res.body.errors).toEqual([expect.objectContaining({ field })])
    expectNothingWritten(STORED)

    const accepted = await create({ grantUsers: [U1] })
    expect(accepted.status).toBe(201)
    expect(accepted.body.accessChangeApplied).toBe(true)
    expect(database.grants).toHaveLength(1)
  })

  it('a POST refuses a grant with mode workspace', async () => {
    const res = await request(cluster.app())
      .post('/admin/communication-channels')
      .send({
        metadata: { name: 'created' },
        spec: channel('agent-a', { mode: 'workspace', users: [U1] }),
        accessChange: { grantUsers: [U1] },
      })
    expect(res.status).toBe(422)
    expect(res.body.errors).toEqual([expect.objectContaining({ field: 'accessChange.grantUsers' })])
    expectNothingWritten(STORED)
  })
})

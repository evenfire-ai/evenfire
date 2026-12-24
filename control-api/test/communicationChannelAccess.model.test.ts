import { describe, expect, it, vi } from 'vitest'
import express, { Router } from 'express'
import fc from 'fast-check'
import { AsyncLocalStorage } from 'node:async_hooks'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { config } from '../src/config.js'
import { withTransaction } from '../src/db.js'
import { clerumErrorHandler } from '../src/http/errorHandler.js'
import type { K8sGateway } from '../src/k8s.js'
import type { UiAuthedRequest } from '../src/middleware/controlUIAuth.js'
import { createAdminAgentsRouter } from '../src/routes/admin/agents.js'
import { registerCommunicationChannelCredentialsRoutes } from '../src/routes/admin/communicationChannelCredentials.js'
import { createAdminResourcesRouter } from '../src/routes/admin/resources.js'
import { registerAdminTeamAccessRoutes } from '../src/routes/admin/teamAccess.js'
import { registerAdminUserAccessRoutes } from '../src/routes/admin/userAccess.js'
import {
  checkCommunicationChannelAccess,
  loadCommunicationChannelAccessSubject,
} from '../src/services/communicationChannelAccess.js'
import {
  grantOpenChannelAgentsToNewUser,
  withOpenChannelAgents,
} from '../src/services/directory/newUserChannelGrants.js'
import type { ResourceService } from '../src/services/resourceService.js'
import {
  addTelegramTargetAssociation,
  removeTelegramAssociations,
} from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import {
  type GrantCommit,
  type GrantRow,
  InMemoryGrantStore,
  type StatementKind,
  useGrantStore,
} from './helpers/inMemoryGrantStore.js'
import {
  type ResourceCall,
  createInMemoryResources,
  kubernetesError,
} from './helpers/inMemoryResources.js'

vi.mock('../src/db.js', async importOriginal => {
  const { onGrantStore } = await import('./helpers/inMemoryGrantStore.js')
  return onGrantStore(await importOriginal<typeof import('../src/db.js')>())
})

// Model-based test of who may talk to the agent of a channel. The commands are
// the requests that change a channel or a grant, and the message of a person.
// The fast-check scheduler decides which Kubernetes call or PostgreSQL
// statement finishes next, and a request may fail at one of them. The real
// routes and services run; the fakes are the Kubernetes API and the PostgreSQL
// client.
//
// Every applied channel write and every commit goes to one log, in order, with
// the request that made it. The reference is a replay of that log: for each
// write and commit it computes, from what the request asked for and the state
// just before, what may change. The stored state, the answers and the verdict
// of the access check are then compared with it.

const AGENT_A = 'agent-a'
const AGENT_B = 'agent-b'
const AGENTS = [AGENT_A, AGENT_B] as const
const CONTEXTS: Record<string, string | null> = { [AGENT_A]: 'context-a', [AGENT_B]: null }
const CHANNELS = ['open', 'list-one', 'list-two'] as const
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const USERS = [uuid(1), uuid(2), uuid(3)]
const TEAM = uuid(500)
const ADMIN = uuid(900)

type Mode = 'workspace' | 'members'
type Access = { hostRef: string; mode: Mode; users: string[]; teams: string[] }
type Spec = Record<string, unknown>

type Intent =
  | {
      kind: 'page save with access' | 'event save'
      channel: string
      loaded: Access
      access: Access
      grantUsers: string[]
      grantTeams: string[]
    }
  | { kind: 'page save without access' | 'conversation deletion'; channel: string }
  | {
      kind: 'legacy save'
      channel: string
      hostRef: string
      mode: Mode | null
      users: string[]
      teams: string[]
    }
  | { kind: 'credentials save'; channel: string }
  | { kind: 'association write'; channel: string; user: string; add: boolean }
  | {
      kind: 'grant' | 'revoke'
      table: 'user_agents' | 'team_agents'
      subject: string
      agent: string
    }
  | { kind: 'batch grant'; agent: string; users: string[]; teams: string[] }
  | { kind: 'new user'; user: string }
  | { kind: 'retirement'; user: string }
  | { kind: 'message'; user: string; channel: string }
type Kind = Intent['kind']

const FAILURE_POINTS = [
  'channel list',
  'channel read',
  'channel write',
  'channel write answer',
  'host list',
  'host read',
  'lock',
  'insert',
  'carrier check',
  'commit',
  'commit answer',
  'commit and restore',
] as const
type FailurePoint = (typeof FAILURE_POINTS)[number]
type Fault = { point: FailurePoint; nth: number }

const SAVE_FAULTS: FailurePoint[] = [
  'channel read',
  'channel write',
  'channel write answer',
  'host read',
  'insert',
  'carrier check',
  'commit',
  'commit answer',
  'commit and restore',
]
const WRITE_FAULTS: FailurePoint[] = ['channel read', 'channel write', 'channel write answer']
const FAULTS: Record<Kind, FailurePoint[]> = {
  'event save': SAVE_FAULTS,
  'page save with access': SAVE_FAULTS,
  'legacy save': WRITE_FAULTS,
  'page save without access': WRITE_FAULTS,
  'conversation deletion': WRITE_FAULTS,
  'credentials save': WRITE_FAULTS,
  'association write': WRITE_FAULTS,
  grant: ['channel list', ...WRITE_FAULTS, 'host list', 'lock', 'commit', 'commit answer'],
  revoke: ['host list', 'lock', 'commit', 'commit answer'],
  'batch grant': [
    'channel list',
    ...WRITE_FAULTS,
    'host read',
    'insert',
    'commit',
    'commit answer',
  ],
  'new user': ['channel list', 'host read', 'insert', 'commit', 'commit answer'],
  retirement: ['commit'],
  message: ['channel list'],
}

type Answer = { status: number; body: Record<string, unknown> }
type Request = {
  id: number
  intent: Intent
  fault: Fault | null
  faultHit: boolean
  commitRefused: boolean
  transactions: number
  openTransactions: number
  start: number
  end: number
  answer: Answer
}
type Entry = { request: Request } & (
  | { kind: 'start' | 'end' }
  | { kind: 'read'; verb: 'list' | 'get'; channel?: string }
  | { kind: 'write'; channel: string; before: Spec; after: Spec; openTransactions: number }
  | { kind: 'active users'; ids: string[] }
  | { kind: 'subjects without the agent'; ids: string[] }
  | { kind: 'commit'; commit: GrantCommit }
  | { kind: 'refused commit' }
)
type WriteEntry = Extract<Entry, { kind: 'write' }>

const currentRequest = new AsyncLocalStorage<Request>()
const flush = () => new Promise(done => setImmediate(done))

function accessOf(spec: Spec): Access {
  const access = (spec.access ?? {}) as Partial<Access>
  return {
    hostRef: String(spec.hostRef ?? ''),
    mode: access.mode === 'workspace' ? 'workspace' : 'members',
    users: [...(access.users ?? [])].sort(),
    teams: [...(access.teams ?? [])].sort(),
  }
}

function withoutAccess(spec: Spec): Spec {
  const { hostRef: _hostRef, access: _access, ...rest } = spec
  return rest
}

const union = (a: string[], b: string[]) => [...new Set([...a, ...b])].sort()

class World {
  readonly resources = createInMemoryResources()
  readonly grants = new InMemoryGrantStore()
  readonly log: Entry[] = []
  readonly requests: Request[] = []
  readonly pages = new Map<string, Spec>()
  readonly initial: { channels: Map<string, Access>; grants: Set<string>; active: Set<string> }
  /** Recovery runs one request at a time, with no fault. */
  sequential = false
  private readonly app: express.Express
  private newUsers = 0

  constructor(readonly scheduler: fc.Scheduler) {
    const { grants } = this
    useGrantStore(grants)
    for (const user of USERS) grants.users.set(user, 'active')
    grants.teams.add(TEAM)
    grants.members.set(USERS[2]!, new Set([TEAM]))
    grants.seedGrant('user_agents', USERS[0]!, AGENT_A)
    grants.seedGrant('user_contexts', USERS[0]!, 'context-a')
    grants.seedGrant('team_agents', TEAM, AGENT_B)
    this.connectGrants()

    for (const agent of AGENTS) {
      const contextRef = CONTEXTS[agent]
      this.resources.putHost(agent, contextRef ? { contextRef } : {})
    }
    const channel = (hostRef: string, access: Spec): Spec => ({
      hostRef,
      access,
      telegramSettings: { botHandle: 'evenfire_bot' },
      telegram: [],
    })
    const seeds: Record<string, Spec> = {
      open: channel(AGENT_B, { mode: 'workspace', users: [USERS[0]!], teams: [] }),
      // A channel from before the mode existed.
      'list-one': channel(AGENT_A, { users: [USERS[0]!], teams: [] }),
      'list-two': channel(AGENT_A, { mode: 'members', users: [], teams: [TEAM] }),
    }
    for (const name of CHANNELS) {
      seeds[name]!.credentialsSecretRef = { name: `cc-${name}-credentials` }
      this.resources.putChannel(name, seeds[name]!)
      this.pages.set(name, seeds[name]!)
    }
    this.initial = {
      channels: new Map(CHANNELS.map(name => [name, accessOf(seeds[name]!)])),
      grants: new Set(grants.grants().map(grantKey)),
      active: new Set(USERS),
    }
    const gateway = this.connectResources()
    this.app = express()
    this.app.use((req: UiAuthedRequest, _res, next) => {
      req.adminAuth = { sub: ADMIN } as UiAuthedRequest['adminAuth']
      next()
    })
    const router = Router()
    registerCommunicationChannelCredentialsRoutes(router, gateway)
    registerAdminUserAccessRoutes(router, gateway)
    registerAdminTeamAccessRoutes(router, gateway)
    this.app.use(router, createAdminAgentsRouter(gateway), createAdminResourcesRouter(gateway))
    this.app.use(clerumErrorHandler)
  }

  stored(channel: string): Spec {
    return structuredClone(this.resources.channelSpec(channel)!)
  }

  nextUser(): string {
    this.newUsers += 1
    return uuid(10 + this.newUsers)
  }

  private request(): Request {
    const request = currentRequest.getStore()
    if (!request) throw new Error('a call outside a request')
    return request
  }

  private async turn(label: string): Promise<void> {
    if (this.sequential) return
    const { id, intent } = this.request()
    await this.scheduler.schedule(Promise.resolve(), `#${id} ${intent.kind}: ${label}`)
  }

  /** Whether the fault of the request falls on this step. */
  private fails(...points: FailurePoint[]): boolean {
    const request = this.request()
    const { fault } = request
    if (!fault || request.faultHit || !points.includes(fault.point)) return false
    fault.nth -= 1
    if (fault.nth > 0) return false
    request.faultHit = true
    return true
  }

  private connectGrants(): void {
    const { grants } = this
    grants.beforeStatement = async (kind: StatementKind) => {
      await this.turn(kind)
      if (kind === 'lock' || kind === 'insert' || kind === 'carrier check') {
        if (this.fails(kind)) throw new Error(`the ${kind} statement failed`)
      }
    }
    grants.commitOutcome = () => {
      if (this.fails('commit', 'commit and restore')) {
        this.request().commitRefused = true
        this.log.push({ kind: 'refused commit', request: this.request() })
        return 'refused'
      }
      return this.fails('commit answer') ? 'applied, answer lost' : 'applied'
    }
    grants.onCommit = commit => this.log.push({ kind: 'commit', request: this.request(), commit })
    grants.onSubjectsRead = (kind, ids) => this.log.push({ kind, request: this.request(), ids })
    grants.onTransaction = change => {
      const request = this.request()
      if (change === 'opened') request.transactions += 1
      request.openTransactions += change === 'opened' ? 1 : -1
    }
  }

  private connectResources(): K8sGateway {
    const { resources } = this
    resources.onCall = async (call: ResourceCall) => {
      const verb = call.verb === 'replace' ? 'write' : call.verb === 'get' ? 'read' : 'list'
      const object = call.plural === 'hosts' ? 'host' : 'channel'
      await this.turn(`${object} ${verb} ${call.name ?? ''}`)
      const request = this.request()
      const restoring = request.commitRefused && request.fault?.point === 'commit and restore'
      if (this.fails(`${object} ${verb}` as FailurePoint) || (restoring && verb === 'write')) {
        throw kubernetesError(500)
      }
      if (object === 'channel' && call.verb !== 'replace') {
        this.log.push({ kind: 'read', request, verb: call.verb, channel: call.name })
      }
    }
    // The in-memory API applies every accepted replace through `put`.
    const put = resources.put.bind(resources)
    resources.put = (plural, name, spec, namespace) => {
      const before = this.stored(name)
      put(plural, name, spec, namespace)
      const request = this.request()
      const { openTransactions } = request
      const after = this.stored(name)
      this.log.push({ kind: 'write', request, channel: name, before, after, openTransactions })
    }

    // The objects of the in-memory API have no uid, and a restore needs one.
    const gateway = resources.gateway as unknown as ResourceService
    const withUid = (object: unknown): unknown => {
      const { metadata, ...rest } = object as { metadata: { name: string } }
      return { ...rest, metadata: { ...metadata, uid: `uid-${metadata.name}` } }
    }
    const { getResource, updateResource, mutateResource } = {
      getResource: gateway.getResource.bind(gateway),
      updateResource: gateway.updateResource.bind(gateway),
      mutateResource: gateway.mutateResource.bind(gateway),
    }
    const answer = async (write: () => Promise<unknown>): Promise<unknown> => {
      const writes = () =>
        this.log.filter(entry => entry.kind === 'write' && entry.request === this.request()).length
      const before = writes()
      const result = await write()
      if (writes() > before && this.fails('channel write answer')) throw kubernetesError(504)
      return withUid(result)
    }
    const secrets = new Map<string, object>()
    Object.assign(gateway, {
      getResource: async (...args: Parameters<typeof getResource>) =>
        withUid(await getResource(...args)),
      updateResource: (...args: Parameters<typeof updateResource>) =>
        answer(() => updateResource(...args)),
      mutateResource: (...args: Parameters<typeof mutateResource>) =>
        answer(() => mutateResource(...args)),
      getSecret: async (name: string) => {
        const data = secrets.get(name)
        if (!data) throw kubernetesError(404)
        return { metadata: { name }, data }
      },
      createSecret: async ({ name, stringData }: { name: string; stringData: object }) => {
        secrets.set(name, stringData)
      },
      mergeSecret: async () => undefined,
    })
    return gateway as unknown as K8sGateway
  }

  /** One request through the real routes, without a socket. */
  private send(method: string, url: string, body: unknown = {}): Promise<Answer> {
    return new Promise(resolve => {
      const req = Object.assign(new IncomingMessage(new Socket()), {
        method,
        url,
        body: structuredClone(body),
      })
      const res = new ServerResponse(req)
      res.end = ((chunk?: unknown) => {
        resolve({ status: res.statusCode, body: JSON.parse(String(chunk ?? '{}')) })
        return res
      }) as typeof res.end
      this.app(req as unknown as express.Request, res as unknown as express.Response)
    })
  }

  start(intent: Intent, fault: Fault | null): Request {
    const request: Request = {
      id: this.requests.length + 1,
      intent,
      fault: fault && { ...fault },
      faultHit: false,
      commitRefused: false,
      transactions: 0,
      openTransactions: 0,
      start: this.log.length,
      end: -1,
      answer: { status: 0, body: {} },
    }
    this.requests.push(request)
    this.log.push({ kind: 'start', request })
    void currentRequest.run(request, async () => {
      try {
        request.answer = await this.perform(intent)
      } catch (error) {
        // A service that is called without a route: the caller sees the error.
        request.answer = { status: 500, body: { error: String(error) } }
      }
      request.end = this.log.length
      this.log.push({ kind: 'end', request })
    })
    return request
  }

  private async savePage(
    channel: string,
    change: { access?: Access; accessChange: unknown; spec?: Spec }
  ): Promise<Answer> {
    const loaded = this.pages.get(channel)!
    const shown = change.access ?? accessOf(loaded)
    const { hostRef, ...access } = shown
    const answer = await this.send('PUT', `/admin/communication-channels/${channel}`, {
      spec: { ...loaded, ...change.spec, hostRef, access },
      accessChange: change.accessChange,
    })
    // An accepted save leaves the page with the stored channel.
    if (answer.status === 200) this.pages.set(channel, answer.body.spec as Spec)
    return answer
  }

  private async perform(intent: Intent): Promise<Answer> {
    const { gateway } = this.resources
    const done = { status: 200, body: {} }
    switch (intent.kind) {
      case 'event save':
      case 'page save with access': {
        const { access, loaded, grantUsers, grantTeams } = intent
        const { hostRef: _hostRef, mode, ...list } = access
        return this.savePage(intent.channel, {
          access,
          accessChange: {
            base: loaded,
            access: mode === 'members' ? { mode, ...list } : { mode },
            grantUsers,
            grantTeams,
          },
        })
      }
      case 'page save without access':
        return this.savePage(intent.channel, {
          accessChange: {},
          spec: { telegramSettings: { botHandle: 'evenfire_bot', replyOnlyWhenMentioned: true } },
        })
      case 'conversation deletion':
        return this.savePage(intent.channel, { accessChange: {}, spec: { telegram: [] } })
      case 'legacy save': {
        const { hostRef, mode, users, teams } = intent
        return this.send('PUT', `/admin/communication-channels/${intent.channel}`, {
          spec: {
            ...this.stored(intent.channel),
            hostRef,
            access: { ...(mode && { mode }), users, teams },
          },
        })
      }
      case 'credentials save':
        return this.send('PUT', `/admin/communication-channels/${intent.channel}/credentials`, {
          'telegram-bot-token': 'fixture-token',
        })
      case 'association write': {
        const conversation = { providerChannelId: 'conversation-1' }
        if (!intent.add) {
          await removeTelegramAssociations({ gateway, userId: intent.user, ...conversation })
          return done
        }
        // The confirmation checked the channel as it is when the request starts.
        const outcome = await addTelegramTargetAssociation(
          gateway,
          {
            agentName: String(this.stored(intent.channel).hostRef),
            channelName: intent.channel,
            channelNamespace: config.communicationChannelsNamespace,
          } as Parameters<typeof addTelegramTargetAssociation>[1],
          { userId: intent.user, providerUserId: 'telegram-1', ...conversation }
        )
        return { status: 200, body: { outcome } }
      }
      case 'grant':
      case 'revoke': {
        const kind = intent.table === 'user_agents' ? 'users' : 'teams'
        const url = `/admin/${kind}/${intent.subject}/agents`
        const loaded = await this.send('GET', url)
        if (loaded.status !== 200) return loaded
        const current = [
          ...(loaded.body.agentNames as string[]),
          ...(loaded.body.deletedAgentNames as string[]),
        ]
        const others = current.filter(agent => agent !== intent.agent)
        return this.send('PUT', url, {
          agentNames: intent.kind === 'grant' ? [...others, intent.agent] : others,
          expectedCurrentAgentNames: current,
        })
      }
      case 'batch grant':
        return this.send('POST', `/admin/agents/${intent.agent}/grants`, {
          userIds: intent.users,
          teamIds: intent.teams,
        })
      case 'new user':
        await withOpenChannelAgents(gateway, openChannelAgents =>
          withTransaction(async db => {
            await db.query('INSERT INTO users(id) VALUES ($1)', [intent.user])
            await grantOpenChannelAgentsToNewUser({
              db,
              userId: intent.user,
              operatorSub: ADMIN,
              openChannelAgents,
            })
          })
        )
        return done
      case 'retirement':
        await withTransaction(db =>
          db.query(`UPDATE users SET lifecycle_state = 'retired' WHERE id = $1`, [intent.user])
        )
        return done
      case 'message': {
        const channels = (await gateway.listResource(
          'communicationchannels',
          config.communicationChannelsNamespace
        )) as Array<{ metadata: { name: string }; spec: Spec }>
        const channel = channels.find(item => item.metadata.name === intent.channel)!
        const subject = await loadCommunicationChannelAccessSubject(intent.user)
        return {
          status: 200,
          body: {
            refusal: checkCommunicationChannelAccess(channel.spec, subject, {
              medium: 'telegram',
              providerScopeId: null,
            }),
          },
        }
      }
    }
  }

  /** Releases steps, in the order the scheduler chooses, until every request has ended. */
  async rest(): Promise<void> {
    let idle = 0
    while (this.requests.some(request => request.end < 0)) {
      await flush()
      if (this.scheduler.count() > 0) {
        idle = 0
        await this.scheduler.waitNext(1)
      } else if ((idle += 1) > 20) {
        const stuck = this.requests.filter(request => request.end < 0)
        throw new Error(`requests never ended: ${stuck.map(describeRequest).join('; ')}`)
      }
    }
  }
}

const grantKey = ({ table, subject, item }: GrantRow) => `${table} ${subject} ${item}`

function describeRequest({ id, intent, fault, answer }: Request): string {
  return `#${id} ${JSON.stringify(intent)} fault=${JSON.stringify(fault)} -> ${answer.status} ${JSON.stringify(answer.body)}`
}

// --- The reference -------------------------------------------------------

type State = { channels: Map<string, Access>; grants: Set<string>; active: Set<string> }

const teamsOf = (user: string) => (user === USERS[2] ? [TEAM] : [])

function holds(state: State, user: string, agent: string): boolean {
  if (!state.active.has(user)) return false
  return (
    state.grants.has(`user_agents ${user} ${agent}`) ||
    teamsOf(user).some(team => state.grants.has(`team_agents ${team} ${agent}`))
  )
}

function admits(state: State, user: string, channel: string): boolean {
  const { hostRef, mode, users, teams } = state.channels.get(channel)!
  if (!holds(state, user, hostRef)) return false
  return mode === 'workspace' || users.includes(user) || teamsOf(user).some(t => teams.includes(t))
}

/** A save grants everyone when it opens a channel or moves an open one. */
function isEvent(before: Access, after: Access): boolean {
  if (after.mode !== 'workspace') return false
  return before.mode !== 'workspace' || before.hostRef !== after.hostRef
}

function agentRows(agent: string, users: string[], teams: string[]): string[] {
  const context = CONTEXTS[agent]
  return [
    ...users.map(id => `user_agents ${id} ${agent}`),
    ...teams.map(id => `team_agents ${id} ${agent}`),
    ...(context ? users.map(id => `user_contexts ${id} ${context}`) : []),
    ...(context ? teams.map(id => `team_contexts ${id} ${context}`) : []),
  ]
}

/** What the runs must have met, besides every request and every failure point. */
const SITUATIONS = [
  '409 access_base_changed',
  '409 access_change_required',
  '409 resource_changed',
  '412 grants changed',
  '422 retired person',
  'a save granted everyone',
  'a grant wrote a list channel',
  'a new holder was listed',
  'a list channel was opened or moved during a grant',
  'a holder was revoked during a batch',
  'entries stayed without the grant',
  'a list save left its entry without the grant',
  'a refused commit restored the channel',
  'an open channel stayed without its grants',
  'a commit was applied and its answer lost',
  'a message was admitted',
  'a message was refused',
  'a confirmed conversation was written',
  'a confirmed conversation was refused',
  'a failed request was repeated',
] as const
type Witness = (typeof SITUATIONS)[number] | `fault: ${FailurePoint}` | `success: ${Kind}`

class Reference {
  /** The state after each entry of the log. */
  private readonly states: State[] = []

  constructor(
    private readonly world: World,
    private readonly witness: (name: Witness) => void
  ) {
    let state: State = world.initial
    for (const [index, entry] of world.log.entries()) {
      if (entry.kind === 'write') {
        this.checkWrite(entry, state, index)
        const channels = new Map(state.channels).set(entry.channel, accessOf(entry.after))
        state = { ...state, channels }
      }
      if (entry.kind === 'commit') {
        this.checkCommit(entry.request, entry.commit, state, index)
        const grants = new Set(state.grants)
        for (const row of entry.commit.added) grants.add(grantKey(row))
        for (const row of entry.commit.removed) grants.delete(grantKey(row))
        const active = new Set(state.active)
        for (const id of entry.commit.createdUsers) active.add(id)
        for (const id of entry.commit.retiredUsers) active.delete(id)
        state = { ...state, grants, active }
      }
      this.states.push(state)
    }
  }

  get final(): State {
    return this.states.at(-1) ?? this.world.initial
  }

  private entries<K extends Entry['kind']>(request: Request, kind: K) {
    return this.world.log.flatMap((entry, index) =>
      entry.request === request && entry.kind === kind
        ? [{ ...(entry as Extract<Entry, { kind: K }>), index }]
        : []
    )
  }

  private same(what: string, request: Request, actual: unknown, expected: unknown): void {
    expect({ what, request: describeRequest(request), value: actual }).toEqual({
      what,
      request: describeRequest(request),
      value: expected,
    })
  }

  private checkWrite(entry: WriteEntry, state: State, index: number): void {
    const { request, channel, openTransactions } = entry
    const { intent } = request
    const before = state.channels.get(channel)!
    const after = accessOf(entry.after)
    const earlier = this.entries(request, 'write').filter(write => write.index < index)

    const isSave = 'channel' in intent && !['message', 'association write'].includes(intent.kind)
    if (isSave) this.same('a save writes its own channel', request, channel, intent.channel)

    if (isSave && earlier.length > 0) {
      // Only the restore of an opening whose commit failed, over its own write.
      const [first] = earlier
      this.same('writes of one save', request, earlier.length, 1)
      this.same('what is restored', request, entry.after, first!.before)
      this.same('what a restore replaces', request, entry.before, first!.after)
      this.same(
        'a restore follows the failed commit of an opening',
        request,
        {
          opening: isEvent(accessOf(first!.before), accessOf(first!.after)),
          failed: request.commitRefused || request.fault?.point === 'commit answer',
        },
        { opening: true, failed: true }
      )
      return
    }

    let expected = before
    switch (intent.kind) {
      case 'event save':
      case 'page save with access': {
        // The save may only replace the access that the operator saw.
        this.same('the access a page save replaces', request, before, intent.loaded)
        const { access } = intent
        const list =
          access.mode === 'members'
            ? { users: [...access.users].sort(), teams: [...access.teams].sort() }
            : access.hostRef === before.hostRef
              ? { users: before.users, teams: before.teams }
              : { users: [], teams: [] }
        expected = { hostRef: access.hostRef, mode: access.mode, ...list }
        break
      }
      case 'legacy save':
        expected = {
          hostRef: intent.hostRef,
          mode: intent.mode ?? before.mode,
          users: [...intent.users].sort(),
          teams: [...intent.teams].sort(),
        }
        this.same('a legacy save grants nobody', request, isEvent(before, after), false)
        break
      case 'grant':
      case 'batch grant': {
        const users = intent.kind === 'batch grant' ? intent.users : [intent.subject]
        const teams = intent.kind === 'batch grant' ? intent.teams : [intent.subject]
        const isTeam = intent.kind === 'grant' && intent.table === 'team_agents'
        this.same(
          'the channel a grant writes',
          request,
          { hostRef: before.hostRef, mode: before.mode, openTransactions },
          { hostRef: intent.agent, mode: 'members', openTransactions: 0 }
        )
        this.same(
          'the settings a grant keeps',
          request,
          withoutAccess(entry.after),
          withoutAccess(entry.before)
        )
        // It adds subjects of the request and nobody else, and removes nobody.
        const allowedUsers = intent.kind === 'batch grant' ? users : isTeam ? [] : users
        const allowedTeams = intent.kind === 'batch grant' ? teams : isTeam ? teams : []
        const added = {
          users: after.users.filter(id => !before.users.includes(id)),
          teams: after.teams.filter(id => !before.teams.includes(id)),
        }
        this.same(
          'the entries a grant adds',
          request,
          [
            added.users.every(id => allowedUsers.includes(id)),
            added.teams.every(id => allowedTeams.includes(id)),
          ],
          [true, true]
        )
        expected = {
          ...before,
          users: union(before.users, added.users),
          teams: union(before.teams, added.teams),
        }
        this.witness('a grant wrote a list channel')
        break
      }
      case 'page save without access':
      case 'conversation deletion':
      case 'credentials save':
        break
      case 'association write':
        if (intent.add) this.checkConversationWrite(entry, intent.user, index)
        break
      default:
        this.same('a request that writes no channel', request, 'wrote', 'nothing')
    }
    this.same('the access after a write', request, after, expected)
  }

  /**
   * A confirmed conversation is written for the agent of the channel the request
   * started from, and for a person the channel let in during that attempt: from
   * its read of the channel to its write.
   */
  private checkConversationWrite(entry: WriteEntry, user: string, index: number): void {
    const { request, channel, before, after } = entry
    const read = this.entries(request, 'read')
      .filter(item => item.index < index)
      .at(-1)!
    const attempt = this.states.slice(read.index, index)
    this.same(
      'who a conversation is written for',
      request,
      {
        agent: accessOf(before).hostRef,
        admitted: attempt.some(state => admits(state, user, channel)),
      },
      { agent: this.states[request.start]!.channels.get(channel)!.hostRef, admitted: true }
    )
    const { telegram: earlier, ...kept } = before
    const { telegram: written, ...rest } = after
    this.same('what a conversation write keeps', request, rest, kept)
    this.same(
      'the conversation of the person',
      request,
      (written as Spec[]).filter(group => group.confirmedByUserId === user).length,
      1
    )
    this.same(
      'the conversations of the others',
      request,
      (written as Spec[]).filter(group => group.confirmedByUserId !== user),
      (earlier as Spec[]).filter(group => group.confirmedByUserId !== user)
    )
  }

  private checkCommit(request: Request, commit: GrantCommit, state: State, index: number): void {
    const { intent } = request
    let added: string[] = []
    let removed: string[] = []
    let created: string[] = []
    let retired: string[] = []
    switch (intent.kind) {
      case 'event save':
      case 'page save with access':
      case 'page save without access':
      case 'conversation deletion': {
        // Kubernetes accepted the channel before the grants are committed.
        const [write] = this.entries(request, 'write').filter(entry => entry.index < index)
        this.same('a channel write before the grants', request, Boolean(write), true)
        const access = accessOf(write!.after)
        if (isEvent(accessOf(write!.before), access)) {
          const [read] = this.entries(request, 'active users')
          added = agentRows(access.hostRef, read!.ids, [])
        } else if (intent.kind === 'page save with access') {
          added = agentRows(access.hostRef, intent.grantUsers, intent.grantTeams)
        }
        break
      }
      case 'batch grant':
        added = agentRows(intent.agent, intent.users, intent.teams)
        break
      case 'grant':
        added = [`${intent.table} ${intent.subject} ${intent.agent}`]
        break
      case 'revoke':
        removed = [`${intent.table} ${intent.subject} ${intent.agent}`]
        break
      case 'new user': {
        const [list] = this.entries(request, 'read')
        const open = [...this.states[list!.index]!.channels.values()].filter(
          access => access.mode === 'workspace'
        )
        created = [intent.user]
        added = union(
          open.flatMap(access => agentRows(access.hostRef, [intent.user], [])),
          []
        )
        break
      }
      case 'retirement':
        retired = [intent.user]
        break
    }
    added = added.filter(row => !state.grants.has(row)).sort()
    removed = removed.filter(row => state.grants.has(row)).sort()
    this.same(
      'the rows of a commit',
      request,
      {
        added: commit.added.map(grantKey).sort(),
        removed: commit.removed.map(grantKey).sort(),
        created: commit.createdUsers,
        retired: commit.retiredUsers,
      },
      { added, removed, created, retired }
    )
    const event = (action: string) => (row: string) => {
      const [table, subject, item] = row.split(' ')
      return `${action} ${table!.endsWith('agents') ? 'agent' : 'context'}:${item} ${subject}`
    }
    this.same(
      'one permission event per changed row',
      request,
      [...commit.events].sort(),
      [...added.map(event('permission_grant')), ...removed.map(event('permission_revoke'))].sort()
    )
  }

  /** What each answer promises, and what an error may leave behind. */
  checkAnswers(): void {
    for (const request of this.world.requests) {
      const { intent, answer, fault } = request
      const writes = this.entries(request, 'write')
      const commits = this.entries(request, 'commit')
      const ok = answer.status >= 200 && answer.status < 300

      if (intent.kind === 'message') {
        if (ok) this.checkMessage(request)
        continue
      }
      if (!ok) this.checkRefusal(request, writes, commits.length)
      switch (intent.kind) {
        case 'event save':
        case 'page save with access':
        case 'page save without access':
        case 'conversation deletion':
        case 'legacy save':
          this.checkSave(request, writes, commits)
          break
        case 'grant':
        case 'batch grant':
        case 'revoke':
        case 'new user':
        case 'retirement':
          if (ok) this.same('a success commits once', request, commits.length, 1)
          if (ok && (intent.kind === 'grant' || intent.kind === 'batch grant')) {
            this.checkListed(request, intent.agent, commits[0]!)
          }
          break
        case 'association write':
          if (ok && intent.add) this.checkConversationAnswer(request, writes.length)
          break
      }
      if (fault && request.faultHit) this.witness(`fault: ${fault.point}`)
    }
  }

  /** A refused confirmation leaves the channel as it was. */
  private checkConversationAnswer(request: Request, writes: number): void {
    const outcome = request.answer.body.outcome as { changed: boolean } | { refused: string }
    const refused = 'refused' in outcome
    const wrote = !refused && outcome.changed
    this.same('writes of a confirmed conversation', request, writes, wrote ? 1 : 0)
    if (wrote) this.witness('a confirmed conversation was written')
    if (refused) this.witness('a confirmed conversation was refused')
  }

  private checkSave(
    request: Request,
    writes: Array<WriteEntry & { index: number }>,
    commits: Array<{ commit: GrantCommit; index: number }>
  ): void {
    const { intent, answer } = request
    const [write] = writes
    const event = Boolean(write) && isEvent(accessOf(write!.before), accessOf(write!.after))
    if (answer.status === 200) {
      const grants =
        intent.kind === 'page save with access' &&
        intent.grantUsers.length + intent.grantTeams.length > 0
      this.same('writes of an accepted save', request, writes.length, 1)
      this.same('transactions of a save', request, request.transactions, event || grants ? 1 : 0)
      this.same('commits of a save', request, commits.length, event || grants ? 1 : 0)
      const inserted = commits.flatMap(({ commit }) =>
        commit.added.filter(row => row.table === 'user_agents')
      )
      this.same(
        'the count a save reports',
        request,
        answer.body.grantedEveryone,
        event ? { agent: accessOf(write!.after).hostRef, users: inserted.length } : undefined
      )
      if (event) this.witness('a save granted everyone')
      return
    }
    if (!request.commitRefused || !write) return
    const laterWriter = this.world.log
      .slice(write.index + 1, request.end)
      .some(
        entry =>
          entry.kind === 'write' && entry.channel === write.channel && entry.request !== request
      )
    if (!event) {
      // The entry stays without its grant.
      this.same('writes of a failed list save', request, writes.length, 1)
      this.witness('a list save left its entry without the grant')
    } else if (request.fault?.point === 'commit and restore') {
      this.witness('an open channel stayed without its grants')
    } else if (laterWriter) {
      // The restore lost to a newer write, which stays.
      return
    } else {
      this.same('the channel after a refused commit', request, writes[1]?.after, write.before)
      this.witness('a refused commit restored the channel')
    }
  }

  private checkRefusal(request: Request, writes: WriteEntry[], commits: number): void {
    const { intent, answer, fault } = request
    if (commits > 0) {
      this.same('an error after a commit', request, fault?.point, 'commit answer')
      this.witness('a commit was applied and its answer lost')
    }
    const { start, end } = request
    const others = (channel?: string) =>
      this.world.log
        .slice(start, end)
        .filter(
          entry =>
            entry.kind === 'write' &&
            entry.request !== request &&
            (channel === undefined || entry.channel === channel)
        ).length
    const { status, body } = answer
    if (status === 409 && body.reason === 'access_base_changed') {
      const loaded = 'loaded' in intent ? intent.loaded : null
      const [read] = this.entries(request, 'read')
      const stored = this.states[read!.index]!.channels.get((intent as { channel: string }).channel)
      expect({ stored, request: describeRequest(request) }).not.toEqual({
        stored: loaded,
        request: describeRequest(request),
      })
      this.same('writes of a refused save', request, writes.length, 0)
      this.witness('409 access_base_changed')
    } else if (status === 409 && body.reason === 'access_change_required') {
      const { channel, hostRef, mode } = intent as Extract<Intent, { kind: 'legacy save' }>
      const [read] = this.entries(request, 'read')
      const stored = this.states[read!.index]!.channels.get(channel)!
      const event = isEvent(stored, { ...stored, hostRef, mode: mode ?? stored.mode })
      this.same(
        'only a legacy save that would grant everyone needs an accessChange',
        request,
        { kind: intent.kind, event },
        { kind: 'legacy save', event: true }
      )
      this.same('writes of a refused save', request, writes.length, 0)
      this.same('transactions of a refused save', request, request.transactions, 0)
      this.witness('409 access_change_required')
    } else if (status === 409) {
      const { channel } = intent as { channel: string }
      this.same('409 needs another writer', request, others(channel) > 0, true)
      this.witness('409 resource_changed')
    } else if (status === 412) {
      const { subject } = intent as { subject: string }
      const changed = this.world.log
        .slice(start, end)
        .some(entry => entry.kind === 'commit' && entry.request !== request)
      this.same(
        '412 needs another writer, or a retired person who still has rows',
        request,
        changed || !(subject === TEAM || this.final.active.has(subject)),
        true
      )
      this.witness('412 grants changed')
    } else if (status === 422) {
      const named =
        'grantUsers' in intent ? intent.grantUsers : (intent as { users: string[] }).users
      const retired = (named ?? []).some(id => !this.final.active.has(id))
      this.same('422 names a retired person', request, retired, true)
      this.same('writes of a refused request', request, writes.length, 0)
      this.witness('422 retired person')
    } else {
      // The fault of this request, or three lost races on one channel.
      const channel = typeof body.channel === 'string' ? body.channel : undefined
      this.same('an error has a cause', request, request.faultHit || others(channel) >= 3, true)
      if (status === 503 && writes.length > 0) this.witness('entries stayed without the grant')
    }
  }

  /** Every new holder is in each channel that was a list channel of the agent all along. */
  private checkListed(
    request: Request,
    agent: string,
    { commit, index }: { commit: GrantCommit; index: number }
  ): void {
    const list = this.entries(request, 'read').find(read => read.verb === 'list')
    const lacking = this.entries(request, 'subjects without the agent').flatMap(({ ids }) => ids)
    for (const { table, subject } of commit.added) {
      if (!table.endsWith('_agents')) continue
      // A batch lists the subjects who lack the agent when it reads them. One who
      // loses it after that read gets it back with the channels as they are.
      const held = this.states
        .slice(request.start, index)
        .some(state => state.grants.has(`${table} ${subject} ${agent}`))
      if (request.intent.kind === 'batch grant' && held && !lacking.includes(subject)) {
        this.witness('a holder was revoked during a batch')
        continue
      }
      // A person retired meanwhile holds nothing, whatever the rows say.
      if (table === 'user_agents' && !this.states[index]!.active.has(subject)) continue
      this.same('a grant lists the channels first', request, Boolean(list), true)
      for (const channel of CHANNELS) {
        const window = this.states.slice(list!.index, index + 1).map(s => s.channels.get(channel)!)
        const isList = (access: Access) => access.mode === 'members' && access.hostRef === agent
        if (!window.every(isList)) {
          if (isList(window[0]!)) this.witness('a list channel was opened or moved during a grant')
          continue
        }
        const entries = table === 'user_agents' ? 'users' : 'teams'
        this.same(
          `a new holder in the list of ${channel}`,
          request,
          window.some(access => access[entries].includes(subject)),
          true
        )
        this.witness('a new holder was listed')
      }
    }
  }

  /** Nobody enters who did not hold the agent of the channel at some moment of the message. */
  private checkMessage(request: Request): void {
    const { user, channel } = request.intent as { user: string; channel: string }
    const window = this.states.slice(request.start, request.end + 1)
    const admitted = request.answer.body.refusal === null
    if (admitted) {
      const possible = window.some(({ channels }) => {
        const { hostRef, mode, users, teams } = channels.get(channel)!
        const listed =
          mode === 'workspace' || users.includes(user) || teamsOf(user).some(t => teams.includes(t))
        return listed && window.some(state => holds(state, user, hostRef))
      })
      this.same('an admitted person held the agent', request, possible, true)
      this.witness('a message was admitted')
      return
    }
    // The check reads the person's own agents and the agents of their teams in
    // separate statements. A person whose grant moves from one to the other in
    // between can be refused once, so one of the two must have held all along.
    const heldAllAlong = (rows: (agent: string) => string[]) =>
      window.every(
        state =>
          admits(state, user, channel) &&
          rows(state.channels.get(channel)!.hostRef).some(row => state.grants.has(row))
      )
    this.same(
      'a refused person',
      request,
      heldAllAlong(agent => [`user_agents ${user} ${agent}`]) ||
        heldAllAlong(agent => teamsOf(user).map(team => `team_agents ${team} ${agent}`)),
      false
    )
    this.witness('a message was refused')
  }
}

/** The stored state and the real access check, with no request pending. */
async function checkAtRest(world: World, witness: (name: Witness) => void): Promise<State> {
  const reference = new Reference(world, witness)
  reference.checkAnswers()
  const { final } = reference
  expect(new Map(CHANNELS.map(name => [name, accessOf(world.stored(name))]))).toEqual(
    final.channels
  )
  expect(world.grants.grants().map(grantKey).sort()).toEqual([...final.grants].sort())

  world.sequential = true
  for (const user of world.grants.users.keys()) {
    for (const channel of CHANNELS) {
      const request = world.start({ kind: 'message', user, channel }, null)
      await world.rest()
      expect({ user, channel, admitted: request.answer.body.refusal === null }).toEqual({
        user,
        channel,
        admitted: admits(final, user, channel),
      })
    }
  }
  return final
}

/** Repeats what failed, as the operator is told to, and expects the full result. */
async function recover(world: World, witness: (name: Witness) => void): Promise<void> {
  world.sequential = true
  const isActive = (id: string) => world.grants.users.get(id) === 'active'
  const has = (row: string) => world.grants.grants().some(grant => grantKey(grant) === row)
  const again = async (intent: Intent): Promise<void> => {
    const request = world.start(intent, null)
    await world.rest()
    expect({ request: describeRequest(request), status: request.answer.status }).toEqual({
      request: describeRequest(request),
      status: 200,
    })
  }
  const savePage = async (
    kind: 'event save' | 'page save with access',
    channel: string,
    access: Access,
    grantUsers: string[] = [],
    grantTeams: string[] = []
  ): Promise<void> => {
    // The operator reloads the page before trying again.
    world.pages.set(channel, world.stored(channel))
    const loaded = accessOf(world.stored(channel))
    await again({ kind, channel, loaded, access, grantUsers, grantTeams })
  }
  const expectEveryActiveUserHas = (agent: string): void => {
    for (const [user, state] of world.grants.users) {
      if (state !== 'active') continue
      const rows = agentRows(agent, [user], [])
      expect({ user, rows: rows.filter(has) }).toEqual({ user, rows })
    }
  }

  const failed = world.requests.filter(({ answer }) => answer.status >= 400)
  for (const { intent } of failed) {
    switch (intent.kind) {
      case 'message':
        continue
      case 'event save':
      case 'page save with access': {
        const { channel, access } = intent
        if (access.mode === 'workspace') {
          const stored = accessOf(world.stored(channel))
          if (!isEvent(stored, access)) {
            // Already open: saving it again grants nobody, so it is restricted first.
            const list = { ...access, mode: 'members' as const, users: [], teams: [] }
            await savePage('page save with access', channel, list)
          }
          await savePage('event save', channel, access)
          expectEveryActiveUserHas(access.hostRef)
          break
        }
        // A retired person is taken off the selection.
        const grantUsers = intent.grantUsers.filter(isActive)
        await savePage('page save with access', channel, access, grantUsers, intent.grantTeams)
        const rows = agentRows(access.hostRef, grantUsers, intent.grantTeams)
        expect(rows.filter(has)).toEqual(rows)
        break
      }
      case 'legacy save': {
        const { channel, hostRef, mode } = intent
        const stored = accessOf(world.stored(channel))
        const access = { ...stored, hostRef, mode: mode ?? stored.mode }
        if (isEvent(stored, access)) {
          // Refused without an accessChange: the reloaded page sends one.
          await savePage('event save', channel, access)
          expectEveryActiveUserHas(hostRef)
        } else {
          await again(intent)
        }
        break
      }
      case 'grant':
      case 'revoke': {
        if (intent.table === 'user_agents' && !isActive(intent.subject)) continue
        await again(intent)
        const row = `${intent.table} ${intent.subject} ${intent.agent}`
        expect({ row, held: has(row) }).toEqual({ row, held: intent.kind === 'grant' })
        break
      }
      case 'batch grant': {
        const users = intent.users.filter(isActive)
        if (users.length + intent.teams.length === 0) continue
        await again({ ...intent, users })
        const rows = agentRows(intent.agent, users, intent.teams)
        expect(rows.filter(has)).toEqual(rows)
        break
      }
      case 'new user':
      case 'retirement':
        // The transaction can have committed although its answer was lost.
        if (intent.kind === 'new user' && world.grants.users.has(intent.user)) continue
        await again(intent)
        break
      default:
        await again(intent)
    }
    witness('a failed request was repeated')
  }
}

// --- The commands --------------------------------------------------------

class RequestCommand implements fc.AsyncCommand<object, World> {
  constructor(
    readonly label: string,
    readonly intent: (world: World) => Intent,
    readonly fault: Fault | null
  ) {}
  check = () => true
  async run(_model: object, world: World): Promise<void> {
    world.start(this.intent(world), this.fault)
    await flush()
  }
  toString = () => `${this.label}${this.fault ? ` !${this.fault.point}@${this.fault.nth}` : ''}`
}

class SettleCommand implements fc.AsyncCommand<object, World> {
  constructor(readonly count: number) {}
  check = () => true
  async run(_model: object, world: World): Promise<void> {
    for (let i = 0; i < this.count && world.scheduler.count() > 0; i += 1) {
      await world.scheduler.waitNext(1)
      await flush()
    }
  }
  toString = () => `settle(${this.count})`
}

const agentArb = fc.constantFrom(...AGENTS)
const channelArb = fc.constantFrom(...CHANNELS)
const userArb = fc.constantFrom(...USERS)
const usersArb = fc.subarray(USERS)
const teamsArb = fc.subarray([TEAM])

/** A request of one kind, with a fault at one of its steps in about a third of them. */
function command<T extends object>(
  kind: Kind,
  arb: fc.Arbitrary<T>,
  intent: (args: T, world: World) => Intent
): fc.Arbitrary<RequestCommand> {
  const fault = fc.record({
    point: fc.constantFrom(...FAULTS[kind]),
    nth: fc.constantFrom(1, 1, 2),
  })
  return fc
    .tuple(arb, fc.option(fault, { freq: 2 }))
    .map(
      ([args, chosen]) =>
        new RequestCommand(`${kind}${JSON.stringify(args)}`, world => intent(args, world), chosen)
    )
}

/** The page either shows the stored channel or was loaded some time ago. */
const pageArb = { channel: channelArb, reload: fc.constantFrom(true, true, true, false) }

function loadedAccess(world: World, { channel, reload }: { channel: string; reload: boolean }) {
  if (reload) world.pages.set(channel, world.stored(channel))
  return accessOf(world.pages.get(channel)!)
}

const commandArbs: Array<{
  weight: number
  arbitrary: fc.Arbitrary<fc.AsyncCommand<object, World>>
}> = [
  {
    weight: 4,
    arbitrary: command(
      'event save',
      fc.record({ ...pageArb, hostRef: agentArb }),
      (args, world) => {
        const loaded = loadedAccess(world, args)
        const access: Access = { ...loaded, hostRef: args.hostRef, mode: 'workspace' }
        const { channel } = args
        return { kind: 'event save', channel, loaded, access, grantUsers: [], grantTeams: [] }
      }
    ),
  },
  {
    weight: 4,
    arbitrary: command(
      'page save with access',
      fc.record({
        ...pageArb,
        hostRef: agentArb,
        users: usersArb,
        teams: teamsArb,
        mark: fc.boolean(),
      }),
      ({ hostRef, users, teams, mark, ...page }, world) => ({
        kind: 'page save with access',
        channel: page.channel,
        loaded: loadedAccess(world, page),
        access: { hostRef, mode: 'members', users, teams },
        grantUsers: mark ? users : [],
        grantTeams: mark ? teams : [],
      })
    ),
  },
  {
    weight: 1,
    arbitrary: command('page save without access', fc.record(pageArb), (page, world) => {
      loadedAccess(world, page)
      return { kind: 'page save without access', channel: page.channel }
    }),
  },
  {
    weight: 1,
    arbitrary: command('conversation deletion', fc.record(pageArb), (page, world) => {
      loadedAccess(world, page)
      return { kind: 'conversation deletion', channel: page.channel }
    }),
  },
  {
    weight: 1,
    arbitrary: command(
      'legacy save',
      fc.record({
        channel: channelArb,
        hostRef: agentArb,
        mode: fc.constantFrom<Mode | null>(null, 'members', 'workspace'),
        users: usersArb,
        teams: teamsArb,
      }),
      args => ({ kind: 'legacy save', ...args })
    ),
  },
  {
    weight: 1,
    arbitrary: command('credentials save', fc.record({ channel: channelArb }), args => ({
      kind: 'credentials save',
      ...args,
    })),
  },
  {
    weight: 1,
    arbitrary: command(
      'association write',
      fc.record({ channel: channelArb, user: userArb, add: fc.boolean() }),
      args => ({ kind: 'association write', ...args })
    ),
  },
  ...(['grant', 'revoke'] as const).map(kind => ({
    weight: 2,
    arbitrary: command(
      kind,
      fc.record({ subject: fc.constantFrom(...USERS, TEAM), agent: agentArb }),
      args => ({ kind, table: args.subject === TEAM ? 'team_agents' : 'user_agents', ...args })
    ),
  })),
  {
    weight: 3,
    arbitrary: command(
      'batch grant',
      fc
        .record({ agent: agentArb, users: usersArb, teams: teamsArb })
        .filter(({ users, teams }) => users.length + teams.length > 0),
      args => ({ kind: 'batch grant', ...args })
    ),
  },
  {
    weight: 1,
    arbitrary: command('new user', fc.constant({}), (_args, world) => ({
      kind: 'new user',
      user: world.nextUser(),
    })),
  },
  {
    weight: 1,
    arbitrary: command('retirement', fc.record({ user: userArb }), args => ({
      kind: 'retirement',
      ...args,
    })),
  },
  {
    weight: 3,
    arbitrary: command('message', fc.record({ user: userArb, channel: channelArb }), args => ({
      kind: 'message',
      ...args,
    })),
  },
  { weight: 8, arbitrary: fc.integer({ min: 1, max: 12 }).map(n => new SettleCommand(n)) },
]

describe('communication channel access model', () => {
  it('refuses a person between the write that opens a channel and its commit, and admits them after it', async () => {
    const world = new World(fc.schedulerFor([]))
    world.sequential = true
    let commit = () => undefined as void
    const held = new Promise<void>(resolve => {
      commit = resolve
    })
    const beforeStatement = world.grants.beforeStatement
    world.grants.beforeStatement = async kind => {
      if (kind === 'commit') await held
      await beforeStatement(kind)
    }
    const until = async (condition: () => boolean) => {
      for (let i = 0; i < 100 && !condition(); i += 1) await flush()
      expect(condition()).toBe(true)
    }
    const message = async () => {
      const request = world.start({ kind: 'message', user: USERS[1]!, channel: 'list-one' }, null)
      await until(() => request.end >= 0)
      return request.answer.body.refusal
    }

    const loaded = accessOf(world.stored('list-one'))
    const opening = world.start(
      {
        kind: 'event save',
        channel: 'list-one',
        loaded,
        access: { ...loaded, mode: 'workspace' },
        grantUsers: [],
        grantTeams: [],
      },
      null
    )
    await until(() => world.log.some(entry => entry.kind === 'write'))
    expect(accessOf(world.stored('list-one')).mode).toBe('workspace')
    expect(await message()).toBe('agent_missing')
    expect(opening.end).toBe(-1)

    commit()
    await world.rest()
    expect(opening.answer.status).toBe(200)
    expect(await message()).toBeNull()
    await checkAtRest(world, () => undefined)
  })

  it('keeps the channel, the grants and the access check in agreement whatever the order and the failures', async () => {
    const seen = new Map<Witness, number>()
    const count = (name: Witness) => seen.set(name, (seen.get(name) ?? 0) + 1)

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands([fc.oneof(...commandArbs)], { maxCommands: 24, size: 'max' }),
        async (scheduler, commands) => {
          const world = new World(scheduler)
          await fc.asyncModelRun(() => ({ model: {}, real: world }), commands)
          await world.rest()
          const generated = [...world.requests]

          await checkAtRest(world, count)
          for (const { intent, answer } of generated) {
            if (answer.status === 200) count(`success: ${intent.kind}`)
          }
          await recover(world, count)
          await checkAtRest(world, () => undefined)
        }
      ),
      { numRuns: 1500, seed: 20261221 }
    )
    const required: Witness[] = [
      ...SITUATIONS,
      ...FAILURE_POINTS.map(point => `fault: ${point}` as const),
      ...(Object.keys(FAULTS) as Kind[]).map(kind => `success: ${kind}` as const),
    ]
    expect(required.filter(name => !seen.has(name))).toEqual([])
  }, 300_000)
})

import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import request from 'supertest'
import type { createApp } from '../../src/app.js'
import { encodeTeamsTargetId } from '../../src/utils/teamsTargetId.js'
import type { MockGateway } from '../mockGateway.js'

// Teams apps in a MockGateway, people with and without access to them, a fake of
// the Microsoft hosts, and calls to the reader's thread-participation route.
// Every id is synthetic.

export const READER_TOKEN = 'dev-wa-reader-token'
export const TEAMS_CHANNEL = '19:channel-fixture@thread.tacv2'
export const TEAM_GROUP_ID = '44444444-4444-4444-8444-444444444444'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const SERVICE_URL = 'https://smba.trafficmanager.net/fixture/'
const NAMESPACE = 'channels'

export type TeamsApp = {
  name: string
  appId: string
  appPassword: string
  targetId: string
  ref: string
  hostRef: string
  tenantId: string
}

function b64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

/** Seeds one Teams channel: its credentials Secret and its CR. */
export async function seedTeamsApp(gateway: MockGateway, name: string): Promise<TeamsApp> {
  const appId = randomUUID()
  const appPassword = `fixture-password-${randomUUID()}`
  const hostRef = `host-${name}`
  gateway.seedSecret(`${name}-credentials`, NAMESPACE, {
    data: { 'teams-app-password': b64(appPassword) },
  })
  await gateway.createResource(
    'communicationchannels',
    {
      metadata: { name },
      spec: {
        credentialsSecretRef: { name: `${name}-credentials` },
        hostRef,
        teamsSettings: { appId, appName: name, tenantId: TENANT_ID },
      },
    },
    NAMESPACE
  )
  return {
    name,
    appId,
    appPassword,
    targetId: encodeTeamsTargetId(NAMESPACE, name),
    ref: `${NAMESPACE}/${name}`,
    hostRef,
    tenantId: TENANT_ID,
  }
}

/** The `sender` of a thread-participation body. */
export type ThreadSender = {
  providerUserId: string
  providerDirectoryUserId: string | null
  providerChannelId: string
  serviceUrl: string
}

/** What access to a channel is granted from; a `TeamsApp` has it. */
export type ChannelOfHost = { name: string; hostRef: string }

/** A person who writes in Teams. */
export type TeamsPerson = {
  /** The person's Evenfire user, or null when they have none. */
  userId: string | null
  /** The address Bot Connector gives for the person. */
  email: string
  directoryUserId: string
  sender: ThreadSender
}

export type PersonWithUser = TeamsPerson & { userId: string }

/** A new person without an Evenfire user. */
export function strangerInTeams(): TeamsPerson {
  const directoryUserId = randomUUID()
  return {
    userId: null,
    email: `person-${directoryUserId}@example.test`,
    directoryUserId,
    sender: {
      providerUserId: `29:fixture-${directoryUserId}`,
      providerDirectoryUserId: directoryUserId,
      providerChannelId: TEAMS_CHANNEL,
      serviceUrl: SERVICE_URL,
    },
  }
}

/** A new person whose Teams address is their user's email. Not linked and without access. */
export async function personWithUser(db: Pool): Promise<PersonWithUser> {
  const person = strangerInTeams()
  const userId = randomUUID()
  await db.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'fixture person')`, [
    userId,
    person.email,
  ])
  return { ...person, userId }
}

/** Links the person's Teams account to their user. */
export async function linkPerson(
  db: Pool,
  person: PersonWithUser,
  tenantId = TENANT_ID
): Promise<void> {
  await db.query(
    `INSERT INTO external_channel_identities
       (user_id, medium, provider_scope_id, provider_account_id, origin)
     VALUES ($1, 'teams', $2, $3, 'code')`,
    [person.userId, tenantId, person.directoryUserId]
  )
}

/** Links the person's Teams account by email, with a link that is due for its daily check. */
export async function linkPersonByEmailCheckDue(db: Pool, person: PersonWithUser): Promise<void> {
  await db.query(
    `INSERT INTO external_channel_identities
       (user_id, medium, provider_scope_id, provider_account_id, origin, email_checked_at)
     VALUES ($1, 'teams', $2, $3, 'email', now() - interval '2 days')`,
    [person.userId, TENANT_ID, person.directoryUserId]
  )
}

/** Lets the pause that a failed member lookup put on the channel's lookups run out. */
export async function endLookupPause(db: Pool, communicationChannelRef: string): Promise<void> {
  const ended = await db.query(
    `UPDATE external_channel_lookup_pauses SET paused_until = now()
      WHERE communication_channel_ref = $1 AND medium = 'teams' AND paused_until > now()`,
    [communicationChannelRef]
  )
  if (ended.rowCount !== 1) throw new Error('the channel has no lookup pause to end')
}

/** Ends the person's link as an unlink in Evenfire does: the account stays blocked. */
export async function unlinkPerson(
  db: Pool,
  person: PersonWithUser,
  reason: 'user_unlink' | 'admin_removal'
): Promise<void> {
  const ended = await db.query(
    `UPDATE external_channel_identities SET disabled_at = now(), disabled_reason = $2
      WHERE user_id = $1 AND disabled_at IS NULL`,
    [person.userId, reason]
  )
  if (ended.rowCount !== 1) throw new Error('the person has no link to end')
}

type StoredChannel = {
  spec: { access?: { mode?: 'workspace' | 'members'; users?: string[]; teams?: string[] } }
}

/** The channel as the gateway holds it: a change to it is a change of the stored channel. */
async function storedChannel(gateway: MockGateway, channel: ChannelOfHost): Promise<StoredChannel> {
  return (await gateway.getResource(
    'communicationchannels',
    channel.name,
    NAMESPACE
  )) as StoredChannel
}

async function addToChannelAccess(
  gateway: MockGateway,
  channel: ChannelOfHost,
  list: 'users' | 'teams',
  id: string
): Promise<void> {
  const resource = await storedChannel(gateway, channel)
  const access = resource.spec.access ?? {}
  resource.spec.access = { ...access, [list]: [...(access[list] ?? []), id] }
}

export type GrantAccess = (
  db: Pool,
  gateway: MockGateway,
  channel: ChannelOfHost,
  userId: string
) => Promise<void>

/** Gives the user the channel's Host, and no entry in the channel's access. */
export async function giveHost(db: Pool, channel: ChannelOfHost, userId: string): Promise<void> {
  await db.query(`INSERT INTO user_agents (user_id, agent_name) VALUES ($1, $2)`, [
    userId,
    channel.hostRef,
  ])
}

/** Opens the channel to everybody who has its Host, whatever its access lists say. */
export async function openToWorkspace(gateway: MockGateway, channel: ChannelOfHost) {
  const resource = await storedChannel(gateway, channel)
  resource.spec.access = { ...resource.spec.access, mode: 'workspace' }
}

/** Gives the user the channel's Host and an entry of their own in the channel's access. */
export const grantDirectAccess: GrantAccess = async (db, gateway, channel, userId) => {
  await giveHost(db, channel, userId)
  await addToChannelAccess(gateway, channel, 'users', userId)
}

/**
 * Puts the user in a new team that has the channel's Host and an entry in the
 * channel's access. The user gets neither of the two directly.
 */
export const grantTeamAccess: GrantAccess = async (db, gateway, channel, userId) => {
  const team = await db.query<{ id: string }>(`INSERT INTO teams (name) VALUES ($1) RETURNING id`, [
    `fixture-team-${randomUUID()}`,
  ])
  const teamId = team.rows[0].id
  await db.query(
    `INSERT INTO team_members (team_id, user_id, role, status)
     VALUES ($1, $2, 'member', 'active')`,
    [teamId, userId]
  )
  await db.query(`INSERT INTO team_agents (team_id, agent_name) VALUES ($1, $2)`, [
    teamId,
    channel.hostRef,
  ])
  await addToChannelAccess(gateway, channel, 'teams', teamId)
}

export type ThreadMessage = {
  channelId: string
  rootId: string
  teamGroupId: string | null
  namesThisBot: boolean
  namesAnotherBot: boolean
  opensThread: boolean
  sender: ThreadSender
}

export function participationPath(targetId: string): string {
  return `/api/v1/internal/workflow-approval-reader/teams-targets/${encodeURIComponent(
    targetId
  )}/thread-participation`
}

/** One call to the participation route, as the reader makes it. */
export function postParticipation(
  app: ReturnType<typeof createApp>,
  teamsApp: TeamsApp,
  message: unknown
) {
  return request(app)
    .post(participationPath(teamsApp.targetId))
    .set('authorization', `Bearer ${READER_TOKEN}`)
    .set('x-service-token', 'workflow-approval-reader')
    .send(message as object)
}

/** A point a call waits at until the test lets it go on. */
export class Gate {
  readonly reached: Promise<void>
  private markReached!: () => void
  private readonly opened: Promise<void>
  open!: () => void

  constructor() {
    this.reached = new Promise(resolve => {
      this.markReached = resolve
    })
    this.opened = new Promise(resolve => {
      this.open = resolve
    })
  }

  async wait(): Promise<void> {
    this.markReached()
    await this.opened
  }
}

type MicrosoftCall = {
  url: string
  init: RequestInit
}

type MicrosoftHandler = (call: MicrosoftCall) => Response | Promise<Response>

/**
 * The Microsoft sign-in, Graph and Bot Connector hosts, in place of `fetch`.
 * Unless a test queues another answer, a token request succeeds with a new
 * token, a message read answers from `authors`, by the id of the thread's first
 * message, and a member read answers for the people who `joined`. A request to
 * any other host fails the call.
 */
export class FakeMicrosoft {
  readonly tokenCalls: MicrosoftCall[] = []
  readonly graphCalls: MicrosoftCall[] = []
  readonly memberCalls: MicrosoftCall[] = []
  /** The `from` of each first message; a message that is not here does not exist. */
  readonly authors = new Map<string, unknown>()
  private readonly nextToken: MicrosoftHandler[] = []
  private readonly nextGraph: MicrosoftHandler[] = []
  private readonly nextMember: MicrosoftHandler[] = []
  /** By directory object id. */
  private readonly members = new Map<string, Record<string, unknown>>()

  /** The answer of the next token request that has none queued before it. */
  queueToken(handler: MicrosoftHandler): void {
    this.nextToken.push(handler)
  }

  /** The answer of the next message read that has none queued before it. */
  queueGraph(handler: MicrosoftHandler): void {
    this.nextGraph.push(handler)
  }

  /** The answer of the next member read that has none queued before it. */
  queueMember(handler: MicrosoftHandler): void {
    this.nextMember.push(handler)
  }

  /** Makes the person a member Bot Connector knows, with their address. */
  joined(person: TeamsPerson, tenantId = TENANT_ID): void {
    this.members.set(person.directoryUserId, {
      id: person.sender.providerUserId,
      aadObjectId: person.directoryUserId,
      tenantId,
      userPrincipalName: person.email,
      email: person.email,
      userRole: 'user',
    })
  }

  /** The member a request names, as Bot Connector answers it. */
  storedMember(call: MicrosoftCall): Response {
    const member = this.members.get(new URL(call.url).pathname.split('/').at(-1)!)
    if (member) return Response.json(member)
    return Response.json({ error: { code: 'MemberNotFoundInConversation' } }, { status: 404 })
  }

  postedByApp(rootId: string, app: TeamsApp): void {
    this.authors.set(rootId, {
      application: { id: app.appId, displayName: 'fixture app', applicationIdentityType: 'bot' },
      user: null,
    })
  }

  postedByPerson(rootId: string): void {
    this.authors.set(rootId, {
      application: null,
      user: { id: 'fixture-person', displayName: 'fixture person' },
    })
  }

  postedBySystem(rootId: string): void {
    this.authors.set(rootId, null)
  }

  /** The stored first message, as Graph answers it. */
  storedMessage(call: MicrosoftCall): Response {
    const rootId = decodeURIComponent(new URL(call.url).pathname.split('/').at(-1)!)
    if (!this.authors.has(rootId)) {
      return Response.json({ error: { code: 'NotFound' } }, { status: 404 })
    }
    return Response.json({
      id: rootId,
      messageType: 'message',
      from: this.authors.get(rootId),
      body: { contentType: 'html', content: 'fixture text' },
    })
  }

  readonly fetch = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
    const call: MicrosoftCall = { url: String(input), init }
    const host = new URL(call.url).hostname
    if (host === 'login.microsoftonline.com') {
      this.tokenCalls.push(call)
      const handler = this.nextToken.shift()
      if (handler) return handler(call)
      return Response.json({
        access_token: `fixture-graph-token-${this.tokenCalls.length}`,
        expires_in: 3599,
      })
    }
    if (host === 'graph.microsoft.com') {
      this.graphCalls.push(call)
      const handler = this.nextGraph.shift()
      return handler ? handler(call) : this.storedMessage(call)
    }
    if (host === 'smba.trafficmanager.net') {
      this.memberCalls.push(call)
      const handler = this.nextMember.shift()
      return handler ? handler(call) : this.storedMember(call)
    }
    throw new Error(`unexpected host ${host}`)
  }
}

import { randomUUID } from 'node:crypto'
import request from 'supertest'
import type { createApp } from '../../src/app.js'
import { encodeTeamsTargetId } from '../../src/utils/teamsTargetId.js'
import type { MockGateway } from '../mockGateway.js'

// Teams apps in a MockGateway, a fake of the two Microsoft hosts a thread's
// author is read from, and calls to the reader's thread-participation route.
// Every id is synthetic.

export const READER_TOKEN = 'dev-wa-reader-token'
export const TEAMS_CHANNEL = '19:channel-fixture@thread.tacv2'
export const TEAM_GROUP_ID = '44444444-4444-4444-8444-444444444444'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const NAMESPACE = 'channels'

export type TeamsApp = {
  name: string
  appId: string
  appPassword: string
  targetId: string
  ref: string
}

function b64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

/** Seeds one Teams channel: its credentials Secret and its CR. */
export async function seedTeamsApp(gateway: MockGateway, name: string): Promise<TeamsApp> {
  const appId = randomUUID()
  const appPassword = `fixture-password-${randomUUID()}`
  gateway.seedSecret(`${name}-credentials`, NAMESPACE, {
    data: { 'teams-app-password': b64(appPassword) },
  })
  await gateway.createResource(
    'communicationchannels',
    {
      metadata: { name },
      spec: {
        credentialsSecretRef: { name: `${name}-credentials` },
        hostRef: `host-${name}`,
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
  }
}

export type ThreadMessage = {
  channelId: string
  rootId: string
  teamGroupId: string | null
  namesThisBot: boolean
  namesAnotherBot: boolean
  opensThread: boolean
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
 * The Microsoft sign-in and Graph hosts, in place of `fetch`. Unless a test
 * queues another answer, a token request succeeds with a new token, and a
 * message read answers from `authors`, by the id of the thread's first message.
 * A request to any other host fails the call.
 */
export class FakeMicrosoft {
  readonly tokenCalls: MicrosoftCall[] = []
  readonly graphCalls: MicrosoftCall[] = []
  /** The `from` of each first message; a message that is not here does not exist. */
  readonly authors = new Map<string, unknown>()
  private readonly nextToken: MicrosoftHandler[] = []
  private readonly nextGraph: MicrosoftHandler[] = []

  /** The answer of the next token request that has none queued before it. */
  queueToken(handler: MicrosoftHandler): void {
    this.nextToken.push(handler)
  }

  /** The answer of the next message read that has none queued before it. */
  queueGraph(handler: MicrosoftHandler): void {
    this.nextGraph.push(handler)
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
    throw new Error(`unexpected host ${host}`)
  }
}

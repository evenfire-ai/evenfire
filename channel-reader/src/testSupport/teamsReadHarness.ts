/**
 * Test support: a real ChannelReader with a real TeamsAdapter and a real
 * RPCClient. Only HTTP is replaced: one `fetch` stands for the Microsoft login
 * service, Microsoft Graph, the Bot Connector and mcp-host, and records every
 * request it gets.
 */
import { vi } from 'vitest'
import {
  type GraphJson,
  TEAMS_GRAPH,
  graphError,
  graphPage,
} from '../__tests__/fixtures/teamsGraph'
import type { TeamsMessageHandoff } from '../handoffServer'
import { ChannelReader } from '../main'
import { RPCClient } from '../rpcClient'
import type { CommunicationChannelCRD } from '../types'
import { awaitQueuedHandoffs } from './awaitQueuedHandoffs'

export const TEAMS_SERVICE_URL = 'https://smba.trafficmanager.net/amer/'
const HOST_URL = 'http://mcp-host.test'

export type RecordedCall = {
  service: 'token' | 'graph' | 'member' | 'post' | 'authorize' | 'senders' | 'message'
  /** Path and query, decoded. */
  path: string
  body: Record<string, unknown>
}

export type TeamsReadAnswers = {
  graph: (path: string) => Response | Promise<Response>
  member: (userId: string) => Response | Promise<Response>
  senders: (body: Record<string, unknown>) => Response | Promise<Response>
  authorize: () => Response | Promise<Response>
  token: (scope: string) => Response | Promise<Response>
  post: () => Response | Promise<Response>
}

/** What Graph lists for one conversation: a thread's first post, and the entries newest first. */
export function graphConversation(
  entries: readonly GraphJson[],
  root?: GraphJson
): TeamsReadAnswers['graph'] {
  return path => {
    if (/\/messages\/\d+$/.test(path.split('?')[0]!)) {
      return root ? Response.json(root) : new Response(null, { status: 404 })
    }
    return Response.json(graphPage(entries))
  }
}

/** The sender check as control-api answers it: `members` are linked, the bots are of the tenant. */
export function sendersAnswer(members: readonly string[]): TeamsReadAnswers['senders'] {
  return body => {
    const applicationIds = body.applicationIds as string[]
    return Response.json({
      members: (body.userIds as string[]).filter(id => members.includes(id)),
      thisBot: applicationIds.includes(TEAMS_GRAPH.appId) ? TEAMS_GRAPH.appId : null,
      evenfireBots: applicationIds.filter(id => id === TEAMS_GRAPH.otherAppId),
    })
  }
}

const TEAMS_CC: CommunicationChannelCRD = {
  name: 'teams-cc',
  namespace: 'channels',
  spec: {
    hostRef: 'test-host',
    credentialsSecretRef: { name: 'cc-teams-cc-credentials' },
    teamsSettings: { appId: TEAMS_GRAPH.appId, tenantId: TEAMS_GRAPH.tenantId },
    teams: [],
  },
}

/** The channel after an edit of its spec: only a changed set rebuilds the adapters. */
const editedTeamsChannel = (): CommunicationChannelCRD => ({
  ...TEAMS_CC,
  spec: {
    ...TEAMS_CC.spec,
    teamsSettings: { ...TEAMS_CC.spec.teamsSettings!, replyOnlyWhenMentioned: true },
  },
})

export async function teamsReadHarness(overrides: Partial<TeamsReadAnswers> = {}) {
  const answers: TeamsReadAnswers = {
    graph: graphConversation([]),
    // As the Bot Connector answers for somebody who is not in the conversation.
    member: () => Response.json(graphError('MemberNotFoundInConversation'), { status: 404 }),
    senders: sendersAnswer([TEAMS_GRAPH.senderId, TEAMS_GRAPH.personId]),
    authorize: () => Response.json({ authorized: true }),
    token: () => Response.json({ access_token: 'fake-test-token', expires_in: 3600 }),
    post: () => Response.json({ id: 'posted-1' }),
    ...overrides,
  }
  const calls: RecordedCall[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input))
      const path = decodeURIComponent(url.pathname + url.search)
      const isForm = init?.body instanceof URLSearchParams
      const body = (
        isForm
          ? Object.fromEntries(init.body as URLSearchParams)
          : init?.body
            ? JSON.parse(String(init.body))
            : {}
      ) as Record<string, unknown>
      const record = (service: RecordedCall['service']) => calls.push({ service, path, body })
      if (url.hostname === 'login.microsoftonline.com') {
        record('token')
        return answers.token(String(body.scope))
      }
      if (url.hostname === 'graph.microsoft.com') {
        record('graph')
        return answers.graph(path)
      }
      if (url.href.startsWith(HOST_URL)) {
        if (url.pathname.endsWith('/authorize')) {
          record('authorize')
          return answers.authorize()
        }
        if (url.pathname.endsWith('/teams-context-senders')) {
          record('senders')
          return answers.senders(body)
        }
        if (url.pathname === '/v1/runtime/messages') {
          record('message')
          return Response.json({ success: true, status: 'completed', response: 'The answer.' })
        }
      }
      if (url.href.startsWith(TEAMS_SERVICE_URL)) {
        const member = /\/members\/([^/?]+)$/.exec(path)
        if (member) {
          record('member')
          return answers.member(member[1]!)
        }
        if (init?.method === 'POST') {
          record('post')
          return answers.post()
        }
      }
      throw new Error(`the test has no answer for ${init?.method ?? 'GET'} ${url.href}`)
    })
  )

  const credentials = { teamsAppPassword: 'fixture-password' }
  const reader = new ChannelReader({
    rpcClient: new RPCClient(HOST_URL),
    notificationDeliveryClient: null,
    channels: [TEAMS_CC],
    credentialsResolver: { resolve: async () => credentials },
  })
  await reader.initializeAdapters(new Map([[TEAMS_CC.name, credentials]]))
  awaitQueuedHandoffs(reader)
  const of = (service: RecordedCall['service']) => calls.filter(call => call.service === service)
  return {
    reader,
    answers,
    calls,
    of,
    /** The bodies mcp-host was asked to run. */
    forwarded: () => of('message').map(call => call.body),
    /** The texts posted in Teams, in order. */
    posted: () => of('post').map(call => call.body.text),
    /**
     * What a CommunicationChannel event does in production: the adapters are
     * disconnected and new ones connected. `channels` is what the cluster holds.
     */
    rebuild: (channels: CommunicationChannelCRD[] = [editedTeamsChannel()]) => {
      ;(reader as unknown as { watcher: { getChannels(): CommunicationChannelCRD[] } }).watcher = {
        getChannels: () => channels,
      }
      return reader.restart()
    },
  }
}

export type TeamsReadHarness = Awaited<ReturnType<typeof teamsReadHarness>>

let conversations = 0
/** A conversation no other test of the process reads: the pace of reads is per conversation. */
const newConversationId = (suffix: string) => `19:fixture-${++conversations}@thread.${suffix}`

/** A hand-off as the approval reader sends it for a question in each kind of conversation. */
export function teamsQuestion(
  place: 'channel' | 'thread' | 'chat' | 'personal',
  overrides: Partial<TeamsMessageHandoff> = {}
): TeamsMessageHandoff {
  const id = TEAMS_GRAPH.questionId
  const inChannel = place === 'channel' || place === 'thread'
  const conversation = newConversationId(inChannel ? 'tacv2' : 'v2')
  const rootId = place === 'thread' ? TEAMS_GRAPH.threadRootId : id
  return {
    kind: 'teams.message',
    content: 'what did we decide?',
    providerUserId: '29:fixture-sender',
    providerDirectoryUserId: TEAMS_GRAPH.senderId,
    providerWorkspaceId: TEAMS_GRAPH.tenantId,
    providerChannelId: conversation,
    providerConversationId: inChannel ? `${conversation};messageid=${rootId}` : conversation,
    ...(inChannel
      ? {
          providerThreadRootId: rootId,
          providerReplyToMessageId: rootId,
          providerTeamGroupId: TEAMS_GRAPH.teamGroupId,
        }
      : {}),
    providerChannelType: inChannel ? 'channel' : place === 'chat' ? 'groupChat' : 'personal',
    ...(place === 'personal' ? {} : { mentionedTargetBot: true }),
    providerEventId: `teams:${TEAMS_GRAPH.tenantId}:${conversation}:${id}`,
    providerMessageId: id,
    providerSourceMessageId: id,
    serviceUrl: TEAMS_SERVICE_URL,
    providerTarget: {
      hostRef: 'test-host',
      communicationChannelNamespace: TEAMS_CC.namespace,
      communicationChannelName: TEAMS_CC.name,
    },
    ...overrides,
  }
}

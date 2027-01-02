import { vi } from 'vitest'
import type { K8sGateway } from '../../src/k8s.js'
import type { CommunicationChannelResource } from '../../src/services/workflowApprovalMediumTeamsVerificationService.js'

function notFound(message = 'not found'): Error {
  return Object.assign(new Error(message), { statusCode: 404 })
}

export type TeamsGatewayFake = ReturnType<typeof createTeamsGatewayFake>

/**
 * The F-T/F-S gateway fake: returns each CommunicationChannel's own spec and
 * each Secret's own data, and counts every `getResource`, `getSecret`,
 * `listResource` and `mutateResource` call by name. No Slack projection is
 * synthesized for a Teams channel and no Teams projection for a Slack-only one.
 */
export function createTeamsGatewayFake() {
  const channels = new Map<string, CommunicationChannelResource>()
  const secrets = new Map<string, Record<string, string>>()
  const getResourceCalls: Array<{ plural: string; name: string; namespace: string }> = []
  const getSecretCalls: Array<{ name: string; namespace: string }> = []
  const listResourceCalls: Array<{ plural: string }> = []
  const mutateResourceCalls: Array<{ plural: string; name: string; namespace?: string }> = []
  // The channels a mutateResource call stored, one entry per write.
  const channelWrites: string[] = []
  const failingReads = new Map<string, Error>()
  let mutateError: Error | null = null
  let onGetResource: ((name: string) => Promise<void> | void) | null = null

  const keyOf = (namespace: string, name: string) => `${namespace}/${name}`

  const gateway = {
    async getResource(plural: string, name: string, namespace: string) {
      getResourceCalls.push({ plural, name, namespace })
      if (onGetResource) await onGetResource(name)
      const failure = failingReads.get(keyOf(namespace, name))
      if (failure) throw failure
      const channel = channels.get(keyOf(namespace, name))
      if (plural !== 'communicationchannels' || !channel) throw notFound()
      return structuredClone(channel)
    },
    async getSecret(name: string, namespace: string) {
      getSecretCalls.push({ name, namespace })
      const data = secrets.get(keyOf(namespace, name))
      if (!data) throw notFound('secret not found')
      return { data: structuredClone(data) }
    },
    async listResource(plural: string) {
      listResourceCalls.push({ plural })
      if (plural !== 'communicationchannels') return []
      return [...channels.values()].map(channel => structuredClone(channel))
    },
    async mutateResource(
      plural: string,
      name: string,
      mutate: (current: CommunicationChannelResource) => unknown,
      namespace?: string
    ) {
      mutateResourceCalls.push({ plural, name, namespace })
      if (mutateError) throw mutateError
      const key = keyOf(namespace ?? '', name)
      const current = channels.get(key)
      if (!current || plural !== 'communicationchannels') throw notFound()
      const result = await mutate(structuredClone(current))
      if (result && typeof result === 'object') {
        const next = {
          ...current,
          ...(result as Record<string, unknown>),
        } as CommunicationChannelResource
        channels.set(key, structuredClone(next))
        channelWrites.push(name)
        return structuredClone(next)
      }
      return structuredClone(current)
    },
  }

  return {
    gateway: gateway as unknown as K8sGateway,
    getResourceCalls,
    getSecretCalls,
    listResourceCalls,
    mutateResourceCalls,
    channelWrites,
    setChannel(channel: CommunicationChannelResource) {
      const namespace = channel.metadata?.namespace ?? ''
      const name = channel.metadata?.name ?? ''
      channels.set(keyOf(namespace, name), structuredClone(channel))
    },
    setChannelAt(namespace: string, name: string, channel: CommunicationChannelResource) {
      channels.set(keyOf(namespace, name), structuredClone(channel))
    },
    removeChannel(namespace: string, name: string) {
      channels.delete(keyOf(namespace, name))
    },
    getChannel(namespace: string, name: string): CommunicationChannelResource | undefined {
      const channel = channels.get(keyOf(namespace, name))
      return channel ? structuredClone(channel) : undefined
    },
    setSecret(namespace: string, name: string, data: Record<string, string> | null) {
      if (data === null) secrets.delete(keyOf(namespace, name))
      else secrets.set(keyOf(namespace, name), structuredClone(data))
    },
    failGetResource(namespace: string, name: string, error: Error) {
      failingReads.set(keyOf(namespace, name), error)
    },
    clearGetResourceFailure(namespace: string, name: string) {
      failingReads.delete(keyOf(namespace, name))
    },
    failMutate(error: Error | null) {
      mutateError = error
    },
    setOnGetResource(callback: ((name: string) => Promise<void> | void) | null) {
      onGetResource = callback
    },
    resourceReads(name: string): number {
      return getResourceCalls.filter(call => call.name === name).length
    },
    secretReads(name: string): number {
      return getSecretCalls.filter(call => call.name === name).length
    },
    resetCounts() {
      getResourceCalls.length = 0
      getSecretCalls.length = 0
      listResourceCalls.length = 0
      mutateResourceCalls.length = 0
      channelWrites.length = 0
    },
  }
}

export type TeamsFakeAnswer =
  | { kind: 'json'; status: number; body: unknown }
  | { kind: 'text'; status: number; body: string; contentType?: string }
  | { kind: 'networkError'; error: Error }
  | { kind: 'timeoutError' }
  | { kind: 'hangUntilAbort' }

export type TeamsFakeCall = {
  url: string
  method: string
  headers: Headers
  body: string | undefined
  hasSignal: boolean
}

export type TeamsFakeCallInfo = {
  call: TeamsFakeCall
  conversationId: string
  askedObjectId: string
  tenantId: string
}

export type TeamsBotConnectorFake = ReturnType<typeof createTeamsBotConnectorFake>

function answerFor(answer: TeamsFakeAnswer, init?: RequestInit): Promise<Response> {
  switch (answer.kind) {
    case 'json':
      return Promise.resolve(
        new Response(JSON.stringify(answer.body), {
          status: answer.status,
          headers: { 'content-type': 'application/json' },
        })
      )
    case 'text':
      return Promise.resolve(
        new Response(answer.body, {
          status: answer.status,
          headers: { 'content-type': answer.contentType ?? 'text/html' },
        })
      )
    case 'networkError':
      return Promise.reject(answer.error)
    case 'timeoutError':
      return Promise.reject(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      )
    case 'hangUntilAbort':
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        if (!signal) return
        const rejectTimeout = () =>
          reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
        if (signal.aborted) {
          rejectTimeout()
          return
        }
        signal.addEventListener('abort', rejectTimeout, { once: true })
      })
  }
}

/**
 * A Bot Connector fake at the HTTP boundary: the token endpoint
 * (`login.microsoftonline.com`) and
 * `GET /v3/conversations/{conversation}/members/{object id}` on
 * `smba.trafficmanager.net`, with call counters and scripted answers.
 */
export function createTeamsBotConnectorFake(
  options: {
    tokenAnswer?: TeamsFakeAnswer
    memberAnswer?: TeamsFakeAnswer | ((info: TeamsFakeCallInfo) => TeamsFakeAnswer)
  } = {}
) {
  let tokenAnswer: TeamsFakeAnswer = options.tokenAnswer ?? {
    kind: 'json',
    status: 200,
    body: { access_token: 'fixture-teams-access-token' },
  }
  let memberAnswer: TeamsFakeAnswer | ((info: TeamsFakeCallInfo) => TeamsFakeAnswer) =
    options.memberAnswer ?? {
      kind: 'json',
      status: 200,
      body: {
        aadObjectId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        tenantId: '11111111-1111-4111-8111-111111111111',
        userPrincipalName: 'sender-fixture@example.test',
        email: 'sender-fixture@example.test',
        userRole: 'user',
      },
    }
  const calls: {
    token: TeamsFakeCall[]
    member: TeamsFakeCall[]
    memberInfos: TeamsFakeCallInfo[]
    unexpected: string[]
  } = { token: [], member: [], memberInfos: [], unexpected: [] }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const parsed = new URL(url)
    const call: TeamsFakeCall = {
      url,
      method: String(init?.method ?? 'GET'),
      headers: new Headers(init?.headers as HeadersInit | undefined),
      body:
        init?.body instanceof URLSearchParams
          ? init.body.toString()
          : typeof init?.body === 'string'
            ? init.body
            : undefined,
      hasSignal: init?.signal instanceof AbortSignal,
    }
    if (parsed.hostname === 'login.microsoftonline.com') {
      calls.token.push(call)
      return answerFor(tokenAnswer, init)
    }
    if (parsed.hostname === 'smba.trafficmanager.net') {
      calls.member.push(call)
      const path = parsed.pathname.split('/')
      const conversationIndex = path.indexOf('conversations')
      const membersIndex = path.indexOf('members')
      const info: TeamsFakeCallInfo = {
        call,
        conversationId:
          conversationIndex >= 0 ? decodeURIComponent(path[conversationIndex + 1] ?? '') : '',
        askedObjectId: membersIndex >= 0 ? decodeURIComponent(path[membersIndex + 1] ?? '') : '',
        tenantId: path[1] ?? '',
      }
      calls.memberInfos.push(info)
      const answer = typeof memberAnswer === 'function' ? memberAnswer(info) : memberAnswer
      return answerFor(answer, init)
    }
    calls.unexpected.push(url)
    throw new Error(`unexpected fetch ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)

  return {
    calls,
    fetchMock,
    setTokenAnswer(answer: TeamsFakeAnswer) {
      tokenAnswer = answer
    },
    setMemberAnswer(answer: TeamsFakeAnswer | ((info: TeamsFakeCallInfo) => TeamsFakeAnswer)) {
      memberAnswer = answer
    },
    reset() {
      calls.token.length = 0
      calls.member.length = 0
      calls.memberInfos.length = 0
      calls.unexpected.length = 0
      tokenAnswer = {
        kind: 'json',
        status: 200,
        body: { access_token: 'fixture-teams-access-token' },
      }
      memberAnswer = {
        kind: 'json',
        status: 200,
        body: {
          aadObjectId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          tenantId: '11111111-1111-4111-8111-111111111111',
          userPrincipalName: 'sender-fixture@example.test',
          email: 'sender-fixture@example.test',
          userRole: 'user',
        },
      }
    },
  }
}

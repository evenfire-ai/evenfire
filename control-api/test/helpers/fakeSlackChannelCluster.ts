import { vi } from 'vitest'
import express from 'express'
import { ApiException } from '@kubernetes/client-node'
import { randomUUID } from 'node:crypto'
import { clerumErrorHandler } from '../../src/http/errorHandler.js'
import type { K8sGateway } from '../../src/k8s.js'
import { createAdminResourcesRouter } from '../../src/routes/admin/resources.js'

/**
 * An in-memory cluster of CommunicationChannels and their credentials Secrets,
 * behind the K8sGateway methods the admin write paths use. Every method is a
 * `vi.fn`, so tests can count reads and writes; writes change the state, so a
 * later request sees them.
 */

type StoredChannel = {
  metadata: { name: string; namespace: string; uid: string; resourceVersion: string }
  spec: Record<string, unknown>
}

/**
 * The error the real client throws for a missing object: an ApiException whose
 * status is on `.code`, with a metav1.Status body.
 */
function notFound(what: string): ApiException<unknown> {
  return new ApiException(
    404,
    `${what} not found`,
    {
      kind: 'Status',
      apiVersion: 'v1',
      status: 'Failure',
      message: `${what} not found`,
      reason: 'NotFound',
      code: 404,
    },
    { 'content-type': 'application/json' }
  )
}

function b64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

export function fixtureBotToken(label: string): string {
  return `xoxb-fixture-${label}-${randomUUID()}`
}

export function slackSpec(options: {
  flag: boolean
  secret?: string
  onlyReplyFlags?: boolean
  botHandle?: string
}): Record<string, unknown> {
  return {
    hostRef: 'agent-a',
    ...(options.secret ? { credentialsSecretRef: { name: options.secret } } : {}),
    slackSettings: options.onlyReplyFlags
      ? { replyOnlyWhenMentioned: options.flag }
      : {
          botHandle: options.botHandle ?? 'Fixture Bot',
          replyInThreads: true,
          replyOnlyWhenMentioned: options.flag,
        },
  }
}

export function fakeSlackChannelCluster() {
  const channels = new Map<string, StoredChannel>()
  const secrets = new Map<string, Record<string, string>>()
  let revision = 1
  const key = (namespace: string, name: string) => `${namespace}/${name}`
  const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

  const gateway = {
    // Like the real gateway: '*' (its default) lists every namespace, any
    // other value lists that namespace only.
    listResource: vi.fn(async (plural: string, namespace = '*') =>
      plural === 'communicationchannels'
        ? [...channels.values()]
            .filter(channel => namespace === '*' || channel.metadata.namespace === namespace)
            .map(clone)
        : []
    ),
    getResource: vi.fn(async (plural: string, name: string, namespace = 'channels') => {
      const channel = plural === 'communicationchannels' ? channels.get(key(namespace, name)) : null
      if (!channel) throw notFound(`${plural}/${name}`)
      return clone(channel)
    }),
    createResource: vi.fn(
      async (
        _plural: string,
        body: { metadata: { name: string }; spec: Record<string, unknown> },
        namespace = 'channels'
      ) => {
        const stored: StoredChannel = {
          metadata: {
            name: body.metadata.name,
            namespace,
            uid: randomUUID(),
            resourceVersion: String((revision += 1)),
          },
          spec: clone(body.spec),
        }
        channels.set(key(namespace, body.metadata.name), stored)
        return clone(stored)
      }
    ),
    updateResource: vi.fn(
      async (
        _plural: string,
        name: string,
        body: { spec: Record<string, unknown> },
        namespace = 'channels'
      ) => {
        const current = channels.get(key(namespace, name))
        if (!current) throw notFound(`communicationchannels/${name}`)
        current.spec = clone(body.spec)
        current.metadata.resourceVersion = String((revision += 1))
        return clone(current)
      }
    ),
    mutateResource: vi.fn(
      async (
        _plural: string,
        name: string,
        mutate: (current: StoredChannel) => { spec: Record<string, unknown> },
        namespace = 'channels'
      ) => {
        const current = channels.get(key(namespace, name))
        if (!current) throw notFound(`communicationchannels/${name}`)
        current.spec = clone(mutate(clone(current)).spec)
        current.metadata.resourceVersion = String((revision += 1))
        return clone(current)
      }
    ),
    deleteResource: vi.fn(async (_plural: string, name: string, namespace = 'channels') => {
      channels.delete(key(namespace, name))
    }),
    getSecret: vi.fn(async (name: string, namespace = 'channels') => {
      const data = secrets.get(key(namespace, name))
      if (!data) throw notFound(`secrets/${name}`)
      return { metadata: { name, namespace }, data: { ...data } }
    }),
    createSecret: vi.fn(
      async (req: { name: string; namespace?: string; stringData?: Record<string, string> }) => {
        const namespace = req.namespace ?? 'channels'
        secrets.set(
          key(namespace, req.name),
          Object.fromEntries(Object.entries(req.stringData ?? {}).map(([k, v]) => [k, b64(v)]))
        )
        return {
          metadata: { name: req.name, namespace, uid: randomUUID(), resourceVersion: '1' },
        }
      }
    ),
    deleteSecret: vi.fn(async (name: string, namespace = 'channels') => {
      secrets.delete(key(namespace, name))
    }),
  }

  return {
    gateway,
    addChannel(name: string, spec: Record<string, unknown>, namespace = 'channels') {
      channels.set(key(namespace, name), {
        metadata: { name, namespace, uid: randomUUID(), resourceVersion: String((revision += 1)) },
        spec: clone(spec),
      })
    },
    channel(name: string, namespace = 'channels') {
      return channels.get(key(namespace, name))
    },
    /** A Slack credentials Secret; `botToken: null` leaves the bot token out. */
    addSlackSecret(name: string, botToken: string | null, namespace = 'channels') {
      secrets.set(key(namespace, name), {
        'slack-signing-secret': b64(`fixture-signing-${randomUUID()}`),
        ...(botToken ? { 'slack-bot-token': b64(botToken) } : {}),
      })
    },
    app() {
      const app = express()
      app.use(express.json())
      app.use(createAdminResourcesRouter(gateway as unknown as K8sGateway))
      app.use(clerumErrorHandler)
      return app
    },
  }
}

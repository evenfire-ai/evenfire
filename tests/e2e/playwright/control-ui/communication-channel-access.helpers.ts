/**
 * Cluster and control-api access for the channel access journey: the stored
 * CommunicationChannel is read with kubectl, the grants with the admin API, and
 * everything the journey creates is removed here.
 */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { requireSafeKubeContext } from '../../helpers/safeTarget'
import { adminSessionCookieHeader } from '../helpers/session-cookie'

const CONTROL_API_PORT = 8090
const CONTROL_API_URL = process.env.CONTROL_API_URL ?? `http://127.0.0.1:${CONTROL_API_PORT}`
const contextName =
  process.env.KUBECONTEXT ?? process.env.E2E_K8S_CONTEXT ?? process.env.K8S_CONTEXT
const KUBE_CONTEXT = contextName && requireSafeKubeContext(contextName)
const CHANNELS_NAMESPACE = 'channels'
const CHANNEL_CRD = 'communicationchannels.clerum.io'
const REQUEST_TIMEOUT_MS = 30_000

export type Person = { id: string; name: string; email: string }

export type StoredChannel = {
  hostRef?: string
  mode?: string
  users: string[]
  teams: string[]
  teamsAppName?: string
}

export type AgentHolders = {
  userIds: string[]
  activeMembersWithoutAgent: number
}

export type JourneyResources = {
  channelName: string
  hostName: string
  contextName: string
  people: Person[]
  teamId: string
}

async function adminRequest<T>(
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {}
): Promise<T> {
  const res = await fetch(`${CONTROL_API_URL}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...adminSessionCookieHeader(),
      ...options.headers,
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`API ${method} ${path} → ${res.status}: ${await res.text()}`)
  return (await res.json()) as T
}

function kubectlJson<T>(args: string[]): T {
  if (!KUBE_CONTEXT) {
    throw new Error(
      'KUBECONTEXT, E2E_K8S_CONTEXT, or K8S_CONTEXT is required to read the stored channel'
    )
  }
  const stdout = execFileSync('kubectl', ['--context', KUBE_CONTEXT, ...args, '-o', 'json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: REQUEST_TIMEOUT_MS,
  })
  return JSON.parse(stdout) as T
}

/** Fails with the missing piece when the cluster runs an older CRD or control-api. */
export async function requireChannelAccessSupport(): Promise<void> {
  type Schema = { properties?: Record<string, Schema>; enum?: string[] }
  const crd = kubectlJson<{
    spec: { versions: Array<{ schema?: { openAPIV3Schema?: Schema } }> }
  }>(['get', 'crd', CHANNEL_CRD])
  const modes = crd.spec.versions.map(
    version =>
      version.schema?.openAPIV3Schema?.properties?.spec?.properties?.access?.properties?.mode?.enum
  )
  if (!modes.some(values => values?.includes('workspace') && values.includes('members'))) {
    throw new Error(
      `The applied CRD ${CHANNEL_CRD} has no spec.access.mode. Apply charts/clerum-crds first.`
    )
  }

  const holders = await adminRequest<{ activeMembersWithoutAgent?: number }>(
    'GET',
    '/api/v1/admin/agents/e2e-channel-access-precondition/users'
  )
  if (typeof holders.activeMembersWithoutAgent !== 'number') {
    throw new Error(
      'control-api does not report activeMembersWithoutAgent. Deploy the image of this branch first.'
    )
  }
}

export function readStoredChannel(name: string): StoredChannel {
  const channel = kubectlJson<{
    spec?: {
      hostRef?: string
      access?: { mode?: string; users?: string[]; teams?: string[] }
      teamsSettings?: { appName?: string }
    }
  }>(['get', CHANNEL_CRD, name, '-n', CHANNELS_NAMESPACE])
  return {
    hostRef: channel.spec?.hostRef,
    mode: channel.spec?.access?.mode,
    // The API server omits an empty list that was never written.
    users: [...(channel.spec?.access?.users ?? [])].sort(),
    teams: [...(channel.spec?.access?.teams ?? [])].sort(),
    teamsAppName: channel.spec?.teamsSettings?.appName,
  }
}

/** The active users with their own grant of the agent, and how many have none. */
export async function readAgentHolders(agentName: string): Promise<AgentHolders> {
  const body = await adminRequest<{
    items: Array<{ id: string }>
    activeMembersWithoutAgent: number
  }>('GET', `/api/v1/admin/agents/${encodeURIComponent(agentName)}/users`)
  return {
    userIds: body.items.map(item => item.id).sort(),
    activeMembersWithoutAgent: body.activeMembersWithoutAgent,
  }
}

async function readIds(path: string): Promise<string[]> {
  const body = await adminRequest<{ items: Array<{ id: string }> }>('GET', path)
  return body.items.map(item => item.id).sort()
}

export function readAgentTeamIds(agentName: string): Promise<string[]> {
  return readIds(`/api/v1/admin/agents/${encodeURIComponent(agentName)}/teams`)
}

export function readContextUserIds(contextId: string): Promise<string[]> {
  return readIds(`/api/v1/admin/contexts/${encodeURIComponent(contextId)}/users`)
}

export function readContextTeamIds(contextId: string): Promise<string[]> {
  return readIds(`/api/v1/admin/contexts/${encodeURIComponent(contextId)}/teams`)
}

export async function createPerson(name: string): Promise<Person> {
  const email = `${name}@example.com`
  const user = await adminRequest<{ id: string }>('POST', '/api/v1/admin/users', {
    body: { email, name },
  })
  return { id: user.id, name, email }
}

export async function addTeamMember(teamId: string, userId: string): Promise<void> {
  await adminRequest('POST', `/api/v1/admin/teams/${encodeURIComponent(teamId)}/members`, {
    body: { userId, role: 'member' },
  })
}

/**
 * Removes what the journey created, also after a failure. Opening the channel
 * gave the agent and its Context to every active user of the profile, so those
 * rows go too, and no other grant of those users changes. Each step runs even
 * when an earlier one failed; the failures are reported together at the end.
 */
export async function removeJourneyResources(resources: JourneyResources): Promise<void> {
  const { channelName, hostName, contextName, people, teamId } = resources
  const failures: string[] = []

  async function step(label: string, run: () => Promise<unknown>): Promise<void> {
    try {
      await run()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // A resource the journey did not get to create is already absent.
      if (!message.includes('→ 404:')) failures.push(`${label}: ${message}`)
    }
  }

  // The channel goes first: while it is open, a new user still gets the agent.
  await step('delete channel', () =>
    adminRequest(
      'DELETE',
      `/api/v1/admin/communication-channels/${encodeURIComponent(channelName)}`
    )
  )
  await step('remove Context grants', async () => {
    // Before the Context is deleted: afterwards the route keeps the rows as history.
    for (const userId of await readContextUserIds(contextName)) {
      await step(`remove Context grant of user ${userId}`, async () => {
        const path = `/api/v1/admin/users/${encodeURIComponent(userId)}/contexts`
        const { contextIds } = await adminRequest<{ contextIds: string[] }>('GET', path)
        await adminRequest('PUT', path, {
          body: { contextIds: contextIds.filter(id => id !== contextName) },
        })
      })
    }
  })
  await step('remove agent grants of users', () =>
    adminRequest('PUT', `/api/v1/admin/agents/${encodeURIComponent(hostName)}/users`, {
      body: { userIds: [] },
    })
  )
  await step('remove agent grants of teams', () =>
    adminRequest('PUT', `/api/v1/admin/agents/${encodeURIComponent(hostName)}/teams`, {
      body: { teamIds: [] },
    })
  )
  for (const person of people) {
    await step(`remove user ${person.name}`, () =>
      adminRequest('DELETE', `/api/v1/admin/users/${encodeURIComponent(person.id)}`, {
        body: { reason: 'e2e_channel_access_cleanup' },
        headers: { 'Idempotency-Key': randomUUID() },
      })
    )
  }
  // After its members: a team with an active member cannot be deleted.
  if (teamId) {
    await step('delete team', () =>
      adminRequest('DELETE', `/api/v1/admin/teams/${encodeURIComponent(teamId)}`)
    )
  }
  await step('delete agent', () =>
    adminRequest('DELETE', `/api/v1/admin/hosts/${encodeURIComponent(hostName)}`)
  )
  await step('delete Context', () =>
    adminRequest('DELETE', `/api/v1/admin/contexts/${encodeURIComponent(contextName)}`)
  )

  if (failures.length > 0) {
    throw new Error(`Channel access journey left data behind:\n${failures.join('\n')}`)
  }
}

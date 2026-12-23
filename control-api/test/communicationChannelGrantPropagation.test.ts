import { beforeEach, describe, expect, it } from 'vitest'
import { config } from '../src/config.js'
import {
  ChannelAccessPropagationError,
  addSubjectsToAgentListChannels,
} from '../src/services/communicationChannelGrantPropagation.js'
import { createInMemoryResources, kubernetesError } from './helpers/inMemoryResources.js'

const cluster = createInMemoryResources()

function propagate(
  subjects: { userIds?: string[]; teamIds?: string[] },
  agentNames: string[] = ['agent-a']
) {
  return addSubjectsToAgentListChannels({
    gateway: cluster.gateway,
    agentNames,
    subjects: { userIds: subjects.userIds ?? [], teamIds: subjects.teamIds ?? [] },
  })
}

describe('addSubjectsToAgentListChannels', () => {
  beforeEach(() => cluster.reset())

  it('adds the missing people and teams to the list channels of the agent and to no other channel', async () => {
    const members = {
      hostRef: 'agent-a',
      slackSettings: { workspaceId: 'T1' },
      access: { mode: 'members', users: ['u1'], teams: ['t1'], note: 'kept' },
    }
    const open = { hostRef: 'agent-a', access: { mode: 'workspace', users: ['u9'] } }
    const otherAgent = { hostRef: 'agent-b', access: { mode: 'members', users: [] } }
    cluster.putChannel('members', members)
    cluster.putChannel('no-mode', { hostRef: 'agent-a', access: { users: ['u1'] } })
    cluster.putChannel('unknown-mode', { hostRef: 'agent-a', access: { mode: 'later' } })
    cluster.putChannel('no-access', { hostRef: 'agent-a' })
    cluster.putChannel('open', open)
    cluster.putChannel('other-agent', otherAgent)

    await propagate({ userIds: ['u1', 'u2'], teamIds: ['t2'] })

    expect(cluster.channelSpec('members')).toEqual({
      ...members,
      access: { mode: 'members', users: ['u1', 'u2'], teams: ['t1', 't2'], note: 'kept' },
    })
    expect(cluster.channelSpec('no-mode')?.access).toEqual({ users: ['u1', 'u2'], teams: ['t2'] })
    expect(cluster.channelSpec('unknown-mode')?.access).toEqual({
      mode: 'later',
      users: ['u1', 'u2'],
      teams: ['t2'],
    })
    expect(cluster.channelSpec('no-access')?.access).toEqual({
      users: ['u1', 'u2'],
      teams: ['t2'],
    })
    expect(cluster.channelSpec('open')).toEqual(open)
    expect(cluster.channelSpec('other-agent')).toEqual(otherAgent)
    expect(cluster.channelCalls('list')).toHaveLength(1)
    expect(cluster.channelCalls('replace')).toEqual([
      'members',
      'no-mode',
      'unknown-mode',
      'no-access',
    ])
  })

  it('reads only the channels namespace', async () => {
    const spec = { hostRef: 'agent-a', access: { users: [] } }
    cluster.putChannel('here', spec)
    cluster.put('communicationchannels', 'elsewhere', spec, `${config.hostsNamespace}-other`)

    await propagate({ userIds: ['u1'] })

    expect(cluster.channelCalls('replace')).toEqual(['here'])
  })

  it('handles the agents in name order with one channel list', async () => {
    cluster.putChannel('of-b', { hostRef: 'agent-b', access: { users: [] } })
    cluster.putChannel('of-a', { hostRef: 'agent-a', access: { users: [] } })

    await propagate({ userIds: ['u1'] }, ['agent-b', 'agent-a'])

    expect(cluster.channelCalls('list')).toHaveLength(1)
    expect(cluster.channelCalls('replace')).toEqual(['of-a', 'of-b'])
  })

  it('writes nothing when everybody is listed, and reads nothing when nobody is added', async () => {
    cluster.putChannel('members', { hostRef: 'agent-a', access: { users: ['u1'], teams: ['t1'] } })

    await propagate({})
    await propagate({ userIds: ['u1'] }, [])
    expect(cluster.calls).toEqual([])

    await propagate({ userIds: ['u1'], teamIds: ['t1'] })
    expect(cluster.channelCalls('list')).toHaveLength(1)
    expect(cluster.channelCalls('replace')).toEqual([])

    await propagate({ userIds: ['u2'] })
    expect(cluster.channelCalls('replace')).toEqual(['members'])
  })

  it.each([
    ['opened to everyone', { hostRef: 'agent-a', access: { mode: 'workspace', users: [] } }],
    ['moved to another agent', { hostRef: 'agent-b', access: { mode: 'members', users: [] } }],
  ])('leaves a channel alone when it was %s after the list', async (_case, changed) => {
    cluster.putChannel('changing', { hostRef: 'agent-a', access: { mode: 'members', users: [] } })
    cluster.putChannel('steady', { hostRef: 'agent-a', access: { mode: 'members', users: [] } })
    cluster.onCall = call => {
      if (call.verb === 'get' && call.name === 'changing') cluster.putChannel('changing', changed)
    }

    await propagate({ userIds: ['u1'] })

    expect(cluster.channelSpec('changing')).toEqual(changed)
    expect(cluster.channelCalls('get')).toEqual(['changing', 'steady'])
    expect(cluster.channelSpec('steady')?.access).toEqual({ mode: 'members', users: ['u1'] })
  })

  it('checks the channel again after a conflict and keeps what the other writer stored', async () => {
    cluster.putChannel('opened', { hostRef: 'agent-a', access: { users: [] } })
    cluster.putChannel('edited', { hostRef: 'agent-a', access: { users: [] } })
    const opened = { hostRef: 'agent-a', access: { mode: 'workspace', users: [] } }
    const edited = { hostRef: 'agent-a', slack: [{ id: 'C1' }], access: { users: ['u5'] } }
    cluster.onCall = call => {
      if (call.verb !== 'replace') return
      const attempts = cluster.channelCalls('replace').filter(name => name === call.name)
      if (attempts.length > 1) return
      cluster.putChannel(call.name!, call.name === 'opened' ? opened : edited)
    }

    await propagate({ userIds: ['u1'] })

    expect(cluster.channelSpec('opened')).toEqual(opened)
    expect(cluster.channelSpec('edited')).toEqual({ ...edited, access: { users: ['u5', 'u1'] } })
    expect(cluster.channelCalls('replace')).toEqual(['opened', 'edited', 'edited'])
  })

  it('names the channel after three conflicts, and names none when the list fails', async () => {
    cluster.putChannel('busy', { hostRef: 'agent-a', access: { users: [] } })
    cluster.onCall = call => {
      if (call.verb === 'replace') throw kubernetesError(409)
    }
    const conflict = await propagate({ userIds: ['u1'] }).catch((error: unknown) => error)
    expect(conflict).toBeInstanceOf(ChannelAccessPropagationError)
    expect(conflict).toMatchObject({ channel: 'busy', cause: { code: 409 } })
    expect(cluster.channelCalls('replace')).toHaveLength(3)

    cluster.onCall = call => {
      if (call.verb === 'list') throw kubernetesError(500)
    }
    const unlisted = await propagate({ userIds: ['u1'] }).catch((error: unknown) => error)
    expect(unlisted).toBeInstanceOf(ChannelAccessPropagationError)
    expect(unlisted).toMatchObject({ channel: null, cause: { code: 500 } })
  })
})

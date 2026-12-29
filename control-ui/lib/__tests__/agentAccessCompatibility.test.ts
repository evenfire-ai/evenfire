import { describe, expect, it, vi } from 'vitest'
import {
  agentNamesForContextAccess,
  applyAgentAccessCompatibilityUpdate,
  contextAgentsLabel,
  effectiveAgentNamesForAccess,
  planAgentAccessUpdate,
} from '../agentAccessCompatibility'
import type { HostResource } from '../api'

const hosts: HostResource[] = [
  { metadata: { name: 'agent-alpha' }, spec: { contextRef: 'ctx-alpha' } },
  { metadata: { name: 'agent-beta' }, spec: { contextRef: 'ctx-beta' } },
]

describe('contextAgentsLabel', () => {
  const sharing: HostResource[] = [
    { metadata: { name: 'zeta' }, spec: { contextRef: 'ctx-shared' } },
    { metadata: { name: 'alpha' }, spec: { contextRef: 'ctx-shared' } },
    { metadata: { name: 'padded' }, spec: { contextRef: ' ctx-shared ' } },
    { metadata: { name: 'other' }, spec: { contextRef: 'ctx-shared-2' } },
    { metadata: { name: 'none' }, spec: {} },
  ]

  it('names the agents that use the Context, in order and by exact match', () => {
    expect(contextAgentsLabel(['ctx-shared'], sharing)).toBe('alpha, zeta')
    expect(contextAgentsLabel(['ctx-shared-2', 'ctx-shared'], sharing)).toBe('alpha, other, zeta')
  })

  it('never falls back to the Context name', () => {
    expect(contextAgentsLabel(['ctx-unused'], sharing)).toBe('No agents')
    expect(contextAgentsLabel(['ctx-shared'], null)).toBe('Agents unavailable')
    expect(contextAgentsLabel(['ctx-shared'], undefined)).toBe('Loading agents…')
  })

  it('needs no agent list to know that nothing is mounted', () => {
    expect(contextAgentsLabel([], null)).toBe('No agents')
  })
})

describe('planAgentAccessUpdate', () => {
  it('derives the effective Agent grant set from direct and Context-only access', () => {
    expect(
      effectiveAgentNamesForAccess({
        assignedAgentNames: ['agent-beta'],
        assignedContextIds: ['ctx-alpha', 'member-private-scope'],
        hosts,
      })
    ).toEqual(['agent-alpha', 'agent-beta'])
  })

  it('keeps a member’s assigned scope and adds none that was not assigned', () => {
    const result = planAgentAccessUpdate(['member-private-scope'], ['agent-alpha'], [], hosts)

    expect(result).toEqual({
      agentNames: ['agent-alpha'],
      contextIds: ['ctx-alpha', 'member-private-scope'],
    })
    expect(result.contextIds).not.toContain('unrelated-unowned-scope')
  })

  it('adds no scope to a team besides those of the next Agents', () => {
    const result = planAgentAccessUpdate([], ['agent-beta'], [], hosts)

    expect(result).toEqual({
      agentNames: ['agent-beta'],
      contextIds: ['ctx-beta'],
    })
    expect(result.contextIds).not.toContain('unrelated-unowned-scope')
  })

  it('drops the scope of a removed Agent and keeps one that a next Agent shares', () => {
    const sharedHosts: HostResource[] = [
      { metadata: { name: 'agent-alpha' }, spec: { contextRef: 'ctx-shared' } },
      { metadata: { name: 'agent-beta' }, spec: { contextRef: 'ctx-shared' } },
      { metadata: { name: 'agent-revoked' }, spec: { contextRef: 'ctx-revoked' } },
      { metadata: { name: 'agent-revoked-shared' }, spec: { contextRef: 'ctx-shared' } },
    ]

    expect(
      planAgentAccessUpdate(
        ['ctx-shared', 'ctx-revoked'],
        ['agent-beta', 'agent-alpha'],
        ['agent-revoked', 'agent-revoked-shared'],
        sharedHosts
      )
    ).toEqual({
      agentNames: ['agent-alpha', 'agent-beta'],
      contextIds: ['ctx-shared'],
    })
  })

  it('keeps the scope of an Agent that is neither sent nor removed', () => {
    expect(planAgentAccessUpdate(['ctx-alpha'], ['agent-beta'], [], hosts)).toEqual({
      agentNames: ['agent-beta'],
      contextIds: ['ctx-alpha', 'ctx-beta'],
    })
    expect(planAgentAccessUpdate(['ctx-alpha', 'ctx-beta'], [], ['agent-beta'], hosts)).toEqual({
      agentNames: [],
      contextIds: ['ctx-alpha'],
    })
  })

  it('matches a Host to a membership only by the exact Context name it references', () => {
    const paddedHosts: HostResource[] = [
      { metadata: { name: 'agent-alpha' }, spec: { contextRef: 'ctx-alpha ' } },
    ]

    expect(planAgentAccessUpdate([], ['agent-alpha'], [], paddedHosts).contextIds).not.toContain(
      'ctx-alpha'
    )
    expect(agentNamesForContextAccess(['ctx-alpha'], paddedHosts)).toEqual([])
  })

  it('keeps a membership stored under a name no Host references while granting by name', () => {
    expect(planAgentAccessUpdate(['ctx-wire'], ['agent-alpha'], [], hosts)).toEqual({
      agentNames: ['agent-alpha'],
      contextIds: ['ctx-alpha', 'ctx-wire'],
    })
    expect(agentNamesForContextAccess(['ctx-wire'], hosts)).toEqual([])
  })
})

describe('applyAgentAccessCompatibilityUpdate', () => {
  it.each(['member', 'team'])(
    'does not start the %s Context write when the Agent CAS is stale',
    async () => {
      const staleCas = Object.assign(new Error('Precondition failed'), { status: 412 })
      const updateAgents = vi.fn().mockRejectedValue(staleCas)
      const loadCurrentContextIds = vi.fn().mockResolvedValue(['member-private-scope'])
      const updateContexts = vi.fn().mockResolvedValue({})

      await expect(
        applyAgentAccessCompatibilityUpdate({
          hosts,
          loadCurrentContextIds,
          nextGrantedAgentNames: ['agent-alpha'],
          removedAgentNames: [],
          updateAgents,
          updateContexts,
        })
      ).rejects.toBe(staleCas)
      expect(updateAgents).toHaveBeenCalledOnce()
      expect(loadCurrentContextIds).not.toHaveBeenCalled()
      expect(updateContexts).not.toHaveBeenCalled()
    }
  )

  it.each(['member', 'team'])(
    'does not restore a Context revoked after the %s page loaded',
    async () => {
      const calls: string[] = []
      const updateContexts = vi.fn(async (contextIds: string[]) => {
        calls.push('contexts')
        return { contextIds }
      })

      const result = await applyAgentAccessCompatibilityUpdate({
        hosts,
        loadCurrentContextIds: async () => {
          calls.push('refresh-contexts')
          // The page originally saw ctx-sensitive, but another admin revoked
          // it before this post-CAS refresh.
          return []
        },
        nextGrantedAgentNames: ['agent-alpha'],
        removedAgentNames: [],
        updateAgents: async agentNames => {
          calls.push('agents')
          return { agentNames }
        },
        updateContexts,
      })

      expect(calls).toEqual(['agents', 'refresh-contexts', 'contexts'])
      expect(updateContexts).toHaveBeenCalledWith(['ctx-alpha'])
      expect(updateContexts).not.toHaveBeenCalledWith(expect.arrayContaining(['ctx-sensitive']))
      expect(result[1]).toEqual({ contextIds: ['ctx-alpha'] })
    }
  )

  it('writes refreshed Context compatibility state only after the Agent CAS succeeds', async () => {
    const calls: string[] = []
    const result = await applyAgentAccessCompatibilityUpdate({
      hosts,
      loadCurrentContextIds: async () => {
        calls.push('refresh-contexts')
        return ['member-private-scope']
      },
      nextGrantedAgentNames: ['agent-alpha'],
      removedAgentNames: [],
      updateAgents: async () => {
        calls.push('agents')
        return { agentNames: ['agent-alpha'] }
      },
      updateContexts: async contextIds => {
        calls.push('contexts')
        return { contextIds }
      },
    })

    expect(calls).toEqual(['agents', 'refresh-contexts', 'contexts'])
    expect(result).toEqual([
      { agentNames: ['agent-alpha'] },
      { contextIds: ['ctx-alpha', 'member-private-scope'] },
    ])
  })
  it('drops only the Context of the removed Agent from the refreshed Contexts', async () => {
    const updateAgents = vi.fn(async (agentNames: string[]) => ({ agentNames }))
    const updateContexts = vi.fn(async (contextIds: string[]) => ({ contextIds }))

    await applyAgentAccessCompatibilityUpdate({
      hosts,
      loadCurrentContextIds: async () => ['ctx-alpha', 'ctx-beta', 'member-private-scope'],
      nextGrantedAgentNames: [],
      removedAgentNames: ['agent-beta'],
      updateAgents,
      updateContexts,
    })

    expect(updateAgents).toHaveBeenCalledWith([])
    expect(updateContexts).toHaveBeenCalledWith(['ctx-alpha', 'member-private-scope'])
  })
})

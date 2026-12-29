import { describe, expect, it, vi } from 'vitest'
import { AgentStateMachine } from '../../agent/stateMachine'
import type { TaskExecutor } from '../../agent/taskExecutor'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { logger } from '../../logger'
import { MessageQueue } from '../../queue/messageQueue'
import type { Task } from '../../queue/types'
import { SUB_AGENTS_DISABLED, type SubAgentsConfig, readSubAgentsConfig } from '../config'
import { applySubAgentsFromHost, publishHostPolicies } from '../hostConfig'

describe('readSubAgentsConfig', () => {
  it('reads a valid block', () =>
    expect(readSubAgentsConfig({ enabled: true, helperTimeoutSeconds: 120 }).config).toEqual({
      enabled: true,
      helperTimeoutMs: 120_000,
      helperApprovalCards: false,
    }))

  it('absent block is disabled with no error', () =>
    expect(readSubAgentsConfig(undefined)).toEqual({ config: SUB_AGENTS_DISABLED }))

  it.each([
    { enabled: 'yes' },
    { enabled: true, helperTimeoutSeconds: 10 },
    { enabled: true, helperTimeoutSeconds: 1000 },
    'on',
  ])('bad %p -> off with field', raw => {
    const r = readSubAgentsConfig(raw)
    expect(r.config.enabled).toBe(false)
    expect(r.error?.field).toMatch(/^spec\.subAgents/)
  })

  it('ignores the other fields when enabled is false', () =>
    expect(readSubAgentsConfig({ enabled: false, helperTimeoutSeconds: 5 }).error).toBeUndefined())
})

describe('applySubAgentsFromHost', () => {
  it('sets the value and logs a bad one', () => {
    const set = vi.fn<(c: SubAgentsConfig) => void>()
    const err = vi.spyOn(logger, 'error').mockImplementation(() => undefined)
    try {
      applySubAgentsFromHost({ setSubAgentsConfig: set }, { subAgents: { enabled: true } })
      expect(set).toHaveBeenLastCalledWith({
        enabled: true,
        helperTimeoutMs: 300_000,
        helperApprovalCards: false,
      })
      expect(err).not.toHaveBeenCalled()

      applySubAgentsFromHost(
        { setSubAgentsConfig: set },
        { subAgents: { enabled: true, helperTimeoutSeconds: 10 } }
      )
      expect(set).toHaveBeenLastCalledWith(SUB_AGENTS_DISABLED)
      expect(err).toHaveBeenCalledWith(
        { event: 'sub_agents_config_invalid', field: 'spec.subAgents.helperTimeoutSeconds' },
        expect.any(String)
      )

      applySubAgentsFromHost({ setSubAgentsConfig: set }, undefined)
      expect(set).toHaveBeenLastCalledWith(SUB_AGENTS_DISABLED)
    } finally {
      err.mockRestore()
    }
  })
})

describe('publishHostPolicies', () => {
  it('sets the approval config and applies spec.subAgents', () => {
    const setApprovalConfig = vi.fn()
    const setSubAgentsConfig = vi.fn()
    const approval = { defaultPolicy: 'auto' } as never
    publishHostPolicies(
      { setApprovalConfig, setSubAgentsConfig },
      { spec: { approval, subAgents: { enabled: true } } } as never,
      { approvalConfig: undefined, knownNativeToolNames: new Set<string>(), httpAllowlist: [] }
    )
    expect(setApprovalConfig).toHaveBeenCalledWith(approval, approval, true)
    expect(setSubAgentsConfig).toHaveBeenCalledWith({
      enabled: true,
      helperTimeoutMs: 300_000,
      helperApprovalCards: false,
    })
  })
})

describe('AgentStateMachine sub-agents config', () => {
  it('executors read the value set after they were created', () => {
    const agent = new AgentStateMachine(new MessageQueue(), new TaskLifecycle(), {
      autoStart: false,
    })
    agent.setLLMProvider(
      { completeSingleTurn: vi.fn(), getProviderType: () => 'openai' as const } as never,
      'gpt-4o'
    )
    expect(agent.subAgentsSnapshot()).toEqual(SUB_AGENTS_DISABLED)
    const task = {
      id: 'task-sub-agents',
      source: 'channel',
      status: 'processing',
      priority: 'normal',
      createdAt: new Date(),
      conversationHistory: [],
    } as unknown as Task
    // createTaskExecutor is private; the same cast main.approvalWiring.test.ts uses.
    const executor = (
      agent as unknown as { createTaskExecutor(t: Task): TaskExecutor }
    ).createTaskExecutor(task)
    const deps = (executor as unknown as { deps: { subAgentsProvider?: () => SubAgentsConfig } })
      .deps
    expect(deps.subAgentsProvider?.()).toEqual(SUB_AGENTS_DISABLED)

    const live: SubAgentsConfig = {
      enabled: true,
      helperTimeoutMs: 60_000,
      helperApprovalCards: true,
    }
    agent.setSubAgentsConfig(live)
    expect(deps.subAgentsProvider?.()).toEqual(live)
  })
})

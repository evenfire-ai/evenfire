/**
 * The approval config the state machine publishes to every reader: the
 * Host-loaded flag behind the ceiling default (T-M2).
 */
import { describe, expect, it, vi } from 'vitest'
import { readModeCeiling } from '../../core/approval/approvalMode'
import type { ApprovalConfig } from '../../core/extensions/approvalTypes'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { logger } from '../../logger'
import { MessageQueue } from '../../queue/messageQueue'
import { AgentStateMachine } from '../stateMachine'

function newAgent(): AgentStateMachine {
  return new AgentStateMachine(new MessageQueue(), new TaskLifecycle(), { autoStart: false })
}

describe('AgentStateMachine approval config', () => {
  it('setApprovalConfig carries the loaded flag', () => {
    const agent = newAgent()
    // Before any config is published, no Host was read: the ceiling stays
    // manual, also for a Slack session.
    expect(agent.approvalSnapshot().hostLoaded).toBe(false)
    expect(readModeCeiling(agent.approvalSnapshot(), 'slack')).toBe('manual')

    // main.ts at boot with no Host read, outside dev mode.
    agent.setApprovalConfig(undefined, undefined, false)
    expect(agent.approvalSnapshot()).toEqual({
      effective: undefined,
      hostSpec: undefined,
      hostLoaded: false,
    })
    expect(readModeCeiling(agent.approvalSnapshot(), 'slack')).toBe('manual')

    // A Host read with no spec.approval, and dev mode with an unset or
    // unparseable CLERUM_APPROVAL_CONFIG: (undefined, undefined, true). The
    // absent ceiling reads per channel.
    agent.setApprovalConfig(undefined, undefined, true)
    expect(agent.approvalSnapshot().hostLoaded).toBe(true)
    expect(readModeCeiling(agent.approvalSnapshot(), 'slack')).toBe('allow_all')
    expect(readModeCeiling(agent.approvalSnapshot(), 'rpc')).toBe('manual')

    // An explicit ceiling on a loaded Host is read as it is.
    const spec = {
      defaultPolicy: 'channel_users' as const,
      channels: {},
      modeCeiling: 'auto' as const,
    }
    agent.setApprovalConfig(spec, spec, true)
    expect(readModeCeiling(agent.approvalSnapshot(), 'rpc')).toBe('auto')

    // The flag flipped back makes the same spec read manual.
    agent.setApprovalConfig(spec, spec, false)
    expect(agent.approvalSnapshot().hostLoaded).toBe(false)
    expect(readModeCeiling(agent.approvalSnapshot(), 'rpc')).toBe('manual')
  })
})

function slackPolicy(ceiling: 'manual' | 'allow_all'): ApprovalConfig {
  return {
    defaultPolicy: 'channel_users',
    modeCeiling: ceiling,
    channels: { slack: { enabled: true, allowModeChange: true } },
  }
}

describe('AgentStateMachine Host sweep', () => {
  it('the Host sweep reads the requested mode of a Slack session', async () => {
    const agent = newAgent()
    const manager = agent.getConversationManager()
    const slack = await manager.getOrCreate('U-sweep:slack:C1:T1', {
      userId: 'U-sweep',
      channelType: 'slack',
      approvalMode: 'manual',
    })
    slack.auto_shell_grants = { wholeTool: true, commands: new Set(['ls']) }
    const rpc = await manager.getOrCreate('U-sweep:rpc:agent:chat', {
      userId: 'U-sweep',
      channelType: 'rpc',
      approvalMode: 'manual',
    })
    rpc.auto_shell_grants = { wholeTool: true, commands: new Set(['pwd']) }

    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    try {
      const open = slackPolicy('allow_all')
      agent.setApprovalConfig(open, open, true)
      expect(slack.last_effective_approval_mode).toBe('allow_all')
      expect(slack.auto_shell_grants.wholeTool).toBe(true)
      expect(rpc.last_effective_approval_mode).toBe('manual')

      const closed = slackPolicy('manual')
      agent.setApprovalConfig(closed, closed, true)
      expect(slack.last_effective_approval_mode).toBe('manual')
      expect(slack.auto_shell_grants.wholeTool).toBe(false)
      expect(rpc.last_effective_approval_mode).toBe('manual')
      expect(rpc.auto_shell_grants.wholeTool).toBe(true)

      const l2 = info.mock.calls
        .map(call => call[0] as { event?: string; previousEffectiveMode?: string })
        .filter(fields => fields.event === 'L2')
      expect(l2).toEqual([expect.objectContaining({ previousEffectiveMode: 'allow_all' })])
    } finally {
      info.mockRestore()
    }
  })

  it('the Host sweep reads the ceiling per session', async () => {
    const agent = newAgent()
    const manager = agent.getConversationManager()
    const slack = await manager.getOrCreate('U-ceiling:slack:C1:T1', {
      userId: 'U-ceiling',
      channelType: 'slack',
      approvalMode: 'manual',
    })
    slack.auto_shell_grants = { wholeTool: true, commands: new Set(['ls']) }
    const rpcA = await manager.getOrCreate('U-ceiling:rpc:agent:chat-a', {
      userId: 'U-ceiling',
      channelType: 'rpc',
      approvalMode: 'allow_all',
    })
    rpcA.auto_shell_grants = { wholeTool: true, commands: new Set(['pwd']) }

    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined)
    try {
      // Event 1: a present allow_all ceiling. First observation for both.
      const present = slackPolicy('allow_all')
      agent.setApprovalConfig(present, present, true)
      expect(slack.last_effective_approval_mode).toBe('allow_all')
      expect(rpcA.last_effective_approval_mode).toBe('allow_all')

      // Session B is first seen at event 2.
      const rpcB = await manager.getOrCreate('U-ceiling:rpc:agent:chat-b', {
        userId: 'U-ceiling',
        channelType: 'rpc',
        approvalMode: 'allow_all',
      })
      rpcB.auto_shell_grants = { wholeTool: true, commands: new Set(['whoami']) }
      expect(rpcB.last_effective_approval_mode).toBeUndefined()

      // Event 2: the ceiling is removed. Each session reads its own channel.
      const absent: ApprovalConfig = {
        defaultPolicy: 'channel_users',
        channels: { slack: { enabled: true, allowModeChange: true } },
      }
      agent.setApprovalConfig(absent, absent, true)
      expect(slack.last_effective_approval_mode).toBe('allow_all')
      expect(slack.auto_shell_grants.wholeTool).toBe(true)
      expect(rpcA.last_effective_approval_mode).toBe('manual')
      expect(rpcA.auto_shell_grants.wholeTool).toBe(false)
      expect(rpcB.last_effective_approval_mode).toBe('manual')
      expect(rpcB.auto_shell_grants.wholeTool).toBe(true)
      expect(rpcB.auto_shell_grants.commands.has('whoami')).toBe(true)

      // Exactly one L2: session A. Neither Slack nor B (first observation) logs one.
      const l2 = info.mock.calls
        .map(
          call =>
            call[0] as {
              event?: string
              previousEffectiveMode?: string
              effectiveApprovalMode?: string
            }
        )
        .filter(fields => fields.event === 'L2')
      expect(l2).toEqual([
        expect.objectContaining({
          previousEffectiveMode: 'allow_all',
          effectiveApprovalMode: 'manual',
        }),
      ])
    } finally {
      info.mockRestore()
    }
  })
})

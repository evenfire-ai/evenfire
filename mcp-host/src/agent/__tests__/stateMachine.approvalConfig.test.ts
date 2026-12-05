/**
 * The approval config the state machine publishes to every reader: the
 * Host-loaded flag behind the ceiling default (T-M2).
 */
import { describe, expect, it } from 'vitest'
import { readModeCeiling } from '../../core/approval/approvalMode'
import { TaskLifecycle } from '../../lifecycle/taskLifecycle'
import { MessageQueue } from '../../queue/messageQueue'
import { AgentStateMachine } from '../stateMachine'

function newAgent(): AgentStateMachine {
  return new AgentStateMachine(new MessageQueue(), new TaskLifecycle(), { autoStart: false })
}

describe('AgentStateMachine approval config', () => {
  it('setApprovalConfig carries the loaded flag', () => {
    const agent = newAgent()
    // Before any config is published, no Host was read: the ceiling stays manual.
    expect(agent.approvalSnapshot().hostLoaded).toBe(false)
    expect(readModeCeiling(agent.approvalSnapshot())).toBe('manual')

    // main.ts at boot with no Host read, outside dev mode.
    agent.setApprovalConfig(undefined, undefined, false)
    expect(agent.approvalSnapshot()).toEqual({
      effective: undefined,
      hostSpec: undefined,
      hostLoaded: false,
    })
    expect(readModeCeiling(agent.approvalSnapshot())).toBe('manual')

    // A Host read with no spec.approval, and dev mode with an unset or
    // unparseable CLERUM_APPROVAL_CONFIG: (undefined, undefined, true).
    agent.setApprovalConfig(undefined, undefined, true)
    expect(agent.approvalSnapshot().hostLoaded).toBe(true)
    expect(readModeCeiling(agent.approvalSnapshot())).toBe('allow_all')

    // An explicit ceiling on a loaded Host is read as it is.
    const spec = {
      defaultPolicy: 'channel_users' as const,
      channels: {},
      modeCeiling: 'auto' as const,
    }
    agent.setApprovalConfig(spec, spec, true)
    expect(readModeCeiling(agent.approvalSnapshot())).toBe('auto')

    // The flag flipped back makes the same spec read manual.
    agent.setApprovalConfig(spec, spec, false)
    expect(agent.approvalSnapshot().hostLoaded).toBe(false)
    expect(readModeCeiling(agent.approvalSnapshot())).toBe('manual')
  })
})

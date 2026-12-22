// @vitest-environment jsdom
/**
 * Helper sub-agents stage 2, spec test 37 (Desktop side): today's
 * `ProgressStepper` already renders a helper approval card with only Approve
 * and Deny. These tests are guards: they pass on the Desktop as it is. The
 * card is the Host's real helper `suspended` payload, captured by mcp-host's
 * stage 2 test 30, which asserts the live event equals this fixture; it goes
 * through the real tracker and `trackerStateToTaskProgress`, as a live card
 * does.
 */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskTracker, makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import helperCardSuspended from '../../hooks/domain/__tests__/__fixtures__/helperCardSuspended.json'
import { trackerStateToTaskProgress } from '../../hooks/domain/trackerToProgress'
import type { TaskProgress } from '../../uiTypes'
import { ProgressStepper } from '../ProgressStepper'

vi.mock('../ArtifactsBadge.css', () => ({}))
vi.mock('../ArtifactsBadge', () => ({
  ArtifactsBadge: () => <div data-testid="artifacts-badge" />,
}))

type Handler = (event: unknown) => void | Promise<void>

const KEY = makeTaskKey('agent-x', 'chat-1')
const SHELL_BUTTONS = [
  'approval-shell-once-btn',
  'approval-shell-command-btn',
  'approval-shell-always-btn',
] as const

let emit: (event: unknown) => Promise<void>

beforeEach(() => {
  let handler: Handler | null = null
  Object.defineProperty(window, 'clerum', {
    configurable: true,
    writable: true,
    value: {
      rpc: {
        subscribeTaskProgress: vi.fn(async (_host: string, _taskId: string, onEvent: Handler) => {
          handler = onEvent
          return vi.fn(async () => undefined)
        }),
        getTaskResult: vi.fn(async () => ({ response: 'parent reply' })),
        cancelTask: vi.fn(async () => undefined),
      },
    },
  })
  emit = async (event: unknown) => {
    if (!handler) throw new Error('no progress handler registered')
    await handler(event)
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  delete (window as { clerum?: unknown }).clerum
})

/** The stepper's progress after the tracker took this `suspended` event. */
async function progressAfter(event: unknown): Promise<TaskProgress> {
  const tracker = new TaskTracker()
  tracker.setCallbacks({ onTerminal: vi.fn() })
  tracker.start(KEY, helperCardSuspended.data.taskId, 'um-1')
  await emit({ type: 'open', taskId: helperCardSuspended.data.taskId, hostRef: 'agent-x' })
  await emit(event)
  return trackerStateToTaskProgress(tracker.get(KEY)!)
}

/** Every decision handler the chat passes, so a missing button is the card's choice. */
function renderWithEveryHandler(progress: TaskProgress) {
  const handlers = {
    onApprove: vi.fn(),
    onAlwaysApprove: vi.fn(),
    onShellAction: vi.fn(),
    onDeny: vi.fn(),
  }
  render(<ProgressStepper progress={progress} {...handlers} />)
  return handlers
}

describe('guard: ProgressStepper renders a helper card (spec test 37, Desktop side)', () => {
  it('guard: the fixture card renders Approve and Deny, with no shell buttons and no Always approve, though every handler is passed', async () => {
    const progress = await progressAfter(helperCardSuspended)
    expect(progress.status).toBe('suspended')
    const handlers = renderWithEveryHandler(progress)

    expect(screen.getByRole('status').textContent).toBe('Helper jira: Jira requires approval')
    expect(screen.getByTestId('approval-approve-btn').textContent).toBe('Approve')
    expect(screen.getByTestId('approval-deny-btn').textContent).toBe('Deny')
    expect(screen.queryByTestId('approval-always-approve-btn')).toBeNull()
    for (const button of SHELL_BUTTONS) expect(screen.queryByTestId(button)).toBeNull()

    fireEvent.click(screen.getByTestId('approval-approve-btn'))
    expect(handlers.onApprove).toHaveBeenCalledTimes(1)
    expect(handlers.onAlwaysApprove).not.toHaveBeenCalled()
    expect(handlers.onShellAction).not.toHaveBeenCalled()
  })

  it('guard, control: the same card without alwaysApproveAllowed shows Always approve, and with a shell card shows the shell buttons', async () => {
    const { alwaysApproveAllowed: _flag, ...withoutFlag } = helperCardSuspended.data
    renderWithEveryHandler(await progressAfter({ ...helperCardSuspended, data: withoutFlag }))
    expect(screen.getByTestId('approval-always-approve-btn')).not.toBeNull()
    cleanup()

    const withShellCard = {
      ...helperCardSuspended,
      data: {
        ...helperCardSuspended.data,
        inputPreview: { text: 'printf check', truncated: false },
        shellCard: { channelCommandOffered: true, desktopCommandOffered: true },
      },
    }
    renderWithEveryHandler(await progressAfter(withShellCard))
    for (const button of SHELL_BUTTONS) expect(screen.getByTestId(button)).not.toBeNull()
  })
})

/**
 * PATCH approval-mode core. The route stores the requested mode. The ceiling
 * and the channel cap are read from the live snapshot at call time, and the
 * cap comes from the session's stored channel type and owner, not from the
 * key. The route serves `rpc` sessions, which the approver policy never caps.
 */
import {
  type ApprovalConfigSnapshot,
  type ApprovalMode,
  readChannelCap,
  readChannelSwitch,
  readModeCeiling,
} from '../core/approval/approvalMode'
import type { ConversationManager } from '../core/conversation/conversation'
import type { SetApprovalModeResult } from '../server/types'
import { serializeSessionKey } from '../session'

const APPROVAL_MODES = new Set<ApprovalMode>(['manual', 'auto', 'allow_all'])

export interface SessionApprovalModeDeps {
  convManager: ConversationManager
  approvalSnapshot: () => ApprovalConfigSnapshot
  /**
   * X18: cancels the waiting request of a session that allow_all would run.
   * Never rejects. The route result does not change with its answer: Desktop
   * clears its card on the cancelled terminal.
   */
  cancelWaitingApprovalForModeRaise: (sessionKey: string) => Promise<boolean>
}

function isApprovalMode(value: string): value is ApprovalMode {
  return APPROVAL_MODES.has(value as ApprovalMode)
}

export async function applySessionApprovalMode(
  deps: SessionApprovalModeDeps,
  userSub: string,
  agent: string,
  chatId: string,
  rawMode: string
): Promise<SetApprovalModeResult> {
  if (!isApprovalMode(rawMode)) {
    return { ok: false, reason: 'invalid_mode' }
  }
  const key = serializeSessionKey({
    userId: userSub,
    channelType: 'rpc',
    channelId: agent,
    threadId: chatId,
  })
  const conversation = await deps.convManager.getSessionByKeyForUserAsync(key, userSub)
  if (!conversation) return { ok: false, reason: 'not_found' }
  const live = deps.approvalSnapshot()
  const stored = await deps.convManager.setApprovalMode(
    conversation,
    rawMode,
    {
      ceiling: readModeCeiling(live),
      cap: readChannelCap(live, conversation.channel_type, conversation.user_id),
      channelSwitch: readChannelSwitch(live, conversation.channel_type),
    },
    'route',
    userSub
  )
  if (stored.effectiveApprovalMode === 'allow_all') {
    await deps.cancelWaitingApprovalForModeRaise(key)
  }
  return { ok: true, ...stored }
}

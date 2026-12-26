/**
 * The email approval-mode command against every email row of the reach fixture
 * (test/fixtures/wire/mcp-host-approval-reach.json), which
 * approvalProducerFixtures.test.ts pins to what mcp-host computes. The Control
 * UI card's Result lines and loosening rule rest on that file, so the command
 * must agree with the row's `cap`: an email session owned by the row's owner,
 * stored at Manual, sends `approval-mode allow-all`.
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  REACH_LISTED_OWNER,
  REACH_OTHER_OWNER,
  type ReachFile,
  type ReachRow,
} from '../../core/approval/__tests__/approvalProducerFixtures.build'
import type { ApprovalConfigSnapshot, ApprovalMode } from '../../core/approval/approvalMode'
import { ConversationManager } from '../../core/conversation/conversation'
import type { ApprovalConfig } from '../../core/extensions/approvalTypes'
import type { IncomingMessage } from '../../server/types'
import { serializeSessionKey } from '../../session'
import { type IncomingAdmissionDeps, createIncomingAdmission } from '../incomingAdmission'

const FIXTURE_PATH = join(
  __dirname,
  '..',
  '..',
  '..',
  'test',
  'fixtures',
  'wire',
  'mcp-host-approval-reach.json'
)

const CHANNEL_REASON = 'This channel is limited to manual.'
const PLAIN_REPLY = /^Approval mode is \w+\. Effective mode is \w+\.$/

/** Copied from incomingAdmission.test.ts `message` (:58). */
function message(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    content: 'look at this',
    channelType: 'rpc',
    channelId: 'agent-1',
    sender: 'user-1',
    timestamp: '2026-09-17T10:00:00Z',
    messageId: 'msg-1',
    hostRef: 'host-1',
    threadId: 'chat-1',
    ...overrides,
  }
}

/**
 * Copied from incomingAdmission.test.ts `admitWith` (:744) and the `makeAdmission`
 * it calls, cut to what the email command reads: the live session store and the
 * live approval snapshot.
 */
function admitWith(manager: ConversationManager, live: ApprovalConfigSnapshot) {
  const logger = { info: vi.fn(), warn: vi.fn() }
  const deps: IncomingAdmissionDeps = {
    limits: { maxCount: 4, maxBytes: 1_000_000, maxFileBytes: 1_000_000 },
    queueReady: () => true,
    degradedReason: () => null,
    hostProvider: () => 'zai',
    getConversationByKey: async () => ({ modelSelections: { zai: 'glm-5.3-flash' } }),
    resolveTaskModel: vi.fn(() => ({
      provider: { getProviderType: () => 'zai' },
      model: 'glm-5.3-flash',
    })) as unknown as IncomingAdmissionDeps['resolveTaskModel'],
    resolveImageInput: vi.fn() as unknown as IncomingAdmissionDeps['resolveImageInput'],
    applySessionModelSelection:
      vi.fn() as unknown as IncomingAdmissionDeps['applySessionModelSelection'],
    dispatch: vi.fn(() => ({ success: true, taskId: 't-1', status: 'pending' })) as never,
    fileReferenceGfs: () => ({ status: 'unsupported' }),
    logger,
    getConversationManager: () => manager,
    approvalSnapshot: () => live,
  }
  return {
    admit: createIncomingAdmission(deps),
    dispatch: deps.dispatch as ReturnType<typeof vi.fn>,
  }
}

function loadRows(): ReachRow[] {
  const file = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as ReachFile
  return file.rows.filter(row => row.channelType === 'email')
}

describe('the email approval-mode command against the reach fixture', () => {
  it('stores Manual exactly when the row caps at Manual, and says why when the switch is off', async () => {
    const rows = loadRows()
    expect(rows).toHaveLength(360)
    const ran = { switchOff: 0, policyRefused: 0, allowed: 0 }
    for (const row of rows) {
      const label = JSON.stringify({ ...row, block: undefined })
      const owner = row.owner === 'listed' ? REACH_LISTED_OWNER : REACH_OTHER_OWNER
      const approval = row.block as unknown as ApprovalConfig
      const live: ApprovalConfigSnapshot = {
        hostLoaded: true,
        hostSpec: approval,
        effective: approval,
      }
      const manager = new ConversationManager()
      const { admit, dispatch } = admitWith(manager, live)
      // The session starts at Manual: the command is a raise.
      const key = serializeSessionKey({
        userId: owner,
        channelType: 'email',
        channelId: 'inbox-1',
        threadId: 'chat-1',
      })
      const session = await manager.getOrCreate(key, {
        userId: owner,
        channelType: 'email',
        channelId: 'inbox-1',
        threadId: 'chat-1',
        source: 'email',
      })
      await manager.setApprovalMode(
        session,
        'manual',
        { ceiling: 'allow_all', cap: 'allow_all', channelSwitch: 'allow_all' },
        'route'
      )
      expect(session.approval_mode, label).toBe('manual')

      const response = await admit(
        message({
          channelType: 'email',
          channelId: 'inbox-1',
          threadId: 'chat-1',
          sender: owner,
          content: 'approval-mode allow-all',
        })
      )
      expect(dispatch, label).not.toHaveBeenCalled()
      expect(response, label).toMatchObject({ success: true, status: 'completed' })
      const reply = (response as { response: string }).response
      const stored: ApprovalMode | undefined = manager.getSessionByKey(key)?.approval_mode
      expect(stored, label).toBe(row.cap === 'manual' ? 'manual' : 'allow_all')

      const switchOn = (approval.channels as Record<string, { allowModeChange?: boolean }>).email
        ?.allowModeChange
      if (switchOn !== true) {
        ran.switchOff += 1
        expect(stored, label).toBe('manual')
        expect(reply.endsWith(CHANNEL_REASON), label).toBe(true)
      } else if (row.cap === 'manual') {
        ran.policyRefused += 1
        expect(reply, label).not.toMatch(PLAIN_REPLY)
        expect(reply.endsWith(CHANNEL_REASON), label).toBe(false)
      } else {
        ran.allowed += 1
        expect(reply, label).toMatch(PLAIN_REPLY)
      }
    }
    // Positive partner: every kind of row ran, so no branch above was skipped.
    expect(ran.switchOff).toBeGreaterThan(0)
    expect(ran.policyRefused).toBeGreaterThan(0)
    expect(ran.allowed).toBeGreaterThan(0)
    expect(ran.switchOff + ran.policyRefused + ran.allowed).toBe(360)
  })
})

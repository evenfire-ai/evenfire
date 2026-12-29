/**
 * The words of a stopped save in the tab's root toasts. The per-tool section,
 * the Modes and channels card and both toasts take them from one place, so the
 * same outcome reads the same in each.
 */
import { describe, expect, it } from 'vitest'
import {
  cardContinuationToast,
  continuationToast,
} from '../../components/HostApprovalsTab/constants'
import { notStoredMessage } from '../../lib/hostApprovalSave'

describe('HostApprovalsTab — the root toast of a save stored without some fields', () => {
  const fields = ['tools.shell_exec', 'tools.http_request', 'tools.git_read', 'modeCeiling']
  const outcome = {
    kind: 'not_stored' as const,
    fields,
    live: {
      'tools.shell_exec': false,
      'tools.http_request': true,
      'tools.git_read': null,
      modeCeiling: null,
    },
  }
  const STORED_NOW =
    'Stored now: tools.shell_exec: Skip; tools.http_request: Required; tools.git_read: Default; modeCeiling: not set'

  it('a per-tool save says what is stored now, a tool by its row state', () => {
    expect(continuationToast('foo', outcome, { createdHere: false }).message).toBe(
      `Per-tool overrides for agent foo: ${notStoredMessage(fields)} ${STORED_NOW}`
    )
  })

  it('a card save says it in the same words', () => {
    expect(cardContinuationToast('foo', outcome, { notice: [], createdHere: false }).message).toBe(
      `Modes and channels for agent foo: ${notStoredMessage(fields)} ${STORED_NOW}`
    )
  })
})

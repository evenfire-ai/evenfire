/**
 * The confirmation dialog of the Modes and channels card (spec §6.6), rendered
 * from its props: the lines come from `cardLooseningLines`, as the card gives
 * them. When the dialog shows and what the save then sends are
 * HostApprovalsTab.card.test.tsx's.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ModesCardDialog } from '../../components/HostApprovalsTab/ModesCardDialog'
import {
  CARD_LOOSENING_DESCRIPTION,
  addedPeopleText,
} from '../../components/HostApprovalsTab/constants'
import { cardLooseningLines } from '../../lib/approvalLoosening'
import { RAISE_GUARD_LINE } from '../../lib/hostApprovalSave'

type Block = Record<string, unknown>

/** Shows the dialog of a save from `before` to `after`, and returns the lines it confirms. */
function showDialog(before: Block, after: Block, guard = false) {
  const lines = cardLooseningLines({ before, after })
  render(
    <ModesCardDialog
      after={after}
      before={before}
      firstSave={false}
      guard={guard}
      lines={lines}
      onCancel={vi.fn()}
      onConfirm={vi.fn()}
    />
  )
  return lines
}

/** The "Added:" text of a chat type's row, or null for none; throws when the table has no such row. */
function addedText(channel: string): string | null {
  const row = screen.getByRole('rowheader', { name: channel }).closest('tr') as HTMLElement
  return row.querySelector('.cu-host-approvals-tab__dialog-added')?.textContent ?? null
}

describe('ModesCardDialog', () => {
  describe("the dialog's accessible description", () => {
    it('has the raise guard line after the raise guard stopped a save', () => {
      showDialog({ modeCeiling: 'manual' }, { modeCeiling: 'auto' }, true)

      const dialog = screen.getByRole('alertdialog')
      expect(dialog).toHaveAccessibleDescription(
        expect.stringContaining(CARD_LOOSENING_DESCRIPTION)
      )
      expect(dialog).toHaveAccessibleDescription(expect.stringContaining(RAISE_GUARD_LINE))
    })

    it('has only the question on any other save', () => {
      showDialog({ modeCeiling: 'manual' }, { modeCeiling: 'auto' })

      const dialog = screen.getByRole('alertdialog')
      expect(dialog).toHaveAccessibleDescription(
        expect.stringContaining(CARD_LOOSENING_DESCRIPTION)
      )
      expect(dialog).not.toHaveAccessibleDescription(expect.stringContaining(RAISE_GUARD_LINE))
    })
  })

  describe('"Added:" names the people the save adds', () => {
    it('leaves out a person listed before whose own line rises', () => {
      const listed = (approvers: string[], modeCeiling: string): Block => ({
        modeCeiling,
        defaultPolicy: 'designated_approvers',
        channels: { slack: { approvers } },
      })
      const lines = showDialog(listed(['U0OLD'], 'auto'), listed(['U0OLD', 'W0NEW'], 'allow_all'))

      expect(lines).toContainEqual({
        channel: 'slack',
        owner: 'U0OLD',
        now: 'auto',
        after: 'allow_all',
      })
      expect(addedText('Slack')).toBe(addedPeopleText(['W0NEW']))
    })

    it('names no one under "Everyone", where a listing gives nothing', () => {
      const lines = showDialog(
        { modeCeiling: 'auto', defaultPolicy: 'cli_only' },
        {
          modeCeiling: 'auto',
          defaultPolicy: 'channel_users',
          channels: { slack: { approvers: ['U0NEW'] } },
        }
      )

      expect(lines).toContainEqual({
        channel: 'slack',
        owner: 'U0NEW',
        now: 'manual',
        after: 'auto',
      })
      expect(addedText('Slack')).toBeNull()
    })
  })
})

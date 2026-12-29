/**
 * What a save of the Modes and channels card seeds (spec §6.9): the settings
 * group of the display state, and not the tools group. The tools group has no
 * age check, so a card answer that seeded it could put older per-tool values
 * back on screen. The per-tool rows change with the tab's next load.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import {
  approvalSettingsDriver,
  renderApprovalsTab,
  resetApprovalTestState,
  settle,
  writes,
} from '../../test/fixtures/approvalPageHarness'
import { seedHost } from '../../test/fixtures/approvalSection'
import { createFakeControlApi } from '../../test/fixtures/fakeControlApi'

const FOO_DETAIL = '/api/v1/admin/hosts/foo/detail'

function card(): HTMLElement {
  return screen.getByRole('region', { name: 'Modes and channels' })
}

function cardAction(name: 'edit' | 'save'): HTMLElement | null {
  return card().querySelector<HTMLElement>(`[data-card-action="${name}"]`)
}

async function press(name: 'edit' | 'save'): Promise<void> {
  const button = cardAction(name)
  if (!button) throw new Error(`The card shows no ${name} button`)
  await act(async () => {
    fireEvent.click(button)
  })
}

/** The card's Highest mode, in its read view. */
function highestMode(): string | null {
  const term = Array.from(card().querySelectorAll('dt')).find(
    node => node.textContent === 'Highest mode'
  )
  const cell = term?.nextElementSibling
  return cell?.querySelector('.cu-host-approvals-tab__value')?.textContent ?? null
}

describe('HostApprovalsTab — what a card save seeds', () => {
  beforeEach(() => resetApprovalTestState())
  afterEach(() => {
    resetApprovalTestState()
    vi.unstubAllGlobals()
  })

  it('shows the saved settings at once, and newer per-tool values only after the next load', async () => {
    const fake = createFakeControlApi({
      hosts: {
        foo: seedHost('foo', { approval: { modeCeiling: 'auto', tools: { shell_exec: true } } }),
      },
      crd: 'current',
      versionRule: true,
    })
    const tab = renderApprovalsTab({ fake, host: 'foo' })
    const section = await approvalSettingsDriver()
    expect(highestMode()).toBe('Auto')
    expect(section.readView().shell_exec).toBe('Required')

    // Another writer changes the tools; no notice is sent, so the tab does not load.
    fake.writeExternal('foo', spec => {
      ;(spec.approval as Record<string, unknown>).tools = { shell_exec: false }
    })
    const load = fake.hold({ method: 'GET', path: FOO_DETAIL })
    await press('edit')
    fireEvent.click(within(card()).getByRole('radio', { name: 'Manual' }))
    await press('save')
    await waitFor(() => expect(cardAction('edit'), 'the read view').not.toBeNull())
    await load.arrived
    await settle()

    // The write carried the newer tools, so its answer has them too, and the
    // answer seeded the settings.
    expect(writes(fake)).toHaveLength(1)
    expect(writes(fake)[0].body).toMatchObject({
      spec: { approval: { modeCeiling: 'manual', tools: { shell_exec: false } } },
    })
    expect(highestMode()).toBe('Manual')
    expect(section.readView().shell_exec, 'before the load').toBe('Required')

    await act(async () => {
      load.deliverNow()
    })
    await waitFor(() => expect(section.readView().shell_exec, 'after the load').toBe('Skip'))
    tab.unmount()
  })
})

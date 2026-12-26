/**
 * Readiness scenarios of PR B1's "Modes and channels" card (spec §6.3's B1
 * part), written before the card's constants exist: the B1 texts below are
 * literal strings. They stayed out of the approval set until Task 11 turned
 * U19 and U29 green (PR A Ruling 6, the readiness exception), and are part of
 * it since.
 *
 * - U19: "Set to Manual now" on an agent with no `spec.approval` creates the
 *   block `{ modeCeiling: 'manual' }`. Red on the B0 head: the switch sends no
 *   PUT and shows the no-block message.
 * - U29: the same press on a cluster whose Host CRD predates `modeCeiling`
 *   is refused with control-api's 422 `approval_field_unsupported` and ends
 *   in the older-CRD message, followed at once by a pointer to the Modes and
 *   channels card. Red on the B0 head: no PUT is sent.
 * - U20 (B17, baseline): a per-tool save takes the ceiling, policy and
 *   channels of the stored Host, not those of its form. Green on the B0 head.
 *
 * The tab renders over the fake control-api (`renderApprovalsTab`), which runs
 * as control-api does since spec §6.8 (`versionRule: true`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { waitFor } from '@testing-library/react'
import { effectiveApproval, reachableMode } from '../../lib/approvalEffective'
import { fieldsUnsupportedMessage } from '../../lib/hostApprovalSave'
import {
  approvalSettingsDriver,
  clickSetToManual,
  offSwitchResult,
  renderApprovalsTab,
  resetApprovalTestState,
  writes,
} from '../../test/fixtures/approvalPageHarness'
import { seedHost } from '../../test/fixtures/approvalSection'
import { type FakeControlApi, createFakeControlApi } from '../../test/fixtures/fakeControlApi'

// Spec §6.3 (B1 part), verbatim.
const CREATED_BLOCK_TEXT =
  'This agent now has its own approval settings in place of the cluster default'
// Spec §6.9, verbatim: what follows the older-CRD message.
const UNTIL_THEN =
  'Until then, choosing "Nobody (Desktop only)" in Modes and channels puts Telegram, Slack, Teams and email chats at Manual. Desktop chats can still go up to Allow all.'

function fakeWith(approval: Record<string, unknown> | undefined, crd: 'current' | 'v0.12.1') {
  return createFakeControlApi({
    hosts: { foo: seedHost('foo', approval === undefined ? {} : { approval }) },
    crd,
    versionRule: true,
  })
}

function text(node: Element | null | undefined): string {
  return (node?.textContent ?? '').replace(/\s+/g, ' ').trim()
}

describe('HostApprovalsTab — Modes and channels readiness scenarios', () => {
  let fake: FakeControlApi

  beforeEach(() => {
    resetApprovalTestState()
  })
  afterEach(() => {
    resetApprovalTestState()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('U19 the switch on an agent with no approval block creates { modeCeiling: manual } and says so', async () => {
    fake = fakeWith(undefined, 'current')
    const tab = renderApprovalsTab({ fake, host: 'foo' })
    await approvalSettingsDriver()
    expect(fake.stored('foo').spec.approval, 'the seed has no block').toBeUndefined()

    await clickSetToManual()
    await waitFor(() => expect(offSwitchResult()).not.toBeNull())

    const puts = writes(fake)
    expect(puts, 'one switch PUT').toHaveLength(1)
    const body = puts[0].body as { spec: { approval?: unknown } }
    expect(body.spec.approval).toEqual({ modeCeiling: 'manual' })
    expect(fake.stored('foo').spec.approval).toEqual({ modeCeiling: 'manual' })
    expect(text(offSwitchResult())).toContain(CREATED_BLOCK_TEXT)
    tab.unmount()
  })

  it('U29 on a cluster whose Host CRD predates modeCeiling the switch stores nothing and points to Modes and channels', async () => {
    fake = fakeWith(undefined, 'v0.12.1')
    const tab = renderApprovalsTab({ fake, host: 'foo' })
    await approvalSettingsDriver()

    await clickSetToManual()
    await waitFor(() => expect(offSwitchResult()).not.toBeNull())

    const puts = writes(fake)
    expect(puts.map(entry => [entry.applied, entry.response?.status])).toEqual([[false, 422]])
    const refusal = puts[0].response?.body as { error?: unknown }
    expect(refusal.error, "control-api's older-CRD refusal").toBe('approval_field_unsupported')
    expect(fake.stored('foo').spec.approval, 'nothing stored').toBeUndefined()
    // The pointer follows the older-CRD message at once, in that order.
    expect(text(offSwitchResult())).toContain(
      `${fieldsUnsupportedMessage(['spec.approval.modeCeiling'])} ${UNTIL_THEN}`
    )
    expect(text(document.body)).not.toContain('kubectl')
    // What the pointer says of that save, by the rule the card reads.
    const nobody = { defaultPolicy: 'cli_only' }
    expect(effectiveApproval(nobody).ceilings.rpc, 'Desktop').toBe('allow_all')
    for (const channel of ['telegram', 'slack', 'teams', 'email'] as const) {
      expect(reachableMode(nobody, channel, undefined), channel).toBe('manual')
    }
    tab.unmount()
  })

  it('U20 (B17) a per-tool save keeps the ceiling, policy and channels another writer stored', async () => {
    fake = fakeWith({ modeCeiling: 'auto' }, 'current')
    const tab = renderApprovalsTab({ fake, host: 'foo' })
    const driver = await approvalSettingsDriver()
    await driver.edit()

    // Another writer (a card save, kubectl) changes the settings while the form is open.
    fake.writeExternal('foo', spec => {
      spec.approval = {
        ...(spec.approval as Record<string, unknown>),
        modeCeiling: 'allow_all',
        defaultPolicy: 'designated_approvers',
        channels: { slack: { approvers: ['U0OTHER'] } },
      }
    })
    const external = fake.stored('foo').spec.approval as Record<string, unknown>
    expect(external.modeCeiling, 'the external write landed').toBe('allow_all')

    await driver.editTool('http_request', 'required')
    await driver.save()
    await waitFor(() => expect(writes(fake)).toHaveLength(1))
    await waitFor(() => expect(tab.toasts('success')).toEqual(['Per-tool overrides saved.']))

    const put = writes(fake)[0]
    expect(put.versionSent, 'the PUT carried a version').toBeTruthy()
    const sent = (put.body as { spec: { approval: Record<string, unknown> } }).spec.approval
    expect(sent.modeCeiling).toBe(external.modeCeiling)
    expect(sent.defaultPolicy).toBe(external.defaultPolicy)
    expect(sent.channels).toEqual(external.channels)
    const stored = fake.stored('foo').spec.approval as Record<string, unknown>
    expect(stored.modeCeiling).toBe('allow_all')
    expect(stored.defaultPolicy).toBe('designated_approvers')
    expect(stored.channels).toEqual(external.channels)
    expect(stored.channels).toMatchObject({ slack: { approvers: ['U0OTHER'] } })
    expect(
      (stored.tools as Record<string, unknown>).http_request,
      'the save ran (positive partner)'
    ).toBe(true)
    tab.unmount()
  })
})

/**
 * "Set to Manual now" in the Approvals tab (spec §6.3, §6.12, Task 21c), named
 * after the spec §7 A3 rows it settles in the tab: R4 (T4's page-data case,
 * the UI twin of C6), R14's partner (T16-partner, C13), R19 (T19), R24 (T30),
 * and T20 of the dialog-gating rows; and C18's continuations.
 *
 * The tab renders over the fake control-api (`renderApprovalsTab`): only
 * `fetch` is replaced, so the real `lib/api` client, the switch protocol and
 * the display state run (spec A6). The fake runs as control-api does since
 * spec §6.8 (`versionRule: true`). The protocol runs on a virtual clock that
 * only the test moves; each test makes a new one in `beforeEach`, so a run a
 * test leaves unfinished never wakes in a later one. The tests of a failure
 * after a PUT that may have landed move it (`runNextSwitchTimer`); the others
 * do not. An answer that stands for another component's is that component's:
 * control-api's 403, 422 and 500 (control-api/test/fixtures/wire), and the
 * Hosts a manifest applied or the Control UI edited (test/fixtures/wire).
 * PR A's expected copy is written out here, not imported from the component.
 * PR B1's copy (the created-block text, the older-CRD hint and the approval
 * warning sentences, spec §6.3 B1 and §6.9 step 10) is imported from its
 * constants, as the B1 copy rule asks.
 */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { STATUS_CODES } from 'node:http'
import { resolve } from 'node:path'
import { HostApprovalsTab } from '../../components/HostApprovalsTab'
import { OffSwitch } from '../../components/HostApprovalsTab/OffSwitch'
import {
  CREATED_BLOCK_TEXT,
  MERGE_PATCH_CAVEAT,
  OLDER_CRD_HINT_TEXT,
  REMOVE_BLOCK_INTRO,
  REMOVE_BLOCK_RELOAD_LINE,
  offSwitchContinuationToast,
  offSwitchFailedToast,
} from '../../components/HostApprovalsTab/constants'
import type { FailedOffSwitch } from '../../components/HostApprovalsTab/types'
import { ToastProvider } from '../../components/Toast'
import {
  REQUEST_TIMED_OUT_MESSAGE,
  formatApiError,
  getHost,
  setControlUIReadPrincipal,
} from '../../lib/api'
import { neverAskTools } from '../../lib/approvalToolCatalog'
import { subscribeHostChanged } from '../../lib/hostApprovalDisplay'
import {
  APPROVAL_LOWERED_SENTENCE,
  APPROVAL_UNCHECKED_SENTENCE,
  IN_FLIGHT_RAISE_MESSAGE,
  __setApprovalClockForTests,
  emptySettingsMessage,
  isSettingManual,
} from '../../lib/hostApprovalSave'
import { subscribeRootToast } from '../../lib/rootToast'
import {
  type VirtualClock,
  createVirtualClock,
  seededRandom,
} from '../../test/fixtures/approvalClock'
import {
  approvalSettingsDriver,
  clickSetToManual,
  offSwitchResult,
  overrides,
  perToolSection,
  reads,
  renderApprovalsTab,
  resetApprovalTestState,
  setToManualButton,
  settle,
  tabLoadBanner,
  unanswered,
  writes,
} from '../../test/fixtures/approvalPageHarness'
import { seedHost } from '../../test/fixtures/approvalSection'
import {
  type FakeControlApi,
  type FakeLogEntry,
  type HostObject,
  createFakeControlApi,
} from '../../test/fixtures/fakeControlApi'

const FOO = '/api/v1/admin/hosts/foo'
const FOO_DETAIL = `${FOO}/detail`
const B_DETAIL = '/api/v1/admin/hosts/b/detail'

type WireAnswer = { status: number; body: unknown }

function controlApiWire(name: string): WireAnswer {
  return JSON.parse(
    readFileSync(resolve(__dirname, `../../../control-api/test/fixtures/wire/${name}`), 'utf8')
  ) as WireAnswer
}

// control-api's answers, recorded by control-api/test/routes.hostPut.fakeContract.test.ts:
// the production 500 of a /detail read, and the 403 and 422 of a Host PUT.
const DETAIL_500 = controlApiWire('host-detail-500.wire.json')
const PUT_403 = controlApiWire('host-put-403.wire.json')
const PUT_422 = controlApiWire('host-put-422.wire.json')

/** The message the real client gives a request answered with `answer` (formatApiError). */
function clientMessage(answer: WireAnswer): string {
  const text = JSON.stringify(answer.body)
  const response = new Response(text, {
    status: answer.status,
    statusText: STATUS_CODES[answer.status],
  })
  return formatApiError(response, text).message
}

// ── Copy ────────────────────────────────────────────────────────────────────

const SET_MANUAL = 'Set to Manual now'
// Spec §6.3 step 1.
const SETTING_MANUAL = 'Setting Manual…'
// Spec §6.2 and §6.10 (PR A), verbatim: the static line under the switch.
const APPROVALS_OFF_NOTE =
  'Has no effect if your platform team turned approvals off for the cluster.'
const HOW_TO =
  'https://github.com/evenfire-ai/evenfire/blob/main/docs/how-to/configure-approvals.md'
const PER_TOOL_ANCHOR = 'approval-per-tool-overrides'

/**
 * Spec §6.3 step 7, verbatim, around its lists. The "It was already Manual"
 * clause shows only when no attempt of the run may have written. The switch
 * reports Manual only from a stored `modeCeiling`, so the agent always has
 * approval settings of its own, and the message names no cluster default. The
 * never-ask list is "listed below", in a disclosure as in the read view
 * (Ruling 48(b)).
 */
function manualMessage(parts: { already: boolean; skip: string }): string {
  return (
    `Manual is saved.${parts.already ? ' It was already Manual.' : ''} Running chats apply it at their next tool call. ` +
    `Still running without a card: tools set to Skip (${parts.skip}); ` +
    'tools that never ask (listed below); ' +
    "approvals chats already gave: 'Always allow' for every tool except shell, in every chat; 'Always allow' for shell and approvals for the rest of a task on shell_exec, http_request and git_read, in chats that were already in Manual (a shell approval also covers git_read); cron_manage approvals, in every chat; and scheduled tasks (on stateless agents they still ask before creating or enabling another schedule). " +
    'This has no effect if your platform team turned approvals off for the cluster.'
  )
}

/** The Skip list of a Host with no Skip override (the read view's word for it). */
const NO_SKIP = 'none'

// Spec §6.7 with Ruling 47: the manifest warning the result adds, as the banner words it.
function manifestWarning(values: string): string {
  return `A deployment manifest also sets these settings. The next deploy puts back: ${values}. Change the manifest too.`
}
const MANIFEST_WARNING_NO_VALUES =
  'A deployment manifest also sets these settings. The next deploy puts them back; they are set by a manifest (values not shown). Change the manifest too.'

// Spec §6.3 step 6, verbatim: the how-to's fallback.
function fallback(namespace: string, name: string): string {
  return `kubectl -n ${namespace} patch host ${name} --type=json -p '[{"op":"add","path":"/spec/approval/modeCeiling","value":"manual"}]'`
}

// Spec §6.3 B1: the fallback for a failed run whose last read had no
// `spec.approval`, step 3's merge patch, which adds the block.
function noBlockFallback(namespace: string, name: string): string {
  return `kubectl -n ${namespace} patch host ${name} --type=merge -p '{"spec":{"approval":{"modeCeiling":"manual"}}}'`
}

// Spec §6.3 B1 ("Empty settings remain"), verbatim: the command that removes
// an empty block the switch may have left behind.
function removeBlockFallback(namespace: string, name: string): string {
  return `kubectl -n ${namespace} patch host ${name} --type=json -p '[{"op":"remove","path":"/spec/approval"}]'`
}

/** `message` ending its own sentence, as the tab shows an error. */
function sentence(message: string): string {
  return /[.!?]$/.test(message) ? message : `${message}.`
}

/**
 * Spec §6.3 B1: the created-block result, the message of step 7 with the
 * created-block text after "Running chats apply it at their next tool call."
 */
function createdBlockMessage(skip: string): string {
  return manualMessage({ already: false, skip }).replace(
    'Running chats apply it at their next tool call. ',
    `Running chats apply it at their next tool call. ${CREATED_BLOCK_TEXT} `
  )
}

/** control-api's own messages in a logged PUT answer's `warnings`, which the page never shows. */
function controlApiWarnings(entry: FakeLogEntry): string[] {
  const body = entry.response?.body as { warnings?: Array<{ message: string }> }
  return (body.warnings ?? []).map(warning => warning.message)
}

// New copy (Task 21c, for the owner's sign-off): a failure in the tab that ran
// the switch, and the root toasts. As in the per-tool save (C18), only a
// continuation's toast names the agent. The error ends in a full stop; these
// tests' errors have none of their own.
const failedText = (message: string) => `Manual was not saved. ${message}.`
const FALLBACK_INTRO = 'To set Manual by hand, run:'
// Review I-1 (new copy, for the owner's sign-off): a continuation's success
// says what still runs without a card, every kind step 7 lists, and adds the
// manifest warning when a manifest sets the agent's settings.
const STILL_RUNNING_TOAST =
  "Still running without a card: tools set to Skip, tools that never ask, approvals chats already gave and scheduled tasks; the agent's Approvals tab lists the tools."
// `added` is what spec §6.3 B1 adds before the caveat: the created-block text
// and each approval warning's sentence.
const savedFor = (agent: string, warning?: string, added: string[] = []) =>
  `Manual is saved for agent ${agent}. Running chats apply it at their next tool call. ` +
  added.map(sentence => `${sentence} `).join('') +
  STILL_RUNNING_TOAST +
  (warning ? ` ${warning}` : '')
const alreadyFor = (agent: string, warning?: string) =>
  `Manual is saved for agent ${agent}. It was already Manual. Running chats apply it at their next tool call. ${STILL_RUNNING_TOAST}` +
  (warning ? ` ${warning}` : '')
const failedFor = (agent: string, message: string, command: string) =>
  `Manual was not saved for agent ${agent}. ${message}. To set Manual by hand, run: ${command}`
// New copy (review round 1, for the owner's sign-off): a failure after a PUT
// whose answer the switch never read, which may have stored Manual. `sentence`
// is the error, ending in its full stop.
const mayHaveSavedText = (sentence: string) =>
  `Manual may have been saved. Reload to check. ${sentence}`
const mayHaveSavedFor = (agent: string, message: string, command: string) =>
  `Manual may have been saved for agent ${agent}. Reload to check. ${message}. To set Manual by hand, run: ${command}`
// Spec B0 §6.3 and §6.9, verbatim: the older-CRD message, for control-api's
// 422 approval_field_unsupported on the switch's ceiling. It ends its own
// sentence, and no command follows it.
const OLDER_CRD =
  "This cluster's Host schema is older than this Control UI and cannot store: spec.approval.modeCeiling. Nothing was saved. Ask your platform team to apply the current CRDs."
// Spec §6.3 B1: the older-CRD failure adds the hint, in its own sentence.
const OLDER_CRD_WITH_HINT = `${OLDER_CRD} ${OLDER_CRD_HINT_TEXT}`

// ── Helpers ─────────────────────────────────────────────────────────────────

/** The fake as control-api runs since spec §6.8, holding foo with `approval` (none when undefined). */
function tabFake(
  approval: Record<string, unknown> | undefined,
  others: Record<string, HostObject> = {},
  activeFixedModeChannels?: string[],
  failedChannelLists?: string[]
): FakeControlApi {
  return createFakeControlApi({
    hosts: { ...others, foo: seedHost('foo', approval === undefined ? {} : { approval }) },
    crd: 'current',
    versionRule: true,
    activeFixedModeChannels,
    failedChannelLists,
  })
}

/**
 * The fake on the v0.12.1 CRD, which lacks modeCeiling, with strict field
 * validation not applied (spec §6.3 B1, row B16i): the switch's PUT on foo,
 * which has no approval block, stores `spec.approval: {}`.
 */
function strictlessTabFake(): FakeControlApi {
  return createFakeControlApi({
    hosts: { foo: seedHost('foo', {}) },
    crd: 'v0.12.1',
    versionRule: true,
    ignoresStrictFieldValidation: true,
  })
}

type Wire = HostObject & { _source?: unknown }

/** A recorded Host (test/fixtures/wire), stored as agent `foo`. */
function fooFrom(name: string): HostObject {
  const { _source, ...host } = JSON.parse(
    readFileSync(resolve(__dirname, `../../test/fixtures/wire/${name}.wire.json`), 'utf8')
  ) as Wire
  void _source
  return { ...host, metadata: { ...host.metadata, name: 'foo' } }
}

/** Answers the next GET of `path` with control-api's recorded 500, as it arrives. */
function failNextRead(fake: FakeControlApi, path: string): void {
  const hold = fake.hold({ method: 'GET', path })
  void hold.arrived.then(() => hold.respondWith(DETAIL_500.status, DETAIL_500.body))
}

function text(node: Element | null | undefined): string {
  return (node?.textContent ?? '').replace(/\s+/g, ' ').trim()
}

/** The paragraphs of the switch's result in the tab, in order. */
function resultParagraphs(scope: ParentNode = document): string[] {
  const result = scope.querySelector('.cu-host-approvals-tab__switch-result')
  return Array.from(result?.querySelectorAll('p') ?? []).map(text)
}

/**
 * The switch's polite live region (review finding 1), found by its role inside
 * the switch's own area: the skeleton and the toasts are status regions too.
 */
function switchLiveRegion(): HTMLElement {
  const area = document.querySelector<HTMLElement>('.cu-host-approvals-tab__switch')
  if (!area) throw new Error('the off switch is not rendered')
  return within(area).getByRole('status')
}

/** The kubectl command the failure shows. */
function fallbackShown(): string {
  return text(offSwitchResult()?.querySelector('pre'))
}

/** A read-view row's value, by its label, in `scope`. */
function rowValue(label: string, scope: ParentNode = document): string | null {
  const term = Array.from(scope.querySelectorAll('.cu-host-approvals-tab dt')).find(
    node => node.textContent === label
  )
  const cell = term?.nextElementSibling
  return cell?.querySelector('.cu-host-approvals-tab__value')?.textContent ?? null
}

/** The `spec.approval` a logged PUT sent. */
function sentApproval(entry: FakeLogEntry): unknown {
  return (entry.body as { spec: Record<string, unknown> }).spec.approval
}

/** The version of the Host a logged read answered. */
function versionRead(entry: FakeLogEntry): string | undefined {
  return (entry.response?.body as HostObject).metadata.resourceVersion
}

async function clickAndSettle(): Promise<void> {
  await clickSetToManual()
  await waitFor(() => expect(offSwitchResult()).not.toBeNull())
}

/**
 * Moves the virtual clock to the switch's next timer, inside act, once that
 * timer is the only one and every request sent has arrived: the 8 s timer of
 * a request left unanswered, or a backoff.
 */
async function runNextSwitchTimer(fake: FakeControlApi): Promise<void> {
  await act(async () => {
    await vi.waitFor(() => {
      expect(clock.pending(), 'timers pending').toBe(1)
      expect(
        fake.log.every(entry => entry.arrived),
        'every request arrived'
      ).toBe(true)
    })
    clock.advance(clock.timers()[0].remaining)
  })
}

/**
 * Moves the virtual clock, inside act, through the switch's backoffs until
 * the run for foo ends: for runs whose every request is answered, so the only
 * timer it waits on between attempts is a backoff, never a request's 8 s.
 */
async function runSwitchBackoffs(): Promise<void> {
  for (let backoff = 0; backoff < 40 && isSettingManual('foo'); backoff += 1) {
    await act(async () => {
      await vi.waitFor(() => {
        if (!isSettingManual('foo')) return
        const timers = clock.timers()
        expect(timers.length === 1 && timers[0].delay !== 8_000, 'only a backoff pending').toBe(
          true
        )
      })
      const timers = clock.timers()
      if (isSettingManual('foo') && timers.length === 1) clock.advance(timers[0].remaining)
    })
  }
}

let clock: VirtualClock

describe('HostApprovalsTab — Set to Manual now', () => {
  beforeEach(() => {
    resetApprovalTestState()
    clock = createVirtualClock()
    __setApprovalClockForTests(clock, seededRandom(21))
  })
  afterEach(() => {
    resetApprovalTestState()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('in every state of the tab (spec §6.3, §6.12, C13)', () => {
    it('T16-partner the switch is shown after a failed first load', async () => {
      const fake = tabFake({ modeCeiling: 'auto' })
      failNextRead(fake, FOO_DETAIL)
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await waitFor(() => expect(tabLoadBanner()).not.toBeNull())

      expect(perToolSection(), 'no per-tool section (T16)').toBeNull()
      const button = screen.getByRole('button', { name: SET_MANUAL })
      expect(button).toBeEnabled()
      expect(button).not.toHaveAttribute('aria-disabled')
      expect(screen.getByText(APPROVALS_OFF_NOTE), 'the static line').toBeInTheDocument()

      // It needs no loaded data: its own read, then one PUT.
      await clickAndSettle()
      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [true, 200],
      ])
      expect(fake.stored('foo').spec.approval).toEqual({ modeCeiling: 'manual' })
      expect(resultParagraphs()).toEqual([manualMessage({ already: false, skip: NO_SKIP })])

      // The notice loads the tab again; this time the read answers, and the result stays.
      await waitFor(() => expect(rowValue('Highest mode')).toBe('Manual'))
      expect(tabLoadBanner(), 'the banner after the load answered').toBeNull()
      expect(setToManualButton(), 'the same switch').toBe(button)
      expect(resultParagraphs()).toEqual([manualMessage({ already: false, skip: NO_SKIP })])
      expect(unanswered(fake)).toEqual([])
      tab.unmount()
    })

    it('the switch is shown while the first load runs, and its result stays when the load lands', async () => {
      const fake = tabFake({ modeCeiling: 'auto' })
      const first = fake.hold({ method: 'GET', path: FOO_DETAIL })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await act(async () => {
        await first.arrived
      })
      expect(screen.getByRole('status', { name: 'Loading approval settings' })).toBeInTheDocument()
      const button = screen.getByRole('button', { name: SET_MANUAL })

      await clickAndSettle()
      expect(resultParagraphs()).toEqual([manualMessage({ already: false, skip: NO_SKIP })])
      expect(fake.stored('foo').spec.approval).toEqual({ modeCeiling: 'manual' })

      // The notice's load shows the stored ceiling; the first load, which took
      // the Host before the switch wrote, lands after it and changes nothing.
      await waitFor(() => expect(rowValue('Highest mode')).toBe('Manual'))
      await act(async () => {
        first.deliverNow()
      })
      await settle()
      expect(rowValue('Highest mode')).toBe('Manual')
      expect(setToManualButton(), 'the same switch').toBe(button)
      expect(resultParagraphs()).toEqual([manualMessage({ already: false, skip: NO_SKIP })])
      expect(unanswered(fake)).toEqual([])
      tab.unmount()
    })

    it('shows the static line and the How to change these link beside the switch (Ruling 43(c))', async () => {
      const fake = tabFake({ modeCeiling: 'auto' })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()

      expect(screen.getByText(APPROVALS_OFF_NOTE)).toBeInTheDocument()
      const link = screen.getByRole('link', { name: 'How to change these' })
      expect(link).toHaveAttribute('href', `${HOW_TO}#approval-modes`)
      expect(link).toHaveAttribute('target', '_blank')
      expect(setToManualButton()).toHaveTextContent(SET_MANUAL)
      tab.unmount()
    })
  })

  describe('the decision is the switch’s own (R4, C6)', () => {
    it('T4 page data says Manual, the Host says Auto: it writes, and lists what its own read holds', async () => {
      const fake = tabFake({ modeCeiling: 'manual' })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      expect(rowValue('Highest mode'), 'what the page shows').toBe('Manual')
      const button = setToManualButton()
      expect(button, 'never disabled from the page').toBeEnabled()
      expect(button).not.toHaveAttribute('aria-disabled')
      expect(button).toHaveTextContent(SET_MANUAL)

      // Another admin raises the ceiling and sets a tool to Skip. No notice
      // reaches this tab: it still shows Manual and no Skip.
      fake.writeExternal('foo', spec => {
        spec.approval = { modeCeiling: 'auto', tools: { http_request: false } }
      })
      await clickAndSettle()

      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [true, 200],
      ])
      expect(sentApproval(writes(fake)[0])).toEqual({
        modeCeiling: 'manual',
        tools: { http_request: false },
      })
      expect(fake.stored('foo').spec.approval).toEqual({
        modeCeiling: 'manual',
        tools: { http_request: false },
      })
      expect(resultParagraphs(), 'saved, with the Skip tool of its own read').toEqual([
        manualMessage({ already: false, skip: 'http_request' }),
      ])
      expect(unanswered(fake)).toEqual([])
      tab.unmount()
    })

    it('T20 Set to Manual now opens no dialog and sends one PUT on an auto Host', async () => {
      const fake = tabFake({ modeCeiling: 'auto', tools: { json_transform: true } })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const notices = vi.fn()
      subscribeHostChanged('foo', notices)
      // The load the notice starts waits, so what the switch's answer seeds shows.
      const reload = fake.hold({ method: 'GET', path: FOO_DETAIL })
      const loadsBefore = reads(fake, FOO_DETAIL).length
      const button = setToManualButton()

      // Two presses in one tick: the second is ignored (spec §6.3 step 1).
      await act(async () => {
        fireEvent.click(button)
        fireEvent.click(button)
      })
      expect(screen.queryByRole('dialog'), 'no dialog').toBeNull()
      expect(screen.queryByRole('alertdialog'), 'no confirmation').toBeNull()
      await waitFor(() => expect(offSwitchResult()).not.toBeNull())
      // A bounded wait for that load: without a notice it fails here, rather
      // than in an act scope that never ends and stalls the tests after it.
      await waitFor(() =>
        expect(
          reads(fake, FOO_DETAIL)
            .slice(loadsBefore)
            .map(entry => entry.arrived)
        ).toEqual([true])
      )

      expect(reads(fake), "the switch's one read").toHaveLength(1)
      expect(writes(fake), 'one PUT').toHaveLength(1)
      expect(writes(fake)[0].versionSent, "its read's version").toBe(versionRead(reads(fake)[0]))
      expect(sentApproval(writes(fake)[0])).toEqual({
        modeCeiling: 'manual',
        tools: { json_transform: true },
      })
      expect(fake.stored('foo').spec.approval).toEqual({
        modeCeiling: 'manual',
        tools: { json_transform: true },
      })
      // Spec §6.5: the answer seeds the ceiling while the load is out, and the
      // settled switch tells every Approvals tab of foo to load again.
      expect(rowValue('Highest mode'), 'the seeded ceiling').toBe('Manual')
      expect(notices, 'the Host-changed notice').toHaveBeenCalledTimes(1)
      expect(tab.toasts(), 'no toast: the tab shows the outcome').toEqual([])
      expect(setToManualButton()).toHaveTextContent(SET_MANUAL)

      await act(async () => {
        reload.deliverNow()
      })
      await settle()
      expect(rowValue('Highest mode')).toBe('Manual')
      expect(notices).toHaveBeenCalledTimes(1)
      expect(unanswered(fake)).toEqual([])
      tab.unmount()
    })
  })

  describe('the per-tool section (spec §6.3 step 8)', () => {
    it('closes nothing: an open per-tool draft stays through the switch and the load after it', async () => {
      const fake = tabFake({ modeCeiling: 'auto', tools: { json_transform: true } })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      const driver = await approvalSettingsDriver()
      await driver.edit()
      await driver.editTool('system_info', 'required')
      const loadsBefore = reads(fake, FOO_DETAIL).length

      await clickAndSettle()
      // The notice's load lands while the section is still being edited.
      await waitFor(() =>
        expect(
          reads(fake, FOO_DETAIL)
            .slice(loadsBefore)
            .some(entry => entry.delivered)
        ).toBe(true)
      )
      await waitFor(() => expect(rowValue('Highest mode')).toBe('Manual'))
      await settle()

      expect(overrides(driver.readView()), 'the draft').toEqual({
        json_transform: 'Required',
        system_info: 'Required',
      })
      const section = perToolSection() as HTMLElement
      expect(within(section).getByRole('button', { name: 'Save' }), 'still dirty').toBeEnabled()
      expect(writes(fake), "the switch's PUT only").toHaveLength(1)
      expect(fake.stored('foo').spec.approval).toEqual({
        modeCeiling: 'manual',
        tools: { json_transform: true },
      })
      tab.unmount()
    })
  })

  describe('the message (spec §6.3 step 7)', () => {
    it('the success message lists Skip overrides, never-ask tools and the survival rules verbatim', async () => {
      const fake = tabFake({
        modeCeiling: 'auto',
        tools: { http_request: false, shell_exec: true, custom_lookup: false },
      })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      await clickAndSettle()

      expect(resultParagraphs()).toEqual([
        manualMessage({ already: false, skip: 'custom_lookup, http_request' }),
      ])
      // Linked: the Skip tools to the per-tool section, what keeps running to
      // the how-to's kill-switch section.
      const result = offSwitchResult() as HTMLElement
      expect(within(result).getByRole('link', { name: 'tools set to Skip' })).toHaveAttribute(
        'href',
        `#${PER_TOOL_ANCHOR}`
      )
      expect(document.getElementById(PER_TOOL_ANCHOR)).toContainElement(perToolSection())
      expect(
        within(result).getByRole('link', { name: 'Still running without a card' })
      ).toHaveAttribute('href', `${HOW_TO}#kill-switch`)
      tab.unmount()
    })

    it('announces the message from a live region there before the press, with the disclosure and the manifest warning outside it (finding 1)', async () => {
      const fake = createFakeControlApi({
        hosts: { foo: fooFrom('host-kubectl-applied') },
        crd: 'current',
        versionRule: true,
      })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      // Mounted before any run, and empty: a polite region inserted with its
      // text already in it is not reliably announced.
      const live = switchLiveRegion()
      expect(live).toHaveAttribute('aria-live', 'polite')
      expect(live).toBeEmptyDOMElement()

      await clickAndSettle()
      expect(switchLiveRegion(), 'the same region gains the message').toBe(live)
      expect(text(live)).toBe(manualMessage({ already: false, skip: NO_SKIP }))
      // Only the message: opening the disclosure re-reads nothing.
      const result = offSwitchResult() as HTMLElement
      const details = within(result)
        .getByText(/^Tools that never ask \(/)
        .closest('details') as HTMLElement
      const warning = within(result).getByText(
        manifestWarning('Highest mode: Allow all; Policy: Any channel user')
      )
      expect(result).toContainElement(details)
      expect(result).toContainElement(warning)
      expect(live).not.toContainElement(details)
      expect(live).not.toContainElement(warning)
      tab.unmount()
    })

    it('lists the tools that never ask in a disclosure below the message: its count, closed, then every tool with its conditions (Ruling 48(b))', async () => {
      const fake = tabFake({ modeCeiling: 'auto' })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      await clickAndSettle()

      // The producer fixture's list (spec §6.11), as in the read view (Ruling 44(d)).
      const neverAsk = neverAskTools()
      const result = offSwitchResult() as HTMLElement
      const summary = within(result).getByText(`Tools that never ask (${neverAsk.length})`)
      const details = summary.closest('details') as HTMLDetailsElement
      expect(result, 'the disclosure is part of the result').toContainElement(details)
      expect(resultParagraphs()[0], 'the message points at it').toContain(
        'tools that never ask (listed below)'
      )

      // Closed by default: no tool shows.
      expect(details.open).toBe(false)
      const items = Array.from(details.querySelectorAll('li'))
      expect(items, 'one row per tool').toHaveLength(neverAsk.length)
      for (const item of items) expect(item).not.toBeVisible()

      // Opened, it shows every tool, each with its conditions.
      fireEvent.click(summary)
      expect(details.open).toBe(true)
      for (const item of items) expect(item).toBeVisible()
      expect(items.map(item => item.querySelector('code')?.textContent)).toEqual(
        neverAsk.map(tool => tool.name)
      )
      expect(items.map(item => item.textContent)).toEqual(
        neverAsk.map(tool => `${tool.name}${tool.conditions ?? ''}`)
      )
      expect(
        neverAsk.filter(tool => tool.conditions).length,
        'tools whose rows carry conditions'
      ).toBeGreaterThan(0)
      tab.unmount()
    })

    it('Tab, created block (B16, D6): on an agent with no approval settings the switch creates them and says so, then step 7', async () => {
      const fake = tabFake(undefined)
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      await clickAndSettle()

      expect(writes(fake).map(entry => [entry.applied, sentApproval(entry)])).toEqual([
        [true, { modeCeiling: 'manual' }],
      ])
      expect(fake.stored('foo').spec.approval).toEqual({ modeCeiling: 'manual' })
      expect(resultParagraphs()).toEqual([createdBlockMessage(NO_SKIP)])
      expect(offSwitchResult()?.querySelector('pre'), 'no command').toBeNull()
      expect(tab.toasts(), 'no toast: the tab shows the outcome').toEqual([])
      tab.unmount()
    })

    it('an agent with its own settings but no ceiling, even an empty block, gets Manual written (#1828 M1)', async () => {
      // `{}` is a block of the agent's own (Review Focus 1): mcp-host reads no
      // cluster default for it, and runs Telegram, Slack and Teams at allow_all.
      const fake = tabFake({})
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      await clickAndSettle()

      expect(resultParagraphs()).toEqual([manualMessage({ already: false, skip: NO_SKIP })])
      expect(resultParagraphs()[0]).not.toContain('cluster default')
      expect(writes(fake).map(entry => entry.applied)).toEqual([true])
      expect(fake.stored('foo').spec.approval).toEqual({ modeCeiling: 'manual' })
      tab.unmount()
    })

    it("Tab D11: shows the page's sentence for approval_ceiling_lowered, never control-api's message (#1828 M2)", async () => {
      const fake = tabFake({ modeCeiling: 'auto' }, {}, ['foo'])
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      await clickAndSettle()

      expect(
        writes(fake).map(entry => entry.response?.status),
        'exactly one switch write'
      ).toEqual([200])
      const [put] = writes(fake)
      const answered = controlApiWarnings(put)
      expect(answered, "control-api's own message, which names a spec path").toHaveLength(1)
      expect(resultParagraphs()).toEqual([
        manualMessage({ already: false, skip: NO_SKIP }),
        APPROVAL_LOWERED_SENTENCE,
      ])
      // In the live region, so it is announced with the message.
      expect(text(switchLiveRegion())).toContain(APPROVAL_LOWERED_SENTENCE)
      expect(text(offSwitchResult())).not.toContain(answered[0])
      expect(text(offSwitchResult())).not.toContain('spec.approval')
      expect(tab.toasts(), 'no toast: the tab shows the outcome').toEqual([])
      tab.unmount()
    })

    it("Tab D11: shows the page's sentence for approval_channels_unchecked, never control-api's message (#1666 pre-merge F1)", async () => {
      const fake = tabFake({ modeCeiling: 'auto' }, {}, ['foo'], ['foo'])
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      await clickAndSettle()

      expect(
        writes(fake).map(entry => entry.response?.status),
        'exactly one switch write'
      ).toEqual([200])
      const [put] = writes(fake)
      const answered = controlApiWarnings(put)
      expect(answered, "control-api's own message, which names a spec path").toHaveLength(1)
      expect(resultParagraphs()).toEqual([
        manualMessage({ already: false, skip: NO_SKIP }),
        APPROVAL_UNCHECKED_SENTENCE,
      ])
      expect(text(switchLiveRegion())).toContain(APPROVAL_UNCHECKED_SENTENCE)
      expect(text(offSwitchResult())).not.toContain(answered[0])
      expect(text(offSwitchResult())).not.toContain('spec.approval')
      expect(fake.stored('foo').spec.approval).toEqual({ modeCeiling: 'manual' })
      expect(tab.toasts(), 'no toast: the tab shows the outcome').toEqual([])
      tab.unmount()
    })

    it('shows no warning when control-api answers none: no active channel, and its list works', async () => {
      const fake = tabFake({ modeCeiling: 'auto' })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      await clickAndSettle()

      // The switch wrote, and its answer carried no warning.
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([200])
      expect(writes(fake)[0].response?.body).not.toHaveProperty('warnings')
      expect(resultParagraphs()).toEqual([manualMessage({ already: false, skip: NO_SKIP })])
      expect(text(switchLiveRegion())).not.toContain('approval cards again')
      tab.unmount()
    })

    it('already Manual on a Host with its own settings says so, with its Skip overrides', async () => {
      const fake = tabFake({ modeCeiling: 'manual', tools: { shell_exec: false } })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      await clickAndSettle()

      expect(resultParagraphs()).toEqual([manualMessage({ already: true, skip: 'shell_exec' })])
      expect(reads(fake), "the switch's own read").toHaveLength(1)
      expect(writes(fake), 'nothing written').toEqual([])
      tab.unmount()
    })

    it('Review Focus 3: lists a stored off-pattern Skip key as still running', async () => {
      // Keys the editor would not accept, written with kubectl.
      const fake = tabFake({
        modeCeiling: 'auto',
        tools: { Bash: false, 'my-server__tool': false, json_transform: true },
      })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      await clickAndSettle()

      expect(resultParagraphs()).toEqual([
        manualMessage({ already: false, skip: 'Bash, my-server__tool' }),
      ])
      expect(fake.stored('foo').spec.approval).toEqual({
        modeCeiling: 'manual',
        tools: { Bash: false, 'my-server__tool': false, json_transform: true },
      })
      tab.unmount()
    })

    it.each([
      [
        'host-kubectl-applied',
        manifestWarning('Highest mode: Allow all; Policy: Any channel user'),
      ],
      ['host-server-side-applied', MANIFEST_WARNING_NO_VALUES],
    ])(
      'T28 on %s the message adds that the next deploy puts the manifest back',
      async (fixture, warning) => {
        const fake = createFakeControlApi({
          hosts: { foo: fooFrom(fixture) },
          crd: 'current',
          versionRule: true,
        })
        const tab = renderApprovalsTab({ fake, host: 'foo' })
        await approvalSettingsDriver()
        await clickAndSettle()

        expect(
          writes(fake).map(entry => entry.applied),
          'the switch wrote'
        ).toEqual([true])
        expect(resultParagraphs()).toEqual([
          manualMessage({ already: false, skip: NO_SKIP }),
          warning,
        ])
        tab.unmount()
      }
    )

    it("security m-4: the warning comes from the switch's own read when the answer shows no Apply ownership", async () => {
      // The apiserver moves a field's ownership to the manager whose Update
      // changed it, so control-api's replace can take `f:approval` from the
      // Apply entry. The answer here is the recorded Control UI-edited Host
      // (its managedFields hold Update entries only), at Manual.
      const fake = createFakeControlApi({
        hosts: { foo: fooFrom('host-server-side-applied') },
        crd: 'current',
        versionRule: true,
      })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const put = fake.hold({ method: 'PUT', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await put.arrived
      })
      const edited = fooFrom('host-control-ui-edited')
      await act(async () => {
        put.respondWith(200, {
          ...edited,
          spec: {
            ...edited.spec,
            approval: {
              ...(edited.spec.approval as Record<string, unknown>),
              modeCeiling: 'manual',
            },
          },
        })
      })
      await waitFor(() => expect(offSwitchResult()).not.toBeNull())

      expect(resultParagraphs()).toEqual([
        manualMessage({ already: false, skip: NO_SKIP }),
        MANIFEST_WARNING_NO_VALUES,
      ])
      tab.unmount()
    })

    it('T28 partner: a Host edited through the Control UI gets no manifest warning', async () => {
      const fake = createFakeControlApi({
        hosts: { foo: fooFrom('host-control-ui-edited') },
        crd: 'current',
        versionRule: true,
      })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      await clickAndSettle()

      expect(
        writes(fake).map(entry => entry.applied),
        'the switch wrote'
      ).toEqual([true])
      expect(resultParagraphs()).toEqual([manualMessage({ already: false, skip: NO_SKIP })])
      tab.unmount()
    })
  })

  describe('failure (spec §6.3 step 6)', () => {
    it.each([
      ['403', PUT_403, clientMessage(PUT_403)],
      [
        '422',
        PUT_422,
        // The protocol's step-6 text: each `field: message` of the 422.
        'spec.model.provider: spec.model.provider is required when spec.model.name is set',
      ],
    ])(
      'a failure shows the kubectl fallback and a root toast (%s on the PUT)',
      async (_status, answer, message) => {
        const fake = tabFake({ modeCeiling: 'auto' })
        const tab = renderApprovalsTab({ fake, host: 'foo' })
        await approvalSettingsDriver()
        const notices = vi.fn()
        subscribeHostChanged('foo', notices)
        const put = fake.hold({ method: 'PUT', path: FOO })
        await clickSetToManual()
        await act(async () => {
          await put.arrived
        })
        await act(async () => {
          put.respondWith(answer.status, answer.body)
        })
        await waitFor(() => expect(offSwitchResult()).not.toBeNull())

        expect(offSwitchResult()).toHaveAttribute('role', 'alert')
        expect(resultParagraphs()).toEqual([failedText(message), FALLBACK_INTRO])
        expect(fallbackShown()).toBe(fallback('mcp-host', 'foo'))
        expect(tab.toasts('error'), 'the root toast').toEqual([failedText(message)])
        expect(notices, 'the Host-changed notice').toHaveBeenCalledTimes(1)
        expect(fake.stored('foo').spec.approval, 'nothing stored').toEqual({ modeCeiling: 'auto' })
        expect(setToManualButton(), 'it can be pressed again').toHaveTextContent(SET_MANUAL)
        expect(unanswered(fake)).toEqual([])
        tab.unmount()
      }
    )

    it('Tab, older CRD: the failure shows its message, then the hint, and no kubectl command, in the tab and in its root toast', async () => {
      // The v0.12.1 CRD lacks modeCeiling: control-api refuses the switch's
      // write with 422 approval_field_unsupported (spec B0 §6.3), and the
      // how-to's command would store nothing either. Its partner, an ordinary
      // failure that shows the command, is the 403 case above.
      const fake = createFakeControlApi({
        hosts: { foo: seedHost('foo', { approval: { modeCeiling: 'auto' } }) },
        crd: 'v0.12.1',
        versionRule: true,
      })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      await clickAndSettle()

      const failed = `Manual was not saved. ${OLDER_CRD_WITH_HINT}`
      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [false, 422],
      ])
      expect(offSwitchResult()).toHaveAttribute('role', 'alert')
      expect(resultParagraphs()).toEqual([failed])
      expect(text(offSwitchResult())).toBe(failed)
      expect(offSwitchResult()?.querySelector('pre'), 'no command').toBeNull()
      expect(text(offSwitchResult())).not.toContain(FALLBACK_INTRO)
      expect(tab.toasts('error'), 'the root toast').toEqual([failed])
      expect(tab.toasts('error').join(' ')).not.toContain('kubectl')
      expect(fake.stored('foo').spec.approval, 'nothing stored').toEqual({ modeCeiling: 'auto' })
      expect(setToManualButton(), 'it can be pressed again').toHaveTextContent(SET_MANUAL)
      tab.unmount()
    })

    it('Tab, no-block failure: a budget-out failure on an agent with no approval settings shows the merge patch that adds them', async () => {
      // Every switch PUT meets a 409: the version moves just before it
      // applies, as an HCC status write does (spec E6), until the 20 s budget
      // runs out. Its partner, the JSON patch on an agent with settings, is
      // the 403 case above.
      const fake: FakeControlApi = createFakeControlApi({
        hosts: { foo: seedHost('foo', {}) },
        crd: 'current',
        versionRule: true,
        schedule: async (point, entry) => {
          if (point === 'apply' && entry.kind === 'write') fake.bumpVersion('foo', 'status')
        },
      })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      await clickSetToManual()
      await runSwitchBackoffs()
      await waitFor(() => expect(offSwitchResult()).not.toBeNull())

      const puts = writes(fake)
      expect(puts.length, 'the run retried').toBeGreaterThan(1)
      expect(new Set(puts.map(entry => entry.response?.status))).toEqual(new Set([409]))
      expect(clock.now(), 'the 20 s budget ran out').toBeGreaterThanOrEqual(20_000)
      expect(offSwitchResult()).toHaveAttribute('role', 'alert')
      // Spec §6.3 B1: under the merge patch, its caveat line.
      expect(resultParagraphs()).toEqual([
        expect.stringMatching(/^Manual was not saved\. /),
        FALLBACK_INTRO,
        MERGE_PATCH_CAVEAT,
      ])
      expect(fallbackShown()).toBe(noBlockFallback('mcp-host', 'foo'))
      expect(fake.stored('foo').spec, 'nothing stored').not.toHaveProperty('approval')
      tab.unmount()
    })

    it('a failed removal of the empty block the switch left shows the empty-settings message, then the removal command between its intro and the reload line', async () => {
      // The switch's PUT stores {} and the check's removal is answered with
      // control-api's 403. The merge patch's partner is the test above.
      const fake = strictlessTabFake()
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const removal = fake.hold({ method: 'PUT', path: FOO, nth: 2 })
      await clickSetToManual()
      await act(async () => {
        await removal.arrived
      })
      await act(async () => {
        removal.respondWith(PUT_403.status, PUT_403.body)
      })
      await waitFor(() => expect(offSwitchResult()).not.toBeNull())

      const failed = `Manual was not saved. ${sentence(emptySettingsMessage(clientMessage(PUT_403)))}`
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([200, 403])
      expect(offSwitchResult()).toHaveAttribute('role', 'alert')
      expect(resultParagraphs()).toEqual([failed, REMOVE_BLOCK_INTRO, REMOVE_BLOCK_RELOAD_LINE])
      expect(fallbackShown()).toBe(removeBlockFallback('mcp-host', 'foo'))
      expect(text(offSwitchResult())).not.toContain(FALLBACK_INTRO)
      expect(tab.toasts('error'), 'the root toast').toEqual([failed])
      expect(fake.stored('foo').spec.approval, 'the empty block is still stored').toEqual({})
      expect(setToManualButton(), 'it can be pressed again').toHaveTextContent(SET_MANUAL)
      tab.unmount()
    })

    it('the in-flight failure (B1g, D5w): its message is the whole failure text, with the command; its toasts drop the lead and keep the command', () => {
      // The outcome a run gets when its budget ends while it waits for a raise
      // of this page (lib test "wait timeout"). The card that sends such a
      // raise lands in a later task, so the tab is shown that outcome.
      const failed: FailedOffSwitch = {
        kind: 'failed',
        message: IN_FLIGHT_RAISE_MESSAGE,
        fallback: fallback('mcp-host', 'foo'),
        mayHaveSaved: false,
      }
      const view = render(<OffSwitch host="foo" result={failed} onSetManual={() => {}} />)

      expect(offSwitchResult()).toHaveAttribute('role', 'alert')
      expect(resultParagraphs()).toEqual([IN_FLIGHT_RAISE_MESSAGE, FALLBACK_INTRO])
      expect(fallbackShown()).toBe(fallback('mcp-host', 'foo'))
      expect(text(offSwitchResult())).not.toContain('Manual was not saved')
      // In the tab that ran it, the failure's toast is the same text.
      expect(offSwitchFailedToast(failed)).toEqual({
        message: IN_FLIGHT_RAISE_MESSAGE,
        options: { tone: 'error', durationMs: 8_000 },
      })
      // After the tab was left: the agent, the message and the command.
      expect(offSwitchContinuationToast('foo', failed, null)).toEqual({
        message: `For agent foo: ${IN_FLIGHT_RAISE_MESSAGE} ${FALLBACK_INTRO} ${fallback('mcp-host', 'foo')}`,
        options: { tone: 'error', durationMs: 30_000 },
      })
      view.unmount()
    })

    it("the fallback names the namespace the tab loaded when the switch's read failed", async () => {
      const host = seedHost('foo', { approval: { modeCeiling: 'auto' } })
      host.metadata.namespace = 'tenant-a'
      const fake = createFakeControlApi({ hosts: { foo: host }, crd: 'current', versionRule: true })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const read = fake.hold({ method: 'GET', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await read.arrived
      })
      // Ruling 35: a 4xx on the switch's read ends the run. control-api's 403
      // envelope, recorded on a PUT.
      await act(async () => {
        read.respondWith(PUT_403.status, PUT_403.body)
      })
      await waitFor(() => expect(offSwitchResult()).not.toBeNull())

      // The message the real client gives the same read.
      const oracle = fake.hold({ method: 'GET', path: FOO })
      const message = getHost('foo', { signal: new AbortController().signal }).then(
        () => 'no error',
        (error: unknown) => (error as Error).message
      )
      await act(async () => {
        await oracle.arrived
      })
      oracle.respondWith(PUT_403.status, PUT_403.body)
      expect(await message).not.toBe('no error')

      expect(fallbackShown()).toBe(fallback('tenant-a', 'foo'))
      expect(resultParagraphs()).toEqual([failedText(await message), FALLBACK_INTRO])
      expect(writes(fake), 'no PUT').toEqual([])
      tab.unmount()
    })

    it('a run that throws shows its error as a failure, with the fallback and a root toast', async () => {
      const fake = tabFake({ modeCeiling: 'auto' })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      // A message that ends its own sentence gets no second full stop.
      const failure = new Error('The clock failed.')
      __setApprovalClockForTests(
        {
          ...clock,
          setTimeout: () => {
            throw failure
          },
        },
        seededRandom(21)
      )
      const reported = vi.spyOn(console, 'warn').mockImplementation(() => {})
      await clickAndSettle()

      // The tab cannot tell how far a run that threw got, so it never says
      // Manual was not saved: here it threw before its first request.
      expect(resultParagraphs()).toEqual([mayHaveSavedText('The clock failed.'), FALLBACK_INTRO])
      expect(fallbackShown()).toBe(fallback('mcp-host', 'foo'))
      expect(tab.toasts('error')).toEqual([mayHaveSavedText('The clock failed.')])
      expect(reported).toHaveBeenCalledWith(expect.stringContaining('Set to Manual now'), failure)
      expect(setToManualButton(), 'the run ended').toHaveTextContent(SET_MANUAL)
      expect(writes(fake)).toEqual([])
      tab.unmount()
    })
  })

  describe('failure after a PUT that may have stored Manual', () => {
    it('says Manual may have been saved when its PUT got no answer and every later read timed out until the 20 s budget ran out', async () => {
      // Every read of the switch after its first arrives and is never answered.
      let switchReads = 0
      const fake = createFakeControlApi({
        hosts: { foo: seedHost('foo', { approval: { modeCeiling: 'auto' } }) },
        crd: 'current',
        versionRule: true,
        schedule: (point, entry) => {
          if (point !== 'delivery' || entry.kind !== 'read' || entry.path !== FOO) {
            return Promise.resolve()
          }
          switchReads += 1
          return switchReads > 1 ? new Promise<void>(() => {}) : Promise.resolve()
        },
      })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const put = fake.hold({ method: 'PUT', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await put.arrived
      })
      // control-api applies the write; its answer never comes.
      put.hang()
      put.applyNow()
      await waitFor(() => expect(writes(fake)[0].applied).toBe(true))
      for (let timer = 0; timer < 12 && offSwitchResult() === null; timer += 1) {
        await runNextSwitchTimer(fake)
      }
      await waitFor(() => expect(offSwitchResult()).not.toBeNull())

      expect(clock.now(), 'the 20 s budget ran out').toBeGreaterThanOrEqual(20_000)
      expect(offSwitchResult()).toHaveAttribute('role', 'alert')
      expect(resultParagraphs()).toEqual([
        mayHaveSavedText(REQUEST_TIMED_OUT_MESSAGE),
        FALLBACK_INTRO,
      ])
      expect(fallbackShown()).toBe(fallback('mcp-host', 'foo'))
      expect(tab.toasts('error'), 'the root toast').toEqual([
        mayHaveSavedText(REQUEST_TIMED_OUT_MESSAGE),
      ])
      // What the message allows for: the PUT stored Manual.
      expect(fake.stored('foo').spec.approval).toEqual({ modeCeiling: 'manual' })
      expect(writes(fake).map(entry => [entry.applied, entry.delivered])).toEqual([[true, false]])
      expect(
        reads(fake)
          .slice(1)
          .map(entry => [entry.arrived, entry.delivered]),
        'the reads after the PUT'
      ).toEqual([
        [true, false],
        [true, false],
      ])
      tab.unmount()
    })

    it.each([
      [
        'got no answer',
        'hang',
        (message: string) => mayHaveSavedText(`${message}.`),
        { modeCeiling: 'manual' },
      ],
      [
        'met a 409, which stores nothing',
        'conflict',
        (message: string) => failedText(message),
        { modeCeiling: 'auto' },
      ],
    ] as const)(
      'a 403 on the next PUT after a PUT that %s',
      async (_case, first, expected, storedAfterwards) => {
        const fake = tabFake({ modeCeiling: 'auto' })
        const tab = renderApprovalsTab({ fake, host: 'foo' })
        await approvalSettingsDriver()
        const firstPut = fake.hold({ method: 'PUT', path: FOO })
        const secondPut = fake.hold({ method: 'PUT', path: FOO, nth: 2 })
        await clickSetToManual()
        await act(async () => {
          await firstPut.arrived
        })
        if (first === 'hang') {
          // Not applied yet, and never answered: its 8 s timer ends it.
          firstPut.hang()
          await runNextSwitchTimer(fake)
        } else {
          // An HCC status write moves the version before the PUT applies.
          fake.bumpVersion('foo', 'status')
          await act(async () => {
            firstPut.deliverNow()
          })
        }
        // The backoff, then a fresh read that answers, then the second PUT.
        await runNextSwitchTimer(fake)
        await act(async () => {
          await secondPut.arrived
        })
        await act(async () => {
          secondPut.respondWith(PUT_403.status, PUT_403.body)
        })
        await waitFor(() => expect(offSwitchResult()).not.toBeNull())

        const text = expected(clientMessage(PUT_403))
        expect(resultParagraphs()).toEqual([text, FALLBACK_INTRO])
        expect(fallbackShown()).toBe(fallback('mcp-host', 'foo'))
        expect(tab.toasts('error'), 'the root toast').toEqual([text])
        expect(
          reads(fake).map(entry => entry.delivered),
          'both reads answered'
        ).toEqual([true, true])
        // The first PUT, if it is still in flight at control-api, applies
        // after the run has ended: its version is still the stored one.
        if (first === 'hang') firstPut.applyNow()
        await waitFor(() => expect(fake.stored('foo').spec.approval).toEqual(storedAfterwards))
        tab.unmount()
      }
    )

    it('after the tab was left, the root toast names the agent, says Manual may have been saved, and carries the fallback for 30 s', async () => {
      const fake = tabFake({ modeCeiling: 'auto' })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const firstPut = fake.hold({ method: 'PUT', path: FOO })
      const secondPut = fake.hold({ method: 'PUT', path: FOO, nth: 2 })
      await clickSetToManual()
      await act(async () => {
        await firstPut.arrived
      })
      // Not applied yet, and never answered: its 8 s timer ends it.
      firstPut.hang()
      await runNextSwitchTimer(fake)
      // The backoff, then a fresh read that answers, then the second PUT.
      await runNextSwitchTimer(fake)
      await act(async () => {
        await secondPut.arrived
      })
      // What the root toast was asked to show, with its options.
      const emitted: Array<[string, unknown]> = []
      const unsubscribe = subscribeRootToast((message, options) => {
        emitted.push([message, options])
      })

      try {
        tab.leave()
        await act(async () => {
          secondPut.respondWith(PUT_403.status, PUT_403.body)
        })
        await waitFor(() => expect(tab.toasts('error')).toHaveLength(1))
        await settle()
      } finally {
        unsubscribe()
      }
      const text = mayHaveSavedFor('foo', clientMessage(PUT_403), fallback('mcp-host', 'foo'))
      expect(tab.toasts('error')).toEqual([text])
      expect(emitted).toEqual([[text, { tone: 'error', durationMs: 30_000 }]])
      // What the toast allows for: control-api still holds the first PUT,
      // and its version is still the stored one.
      firstPut.applyNow()
      await waitFor(() =>
        expect(fake.stored('foo').spec.approval).toEqual({ modeCeiling: 'manual' })
      )
      tab.unmount()
    })
  })

  describe('every tab that shows the agent (R19) and continuations (C18)', () => {
    it('T19 every mounted tab shows Setting Manual… while it runs; only the tab that ran it shows the outcome', async () => {
      const fake = tabFake({ modeCeiling: 'auto' })
      vi.stubGlobal('fetch', fake.fetch)
      setControlUIReadPrincipal('unit-test-admin', 'admin')
      const view = render(
        <ToastProvider>
          <section aria-label="first">
            <HostApprovalsTab host="foo" />
          </section>
          <section aria-label="second">
            <HostApprovalsTab host="foo" />
          </section>
        </ToastProvider>
      )
      const first = screen.getByRole('region', { name: 'first' })
      const second = screen.getByRole('region', { name: 'second' })
      await waitFor(() => expect(rowValue('Highest mode', second)).toBe('Auto'))
      await waitFor(() => expect(rowValue('Highest mode', first)).toBe('Auto'))
      const put = fake.hold({ method: 'PUT', path: FOO })

      await act(async () => {
        fireEvent.click(within(first).getByRole('button', { name: SET_MANUAL }))
      })
      await act(async () => {
        await put.arrived
      })
      for (const tab of [first, second]) {
        expect(within(tab).getByRole('button', { name: SETTING_MANUAL })).toHaveAttribute(
          'aria-disabled',
          'true'
        )
      }
      // A press in the other tab while it runs starts nothing.
      await act(async () => {
        fireEvent.click(within(second).getByRole('button', { name: SETTING_MANUAL }))
      })
      expect(reads(fake), 'one read').toHaveLength(1)
      expect(writes(fake), 'one PUT').toHaveLength(1)

      await act(async () => {
        put.deliverNow()
      })
      await waitFor(() => expect(resultParagraphs(first)).toHaveLength(1))
      expect(resultParagraphs(first)).toEqual([manualMessage({ already: false, skip: NO_SKIP })])
      expect(resultParagraphs(second), 'the tab that did not run it').toEqual([])
      for (const tab of [first, second]) {
        expect(within(tab).getByRole('button', { name: SET_MANUAL })).not.toHaveAttribute(
          'aria-disabled'
        )
        // Both load again on the notice.
        await waitFor(() => expect(rowValue('Highest mode', tab)).toBe('Manual'))
      }
      expect(reads(fake)).toHaveLength(1)
      expect(writes(fake)).toHaveLength(1)
      expect(unanswered(fake)).toEqual([])
      view.unmount()
    })

    it('T19 a remounted tab shows Setting Manual…, and the outcome of the tab that is gone goes to the root toast', async () => {
      const fake = tabFake({ modeCeiling: 'auto' })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const put = fake.hold({ method: 'PUT', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await put.arrived
      })

      // E19: the admin leaves the tab and comes back; the shipped build remounts it.
      tab.remount()
      await approvalSettingsDriver()
      expect(setToManualButton()).toHaveTextContent(SETTING_MANUAL)
      expect(setToManualButton()).toHaveAttribute('aria-disabled', 'true')
      await clickSetToManual()
      expect(reads(fake), 'the press while it runs read nothing').toHaveLength(1)

      await act(async () => {
        put.deliverNow()
      })
      await waitFor(() => expect(tab.toasts('success')).toEqual([savedFor('foo')]))
      expect(offSwitchResult(), 'the new tab did not run it').toBeNull()
      expect(setToManualButton()).toHaveTextContent(SET_MANUAL)
      await waitFor(() => expect(rowValue('Highest mode')).toBe('Manual'))
      expect(writes(fake)).toHaveLength(1)
      expect(unanswered(fake)).toEqual([])
      tab.unmount()
    })

    it('a switch that settles after the tab was left reports in the root toast, naming the agent, for 15 s, and fires the notice (ruling 81)', async () => {
      const fake = tabFake({ modeCeiling: 'auto' })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const put = fake.hold({ method: 'PUT', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await put.arrived
      })
      const notices = vi.fn()
      subscribeHostChanged('foo', notices)
      // What the root toast was asked to show, with its options.
      const emitted: Array<[string, unknown]> = []
      const unsubscribe = subscribeRootToast((message, options) => {
        emitted.push([message, options])
      })

      try {
        tab.leave()
        await act(async () => {
          put.deliverNow()
        })
        await waitFor(() => expect(tab.toasts('success')).toEqual([savedFor('foo')]))
      } finally {
        unsubscribe()
      }
      expect(notices, 'the Host-changed notice').toHaveBeenCalledTimes(1)
      expect(fake.stored('foo').spec.approval).toEqual({ modeCeiling: 'manual' })
      // Ruling 81: it carries step 7's caveat (and any manifest warning), so it
      // stays 15 s, not Toast's 3.5 s default.
      expect(emitted).toEqual([[savedFor('foo'), { tone: 'success', durationMs: 15_000 }]])
      expect(unanswered(fake)).toEqual([])
      tab.unmount()
    })

    it('an Already Manual that settles after the tab was left reports in the root toast, naming the agent, for 15 s (finding 2, ruling 81)', async () => {
      const fake = tabFake({ modeCeiling: 'manual' })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const read = fake.hold({ method: 'GET', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await read.arrived
      })
      const notices = vi.fn()
      subscribeHostChanged('foo', notices)
      const emitted: Array<[string, unknown]> = []
      const unsubscribe = subscribeRootToast((message, options) => {
        emitted.push([message, options])
      })

      try {
        tab.leave()
        await act(async () => {
          read.deliverNow()
        })
        await waitFor(() => expect(tab.toasts('success')).toEqual([alreadyFor('foo')]))
      } finally {
        unsubscribe()
      }
      expect(notices, 'the Host-changed notice').toHaveBeenCalledTimes(1)
      expect(reads(fake), "the switch's one read").toHaveLength(1)
      expect(writes(fake), 'nothing written').toEqual([])
      // Ruling 81: 15 s, as for a switch that wrote.
      expect(emitted).toEqual([[alreadyFor('foo'), { tone: 'success', durationMs: 15_000 }]])
      expect(unanswered(fake)).toEqual([])
      tab.unmount()
    })

    it.each([
      [
        'host-kubectl-applied',
        manifestWarning('Highest mode: Allow all; Policy: Any channel user'),
      ],
      ['host-server-side-applied', MANIFEST_WARNING_NO_VALUES],
    ])(
      'I-1 on %s a switch that settles after the tab was left adds the manifest warning to the root toast',
      async (fixture, warning) => {
        const fake = createFakeControlApi({
          hosts: { foo: fooFrom(fixture) },
          crd: 'current',
          versionRule: true,
        })
        const tab = renderApprovalsTab({ fake, host: 'foo' })
        await approvalSettingsDriver()
        const put = fake.hold({ method: 'PUT', path: FOO })
        await clickSetToManual()
        await act(async () => {
          await put.arrived
        })

        tab.leave()
        await act(async () => {
          put.deliverNow()
        })
        await waitFor(() => expect(tab.toasts('success')).toEqual([savedFor('foo', warning)]))
        expect(
          writes(fake).map(entry => entry.applied),
          'the switch wrote'
        ).toEqual([true])
        expect(unanswered(fake)).toEqual([])
        tab.unmount()
      }
    )

    it("I-1 with security m-4: the root toast takes the manifest warning from the switch's own read when the answer shows no Apply ownership", async () => {
      // As in the in-tab m-4 test: the answer is the recorded Control
      // UI-edited Host (Update entries only), at Manual.
      const fake = createFakeControlApi({
        hosts: { foo: fooFrom('host-server-side-applied') },
        crd: 'current',
        versionRule: true,
      })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const put = fake.hold({ method: 'PUT', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await put.arrived
      })

      tab.leave()
      const edited = fooFrom('host-control-ui-edited')
      await act(async () => {
        put.respondWith(200, {
          ...edited,
          spec: {
            ...edited.spec,
            approval: {
              ...(edited.spec.approval as Record<string, unknown>),
              modeCeiling: 'manual',
            },
          },
        })
      })
      await waitFor(() =>
        expect(tab.toasts('success')).toEqual([savedFor('foo', MANIFEST_WARNING_NO_VALUES)])
      )
      tab.unmount()
    })

    it('I-1 an Already Manual on an agent a manifest sets adds the manifest warning to the root toast', async () => {
      // The ceiling was lowered by hand; the manifest still says Allow all.
      const applied = fooFrom('host-kubectl-applied')
      const fake = createFakeControlApi({
        hosts: {
          foo: {
            ...applied,
            spec: {
              ...applied.spec,
              approval: {
                ...(applied.spec.approval as Record<string, unknown>),
                modeCeiling: 'manual',
              },
            },
          },
        },
        crd: 'current',
        versionRule: true,
      })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const read = fake.hold({ method: 'GET', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await read.arrived
      })

      tab.leave()
      await act(async () => {
        read.deliverNow()
      })
      await waitFor(() =>
        expect(tab.toasts('success')).toEqual([
          alreadyFor('foo', manifestWarning('Highest mode: Allow all; Policy: Any channel user')),
        ])
      )
      expect(writes(fake), 'nothing written').toEqual([])
      tab.unmount()
    })

    it('a throw while it reports its outcome still fires the notice and is reported (finding 4)', async () => {
      const fake = tabFake({ modeCeiling: 'auto' })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const put = fake.hold({ method: 'PUT', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await put.arrived
      })
      const notices = vi.fn()
      subscribeHostChanged('foo', notices)
      const reported = vi.spyOn(console, 'warn').mockImplementation(() => {})
      // A root-toast listener that throws, subscribed after the page's own:
      // the continuation's toast throws out of the step that reports it.
      const failure = new Error('a toast listener failed')
      const unsubscribe = subscribeRootToast(() => {
        throw failure
      })
      try {
        tab.leave()
        await act(async () => {
          put.deliverNow()
        })
        await waitFor(() => expect(notices, 'the Host-changed notice').toHaveBeenCalledTimes(1))
        await waitFor(() =>
          expect(reported, 'the error, reported').toHaveBeenCalledWith(
            expect.stringContaining('Set to Manual now'),
            failure
          )
        )
        // The page's listener came first, so its toast still shows.
        expect(tab.toasts('success')).toEqual([savedFor('foo')])
        expect(fake.stored('foo').spec.approval).toEqual({ modeCeiling: 'manual' })
      } finally {
        unsubscribe()
      }
      tab.unmount()
    })

    it("a switch that saves after the tab was left adds the page's sentence for approval_ceiling_lowered to the root toast (#1828 M2, D11)", async () => {
      const fake = tabFake({ modeCeiling: 'auto' }, {}, ['foo'])
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const put = fake.hold({ method: 'PUT', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await put.arrived
      })
      const emitted: Array<[string, unknown]> = []
      const unsubscribe = subscribeRootToast((message, options) => {
        emitted.push([message, options])
      })
      try {
        tab.leave()
        await act(async () => {
          put.deliverNow()
        })
        await waitFor(() => expect(tab.toasts('success')).toHaveLength(1))
      } finally {
        unsubscribe()
      }
      const saved = savedFor('foo', undefined, [APPROVAL_LOWERED_SENTENCE])
      expect(controlApiWarnings(writes(fake)[0]), "control-api's own message").toHaveLength(1)
      expect(saved).not.toContain(controlApiWarnings(writes(fake)[0])[0])
      expect(tab.toasts('success')).toEqual([saved])
      expect(emitted).toEqual([[saved, { tone: 'success', durationMs: 15_000 }]])
      expect(fake.stored('foo').spec.approval).toEqual({ modeCeiling: 'manual' })
      tab.unmount()
    })

    it("a switch that saves after the tab was left adds the page's sentence for approval_channels_unchecked to the root toast (#1666 pre-merge F1, D11)", async () => {
      const fake = tabFake({ modeCeiling: 'auto' }, {}, [], ['foo'])
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const put = fake.hold({ method: 'PUT', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await put.arrived
      })
      const emitted: Array<[string, unknown]> = []
      const unsubscribe = subscribeRootToast((message, options) => {
        emitted.push([message, options])
      })
      try {
        tab.leave()
        await act(async () => {
          put.deliverNow()
        })
        await waitFor(() => expect(tab.toasts('success')).toHaveLength(1))
      } finally {
        unsubscribe()
      }
      const saved = savedFor('foo', undefined, [APPROVAL_UNCHECKED_SENTENCE])
      expect(controlApiWarnings(writes(fake)[0]), "control-api's own message").toHaveLength(1)
      expect(saved).not.toContain(controlApiWarnings(writes(fake)[0])[0])
      expect(tab.toasts('success')).toEqual([saved])
      expect(emitted).toEqual([[saved, { tone: 'success', durationMs: 15_000 }]])
      expect(fake.stored('foo').spec.approval).toEqual({ modeCeiling: 'manual' })
      tab.unmount()
    })

    it('an agent with no approval settings, after the tab was left: the root toast says the switch created them (B16, D6)', async () => {
      const fake = tabFake(undefined)
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const put = fake.hold({ method: 'PUT', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await put.arrived
      })
      const emitted: Array<[string, unknown]> = []
      const unsubscribe = subscribeRootToast((message, options) => {
        emitted.push([message, options])
      })
      try {
        tab.leave()
        await act(async () => {
          put.deliverNow()
        })
        await waitFor(() => expect(tab.toasts('success')).toHaveLength(1))
      } finally {
        unsubscribe()
      }
      const saved = savedFor('foo', undefined, [CREATED_BLOCK_TEXT])
      expect(tab.toasts('success')).toEqual([saved])
      expect(emitted).toEqual([[saved, { tone: 'success', durationMs: 15_000 }]])
      expect(writes(fake).map(entry => [entry.applied, sentApproval(entry)])).toEqual([
        [true, { modeCeiling: 'manual' }],
      ])
      expect(fake.stored('foo').spec.approval).toEqual({ modeCeiling: 'manual' })
      tab.unmount()
    })

    it('a failure after the tab was left goes to the root toast once, naming the agent, with the fallback, for 30 s (minor 5)', async () => {
      const fake = tabFake({ modeCeiling: 'auto' })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const put = fake.hold({ method: 'PUT', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await put.arrived
      })
      // What the root toast was asked to show, with its options.
      const emitted: Array<[string, unknown]> = []
      const unsubscribe = subscribeRootToast((message, options) => {
        emitted.push([message, options])
      })

      try {
        tab.leave()
        await act(async () => {
          put.respondWith(PUT_403.status, PUT_403.body)
        })
        await waitFor(() => expect(tab.toasts('error')).toHaveLength(1))
        await settle()
      } finally {
        unsubscribe()
      }
      const failed = failedFor('foo', clientMessage(PUT_403), fallback('mcp-host', 'foo'))
      expect(tab.toasts('error')).toEqual([failed])
      expect(tab.toasts('success')).toEqual([])
      // Minor 5: it carries the kubectl fallback, so it stays 30 s, not the 8 s
      // of other problems.
      expect(emitted).toEqual([[failed, { tone: 'error', durationMs: 30_000 }]])
      tab.unmount()
    })

    it("after the tab was left, the older-CRD failure's root toast names the agent, carries the hint and no command", async () => {
      // As in the tab: the v0.12.1 CRD lacks modeCeiling, and control-api
      // refuses the switch's write (spec B0 §6.3). Its partner, a continuation
      // that carries the command, is the 403 case above.
      const fake = createFakeControlApi({
        hosts: { foo: seedHost('foo', { approval: { modeCeiling: 'auto' } }) },
        crd: 'v0.12.1',
        versionRule: true,
      })
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const put = fake.hold({ method: 'PUT', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await put.arrived
      })
      const emitted: Array<[string, unknown]> = []
      const unsubscribe = subscribeRootToast((message, options) => {
        emitted.push([message, options])
      })

      try {
        tab.leave()
        await act(async () => {
          put.deliverNow()
        })
        await waitFor(() => expect(tab.toasts('error')).toHaveLength(1))
        await settle()
      } finally {
        unsubscribe()
      }
      const failed = `Manual was not saved for agent foo. ${OLDER_CRD_WITH_HINT}`
      expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
        [false, 422],
      ])
      expect(tab.toasts('error')).toEqual([failed])
      expect(tab.toasts('error').join(' ')).not.toContain('kubectl')
      expect(emitted).toEqual([[failed, { tone: 'error', durationMs: 30_000 }]])
      expect(fake.stored('foo').spec.approval, 'nothing stored').toEqual({ modeCeiling: 'auto' })
      tab.unmount()
    })

    it.each([
      ['the removal command keeps its intro and the reload line', 'remove'],
      ['the merge patch keeps its caveat', 'merge'],
    ] as const)(
      'after the tab was left, the root toast shows each command with its own intro and line: %s',
      async (_name, command) => {
        // remove: the switch's PUT stores {} and the check's removal is
        // answered with control-api's 403. merge: on an agent with no approval
        // settings, the switch's only PUT is answered with it.
        const fake = command === 'remove' ? strictlessTabFake() : tabFake(undefined)
        const tab = renderApprovalsTab({ fake, host: 'foo' })
        await approvalSettingsDriver()
        const put = fake.hold({ method: 'PUT', path: FOO, nth: command === 'remove' ? 2 : 1 })
        await clickSetToManual()
        await act(async () => {
          await put.arrived
        })
        const emitted: Array<[string, unknown]> = []
        const unsubscribe = subscribeRootToast((message, options) => {
          emitted.push([message, options])
        })

        try {
          tab.leave()
          await act(async () => {
            put.respondWith(PUT_403.status, PUT_403.body)
          })
          await waitFor(() => expect(tab.toasts('error')).toHaveLength(1))
          await settle()
        } finally {
          unsubscribe()
        }
        const error = clientMessage(PUT_403)
        const failed =
          command === 'remove'
            ? `Manual was not saved for agent foo. ${sentence(emptySettingsMessage(error))} ${REMOVE_BLOCK_INTRO} ${removeBlockFallback('mcp-host', 'foo')} ${REMOVE_BLOCK_RELOAD_LINE}`
            : `Manual was not saved for agent foo. ${sentence(error)} ${FALLBACK_INTRO} ${noBlockFallback('mcp-host', 'foo')} ${MERGE_PATCH_CAVEAT}`
        expect(tab.toasts('error')).toEqual([failed])
        expect(emitted).toEqual([[failed, { tone: 'error', durationMs: 30_000 }]])
        if (command === 'remove') {
          expect(tab.toasts('error').join(' ')).not.toContain(FALLBACK_INTRO)
        }
        tab.unmount()
      }
    )

    it('a switch that settles after a kept tab moved to another agent goes to the root toast and shows nothing on that agent', async () => {
      const fake = tabFake(
        { modeCeiling: 'auto' },
        { b: seedHost('b', { approval: { modeCeiling: 'auto' } }) }
      )
      const tab = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const put = fake.hold({ method: 'PUT', path: FOO })
      await clickSetToManual()
      await act(async () => {
        await put.arrived
      })

      tab.rerenderKept('b')
      await waitFor(() => expect(reads(fake, B_DETAIL).some(entry => entry.delivered)).toBe(true))
      await waitFor(() => expect(rowValue('Highest mode')).toBe('Auto'))
      expect(setToManualButton(), 'no switch runs for b').toHaveTextContent(SET_MANUAL)

      await act(async () => {
        put.deliverNow()
      })
      await waitFor(() => expect(tab.toasts('success')).toEqual([savedFor('foo')]))
      await settle()
      expect(offSwitchResult(), "nothing of foo's switch on b").toBeNull()
      expect(rowValue('Highest mode'), "b's ceiling").toBe('Auto')
      expect(fake.stored('foo').spec.approval).toEqual({ modeCeiling: 'manual' })
      expect(fake.stored('b').spec.approval).toEqual({ modeCeiling: 'auto' })
      expect(unanswered(fake)).toEqual([])
      tab.unmount()
    })
  })

  describe('a reload (R24)', () => {
    it.each([
      ['control-api applied the PUT', true, 'Manual'],
      ['control-api had not applied the PUT', false, 'Auto'],
    ])(
      'T30 after a reload mid-switch the read view shows the stored ceiling (%s)',
      async (_case, applied, ceiling) => {
        const fake = tabFake({ modeCeiling: 'auto' })
        const tab = renderApprovalsTab({ fake, host: 'foo' })
        await approvalSettingsDriver()
        const put = fake.hold({ method: 'PUT', path: FOO })
        await clickSetToManual()
        await act(async () => {
          await put.arrived
        })
        if (applied) {
          put.applyNow()
          await waitFor(() => expect(writes(fake)[0].applied).toBe(true))
        }

        // E24: the admin reloads. The page and its module state go with the
        // run, whose answer never comes; the new page starts on a new clock.
        tab.unmount()
        resetApprovalTestState()
        __setApprovalClockForTests(createVirtualClock(), seededRandom(22))
        const again = renderApprovalsTab({ fake, host: 'foo' })
        await approvalSettingsDriver()

        expect(rowValue('Highest mode'), 'the stored ceiling').toBe(ceiling)
        expect(setToManualButton(), 'no run in the new page').toHaveTextContent(SET_MANUAL)
        expect(setToManualButton()).not.toHaveAttribute('aria-disabled')
        expect(offSwitchResult()).toBeNull()
        expect(again.toasts()).toEqual([])
        expect(
          writes(fake).map(entry => entry.delivered),
          'the answer reached no page'
        ).toEqual([false])
        again.unmount()
      }
    )
  })
})

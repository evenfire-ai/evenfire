/**
 * The Modes and channels card (spec §6.2 "Read view" and "Edit view", §6.10).
 * The card replaces PR A's "Approval modes" and "Who can run above Manual
 * from a channel" sections. Its read view shows the highest mode with its
 * description, the shell judge, the policy, one Result line per chat type and
 * the channel settings note. Its edit view has the highest-mode and policy
 * radios, the channel switches, the listed people under "Only listed people",
 * live Result lines, and Cancel and Save.
 *
 * Most tests render the tab over the fake control-api (`renderApprovalsTab`):
 * only `fetch` is replaced, so the real `lib/api` client and the display state
 * run (spec A6). The late-answer window of the display state (Task 8) is built
 * with the real display state and given to the card as the tab gives it.
 * Every read is scoped to the card, so a tab without it fails here for that
 * reason. The card's new strings are pinned once as literals; the other tests
 * import them. The edit view's tests assert the form: what is checked and
 * shown, and whether Save is enabled; those of spec rows B19, B22 and S10
 * (U22, U33, D10) also assert what the PUT then sends. The dialog and the
 * save (spec §6.6, §6.9 steps 6–11) are asserted on screen, on the fake's
 * stored Host and on its log: the protocol's own rows are
 * hostApprovalSave.settings.test.ts's, and this file maps each outcome to
 * its message once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { STATUS_CODES } from 'node:http'
import { resolve } from 'node:path'
import {
  BLOCK_CREATED_SAVE_AGAIN_TEXT,
  CLUSTER_DEFAULT_TEXT,
  FIRST_SAVE_DIALOG_TITLE,
  FIRST_SAVE_POLICY_LABEL,
  LOOSENING_CANCEL_LABEL,
  LOOSENING_CONFIRM_LABEL,
  LOOSENING_DIALOG_TITLE,
  RECONFIRM_NOT_SENT_MESSAGE,
  SAVE_REFUSED_TEXT,
  UNSAVED_CHANGES_TEXT,
} from '../../components/HostApprovalSection/constants'
import { storedNowText } from '../../components/HostApprovalSection/outcomeTexts'
import { ModesCard } from '../../components/HostApprovalsTab/ModesCard'
import {
  AFTER_SAVE_COLUMN_LABEL,
  ALLOW_ALL_DESCRIPTION,
  ALREADY_MANUAL_TEXT,
  AUTO_DESCRIPTION,
  BLOCKED_ROW_TEXT,
  CANCEL_LABEL,
  CARD_CONFLICT_MESSAGE,
  CARD_FIRST_SAVE_DESCRIPTION,
  CARD_LOOSENING_DESCRIPTION,
  CHANGED_ELSEWHERE_TEXT,
  CHANNEL_COLUMN_LABEL,
  CHANNEL_SETTINGS_NOTE,
  CHANNEL_SWITCH_NOTE,
  CLUSTER_DEFAULT_NOW_TEXT,
  CLUSTER_DEFAULT_REPLACED_NOTE,
  CLUSTER_DEFAULT_SKIP_TEXT,
  DESKTOP_NOT_SET_DESCRIPTION,
  DETAILS_LABEL,
  EMAIL_APPROVER_NOTE,
  EMAIL_EVERYONE_RAISE_NOTE,
  EMAIL_LISTED_RAISE_NOTE,
  FIXED_CHANNELS_ONLY_LABEL,
  FIXED_CHANNELS_ONLY_NOTE,
  FIXED_CHANNEL_ALLOW_ALL_DESCRIPTION,
  HIGHEST_MODE_LABEL,
  HIGHEST_MODE_LINES,
  HOW_TO_FIND_IDS_LABEL,
  HOW_TO_FIND_IDS_URL,
  INHERITED_POLICY_TEXT,
  INHERITING_BANNER_TEXT,
  JUDGE_NOTE,
  LEFT_ALLOW_ALL_SENTENCE,
  LISTED_ID_HINTS,
  LISTED_ID_REPEAT_ERROR,
  LISTED_ID_SPACES_ERROR,
  LISTED_PEOPLE_HINTS,
  LISTED_PEOPLE_LABEL,
  LOWERED_TO_MANUAL_SENTENCE,
  MANUAL_SAVED_TEXT,
  MAY_RUN_ABOVE_MANUAL_LABEL,
  MODES_CARD_TITLE,
  MODES_SAVED_TOAST,
  MODE_LABELS,
  NOW_COLUMN_LABEL,
  NO_SKIP_TEXT,
  POLICY_CHOICES,
  RESULT_LABEL,
  RESULT_LISTED_BLOCKED,
  RESULT_NONE_LISTED,
  RESULT_POLICY_UNKNOWN,
  RESULT_SWITCH_OFF,
  RETRY_LABEL,
  SAVE_LABEL,
  SWITCH_NOTICES,
  UNBLOCKED_TEXT,
  UNBLOCK_LABEL,
  WHO_CAN_RAISE_LABEL,
  addedPeopleText,
  cardContinuationToast,
  earlierRaisesNote,
  hiddenListNotSavedText,
  listedLinesText,
  listedPeopleNote,
  manifestBannerText,
  manualDescription,
  unknownPolicyChoiceText,
} from '../../components/HostApprovalsTab/constants'
import { RESULT_CHANNELS, resultLineOf } from '../../components/HostApprovalsTab/resultLines'
import { type HostResource, formatApiError, setControlUIReadPrincipal } from '../../lib/api'
import type { MessagingChannel } from '../../lib/approvalEffective'
import { cardLooseningLines } from '../../lib/approvalLoosening'
import { neverAskTools } from '../../lib/approvalToolCatalog'
import {
  type ApprovalDisplayView,
  type ApprovalTabState,
  createApprovalTabState,
  notifyHostChanged,
  subscribeHostChanged,
} from '../../lib/hostApprovalDisplay'
import {
  APPROVAL_CREATED_ELSEWHERE_MESSAGE,
  APPROVAL_LOWERED_SENTENCE,
  APPROVAL_UNCHECKED_SENTENCE,
  RAISE_GUARD_LINE,
  RAISE_GUARD_TOAST,
  SWITCH_RAN_MESSAGE,
  SWITCH_RAN_TOAST,
  type SettingsSaveOutcome,
  TOOLS_CHANGED_MESSAGE,
  fieldsUnsupportedMessage,
  notStoredMessage,
} from '../../lib/hostApprovalSave'
import * as approvalSave from '../../lib/hostApprovalSave'
import { subscribeRootToast } from '../../lib/rootToast'
import {
  approvalSettingsDriver,
  clickSetToManual,
  offSwitchResult,
  perToolSection,
  reads,
  renderApprovalsTab,
  renderSecondApprovalsTab,
  resetApprovalTestState,
  settle,
  tabLoadBanner,
  unanswered,
  writes,
} from '../../test/fixtures/approvalPageHarness'
import { seedHost } from '../../test/fixtures/approvalSection'
import { materializeHostResource } from '../../test/fixtures/contextResource'
import {
  type FakeControlApi,
  type FakeHold,
  type FakeLogEntry,
  type HostObject,
  createFakeControlApi,
} from '../../test/fixtures/fakeControlApi'

const FOO = '/api/v1/admin/hosts/foo'
const FOO_DETAIL = '/api/v1/admin/hosts/foo/detail'

/** Control UI's stylesheet, for the rules a class of the card relies on. */
const CONTROL_UI_CSS = readFileSync(resolve(__dirname, '../../app/globals.css'), 'utf8')

type Block = Record<string, unknown>

/** Agent foo as control-api returns it, at `generation`; `approval` is its block, none when undefined. */
function fooAt(generation: number, approval?: Block): HostResource {
  const resource = materializeHostResource(
    {
      metadata: { name: 'foo' },
      spec: {
        host: 'foo',
        contextRef: 'ctx-a',
        secretRef: 'foo-llm',
        channels: [],
        model: { provider: 'claude', name: 'claude-sonnet-4-6' },
      },
    },
    { spec: approval === undefined ? {} : { approval } }
  )
  return {
    ...resource,
    metadata: { ...resource.metadata, resourceVersion: `rv-${generation}`, generation },
  }
}

// control-api's production 500 for a /detail read that fails unexpectedly,
// recorded by control-api/test/routes.hostPut.fakeContract.test.ts.
const DETAIL_500 = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../control-api/test/fixtures/wire/host-detail-500.wire.json'),
    'utf8'
  )
) as { status: number; body: unknown }

type WireAnswer = { status: number; body: unknown }

/** control-api's recorded 403 of a Host PUT (control-api/test/routes.hostPut.fakeContract.test.ts). */
const PUT_403 = JSON.parse(
  readFileSync(
    resolve(__dirname, '../../../control-api/test/fixtures/wire/host-put-403.wire.json'),
    'utf8'
  )
) as WireAnswer

/** The message the real client gives a request answered with `answer` (formatApiError). */
function clientMessage(answer: WireAnswer): string {
  const text = JSON.stringify(answer.body)
  const response = new Response(text, {
    status: answer.status,
    statusText: STATUS_CODES[answer.status],
  })
  return formatApiError(response, text).message
}

type Wire = HostObject & { _source?: unknown }

/** A recorded Host (test/fixtures/wire), named foo: a manifest applied it, or the Control UI edited it. */
function fooFrom(name: string): HostObject {
  const { _source, ...host } = JSON.parse(
    readFileSync(resolve(__dirname, `../../test/fixtures/wire/${name}.wire.json`), 'utf8')
  ) as Wire
  void _source
  return { ...host, metadata: { ...host.metadata, name: 'foo' } }
}

type FakeChoices = {
  crd?: 'current' | 'v0.12.1'
  ignoresStrictFieldValidation?: boolean
  activeFixedModeChannels?: string[]
  failedChannelLists?: string[]
  /** Other spec keys of foo, beside `approval`. */
  spec?: Record<string, unknown>
  /** foo as a recorded Host, in place of the seed. */
  foo?: HostObject
  others?: Record<string, HostObject>
}

/**
 * The fake as control-api runs since spec §6.8, holding foo with `approval`
 * (none when undefined), on the current Host CRD unless `choices` say
 * otherwise. `activeFixedModeChannels` and `failedChannelLists` are its
 * capping warnings (spec B0).
 */
function tabFake(approval: Block | undefined, choices: FakeChoices = {}): FakeControlApi {
  const spec = { ...choices.spec, ...(approval === undefined ? {} : { approval }) }
  return createFakeControlApi({
    hosts: { ...choices.others, foo: choices.foo ?? seedHost('foo', spec) },
    crd: choices.crd ?? 'current',
    versionRule: true,
    ignoresStrictFieldValidation: choices.ignoresStrictFieldValidation,
    activeFixedModeChannels: choices.activeFixedModeChannels,
    failedChannelLists: choices.failedChannelLists,
  })
}

/** Renders the tab for foo over `approval` and waits for its first load. */
async function showTab(approval: Block | undefined, choices: FakeChoices = {}) {
  const fake = tabFake(approval, choices)
  const tab = renderApprovalsTab({ fake, host: 'foo' })
  await approvalSettingsDriver()
  return { fake, tab }
}

/** The card, by its heading; throws when the tab does not show it. */
function card(): HTMLElement {
  return screen.getByRole('region', { name: 'Modes and channels' })
}

/** The cell (`dd`) of the card's top-level row labelled `label`, or null. */
function readRow(label: string): HTMLElement | null {
  const term = Array.from(card().querySelectorAll(':scope > dl > div > dt')).find(
    node => node.textContent === label
  )
  return (term?.nextElementSibling as HTMLElement | null) ?? null
}

function rowValue(label: string): string | null {
  return readRow(label)?.querySelector('.cu-host-approvals-tab__value')?.textContent ?? null
}

/** A row's own notes, in order (not the notes of rows nested in it). */
function rowNotes(label: string): string[] {
  const cell = readRow(label)
  if (!cell) return []
  return Array.from(cell.querySelectorAll(':scope > .cu-host-approvals-tab__note')).map(
    node => node.textContent ?? ''
  )
}

type ResultRow = { label: string; text: string; notes: string[] }

/** The Result lines, in the order the card shows them. */
function resultRows(): ResultRow[] {
  const cell = readRow(RESULT_LABEL)
  if (!cell) throw new Error('The card shows no Result row')
  return Array.from(cell.querySelectorAll('dl > div')).map(row => ({
    label: row.querySelector('dt')?.textContent ?? '',
    text: row.querySelector('.cu-host-approvals-tab__value')?.textContent ?? '',
    notes: Array.from(row.querySelectorAll('.cu-host-approvals-tab__note')).map(
      node => node.textContent ?? ''
    ),
  }))
}

function resultTexts(): string[] {
  return resultRows().map(row => row.text)
}

/** The spec §6.2 sketch's block: Auto, "Only listed people", Teams and email switched off. */
const SKETCH_BLOCK: Block = {
  modeCeiling: 'auto',
  defaultPolicy: 'designated_approvers',
  channels: {
    telegram: { approvers: ['123456789', '987654321'] },
    slack: { approvers: ['U012AB3CD'] },
    teams: { allowModeChange: false },
    email: { approvers: ['ana@example.com'] },
  },
}

// ── The edit view ──────────────────────────────────────────────────────────

const CHANNEL_NAMES: Readonly<Record<MessagingChannel, string>> = {
  telegram: 'Telegram',
  slack: 'Slack',
  teams: 'Teams',
  email: 'Email',
}

/** Each Edit by its name: the page has one in the card and one in the per-tool section. */
const EDIT_CARD = 'Edit Modes and channels'
const EDIT_TOOLS = 'Edit Per-tool overrides'

/** Opens the card's edit view with its Edit button. */
function openEdit(): void {
  fireEvent.click(within(card()).getByRole('button', { name: EDIT_CARD }))
}

/** A radio group of the card (a fieldset), by its legend. */
function group(legend: string): HTMLElement {
  return within(card()).getByRole('group', { name: legend })
}

function radio(name: string): HTMLInputElement {
  return within(card()).getByRole('radio', { name }) as HTMLInputElement
}

/** The labels of a group's checked radios. */
function checkedIn(legend: string): string[] {
  return within(group(legend))
    .getAllByRole('radio')
    .filter(node => (node as HTMLInputElement).checked)
    .map(node => (node as HTMLInputElement).labels?.[0]?.textContent ?? '')
}

function saveButton(): HTMLButtonElement {
  return within(card()).getByRole('button', { name: SAVE_LABEL }) as HTMLButtonElement
}

/** Whether the card says its draft has unsaved changes. */
function shownDirty(): boolean {
  return within(card()).queryByText(UNSAVED_CHANGES_TEXT) !== null
}

/** A channel's row of the channel table. */
function channelRow(channel: MessagingChannel): HTMLElement {
  const header = within(card()).getByRole('rowheader', { name: CHANNEL_NAMES[channel] })
  return header.closest('tr') as HTMLElement
}

/** A channel's "May run above Manual" switch, named by its row and its column. */
function channelSwitch(channel: MessagingChannel): HTMLInputElement {
  return within(card()).getByRole('checkbox', {
    name: `${CHANNEL_NAMES[channel]} ${MAY_RUN_ABOVE_MANUAL_LABEL}`,
  }) as HTMLInputElement
}

/** A channel's "Listed people" text area, or null while the column is hidden. */
function listedArea(channel: MessagingChannel): HTMLTextAreaElement | null {
  return within(card()).queryByRole('textbox', {
    name: `${CHANNEL_NAMES[channel]} ${LISTED_PEOPLE_LABEL}`,
  }) as HTMLTextAreaElement | null
}

function typeListed(channel: MessagingChannel, text: string): void {
  const area = listedArea(channel)
  if (!area) throw new Error(`The card shows no Listed people text area for ${channel}`)
  fireEvent.change(area, { target: { value: text } })
}

/** The errors and hints a channel's list shows under its text area, in order. */
function listedMessages(channel: MessagingChannel): { errors: string[]; hints: string[] } {
  const items = Array.from(
    channelRow(channel).querySelectorAll('.cu-host-approvals-tab__card-messages li')
  )
  const texts = (kind: string) =>
    items.filter(item => item.classList.contains(kind)).map(item => item.textContent ?? '')
  return { errors: texts('cu-field__error'), hints: texts('cu-field__hint') }
}

/** The Result line of one chat type, by its label. */
function resultText(label: string): string | undefined {
  return resultRows().find(row => row.label === label)?.text
}

/** The option row of a radio: its one line and, for the first three modes, its Details. */
function optionOf(name: string): HTMLElement {
  return radio(name).closest('.cu-host-approvals-tab__card-option') as HTMLElement
}

// ── The dialog and the save ────────────────────────────────────────────────

function cancelButton(): HTMLButtonElement {
  return within(card()).getByRole('button', { name: CANCEL_LABEL }) as HTMLButtonElement
}

/** The read view's Edit, or null in the edit view. */
function editButton(): HTMLElement | null {
  return within(card()).queryByRole('button', { name: EDIT_CARD })
}

/** The card's confirmation dialog (it renders outside the card), or null. */
function cardDialog(): HTMLElement | null {
  return screen.queryByRole('alertdialog', { name: LOOSENING_DIALOG_TITLE })
}

function shownDialog(): HTMLElement {
  const dialog = cardDialog()
  if (!dialog) throw new Error('The card shows no confirmation dialog')
  return dialog
}

/** Each row of the dialog's table: the chat type, its Now and After save lines, and "Added:". */
function dialogRows(): Array<{
  channel: string
  now: string
  after: string
  added: string | null
}> {
  return Array.from(shownDialog().querySelectorAll('tbody tr')).map(row => {
    const lines = row.querySelectorAll('.cu-host-approvals-tab__dialog-line')
    return {
      channel: row.querySelector('th')?.textContent ?? '',
      now: lines[0]?.textContent ?? '',
      after: lines[1]?.textContent ?? '',
      added: row.querySelector('.cu-host-approvals-tab__dialog-added')?.textContent ?? null,
    }
  })
}

/** The notes under the dialog's table, in order. */
function dialogNotes(): string[] {
  return Array.from(shownDialog().querySelectorAll('.cu-host-approvals-tab__dialog-note')).map(
    node => node.textContent ?? ''
  )
}

async function clickSave(): Promise<void> {
  await act(async () => {
    fireEvent.click(saveButton())
  })
}

async function confirmDialog(): Promise<void> {
  const confirm = within(shownDialog()).getByRole('button', { name: LOOSENING_CONFIRM_LABEL })
  await act(async () => {
    fireEvent.click(confirm)
  })
}

function backToEditing(): void {
  fireEvent.click(within(shownDialog()).getByRole('button', { name: LOOSENING_CANCEL_LABEL }))
}

/** Save, then "Save these changes" when the dialog shows, then the read view and the loads it starts. */
async function saveThrough(): Promise<void> {
  await clickSave()
  if (cardDialog()) await confirmDialog()
  await waitFor(() => expect(editButton(), 'the read view').not.toBeNull())
  await settle()
}

/** The card's error banner, or null. */
function cardMessage(): HTMLElement | null {
  return card().querySelector<HTMLElement>('.cu-host-approvals-tab__card-message')
}

/** The sentences of the notice under the card's title, in order; none while it shows none. */
function noticeSentences(): string[] {
  return Array.from(card().querySelectorAll('.cu-host-approvals-tab__card-notice p')).map(
    node => node.textContent ?? ''
  )
}

/** The `spec.approval` a logged PUT sent. */
function sent(entry: FakeLogEntry): Block {
  return (entry.body as { spec: { approval: Block } }).spec.approval
}

function storedApproval(fake: FakeControlApi): unknown {
  return fake.stored('foo').spec.approval
}

/** The tab's loads of foo, in the fake's log. */
function detailLoads(fake: FakeControlApi): FakeLogEntry[] {
  return fake.log.filter(entry => entry.path === FOO_DETAIL)
}

/** The three messaging switches Allow all lifts, off: the ceiling alone then moves only Desktop. */
const FIXED_CHANNELS_OFF = {
  telegram: { allowModeChange: false },
  slack: { allowModeChange: false },
  teams: { allowModeChange: false },
}

describe('HostApprovalsTab — the Modes and channels card', () => {
  beforeEach(() => resetApprovalTestState())
  afterEach(() => {
    resetApprovalTestState()
    vi.unstubAllGlobals()
  })

  it("the card's new strings are spec §6.2's", () => {
    expect(MODES_CARD_TITLE).toBe('Modes and channels')
    expect(WHO_CAN_RAISE_LABEL).toBe('Who can run above Manual from a channel')
    expect(RESULT_LABEL).toBe('Result')
    expect(FIXED_CHANNELS_ONLY_LABEL).toBe('Allow all, except email')
    expect(FIXED_CHANNELS_ONLY_NOTE).toBe("Up to each channel's cap. Email stays at Manual.")
    expect(DESKTOP_NOT_SET_DESCRIPTION).toBe(
      "Desktop: a new chat starts at Manual, and the person in it can pick Auto or Allow all. At Allow all, gated calls run with no card, including tools set to Required; the schedule tool asks whenever Manual would and guardrail 'ask' rules still ask."
    )
    expect(AUTO_DESCRIPTION).toBe(
      'Read-only shell commands run after a model check. HTTP requests run with no card and can reach any public address unless your platform team set an allowlist. Git reads that return only names and metadata run with no card.'
    )
    expect(listedPeopleNote(['123456789', '987654321'], false)).toBe('Listed: 123456789, 987654321')
    expect(listedPeopleNote(['ana@example.com'], true)).toBe(
      'Listed: ana@example.com. Anyone who can send mail as this address counts.'
    )
  })

  describe('each highest mode reads as §6.2', () => {
    it.each([
      {
        mode: 'Manual',
        approval: {
          modeCeiling: 'manual',
          shellClassifierModel: 'gpt-5.5',
          tools: { http_request: false, json_transform: true, custom_lookup: false },
        },
        value: () => 'Manual',
        notes: () => [manualDescription('custom_lookup, http_request')],
        neverAsk: true,
        judge: null,
      },
      {
        mode: 'Auto',
        approval: { modeCeiling: 'auto' },
        value: () => 'Auto',
        notes: () => [AUTO_DESCRIPTION],
        neverAsk: false,
        judge: 'Anthropic · default',
      },
      {
        mode: 'Allow all',
        approval: { modeCeiling: 'allow_all', shellClassifierModel: 'gpt-5.5' },
        value: () => 'Allow all',
        notes: () => [ALLOW_ALL_DESCRIPTION],
        neverAsk: false,
        judge: 'Anthropic · gpt-5.5',
      },
      {
        // A block of its own with no ceiling: no Skip list in the notes.
        mode: 'Allow all, except email',
        approval: { tools: { http_request: false } },
        value: () => FIXED_CHANNELS_ONLY_LABEL,
        notes: () => [
          FIXED_CHANNELS_ONLY_NOTE,
          DESKTOP_NOT_SET_DESCRIPTION,
          FIXED_CHANNEL_ALLOW_ALL_DESCRIPTION,
        ],
        neverAsk: true,
        judge: 'Anthropic · default',
      },
    ])('$mode', async ({ approval, value, notes, neverAsk, judge }) => {
      const { fake, tab } = await showTab(approval)

      expect(rowValue('Highest mode')).toBe(value())
      expect(rowNotes('Highest mode')).toEqual(notes())
      const list = within(card()).queryByText(/^Tools that never ask \(\d+\)$/)
      if (neverAsk) {
        const tools = neverAskTools()
        expect(list?.textContent).toBe(`Tools that never ask (${tools.length})`)
        const details = list?.closest('details') as HTMLElement
        expect(
          Array.from(details.querySelectorAll('li code')).map(node => node.textContent)
        ).toEqual(tools.map(tool => tool.name))
      } else {
        expect(list, 'no never-ask list').toBeNull()
      }
      // The judge works in Auto, which a session can reach unless the stored
      // ceiling is Manual.
      if (judge === null) {
        expect(readRow('Shell judge'), 'no judge row').toBeNull()
      } else {
        expect(rowValue('Shell judge')).toBe(judge)
        expect(rowNotes('Shell judge')).toEqual([JUDGE_NOTE])
      }
      expect(within(card()).getByRole('button', { name: EDIT_CARD })).toBeInTheDocument()
      expect(unanswered(fake)).toEqual([])
      tab.unmount()
    })
  })

  describe('the Result lines equal resultLineOf for the stored block', () => {
    it.each([
      { name: 'the §6.2 sketch', approval: SKETCH_BLOCK },
      {
        name: 'Everyone, no ceiling, Telegram off and email on',
        approval: {
          defaultPolicy: 'channel_users',
          channels: { telegram: { allowModeChange: false }, email: { allowModeChange: true } },
        },
      },
      {
        name: 'Nobody (Desktop only) under Allow all',
        approval: { modeCeiling: 'allow_all', defaultPolicy: 'cli_only' },
      },
      { name: 'an empty block', approval: {} },
    ])('$name', async ({ approval }) => {
      const { tab } = await showTab(approval)

      expect(resultRows().map(row => row.label)).toEqual([
        'Desktop',
        'Telegram',
        'Slack',
        'Teams',
        'Email',
      ])
      expect(resultTexts()).toEqual(
        RESULT_CHANNELS.map(channel => resultLineOf(approval, channel).text)
      )
      // The note follows the Result lines, once.
      const notes = Array.from(card().querySelectorAll('.cu-host-approvals-tab__note')).filter(
        node => node.textContent === CHANNEL_SETTINGS_NOTE
      )
      expect(notes).toHaveLength(1)
      expect(card().lastElementChild).toBe(notes[0])
      tab.unmount()
    })

    it('the §6.2 sketch reads as the spec writes it', async () => {
      const { tab } = await showTab(SKETCH_BLOCK)

      expect(rowValue(WHO_CAN_RAISE_LABEL)).toBe('Only listed people')
      expect(resultTexts()).toEqual([
        'Each chat runs at the mode its user chose, up to Auto',
        'Auto for 2 listed people, Manual for everyone else',
        'Auto for 1 listed person, Manual for everyone else',
        'Manual: "May run above Manual" is off',
        'Manual: "May run above Manual" is off',
      ])
      tab.unmount()
    })
  })

  describe('under Only listed people each line lists its people, email with its note', () => {
    it('lists the people of each channel of the §6.2 sketch', async () => {
      const { tab } = await showTab(SKETCH_BLOCK)

      expect(resultRows().map(row => [row.label, row.notes])).toEqual([
        ['Desktop', []],
        ['Telegram', ['Listed: 123456789, 987654321']],
        ['Slack', ['Listed: U012AB3CD']],
        // No one listed: no "Listed:" line.
        ['Teams', []],
        ['Email', [`Listed: ana@example.com. ${EMAIL_APPROVER_NOTE}`]],
      ])
      tab.unmount()
    })

    it('"Listed:" names the people the line counts: no blank entry, no repeat', async () => {
      const { tab } = await showTab({
        modeCeiling: 'auto',
        defaultPolicy: 'designated_approvers',
        channels: { telegram: { approvers: ['987654321', '', '123456789', '987654321'] } },
      })

      expect(resultRows()[1]).toEqual({
        label: 'Telegram',
        text: 'Auto for 2 listed people, Manual for everyone else',
        notes: ['Listed: 123456789, 987654321'],
      })
      tab.unmount()
    })

    it('a blocked channel keeps its people listed, and the line says they are blocked', async () => {
      const approval = {
        modeCeiling: 'auto',
        defaultPolicy: 'designated_approvers',
        channels: {
          slack: { enabled: false, approvers: ['U0123ABCD'] },
          email: { allowModeChange: true, enabled: false, approvers: ['ana@example.com'] },
        },
      }
      const { tab } = await showTab(approval)

      const rows = resultRows()
      expect(rows[2]).toEqual({
        label: 'Slack',
        text: 'Manual: listed people are blocked',
        notes: ['Listed: U0123ABCD'],
      })
      expect(rows[4]).toEqual({
        label: 'Email',
        text: 'Manual: listed people are blocked',
        notes: [`Listed: ana@example.com. ${EMAIL_APPROVER_NOTE}`],
      })
      tab.unmount()
    })

    it.each([
      [undefined, 'Everyone'],
      ['channel_users', 'Everyone'],
      ['cli_only', 'Nobody (Desktop only)'],
      ['someone_else', 'Unknown policy "someone_else": nobody (Desktop only)'],
    ])('partner: under the policy %s ("%s") no "Listed:" text shows', async (policy, label) => {
      // Stored people and a block: mcp-host reads neither under this policy.
      const approval = {
        modeCeiling: 'auto',
        ...(policy === undefined ? {} : { defaultPolicy: policy }),
        channels: {
          telegram: { approvers: ['123456789'] },
          slack: { enabled: false },
          email: { approvers: ['ana@example.com'] },
        },
      }
      const { tab } = await showTab(approval)

      expect(rowValue(WHO_CAN_RAISE_LABEL)).toBe(label)
      // The Result lines show, from the same block.
      expect(resultTexts()).toEqual(
        RESULT_CHANNELS.map(channel => resultLineOf(approval, channel).text)
      )
      expect(resultRows().flatMap(row => row.notes)).toEqual([])
      expect(card().textContent).not.toContain('Listed:')
      expect(card().textContent).not.toContain('123456789')
      tab.unmount()
    })
  })

  it('an inheriting agent reads the cluster-default policy and the "anyone the cluster default allows" lines', async () => {
    const { tab } = await showTab(undefined)

    expect(rowValue('Highest mode')).toBe(FIXED_CHANNELS_ONLY_LABEL)
    expect(rowNotes('Highest mode')).toContain(DESKTOP_NOT_SET_DESCRIPTION)
    expect(rowValue('Shell judge')).toBe('Anthropic · default')
    expect(rowValue(WHO_CAN_RAISE_LABEL)).toBe(CLUSTER_DEFAULT_TEXT)
    const inheriting = { policyFromClusterDefault: true }
    expect(resultTexts()).toEqual(
      RESULT_CHANNELS.map(channel => resultLineOf({}, channel, inheriting).text)
    )
    const rows = resultRows()
    expect(rows[1].text).toBe('Allow all for anyone the cluster default allows (not shown here)')
    expect(rows[0].text).toBe('Each chat runs at the mode its user chose, up to Allow all')
    expect(rows[4].text).toBe('Manual: the highest mode keeps email at Manual')
    expect(card().textContent).not.toContain('Listed:')
    tab.unmount()
  })

  describe("the display state's late-answer window (Task 8 carry)", () => {
    /**
     * A load that started before a settings write settled reads generation 5,
     * where the block is gone again; the write's answer, of generation 4,
     * lands after it. The composed Host then has a block (the write's
     * existence) whose settings come from the load (none), and the settings
     * source is the load: no block, generation 5.
     */
    function lateAnswer(tab: ApprovalTabState): ApprovalDisplayView {
      const started = tab.startLoad()
      expect(tab.applyLoad(started, fooAt(5))).toBe(true)
      expect(tab.applyWrite(['settings'], fooAt(4, { modeCeiling: 'manual' }))).toBe(true)
      const shown = tab.view()
      if (!shown) throw new Error('The display state has applied no load')
      return shown
    }

    it('the card reads inheriting while the composed Host has {}', () => {
      const shown = lateAnswer(createApprovalTabState('foo'))
      expect(shown.host.spec?.approval, 'the composed Host').toEqual({})
      expect(shown.settingsSource).toEqual({ blockExists: false, generation: 5 })

      const view = render(
        <ModesCard
          host="foo"
          loadPending={false}
          ownBlockCreations={0}
          ownToolsWrite={null}
          source={shown.settingsSource}
          stored={shown.host}
          switchEvent={null}
          onSettled={vi.fn()}
        />
      )

      // Read from the composed Host, the policy would be "Everyone" and
      // Telegram "Allow all for everyone".
      expect(rowValue(WHO_CAN_RAISE_LABEL)).toBe(CLUSTER_DEFAULT_TEXT)
      expect(resultTexts()[1]).toBe(
        'Allow all for anyone the cluster default allows (not shown here)'
      )
      expect(resultTexts()).toEqual(
        RESULT_CHANNELS.map(
          channel => resultLineOf({}, channel, { policyFromClusterDefault: true }).text
        )
      )
      view.unmount()
    })
  })

  it('after a Retry whose load applies, the focus moves to the Modes and channels heading (PR A Ruling 46)', async () => {
    const fake = tabFake({ tools: { json_transform: true } })
    const hold = fake.hold({ method: 'GET', path: FOO_DETAIL, nth: 1 })
    void hold.arrived.then(() => hold.respondWith(DETAIL_500.status, DETAIL_500.body))
    const tab = renderApprovalsTab({ fake, host: 'foo' })
    await waitFor(() => expect(tabLoadBanner()).not.toBeNull())
    const retry = within(tabLoadBanner() as HTMLElement).getByRole('button', { name: 'Retry' })
    act(() => retry.focus())
    expect(retry).toHaveFocus()

    await act(async () => {
      fireEvent.click(retry)
    })
    const heading = await waitFor(() =>
      within(card()).getByRole('heading', { name: 'Modes and channels' })
    )
    await waitFor(() => expect(heading).toHaveFocus())
    expect(heading).toHaveAttribute('tabindex', '-1')
    expect(tabLoadBanner(), 'the banner and its Retry are gone').toBeNull()
    expect(unanswered(fake)).toEqual([])
    tab.unmount()
  })

  describe('the edit view (§6.2 "Edit view")', () => {
    it('labels each radio with the shared Field, its line describing it (#2007 review AL-4)', async () => {
      await showTab({ modeCeiling: 'auto' })
      openEdit()

      for (const name of ['Manual', 'Auto', 'Allow all', FIXED_CHANNELS_ONLY_LABEL, 'Everyone']) {
        const input = radio(name)
        expect(input.closest('label'), name).toBeNull()
        expect(input.labels?.[0]?.parentElement, name).toHaveClass('cu-field')
      }
      expect(radio('Auto')).toHaveAccessibleDescription(HIGHEST_MODE_LINES.auto)
    })

    it("the edit view's strings are spec §6.2's", () => {
      expect(HIGHEST_MODE_LINES).toEqual({
        manual: 'Gated tool calls ask, with exceptions.',
        auto: 'Read-only shell runs after a model check.',
        allow_all: 'Gated calls run with no card, including tools set to Required.',
        fixed_channels_only: 'Email stays at Manual.',
      })
      expect(DETAILS_LABEL).toBe('Details')
      expect(POLICY_CHOICES).toEqual([
        {
          value: 'channel_users',
          label: 'Everyone',
          description: "No limit by person. Each channel's switch decides.",
        },
        {
          value: 'designated_approvers',
          label: 'Only listed people',
          description:
            "Sessions of the people listed for a channel type may run above Manual where that channel allows it. Everyone else's sessions there run at Manual.",
        },
        {
          value: 'cli_only',
          label: 'Nobody (Desktop only)',
          description:
            'Every Telegram, Slack, Teams and email chat runs at Manual. Tool approval cards there tell people to approve through the CLI, and workflow cards through the configured approval channel.',
        },
      ])
      expect(INHERITED_POLICY_TEXT).toBe(
        'Set by the cluster default (not shown here). Choose one to save.'
      )
      expect(unknownPolicyChoiceText('someone_else')).toBe(
        'Unknown policy "someone_else": nobody (Desktop only). Choose a policy to save.'
      )
      expect([CHANNEL_COLUMN_LABEL, MAY_RUN_ABOVE_MANUAL_LABEL, LISTED_PEOPLE_LABEL]).toEqual([
        'Channel',
        'May run above Manual',
        'Listed people',
      ])
      expect(LISTED_PEOPLE_HINTS).toEqual({
        telegram: 'One Telegram user ID per line.',
        slack: 'One Slack member ID per line.',
        teams: 'One Teams user ID per line, as the bot receives it. It starts with 29:.',
        email:
          'One address per line, exactly as the From header has it. Capital letters count. Anyone who can send mail as this address counts.',
      })
      expect(CHANNEL_SWITCH_NOTE).toBe(
        'On: Telegram, Slack and Teams chats run at the highest mode, and email senders can raise their own chat up to it, for the people the policy allows. Off: Manual.'
      )
      expect(HOW_TO_FIND_IDS_LABEL).toBe('How to find these IDs')
      expect(HOW_TO_FIND_IDS_URL).toBe(
        'https://github.com/evenfire-ai/evenfire/blob/main/docs/how-to/configure-approvals.md#approver-policy'
      )
      expect(BLOCKED_ROW_TEXT).toBe(
        'Blocked for listed people. Set outside this page: the people listed here stay at Manual.'
      )
      expect(UNBLOCK_LABEL).toBe('Unblock')
      expect(UNBLOCKED_TEXT).toBe('Unblocked. Save to apply.')
      expect([CANCEL_LABEL, SAVE_LABEL]).toEqual(['Cancel', 'Save'])
      expect(CLUSTER_DEFAULT_SKIP_TEXT).toBe('any the cluster default sets to Skip, not shown here')
    })

    it('each Edit on the page names its section', async () => {
      const { tab } = await showTab(SKETCH_BLOCK)
      const names = screen
        .getAllByRole('button', { name: /^Edit/ })
        .map(button => [button.textContent, button.getAttribute('aria-label')])
      expect(names).toEqual([
        ['Edit', EDIT_CARD],
        ['Edit', EDIT_TOOLS],
      ])
      tab.unmount()
    })

    it('the edit view follows the §6.2 sketch', async () => {
      const { tab } = await showTab(SKETCH_BLOCK)
      openEdit()

      expect(within(card()).getByRole('heading', { name: MODES_CARD_TITLE })).toBeInTheDocument()
      expect(within(card()).queryByRole('button', { name: EDIT_CARD }), 'no Edit').toBeNull()
      expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Auto'])
      expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Only listed people'])
      // The channel table: a row per channel type, with its switch and its list.
      expect(
        within(card())
          .getAllByRole('columnheader')
          .map(node => node.textContent)
      ).toEqual([CHANNEL_COLUMN_LABEL, MAY_RUN_ABOVE_MANUAL_LABEL, LISTED_PEOPLE_LABEL])
      const channels = ['telegram', 'slack', 'teams', 'email'] as const
      expect(
        within(card())
          .getAllByRole('rowheader')
          .map(node => node.textContent)
      ).toEqual(channels.map(channel => CHANNEL_NAMES[channel]))
      expect(channels.map(channel => channelSwitch(channel).checked)).toEqual([
        true,
        true,
        false,
        false,
      ])
      expect(channels.map(channel => listedArea(channel)?.value)).toEqual([
        '123456789\n987654321',
        'U012AB3CD',
        '',
        'ana@example.com',
      ])
      for (const channel of channels) {
        expect(channelRow(channel).textContent).toContain(LISTED_PEOPLE_HINTS[channel])
      }
      expect(within(card()).getByText(CHANNEL_SWITCH_NOTE)).toBeInTheDocument()
      expect(within(card()).getByRole('link', { name: HOW_TO_FIND_IDS_LABEL })).toHaveAttribute(
        'href',
        HOW_TO_FIND_IDS_URL
      )
      // The Result lines of the sketch, with no "Listed:" line in the edit view.
      expect(resultTexts()).toEqual([
        'Each chat runs at the mode its user chose, up to Auto',
        'Auto for 2 listed people, Manual for everyone else',
        'Auto for 1 listed person, Manual for everyone else',
        'Manual: "May run above Manual" is off',
        'Manual: "May run above Manual" is off',
      ])
      expect(resultRows().flatMap(row => row.notes)).toEqual([])
      // No paragraph under the Highest mode group: the policy group follows it.
      const modes = group(HIGHEST_MODE_LABEL)
      expect(Array.from(modes.children).map(node => node.tagName)).toEqual([
        'LEGEND',
        'DIV',
        'DIV',
        'DIV',
        'DIV',
      ])
      expect(modes.nextElementSibling).toBe(group(WHO_CAN_RAISE_LABEL))
      // The channel settings note shows once, after the Result lines, and
      // Cancel and Save come after it.
      const notes = Array.from(card().querySelectorAll('p')).filter(
        node => node.textContent === CHANNEL_SETTINGS_NOTE
      )
      expect(notes).toHaveLength(1)
      expect(notes[0].previousElementSibling).toBe(readRow(RESULT_LABEL)?.closest('dl'))
      const actions = notes[0].nextElementSibling as HTMLElement
      expect(
        within(actions)
          .getAllByRole('button')
          .map(node => node.textContent)
      ).toEqual([CANCEL_LABEL, SAVE_LABEL])
      expect(card().lastElementChild).toBe(actions)
      // A fresh edit is clean, so Save waits for a change.
      expect(shownDirty()).toBe(false)
      expect(saveButton()).toBeDisabled()

      // The Result lines follow the draft.
      fireEvent.click(radio('Allow all'))
      expect(resultText('Desktop')).toBe(
        'Each chat runs at the mode its user chose, up to Allow all'
      )
      expect(resultText('Telegram')).toBe('Allow all for 2 listed people, Manual for everyone else')
      expect(shownDirty()).toBe(true)
      expect(saveButton()).toBeEnabled()

      // Cancel shows the read view of what is stored.
      fireEvent.click(within(card()).getByRole('button', { name: CANCEL_LABEL }))
      expect(within(card()).queryAllByRole('radio')).toEqual([])
      expect(rowValue('Highest mode')).toBe('Auto')
      expect(within(card()).getByRole('button', { name: EDIT_CARD })).toBeInTheDocument()
      tab.unmount()
    })

    it('U22 (B19, D8) on an inheriting agent no policy is checked, the group says so, and Save waits for a choice', async () => {
      const { fake, tab } = await showTab(undefined)
      openEdit()

      expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual([])
      expect(within(group(WHO_CAN_RAISE_LABEL)).getByText(INHERITED_POLICY_TEXT)).toBeVisible()
      expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual([FIXED_CHANNELS_ONLY_LABEL])
      expect(listedArea('telegram'), 'no Listed people column').toBeNull()
      // Until a policy is chosen, the lines read the cluster default's.
      expect(resultTexts()).toEqual(
        RESULT_CHANNELS.map(
          channel => resultLineOf({}, channel, { policyFromClusterDefault: true }).text
        )
      )
      expect(shownDirty()).toBe(false)
      expect(saveButton()).toBeDisabled()
      // A press on the disabled Save sends nothing and opens no dialog.
      await clickSave()
      expect(cardDialog()).toBeNull()
      expect(writes(fake), 'no PUT while Save is disabled').toEqual([])

      fireEvent.click(radio('Everyone'))
      expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Everyone'])
      expect(within(group(WHO_CAN_RAISE_LABEL)).queryByText(INHERITED_POLICY_TEXT)).toBeNull()
      expect(shownDirty(), 'a chosen policy alone makes the card dirty').toBe(true)
      expect(saveButton()).toBeEnabled()
      // The chosen policy now decides the lines.
      expect(resultText('Telegram')).toBe('Allow all for everyone')

      // The PUT half: a first save always shows the dialog, then sends one PUT.
      await saveThrough()
      expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
        [true, { defaultPolicy: 'channel_users' }],
      ])
      tab.unmount()
    })

    it('on an inheriting agent, a changed draft with no policy chosen keeps Save disabled', async () => {
      const { tab } = await showTab(undefined)
      openEdit()

      fireEvent.click(channelSwitch('slack'))
      expect(resultText('Slack')).toBe(RESULT_SWITCH_OFF)
      expect(shownDirty()).toBe(true)
      expect(saveButton()).toBeDisabled()

      fireEvent.click(radio('Nobody (Desktop only)'))
      expect(saveButton()).toBeEnabled()
      expect(resultText('Telegram')).toBe('Manual: the policy is Nobody (Desktop only)')
      tab.unmount()
    })

    it('an unknown stored policy shows its text, no radio, and Save waits for a choice', async () => {
      const { tab } = await showTab({ modeCeiling: 'auto', defaultPolicy: 'someone_else' })
      openEdit()

      expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual([])
      const unknownText = unknownPolicyChoiceText('someone_else')
      expect(within(group(WHO_CAN_RAISE_LABEL)).getByText(unknownText)).toBeVisible()
      expect(listedArea('telegram'), 'no Listed people column').toBeNull()
      expect(resultText('Telegram')).toBe(RESULT_POLICY_UNKNOWN)
      expect(saveButton()).toBeDisabled()

      fireEvent.click(channelSwitch('slack'))
      expect(shownDirty()).toBe(true)
      expect(saveButton(), 'a change alone does not choose a policy').toBeDisabled()

      fireEvent.click(radio('Everyone'))
      expect(within(group(WHO_CAN_RAISE_LABEL)).queryByText(unknownText)).toBeNull()
      expect(saveButton()).toBeEnabled()
      expect(resultText('Telegram')).toBe('Auto for everyone')
      tab.unmount()
    })

    it.each([
      {
        name: 'an agent with no settings of its own',
        approval: undefined,
        prompt: () => INHERITED_POLICY_TEXT,
      },
      {
        name: 'an unknown stored policy',
        approval: { modeCeiling: 'auto', defaultPolicy: 'someone_else' },
        prompt: () => unknownPolicyChoiceText('someone_else'),
      },
    ])(
      'the policy group is described by its prompt until a policy is chosen ($name)',
      async ({ approval, prompt }) => {
        const { tab } = await showTab(approval)
        openEdit()
        // A screen reader that tabs into the radios reads why Save waits.
        expect(group(WHO_CAN_RAISE_LABEL)).toHaveAccessibleDescription(
          expect.stringContaining(prompt())
        )

        fireEvent.click(radio('Everyone'))
        expect(group(WHO_CAN_RAISE_LABEL)).not.toHaveAccessibleDescription(
          expect.stringContaining(prompt())
        )
        expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Everyone'])
        tab.unmount()
      }
    )

    describe('U33 (B22, D14) the listed people', () => {
      it('U33 a spaced entry, an invisible character and a repeat each show their error and disable Save; blank lines are dropped', async () => {
        const { fake, tab } = await showTab(SKETCH_BLOCK)
        openEdit()

        // Blank and whitespace-only lines are dropped: no message, and they list no one.
        typeListed('telegram', '123456789\n\n   \n555\n')
        expect(listedMessages('telegram')).toEqual({ errors: [], hints: [] })
        expect(resultText('Telegram')).toBe('Auto for 2 listed people, Manual for everyone else')
        expect(saveButton()).toBeEnabled()

        for (const text of ['123456789\n12 34', '123456789\n12​34']) {
          typeListed('telegram', text)
          expect(listedMessages('telegram').errors).toEqual([
            listedLinesText([2], LISTED_ID_SPACES_ERROR),
          ])
          expect(listedArea('telegram')).toHaveAttribute('aria-invalid', 'true')
          expect(saveButton()).toBeDisabled()
        }

        typeListed('telegram', '123456789\n555\n555')
        expect(listedMessages('telegram')).toEqual({
          errors: [listedLinesText([3], LISTED_ID_REPEAT_ERROR)],
          hints: [],
        })
        expect(saveButton()).toBeDisabled()

        typeListed('telegram', '123456789\n555')
        expect(listedMessages('telegram')).toEqual({ errors: [], hints: [] })
        expect(listedArea('telegram')).not.toHaveAttribute('aria-invalid')
        expect(saveButton()).toBeEnabled()

        // The PUT half: blank and whitespace-only lines are not sent.
        typeListed('telegram', '\n123456789\n\n   \n555\n')
        await saveThrough()
        expect(writes(fake)).toHaveLength(1)
        expect(sent(writes(fake)[0]).channels).toEqual({
          ...(SKETCH_BLOCK.channels as Block),
          telegram: { approvers: ['123456789', '555'] },
        })
        tab.unmount()
      })

      it('each message shows once and names its lines, blank lines counted', async () => {
        const { tab } = await showTab(SKETCH_BLOCK)
        openEdit()
        typeListed('telegram', '1 2\n\n555\n3 4\n555\nabc')
        expect(listedMessages('telegram')).toEqual({
          errors: [`Lines 1, 4: ${LISTED_ID_SPACES_ERROR}`, `Line 5: ${LISTED_ID_REPEAT_ERROR}`],
          hints: [`Lines 1, 4, 6: ${LISTED_ID_HINTS.telegram}`],
        })
        tab.unmount()
      })

      it('U33 a list with an error, hidden by a change of policy, is not saved, and the card says so', async () => {
        const { fake, tab } = await showTab(SKETCH_BLOCK)
        openEdit()
        typeListed('telegram', '12 34')
        expect(listedMessages('telegram').errors).toEqual([
          listedLinesText([1], LISTED_ID_SPACES_ERROR),
        ])
        expect(saveButton()).toBeDisabled()

        fireEvent.click(radio('Everyone'))
        expect(listedArea('telegram'), 'the column is hidden').toBeNull()
        expect(within(card()).queryByRole('columnheader', { name: LISTED_PEOPLE_LABEL })).toBeNull()
        expect(saveButton()).toBeEnabled()
        expect(within(card()).getByText(hiddenListNotSavedText(['Telegram']))).toBeInTheDocument()

        fireEvent.click(radio('Only listed people'))
        expect(within(card()).queryByText(hiddenListNotSavedText(['Telegram']))).toBeNull()
        expect(listedArea('telegram')?.value).toBe('12 34')
        expect(listedMessages('telegram').errors).toEqual([
          listedLinesText([1], LISTED_ID_SPACES_ERROR),
        ])
        expect(saveButton()).toBeDisabled()

        // The PUT half: hidden again, the stored list stays.
        fireEvent.click(radio('Everyone'))
        expect(within(card()).getByText(hiddenListNotSavedText(['Telegram']))).toBeInTheDocument()
        await saveThrough()
        expect(writes(fake)).toHaveLength(1)
        const put = sent(writes(fake)[0])
        expect(put.defaultPolicy).toBe('channel_users')
        expect(put.channels).toEqual(SKETCH_BLOCK.channels)
        tab.unmount()
      })

      it('U33 a stored ["123","123"] the admin did not change shows no error, and Save stays enabled for another change', async () => {
        const approval = {
          modeCeiling: 'auto',
          defaultPolicy: 'designated_approvers',
          channels: { telegram: { approvers: ['123', '123'] } },
        }
        const { fake, tab } = await showTab(approval)
        openEdit()
        expect(listedArea('telegram')?.value).toBe('123\n123')
        expect(listedMessages('telegram')).toEqual({ errors: [], hints: [] })

        fireEvent.click(channelSwitch('slack'))
        expect(shownDirty()).toBe(true)
        expect(saveButton()).toBeEnabled()
        expect(listedMessages('telegram')).toEqual({ errors: [], hints: [] })

        // The PUT half: the unchanged list is sent as read.
        await saveThrough()
        expect(writes(fake).map(sent)).toEqual([
          {
            ...approval,
            channels: {
              telegram: { approvers: ['123', '123'] },
              slack: { allowModeChange: false },
            },
          },
        ])
        tab.unmount()
      })
    })

    it('D10 after Unblock the row reads "Unblocked. Save to apply.", the card is dirty, and the PUT sends no enabled key', async () => {
      const { fake, tab } = await showTab({
        modeCeiling: 'auto',
        defaultPolicy: 'designated_approvers',
        channels: { slack: { enabled: false, approvers: ['U0123ABCD'] } },
      })
      openEdit()
      expect(channelRow('slack').textContent).toContain(BLOCKED_ROW_TEXT)
      expect(channelRow('telegram').textContent).not.toContain(BLOCKED_ROW_TEXT)
      expect(within(card()).getAllByRole('button', { name: UNBLOCK_LABEL })).toHaveLength(1)
      expect(resultText('Slack')).toBe(RESULT_LISTED_BLOCKED)
      expect(shownDirty()).toBe(false)

      // Partner: under another policy the column, and its blocked row, are hidden.
      fireEvent.click(radio('Everyone'))
      expect(card().textContent).not.toContain(BLOCKED_ROW_TEXT)
      expect(within(card()).queryByRole('button', { name: UNBLOCK_LABEL })).toBeNull()
      fireEvent.click(radio('Only listed people'))
      expect(shownDirty()).toBe(false)

      fireEvent.click(within(channelRow('slack')).getByRole('button', { name: UNBLOCK_LABEL }))
      expect(channelRow('slack').textContent).toContain(UNBLOCKED_TEXT)
      expect(channelRow('slack').textContent).not.toContain(BLOCKED_ROW_TEXT)
      expect(within(card()).queryByRole('button', { name: UNBLOCK_LABEL })).toBeNull()
      expect(listedArea('slack')?.value, 'the listed people stay').toBe('U0123ABCD')
      expect(resultText('Slack')).toBe('Auto for 1 listed person, Manual for everyone else')
      expect(shownDirty()).toBe(true)
      expect(saveButton()).toBeEnabled()

      // The PUT half (S10): Unblock removes `enabled`; nothing writes true.
      await saveThrough()
      expect(writes(fake)).toHaveLength(1)
      const slack = (sent(writes(fake)[0]).channels as Record<string, Block>).slack
      expect(slack).toEqual({ approvers: ['U0123ABCD'] })
      expect(Object.hasOwn(slack, 'enabled')).toBe(false)
      tab.unmount()
    })

    it('D10 partner: a save without Unblock keeps a stored enabled: false', async () => {
      const { fake, tab } = await showTab({
        modeCeiling: 'auto',
        defaultPolicy: 'designated_approvers',
        channels: { slack: { enabled: false, approvers: ['U0123ABCD'] } },
      })
      openEdit()
      fireEvent.click(channelSwitch('telegram'))
      await saveThrough()

      expect(writes(fake)).toHaveLength(1)
      expect(sent(writes(fake)[0]).channels).toEqual({
        slack: { enabled: false, approvers: ['U0123ABCD'] },
        telegram: { allowModeChange: false },
      })
      expect(
        (fake.stored('foo').spec.approval as { channels: Record<string, Block> }).channels.slack
          .enabled
      ).toBe(false)
      tab.unmount()
    })

    describe('the focus stays in the card when the pressed button goes', () => {
      it('after Edit, the checked highest mode has the focus', async () => {
        const { tab } = await showTab(SKETCH_BLOCK)
        const edit = within(card()).getByRole('button', { name: EDIT_CARD })
        act(() => edit.focus())
        expect(edit).toHaveFocus()

        fireEvent.click(edit)
        expect(within(card()).queryByRole('button', { name: EDIT_CARD })).toBeNull()
        expect(radio('Auto')).toBeChecked()
        expect(radio('Auto')).toHaveFocus()
        tab.unmount()
      })

      it("after Unblock, that row's text area has the focus and reads the row's new state", async () => {
        const { tab } = await showTab({
          modeCeiling: 'auto',
          defaultPolicy: 'designated_approvers',
          channels: { slack: { enabled: false, approvers: ['U0123ABCD'] } },
        })
        openEdit()
        const unblock = within(channelRow('slack')).getByRole('button', { name: UNBLOCK_LABEL })
        act(() => unblock.focus())
        expect(unblock).toHaveFocus()

        fireEvent.click(unblock)
        expect(within(card()).queryByRole('button', { name: UNBLOCK_LABEL })).toBeNull()
        const area = listedArea('slack')
        expect(area).toHaveFocus()
        expect(area).toHaveAccessibleDescription(expect.stringContaining(UNBLOCKED_TEXT))
        tab.unmount()
      })
    })

    it.each([
      ['telegram', '123456789\nabc', 2],
      ['slack', 'U012AB3CD\nu012ab3cd', 2],
      ['teams', 'josé', 1],
      ['email', 'ana@example.com\nana', 2],
    ] as const)('a hint does not block Save (%s)', async (channel, text, line) => {
      const { tab } = await showTab(SKETCH_BLOCK)
      openEdit()
      typeListed(channel, text)
      expect(listedMessages(channel)).toEqual({
        errors: [],
        hints: [listedLinesText([line], LISTED_ID_HINTS[channel])],
      })
      expect(saveButton()).toBeEnabled()
      tab.unmount()
    })

    describe("Details shows PR A's full description; Manual's includes the never-ask list", () => {
      /** The Details disclosure of a highest-mode option, or null. */
      function detailsOf(name: string): HTMLDetailsElement | null {
        return optionOf(name).querySelector(':scope > details')
      }

      function descriptionOf(name: string): string[] {
        return Array.from(detailsOf(name)?.querySelectorAll(':scope > p') ?? []).map(
          node => node.textContent ?? ''
        )
      }

      it('on an agent with settings of its own', async () => {
        const { tab } = await showTab({
          modeCeiling: 'auto',
          tools: { http_request: false, json_transform: true },
        })
        openEdit()

        const options = [
          ['Manual', 'manual'],
          ['Auto', 'auto'],
          ['Allow all', 'allow_all'],
          [FIXED_CHANNELS_ONLY_LABEL, 'fixed_channels_only'],
        ] as const
        for (const [name, mode] of options) {
          expect(within(optionOf(name)).getByText(HIGHEST_MODE_LINES[mode])).toBeInTheDocument()
        }
        expect(detailsOf(FIXED_CHANNELS_ONLY_LABEL), 'the fourth choice has none').toBeNull()
        expect(
          ['Manual', 'Auto', 'Allow all'].map(
            name => detailsOf(name)?.querySelector(':scope > summary')?.textContent
          )
        ).toEqual(['Details of Manual', 'Details of Auto', 'Details of Allow all'])
        expect(descriptionOf('Manual')).toEqual([manualDescription('http_request')])
        expect(descriptionOf('Auto')).toEqual([AUTO_DESCRIPTION])
        expect(descriptionOf('Allow all')).toEqual([ALLOW_ALL_DESCRIPTION])
        const neverAsk = detailsOf('Manual')?.querySelector(':scope > details > summary')
        expect(neverAsk?.textContent).toBe(`Tools that never ask (${neverAskTools().length})`)
        expect(detailsOf('Auto')?.querySelector('details')).toBeNull()
        tab.unmount()
      })

      it("on an inheriting agent, Manual's Skip list is the cluster default's", async () => {
        const { tab } = await showTab(undefined)
        openEdit()
        expect(descriptionOf('Manual')).toEqual([manualDescription(CLUSTER_DEFAULT_SKIP_TEXT)])
        tab.unmount()
      })
    })

    it('an emptied Telegram list shows "Manual: no one is listed" in its Result line', async () => {
      const { tab } = await showTab(SKETCH_BLOCK)
      openEdit()
      expect(resultText('Telegram')).toBe('Auto for 2 listed people, Manual for everyone else')

      typeListed('telegram', '')
      expect(resultText('Telegram')).toBe(RESULT_NONE_LISTED)
      expect(shownDirty()).toBe(true)
      expect(saveButton()).toBeEnabled()
      tab.unmount()
    })

    it('RF2 a non-mode ceiling shows Manual selected', async () => {
      const { tab } = await showTab({ modeCeiling: 'bogus' })
      openEdit()
      expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
      expect(resultText('Desktop')).toBe('Manual: the highest mode is Manual')
      expect(shownDirty()).toBe(false)
      expect(saveButton()).toBeDisabled()
      tab.unmount()
    })

    it('RF3 CRLF and comma pastes', async () => {
      const { tab } = await showTab(SKETCH_BLOCK)
      openEdit()

      // A text area hands its value over with LF line breaks, in jsdom as in
      // a browser, so the parser's own CRLF split is pinned by its unit test.
      typeListed('telegram', '123\r\n456')
      expect(listedMessages('telegram')).toEqual({ errors: [], hints: [] })
      expect(resultText('Telegram')).toBe('Auto for 2 listed people, Manual for everyone else')
      expect(saveButton()).toBeEnabled()

      typeListed('telegram', '123, 456')
      expect(listedMessages('telegram')).toEqual({
        errors: [listedLinesText([1], LISTED_ID_SPACES_ERROR)],
        hints: [listedLinesText([1], LISTED_ID_HINTS.telegram)],
      })
      expect(saveButton()).toBeDisabled()

      typeListed('telegram', '123,456')
      expect(listedMessages('telegram')).toEqual({
        errors: [],
        hints: [listedLinesText([1], LISTED_ID_HINTS.telegram)],
      })
      expect(resultText('Telegram')).toBe('Auto for 1 listed person, Manual for everyone else')
      expect(saveButton()).toBeEnabled()
      tab.unmount()
    })

    describe('rendered as the tab renders it', () => {
      const props = {
        host: 'foo',
        ownBlockCreations: 0,
        ownToolsWrite: null,
        switchEvent: null,
        onSettled: () => undefined,
      }

      it('Save waits for the newest load to settle (the Save release)', () => {
        const stored = fooAt(4, { modeCeiling: 'auto' })
        const source = { blockExists: true, generation: 4 }
        const view = render(<ModesCard {...props} loadPending source={source} stored={stored} />)
        openEdit()
        fireEvent.click(radio('Allow all'))
        expect(shownDirty()).toBe(true)
        expect(saveButton()).toBeDisabled()

        view.rerender(<ModesCard {...props} loadPending={false} source={source} stored={stored} />)
        expect(saveButton()).toBeEnabled()
        view.unmount()
      })

      it('an open, clean card says when new data changed what it showed', () => {
        const view = render(
          <ModesCard
            {...props}
            loadPending={false}
            source={{ blockExists: true, generation: 4 }}
            stored={fooAt(4, { modeCeiling: 'auto' })}
          />
        )
        openEdit()
        expect(within(card()).queryByText(CHANGED_ELSEWHERE_TEXT)).toBeNull()

        view.rerender(
          <ModesCard
            {...props}
            loadPending={false}
            source={{ blockExists: true, generation: 5 }}
            stored={fooAt(5, {
              modeCeiling: 'auto',
              channels: { slack: { allowModeChange: false } },
            })}
          />
        )
        expect(within(card()).getByText(CHANGED_ELSEWHERE_TEXT)).toBeVisible()
        expect(channelSwitch('slack').checked, 'the card shows the latest').toBe(false)
        // The next edit ends the notice.
        fireEvent.click(channelSwitch('telegram'))
        expect(within(card()).queryByText(CHANGED_ELSEWHERE_TEXT)).toBeNull()
        view.unmount()
      })

      it('a dirty card keeps quiet about changes elsewhere, while the same load on a clean card says so', () => {
        const at5 = fooAt(5, {
          modeCeiling: 'auto',
          channels: { slack: { allowModeChange: false } },
        })
        // Another writer's load: it turns Teams' switch off.
        const at6 = fooAt(6, {
          modeCeiling: 'auto',
          channels: { slack: { allowModeChange: false }, teams: { allowModeChange: false } },
        })
        const cardAt = (stored: HostResource, generation: number) => (
          <ModesCard
            {...props}
            loadPending={false}
            source={{ blockExists: true, generation }}
            stored={stored}
          />
        )

        // A dirty card: the load moves only `stored`, and the card says nothing.
        const dirty = render(cardAt(at5, 5))
        openEdit()
        fireEvent.click(channelSwitch('telegram'))
        expect(shownDirty()).toBe(true)
        dirty.rerender(cardAt(at6, 6))
        expect(within(card()).queryByText(CHANGED_ELSEWHERE_TEXT)).toBeNull()
        expect(channelSwitch('telegram').checked, 'the draft stays').toBe(false)
        expect(channelSwitch('teams').checked, 'the draft is not reseeded').toBe(true)
        dirty.unmount()

        // Partner: the same load on a clean card in Edit raises the notice.
        const clean = render(cardAt(at5, 5))
        openEdit()
        expect(shownDirty()).toBe(false)
        clean.rerender(cardAt(at6, 6))
        expect(within(card()).getByText(CHANGED_ELSEWHERE_TEXT)).toBeVisible()
        expect(channelSwitch('teams').checked, 'the clean card shows the latest').toBe(false)
        clean.unmount()
      })
    })
  })

  describe('the dialog and the save (§6.6, §6.9)', () => {
    it("the dialog's and the save's strings are spec §6.6's and §6.9's", () => {
      expect(CARD_LOOSENING_DESCRIPTION).toBe(
        'This save lets these chats run at a higher mode. Check each line before you save.'
      )
      expect(CARD_FIRST_SAVE_DESCRIPTION).toBe(
        'This save gives this agent its own approval settings, in place of the cluster default.'
      )
      expect([NOW_COLUMN_LABEL, AFTER_SAVE_COLUMN_LABEL]).toEqual(['Now', 'After save'])
      expect(CLUSTER_DEFAULT_NOW_TEXT).toBe('Depends on the cluster default (not shown here)')
      expect(addedPeopleText(['W0NEW', 'W0TWO'])).toBe('Added: W0NEW, W0TWO')
      expect(earlierRaisesNote('Auto')).toBe(
        'Chats that chose a higher mode earlier go back to it at once, up to Auto.'
      )
      expect(EMAIL_LISTED_RAISE_NOTE).toBe('Anyone who can send mail as a listed address counts.')
      expect(EMAIL_EVERYONE_RAISE_NOTE).toBe(
        'Anyone who can send mail as an address this agent accepts can raise their own chat.'
      )
      expect(CLUSTER_DEFAULT_REPLACED_NOTE).toBe(
        'This replaces the cluster default for this agent, which may have been stricter: a tool it set to Required may now run without a card.'
      )
      expect(MODES_SAVED_TOAST).toBe('Modes and channels saved.')
      expect(CARD_CONFLICT_MESSAGE).toBe(
        'These settings changed elsewhere since you opened them. Nothing was saved. Press Cancel to see the latest.'
      )
      expect(LOWERED_TO_MANUAL_SENTENCE).toBe(
        'Approvals that chats already gave apply again at Manual.'
      )
      expect(LEFT_ALLOW_ALL_SENTENCE).toBe(
        'In Telegram, Slack and Teams, calls that Allow all refused now ask in the chat.'
      )
    })

    describe('dialog gating (D4, S7)', () => {
      it('a raising draft shows the dialog, and nothing is sent until "Save these changes"', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(radio('Allow all'))
        await clickSave()

        const dialog = shownDialog()
        expect(dialog).toHaveAccessibleDescription(CARD_LOOSENING_DESCRIPTION)
        expect(
          within(dialog)
            .getAllByRole('columnheader')
            .map(node => node.textContent)
        ).toEqual([CHANNEL_COLUMN_LABEL, NOW_COLUMN_LABEL, AFTER_SAVE_COLUMN_LABEL])
        const base = { modeCeiling: 'auto' }
        const after = { modeCeiling: 'allow_all' }
        expect(dialogRows()).toEqual(
          (['rpc', 'telegram', 'slack', 'teams'] as const).map((channel, index) => ({
            channel: ['Desktop', 'Telegram', 'Slack', 'Teams'][index],
            now: resultLineOf(base, channel).text,
            after: resultLineOf(after, channel).text,
            added: null,
          }))
        )
        expect(dialogRows()[1]).toEqual({
          channel: 'Telegram',
          now: 'Auto for everyone',
          after: 'Allow all for everyone',
          added: null,
        })
        expect(dialogNotes()).toEqual([ALLOW_ALL_DESCRIPTION, earlierRaisesNote('Allow all')])
        expect(writes(fake), 'no PUT while the dialog asks').toEqual([])

        await confirmDialog()
        await waitFor(() => expect(editButton()).not.toBeNull())
        expect(cardDialog()).toBeNull()
        expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
          [true, { modeCeiling: 'allow_all' }],
        ])
        tab.unmount()
      })

      it('"Back to editing" keeps the draft and sends nothing', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(radio('Allow all'))
        await clickSave()
        expect(cardDialog()).not.toBeNull()

        backToEditing()
        await settle()
        expect(cardDialog()).toBeNull()
        expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Allow all'])
        expect(shownDirty()).toBe(true)
        expect(writes(fake)).toEqual([])
        expect(reads(fake), 'no save started').toEqual([])
        tab.unmount()
      })

      it('partner: a draft that raises nothing saves with no dialog', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(channelSwitch('slack'))
        await clickSave()

        expect(cardDialog()).toBeNull()
        await waitFor(() => expect(editButton()).not.toBeNull())
        expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
          [true, { modeCeiling: 'auto', channels: { slack: { allowModeChange: false } } }],
        ])
        tab.unmount()
      })

      describe('"Allow all, except email" chosen over a stored mode', () => {
        it.each([
          {
            from: 'manual',
            policy: 'Everyone',
            base: { modeCeiling: 'manual' },
            after: {},
            raised: ['Desktop', 'Telegram', 'Slack', 'Teams'],
          },
          {
            from: 'auto',
            policy: 'Everyone',
            base: { modeCeiling: 'auto' },
            after: {},
            raised: ['Desktop', 'Telegram', 'Slack', 'Teams'],
          },
          {
            from: 'manual',
            policy: 'Nobody (Desktop only)',
            base: { modeCeiling: 'manual', defaultPolicy: 'cli_only' },
            after: { defaultPolicy: 'cli_only' },
            raised: ['Desktop'],
          },
          {
            from: 'auto',
            policy: 'Nobody (Desktop only)',
            base: { modeCeiling: 'auto', defaultPolicy: 'cli_only' },
            after: { defaultPolicy: 'cli_only' },
            raised: ['Desktop'],
          },
        ])(
          'from $from under $policy the dialog lists each chat type that rises, and nothing is sent until it is confirmed',
          async ({ base, after, raised }) => {
            const { fake, tab } = await showTab(base)
            openEdit()
            fireEvent.click(radio(FIXED_CHANNELS_ONLY_LABEL))
            await clickSave()

            expect(dialogRows().map(row => row.channel)).toEqual(raised)
            expect(dialogRows()[0]).toEqual({
              channel: 'Desktop',
              now: resultLineOf(base, 'rpc').text,
              after: 'Each chat runs at the mode its user chose, up to Allow all',
              added: null,
            })
            expect(dialogNotes()).toEqual([ALLOW_ALL_DESCRIPTION, earlierRaisesNote('Allow all')])
            expect(writes(fake), 'no PUT while the dialog asks').toEqual([])

            await confirmDialog()
            await waitFor(() => expect(editButton()).not.toBeNull())
            expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([[true, after]])
            expect(storedApproval(fake)).toEqual(after)
            tab.unmount()
          }
        )

        it('partner: from Allow all it raises and lowers nothing: saved with no dialog and no notice', async () => {
          const { fake, tab } = await showTab({ modeCeiling: 'allow_all' })
          openEdit()
          fireEvent.click(radio(FIXED_CHANNELS_ONLY_LABEL))
          await clickSave()

          expect(cardDialog()).toBeNull()
          await waitFor(() => expect(editButton()).not.toBeNull())
          await settle()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([[true, {}]])
          expect(storedApproval(fake)).toEqual({})
          const notice = card().querySelector('.cu-host-approvals-tab__card-notice [role="status"]')
          expect(notice, 'the notice region is mounted').not.toBeNull()
          expect(noticeSentences()).toEqual([])
          tab.unmount()
        })
      })
    })

    it('D4f a first save that raises nothing ("Nobody (Desktop only)", Manual) shows the dialog with no table, writes only once confirmed, and claims only that Desktop fell to Manual (B1 Ruling 34)', async () => {
      const { fake, tab } = await showTab(undefined)
      openEdit()
      fireEvent.click(radio('Manual'))
      fireEvent.click(radio('Nobody (Desktop only)'))
      await clickSave()

      const dialog = shownDialog()
      expect(dialog).toHaveAccessibleDescription(CARD_FIRST_SAVE_DESCRIPTION)
      expect(within(dialog).queryByRole('table'), 'no row qualifies').toBeNull()
      expect(dialogNotes()).toEqual([CLUSTER_DEFAULT_REPLACED_NOTE])
      expect(writes(fake)).toEqual([])

      await confirmDialog()
      await waitFor(() => expect(editButton()).not.toBeNull())
      await settle()
      expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
        [true, { defaultPolicy: 'cli_only', modeCeiling: 'manual' }],
      ])
      // Before a first save Desktop could go up to Allow all; Telegram, Slack
      // and Teams read the cluster default, so no sentence names them.
      expect(noticeSentences()).toEqual([LOWERED_TO_MANUAL_SENTENCE])
      tab.unmount()
    })

    describe('U30 (D4f, B1 Ruling 34) a first save', () => {
      it('with "Everyone" and no stored ceiling shows the dialog with its three lines, and the write log is empty until it is confirmed', async () => {
        const { fake, tab } = await showTab(undefined)
        openEdit()
        expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual([FIXED_CHANNELS_ONLY_LABEL])
        fireEvent.click(radio('Everyone'))
        await clickSave()

        expect(dialogRows().map(row => [row.channel, row.now])).toEqual([
          ['Telegram', CLUSTER_DEFAULT_NOW_TEXT],
          ['Slack', CLUSTER_DEFAULT_NOW_TEXT],
          ['Teams', CLUSTER_DEFAULT_NOW_TEXT],
        ])
        expect(writes(fake)).toEqual([])
        await confirmDialog()
        await waitFor(() => expect(editButton()).not.toBeNull())
        expect(writes(fake).map(entry => entry.applied)).toEqual([true])
        tab.unmount()
      })

      it('whose draft keeps Telegram, Slack and Teams below Allow all shows no Allow-all sentence in its notice', async () => {
        const { fake, tab } = await showTab(undefined)
        openEdit()
        fireEvent.click(radio('Everyone'))
        fireEvent.click(radio('Auto'))
        await saveThrough()

        expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
          [true, { defaultPolicy: 'channel_users', modeCeiling: 'auto' }],
        ])
        expect(noticeSentences()).not.toContain(LEFT_ALLOW_ALL_SENTENCE)
        expect(noticeSentences()).toEqual([])
        tab.unmount()
      })

      it('partner: the same change on an agent that stored Allow all shows it', async () => {
        const { fake, tab } = await showTab({
          modeCeiling: 'allow_all',
          defaultPolicy: 'channel_users',
        })
        openEdit()
        fireEvent.click(radio('Everyone'))
        fireEvent.click(radio('Auto'))
        await saveThrough()

        expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
          [true, { defaultPolicy: 'channel_users', modeCeiling: 'auto' }],
        ])
        expect(noticeSentences()).toEqual([LEFT_ALLOW_ALL_SENTENCE])
        tab.unmount()
      })
    })

    it('U31 (D4f) a first save with "Everyone" lists Telegram, Slack and Teams over the cluster default, with its note', async () => {
      const { fake, tab } = await showTab(undefined)
      openEdit()
      expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual([FIXED_CHANNELS_ONLY_LABEL])
      fireEvent.click(radio('Everyone'))
      await clickSave()

      expect(shownDialog()).toHaveAccessibleDescription(CARD_LOOSENING_DESCRIPTION)
      expect(dialogRows()).toEqual(
        ['Telegram', 'Slack', 'Teams'].map(channel => ({
          channel,
          now: CLUSTER_DEFAULT_NOW_TEXT,
          after: 'Allow all for everyone',
          added: null,
        }))
      )
      expect(dialogNotes()).toEqual([ALLOW_ALL_DESCRIPTION, CLUSTER_DEFAULT_REPLACED_NOTE])
      expect(writes(fake)).toEqual([])

      await confirmDialog()
      await waitFor(() => expect(editButton()).not.toBeNull())
      expect(writes(fake).map(sent)).toEqual([{ defaultPolicy: 'channel_users' }])
      tab.unmount()
    })

    it('U34 (B23) a swap of one listed person for another shows the row with equal lines and "Added:"', async () => {
      const { fake, tab } = await showTab({
        modeCeiling: 'auto',
        defaultPolicy: 'designated_approvers',
        channels: { slack: { approvers: ['U0OLD'] } },
      })
      openEdit()
      typeListed('slack', 'W0NEW')
      await clickSave()

      const line = 'Auto for 1 listed person, Manual for everyone else'
      expect(dialogRows()).toEqual([
        { channel: 'Slack', now: line, after: line, added: addedPeopleText(['W0NEW']) },
      ])
      expect(dialogNotes()).toEqual([AUTO_DESCRIPTION])
      await confirmDialog()
      await waitFor(() => expect(editButton()).not.toBeNull())
      expect((sent(writes(fake)[0]).channels as Record<string, Block>).slack).toEqual({
        approvers: ['W0NEW'],
      })
      tab.unmount()
    })

    describe("the dialog's notes (§6.6)", () => {
      it('email reaching Auto under "Only listed people": Auto\'s description, the earlier-raise line and the listed-address note', async () => {
        const { tab } = await showTab({
          modeCeiling: 'auto',
          defaultPolicy: 'designated_approvers',
          channels: { email: { approvers: ['ana@example.com'] } },
        })
        openEdit()
        fireEvent.click(channelSwitch('email'))
        await clickSave()

        expect(dialogRows().map(row => row.channel)).toEqual(['Email'])
        expect(dialogNotes()).toEqual([
          AUTO_DESCRIPTION,
          earlierRaisesNote('Auto'),
          EMAIL_LISTED_RAISE_NOTE,
        ])
        tab.unmount()
      })

      it('under "Everyone" the email note is the accepted-address sentence', async () => {
        const { tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(channelSwitch('email'))
        await clickSave()

        expect(dialogRows().map(row => row.channel)).toEqual(['Email'])
        expect(dialogNotes()).toEqual([
          AUTO_DESCRIPTION,
          earlierRaisesNote('Auto'),
          EMAIL_EVERYONE_RAISE_NOTE,
        ])
        tab.unmount()
      })

      it('a Desktop-only rise shows the earlier-raise line and no email note', async () => {
        const { tab } = await showTab({ modeCeiling: 'auto', channels: FIXED_CHANNELS_OFF })
        openEdit()
        fireEvent.click(radio('Allow all'))
        await clickSave()

        expect(dialogRows().map(row => row.channel)).toEqual(['Desktop'])
        expect(dialogNotes()).toEqual([ALLOW_ALL_DESCRIPTION, earlierRaisesNote('Allow all')])
        tab.unmount()
      })

      it('partner: a Telegram-only rise shows neither line', async () => {
        const { tab } = await showTab({
          modeCeiling: 'auto',
          channels: { telegram: { allowModeChange: false } },
        })
        openEdit()
        fireEvent.click(channelSwitch('telegram'))
        await clickSave()

        expect(dialogRows().map(row => row.channel)).toEqual(['Telegram'])
        expect(dialogNotes()).toEqual([AUTO_DESCRIPTION])
        tab.unmount()
      })
    })

    it('U17 (B14) while saving every control is disabled; two Save presses or two confirms in one tick send one PUT', async () => {
      const { fake, tab } = await showTab(SKETCH_BLOCK)
      openEdit()
      fireEvent.click(channelSwitch('slack'))
      const put = fake.hold({ method: 'PUT', path: FOO })
      const save = saveButton()
      await act(async () => {
        save.click()
        save.click()
      })
      await act(async () => {
        await put.arrived
      })

      expect(saveButton()).toBeDisabled()
      expect(cancelButton()).toBeDisabled()
      const controls = [
        ...within(card()).getAllByRole('radio'),
        ...within(card()).getAllByRole('checkbox'),
        ...within(card()).getAllByRole('textbox'),
      ]
      expect(controls.length).toBeGreaterThan(10)
      for (const control of controls) expect(control).toBeDisabled()
      await act(async () => {
        put.deliverNow()
      })
      await waitFor(() => expect(editButton()).not.toBeNull())
      await settle()
      expect(writes(fake), 'two presses, one PUT').toHaveLength(1)

      // Through the dialog: two presses of its confirm in one tick.
      openEdit()
      fireEvent.click(radio('Allow all'))
      await clickSave()
      const confirm = within(shownDialog()).getByRole('button', { name: LOOSENING_CONFIRM_LABEL })
      await act(async () => {
        confirm.click()
        confirm.click()
      })
      await waitFor(() => expect(editButton()).not.toBeNull())
      await settle()
      expect(
        writes(fake).map(entry => entry.applied),
        'two confirms, one PUT'
      ).toEqual([true, true])
      tab.unmount()
    })

    it("conflict then Cancel: the read view shows the other writer's value with no reload", async () => {
      const { fake, tab } = await showTab({ modeCeiling: 'auto' })
      openEdit()
      fireEvent.click(channelSwitch('telegram'))
      fake.writeExternal('foo', spec => {
        spec.approval = { modeCeiling: 'auto', channels: { slack: { allowModeChange: false } } }
      })
      // The positive partner: a load brings the other writer's value before Save.
      await act(async () => {
        notifyHostChanged('foo')
      })
      await waitFor(() => expect(saveButton()).toBeEnabled())
      expect(detailLoads(fake), 'the first load and the notice load').toHaveLength(2)
      expect(channelSwitch('slack').checked, 'a load never moves a dirty draft').toBe(true)

      await clickSave()
      await waitFor(() => expect(cardMessage(), 'the conflict stop').not.toBeNull())
      expect(cardMessage()?.textContent).toBe(CARD_CONFLICT_MESSAGE)
      await settle()
      expect(writes(fake)).toEqual([])
      expect(reads(fake), "the save's fresh read").toHaveLength(1)
      const loadsAtCancel = detailLoads(fake).length

      fireEvent.click(cancelButton())
      expect(resultText('Slack')).toBe(RESULT_SWITCH_OFF)
      expect(resultText('Telegram')).toBe('Auto for everyone')
      expect(cardMessage(), 'Cancel ends the stop').toBeNull()
      expect(detailLoads(fake), 'no load between Cancel and the read view').toHaveLength(
        loadsAtCancel
      )
      tab.unmount()
    })

    describe('the notice under the title (§6.9 step 10)', () => {
      it('lowering notes: Auto to Manual says approvals apply again at Manual', async () => {
        const { tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(radio('Manual'))
        await saveThrough()
        expect(noticeSentences()).toEqual([LOWERED_TO_MANUAL_SENTENCE])
        tab.unmount()
      })

      it('lowering notes: no stored ceiling to Auto says Allow all calls now ask in the chat', async () => {
        const { fake, tab } = await showTab({ defaultPolicy: 'channel_users' })
        openEdit()
        fireEvent.click(radio('Auto'))
        await clickSave()
        expect(cardDialog(), 'every chat type but email goes down to Auto').toBeNull()
        await waitFor(() => expect(editButton()).not.toBeNull())
        await settle()
        expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
          [true, { defaultPolicy: 'channel_users', modeCeiling: 'auto' }],
        ])
        expect(noticeSentences()).toEqual([LEFT_ALLOW_ALL_SENTENCE])
        tab.unmount()
      })

      it('lowering notes partner: a raise shows neither', async () => {
        const { tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(radio('Allow all'))
        await saveThrough()
        const notice = card().querySelector('.cu-host-approvals-tab__card-notice [role="status"]')
        expect(notice, 'the notice region is mounted').not.toBeNull()
        expect(notice).toBeEmptyDOMElement()
        tab.unmount()
      })

      describe('U18 (B15, D11) each approval warning code alone shows its sentence, through the loads, until the next Edit', () => {
        it.each([
          {
            code: 'approval_ceiling_lowered',
            approval: { modeCeiling: 'allow_all', channels: FIXED_CHANNELS_OFF },
            change: () => fireEvent.click(radio('Auto')),
            choices: { activeFixedModeChannels: ['foo'] },
            sentence: () => APPROVAL_LOWERED_SENTENCE,
          },
          {
            code: 'approval_policy_restricted',
            approval: { modeCeiling: 'auto', channels: FIXED_CHANNELS_OFF },
            change: () => fireEvent.click(radio('Nobody (Desktop only)')),
            choices: { activeFixedModeChannels: ['foo'] },
            sentence: () => APPROVAL_LOWERED_SENTENCE,
          },
          {
            // Slack already runs at Manual under "Nobody", so the switch
            // lowers no outcome: the warning's sentence is the notice's only.
            code: 'approval_channel_capped',
            approval: { modeCeiling: 'auto', defaultPolicy: 'cli_only' },
            change: () => fireEvent.click(channelSwitch('slack')),
            choices: { activeFixedModeChannels: ['foo'] },
            sentence: () => APPROVAL_LOWERED_SENTENCE,
          },
          {
            code: 'approval_channels_unchecked',
            approval: { modeCeiling: 'allow_all', channels: FIXED_CHANNELS_OFF },
            change: () => fireEvent.click(radio('Auto')),
            choices: { failedChannelLists: ['foo'] },
            sentence: () => APPROVAL_UNCHECKED_SENTENCE,
          },
        ])('$code', async ({ code, approval, change, choices, sentence }) => {
          const { fake, tab } = await showTab(approval, choices)
          openEdit()
          change()
          await saveThrough()

          const answer = writes(fake)[0].response?.body as { warnings?: Array<{ code: string }> }
          expect(answer.warnings?.map(warning => warning.code)).toEqual([code])
          expect(noticeSentences()).toEqual([sentence()])
          // The save's own refresh ran; a further Host-changed load keeps it.
          const loads = detailLoads(fake).length
          expect(loads, 'the first load and the save’s refresh').toBe(2)
          await act(async () => {
            notifyHostChanged('foo')
          })
          await settle()
          expect(detailLoads(fake)).toHaveLength(loads + 1)
          expect(noticeSentences()).toEqual([sentence()])

          openEdit()
          expect(noticeSentences(), 'the next Edit clears it').toEqual([])
          tab.unmount()
        })

        it('partner: a save whose answer carries no warning shows no notice', async () => {
          const { fake, tab } = await showTab(
            { modeCeiling: 'auto' },
            { activeFixedModeChannels: ['foo'] }
          )
          openEdit()
          fireEvent.click(radio('Allow all'))
          await saveThrough()
          expect(writes(fake).map(entry => entry.response?.status)).toEqual([200])
          expect(
            (writes(fake)[0].response?.body as { warnings?: unknown }).warnings
          ).toBeUndefined()
          expect(noticeSentences()).toEqual([])
          tab.unmount()
        })
      })

      it.each([
        [
          'host-kubectl-applied',
          [
            APPROVAL_LOWERED_SENTENCE,
            LEFT_ALLOW_ALL_SENTENCE,
            manifestBannerText('Highest mode: Allow all; Policy: Everyone'),
          ],
        ],
        ['host-control-ui-edited', [APPROVAL_LOWERED_SENTENCE, LEFT_ALLOW_ALL_SENTENCE]],
      ])(
        'manifest notice: on %s a save with a warning shows the sentences, and the manifest warning only where a manifest sets them',
        async (fixture, expected) => {
          const { tab } = await showTab(undefined, {
            foo: fooFrom(fixture),
            activeFixedModeChannels: ['foo'],
          })
          openEdit()
          expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Allow all'])
          fireEvent.click(radio('Auto'))
          await saveThrough()
          expect(noticeSentences()).toEqual(expected)
          tab.unmount()
        }
      )

      it('manifest notice partner: a save with no sentence of its own adds no manifest warning', async () => {
        const { fake, tab } = await showTab(undefined, {
          foo: fooFrom('host-kubectl-applied'),
          activeFixedModeChannels: ['foo'],
        })
        openEdit()
        // Email on: a rise, with no warning and no lowering.
        fireEvent.click(channelSwitch('email'))
        await saveThrough()
        expect(writes(fake).map(entry => entry.applied)).toEqual([true])
        expect(noticeSentences()).toEqual([])
        tab.unmount()
      })

      it("security m-4: the manifest warning comes from the save's own read when the answer shows no Apply ownership", async () => {
        // The apiserver moves a field's ownership to the manager whose Update
        // changed it, so control-api's replace can take `f:approval` from the
        // Apply entry. The answer here is the recorded Control UI-edited Host
        // (its managedFields hold Update entries only), at Auto, as the
        // switch's m-4 test answers it.
        const { fake, tab } = await showTab(undefined, { foo: fooFrom('host-server-side-applied') })
        openEdit()
        expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Allow all'])
        fireEvent.click(radio('Auto'))
        const put = fake.hold({ method: 'PUT', path: FOO })
        await clickSave()
        await act(async () => {
          await put.arrived
        })
        const edited = fooFrom('host-control-ui-edited')
        await act(async () => {
          put.respondWith(200, {
            ...edited,
            spec: {
              ...edited.spec,
              approval: { ...(edited.spec.approval as Block), modeCeiling: 'auto' },
            },
          })
        })
        await waitFor(() => expect(editButton()).not.toBeNull())
        await settle()

        expect(noticeSentences()).toEqual([LEFT_ALLOW_ALL_SENTENCE, manifestBannerText(null)])
        tab.unmount()
      })

      it('security m-4 through the re-read: a save decided by step 13 keeps the manifest warning its own read showed', async () => {
        // The PUT is applied but its answer is lost; the re-read then shows the
        // ownership the write moved, as the recorded Control UI-edited Host.
        const { fake, tab } = await showTab(undefined, { foo: fooFrom('host-server-side-applied') })
        openEdit()
        fireEvent.click(radio('Auto'))
        const put = fake.hold({ method: 'PUT', path: FOO })
        void put.arrived.then(() => put.dropResponse())
        // The save's fresh read is the next GET of foo; its re-read is the second.
        const reread = fake.hold({ method: 'GET', path: FOO, nth: 2 })
        const edited = fooFrom('host-control-ui-edited')
        void reread.arrived.then(() =>
          reread.respondWith(200, {
            ...edited,
            spec: {
              ...edited.spec,
              approval: { ...(edited.spec.approval as Block), modeCeiling: 'auto' },
            },
          })
        )
        await clickSave()
        await waitFor(() => expect(editButton()).not.toBeNull())
        await settle()

        expect(writes(fake).map(entry => [entry.applied, entry.delivered])).toEqual([[true, false]])
        expect(reads(fake), 'the fresh read and the re-read').toHaveLength(2)
        expect(noticeSentences()).toEqual([LEFT_ALLOW_ALL_SENTENCE, manifestBannerText(null)])
        tab.unmount()
      })
    })

    describe('each stop shows its message with focus on the banner, draft kept', () => {
      /** Edit, change, Save (and confirm when asked); then the card's banner. */
      async function stopWith(change: () => void): Promise<HTMLElement> {
        openEdit()
        change()
        await clickSave()
        if (cardDialog()) await confirmDialog()
        await waitFor(() => expect(cardMessage()).not.toBeNull())
        await settle()
        return cardMessage() as HTMLElement
      }

      function expectEditKept(): void {
        expect(editButton(), 'still in Edit').toBeNull()
        expect(shownDirty(), 'the draft is kept').toBe(true)
      }

      it('conflict', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        const banner = await stopWith(() => {
          fireEvent.click(channelSwitch('telegram'))
          fake.writeExternal('foo', spec => {
            spec.approval = { modeCeiling: 'auto', channels: { slack: { allowModeChange: false } } }
          })
        })
        expect(banner.textContent).toBe(CARD_CONFLICT_MESSAGE)
        expect(banner).toHaveFocus()
        expect(channelSwitch('telegram').checked).toBe(false)
        expectEditKept()
        expect(writes(fake)).toEqual([])
        tab.unmount()
      })

      it('created_elsewhere', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        const banner = await stopWith(() => {
          fireEvent.click(channelSwitch('telegram'))
          fake.writeExternal('foo', spec => {
            delete spec.approval
          })
        })
        expect(banner.textContent).toBe(APPROVAL_CREATED_ELSEWHERE_MESSAGE)
        expect(banner).toHaveFocus()
        expectEditKept()
        expect(writes(fake)).toEqual([])
        tab.unmount()
      })

      it('switch_ran: "Set to Manual now" running at Save stops a raise, claiming no outcome of the run', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        // The switch's read is the next GET of foo; the card's own read follows it.
        const switchRead = fake.hold({ method: 'GET', path: FOO })
        await clickSetToManual()
        await act(async () => {
          await switchRead.arrived
        })
        const banner = await stopWith(() => fireEvent.click(radio('Allow all')))

        expect(banner.textContent).toBe(SWITCH_RAN_MESSAGE)
        expect(banner).toHaveFocus()
        expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Allow all'])
        expectEditKept()
        expect(writes(fake), 'no card PUT').toEqual([])
        expect(reads(fake), "the switch's read and the card's").toHaveLength(2)
        // The run then fails; the card still claims nothing of it.
        await act(async () => {
          switchRead.respondWith(PUT_403.status, PUT_403.body)
        })
        await waitFor(() => expect(offSwitchResult()).not.toBeNull())
        expect(cardMessage()?.textContent).toBe(SWITCH_RAN_MESSAGE)
        tab.unmount()
      })

      it('unsupported: the older-CRD message', async () => {
        const { fake, tab } = await showTab({ defaultPolicy: 'cli_only' }, { crd: 'v0.12.1' })
        const banner = await stopWith(() => {
          fireEvent.click(radio('Auto'))
          fireEvent.click(radio('Everyone'))
        })
        expect(banner.textContent).toBe(fieldsUnsupportedMessage(['spec.approval.modeCeiling']))
        expect(banner).toHaveFocus()
        expectEditKept()
        expect(writes(fake).map(entry => [entry.applied, entry.response?.status])).toEqual([
          [false, 422],
        ])
        tab.unmount()
      })

      it('refused: each field with its message', async () => {
        const { fake, tab } = await showTab(
          { modeCeiling: 'auto' },
          { spec: { model: { name: 'claude-sonnet-4-6' } } }
        )
        const banner = await stopWith(() => fireEvent.click(radio('Manual')))
        const errors = (
          writes(fake)[0].response?.body as {
            errors: Array<{ field: string; message: string }>
          }
        ).errors
        expect(errors.map(error => error.field)).toEqual(['spec.model.provider'])
        expect(banner.querySelector('p')?.textContent).toBe(SAVE_REFUSED_TEXT)
        expect(Array.from(banner.querySelectorAll('li')).map(node => node.textContent)).toEqual(
          errors.map(({ field, message }) => `${field}: ${message}`)
        )
        expect(banner).toHaveFocus()
        expectEditKept()
        tab.unmount()
      })

      it('error, with Retry, which saves the draft again', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        const put = fake.hold({ method: 'PUT', path: FOO })
        void put.arrived.then(() => put.respondWith(PUT_403.status, PUT_403.body))
        const banner = await stopWith(() => fireEvent.click(radio('Manual')))

        expect(banner.querySelector('p')?.textContent).toBe(clientMessage(PUT_403))
        expect(banner).toHaveFocus()
        expectEditKept()
        const retry = within(banner).getByRole('button', { name: RETRY_LABEL })
        await waitFor(() => expect(retry).toBeEnabled())
        await act(async () => {
          fireEvent.click(retry)
        })
        await waitFor(() => expect(editButton()).not.toBeNull())
        expect(writes(fake).map(entry => entry.response?.status)).toEqual([403, 200])
        expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
        tab.unmount()
      })

      it('Retry waits for the load that follows the failed save', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        const load = fake.hold({ method: 'GET', path: FOO_DETAIL })
        const put = fake.hold({ method: 'PUT', path: FOO })
        void put.arrived.then(() => put.respondWith(PUT_403.status, PUT_403.body))
        const banner = await stopWith(() => fireEvent.click(radio('Manual')))
        await act(async () => {
          await load.arrived
        })

        const retry = within(banner).getByRole('button', { name: RETRY_LABEL })
        expect(retry).toBeDisabled()
        await act(async () => {
          fireEvent.click(retry)
        })
        expect(writes(fake).map(entry => entry.response?.status)).toEqual([403])
        expect(detailLoads(fake).map(entry => entry.delivered)).toEqual([true, false])

        await act(async () => {
          load.deliverNow()
        })
        await waitFor(() => expect(retry).toBeEnabled())
        await act(async () => {
          fireEvent.click(retry)
        })
        await waitFor(() => expect(editButton()).not.toBeNull())
        expect(writes(fake).map(entry => entry.response?.status)).toEqual([403, 200])
        tab.unmount()
      })

      it("reconfirm (row B5): the dialog asks again with the lines and the cells of the write's own pair", async () => {
        // No scenario reaches it (step 4 leaves the lines unchanged; spec row
        // B5, hardening), so the save answers it here. Its pair differs from
        // the card's base (Auto) and its draft (Allow all).
        const before = { modeCeiling: 'manual' }
        const after = { modeCeiling: 'auto', channels: { email: { allowModeChange: true } } }
        const lines = cardLooseningLines({ before, after })
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(radio('Allow all'))
        await clickSave()
        expect(dialogRows()[0].after, 'the first dialog: base to draft').toBe(
          resultLineOf({ modeCeiling: 'allow_all' }, 'rpc').text
        )
        const save = vi
          .spyOn(approvalSave, 'saveSettings')
          .mockResolvedValueOnce({ kind: 'reconfirm', lines, before, after })
        try {
          await confirmDialog()
          await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
        } finally {
          save.mockRestore()
        }

        expect(dialogRows()).toEqual(
          (['rpc', 'telegram', 'slack', 'teams', 'email'] as const).map((channel, index) => ({
            channel: ['Desktop', 'Telegram', 'Slack', 'Teams', 'Email'][index],
            now: resultLineOf(before, channel).text,
            after: resultLineOf(after, channel).text,
            added: null,
          }))
        )
        expect(dialogRows()[0]).toEqual({
          channel: 'Desktop',
          now: 'Manual: the highest mode is Manual',
          after: 'Each chat runs at the mode its user chose, up to Auto',
          added: null,
        })
        expect(within(shownDialog()).queryByText(RAISE_GUARD_LINE)).toBeNull()
        expect(cardMessage(), 'no banner').toBeNull()
        expect(writes(fake)).toEqual([])
        tab.unmount()
      })

      it('gave_up: the agent kept changing', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        for (const nth of [1, 2, 3]) {
          const put = fake.hold({ method: 'PUT', path: FOO, nth })
          void put.arrived.then(() => {
            fake.bumpVersion('foo', 'status')
            put.deliverNow()
          })
        }
        const banner = await stopWith(() => fireEvent.click(radio('Manual')))

        expect(banner.textContent).toBe('The agent kept changing while saving. Try again.')
        expect(banner).toHaveFocus()
        expectEditKept()
        expect(writes(fake).map(entry => entry.response?.status)).toEqual([409, 409, 409])
        tab.unmount()
      })

      it('generation_moved shows no banner and asks again at once, with the raise guard line above the table', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(radio('Allow all'))
        await clickSave()
        expect(within(shownDialog()).queryByText(RAISE_GUARD_LINE)).toBeNull()
        // A spec change outside the card's settings, which no load brought.
        fake.writeExternal('foo', spec => {
          spec.contextRef = 'ctx-b'
        })
        await confirmDialog()
        await waitFor(() => expect(within(shownDialog()).getByText(RAISE_GUARD_LINE)).toBeVisible())

        expect(cardMessage(), 'no banner').toBeNull()
        expect(writes(fake), 'nothing written').toEqual([])
        const guard = within(shownDialog()).getByText(RAISE_GUARD_LINE)
        const table = within(shownDialog()).getByRole('table')
        expect(guard.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(dialogRows().map(row => row.channel)).toEqual([
          'Desktop',
          'Telegram',
          'Slack',
          'Teams',
        ])
        expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Allow all'])

        // Confirming starts a new save, at the read's generation.
        await confirmDialog()
        await waitFor(() => expect(editButton()).not.toBeNull())
        expect(writes(fake).map(entry => entry.applied)).toEqual([true])
        expect((storedApproval(fake) as Block).modeCeiling).toBe('allow_all')
        tab.unmount()
      })

      it('after a raise-guard stop, "Back to editing" keeps the draft and gives Save the focus; the next Save lands at the new base generation', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(radio('Allow all'))
        await clickSave()
        fake.writeExternal('foo', spec => {
          spec.contextRef = 'ctx-b'
        })
        await confirmDialog()
        await waitFor(() => expect(within(shownDialog()).getByText(RAISE_GUARD_LINE)).toBeVisible())

        // The guard reopened the dialog after a save the admin confirmed, so
        // no opener holds the focus to hand back: the card gives it to Save.
        backToEditing()
        await settle()
        expect(cardDialog()).toBeNull()
        expect(saveButton()).toHaveFocus()
        expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Allow all'])
        expect(writes(fake)).toEqual([])

        // The stop moved the card's base generation (applyGuardStop): this
        // Save asks once, with no guard line, and lands.
        await clickSave()
        expect(within(shownDialog()).queryByText(RAISE_GUARD_LINE)).toBeNull()
        await confirmDialog()
        await waitFor(() => expect(editButton()).not.toBeNull())
        expect(writes(fake).map(entry => entry.applied)).toEqual([true])
        expect(reads(fake), 'the stopped read and the landing one').toHaveLength(2)
        tab.unmount()
      })

      it("B1 Ruling 33: the guard-reopened save keeps the original Save's switch mark, so a switch run that started meanwhile still stops it", async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(radio('Allow all'))
        // Save: the mark is taken here, with no switch run in this tab.
        await clickSave()
        fake.writeExternal('foo', spec => {
          spec.contextRef = 'ctx-b'
        })
        const cardRead = fake.hold({ method: 'GET', path: FOO })
        await confirmDialog()
        await act(async () => {
          await cardRead.arrived
        })
        // This tab's switch starts, and fails, while the save waits at its read.
        const switchRead = fake.hold({ method: 'GET', path: FOO })
        await clickSetToManual()
        await act(async () => {
          await switchRead.arrived
          switchRead.respondWith(PUT_403.status, PUT_403.body)
        })
        await waitFor(() => expect(offSwitchResult()).not.toBeNull())
        // The read finds the other writer's spec change: the guard asks again.
        await act(async () => {
          cardRead.deliverNow()
        })
        await waitFor(() => expect(within(shownDialog()).getByText(RAISE_GUARD_LINE)).toBeVisible())

        await confirmDialog()
        await waitFor(() => expect(cardMessage(), 'the switch-ran stop').not.toBeNull())
        expect(cardMessage()?.textContent).toBe(SWITCH_RAN_MESSAGE)
        expect(writes(fake), 'no card PUT').toEqual([])
        expect(reads(fake), "the card's two reads and the switch's").toHaveLength(3)
        tab.unmount()
      })
    })

    it('not_stored closes the edit', async () => {
      const { fake, tab } = await showTab(
        { defaultPolicy: 'cli_only' },
        { crd: 'v0.12.1', ignoresStrictFieldValidation: true }
      )
      openEdit()
      fireEvent.click(channelSwitch('teams'))
      await clickSave()
      await waitFor(() => expect(cardMessage()).not.toBeNull())
      await settle()

      const banner = cardMessage() as HTMLElement
      expect(Array.from(banner.querySelectorAll('p')).map(node => node.textContent)).toEqual([
        notStoredMessage(['channels.teams.allowModeChange']),
        storedNowText(['channels.teams.allowModeChange'], {
          'channels.teams.allowModeChange': true,
        }),
      ])
      expect(storedNowText(['modeCeiling'], { modeCeiling: null })).toBe(
        'Stored now: modeCeiling: not set'
      )
      expect(banner).toHaveFocus()
      expect(
        writes(fake).map(entry => [entry.applied, entry.response?.status]),
        'the PUT was stored without the field'
      ).toEqual([[true, 200]])
      expect(editButton(), 'the read view').not.toBeNull()
      expect(within(card()).queryByRole('button', { name: SAVE_LABEL })).toBeNull()
      tab.unmount()
    })

    describe('B1 Ruling 63: a save that may not have applied leaves Edit, as the per-tool section does (§6.9 step 13)', () => {
      const MAYBE = 'The save may not have applied. Reload to check.'

      /**
       * Holds the save's PUT and its re-read: the PUT is applied but its
       * answer is lost, and the re-read fails too, so the save ends `maybe`.
       * The save's fresh read is the next GET of foo; its re-read is the second.
       */
      function loseAnswerAndReread(fake: FakeControlApi): void {
        const put = fake.hold({ method: 'PUT', path: FOO })
        void put.arrived.then(() => put.dropResponse())
        const reread = fake.hold({ method: 'GET', path: FOO, nth: 2 })
        void reread.arrived.then(() => reread.dropResponse())
      }

      it('maybe on a first save whose PUT landed: the card leaves Edit with the message, its read view loads the stored block, and the next Edit and Save land with no "created elsewhere"', async () => {
        const { fake, tab } = await showTab(undefined)
        expect(screen.getByText(INHERITING_BANNER_TEXT)).toBeVisible()
        openEdit()
        fireEvent.click(radio('Auto'))
        fireEvent.click(radio('Everyone'))
        await clickSave()
        loseAnswerAndReread(fake)
        const loadsBefore = detailLoads(fake).length
        await confirmDialog()
        await waitFor(() => expect(cardMessage()).not.toBeNull())
        await settle()

        expect(cardMessage()?.textContent).toBe(MAYBE)
        expect(cardMessage()).toHaveFocus()
        expect(editButton(), 'out of Edit').not.toBeNull()
        expect(writes(fake).map(entry => [entry.applied, entry.delivered])).toEqual([[true, false]])
        expect(storedApproval(fake), 'the write landed').toEqual({
          defaultPolicy: 'channel_users',
          modeCeiling: 'auto',
        })
        expect(detailLoads(fake).length, 'a load after the outcome').toBeGreaterThan(loadsBefore)
        expect(screen.queryByText(INHERITING_BANNER_TEXT), 'the load shows the block').toBeNull()
        expect(rowValue('Highest mode')).toBe('Auto')
        expect(tab.toasts(), 'no toast: the card shows the outcome').toEqual([])

        // The next Edit starts from the block the load shows: Manual lowers
        // only, so nothing asks, and the save lands on that base.
        openEdit()
        expect(cardMessage(), 'Edit clears the message').toBeNull()
        fireEvent.click(radio('Manual'))
        await saveThrough()
        expect(cardMessage(), 'no stop').toBeNull()
        expect(screen.queryByText(APPROVAL_CREATED_ELSEWHERE_MESSAGE)).toBeNull()
        expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
          [true, { defaultPolicy: 'channel_users', modeCeiling: 'auto' }],
          [true, { defaultPolicy: 'channel_users', modeCeiling: 'manual' }],
        ])
        expect(rowValue('Highest mode')).toBe('Manual')
        tab.unmount()
      })

      it('partner: maybe on a save over settings of its own, whose PUT landed, leaves Edit too, and the read view loads what is stored', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(radio('Manual'))
        loseAnswerAndReread(fake)
        await clickSave()
        await waitFor(() => expect(cardMessage()).not.toBeNull())
        await settle()

        expect(cardMessage()?.textContent).toBe(MAYBE)
        expect(cardMessage()).toHaveFocus()
        expect(editButton(), 'out of Edit').not.toBeNull()
        expect(writes(fake).map(entry => [entry.applied, entry.delivered])).toEqual([[true, false]])
        expect(storedApproval(fake), 'the write landed').toEqual({ modeCeiling: 'manual' })
        expect(rowValue('Highest mode')).toBe('Manual')
        tab.unmount()
      })

      it('maybe: the save may not have applied', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        const put = fake.hold({ method: 'PUT', path: FOO })
        void put.arrived.then(() => put.respondWith(DETAIL_500.status, DETAIL_500.body))
        openEdit()
        fireEvent.click(radio('Manual'))
        await clickSave()
        await waitFor(() => expect(cardMessage()).not.toBeNull())
        await settle()
        const banner = cardMessage() as HTMLElement

        expect(banner.textContent).toBe('The save may not have applied. Reload to check.')
        expect(banner).toHaveFocus()
        expect(editButton(), 'out of Edit').not.toBeNull()
        expect(reads(fake), 'the fresh read and the re-read').toHaveLength(2)
        tab.unmount()
      })
    })

    describe('B10 a save no card on screen can show goes to the root toast, naming the agent', () => {
      /** Root toasts emitted while `run` runs, with their options. */
      async function rootToastsDuring(run: () => Promise<void>): Promise<unknown[][]> {
        const emitted: unknown[][] = []
        const unsubscribe = subscribeRootToast((message, options) => {
          emitted.push([message, options])
        })
        try {
          await run()
        } finally {
          unsubscribe()
        }
        return emitted
      }

      it('U14 a card save that settles after the tab was left: root toast, nothing in the tab, the notice fired', async () => {
        // A change that moves no outcome: no dialog, no warning and no lowering.
        const { fake, tab } = await showTab({ modeCeiling: 'manual' })
        openEdit()
        fireEvent.click(channelSwitch('slack'))
        const put = fake.hold({ method: 'PUT', path: FOO })
        await clickSave()
        await act(async () => {
          await put.arrived
        })
        const notices = vi.fn()
        subscribeHostChanged('foo', notices)

        const emitted = await rootToastsDuring(async () => {
          tab.leave()
          await act(async () => {
            put.deliverNow()
          })
          await waitFor(() => expect(writes(fake)[0].delivered).toBe(true))
          await settle()
        })

        const saved = 'Modes and channels saved for agent foo.'
        expect(emitted).toEqual([[saved, { tone: 'success' }]])
        expect(tab.toasts(), 'no toast of the tab').toEqual([saved])
        expect(tab.toasts()).not.toContain(MODES_SAVED_TOAST)
        expect(notices, 'the Host-changed notice').toHaveBeenCalledTimes(1)
        expect(storedApproval(fake)).toEqual({
          modeCeiling: 'manual',
          channels: { slack: { allowModeChange: false } },
        })
        tab.unmount()
      })

      it('U14 (L6) a capping save that settles after the tab was left carries its warning and lowering sentences', async () => {
        const { fake, tab } = await showTab(
          { modeCeiling: 'auto' },
          { activeFixedModeChannels: ['foo'] }
        )
        openEdit()
        fireEvent.click(radio('Manual'))
        const put = fake.hold({ method: 'PUT', path: FOO })
        await clickSave()
        await act(async () => {
          await put.arrived
        })

        const emitted = await rootToastsDuring(async () => {
          tab.leave()
          await act(async () => {
            put.deliverNow()
          })
          await waitFor(() => expect(writes(fake)[0].delivered).toBe(true))
          await settle()
        })

        const message = `Modes and channels saved for agent foo. ${APPROVAL_LOWERED_SENTENCE} ${LOWERED_TO_MANUAL_SENTENCE}`
        expect(emitted).toEqual([[message, { tone: 'warning', durationMs: 8000 }]])
        expect(tab.toasts('warning')).toEqual([message])
        tab.unmount()
      })

      it('generation_moved after the tab was left goes to the root toast as the raise guard toast', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(radio('Allow all'))
        await clickSave()
        fake.writeExternal('foo', spec => {
          spec.contextRef = 'ctx-b'
        })
        const read = fake.hold({ method: 'GET', path: FOO })
        await confirmDialog()
        await act(async () => {
          await read.arrived
        })

        const emitted = await rootToastsDuring(async () => {
          tab.leave()
          await act(async () => {
            read.deliverNow()
          })
          await settle()
        })

        expect(emitted.map(([message]) => message)).toEqual([
          `Modes and channels for agent foo: ${RAISE_GUARD_TOAST}`,
        ])
        expect(writes(fake)).toEqual([])
        tab.unmount()
      })

      it('a save whose card the tab dropped meanwhile (another agent and back) goes to the root toast', async () => {
        const { fake, tab } = await showTab(
          { modeCeiling: 'manual' },
          { others: { bar: seedHost('bar') } }
        )
        openEdit()
        fireEvent.click(channelSwitch('slack'))
        const put = fake.hold({ method: 'PUT', path: FOO })
        await clickSave()
        await act(async () => {
          await put.arrived
        })
        tab.rerenderKept('bar')
        await settle()
        tab.rerenderKept('foo')
        await waitFor(() => expect(editButton()).not.toBeNull())

        const emitted = await rootToastsDuring(async () => {
          await act(async () => {
            put.deliverNow()
          })
          await waitFor(() => expect(writes(fake)[0].delivered).toBe(true))
          await settle()
        })

        const saved = 'Modes and channels saved for agent foo.'
        expect(emitted.map(([message]) => message)).toEqual([saved])
        expect(tab.toasts()).toEqual([saved])
        tab.unmount()
      })

      it('cardContinuationToast words each outcome kind, naming the agent', () => {
        const host = 'foo'
        const cases: Array<[SettingsSaveOutcome, readonly string[], string, string]> = [
          [
            { kind: 'saved', stored: {} as HostResource, via: 'response', warnings: [] },
            [],
            'Modes and channels saved for agent foo.',
            'success',
          ],
          [
            { kind: 'saved', stored: {} as HostResource, via: 'response', warnings: [] },
            [APPROVAL_LOWERED_SENTENCE],
            `Modes and channels saved for agent foo. ${APPROVAL_LOWERED_SENTENCE}`,
            'warning',
          ],
          [
            { kind: 'generation_moved', generation: 7 },
            [],
            `Modes and channels for agent foo: ${RAISE_GUARD_TOAST}`,
            'error',
          ],
          [
            { kind: 'reconfirm', lines: [], before: undefined, after: {} },
            [],
            `Modes and channels for agent foo: ${RECONFIRM_NOT_SENT_MESSAGE}`,
            'error',
          ],
          [
            { kind: 'maybe', message: 'The save may not have applied. Reload to check.' },
            [],
            'Modes and channels for agent foo: The save may not have applied. Reload to check.',
            'warning',
          ],
          [
            { kind: 'not_stored', fields: ['modeCeiling'], live: { modeCeiling: null } },
            [],
            `Modes and channels for agent foo: ${notStoredMessage(['modeCeiling'])} Stored now: modeCeiling: not set`,
            'error',
          ],
          [
            { kind: 'conflict' },
            [],
            `Modes and channels for agent foo were not saved. ${TOOLS_CHANGED_MESSAGE}`,
            'error',
          ],
          [
            { kind: 'created_elsewhere' },
            [],
            `Modes and channels for agent foo were not saved. ${APPROVAL_CREATED_ELSEWHERE_MESSAGE}`,
            'error',
          ],
          [
            { kind: 'switch_ran' },
            [],
            'Modes and channels for agent foo: "Set to Manual now" ran during this save, so nothing was saved.',
            'error',
          ],
          [
            { kind: 'unsupported', fields: ['spec.approval.modeCeiling'] },
            [],
            `Modes and channels for agent foo were not saved. ${fieldsUnsupportedMessage(['spec.approval.modeCeiling'])}`,
            'error',
          ],
          [
            { kind: 'refused', errors: [{ field: 'spec.model.provider', message: 'is required' }] },
            [],
            'Modes and channels for agent foo were not saved. The save was refused: spec.model.provider: is required',
            'error',
          ],
          [
            { kind: 'error', message: 'Request timed out' },
            [],
            'Modes and channels for agent foo were not saved. Request timed out',
            'error',
          ],
          [
            { kind: 'gave_up', message: 'The agent kept changing while saving. Try again.' },
            [],
            'Modes and channels for agent foo were not saved. The agent kept changing while saving. Try again.',
            'error',
          ],
        ]
        for (const [outcome, notice, message, tone] of cases) {
          const toast = cardContinuationToast(host, outcome, { notice, createdHere: false })
          expect(toast.message, outcome.kind).toBe(message)
          expect(toast.options.tone, outcome.kind).toBe(tone)
        }
        // B1 Ruling 40: a block a write of this tab created while the save ran.
        expect(
          cardContinuationToast(
            host,
            { kind: 'created_elsewhere' },
            { notice: [], createdHere: true }
          )
        ).toEqual({
          message: `Modes and channels for agent foo were not saved. ${BLOCK_CREATED_SAVE_AGAIN_TEXT}`,
          options: cardContinuationToast(
            host,
            { kind: 'created_elsewhere' },
            { notice: [], createdHere: false }
          ).options,
        })
        expect(SWITCH_RAN_TOAST).toBe(
          '"Set to Manual now" ran during this save, so nothing was saved.'
        )
      })
    })

    it('U6 (B3) a per-tool save in a second instance lands while this card save is held: both land with the fresh values', async () => {
      const fake = tabFake({ modeCeiling: 'auto', tools: { json_transform: true } })
      const first = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const second = renderSecondApprovalsTab(fake, 'foo')
      const secondSection = await waitFor(() => {
        const node = second.container.querySelector<HTMLElement>('.cu-host-approval-section')
        expect(node).not.toBeNull()
        return node as HTMLElement
      })
      await settle()
      const firstCard = within(first.container).getByRole('region', { name: MODES_CARD_TITLE })

      // This instance's card: Slack off, a change that raises nothing.
      fireEvent.click(within(firstCard).getByRole('button', { name: EDIT_CARD }))
      fireEvent.click(
        within(firstCard).getByRole('checkbox', { name: `Slack ${MAY_RUN_ABOVE_MANUAL_LABEL}` })
      )
      const cardPut = fake.hold({ method: 'PUT', path: FOO })
      await act(async () => {
        fireEvent.click(within(firstCard).getByRole('button', { name: SAVE_LABEL }))
      })
      await act(async () => {
        await cardPut.arrived
      })

      // The second instance's per-tool save writes `tools` meanwhile.
      fireEvent.click(within(secondSection).getByRole('button', { name: EDIT_TOOLS }))
      fireEvent.change(within(secondSection).getByLabelText('http_request'), {
        target: { value: 'required' },
      })
      await act(async () => {
        fireEvent.click(within(secondSection).getByRole('button', { name: 'Save' }))
      })
      await waitFor(() => expect(writes(fake)[1]?.delivered).toBe(true))
      expect(writes(fake)[1].applied, 'the per-tool PUT landed first').toBe(true)

      await act(async () => {
        cardPut.deliverNow()
      })
      await waitFor(() =>
        expect(within(firstCard).queryByRole('button', { name: EDIT_CARD })).not.toBeNull()
      )
      await settle()

      const [held, perTool, retried] = writes(fake)
      expect(writes(fake).map(entry => entry.response?.status)).toEqual([409, 200, 200])
      expect(held.applied).toBe(false)
      const freshTools = { json_transform: true, http_request: true }
      expect(sent(perTool), 'the per-tool PUT: the settings of its fresh read').toEqual({
        modeCeiling: 'auto',
        tools: freshTools,
      })
      expect(sent(retried), "the card's PUT: the fresh tools").toEqual({
        modeCeiling: 'auto',
        tools: freshTools,
        channels: { slack: { allowModeChange: false } },
      })
      expect(storedApproval(fake)).toEqual(sent(retried))
      first.unmount()
      second.unmount()
    })

    describe('success and the focus (B1 Ruling 32)', () => {
      it('success shows the toast and the read view of the saved answer, with the focus on Edit', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(channelSwitch('slack'))
        act(() => saveButton().focus())
        // The refresh the save starts is held: the read view comes from the
        // answer the tab seeds, not from a load.
        const refresh = fake.hold({ method: 'GET', path: FOO_DETAIL })
        await clickSave()
        await waitFor(() => expect(editButton()).not.toBeNull())
        await act(async () => {
          await refresh.arrived
        })

        expect(tab.toasts('success')).toEqual([MODES_SAVED_TOAST])
        expect(resultText('Slack')).toBe(RESULT_SWITCH_OFF)
        expect(editButton()).toHaveFocus()
        expect(writes(fake).map(entry => entry.applied)).toEqual([true])
        expect(detailLoads(fake).map(entry => entry.delivered)).toEqual([true, false])
        await act(async () => {
          refresh.deliverNow()
        })
        await settle()
        expect(resultText('Slack')).toBe(RESULT_SWITCH_OFF)
        tab.unmount()
      })

      it('partner: a success leaves the focus where the admin put it while the save ran', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(channelSwitch('slack'))
        act(() => saveButton().focus())
        const put = fake.hold({ method: 'PUT', path: FOO })
        await clickSave()
        await act(async () => {
          await put.arrived
        })
        // Meanwhile the admin moves on to the per-tool section.
        const elsewhere = within(perToolSection() as HTMLElement).getByRole('button', {
          name: EDIT_TOOLS,
        })
        act(() => elsewhere.focus())
        await act(async () => {
          put.deliverNow()
        })
        await waitFor(() => expect(editButton()).not.toBeNull())
        await settle()

        expect(tab.toasts('success')).toEqual([MODES_SAVED_TOAST])
        expect(elsewhere).toHaveFocus()
        tab.unmount()
      })

      it('after Cancel the focus is on Edit', async () => {
        const { tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(channelSwitch('slack'))
        const cancel = cancelButton()
        act(() => cancel.focus())
        fireEvent.click(cancel)
        expect(editButton()).toHaveFocus()
        tab.unmount()
      })

      it('"Back to editing" returns the focus to Save', async () => {
        const { tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(radio('Allow all'))
        act(() => saveButton().focus())
        await clickSave()
        expect(shownDialog()).toContainElement(document.activeElement as HTMLElement)
        backToEditing()
        await settle()
        expect(saveButton()).toHaveFocus()
        tab.unmount()
      })

      it('a save closes only its own edit session (rendered as the tab renders it)', async () => {
        const fake = tabFake({ modeCeiling: 'manual' }, { others: { bar: seedHost('bar') } })
        vi.stubGlobal('fetch', fake.fetch)
        setControlUIReadPrincipal('unit-test-admin', 'admin')
        const onSettled = vi.fn()
        const propsOf = (name: 'foo' | 'bar') => {
          const stored = fake.stored(name) as HostResource
          return {
            host: name,
            stored,
            source: { blockExists: name === 'foo', generation: stored.metadata?.generation },
            loadPending: false,
            ownBlockCreations: 0,
            ownToolsWrite: null,
            switchEvent: null,
            onSettled,
          }
        }
        const view = render(<ModesCard {...propsOf('foo')} />)
        openEdit()
        fireEvent.click(channelSwitch('slack'))
        const put = fake.hold({ method: 'PUT', path: FOO })
        await clickSave()
        await act(async () => {
          await put.arrived
        })
        // Another agent's data ends the edit session; back on foo, Edit starts a new one.
        view.rerender(<ModesCard {...propsOf('bar')} />)
        view.rerender(<ModesCard {...propsOf('foo')} />)
        openEdit()
        expect(editButton(), 'a new edit session').toBeNull()

        await act(async () => {
          put.deliverNow()
        })
        await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1))
        expect(onSettled.mock.calls[0][0].kind).toBe('saved')
        expect(onSettled.mock.calls[0][1]).toEqual({
          firstSave: false,
          shown: true,
          notice: [],
          createdHere: false,
        })
        expect(editButton(), 'the newer edit session stays open').toBeNull()
        expect(within(card()).getAllByRole('radio').length).toBeGreaterThan(0)
        view.unmount()
      })
    })
  })

  // ── "Set to Manual now" and the card in one tab (§6.3 B1, D5, D5s) ─────────

  describe('the switch and the card in one tab (§6.3 B1, D5, D5s)', () => {
    /** The card of the tab rendered in `root`, by its heading. */
    function cardIn(root: HTMLElement): HTMLElement {
      return within(root).getByRole('region', { name: MODES_CARD_TITLE })
    }

    /** Presses "Set to Manual now" of the tab rendered in `root`, inside act. */
    async function pressSwitchIn(root: HTMLElement): Promise<void> {
      const button = within(root).getByRole('button', {
        name: /^(Set to Manual now|Setting Manual…)$/,
      })
      await act(async () => {
        fireEvent.click(button)
      })
    }

    /** The switch's result in the tab rendered in `root`, or null. */
    function switchResultIn(root: HTMLElement): HTMLElement | null {
      return root.querySelector<HTMLElement>('.cu-host-approvals-tab__switch-result')
    }

    /** Waits for this tab's switch run to end, then for the loads it starts. */
    async function switchEnded(): Promise<void> {
      await waitFor(() => expect(offSwitchResult()).not.toBeNull())
      await settle()
    }

    /** The two notices of the card's edit view that shows: each switch notice and "changed elsewhere". */
    function editNotices(root: HTMLElement = card()): string[] {
      return [CHANGED_ELSEWHERE_TEXT, SWITCH_NOTICES.saved, SWITCH_NOTICES.already].filter(
        text => within(root).queryByText(text) !== null
      )
    }

    /** foo's tab, and a second instance of it in the same document, both loaded. */
    async function twoTabs(approval: Block) {
      const fake = tabFake(approval)
      const first = renderApprovalsTab({ fake, host: 'foo' })
      await approvalSettingsDriver()
      const second = renderSecondApprovalsTab(fake, 'foo')
      await waitFor(() => expect(cardIn(second.container)).toBeVisible())
      await settle()
      return { fake, first, second, firstCard: cardIn(first.container) }
    }

    it("the switch's notices on the card are spec §6.3 B1's", () => {
      expect(SWITCH_NOTICES).toEqual({
        saved: 'Highest mode was set to Manual just now.',
        already: 'Highest mode is Manual.',
      })
    })

    describe('U4 (B1d, L7, D5) a dirty card in Edit: the switch moves the base and draft to Manual', () => {
      // The draft also turns Slack's switch off, so the card stays dirty after the switch.
      it('no dialog: the card says so, and the next Save sends Manual with Slack off and asks nothing', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(radio('Allow all'))
        fireEvent.click(channelSwitch('slack'))
        await clickSetToManual()
        await switchEnded()

        expect(
          writes(fake).map(entry => [entry.applied, sent(entry)]),
          "the switch's PUT"
        ).toEqual([[true, { modeCeiling: 'manual' }]])
        expect(editNotices()).toEqual([SWITCH_NOTICES.saved])
        expect(checkedIn(HIGHEST_MODE_LABEL), 'the draft').toEqual(['Manual'])
        expect(channelSwitch('slack').checked, 'every other draft value stays').toBe(false)
        expect(shownDirty()).toBe(true)

        // The base is Manual too: the Save raises nothing, so it asks nothing and lands.
        await clickSave()
        expect(cardDialog()).toBeNull()
        await waitFor(() => expect(editButton()).not.toBeNull())
        expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
          [true, { modeCeiling: 'manual' }],
          [true, { modeCeiling: 'manual', channels: { slack: { allowModeChange: false } } }],
        ])
        expect(storedApproval(fake)).toEqual(sent(writes(fake)[1]))
        tab.unmount()
      })

      it('dialog open: the dialog closes, the card is still in Edit at Manual with the notice, and the next Save sends Manual', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(radio('Allow all'))
        fireEvent.click(channelSwitch('slack'))
        // The switch's read waits while the admin opens the dialog.
        const switchRead = fake.hold({ method: 'GET', path: FOO })
        await clickSetToManual()
        await act(async () => {
          await switchRead.arrived
        })
        await clickSave()
        expect(shownDialog()).toBeVisible()

        await act(async () => {
          switchRead.deliverNow()
        })
        await switchEnded()

        expect(cardDialog(), 'the dialog closed').toBeNull()
        expect(editButton(), 'the card is still in Edit').toBeNull()
        expect(editNotices()).toEqual([SWITCH_NOTICES.saved])
        expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
        expect(channelSwitch('slack').checked).toBe(false)

        await clickSave()
        expect(cardDialog()).toBeNull()
        await waitFor(() => expect(editButton()).not.toBeNull())
        expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
          [true, { modeCeiling: 'manual' }],
          [true, { modeCeiling: 'manual', channels: { slack: { allowModeChange: false } } }],
        ])
        tab.unmount()
      })
    })

    it('U4a (B1d, D5) "Already Manual": the draft takes Manual, the card says "Highest mode is Manual.", and Save raises nothing', async () => {
      const { fake, tab } = await showTab({ modeCeiling: 'manual' })
      openEdit()
      fireEvent.click(radio('Auto'))
      fireEvent.click(channelSwitch('slack'))
      await clickSetToManual()
      await switchEnded()

      expect(writes(fake), 'the switch found Manual and wrote nothing').toEqual([])
      expect(reads(fake), "the switch's read").toHaveLength(1)
      expect(editNotices()).toEqual([SWITCH_NOTICES.already])
      expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])

      await clickSave()
      expect(cardDialog()).toBeNull()
      await waitFor(() => expect(editButton()).not.toBeNull())
      expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
        [true, { modeCeiling: 'manual', channels: { slack: { allowModeChange: false } } }],
      ])
      tab.unmount()
    })

    it('U4b (B1d, D5) the switch writes Manual into a block another writer created: the card keeps "no block", and its next Save stops at the inheritance check', async () => {
      const { fake, tab } = await showTab(undefined)
      openEdit()
      fireEvent.click(radio('Nobody (Desktop only)'))
      expect(shownDirty()).toBe(true)
      // Another writer creates a block that holds none of the card's settings.
      fake.writeExternal('foo', spec => {
        spec.approval = { tools: { http_request: false } }
      })
      await clickSetToManual()
      await switchEnded()

      expect(
        writes(fake).map(entry => [entry.applied, sent(entry)]),
        "the switch's PUT, into the other writer's block"
      ).toEqual([[true, { tools: { http_request: false }, modeCeiling: 'manual' }]])
      expect(editNotices()).toEqual([SWITCH_NOTICES.saved])
      expect(checkedIn(HIGHEST_MODE_LABEL), "the card's highest mode").toEqual(['Manual'])
      expect(checkedIn(WHO_CAN_RAISE_LABEL), 'the chosen policy stays').toEqual([
        'Nobody (Desktop only)',
      ])

      // Still a first save for the card: it asks, then stops at the inheritance check.
      await clickSave()
      expect(shownDialog()).toBeVisible()
      await confirmDialog()
      await waitFor(() => expect(cardMessage()).not.toBeNull())
      expect(cardMessage()?.textContent).toBe(APPROVAL_CREATED_ELSEWHERE_MESSAGE)
      expect(writes(fake), "no card PUT: the switch's only").toHaveLength(1)
      expect(storedApproval(fake)).toEqual({
        tools: { http_request: false },
        modeCeiling: 'manual',
      })
      tab.unmount()
    })

    it("U4r (B1d, D5) another admin's change to Slack's listed people survives this admin's switch, and the next Save stops as a conflict", async () => {
      const block = {
        modeCeiling: 'auto',
        defaultPolicy: 'designated_approvers',
        channels: { slack: { approvers: ['U0AAA1111'] } },
      }
      const theirs = { ...block, channels: { slack: { approvers: ['U0BBB2222'] } } }
      const { fake, tab } = await showTab(block)
      openEdit()
      fireEvent.click(channelSwitch('telegram'))
      fake.writeExternal('foo', spec => {
        spec.approval = theirs
      })
      await clickSetToManual()
      await switchEnded()
      expect(editNotices()).toEqual([SWITCH_NOTICES.saved])

      await clickSave()
      // The draft loosens nothing (Telegram off, Manual), so Save asks nothing.
      expect(cardDialog(), 'no dialog').toBeNull()
      await waitFor(() => expect(cardMessage()).not.toBeNull())
      expect(cardMessage()?.textContent).toBe(CARD_CONFLICT_MESSAGE)
      // The other admin's block as the CRD stored it (Slack's switch defaulted), at Manual.
      const switched = {
        ...theirs,
        modeCeiling: 'manual',
        channels: { slack: { allowModeChange: true, approvers: ['U0BBB2222'] } },
      }
      expect(
        writes(fake).map(entry => sent(entry)),
        "the switch's PUT only"
      ).toEqual([switched])
      expect(storedApproval(fake), "the other admin's list survives").toEqual(switched)
      tab.unmount()
    })

    describe('a save running when the switch runs (B1f, D5s)', () => {
      /**
       * Base Manual, draft Auto. The save's first PUT meets a status bump and
       * answers 409; this tab's switch starts while the retry waits at its read,
       * and its own read is held. Returns once the retry has stopped.
       */
      async function saveStoppedBySwitch(fake: FakeControlApi): Promise<FakeHold> {
        openEdit()
        fireEvent.click(radio('Auto'))
        await clickSave()
        const firstPut = fake.hold({ method: 'PUT', path: FOO })
        const retryRead = fake.hold({ method: 'GET', path: FOO, nth: 2 })
        await confirmDialog()
        await act(async () => {
          await firstPut.arrived
        })
        fake.bumpVersion('foo', 'status')
        await act(async () => {
          firstPut.deliverNow()
          await retryRead.arrived
        })
        const switchRead = fake.hold({ method: 'GET', path: FOO })
        await clickSetToManual()
        await act(async () => {
          await switchRead.arrived
        })
        await act(async () => {
          retryRead.deliverNow()
        })
        await waitFor(() => expect(cardMessage()).not.toBeNull())
        return switchRead
      }

      it('U24 a switch run still going when the retry reaches its PUT stops the raise; once both have ended the card reads "Highest mode is Manual."', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'manual' })
        const switchRead = await saveStoppedBySwitch(fake)

        expect(cardMessage()?.textContent).toBe(SWITCH_RAN_MESSAGE)
        expect(checkedIn(HIGHEST_MODE_LABEL), 'the draft is still Auto').toEqual(['Auto'])
        expect(
          writes(fake).map(entry => entry.response?.status),
          "the first PUT only: none after the switch's read arrived"
        ).toEqual([409])
        expect(editNotices()).toEqual([])

        // The switch's read finds Manual.
        await act(async () => {
          switchRead.deliverNow()
        })
        await switchEnded()
        expect(editNotices()).toEqual([SWITCH_NOTICES.already])
        expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
        expect(cardMessage()?.textContent, 'the stop stays').toBe(SWITCH_RAN_MESSAGE)
        expect(writes(fake), 'the switch found Manual').toHaveLength(1)
        tab.unmount()
      })

      it('U24f the same with a switch run that fails: the switch-ran stop shows, and the card never says Manual was set', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'manual' })
        const switchRead = await saveStoppedBySwitch(fake)
        expect(cardMessage()?.textContent).toBe(SWITCH_RAN_MESSAGE)

        await act(async () => {
          switchRead.respondWith(PUT_403.status, PUT_403.body)
        })
        await switchEnded()
        // The run ended, on its read's 403.
        expect(reads(fake).map(entry => entry.response?.status)).toEqual([200, 200, 403])
        expect(cardMessage()?.textContent).toBe(SWITCH_RAN_MESSAGE)
        expect(editNotices()).toEqual([])
        expect(checkedIn(HIGHEST_MODE_LABEL), 'the draft stays Auto').toEqual(['Auto'])
        expect(writes(fake)).toHaveLength(1)
        tab.unmount()
      })

      it('a raise in flight when the switch runs: the switch writes at once and the save stops', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'manual' })
        openEdit()
        fireEvent.click(radio('Auto'))
        await clickSave()
        const cardPut = fake.hold({ method: 'PUT', path: FOO })
        await confirmDialog()
        await act(async () => {
          await cardPut.arrived
        })

        // No timer fires from the press until the switch's PUT has left: its
        // read finds Manual, and it waits for nothing.
        const switchPut = fake.hold({ method: 'PUT', path: FOO })
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        try {
          await clickSetToManual()
          await act(async () => {
            for (let turn = 0; turn < 20; turn += 1) await new Promise(done => setImmediate(done))
          })
        } finally {
          vi.useRealTimers()
        }
        expect(
          reads(fake).map(entry => entry.delivered),
          "the save's read and the switch's"
        ).toEqual([true, true])
        expect(
          writes(fake).map(entry => [entry.applied, sent(entry)]),
          "the raise, still in flight, and the switch's PUT"
        ).toEqual([
          [false, { modeCeiling: 'auto' }],
          [false, { modeCeiling: 'manual' }],
        ])
        expect(writes(fake)[1].versionSent, 'both at one version').toBe(writes(fake)[0].versionSent)

        await act(async () => {
          switchPut.deliverNow()
        })
        await switchEnded()
        const result = offSwitchResult()?.textContent ?? ''
        expect(result).toContain(MANUAL_SAVED_TEXT)
        expect(result).not.toContain(ALREADY_MANUAL_TEXT)

        // The raise meets the version the switch moved, and the save reads again.
        await act(async () => {
          cardPut.deliverNow()
        })
        await waitFor(() => expect(cardMessage()).not.toBeNull())
        expect(cardMessage()?.textContent).toBe(SWITCH_RAN_MESSAGE)
        expect(
          writes(fake).map(entry => [entry.response?.status, sent(entry)]),
          'one card PUT, refused'
        ).toEqual([
          [409, { modeCeiling: 'auto' }],
          [200, { modeCeiling: 'manual' }],
        ])
        expect(reads(fake), "the save's second read follows the 409").toHaveLength(3)
        expect(storedApproval(fake)).toEqual({ modeCeiling: 'manual' })
        tab.unmount()
      })

      it('U24s D5s a switch run that ends while the save runs leaves the card as it was; the rule applies once the save has settled, in Edit', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'manual' })
        openEdit()
        fireEvent.click(radio('Auto'))
        await clickSave()
        const cardRead = fake.hold({ method: 'GET', path: FOO })
        await confirmDialog()
        await act(async () => {
          await cardRead.arrived
        })
        // This tab's switch runs, finds Manual and ends while the save waits at its read.
        await clickSetToManual()
        await switchEnded()
        expect(
          reads(fake).map(entry => entry.delivered),
          "the card's read, then the switch's"
        ).toEqual([false, true])
        expect(checkedIn(HIGHEST_MODE_LABEL), "the running save's draft").toEqual(['Auto'])
        expect(editNotices()).toEqual([])

        await act(async () => {
          cardRead.deliverNow()
        })
        await waitFor(() => expect(cardMessage()).not.toBeNull())
        expect(cardMessage()?.textContent).toBe(SWITCH_RAN_MESSAGE)
        expect(editNotices()).toEqual([SWITCH_NOTICES.already])
        expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
        expect(writes(fake), 'no PUT').toEqual([])
        tab.unmount()
      })

      it('D5s partner: a save that lands closes the card, and the switch that ended meanwhile shows no notice', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(channelSwitch('slack'))
        const put = fake.hold({ method: 'PUT', path: FOO })
        await clickSave()
        await act(async () => {
          await put.arrived
        })
        // The save's write lands; its answer waits while this tab's switch
        // reads that write and writes Manual over it.
        act(() => put.applyNow())
        await waitFor(() => expect(writes(fake)[0].applied).toBe(true))
        await clickSetToManual()
        await switchEnded()
        expect(editButton(), 'the save still runs').toBeNull()

        await act(async () => {
          put.deliverNow()
        })
        await waitFor(() => expect(editButton()).not.toBeNull())
        await settle()
        expect(editNotices()).toEqual([])
        expect(rowValue(HIGHEST_MODE_LABEL), "the switch's Manual").toBe(MODE_LABELS.manual)
        expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
          [true, { modeCeiling: 'auto', channels: { slack: { allowModeChange: false } } }],
          [true, { modeCeiling: 'manual', channels: { slack: { allowModeChange: false } } }],
        ])
        tab.unmount()
      })
    })

    it('U3 (B1c, characterization) a switch run in a second instance that finds Manual writes nothing; the raise from a Manual base lands after its dialog listed it', async () => {
      const { fake, first, second, firstCard } = await twoTabs({ modeCeiling: 'manual' })
      fireEvent.click(within(firstCard).getByRole('button', { name: EDIT_CARD }))
      fireEvent.click(within(firstCard).getByRole('radio', { name: 'Auto' }))
      await pressSwitchIn(second.container)
      await waitFor(() => expect(switchResultIn(second.container)).not.toBeNull())
      await settle()
      expect(writes(fake), 'the switch found Manual and wrote nothing').toEqual([])
      expect(reads(fake), "the switch's read").toHaveLength(1)

      await act(async () => {
        fireEvent.click(within(firstCard).getByRole('button', { name: SAVE_LABEL }))
      })
      const channels = ['rpc', 'telegram', 'slack', 'teams'] as const
      expect(dialogRows()).toEqual(
        channels.map((channel, index) => ({
          channel: ['Desktop', 'Telegram', 'Slack', 'Teams'][index],
          now: resultLineOf({ modeCeiling: 'manual' }, channel).text,
          after: resultLineOf({ modeCeiling: 'auto' }, channel).text,
          added: null,
        }))
      )
      await confirmDialog()
      await waitFor(() =>
        expect(within(firstCard).queryByRole('button', { name: EDIT_CARD })).not.toBeNull()
      )
      expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
        [true, { modeCeiling: 'auto' }],
      ])
      first.unmount()
      second.unmount()
    })

    it("U2 (B1b, D3) a dirty card: a switch run in a second instance and the load it causes do not move the card's base, and Save stops as a conflict", async () => {
      const { fake, first, second, firstCard } = await twoTabs({ modeCeiling: 'auto' })
      fireEvent.click(within(firstCard).getByRole('button', { name: EDIT_CARD }))
      fireEvent.click(
        within(firstCard).getByRole('checkbox', { name: `Slack ${MAY_RUN_ABOVE_MANUAL_LABEL}` })
      )
      const loadsBefore = detailLoads(fake).length
      await pressSwitchIn(second.container)
      await waitFor(() => expect(switchResultIn(second.container)).not.toBeNull())
      await settle()
      expect(
        writes(fake).map(entry => [entry.applied, sent(entry)]),
        "the switch's PUT"
      ).toEqual([[true, { modeCeiling: 'manual' }]])
      expect(
        detailLoads(fake)
          .slice(loadsBefore)
          .map(entry => entry.delivered),
        'the notice loads both instances'
      ).toEqual([true, true])
      expect(editNotices(firstCard), "the other instance's switch is not this card's").toEqual([])

      await act(async () => {
        fireEvent.click(within(firstCard).getByRole('button', { name: SAVE_LABEL }))
      })
      // Slack off at the card's base (Auto) loosens nothing, so Save asks nothing.
      expect(cardDialog(), 'no dialog').toBeNull()
      const banner = await waitFor(() => {
        const node = firstCard.querySelector<HTMLElement>('.cu-host-approvals-tab__card-message')
        expect(node).not.toBeNull()
        return node as HTMLElement
      })
      expect(banner.textContent).toBe(CARD_CONFLICT_MESSAGE)
      expect(writes(fake), "no card PUT: the switch's only").toHaveLength(1)
      first.unmount()
      second.unmount()
    })

    describe('the card has one notice (Task 13 review carry)', () => {
      it('this tab\'s switch on a clean open card shows the switch\'s notice, not "changed elsewhere"', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        expect(shownDirty()).toBe(false)
        await clickSetToManual()
        await switchEnded()

        expect(writes(fake).map(entry => sent(entry))).toEqual([{ modeCeiling: 'manual' }])
        expect(editNotices()).toEqual([SWITCH_NOTICES.saved])
        expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
        expect(shownDirty()).toBe(false)
        tab.unmount()
      })

      it('partner: the same switch run from a second instance says "changed elsewhere" on the clean open card', async () => {
        const { fake, first, second, firstCard } = await twoTabs({ modeCeiling: 'auto' })
        fireEvent.click(within(firstCard).getByRole('button', { name: EDIT_CARD }))
        await pressSwitchIn(second.container)
        await waitFor(() => expect(switchResultIn(second.container)).not.toBeNull())
        await settle()

        expect(writes(fake).map(entry => sent(entry))).toEqual([{ modeCeiling: 'manual' }])
        expect(editNotices(firstCard)).toEqual([CHANGED_ELSEWHERE_TEXT])
        expect(
          within(firstCard).getByRole('radio', { name: 'Manual' }).checked,
          'the clean card shows the latest'
        ).toBe(true)
        first.unmount()
        second.unmount()
      })

      describe("B1 Ruling 37: another writer's change inside this tab's switch's own Host keeps \"changed elsewhere\"", () => {
        it('saved: a policy change another writer made comes in the switch\'s answer; the clean card says "changed elsewhere" and no switch notice', async () => {
          const { fake, tab } = await showTab({ modeCeiling: 'auto' })
          openEdit()
          // Another writer picks "Nobody (Desktop only)"; no load brings it before the switch.
          fake.writeExternal('foo', spec => {
            spec.approval = { modeCeiling: 'auto', defaultPolicy: 'cli_only' }
          })
          await clickSetToManual()
          await switchEnded()

          expect(
            writes(fake).map(entry => sent(entry)),
            "the switch's PUT carries their change"
          ).toEqual([{ modeCeiling: 'manual', defaultPolicy: 'cli_only' }])
          expect(editNotices()).toEqual([CHANGED_ELSEWHERE_TEXT])
          expect(
            checkedIn(WHO_CAN_RAISE_LABEL),
            "the clean card shows the other writer's value"
          ).toEqual(['Nobody (Desktop only)'])
          expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
          tab.unmount()
        })

        it('already: the read that found Manual brings another writer\'s policy change; the clean card says "changed elsewhere" and no switch notice', async () => {
          const { fake, tab } = await showTab({ modeCeiling: 'manual' })
          openEdit()
          fake.writeExternal('foo', spec => {
            spec.approval = { modeCeiling: 'manual', defaultPolicy: 'cli_only' }
          })
          await clickSetToManual()
          await switchEnded()

          expect(writes(fake), 'the switch found Manual and wrote nothing').toEqual([])
          expect(reads(fake), "the switch's read").toHaveLength(1)
          expect(editNotices()).toEqual([CHANGED_ELSEWHERE_TEXT])
          expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Nobody (Desktop only)'])
          expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
          tab.unmount()
        })

        it('partner: on an inheriting agent the switch creates the block; only the highest mode and the stored policy move, so the clean card shows the switch notice', async () => {
          const { fake, tab } = await showTab(undefined)
          openEdit()
          expect(shownDirty()).toBe(false)
          await clickSetToManual()
          await switchEnded()

          expect(
            writes(fake).map(entry => sent(entry)),
            'the block it created'
          ).toEqual([{ modeCeiling: 'manual' }])
          expect(editNotices()).toEqual([SWITCH_NOTICES.saved])
          expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Everyone'])
          expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
          tab.unmount()
        })
      })

      it("Task 17 review m7: the edit view's notice paragraph takes a cu- class whose rule resets the browser's margin", async () => {
        const { tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        await clickSetToManual()
        await switchEnded()

        const paragraph = within(card()).getByText(SWITCH_NOTICES.saved)
        expect(paragraph.tagName).toBe('P')
        const rules = Array.from(paragraph.classList).map(
          name =>
            CONTROL_UI_CSS.match(new RegExp(`(?:^|\\n)\\.${name}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
        )
        expect(rules.join('\n')).toMatch(/(?:^|[;{\s])margin:\s*0;/)
        tab.unmount()
      })

      it('the later notice replaces the earlier: "changed elsewhere", then the switch; then "changed elsewhere" again', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        // Another writer turns Slack's switch off, and its load reaches the clean card.
        fake.writeExternal('foo', spec => {
          spec.approval = { modeCeiling: 'auto', channels: { slack: { allowModeChange: false } } }
        })
        await act(async () => {
          notifyHostChanged('foo')
        })
        await settle()
        expect(editNotices()).toEqual([CHANGED_ELSEWHERE_TEXT])

        await clickSetToManual()
        await switchEnded()
        expect(editNotices()).toEqual([SWITCH_NOTICES.saved])

        fake.writeExternal('foo', spec => {
          spec.approval = { modeCeiling: 'manual', channels: { teams: { allowModeChange: false } } }
        })
        await act(async () => {
          notifyHostChanged('foo')
        })
        await settle()
        expect(editNotices()).toEqual([CHANGED_ELSEWHERE_TEXT])
        expect(channelSwitch('teams').checked, 'the card shows the latest').toBe(false)
        tab.unmount()
      })
    })

    it('Task 15 review carry: after this tab\'s switch creates the block, an open card checks "Everyone" and drops the inheriting prompt (§6.9, O-1)', async () => {
      const { fake, tab } = await showTab(undefined)
      openEdit()
      fireEvent.click(radio('Auto'))
      fireEvent.click(channelSwitch('slack'))
      expect(within(group(WHO_CAN_RAISE_LABEL)).getByText(INHERITED_POLICY_TEXT)).toBeVisible()
      expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual([])
      await clickSetToManual()
      await switchEnded()

      expect(
        writes(fake).map(entry => [entry.applied, sent(entry)]),
        'the block it created'
      ).toEqual([[true, { modeCeiling: 'manual' }]])
      expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Everyone'])
      expect(within(group(WHO_CAN_RAISE_LABEL)).queryByText(INHERITED_POLICY_TEXT)).toBeNull()
      expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
      expect(editNotices()).toEqual([SWITCH_NOTICES.saved])

      // No longer a first save: Slack off raises nothing, so it asks nothing.
      await clickSave()
      expect(cardDialog()).toBeNull()
      await waitFor(() => expect(editButton()).not.toBeNull())
      expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
        [true, { modeCeiling: 'manual' }],
        [true, { modeCeiling: 'manual', channels: { slack: { allowModeChange: false } } }],
      ])
      tab.unmount()
    })

    describe("this tab's own writes and the open card (§6.9 card state and step 3; D3g, D12)", () => {
      /** The Manual option's description in the edit view: it reads whether the card's base inherits. */
      function manualDetails(root: HTMLElement = card()): string[] {
        const option = within(root)
          .getByRole('radio', { name: 'Manual' })
          .closest('.cu-host-approvals-tab__card-option')
        return Array.from(option?.querySelectorAll(':scope > details > p') ?? []).map(
          node => node.textContent ?? ''
        )
      }

      /**
       * This tab's per-tool section saves http_request as Required, which
       * loosens nothing; a first save answers its dialog with "Nobody (Desktop
       * only)" (the driver's choice). Returns once the section shows its read
       * view again and the loads the save started have landed.
       */
      async function perToolSaveHere(): Promise<void> {
        const driver = await approvalSettingsDriver()
        await driver.edit()
        await driver.editTool('http_request', 'required')
        await driver.save()
        await waitFor(() =>
          expect(
            within(perToolSection() as HTMLElement).queryByRole('button', { name: EDIT_TOOLS })
          ).not.toBeNull()
        )
        await settle()
      }

      /** The per-tool save of `perToolSaveHere` with its PUT held at the fake; returns the hold. */
      async function perToolSaveHeld(fake: FakeControlApi): Promise<FakeHold> {
        const put = fake.hold({ method: 'PUT', path: FOO })
        const driver = await approvalSettingsDriver()
        await driver.edit()
        await driver.editTool('http_request', 'required')
        await driver.save()
        await act(async () => {
          await put.arrived
        })
        return put
      }

      /** A spec change outside the card, written elsewhere, then the Host-changed notice it sends. */
      async function contextRefChangedElsewhere(fake: FakeControlApi): Promise<void> {
        fake.writeExternal('foo', spec => {
          spec.contextRef = 'ctx-b'
        })
        await act(async () => {
          notifyHostChanged('foo')
        })
        await settle()
      }

      it('U3g (B1e, D3g) a raise and a switch in a second instance reach the dirty card through the notice load; Save stops at the raise guard, asks again at once, and lands once confirmed', async () => {
        const { fake, first, second, firstCard } = await twoTabs({ modeCeiling: 'manual' })
        fireEvent.click(within(firstCard).getByRole('button', { name: EDIT_CARD }))
        fireEvent.click(within(firstCard).getByRole('radio', { name: 'Auto' }))

        // The second instance raises the ceiling, then its switch brings it back.
        const secondCard = cardIn(second.container)
        fireEvent.click(within(secondCard).getByRole('button', { name: EDIT_CARD }))
        fireEvent.click(within(secondCard).getByRole('radio', { name: 'Allow all' }))
        await act(async () => {
          fireEvent.click(within(secondCard).getByRole('button', { name: SAVE_LABEL }))
        })
        const loadsBefore = detailLoads(fake).length
        await confirmDialog()
        await waitFor(() =>
          expect(within(secondCard).queryByRole('button', { name: EDIT_CARD })).not.toBeNull()
        )
        await settle()
        await pressSwitchIn(second.container)
        await waitFor(() => expect(switchResultIn(second.container)).not.toBeNull())
        await settle()
        expect(
          writes(fake).map(entry => [entry.applied, sent(entry)]),
          "the second instance's raise, then its switch"
        ).toEqual([
          [true, { modeCeiling: 'allow_all' }],
          [true, { modeCeiling: 'manual' }],
        ])
        expect(
          detailLoads(fake)
            .slice(loadsBefore)
            .map(entry => entry.delivered),
          'each notice loads both instances'
        ).toEqual([true, true, true, true])
        expect(
          (within(firstCard).getByRole('radio', { name: 'Auto' }) as HTMLInputElement).checked,
          'the draft is still Auto'
        ).toBe(true)

        await act(async () => {
          fireEvent.click(within(firstCard).getByRole('button', { name: SAVE_LABEL }))
        })
        expect(within(shownDialog()).queryByText(RAISE_GUARD_LINE)).toBeNull()
        await confirmDialog()
        await waitFor(() => expect(within(shownDialog()).getByText(RAISE_GUARD_LINE)).toBeVisible())
        const guard = within(shownDialog()).getByText(RAISE_GUARD_LINE)
        const table = within(shownDialog()).getByRole('table')
        expect(guard.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(writes(fake), 'the stop sent no PUT').toHaveLength(2)
        await settle()
        expect(writes(fake), 'no PUT between the stop and the confirm').toHaveLength(2)

        await confirmDialog()
        await waitFor(() =>
          expect(within(firstCard).queryByRole('button', { name: EDIT_CARD })).not.toBeNull()
        )
        expect(
          writes(fake)
            .slice(2)
            .map(entry => [entry.applied, sent(entry)])
        ).toEqual([[true, { modeCeiling: 'auto' }]])
        first.unmount()
        second.unmount()
      })

      describe('U25 (B2g, D3g) an unrelated spec change elsewhere reaches the dirty card through its notice load', () => {
        it('a save that raises stops at the raise guard and lands after the new confirm', async () => {
          const { fake, tab } = await showTab({ modeCeiling: 'manual' })
          openEdit()
          fireEvent.click(radio('Auto'))
          const loadsBefore = detailLoads(fake).length
          await contextRefChangedElsewhere(fake)
          expect(
            detailLoads(fake)
              .slice(loadsBefore)
              .map(entry => entry.delivered),
            'the notice load reached the card'
          ).toEqual([true])
          expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Auto'])

          await clickSave()
          expect(within(shownDialog()).queryByText(RAISE_GUARD_LINE)).toBeNull()
          await confirmDialog()
          await waitFor(() =>
            expect(within(shownDialog()).getByText(RAISE_GUARD_LINE)).toBeVisible()
          )
          expect(writes(fake), 'the stop sent no PUT').toEqual([])
          await confirmDialog()
          await waitFor(() => expect(editButton()).not.toBeNull())
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { modeCeiling: 'auto' }],
          ])
          expect(fake.stored('foo').spec.contextRef, "the other writer's change").toBe('ctx-b')
          tab.unmount()
        })

        it('a save that raises nothing lands at once, with no dialog', async () => {
          const { fake, tab } = await showTab({ modeCeiling: 'auto' })
          openEdit()
          fireEvent.click(channelSwitch('slack'))
          const loadsBefore = detailLoads(fake).length
          await contextRefChangedElsewhere(fake)
          expect(
            detailLoads(fake)
              .slice(loadsBefore)
              .map(entry => entry.delivered),
            'the notice load reached the card'
          ).toEqual([true])

          await clickSave()
          expect(cardDialog(), 'no dialog').toBeNull()
          await waitFor(() => expect(editButton()).not.toBeNull())
          expect(cardMessage()).toBeNull()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { modeCeiling: 'auto', channels: { slack: { allowModeChange: false } } }],
          ])
          tab.unmount()
        })
      })

      describe("U36 (B2h, D3g) this instance's own per-tool save, then the card's raise", () => {
        it("the per-tool save's read had the base generation: the raise lands with no stop (one dialog, one confirm, one card PUT)", async () => {
          const { fake, tab } = await showTab({ modeCeiling: 'manual' })
          openEdit()
          fireEvent.click(radio('Auto'))
          // Dirty before the per-tool save: a clean card would take the
          // generation from the load the save starts, with or without m6.
          expect(shownDirty()).toBe(true)
          await perToolSaveHere()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { modeCeiling: 'manual', tools: { http_request: true } }],
          ])
          expect(checkedIn(HIGHEST_MODE_LABEL), 'the draft is still Auto').toEqual(['Auto'])

          await clickSave()
          expect(dialogRows()[0]).toMatchObject({ channel: 'Desktop' })
          expect(within(shownDialog()).queryByText(RAISE_GUARD_LINE)).toBeNull()
          await confirmDialog()
          // The save ends in the read view, or in a raise-guard stop's dialog.
          await waitFor(() => expect(editButton() ?? cardDialog()).not.toBeNull())
          expect(screen.queryByText(RAISE_GUARD_LINE), 'no raise-guard stop').toBeNull()
          expect(writes(fake), "the card's PUT followed the confirm").toHaveLength(2)
          expect(cardDialog(), 'no second dialog').toBeNull()
          expect(editButton()).not.toBeNull()
          expect(cardMessage()).toBeNull()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { modeCeiling: 'manual', tools: { http_request: true } }],
            [true, { modeCeiling: 'auto', tools: { http_request: true } }],
          ])
          expect(reads(fake), "the per-tool save's read and the card's one read").toHaveLength(2)
          tab.unmount()
        })

        it("partner: another writer's raise and its switch back came before the per-tool save; the card's raise still stops at the raise guard", async () => {
          const { fake, tab } = await showTab({ modeCeiling: 'manual' })
          openEdit()
          fireEvent.click(radio('Auto'))
          fake.writeExternal('foo', spec => {
            ;(spec.approval as Block).modeCeiling = 'auto'
          })
          fake.writeExternal('foo', spec => {
            ;(spec.approval as Block).modeCeiling = 'manual'
          })
          await perToolSaveHere()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { modeCeiling: 'manual', tools: { http_request: true } }],
          ])

          await clickSave()
          await confirmDialog()
          await waitFor(() =>
            expect(within(shownDialog()).getByText(RAISE_GUARD_LINE)).toBeVisible()
          )
          expect(writes(fake), 'the per-tool PUT only').toHaveLength(1)
          await confirmDialog()
          await waitFor(() => expect(editButton()).not.toBeNull())
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])[1]).toEqual([
            true,
            { modeCeiling: 'auto', tools: { http_request: true } },
          ])
          tab.unmount()
        })
      })

      describe("U8 (B4s, S11, D7) on an inheriting agent with the card in Edit, this tab's switch creates the block", () => {
        it('the inheriting banner goes, and with no policy chosen "Everyone" is checked', async () => {
          const { fake, tab } = await showTab(undefined)
          expect(screen.getByText(INHERITING_BANNER_TEXT)).toBeVisible()
          openEdit()
          fireEvent.click(radio('Auto'))
          fireEvent.click(channelSwitch('slack'))
          expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual([])
          // The load the switch's notice starts is held, so what shows comes
          // from the switch's own write.
          const noticeLoad = fake.hold({ method: 'GET', path: FOO_DETAIL })
          await clickSetToManual()
          await switchEnded()

          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { modeCeiling: 'manual' }],
          ])
          expect(
            detailLoads(fake).map(entry => entry.delivered),
            'the first load, and the held notice load'
          ).toEqual([true, false])
          expect(screen.queryByText(INHERITING_BANNER_TEXT)).toBeNull()
          expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Everyone'])
          expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
          expect(channelSwitch('slack').checked, 'the rest of the draft stays').toBe(false)

          await act(async () => {
            noticeLoad.deliverNow()
          })
          await settle()
          expect(screen.queryByText(INHERITING_BANNER_TEXT)).toBeNull()
          expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Everyone'])
          tab.unmount()
        })

        it('with "Nobody (Desktop only)" chosen first it stays checked, and the next Save sends Manual and cli_only', async () => {
          const { fake, tab } = await showTab(undefined)
          openEdit()
          fireEvent.click(radio('Auto'))
          fireEvent.click(radio('Nobody (Desktop only)'))
          // As in the first case: the notice load is held, so what shows
          // comes from the switch's own write.
          const noticeLoad = fake.hold({ method: 'GET', path: FOO_DETAIL })
          await clickSetToManual()
          await switchEnded()

          expect(
            detailLoads(fake).map(entry => entry.delivered),
            'the first load, and the held notice load'
          ).toEqual([true, false])
          expect(screen.queryByText(INHERITING_BANNER_TEXT)).toBeNull()
          expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Nobody (Desktop only)'])
          expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
          // Save waits for the newest load.
          await act(async () => {
            noticeLoad.deliverNow()
          })
          await settle()
          await clickSave()
          expect(cardDialog(), 'no longer a first save, and nothing rises').toBeNull()
          await waitFor(() => expect(editButton()).not.toBeNull())
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { modeCeiling: 'manual' }],
            [true, { modeCeiling: 'manual', defaultPolicy: 'cli_only' }],
          ])
          tab.unmount()
        })
      })

      it('U27 (B4s, O-1, D12) a dirty card on an inheriting agent: this tab\'s per-tool first save with "Nobody (Desktop only)" ends inheriting, the draft stays Auto, and the next Save lands', async () => {
        const { fake, tab } = await showTab(undefined)
        openEdit()
        fireEvent.click(radio('Auto'))
        expect(within(group(WHO_CAN_RAISE_LABEL)).getByText(INHERITED_POLICY_TEXT)).toBeVisible()
        await perToolSaveHere()
        expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
          [true, { defaultPolicy: 'cli_only', tools: { http_request: true } }],
        ])

        expect(within(group(WHO_CAN_RAISE_LABEL)).queryByText(INHERITED_POLICY_TEXT)).toBeNull()
        expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Nobody (Desktop only)'])
        expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Auto'])
        await clickSave()
        expect(cardDialog(), 'no longer a first save, and Desktop goes down to Auto').toBeNull()
        await waitFor(() => expect(editButton()).not.toBeNull())
        expect(cardMessage(), 'no conflict').toBeNull()
        const auto = {
          defaultPolicy: 'cli_only',
          modeCeiling: 'auto',
          tools: { http_request: true },
        }
        expect(writes(fake).map(entry => [entry.applied, sent(entry)])[1]).toEqual([true, auto])
        expect(writes(fake)).toHaveLength(2)
        expect(storedApproval(fake)).toEqual(auto)
        tab.unmount()
      })

      it('U27 partner: a raise after that per-tool first save asks once and lands, with no raise-guard stop', async () => {
        const { fake, tab } = await showTab(undefined)
        openEdit()
        // Dirty before the per-tool save: a clean card would take the
        // generation from the load the save starts.
        fireEvent.click(channelSwitch('slack'))
        expect(shownDirty()).toBe(true)
        await perToolSaveHere()
        expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Nobody (Desktop only)'])
        fireEvent.click(radio('Everyone'))
        await clickSave()
        expect(dialogRows()).toEqual(
          ['Telegram', 'Teams'].map(channel => ({
            channel,
            now: 'Manual: the policy is Nobody (Desktop only)',
            after: 'Allow all for everyone',
            added: null,
          }))
        )
        await confirmDialog()
        // The save ends in the read view, or in a raise-guard stop's dialog.
        await waitFor(() => expect(editButton() ?? cardDialog()).not.toBeNull())
        expect(cardDialog(), 'no second dialog').toBeNull()
        expect(editButton()).not.toBeNull()
        expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
          [true, { defaultPolicy: 'cli_only', tools: { http_request: true } }],
          [
            true,
            {
              defaultPolicy: 'channel_users',
              tools: { http_request: true },
              channels: { slack: { allowModeChange: false } },
            },
          ],
        ])
        tab.unmount()
      })

      it('M-B1-3 (O-1) a clean card on an inheriting agent: this tab\'s per-tool first save leaves it clean with "Nobody (Desktop only)" checked and no "changed elsewhere"; after Slack off, Save lands with cli_only', async () => {
        const { fake, tab } = await showTab(undefined)
        openEdit()
        expect(shownDirty()).toBe(false)
        await perToolSaveHere()

        expect(shownDirty()).toBe(false)
        expect(saveButton()).toBeDisabled()
        expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Nobody (Desktop only)'])
        expect(editNotices(), "this tab's own write is not from elsewhere").toEqual([])

        fireEvent.click(channelSwitch('slack'))
        await clickSave()
        expect(cardDialog(), 'Slack off raises nothing').toBeNull()
        await waitFor(() => expect(editButton()).not.toBeNull())
        expect(cardMessage(), 'no conflict').toBeNull()
        expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
          [true, { defaultPolicy: 'cli_only', tools: { http_request: true } }],
          [
            true,
            {
              defaultPolicy: 'cli_only',
              tools: { http_request: true },
              channels: { slack: { allowModeChange: false } },
            },
          ],
        ])
        tab.unmount()
      })

      describe("another writer's change between the card's data and this tab's write (D3g)", () => {
        /** A spec change outside the card, written elsewhere with no notice: no load brings it. */
        function contextRefMoves(fake: FakeControlApi): void {
          fake.writeExternal('foo', spec => {
            spec.contextRef = 'ctx-b'
          })
        }

        /**
         * Chooses `option`, which raises the chat types of `raised`, saves and
         * confirms: the dialog lists them first, and the save must stop at the
         * raise guard after its read, with no card PUT.
         */
        async function raiseStopsAtGuard(
          fake: FakeControlApi,
          option: string,
          raised: string[]
        ): Promise<void> {
          const puts = writes(fake).length
          const readsBefore = reads(fake).length
          fireEvent.click(radio(option))
          await clickSave()
          expect(
            dialogRows().map(row => row.channel),
            'the dialog lists the raise first'
          ).toEqual(raised)
          expect(within(shownDialog()).queryByText(RAISE_GUARD_LINE)).toBeNull()
          await confirmDialog()
          await waitFor(() =>
            expect(within(shownDialog()).getByText(RAISE_GUARD_LINE)).toBeVisible()
          )
          expect(reads(fake), "the save's read").toHaveLength(readsBefore + 1)
          expect(writes(fake), 'no card PUT').toHaveLength(puts)
        }

        it("another writer changed the Host before the switch's read: the base keeps its generation and the next raise stops at the guard", async () => {
          const { fake, tab } = await showTab({ modeCeiling: 'auto' })
          openEdit()
          fireEvent.click(radio('Allow all'))
          fireEvent.click(channelSwitch('slack'))
          contextRefMoves(fake)
          await clickSetToManual()
          await switchEnded()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { modeCeiling: 'manual' }],
          ])
          expect(editNotices()).toEqual([SWITCH_NOTICES.saved])
          expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])

          await raiseStopsAtGuard(fake, 'Auto', ['Desktop', 'Telegram', 'Teams'])
          tab.unmount()
        })

        it('another writer changed the Host before the switch created the block: the next raise stops at the guard', async () => {
          const { fake, tab } = await showTab(undefined)
          openEdit()
          fireEvent.click(radio('Auto'))
          fireEvent.click(channelSwitch('slack'))
          contextRefMoves(fake)
          await clickSetToManual()
          await switchEnded()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { modeCeiling: 'manual' }],
          ])
          expect(editNotices()).toEqual([SWITCH_NOTICES.saved])
          expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
          expect(manualDetails(), 'the base has the block').toEqual([
            manualDescription(NO_SKIP_TEXT),
          ])

          await raiseStopsAtGuard(fake, 'Auto', ['Desktop', 'Telegram', 'Teams'])
          tab.unmount()
        })

        it("the same when the switch's PUT answer is lost and a later read decides", async () => {
          const { fake, tab } = await showTab(undefined)
          openEdit()
          fireEvent.click(radio('Auto'))
          fireEvent.click(channelSwitch('slack'))
          contextRefMoves(fake)
          const put = fake.hold({ method: 'PUT', path: FOO })
          await clickSetToManual()
          await act(async () => {
            await put.arrived
            put.dropResponse()
          })
          await waitFor(() => expect(offSwitchResult()).not.toBeNull(), { timeout: 5_000 })
          await settle()
          expect(
            writes(fake).map(entry => [entry.applied, entry.delivered]),
            'one PUT, stored, its answer lost'
          ).toEqual([[true, false]])
          expect(reads(fake), "the PUT's read, and the read that decided").toHaveLength(2)
          expect(editNotices()).toEqual([SWITCH_NOTICES.saved])
          expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
          expect(manualDetails(), 'the base has the block').toEqual([
            manualDescription(NO_SKIP_TEXT),
          ])

          await raiseStopsAtGuard(fake, 'Auto', ['Desktop', 'Telegram', 'Teams'])
          tab.unmount()
        })

        it('another writer changed the Host before a per-tool save created the block: the next raise stops at the guard', async () => {
          const { fake, tab } = await showTab(undefined)
          openEdit()
          fireEvent.click(channelSwitch('slack'))
          contextRefMoves(fake)
          await perToolSaveHere()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { defaultPolicy: 'cli_only', tools: { http_request: true } }],
          ])
          expect(checkedIn(WHO_CAN_RAISE_LABEL), 'the policy the save stored').toEqual([
            'Nobody (Desktop only)',
          ])

          // With no ceiling stored, Desktop can already go up to Allow all:
          // the policy is what raises here.
          await raiseStopsAtGuard(fake, 'Everyone', ['Telegram', 'Teams'])
          tab.unmount()
        })

        it("a clean card in Edit: the switch after another writer's change keeps the base generation", async () => {
          const { fake, tab } = await showTab({ modeCeiling: 'auto' })
          openEdit()
          expect(shownDirty()).toBe(false)
          contextRefMoves(fake)
          const load = fake.hold({ method: 'GET', path: FOO_DETAIL })
          await clickSetToManual()
          await switchEnded()
          expect(
            detailLoads(fake).map(entry => entry.delivered),
            "the first load, and the switch's held one"
          ).toEqual([true, false])
          expect(editNotices()).toEqual([SWITCH_NOTICES.saved])
          expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])

          // The draft changes before that load, so the card is dirty when it
          // lands. Save waits for the newest load.
          fireEvent.click(radio('Auto'))
          await act(async () => {
            load.deliverNow()
          })
          await settle()
          await raiseStopsAtGuard(fake, 'Auto', ['Desktop', 'Telegram', 'Slack', 'Teams'])
          tab.unmount()
        })

        it("known gap: Edit again before the load takes the write's generation", async () => {
          // The settings source holds the switch's write until the load lands,
          // so a new Edit starts from its generation, over the other writer's
          // change: the raise is stored with no guard stop.
          const { fake, tab } = await showTab({ modeCeiling: 'auto' })
          openEdit()
          contextRefMoves(fake)
          const load = fake.hold({ method: 'GET', path: FOO_DETAIL })
          await clickSetToManual()
          await switchEnded()
          expect(editNotices()).toEqual([SWITCH_NOTICES.saved])
          fireEvent.click(cancelButton())
          openEdit()
          fireEvent.click(radio('Auto'))
          expect(detailLoads(fake).map(entry => entry.delivered)).toEqual([true, false])
          await act(async () => {
            load.deliverNow()
          })
          await settle()

          await clickSave()
          await confirmDialog()
          await waitFor(() => expect(editButton()).not.toBeNull())
          expect(
            writes(fake).map(entry => [entry.applied, entry.response?.status, sent(entry)])
          ).toEqual([
            [true, 200, { modeCeiling: 'manual' }],
            [true, 200, { modeCeiling: 'auto' }],
          ])
          tab.unmount()
        })
      })

      it('a stale switch event leaves the dialog open; its confirmed raise stops as switch_ran', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'manual' })
        // The switch reads Manual, and its answer waits.
        const switchRead = fake.hold({ method: 'GET', path: FOO })
        await clickSetToManual()
        await act(async () => {
          await switchRead.arrived
        })
        // A newer load reaches the clean card: its base is newer than that read.
        openEdit()
        await contextRefChangedElsewhere(fake)
        fireEvent.click(radio('Auto'))
        await clickSave()
        expect(shownDialog()).toBeVisible()

        await act(async () => {
          switchRead.deliverNow()
        })
        await switchEnded()
        expect(shownDialog(), 'the dialog stays').toBeVisible()
        expect(checkedIn(HIGHEST_MODE_LABEL), 'the draft stays').toEqual(['Auto'])
        expect(editNotices()).toEqual([])

        await confirmDialog()
        await waitFor(() => expect(cardMessage()).not.toBeNull())
        expect(cardMessage()?.textContent).toBe(SWITCH_RAN_MESSAGE)
        expect(reads(fake), "the switch's read and the save's").toHaveLength(2)
        expect(writes(fake), 'no PUT').toEqual([])
        tab.unmount()
      })

      it('a dialog the switch closed stays closed after the next load', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'auto' })
        openEdit()
        fireEvent.click(radio('Allow all'))
        const switchRead = fake.hold({ method: 'GET', path: FOO })
        await clickSetToManual()
        await act(async () => {
          await switchRead.arrived
        })
        await clickSave()
        expect(shownDialog()).toBeVisible()
        const load = fake.hold({ method: 'GET', path: FOO_DETAIL })
        await act(async () => {
          switchRead.deliverNow()
        })
        await switchEnded()
        expect(cardDialog(), 'the switch closed it').toBeNull()
        expect(shownDirty(), 'the draft is what the switch stored').toBe(false)

        await act(async () => {
          load.deliverNow()
        })
        await settle()
        expect(detailLoads(fake).map(entry => entry.delivered)).toEqual([true, true])
        const [put] = writes(fake)
        expect(put.applied, "the switch's PUT").toBe(true)
        expect(fake.log.indexOf(put), 'the load follows the PUT').toBeLessThan(
          fake.log.indexOf(detailLoads(fake)[1])
        )
        expect(cardDialog(), 'the load does not bring it back').toBeNull()
        expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
        expect(saveButton()).toBeDisabled()
        tab.unmount()
      })

      it('a per-tool save of this tab settles while the dialog is open: one confirm, one card PUT', async () => {
        const { fake, tab } = await showTab({ modeCeiling: 'manual' })
        const toolsPut = await perToolSaveHeld(fake)
        openEdit()
        fireEvent.click(radio('Auto'))
        await clickSave()
        expect(shownDialog()).toBeVisible()

        await act(async () => {
          toolsPut.deliverNow()
        })
        await settle()
        expect(writes(fake).map(entry => [entry.applied, entry.delivered, sent(entry)])).toEqual([
          [true, true, { modeCeiling: 'manual', tools: { http_request: true } }],
        ])
        expect(shownDialog(), 'the dialog stays').toBeVisible()

        await confirmDialog()
        // The save ends in the read view, or in a raise-guard stop's dialog.
        await waitFor(() => expect(editButton() ?? cardDialog()).not.toBeNull())
        expect(cardDialog(), 'no second dialog').toBeNull()
        expect(editButton()).not.toBeNull()
        expect(cardMessage()).toBeNull()
        expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
          [true, { modeCeiling: 'manual', tools: { http_request: true } }],
          [true, { modeCeiling: 'auto', tools: { http_request: true } }],
        ])
        tab.unmount()
      })

      it('a block this tab created while the first-save dialog is open: the confirm still stops and says to save again', async () => {
        const { fake, tab } = await showTab(undefined)
        const toolsPut = await perToolSaveHeld(fake)
        openEdit()
        fireEvent.click(radio('Auto'))
        fireEvent.click(radio('Everyone'))
        await clickSave()
        expect(shownDialog()).toBeVisible()

        await act(async () => {
          toolsPut.deliverNow()
        })
        await settle()
        expect(writes(fake).map(entry => [entry.applied, entry.delivered])).toEqual([[true, true]])
        expect(shownDialog(), 'the dialog stays').toBeVisible()
        const readsBefore = reads(fake).length

        await confirmDialog()
        await waitFor(() => expect(cardMessage()).not.toBeNull())
        expect(cardMessage()?.textContent).toBe(BLOCK_CREATED_SAVE_AGAIN_TEXT)
        expect(reads(fake), "the save's read").toHaveLength(readsBefore + 1)
        expect(writes(fake), 'the per-tool PUT only').toHaveLength(1)
        tab.unmount()
      })

      describe("§6.9 step 3: the block appears while the card's first save runs", () => {
        /**
         * An inheriting agent; the card's draft is `mode` with `policy`. Save,
         * confirm the first-save dialog, and hold the save's read, which the
         * fake answers from the Host as it is when the read arrives. Returns
         * the held read. Its PUT then carries that read's version.
         */
        async function firstSaveHeld(
          fake: FakeControlApi,
          mode: string,
          policy: string
        ): Promise<FakeHold> {
          openEdit()
          fireEvent.click(radio(mode))
          fireEvent.click(radio(policy))
          await clickSave()
          const cardRead = fake.hold({ method: 'GET', path: FOO })
          await confirmDialog()
          await act(async () => {
            await cardRead.arrived
          })
          return cardRead
        }

        it('card created by this tab while saving (per-tool first save): the card says to save again, keeps its draft, takes the block once the save has settled, and its next Save lands', async () => {
          const { fake, tab } = await showTab(undefined)
          const cardRead = await firstSaveHeld(fake, 'Auto', 'Everyone')
          await perToolSaveHere()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { defaultPolicy: 'cli_only', tools: { http_request: true } }],
          ])
          // The rule waits for the save to settle: the running save's card still inherits.
          expect(manualDetails()).toEqual([manualDescription(CLUSTER_DEFAULT_SKIP_TEXT)])

          await act(async () => {
            cardRead.deliverNow()
          })
          await waitFor(() => expect(cardMessage()).not.toBeNull())
          expect(cardMessage()?.textContent).toBe(BLOCK_CREATED_SAVE_AGAIN_TEXT)
          expect(cardMessage()).toHaveFocus()
          expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Auto'])
          expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Everyone'])
          // Its PUT carried the version of a read before the block, met a 409,
          // and the retry's read found the block (step 3).
          expect(
            writes(fake).map(entry => [entry.applied, entry.response?.status]),
            "the per-tool PUT, then the card's"
          ).toEqual([
            [true, 200],
            [false, 409],
          ])
          await settle()
          expect(manualDetails(), 'the base has the block now').toEqual([
            manualDescription(NO_SKIP_TEXT),
          ])

          await clickSave()
          await confirmDialog()
          await waitFor(() => expect(editButton()).not.toBeNull())
          expect(cardMessage()).toBeNull()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])[2]).toEqual([
            true,
            { defaultPolicy: 'channel_users', modeCeiling: 'auto', tools: { http_request: true } },
          ])
          tab.unmount()
        })

        it('partner: a block another writer created while the save ran stops it as created elsewhere, and the card still inherits', async () => {
          const { fake, tab } = await showTab(undefined)
          const cardRead = await firstSaveHeld(fake, 'Auto', 'Everyone')
          fake.writeExternal('foo', spec => {
            spec.approval = { defaultPolicy: 'cli_only', tools: { http_request: true } }
          })
          await act(async () => {
            notifyHostChanged('foo')
          })
          await settle()

          await act(async () => {
            cardRead.deliverNow()
          })
          await waitFor(() => expect(cardMessage()).not.toBeNull())
          expect(cardMessage()?.textContent).toBe(APPROVAL_CREATED_ELSEWHERE_MESSAGE)
          await settle()
          expect(manualDetails()).toEqual([manualDescription(CLUSTER_DEFAULT_SKIP_TEXT)])
          expect(checkedIn(HIGHEST_MODE_LABEL), 'the draft is kept').toEqual(['Auto'])
          expect(
            writes(fake).map(entry => [entry.applied, entry.response?.status]),
            "the card's PUT, refused: the version had moved"
          ).toEqual([[false, 409]])
          tab.unmount()
        })

        it('card created by this tab while saving (switch): the card says to save again; once settled it takes the block, Manual and the switch notice, and its next Save lands', async () => {
          const { fake, tab } = await showTab(undefined)
          const cardRead = await firstSaveHeld(fake, 'Manual', 'Nobody (Desktop only)')
          await clickSetToManual()
          await switchEnded()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { modeCeiling: 'manual' }],
          ])
          // Both rules wait for the save to settle.
          expect(manualDetails()).toEqual([manualDescription(CLUSTER_DEFAULT_SKIP_TEXT)])
          expect(editNotices()).toEqual([])

          await act(async () => {
            cardRead.deliverNow()
          })
          await waitFor(() => expect(cardMessage()).not.toBeNull())
          // The save raises nothing, so the switch check lets its PUT go; the
          // PUT meets a 409 and the retry's read finds the block (step 3).
          expect(
            writes(fake).map(entry => [entry.applied, entry.response?.status]),
            "the switch's PUT, then the card's"
          ).toEqual([
            [true, 200],
            [false, 409],
          ])
          expect(cardMessage()?.textContent).toBe(BLOCK_CREATED_SAVE_AGAIN_TEXT)
          await settle()
          expect(editNotices()).toEqual([SWITCH_NOTICES.saved])
          expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
          expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Nobody (Desktop only)'])
          expect(manualDetails()).toEqual([manualDescription(NO_SKIP_TEXT)])

          await clickSave()
          expect(cardDialog(), 'no longer a first save, and nothing rises').toBeNull()
          await waitFor(() => expect(editButton()).not.toBeNull())
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])[2]).toEqual([
            true,
            { modeCeiling: 'manual', defaultPolicy: 'cli_only' },
          ])
          tab.unmount()
        })

        /** Leaves the tab, delivers the card's held read, and returns the root toasts its end sends. */
        async function rootToastsAfterLeaving(
          tab: { leave(): void },
          cardRead: FakeHold
        ): Promise<string[]> {
          const toasts: string[] = []
          const unsubscribe = subscribeRootToast(message => {
            toasts.push(message)
          })
          try {
            tab.leave()
            await act(async () => {
              cardRead.deliverNow()
            })
            await waitFor(() => expect(toasts).not.toHaveLength(0))
            await settle()
          } finally {
            unsubscribe()
          }
          return toasts
        }

        it("B1 Ruling 40: a step-3 stop no card shows names this tab's own creation in the root toast", async () => {
          const { fake, tab } = await showTab(undefined)
          const cardRead = await firstSaveHeld(fake, 'Auto', 'Everyone')
          await perToolSaveHere()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { defaultPolicy: 'cli_only', tools: { http_request: true } }],
          ])

          const toasts = await rootToastsAfterLeaving(tab, cardRead)
          expect(
            writes(fake).map(entry => [entry.applied, entry.response?.status]),
            "the per-tool PUT, then the card's"
          ).toEqual([
            [true, 200],
            [false, 409],
          ])
          expect(toasts).toEqual([
            `Modes and channels for agent foo were not saved. ${BLOCK_CREATED_SAVE_AGAIN_TEXT}`,
          ])
          tab.unmount()
        })

        it('B1 Ruling 40 partner: a block another writer created still says "created elsewhere" in the root toast', async () => {
          const { fake, tab } = await showTab(undefined)
          const cardRead = await firstSaveHeld(fake, 'Auto', 'Everyone')
          fake.writeExternal('foo', spec => {
            spec.approval = { defaultPolicy: 'cli_only', tools: { http_request: true } }
          })

          const toasts = await rootToastsAfterLeaving(tab, cardRead)
          expect(
            writes(fake).map(entry => [entry.applied, entry.response?.status]),
            "the card's PUT, refused: the version had moved"
          ).toEqual([[false, 409]])
          expect(toasts).toEqual([
            `Modes and channels for agent foo were not saved. ${APPROVAL_CREATED_ELSEWHERE_MESSAGE}`,
          ])
          tab.unmount()
        })

        it("the stop's text follows this tab's own creation when that write's answer comes after the stop (B1 Ruling 41)", async () => {
          const { fake, tab } = await showTab(undefined)
          const cardRead = await firstSaveHeld(fake, 'Auto', 'Everyone')
          // This tab's per-tool first save: its PUT applies, and its answer waits.
          const toolsPut = fake.hold({ method: 'PUT', path: FOO })
          const driver = await approvalSettingsDriver()
          await driver.edit()
          await driver.editTool('http_request', 'required')
          await driver.save()
          await act(async () => {
            await toolsPut.arrived
          })
          act(() => toolsPut.applyNow())
          await waitFor(() => expect(writes(fake)[0]?.applied).toBe(true))

          // The card's save ends first: the tab does not know of its own write yet.
          await act(async () => {
            cardRead.deliverNow()
          })
          await waitFor(() => expect(cardMessage()).not.toBeNull())
          expect(
            writes(fake).map(entry => [entry.applied, entry.delivered, entry.response?.status]),
            "the per-tool PUT (applied, its answer not delivered), then the card's"
          ).toEqual([
            [true, false, 200],
            [false, true, 409],
          ])
          expect(cardMessage()?.textContent).toBe(APPROVAL_CREATED_ELSEWHERE_MESSAGE)

          // The per-tool answer reaches the tab: the stop was this tab's own block.
          await act(async () => {
            toolsPut.deliverNow()
          })
          await settle()
          expect(writes(fake)[0].delivered).toBe(true)
          expect(cardMessage()?.textContent).toBe(BLOCK_CREATED_SAVE_AGAIN_TEXT)
          expect(manualDetails(), 'the base has the block').toEqual([
            manualDescription(NO_SKIP_TEXT),
          ])
          expect(checkedIn(HIGHEST_MODE_LABEL), 'the draft is kept').toEqual(['Auto'])
          tab.unmount()
        })

        it('two switch runs while the save runs, the first creating the block and the second finding Manual: once settled the card has the block, Manual and the later notice', async () => {
          const { fake, tab } = await showTab(undefined)
          const cardRead = await firstSaveHeld(fake, 'Manual', 'Nobody (Desktop only)')
          await clickSetToManual()
          await switchEnded()
          await clickSetToManual()
          await switchEnded()
          expect(
            writes(fake).map(entry => [entry.applied, sent(entry)]),
            'the second run found Manual'
          ).toEqual([[true, { modeCeiling: 'manual' }]])

          await act(async () => {
            cardRead.deliverNow()
          })
          await waitFor(() => expect(cardMessage()).not.toBeNull())
          expect(cardMessage()?.textContent).toBe(BLOCK_CREATED_SAVE_AGAIN_TEXT)
          await settle()
          expect(editNotices()).toEqual([SWITCH_NOTICES.already])
          expect(checkedIn(HIGHEST_MODE_LABEL)).toEqual(['Manual'])
          expect(manualDetails(), 'the block exists').toEqual([manualDescription(NO_SKIP_TEXT)])

          await clickSave()
          expect(cardDialog()).toBeNull()
          await waitFor(() => expect(editButton()).not.toBeNull())
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])[2]).toEqual([
            true,
            { modeCeiling: 'manual', defaultPolicy: 'cli_only' },
          ])
          tab.unmount()
        })
      })

      describe('the per-tool section after a block this tab created (§6.9, B4s, D12, S12)', () => {
        /** The per-tool section; throws when the tab does not show it. */
        function toolsSection(): HTMLElement {
          const node = perToolSection()
          if (!node) throw new Error('The tab shows no per-tool section')
          return node
        }

        /** The per-tool first-save dialog (it renders outside the section), or null. */
        function firstSaveDialog(): HTMLElement | null {
          return screen.queryByRole('dialog', { name: FIRST_SAVE_DIALOG_TITLE })
        }

        /** The per-tool loosening dialog (it renders outside the section), or null. */
        function toolsLooseningDialog(): HTMLElement | null {
          return screen.queryByRole('alertdialog', { name: LOOSENING_DIALOG_TITLE })
        }

        /** The per-tool section's save message, or null. */
        function toolsMessage(): HTMLElement | null {
          return toolsSection().querySelector<HTMLElement>('.cu-host-approval-section__message')
        }

        /** The state a per-tool row shows, in either view. */
        function toolState(name: string): string | undefined {
          return toolsSection().querySelector<HTMLElement>(`[data-tool-row="${name}"]`)?.dataset
            .toolState
        }

        /** The per-tool section's Edit, or null in its edit view. */
        function toolsEditButton(): HTMLElement | null {
          return within(toolsSection()).queryByRole('button', { name: EDIT_TOOLS })
        }

        /** Opens the per-tool edit view and sets http_request to Required, which loosens nothing. */
        async function toolsDraft(): Promise<void> {
          const driver = await approvalSettingsDriver()
          await driver.edit()
          await driver.editTool('http_request', 'required')
        }

        /** Presses the per-tool Save, inside act. A first-save dialog that opens stays open. */
        async function clickToolsSave(): Promise<void> {
          const save = within(toolsSection()).getByRole('button', { name: 'Save' })
          await act(async () => {
            fireEvent.click(save)
          })
        }

        /** Waits for the per-tool read view, then for the loads its save started. */
        async function toolsSaved(): Promise<void> {
          await waitFor(() => expect(toolsEditButton()).not.toBeNull())
          await settle()
        }

        /** This tab's card saves Auto with "Everyone" on an inheriting agent: a first save, confirmed. */
        async function cardFirstSave(): Promise<void> {
          openEdit()
          fireEvent.click(radio('Auto'))
          fireEvent.click(radio('Everyone'))
          await clickSave()
          await confirmDialog()
          await waitFor(() => expect(editButton()).not.toBeNull())
        }

        it("U23 (B4s, D12, S12) this tab's switch creates the block while the per-tool first-save dialog is open: the dialog closes with the notice, the draft stays, and the next Save sends no policy", async () => {
          const { fake, tab } = await showTab(undefined)
          expect(screen.getByText(INHERITING_BANNER_TEXT)).toBeVisible()
          await toolsDraft()
          // The switch's read waits while the admin opens the first-save dialog.
          const switchRead = fake.hold({ method: 'GET', path: FOO })
          await clickSetToManual()
          await act(async () => {
            await switchRead.arrived
          })
          await clickToolsSave()
          expect(firstSaveDialog(), 'the first save asks for a policy').not.toBeNull()

          // The load the switch's notice starts is held, so the shown load is
          // still the Host with no block when the dialog closes.
          const noticeLoad = fake.hold({ method: 'GET', path: FOO_DETAIL })
          await act(async () => {
            switchRead.deliverNow()
          })
          await switchEnded()
          expect(
            writes(fake).map(entry => [entry.applied, sent(entry)]),
            'the block the switch created'
          ).toEqual([[true, { modeCeiling: 'manual' }]])
          expect(
            detailLoads(fake).map(entry => entry.delivered),
            'the first load, and the held notice load'
          ).toEqual([true, false])

          expect(firstSaveDialog(), 'the first-save dialog closed').toBeNull()
          expect(toolsMessage()?.textContent).toBe(BLOCK_CREATED_SAVE_AGAIN_TEXT)
          expect(toolsMessage()).toHaveFocus()
          expect(toolsEditButton(), 'the section is still in Edit').toBeNull()
          expect(toolState('http_request'), 'its draft is kept').toBe('required')
          // Task 13 carry: the inheriting banner and the per-tool section read
          // block existence from one source, this tab's own write, while the
          // shown load still has no block.
          expect(screen.queryByText(INHERITING_BANNER_TEXT)).toBeNull()

          await act(async () => {
            noticeLoad.deliverNow()
          })
          await settle()
          await clickToolsSave()
          expect(firstSaveDialog(), 'no longer a first save').toBeNull()
          await toolsSaved()
          expect(toolsMessage()).toBeNull()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { modeCeiling: 'manual' }],
            [true, { modeCeiling: 'manual', tools: { http_request: true } }],
          ])
          tab.unmount()
        })

        it('B1 Ruling 45: this tab\'s switch creates the block while the loosening dialog of a first save with "Everyone" is open: the dialog closes with the notice, nothing is written, and the next Save lands', async () => {
          const { fake, tab } = await showTab(undefined)
          await toolsDraft()
          // The switch's read waits while the admin goes through both dialogs.
          const switchRead = fake.hold({ method: 'GET', path: FOO })
          await clickSetToManual()
          await act(async () => {
            await switchRead.arrived
          })
          await clickToolsSave()
          const first = firstSaveDialog()
          if (!first) throw new Error('The first save shows no first-save dialog')
          fireEvent.change(within(first).getByLabelText(FIRST_SAVE_POLICY_LABEL), {
            target: { value: 'channel_users' },
          })
          await act(async () => {
            fireEvent.click(within(first).getByRole('button', { name: 'Save' }))
          })
          expect(firstSaveDialog()).toBeNull()
          expect(toolsLooseningDialog(), '"Everyone" on a first save loosens').not.toBeNull()

          await act(async () => {
            switchRead.deliverNow()
          })
          await switchEnded()
          expect(
            writes(fake).map(entry => [entry.applied, sent(entry)]),
            'only the block the switch created'
          ).toEqual([[true, { modeCeiling: 'manual' }]])
          expect(toolsLooseningDialog(), 'the loosening dialog closed').toBeNull()
          expect(toolsMessage()?.textContent).toBe(BLOCK_CREATED_SAVE_AGAIN_TEXT)
          expect(toolsMessage()).toHaveFocus()
          expect(toolsEditButton(), 'the section is still in Edit').toBeNull()
          expect(toolState('http_request'), 'its draft is kept').toBe('required')

          await settle()
          await clickToolsSave()
          expect(firstSaveDialog(), 'no longer a first save').toBeNull()
          expect(toolsLooseningDialog(), 'Required on http_request loosens nothing').toBeNull()
          await toolsSaved()
          expect(toolsMessage()).toBeNull()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { modeCeiling: 'manual' }],
            [true, { modeCeiling: 'manual', tools: { http_request: true } }],
          ])
          tab.unmount()
        })

        it("U26 (B4s, D12, S12) this tab's card first save creates the block while the per-tool section is dirty: the section stays in Edit with its draft, and its Save sends no policy of its own", async () => {
          const { fake, tab } = await showTab(undefined)
          expect(screen.getByText(INHERITING_BANNER_TEXT)).toBeVisible()
          await toolsDraft()
          // The load the card's notice starts is held, so the shown load is
          // still the Host with no block.
          const noticeLoad = fake.hold({ method: 'GET', path: FOO_DETAIL })
          await cardFirstSave()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { defaultPolicy: 'channel_users', modeCeiling: 'auto' }],
          ])
          expect(
            detailLoads(fake).map(entry => entry.delivered),
            'the first load, and the held notice load'
          ).toEqual([true, false])

          expect(toolsEditButton(), 'the section is still in Edit').toBeNull()
          expect(toolState('http_request'), 'its draft is kept').toBe('required')
          expect(toolsMessage(), 'no first-save dialog was open: no notice').toBeNull()
          // Task 13 carry: the banner and the section agree, from this tab's own write.
          expect(screen.queryByText(INHERITING_BANNER_TEXT)).toBeNull()

          await act(async () => {
            noticeLoad.deliverNow()
          })
          await settle()
          await clickToolsSave()
          expect(firstSaveDialog(), 'no longer a first save').toBeNull()
          await toolsSaved()
          expect(toolsMessage()).toBeNull()
          // The card's policy stays; the section sends none of its own.
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
            [true, { defaultPolicy: 'channel_users', modeCeiling: 'auto' }],
            [
              true,
              {
                defaultPolicy: 'channel_users',
                modeCeiling: 'auto',
                tools: { http_request: true },
              },
            ],
          ])
          tab.unmount()
        })

        it("U37 (B4s, D12) the per-tool first save runs, its PUT held at arrival, while this tab's card first save creates the block: the PUT meets a 409, the section says to save again with its draft kept, and its next Save lands with no policy of its own", async () => {
          const { fake, tab } = await showTab(undefined)
          await toolsDraft()
          const toolsPut = fake.hold({ method: 'PUT', path: FOO })
          // The driver answers the first-save dialog with "Nobody (Desktop only)".
          const driver = await approvalSettingsDriver()
          await driver.save()
          await act(async () => {
            await toolsPut.arrived
          })
          await cardFirstSave()
          expect(
            writes(fake).map(entry => [entry.applied, sent(entry)]),
            "the per-tool PUT waits; the card's landed"
          ).toEqual([
            [false, { defaultPolicy: 'cli_only', tools: { http_request: true } }],
            [true, { defaultPolicy: 'channel_users', modeCeiling: 'auto' }],
          ])
          expect(toolsMessage(), 'the per-tool save still runs').toBeNull()

          await act(async () => {
            toolsPut.deliverNow()
          })
          await waitFor(() => expect(toolsMessage()).not.toBeNull())
          expect(
            writes(fake).map(entry => [entry.applied, entry.response?.status]),
            "the per-tool PUT carried the version of a read before the card's write"
          ).toEqual([
            [false, 409],
            [true, 200],
          ])
          expect(toolsMessage()?.textContent).toBe(BLOCK_CREATED_SAVE_AGAIN_TEXT)
          expect(toolsMessage()).toHaveFocus()
          expect(toolsEditButton(), 'the section is still in Edit').toBeNull()
          expect(toolState('http_request'), 'its draft is kept').toBe('required')

          await settle()
          await clickToolsSave()
          expect(firstSaveDialog(), 'no longer a first save').toBeNull()
          await toolsSaved()
          expect(toolsMessage()).toBeNull()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])[2]).toEqual([
            true,
            { defaultPolicy: 'channel_users', modeCeiling: 'auto', tools: { http_request: true } },
          ])
          expect(storedApproval(fake)).toEqual({
            defaultPolicy: 'channel_users',
            modeCeiling: 'auto',
            tools: { http_request: true },
          })
          tab.unmount()
        })

        it('U37 partner: a block another writer creates while the per-tool first save runs stops it as created elsewhere, and its next Save is still a first save', async () => {
          const { fake, tab } = await showTab(undefined)
          await toolsDraft()
          const toolsPut = fake.hold({ method: 'PUT', path: FOO })
          const driver = await approvalSettingsDriver()
          await driver.save()
          await act(async () => {
            await toolsPut.arrived
          })
          fake.writeExternal('foo', spec => {
            spec.approval = { defaultPolicy: 'channel_users', modeCeiling: 'auto' }
          })
          // The tab loads the other writer's block; a dirty section's base
          // does not move on a load.
          await act(async () => {
            notifyHostChanged('foo')
          })
          await settle()

          await act(async () => {
            toolsPut.deliverNow()
          })
          await waitFor(() => expect(toolsMessage()).not.toBeNull())
          expect(
            writes(fake).map(entry => [entry.applied, entry.response?.status]),
            'the per-tool PUT, refused: the version had moved'
          ).toEqual([[false, 409]])
          expect(toolsMessage()?.textContent).toBe(APPROVAL_CREATED_ELSEWHERE_MESSAGE)
          expect(toolState('http_request'), 'its draft is kept').toBe('required')

          await settle()
          await clickToolsSave()
          expect(
            firstSaveDialog(),
            "another writer's block does not end this section's first save"
          ).not.toBeNull()
          tab.unmount()
        })

        it("the per-tool stop's text follows this tab's own creation when that write's answer comes after the stop (B1 Ruling 41 for the section)", async () => {
          const { fake, tab } = await showTab(undefined)
          await toolsDraft()
          const toolsPut = fake.hold({ method: 'PUT', path: FOO })
          const driver = await approvalSettingsDriver()
          await driver.save()
          await act(async () => {
            await toolsPut.arrived
          })
          // The card's first save: its PUT applies, and its answer waits.
          openEdit()
          fireEvent.click(radio('Auto'))
          fireEvent.click(radio('Everyone'))
          await clickSave()
          const cardPut = fake.hold({ method: 'PUT', path: FOO })
          await confirmDialog()
          await act(async () => {
            await cardPut.arrived
          })
          act(() => cardPut.applyNow())
          await waitFor(() => expect(writes(fake)[1]?.applied).toBe(true))

          // The per-tool save ends first: the tab does not know of its own write yet.
          await act(async () => {
            toolsPut.deliverNow()
          })
          await waitFor(() => expect(toolsMessage()).not.toBeNull())
          expect(
            writes(fake).map(entry => [entry.applied, entry.delivered, entry.response?.status]),
            "the per-tool PUT refused, then the card's (applied, its answer not delivered)"
          ).toEqual([
            [false, true, 409],
            [true, false, 200],
          ])
          expect(toolsMessage()?.textContent).toBe(APPROVAL_CREATED_ELSEWHERE_MESSAGE)

          // The card's answer reaches the tab: the stop was this tab's own block.
          await act(async () => {
            cardPut.deliverNow()
          })
          await waitFor(() => expect(editButton()).not.toBeNull())
          await settle()
          expect(toolsMessage()?.textContent).toBe(BLOCK_CREATED_SAVE_AGAIN_TEXT)
          expect(toolState('http_request'), 'its draft is kept').toBe('required')
          await clickToolsSave()
          expect(firstSaveDialog(), 'no longer a first save').toBeNull()
          await toolsSaved()
          expect(writes(fake).map(entry => [entry.applied, sent(entry)])[2]).toEqual([
            true,
            { defaultPolicy: 'channel_users', modeCeiling: 'auto', tools: { http_request: true } },
          ])
          tab.unmount()
        })

        describe("B1 Ruling 45: the per-tool stop counts only this tab's writes for the save's agent", () => {
          const BAR = '/api/v1/admin/hosts/bar'

          /** Starts the per-tool first save with its PUT held at arrival; returns the hold. */
          async function toolsFirstSaveHeld(fake: FakeControlApi): Promise<FakeHold> {
            await toolsDraft()
            const toolsPut = fake.hold({ method: 'PUT', path: FOO })
            // The driver answers the first-save dialog with "Nobody (Desktop only)".
            const driver = await approvalSettingsDriver()
            await driver.save()
            await act(async () => {
              await toolsPut.arrived
            })
            return toolsPut
          }

          /** Runs `run` and returns the root toasts about foo's per-tool overrides it sends. */
          async function fooToastsDuring(
            run: (seen: readonly string[]) => Promise<void>
          ): Promise<string[]> {
            const toasts: string[] = []
            const unsubscribe = subscribeRootToast(message => {
              if (message.startsWith('Per-tool overrides for agent foo')) toasts.push(message)
            })
            try {
              await run(toasts)
            } finally {
              unsubscribe()
            }
            return toasts
          }

          /** Delivers the held per-tool PUT, waits for its root toast, then for the work it starts. */
          async function deliverForToast(toolsPut: FakeHold, seen: readonly string[]) {
            await act(async () => {
              toolsPut.deliverNow()
            })
            await waitFor(() => expect(seen).not.toHaveLength(0))
            await settle()
          }

          /** The kept tab moves to bar, whose card first save creates bar's block. */
          async function barBlockCreatedHere(
            fake: FakeControlApi,
            tab: { rerenderKept(host: string): void }
          ): Promise<void> {
            tab.rerenderKept('bar')
            await waitFor(() => expect(editButton()).not.toBeNull())
            await settle()
            await cardFirstSave()
            expect(
              writes(fake, BAR).map(entry => [entry.applied, sent(entry)]),
              "this tab created bar's block"
            ).toEqual([[true, { defaultPolicy: 'channel_users', modeCeiling: 'auto' }]])
            await settle()
          }

          it("U37 with the tab left before the held PUT answers: the root toast names this tab's own creation", async () => {
            const { fake, tab } = await showTab(undefined)
            const toolsPut = await toolsFirstSaveHeld(fake)
            await cardFirstSave()
            expect(writes(fake).map(entry => [entry.applied, sent(entry)])).toEqual([
              [false, { defaultPolicy: 'cli_only', tools: { http_request: true } }],
              [true, { defaultPolicy: 'channel_users', modeCeiling: 'auto' }],
            ])

            const toasts = await fooToastsDuring(async seen => {
              tab.leave()
              await deliverForToast(toolsPut, seen)
            })
            expect(
              writes(fake).map(entry => [entry.applied, entry.response?.status]),
              "the per-tool PUT carried the version of a read before the card's write"
            ).toEqual([
              [false, 409],
              [true, 200],
            ])
            expect(toasts).toEqual([
              `Per-tool overrides for agent foo were not saved. ${BLOCK_CREATED_SAVE_AGAIN_TEXT}`,
            ])
            tab.unmount()
          })

          it('partner: a block another writer created still says "created elsewhere" in the root toast', async () => {
            const { fake, tab } = await showTab(undefined)
            const toolsPut = await toolsFirstSaveHeld(fake)
            fake.writeExternal('foo', spec => {
              spec.approval = { defaultPolicy: 'channel_users', modeCeiling: 'auto' }
            })

            const toasts = await fooToastsDuring(async seen => {
              tab.leave()
              await deliverForToast(toolsPut, seen)
            })
            expect(
              writes(fake).map(entry => [entry.applied, entry.response?.status]),
              'the per-tool PUT, refused: the version had moved'
            ).toEqual([[false, 409]])
            expect(toasts).toEqual([
              `Per-tool overrides for agent foo were not saved. ${APPROVAL_CREATED_ELSEWHERE_MESSAGE}`,
            ])
            tab.unmount()
          })

          it("a block this tab created for bar while foo's save ran does not count for foo: foo's root toast says created elsewhere", async () => {
            const { fake, tab } = await showTab(undefined, { others: { bar: seedHost('bar') } })
            const toolsPut = await toolsFirstSaveHeld(fake)
            await barBlockCreatedHere(fake, tab)
            fake.writeExternal('foo', spec => {
              spec.approval = { defaultPolicy: 'channel_users', modeCeiling: 'auto' }
            })

            const toasts = await fooToastsDuring(seen => deliverForToast(toolsPut, seen))
            expect(
              writes(fake).map(entry => [entry.applied, entry.response?.status]),
              "foo's per-tool PUT, refused: the version had moved"
            ).toEqual([[false, 409]])
            expect(toasts).toEqual([
              `Per-tool overrides for agent foo were not saved. ${APPROVAL_CREATED_ELSEWHERE_MESSAGE}`,
            ])
            tab.unmount()
          })

          it("Minor 1: foo's save runs, the tab creates bar's block and comes back to foo, and another writer's block stops foo's save: the section says created elsewhere", async () => {
            const { fake, tab } = await showTab(undefined, { others: { bar: seedHost('bar') } })
            const toolsPut = await toolsFirstSaveHeld(fake)
            await barBlockCreatedHere(fake, tab)
            tab.rerenderKept('foo')
            await waitFor(() => expect(editButton()).not.toBeNull())
            await settle()
            fake.writeExternal('foo', spec => {
              spec.approval = { defaultPolicy: 'channel_users', modeCeiling: 'auto' }
            })

            await act(async () => {
              toolsPut.deliverNow()
            })
            await waitFor(() => expect(toolsMessage()).not.toBeNull())
            expect(
              writes(fake).map(entry => [entry.applied, entry.response?.status]),
              "foo's per-tool PUT, refused: the version had moved"
            ).toEqual([[false, 409]])
            expect(toolsMessage()?.textContent).toBe(APPROVAL_CREATED_ELSEWHERE_MESSAGE)
            tab.unmount()
          })
        })
      })
    })
  })
})

describe('Approvals tab column widths (#2007 review AL-5)', () => {
  it('take their label column from a declared token, not a raw rem value', () => {
    const selectors = [
      '.cu-host-approvals-tab__row',
      '.cu-host-approvals-tab__card-option',
      '.cu-host-approvals-tab__card-result .cu-host-approvals-tab__row',
    ]
    for (const selector of selectors) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const rule =
        CONTROL_UI_CSS.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
      const columns = rule.match(/grid-template-columns:\s*([^;]+);/)?.[1] ?? ''
      const token = columns.match(/var\((--cu-[a-z-]+)\)/)?.[1]
      expect(token, selector).toBeDefined()
      expect(columns, selector).not.toMatch(/\d(?:\.\d+)?rem/)
      expect(CONTROL_UI_CSS, `${token} is declared`).toMatch(
        new RegExp(`\\n\\s*${token}:\\s*minmax\\([^;]+\\);`)
      )
    }
  })
})

describe('Approvals tab narrow layout (#2007 review AL-4)', () => {
  it('keeps each radio beside its label, line and Details at 640px and below', () => {
    // Each 640px block's body: rules one level deep, up to the block's own brace.
    const media = Array.from(
      CONTROL_UI_CSS.matchAll(
        /@media\s*\(max-width:\s*640px\)\s*\{((?:[^{}]*\{[^{}]*\})*[^{}]*)\}/g
      ),
      match => match[1]
    ).find(block => block.includes('.cu-host-approvals-tab__card-option'))
    expect(media, 'a 640px block styles the radio rows').toBeDefined()
    const ruleIn = (selector: string) =>
      media?.match(
        new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(?:,[^{]*)?\\{([^}]*)\\}`)
      )?.[1] ?? ''

    expect(ruleIn('.cu-host-approvals-tab__card-option')).toMatch(
      /grid-template-columns:\s*auto minmax\(0, 1fr\);/
    )
    expect(
      ruleIn(
        '.cu-host-approvals-tab__card-option > .cu-field > .cu-host-approvals-tab__card-option-line'
      )
    ).toMatch(/grid-column:\s*2;/)
    expect(ruleIn('.cu-host-approvals-tab__card-details')).toMatch(/grid-column:\s*2;/)
  })

  it("stacks a per-tool row's name, select and description at 640px and below", () => {
    const media = Array.from(
      CONTROL_UI_CSS.matchAll(
        /@media\s*\(max-width:\s*640px\)\s*\{((?:[^{}]*\{[^{}]*\})*[^{}]*)\}/g
      ),
      match => match[1]
    ).find(block => block.includes('.cu-host-approval-row > .cu-field'))
    expect(media, 'a 640px block styles the per-tool rows').toBeDefined()
    // The block overrides the row rules at the same specificity, so it must come after them.
    expect(CONTROL_UI_CSS.indexOf(media as string)).toBeGreaterThan(
      CONTROL_UI_CSS.search(/(?:^|\n)\.cu-host-approval-row > \.cu-field\s*\{/)
    )
    const ruleIn = (selector: string) =>
      media?.match(
        new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`)
      )?.[1] ?? ''

    expect(ruleIn('.cu-host-approval-row > .cu-field')).toMatch(
      /grid-template-columns:\s*minmax\(0, 1fr\);/
    )
    expect(ruleIn('.cu-host-approval-row > .cu-field > .cu-host-approval-row__state')).toMatch(
      /grid-column:\s*1;[\s\S]*grid-row:\s*auto;/
    )
  })
})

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
 * shown, and whether Save is enabled. The save itself is asserted with the
 * dialog and the save wiring.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  CLUSTER_DEFAULT_TEXT,
  UNSAVED_CHANGES_TEXT,
} from '../../components/HostApprovalSection/constants'
import { ModesCard } from '../../components/HostApprovalsTab/ModesCard'
import {
  ALLOW_ALL_DESCRIPTION,
  AUTO_DESCRIPTION,
  BLOCKED_ROW_TEXT,
  CANCEL_LABEL,
  CHANGED_ELSEWHERE_TEXT,
  CHANNEL_COLUMN_LABEL,
  CHANNEL_SETTINGS_NOTE,
  CHANNEL_SWITCH_NOTE,
  CLUSTER_DEFAULT_SKIP_TEXT,
  DETAILS_LABEL,
  EMAIL_APPROVER_NOTE,
  FIXED_CHANNELS_ONLY_LABEL,
  FIXED_CHANNELS_ONLY_NOTE,
  FIXED_CHANNEL_ALLOW_ALL_DESCRIPTION,
  HIGHEST_MODE_LABEL,
  HIGHEST_MODE_LINES,
  HOW_TO_FIND_IDS_LABEL,
  HOW_TO_FIND_IDS_URL,
  INHERITED_POLICY_TEXT,
  JUDGE_NOTE,
  LISTED_ID_HINTS,
  LISTED_ID_REPEAT_ERROR,
  LISTED_ID_SPACES_ERROR,
  LISTED_PEOPLE_HINTS,
  LISTED_PEOPLE_LABEL,
  MAY_RUN_ABOVE_MANUAL_LABEL,
  MODES_CARD_TITLE,
  POLICY_CHOICES,
  RESULT_LABEL,
  RESULT_LISTED_BLOCKED,
  RESULT_NONE_LISTED,
  RESULT_POLICY_UNKNOWN,
  RESULT_SWITCH_OFF,
  SAVE_LABEL,
  UNBLOCKED_TEXT,
  UNBLOCK_LABEL,
  WHO_CAN_RAISE_LABEL,
  listedPeopleNote,
  manualDescription,
  unknownPolicyChoiceText,
} from '../../components/HostApprovalsTab/constants'
import { RESULT_CHANNELS, resultLineOf } from '../../components/HostApprovalsTab/resultLines'
import type { HostResource } from '../../lib/api'
import type { MessagingChannel } from '../../lib/approvalEffective'
import { neverAskTools } from '../../lib/approvalToolCatalog'
import {
  type ApprovalDisplayView,
  type ApprovalTabState,
  createApprovalTabState,
} from '../../lib/hostApprovalDisplay'
import {
  approvalSettingsDriver,
  renderApprovalsTab,
  resetApprovalTestState,
  tabLoadBanner,
  unanswered,
} from '../../test/fixtures/approvalPageHarness'
import { seedHost } from '../../test/fixtures/approvalSection'
import { materializeHostResource } from '../../test/fixtures/contextResource'
import { type FakeControlApi, createFakeControlApi } from '../../test/fixtures/fakeControlApi'

const FOO_DETAIL = '/api/v1/admin/hosts/foo/detail'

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

/** The fake as control-api runs since spec §6.8, holding foo with `approval` (none when undefined). */
function tabFake(approval: Block | undefined): FakeControlApi {
  return createFakeControlApi({
    hosts: { foo: seedHost('foo', approval === undefined ? {} : { approval }) },
    crd: 'current',
    versionRule: true,
  })
}

/** Renders the tab for foo over `approval` and waits for its first load. */
async function showTab(approval: Block | undefined) {
  const fake = tabFake(approval)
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

/** Opens the card's edit view with its Edit button. */
function openEdit(): void {
  fireEvent.click(within(card()).getByRole('button', { name: 'Edit' }))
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
    .map(node => node.closest('label')?.textContent ?? '')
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
    expect(FIXED_CHANNELS_ONLY_LABEL).toBe('Allow all in Telegram, Slack and Teams only')
    expect(FIXED_CHANNELS_ONLY_NOTE).toBe(
      "Up to each channel's cap. Desktop and email stay at Manual."
    )
    expect(AUTO_DESCRIPTION).toBe(
      'Read-only shell runs after a model check. http_request runs with no card; unless your platform team set an HTTP allowlist, it can reach any public address. git_read runs with no card when it returns only names and metadata.'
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
        mode: 'Allow all in Telegram, Slack and Teams only',
        approval: { tools: { http_request: false } },
        value: () => FIXED_CHANNELS_ONLY_LABEL,
        notes: () => [FIXED_CHANNELS_ONLY_NOTE, FIXED_CHANNEL_ALLOW_ALL_DESCRIPTION],
        neverAsk: true,
        judge: null,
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
      // The judge works in Auto, which a session reaches only under a stored
      // Auto or Allow all ceiling (spec §6.10).
      if (judge === null) {
        expect(readRow('Shell judge'), 'no judge row').toBeNull()
      } else {
        expect(rowValue('Shell judge')).toBe(judge)
        expect(rowNotes('Shell judge')).toEqual([JUDGE_NOTE])
      }
      expect(within(card()).getByRole('button', { name: 'Edit' })).toBeInTheDocument()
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
    expect(rowValue(WHO_CAN_RAISE_LABEL)).toBe(CLUSTER_DEFAULT_TEXT)
    const inheriting = { policyFromClusterDefault: true }
    expect(resultTexts()).toEqual(
      RESULT_CHANNELS.map(channel => resultLineOf({}, channel, inheriting).text)
    )
    const rows = resultRows()
    expect(rows[1].text).toBe('Allow all for anyone the cluster default allows (not shown here)')
    expect(rows[0].text).toBe('Manual: the highest mode keeps Desktop and email at Manual')
    expect(rows[4].text).toBe('Manual: the highest mode keeps Desktop and email at Manual')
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

  it('after a Retry whose load applies, the focus moves to the Modes and channels heading (Ruling 46)', async () => {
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
    it("the edit view's strings are spec §6.2's", () => {
      expect(HIGHEST_MODE_LINES).toEqual({
        manual: 'Gated tool calls ask, with exceptions.',
        auto: 'Read-only shell runs after a model check.',
        allow_all: 'Gated calls run with no card, including tools set to Required.',
        fixed_channels_only: 'Desktop and email stay at Manual.',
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
        teams: 'One Teams user ID per line, as the bot receives it.',
        email:
          'One address per line, exactly as the From header has it. Capital letters count. Anyone who can send mail as this address counts.',
      })
      expect(CHANNEL_SWITCH_NOTE).toBe(
        'Telegram, Slack, Teams: on runs chats at the highest mode, for the people the policy allows; off keeps them at Manual. Email: on lets a sender raise their own chat by sending "approval-mode auto" or "approval-mode allow-all", up to the highest mode.'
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

    it('the edit view follows the §6.2 sketch', async () => {
      const { tab } = await showTab(SKETCH_BLOCK)
      openEdit()

      expect(within(card()).getByRole('heading', { name: MODES_CARD_TITLE })).toBeInTheDocument()
      expect(within(card()).queryByRole('button', { name: 'Edit' }), 'no Edit').toBeNull()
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
      expect(within(card()).getByRole('button', { name: 'Edit' })).toBeInTheDocument()
      tab.unmount()
    })

    it('U22 (B19, D8) on an inheriting agent no policy is checked, the group says so, and Save waits for a choice', async () => {
      const { tab } = await showTab(undefined)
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

      fireEvent.click(radio('Everyone'))
      expect(checkedIn(WHO_CAN_RAISE_LABEL)).toEqual(['Everyone'])
      expect(within(group(WHO_CAN_RAISE_LABEL)).queryByText(INHERITED_POLICY_TEXT)).toBeNull()
      expect(shownDirty(), 'a chosen policy alone makes the card dirty').toBe(true)
      expect(saveButton()).toBeEnabled()
      // The chosen policy now decides the lines.
      expect(resultText('Telegram')).toBe('Allow all for everyone')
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
        const { tab } = await showTab(SKETCH_BLOCK)
        openEdit()

        // Blank and whitespace-only lines are dropped: no message, and they list no one.
        typeListed('telegram', '123456789\n\n   \n555\n')
        expect(listedMessages('telegram')).toEqual({ errors: [], hints: [] })
        expect(resultText('Telegram')).toBe('Auto for 2 listed people, Manual for everyone else')
        expect(saveButton()).toBeEnabled()

        for (const text of ['123456789\n12 34', '123456789\n12​34']) {
          typeListed('telegram', text)
          expect(listedMessages('telegram').errors).toEqual([LISTED_ID_SPACES_ERROR])
          expect(listedArea('telegram')).toHaveAttribute('aria-invalid', 'true')
          expect(saveButton()).toBeDisabled()
        }

        typeListed('telegram', '123456789\n555\n555')
        expect(listedMessages('telegram')).toEqual({ errors: [LISTED_ID_REPEAT_ERROR], hints: [] })
        expect(saveButton()).toBeDisabled()

        typeListed('telegram', '123456789\n555')
        expect(listedMessages('telegram')).toEqual({ errors: [], hints: [] })
        expect(listedArea('telegram')).not.toHaveAttribute('aria-invalid')
        expect(saveButton()).toBeEnabled()
        tab.unmount()
      })

      it('U33 a list hidden by a change of policy keeps its draft, and its errors block Save only while it shows', async () => {
        const { tab } = await showTab(SKETCH_BLOCK)
        openEdit()
        typeListed('telegram', '12 34')
        expect(listedMessages('telegram').errors).toEqual([LISTED_ID_SPACES_ERROR])
        expect(saveButton()).toBeDisabled()

        fireEvent.click(radio('Everyone'))
        expect(listedArea('telegram'), 'the column is hidden').toBeNull()
        expect(within(card()).queryByRole('columnheader', { name: LISTED_PEOPLE_LABEL })).toBeNull()
        expect(saveButton()).toBeEnabled()

        fireEvent.click(radio('Only listed people'))
        expect(listedArea('telegram')?.value).toBe('12 34')
        expect(listedMessages('telegram').errors).toEqual([LISTED_ID_SPACES_ERROR])
        expect(saveButton()).toBeDisabled()
        tab.unmount()
      })

      it('U33 a stored ["123","123"] the admin did not change shows no error, and Save stays enabled for another change', async () => {
        const { tab } = await showTab({
          modeCeiling: 'auto',
          defaultPolicy: 'designated_approvers',
          channels: { telegram: { approvers: ['123', '123'] } },
        })
        openEdit()
        expect(listedArea('telegram')?.value).toBe('123\n123')
        expect(listedMessages('telegram')).toEqual({ errors: [], hints: [] })

        fireEvent.click(channelSwitch('slack'))
        expect(shownDirty()).toBe(true)
        expect(saveButton()).toBeEnabled()
        expect(listedMessages('telegram')).toEqual({ errors: [], hints: [] })
        tab.unmount()
      })
    })

    it('D10 (form half) after Unblock the row reads "Unblocked. Save to apply." and the card is dirty', async () => {
      const { tab } = await showTab({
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
      tab.unmount()
    })

    describe('the focus stays in the card when the pressed button goes', () => {
      it('after Edit, the checked highest mode has the focus', async () => {
        const { tab } = await showTab(SKETCH_BLOCK)
        const edit = within(card()).getByRole('button', { name: 'Edit' })
        act(() => edit.focus())
        expect(edit).toHaveFocus()

        fireEvent.click(edit)
        expect(within(card()).queryByRole('button', { name: 'Edit' })).toBeNull()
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
      ['telegram', '123456789\nabc'],
      ['slack', 'U012AB3CD\nu012ab3cd'],
      ['teams', 'josé'],
      ['email', 'ana@example.com\nana'],
    ] as const)('a hint does not block Save (%s)', async (channel, text) => {
      const { tab } = await showTab(SKETCH_BLOCK)
      openEdit()
      typeListed(channel, text)
      expect(listedMessages(channel)).toEqual({ errors: [], hints: [LISTED_ID_HINTS[channel]] })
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
        ).toEqual([DETAILS_LABEL, DETAILS_LABEL, DETAILS_LABEL])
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
        errors: [LISTED_ID_SPACES_ERROR],
        hints: [LISTED_ID_HINTS.telegram],
      })
      expect(saveButton()).toBeDisabled()

      typeListed('telegram', '123,456')
      expect(listedMessages('telegram')).toEqual({
        errors: [],
        hints: [LISTED_ID_HINTS.telegram],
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
})

/**
 * The Modes and channels card (spec §6.2 "Read view", §6.10). The card
 * replaces PR A's "Approval modes" and "Who can run above Manual from a
 * channel" sections: the highest mode with its description, the shell judge,
 * the policy, one Result line per chat type and the channel settings note.
 *
 * Most tests render the tab over the fake control-api (`renderApprovalsTab`):
 * only `fetch` is replaced, so the real `lib/api` client and the display state
 * run (spec A6). The late-answer window of the display state (Task 8) is built
 * with the real display state and given to the card as the tab gives it.
 * Every read is scoped to the card, so a tab without it fails here for that
 * reason. The card's new strings are pinned once as literals; the other tests
 * import them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CLUSTER_DEFAULT_TEXT } from '../../components/HostApprovalSection/constants'
import { ModesCard } from '../../components/HostApprovalsTab/ModesCard'
import {
  ALLOW_ALL_DESCRIPTION,
  AUTO_DESCRIPTION,
  CHANNEL_SETTINGS_NOTE,
  EMAIL_APPROVER_NOTE,
  FIXED_CHANNELS_ONLY_LABEL,
  FIXED_CHANNELS_ONLY_NOTE,
  FIXED_CHANNEL_ALLOW_ALL_DESCRIPTION,
  JUDGE_NOTE,
  MODES_CARD_TITLE,
  RESULT_LABEL,
  WHO_CAN_RAISE_LABEL,
  listedPeopleNote,
  manualDescription,
} from '../../components/HostApprovalsTab/constants'
import { RESULT_CHANNELS, resultLineOf } from '../../components/HostApprovalsTab/resultLines'
import type { HostResource } from '../../lib/api'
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
})

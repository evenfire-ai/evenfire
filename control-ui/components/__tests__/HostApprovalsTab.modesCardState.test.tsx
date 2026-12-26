/**
 * The Modes and channels card's state (`useModesCard`) and its listed-people
 * parser (spec §6.9 "card state", §6.2 "Listed people"; §7 D3, D3g, D5, D8,
 * D12 and D14).
 *
 * The card's `stored` and `source` are what the tab passes it: the composed
 * Host and the settings source of one `view()` of the tab's display state
 * (lib/hostApprovalDisplay), so every input here is that state's own output.
 * Host objects are control-api's Host shape from test/fixtures/contextResource;
 * `at` stamps the `metadata.generation` the apiserver returns.
 */
import { describe, expect, it } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import type { HostResource } from '../../lib/api'
import { approvalBlockOf, cardSettingsOf } from '../../lib/approvalEffective'
import {
  type ApprovalDisplayView,
  type ApprovalTabState,
  createApprovalTabState,
} from '../../lib/hostApprovalDisplay'
import { materializeHostResource } from '../../test/fixtures/contextResource'
import {
  LISTED_ID_HINTS,
  LISTED_ID_REPEAT_ERROR,
  LISTED_ID_SPACES_ERROR,
} from '../HostApprovalsTab/constants'
import { parseListedPeople } from '../HostApprovalsTab/listedPeople'
import { useModesCard } from '../HostApprovalsTab/useModesCard'

type Block = Record<string, unknown>

type CardProps = Parameters<typeof useModesCard>[0]

/** Agent `name` as control-api returns it; `approval` is its `spec.approval`, none when undefined. */
function host(name: string, approval?: Block): HostResource {
  return materializeHostResource(
    {
      metadata: { name },
      spec: {
        host: name,
        contextRef: 'ctx-a',
        secretRef: `${name}-llm`,
        channels: [],
        model: { provider: 'claude', name: 'claude-sonnet-4-6' },
      },
    },
    { spec: approval === undefined ? {} : { approval } }
  )
}

/** `resource` at `metadata.generation` `generation`. */
function at(generation: number, resource: HostResource): HostResource {
  return {
    ...resource,
    metadata: { ...resource.metadata, resourceVersion: `rv-${generation}`, generation },
  }
}

function view(tab: ApprovalTabState): ApprovalDisplayView {
  const shown = tab.view()
  if (!shown) throw new Error('The display state has applied no load')
  return shown
}

/** Applies a load of `data` that started after every write, and returns the view. */
function load(tab: ApprovalTabState, data: HostResource): ApprovalDisplayView {
  expect(tab.applyLoad(tab.startLoad(), data)).toBe(true)
  return view(tab)
}

/** A display state for agent `name` with one load at `generation` applied. */
function tabWith(name: string, generation: number, approval?: Block): ApprovalTabState {
  const tab = createApprovalTabState(name)
  load(tab, at(generation, host(name, approval)))
  return tab
}

type OwnWrite = NonNullable<CardProps['switchEvent']>

/**
 * What the tab passes the card for `shown`: the last own write of each kind,
 * none by default, and whether a save of the card runs.
 */
function propsOf(
  shown: ApprovalDisplayView,
  own: Partial<Pick<CardProps, 'switchEvent' | 'ownToolsWrite' | 'saving'>> = {}
): CardProps {
  return {
    stored: shown.host,
    source: shown.settingsSource,
    saving: false,
    switchEvent: null,
    ownToolsWrite: null,
    ...own,
  }
}

/** A "Set to Manual now" run that stored `stored`; the read under its PUT was at `readGeneration`. */
function switchRun(
  seq: number,
  stored: HostResource,
  readGeneration: number | undefined,
  extra: Partial<Pick<OwnWrite, 'kind' | 'created'>> = {}
): OwnWrite {
  return { seq, origin: 'switch', kind: 'saved', stored, created: false, readGeneration, ...extra }
}

/** A per-tool save that stored `stored`; the read under its PUT was at `readGeneration`. */
function toolsSave(
  seq: number,
  stored: HostResource,
  readGeneration: number | undefined,
  extra: Partial<Pick<OwnWrite, 'created'>> = {}
): OwnWrite {
  return { seq, origin: 'tools', kind: 'saved', stored, created: false, readGeneration, ...extra }
}

function renderCard(initial: CardProps) {
  return renderHook((props: CardProps) => useModesCard(props), { initialProps: initial })
}

/** Each channel's settings on an agent with no settings of its own (`cardSettingsOf(undefined)`). */
const CODE_DEFAULT_CHANNELS = {
  telegram: { allowModeChange: true, enabled: true, approvers: [] },
  email: { allowModeChange: false, enabled: true, approvers: [] },
  slack: { allowModeChange: true, enabled: true, approvers: [] },
  teams: { allowModeChange: true, enabled: true, approvers: [] },
}

describe('useModesCard — new data', () => {
  const block = {
    modeCeiling: 'manual',
    defaultPolicy: 'designated_approvers',
    channels: { slack: { approvers: ['U1'] } },
  }
  const newer = {
    modeCeiling: 'manual',
    defaultPolicy: 'designated_approvers',
    channels: { slack: { approvers: ['U2'] } },
  }

  it('starts in the read view with the settings source as base and the draft seeded from it', () => {
    const shown = view(tabWith('foo', 4, block))
    const { result } = renderCard(propsOf(shown))

    expect(result.current.state).toEqual({
      stored: shown.host,
      base: { block, blockExists: true, generation: 4 },
      draft: {
        highestMode: 'manual',
        policy: 'designated_approvers',
        channels: {
          telegram: { allowModeChange: true, enabled: true, listedText: '' },
          email: { allowModeChange: false, enabled: true, listedText: '' },
          slack: { allowModeChange: true, enabled: true, listedText: 'U1' },
          teams: { allowModeChange: true, enabled: true, listedText: '' },
        },
      },
      editing: false,
      editSession: 0,
      changedElsewhere: false,
      switchNotice: null,
      switchApplied: 0,
    })
    expect(result.current.isDirty).toBe(false)
  })

  it('a dirty card keeps its base when new data arrives (D3, D3g)', () => {
    const tab = tabWith('foo', 4, block)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())
    act(() => result.current.setHighestMode('auto'))
    expect(result.current.isDirty).toBe(true)
    const before = structuredClone(result.current.state.base)
    expect(before).toEqual({ block, blockExists: true, generation: 4 })

    // Another Slack list, at another generation: neither moves the base.
    const next = load(tab, at(6, host('foo', newer)))
    rerender(propsOf(next))

    expect(result.current.state.stored).toBe(next.host)
    expect(result.current.state.base).toEqual(before)
    expect(result.current.state.draft.highestMode).toBe('auto')
    expect(result.current.state.draft.channels.slack.listedText).toBe('U1')
  })

  it('a clean card takes it: the base is the new block and the draft is reseeded', () => {
    const tab = tabWith('foo', 4, block)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())
    expect(result.current.isDirty).toBe(false)

    const next = load(tab, at(6, host('foo', newer)))
    rerender(propsOf(next))

    expect(result.current.state.stored).toBe(next.host)
    expect(result.current.state.base).toEqual({ block: newer, blockExists: true, generation: 6 })
    expect(result.current.state.draft.channels.slack.listedText).toBe('U2')
    expect(result.current.state.editing).toBe(true)
    expect(result.current.isDirty).toBe(false)
  })

  it('Cancel reseeds from the latest data', () => {
    const tab = tabWith('foo', 4, block)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())
    act(() => result.current.setHighestMode('auto'))
    rerender(propsOf(load(tab, at(6, host('foo', newer)))))
    expect(result.current.state.base.generation).toBe(4)

    act(() => result.current.cancel())

    expect(result.current.state.editing).toBe(false)
    expect(result.current.state.base).toEqual({ block: newer, blockExists: true, generation: 6 })
    expect(result.current.state.draft.highestMode).toBe('manual')
    expect(result.current.state.draft.channels.slack.listedText).toBe('U2')
    expect(result.current.isDirty).toBe(false)
  })

  it('close ends only the edit session it names', () => {
    const { result } = renderCard(propsOf(view(tabWith('foo', 4, block))))
    act(() => result.current.edit())
    const session = result.current.state.editSession
    act(() => result.current.setHighestMode('auto'))

    act(() => result.current.close(session - 1))
    expect(result.current.state.editing).toBe(true)
    expect(result.current.state.draft.highestMode).toBe('auto')

    act(() => result.current.close(session))
    expect(result.current.state.editing).toBe(false)
    expect(result.current.state.draft.highestMode).toBe('manual')
  })

  it("another agent's data ends the edit session", () => {
    const { result, rerender } = renderCard(propsOf(view(tabWith('foo', 4, block))))
    act(() => result.current.edit())
    act(() => result.current.setHighestMode('auto'))

    rerender(propsOf(view(tabWith('bar', 2, { modeCeiling: 'allow_all' }))))

    expect(result.current.state.editing).toBe(false)
    expect(result.current.state.base).toEqual({
      block: { modeCeiling: 'allow_all' },
      blockExists: true,
      generation: 2,
    })
    expect(result.current.state.draft.highestMode).toBe('allow_all')
    expect(result.current.isDirty).toBe(false)
  })
})

describe('useModesCard — "These settings were just changed elsewhere"', () => {
  const block = {
    defaultPolicy: 'designated_approvers',
    channels: { slack: { approvers: ['U1'] } },
  }
  const other = {
    defaultPolicy: 'designated_approvers',
    channels: { slack: { approvers: ['U2'] } },
  }

  it('an open clean card says when new data changed what it showed', () => {
    const tab = tabWith('foo', 4, block)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())

    // An unchanged reload: the card takes it and says nothing.
    const same = load(tab, at(4, host('foo', block)))
    rerender(propsOf(same))
    expect(result.current.state.stored).toBe(same.host)
    expect(result.current.state.changedElsewhere).toBe(false)

    // A load with another Slack list.
    rerender(propsOf(load(tab, at(5, host('foo', other)))))
    expect(result.current.state.draft.channels.slack.listedText).toBe('U2')
    expect(result.current.state.changedElsewhere).toBe(true)

    // An unchanged reload does not end it; the next edit does.
    rerender(propsOf(load(tab, at(5, host('foo', other)))))
    expect(result.current.state.changedElsewhere).toBe(true)
    act(() => result.current.setSwitch('slack', false))
    expect(result.current.state.changedElsewhere).toBe(false)
  })

  it("a reload with the same values moves stored and base and keeps the admin's list text", () => {
    const tab = tabWith('foo', 4, block)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())
    // The admin pressed Enter: a trailing blank line. The entries equal the
    // stored list, so the card is clean.
    act(() => result.current.setListedText('slack', 'U1\n'))
    expect(result.current.isDirty).toBe(false)

    const same = load(tab, at(5, host('foo', block)))
    rerender(propsOf(same))

    expect(result.current.state.stored).toBe(same.host)
    expect(result.current.state.base).toEqual({ block, blockExists: true, generation: 5 })
    expect(result.current.state.draft.channels.slack.listedText).toBe('U1\n')
    expect(result.current.state.changedElsewhere).toBe(false)
    expect(result.current.isDirty).toBe(false)
  })

  it("a reload with other values still replaces a clean card's list text", () => {
    const tab = tabWith('foo', 4, block)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())
    act(() => result.current.setListedText('slack', 'U1\n'))
    expect(result.current.isDirty).toBe(false)

    rerender(propsOf(load(tab, at(5, host('foo', other)))))

    expect(result.current.state.base).toEqual({ block: other, blockExists: true, generation: 5 })
    expect(result.current.state.draft.channels.slack.listedText).toBe('U2')
    expect(result.current.state.changedElsewhere).toBe(true)
  })

  it('Cancel and Edit end it, and a card in the read view never says it', () => {
    const tab = tabWith('foo', 4, block)
    const { result, rerender } = renderCard(propsOf(view(tab)))

    // Read view: the card follows the data and says nothing.
    rerender(propsOf(load(tab, at(5, host('foo', other)))))
    expect(result.current.state.base.generation).toBe(5)
    expect(result.current.state.changedElsewhere).toBe(false)

    act(() => result.current.edit())
    rerender(propsOf(load(tab, at(6, host('foo', block)))))
    expect(result.current.state.changedElsewhere).toBe(true)
    act(() => result.current.cancel())
    expect(result.current.state.changedElsewhere).toBe(false)

    act(() => result.current.edit())
    rerender(propsOf(load(tab, at(7, host('foo', other)))))
    expect(result.current.state.changedElsewhere).toBe(true)
    act(() => result.current.edit())
    expect(result.current.state.changedElsewhere).toBe(false)
  })

  it("stays off when this tab's own block-creating write reseeds a clean open card", () => {
    // Spec §6.9: "elsewhere" is another tab, instance or writer; this tab's
    // own write must not read as another admin's change. The partner, another
    // writer's load, is "an open clean card says when new data changed what it showed".
    const tab = tabWith('foo', 3)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())
    const written = at(4, host('foo', { defaultPolicy: 'cli_only' }))
    expect(tab.applyWrite(['tools', 'settings'], written)).toBe(true)
    rerender(propsOf(view(tab), { ownToolsWrite: toolsSave(1, written, 3, { created: true }) }))
    expect(result.current.state.draft.policy).toBe('cli_only')
    expect(result.current.state.changedElsewhere).toBe(false)
  })
})

describe('useModesCard — dirty, and what Save sends', () => {
  it('a chosen policy on an inheriting base is dirty (D8)', () => {
    const { result } = renderCard(propsOf(view(tabWith('foo', 3))))
    // Outside Edit the draft does not move.
    act(() => result.current.setPolicy('channel_users'))
    expect(result.current.state.draft.policy).toBeNull()

    act(() => result.current.edit())
    expect(result.current.state.draft.policy).toBeNull()
    expect(result.current.isDirty).toBe(false)
    // No policy chosen on an agent with no settings: Save needs one.
    expect(result.current.saveInput).toBeNull()

    act(() => result.current.setPolicy('channel_users'))
    expect(result.current.isDirty).toBe(true)
    expect(result.current.saveInput).toEqual({
      highestMode: 'fixed_channels_only',
      policy: 'channel_users',
      channels: CODE_DEFAULT_CHANNELS,
    })
  })

  it('an unknown stored policy selects nothing and blocks Save until one is chosen', () => {
    const { result } = renderCard(
      propsOf(view(tabWith('foo', 4, { defaultPolicy: 'owners_only' })))
    )
    act(() => result.current.edit())
    expect(result.current.state.draft.policy).toBeNull()
    expect(result.current.isDirty).toBe(false)
    expect(result.current.saveInput).toBeNull()

    act(() => result.current.setPolicy('cli_only'))
    expect(result.current.isDirty).toBe(true)
    expect(result.current.saveInput?.policy).toBe('cli_only')
  })

  it('an unchanged stored list with a repeat shows no error', () => {
    const block = {
      defaultPolicy: 'designated_approvers',
      channels: { slack: { approvers: ['U1', 'U1'] } },
    }
    const { result } = renderCard(propsOf(view(tabWith('foo', 4, block))))
    act(() => result.current.edit())
    expect(result.current.state.draft.channels.slack.listedText).toBe('U1\nU1')
    // The parser sees the repeat; the card does not count it for a list the admin did not change.
    expect(parseListedPeople('U1\nU1', 'slack').errors).toEqual([
      { line: 2, message: LISTED_ID_REPEAT_ERROR },
    ])
    expect(result.current.isDirty).toBe(false)
    expect(result.current.saveInput?.channels.slack.approvers).toEqual(['U1'])

    // A text whose entries equal the stored list as a set is no change either.
    act(() => result.current.setListedText('slack', 'U1\n\nU1'))
    expect(result.current.isDirty).toBe(false)
    expect(result.current.saveInput).not.toBeNull()

    // Partner: a list the admin changed counts its repeat.
    act(() => result.current.setListedText('slack', 'U1\nU1\nU2'))
    expect(result.current.isDirty).toBe(true)
    expect(result.current.saveInput).toBeNull()
  })

  it('a stored list the admin did not change is sent as the base holds it, a blank entry included', () => {
    // Spec §6.2: only a list the admin changed is validated; an unchanged one is sent as read.
    const block = {
      defaultPolicy: 'designated_approvers',
      channels: { slack: { approvers: ['U1', ''] } },
    }
    const { result } = renderCard(propsOf(view(tabWith('foo', 4, block))))
    act(() => result.current.edit())
    expect(result.current.state.draft.channels.slack.listedText).toBe('U1\n')
    expect(result.current.isDirty).toBe(false)
    expect(result.current.saveInput?.channels.slack.approvers).toEqual(['', 'U1'])

    // Partner: the admin's own text drops the blank line, which is a change.
    act(() => result.current.setListedText('slack', 'U1'))
    expect(result.current.isDirty).toBe(true)
    expect(result.current.saveInput?.channels.slack.approvers).toEqual(['U1'])
  })

  it('a changed list with a spaced entry blocks Save; a hint does not', () => {
    const block = { defaultPolicy: 'designated_approvers' }
    const { result } = renderCard(propsOf(view(tabWith('foo', 4, block))))
    act(() => result.current.edit())

    act(() => result.current.setListedText('telegram', '12 34'))
    expect(result.current.isDirty).toBe(true)
    expect(result.current.saveInput).toBeNull()

    act(() => result.current.setListedText('telegram', '\nalice\n'))
    expect(parseListedPeople('\nalice\n', 'telegram').hints).toHaveLength(1)
    expect(result.current.saveInput?.channels.telegram.approvers).toEqual(['alice'])
  })

  it('a list with an error, hidden by a change of policy, keeps its text and is not saved', () => {
    // The column shows only under "Only listed people". Hidden, a list with an
    // error does not block Save, and the base list is sent in its place.
    const block = { defaultPolicy: 'designated_approvers' }
    const { result } = renderCard(propsOf(view(tabWith('foo', 4, block))))
    act(() => result.current.edit())
    act(() => result.current.setListedText('telegram', '12 34'))
    expect(result.current.saveInput).toBeNull()

    act(() => result.current.setPolicy('channel_users'))
    expect(result.current.state.draft.channels.telegram.listedText).toBe('12 34')
    expect(result.current.saveInput?.channels.telegram.approvers).toEqual([])
    expect(result.current.listed.telegram.errors).toHaveLength(1)

    act(() => result.current.setPolicy('designated_approvers'))
    expect(result.current.state.draft.channels.telegram.listedText).toBe('12 34')
    expect(result.current.saveInput).toBeNull()

    // Partner: a hidden list without an error is saved as typed.
    act(() => result.current.setListedText('telegram', '1234'))
    act(() => result.current.setPolicy('channel_users'))
    expect(result.current.saveInput?.channels.telegram.approvers).toEqual(['1234'])
  })

  describe('a card whose only change is a hidden list with an error is clean', () => {
    const block = {
      modeCeiling: 'auto',
      defaultPolicy: 'channel_users',
      channels: { telegram: { approvers: ['555'] } },
    }

    /** The card on `block`, with "12 34" typed for Telegram and its policy put back. */
    function hiddenError(tab: ApprovalTabState) {
      const card = renderCard(propsOf(view(tab)))
      act(() => card.result.current.edit())
      act(() => card.result.current.setPolicy('designated_approvers'))
      act(() => card.result.current.setListedText('telegram', '12 34'))
      expect(card.result.current.isDirty).toBe(true)
      act(() => card.result.current.setPolicy('channel_users'))
      expect(card.result.current.isDirty).toBe(false)
      expect(card.result.current.state.draft.channels.telegram.listedText).toBe('12 34')
      expect(card.result.current.listed.telegram.errors).toHaveLength(1)
      return card
    }

    it('a load with the same values keeps the typed text', () => {
      const tab = tabWith('foo', 4, block)
      const { result, rerender } = hiddenError(tab)
      rerender(propsOf(load(tab, at(5, host('foo', block)))))
      expect(result.current.state.base.generation).toBe(5)
      expect(result.current.state.draft.channels.telegram.listedText).toBe('12 34')
      expect(result.current.state.changedElsewhere).toBe(false)
    })

    it('a load with other values replaces the typed text and says "changed elsewhere"', () => {
      const tab = tabWith('foo', 4, block)
      const { result, rerender } = hiddenError(tab)
      rerender(propsOf(load(tab, at(5, host('foo', { ...block, defaultPolicy: 'cli_only' })))))
      expect(result.current.state.draft.policy).toBe('cli_only')
      expect(result.current.state.draft.channels.telegram.listedText).toBe('555')
      expect(result.current.listed.telegram.errors).toEqual([])
      expect(result.current.state.changedElsewhere).toBe(true)
    })

    it('"Set to Manual now" replaces the typed text, with its own notice', () => {
      const tab = tabWith('foo', 4, block)
      const { result, rerender } = hiddenError(tab)
      const written = at(5, host('foo', { ...block, modeCeiling: 'manual' }))
      expect(tab.applyWrite(['tools', 'settings'], written)).toBe(true)
      rerender(propsOf(view(tab), { switchEvent: switchRun(1, written, 4) }))
      expect(result.current.state.draft.highestMode).toBe('manual')
      expect(result.current.state.draft.channels.telegram.listedText).toBe('555')
      expect(result.current.state.switchNotice).toBe('saved')
      expect(result.current.state.changedElsewhere).toBe(false)
    })
  })

  it('Unblock sets the draft to enabled, and Save sends it', () => {
    const block = {
      defaultPolicy: 'designated_approvers',
      channels: { slack: { enabled: false, approvers: ['U1'] } },
    }
    const { result } = renderCard(propsOf(view(tabWith('foo', 4, block))))
    act(() => result.current.edit())
    expect(result.current.state.draft.channels.slack.enabled).toBe(false)
    expect(result.current.isDirty).toBe(false)

    act(() => result.current.unblock('slack'))

    expect(result.current.state.draft.channels.slack.enabled).toBe(true)
    expect(result.current.isDirty).toBe(true)
    expect(result.current.saveInput).toEqual({
      highestMode: 'fixed_channels_only',
      policy: 'designated_approvers',
      channels: {
        ...CODE_DEFAULT_CHANNELS,
        slack: { allowModeChange: true, enabled: true, approvers: ['U1'] },
      },
    })
  })
})

describe("useModesCard — this tab's own writes", () => {
  it('a switch event moves only the ceiling and generation, and existence only when created (D5)', () => {
    const block = {
      modeCeiling: 'auto',
      defaultPolicy: 'designated_approvers',
      channels: { slack: { approvers: ['U1'] } },
    }
    const shown = view(tabWith('foo', 4, block))
    const { result, rerender } = renderCard(propsOf(shown))
    act(() => result.current.edit())
    // A change of the draft the outcome leaves alone.
    act(() => result.current.setSwitch('telegram', false))

    const outcome = at(
      7,
      host('foo', {
        modeCeiling: 'manual',
        defaultPolicy: 'cli_only',
        channels: { slack: { approvers: ['U2'] } },
      })
    )
    rerender(propsOf(shown, { switchEvent: switchRun(1, outcome, 4) }))

    expect(result.current.state.base).toEqual({
      block: { ...block, modeCeiling: 'manual' },
      blockExists: true,
      generation: 7,
    })
    expect(result.current.state.draft.highestMode).toBe('manual')
    expect(result.current.state.draft.channels.telegram.allowModeChange).toBe(false)
    expect(result.current.state.draft.channels.slack.listedText).toBe('U1')
  })

  it('a switch event on an inheriting base moves existence only when the run created the block (D5, U4b)', () => {
    const shown = view(tabWith('foo', 3))
    const outcome = at(5, host('foo', { modeCeiling: 'manual' }))

    const another = renderCard(propsOf(shown))
    // Outside Edit the event changes nothing.
    another.rerender(propsOf(shown, { switchEvent: switchRun(1, outcome, 3) }))
    expect(another.result.current.state.base).toEqual({
      block: undefined,
      blockExists: false,
      generation: 3,
    })
    expect(another.result.current.state.switchNotice).toBeNull()
    act(() => another.result.current.edit())
    another.rerender(propsOf(shown, { switchEvent: switchRun(2, outcome, 3) }))
    expect(another.result.current.state.base).toEqual({
      block: { modeCeiling: 'manual' },
      blockExists: false,
      generation: 5,
    })
    expect(another.result.current.state.draft.highestMode).toBe('manual')

    const created = renderCard(propsOf(shown))
    act(() => created.result.current.edit())
    created.rerender(propsOf(shown, { switchEvent: switchRun(1, outcome, 3, { created: true }) }))
    expect(created.result.current.state.base).toEqual({
      block: { modeCeiling: 'manual' },
      blockExists: true,
      generation: 5,
    })
  })

  describe('a switch outcome older than the base changes nothing', () => {
    it.each([{ created: true }, { created: false }])(
      'a clean card that a newer load reseeded (created: $created)',
      ({ created }) => {
        // The switch stored Manual at generation 4. A load of generation 5,
        // where the block is gone again, landed first.
        const tab = tabWith('foo', 3)
        const { result, rerender } = renderCard(propsOf(view(tab)))
        act(() => result.current.edit())
        rerender(propsOf(load(tab, at(5, host('foo')))))
        const { base, draft, switchNotice, switchApplied } = result.current.state
        expect(base).toEqual({ block: undefined, blockExists: false, generation: 5 })
        expect(draft.policy).toBeNull()

        const stale = at(4, host('foo', { modeCeiling: 'manual' }))
        rerender(propsOf(view(tab), { switchEvent: switchRun(1, stale, 3, { created }) }))

        expect(result.current.state.base).toEqual(base)
        expect(result.current.state.draft).toEqual(draft)
        expect(result.current.state.switchNotice).toBe(switchNotice)
        expect(result.current.state.switchApplied).toBe(switchApplied)

        // The hook is live: it applies the next event, which is not older.
        const next = at(6, host('foo', { modeCeiling: 'manual' }))
        rerender(propsOf(view(tab), { switchEvent: switchRun(2, next, 5, { created: true }) }))
        expect(result.current.state.base).toEqual({
          block: { modeCeiling: 'manual' },
          blockExists: true,
          generation: 6,
        })
        expect(result.current.state.draft.highestMode).toBe('manual')
        expect(result.current.state.draft.policy).toBe('channel_users')
        expect(result.current.state.switchNotice).toBe('saved')
        expect(result.current.state.switchApplied).toBe(2)
      }
    )

    it.each([{ created: true }, { created: false }])(
      'an event held while a save ran, after a raise-guard stop moved the base (created: $created)',
      ({ created }) => {
        const block = { modeCeiling: 'auto' }
        const shown = view(tabWith('foo', 3, block))
        const { result, rerender } = renderCard(propsOf(shown))
        act(() => result.current.edit())
        act(() => result.current.setHighestMode('allow_all'))
        const stale = at(4, host('foo', { modeCeiling: 'manual' }))
        const switchEvent = switchRun(1, stale, 3, { created })
        rerender(propsOf(shown, { switchEvent, saving: true }))
        act(() => result.current.applyGuardStop(5))
        const { base, draft } = result.current.state
        expect(base).toEqual({ block, blockExists: true, generation: 5 })

        rerender(propsOf(shown, { switchEvent }))

        expect(result.current.state.base).toEqual(base)
        expect(result.current.state.draft).toEqual(draft)
        expect(result.current.state.draft.highestMode).toBe('allow_all')
        expect(result.current.state.switchNotice).toBeNull()
        expect(result.current.state.switchApplied).toBe(0)

        const next = at(6, host('foo', { modeCeiling: 'manual' }))
        rerender(propsOf(shown, { switchEvent: switchRun(2, next, 5) }))
        expect(result.current.state.base.generation).toBe(6)
        expect(result.current.state.draft.highestMode).toBe('manual')
        expect(result.current.state.switchApplied).toBe(2)
      }
    )
  })

  it.each([{ created: false }, { created: true }])(
    '"saved" decided by a later read: the values are taken, the generation stays (created: $created)',
    ({ created }) => {
      const tab = created ? tabWith('foo', 4) : tabWith('foo', 4, { modeCeiling: 'auto' })
      const { result, rerender } = renderCard(propsOf(view(tab)))
      act(() => result.current.edit())
      act(() => result.current.setHighestMode('allow_all'))

      const stored = at(6, host('foo', { modeCeiling: 'manual', defaultPolicy: 'cli_only' }))
      expect(tab.applyWrite(['settings'], stored)).toBe(true)
      rerender(propsOf(view(tab), { switchEvent: switchRun(1, stored, undefined, { created }) }))

      expect(result.current.state.base).toEqual({
        block: created
          ? { modeCeiling: 'manual', defaultPolicy: 'cli_only' }
          : { modeCeiling: 'manual' },
        blockExists: true,
        generation: 4,
      })
      expect(result.current.state.draft.highestMode).toBe('manual')
      expect(result.current.state.draft.policy).toBe(created ? 'cli_only' : 'channel_users')
      expect(result.current.state.switchNotice).toBe('saved')
    }
  )

  describe('the hook takes a switch event from its props, once', () => {
    it('a switch event', () => {
      const tab = tabWith('foo', 4, { modeCeiling: 'auto' })
      const { result, rerender } = renderCard(propsOf(view(tab)))
      act(() => result.current.edit())
      act(() => result.current.setHighestMode('allow_all'))

      const stored = at(5, host('foo', { modeCeiling: 'manual' }))
      expect(tab.applyWrite(['settings'], stored)).toBe(true)
      const props = propsOf(view(tab), { switchEvent: switchRun(7, stored, 4) })
      rerender(props)
      expect(result.current.state.draft.highestMode).toBe('manual')
      expect(result.current.state.base).toEqual({
        block: { modeCeiling: 'manual' },
        blockExists: true,
        generation: 5,
      })
      expect(result.current.state.switchNotice).toBe('saved')
      expect(result.current.state.switchApplied).toBe(7)

      const taken = result.current.state
      rerender({ ...props })
      expect(result.current.state).toBe(taken)
    })

    it('a per-tool save', () => {
      const shown = view(tabWith('foo', 4, { modeCeiling: 'auto' }))
      const { result, rerender } = renderCard(propsOf(shown))
      act(() => result.current.edit())
      act(() => result.current.setHighestMode('allow_all'))

      const stored = at(5, host('foo', { modeCeiling: 'auto', tools: { http_request: true } }))
      const props = propsOf(shown, { ownToolsWrite: toolsSave(3, stored, 4) })
      rerender(props)
      expect(result.current.state.base.generation).toBe(5)
      expect(result.current.state.draft.highestMode).toBe('allow_all')
      expect(result.current.state.switchApplied).toBe(0)

      // Its base moves on; the same write is not taken a second time.
      act(() => result.current.applyGuardStop(4))
      const taken = result.current.state
      rerender({ ...props })
      expect(result.current.state).toBe(taken)
      expect(result.current.state.base.generation).toBe(4)
    })
  })

  describe('own writes are applied in order', () => {
    const block = { modeCeiling: 'auto' }
    const withTools = { ...block, tools: { http_request: true } }

    /** The card in Edit at generation 4, with a changed policy when `dirty`. */
    function openCard(dirty: boolean) {
      const tab = tabWith('foo', 4, block)
      const card = renderCard(propsOf(view(tab)))
      act(() => card.result.current.edit())
      if (dirty) act(() => card.result.current.setPolicy('cli_only'))
      expect(card.result.current.isDirty).toBe(dirty)
      return { tab, ...card }
    }

    describe.each([{ dirty: true }, { dirty: false }])('dirty: $dirty', ({ dirty }) => {
      it('a switch, then a per-tool save, in one render', () => {
        const { tab, result, rerender } = openCard(dirty)
        const switched = at(5, host('foo', { modeCeiling: 'manual' }))
        const saved = at(6, host('foo', { modeCeiling: 'manual', tools: { http_request: true } }))
        expect(tab.applyWrite(['settings'], switched)).toBe(true)
        expect(tab.applyWrite(['tools'], saved)).toBe(true)
        rerender(
          propsOf(view(tab), {
            switchEvent: switchRun(1, switched, 4),
            ownToolsWrite: toolsSave(2, saved, 5),
          })
        )
        expect(result.current.state.base.generation).toBe(6)
        expect(result.current.state.draft.highestMode).toBe('manual')
        expect(result.current.state.switchApplied).toBe(1)
      })

      it('a per-tool save, then a switch, in one render', () => {
        const { tab, result, rerender } = openCard(dirty)
        const saved = at(5, host('foo', withTools))
        const switched = at(6, host('foo', { ...withTools, modeCeiling: 'manual' }))
        expect(tab.applyWrite(['tools'], saved)).toBe(true)
        expect(tab.applyWrite(['settings'], switched)).toBe(true)
        rerender(
          propsOf(view(tab), {
            switchEvent: switchRun(2, switched, 5),
            ownToolsWrite: toolsSave(1, saved, 4),
          })
        )
        expect(result.current.state.base.generation).toBe(6)
        expect(result.current.state.draft.highestMode).toBe('manual')
        expect(result.current.state.switchApplied).toBe(2)
      })

      it("a second per-tool save before the first one's load", () => {
        const { result, rerender, tab } = openCard(dirty)
        const first = at(5, host('foo', withTools))
        expect(tab.applyWrite(['tools'], first)).toBe(true)
        rerender(propsOf(view(tab), { ownToolsWrite: toolsSave(1, first, 4) }))
        expect(result.current.state.base.generation).toBe(5)

        const second = at(6, host('foo', { ...block, tools: { http_request: false } }))
        expect(tab.applyWrite(['tools'], second)).toBe(true)
        rerender(propsOf(view(tab), { ownToolsWrite: toolsSave(2, second, 5) }))
        expect(result.current.state.base.generation).toBe(6)
      })
    })

    it('per-tool saves and a switch held while a save runs', () => {
      const { result, rerender, tab } = openCard(true)
      const before = result.current.state
      const first = at(5, host('foo', withTools))
      const switched = at(6, host('foo', { ...withTools, modeCeiling: 'manual' }))
      const second = at(7, host('foo', { modeCeiling: 'manual', tools: { http_request: false } }))
      const shown = view(tab)
      rerender(propsOf(shown, { ownToolsWrite: toolsSave(1, first, 4), saving: true }))
      const switchEvent = switchRun(2, switched, 5)
      rerender(propsOf(shown, { ownToolsWrite: toolsSave(1, first, 4), switchEvent, saving: true }))
      const ownToolsWrite = toolsSave(3, second, 6)
      rerender(propsOf(shown, { ownToolsWrite, switchEvent, saving: true }))
      expect(result.current.state, 'nothing moves while the save runs').toEqual(before)

      rerender(propsOf(shown, { ownToolsWrite, switchEvent }))
      expect(result.current.state.base).toEqual({
        block: { modeCeiling: 'manual' },
        blockExists: true,
        generation: 7,
      })
      expect(result.current.state.draft.highestMode).toBe('manual')
      expect(result.current.state.switchApplied).toBe(2)
    })
  })

  it('edit and an own write in one render', () => {
    const tab = tabWith('foo', 4, { modeCeiling: 'auto' })
    const { result, rerender } = renderCard(propsOf(view(tab)))
    // Another writer changed the Host (5) before the switch's read.
    const stored = at(6, host('foo', { modeCeiling: 'manual' }))
    expect(tab.applyWrite(['settings'], stored)).toBe(true)

    act(() => {
      result.current.edit()
      rerender(propsOf(view(tab), { switchEvent: switchRun(1, stored, 5) }))
    })

    expect(result.current.state.editing).toBe(true)
    expect(result.current.state.draft.highestMode).toBe('manual')
    expect(result.current.state.switchNotice).toBe('saved')
    expect(result.current.state.base.generation).toBe(4)
  })

  it('a held creating write older than a guard stop changes nothing', () => {
    const shown = view(tabWith('foo', 3))
    const { result, rerender } = renderCard(propsOf(shown))
    act(() => result.current.edit())
    act(() => result.current.setHighestMode('auto'))
    const created = at(4, host('foo', { modeCeiling: 'manual' }))
    const switchEvent = switchRun(1, created, 3, { created: true })
    rerender(propsOf(shown, { switchEvent, saving: true }))
    // Another writer removed the block (5), and the save's read stopped there.
    act(() => result.current.applyGuardStop(5))
    const { draft } = result.current.state

    rerender(propsOf(shown, { switchEvent }))

    expect(result.current.state.base).toEqual({
      block: undefined,
      blockExists: false,
      generation: 5,
    })
    expect(result.current.state.draft).toEqual(draft)
    expect(result.current.state.draft.policy).toBeNull()
    expect(result.current.state.switchNotice).toBeNull()
    expect(result.current.state.switchApplied).toBe(0)

    // The hook is live: a later write that is not older is applied.
    const again = at(6, host('foo', { defaultPolicy: 'cli_only', tools: { http_request: true } }))
    rerender(
      propsOf(shown, { switchEvent, ownToolsWrite: toolsSave(2, again, 5, { created: true }) })
    )
    expect(result.current.state.base).toEqual({
      block: { defaultPolicy: 'cli_only' },
      blockExists: true,
      generation: 6,
    })
    expect(result.current.state.draft.policy).toBe('cli_only')
  })

  it('a held switch event keeps "changed elsewhere"', () => {
    const block = { modeCeiling: 'auto', channels: { slack: { approvers: ['U1'] } } }
    const tab = tabWith('foo', 4, block)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())
    // The switch's stored Host also holds another writer's Slack list.
    const stored = at(
      6,
      host('foo', { modeCeiling: 'manual', channels: { slack: { approvers: ['U2'] } } })
    )
    expect(tab.applyWrite(['settings'], stored)).toBe(true)
    const switchEvent = switchRun(1, stored, 5)
    rerender(propsOf(view(tab), { switchEvent, saving: true }))
    expect(result.current.state.switchApplied, 'held').toBe(0)

    rerender(propsOf(view(tab), { switchEvent }))

    expect(result.current.state.switchApplied, 'applied').toBe(1)
    expect(result.current.state.changedElsewhere).toBe(true)
    expect(result.current.state.switchNotice).toBeNull()
    expect(result.current.state.draft.highestMode).toBe('manual')
  })

  it("a creating switch event moves the base's defaultPolicy to the stored one (none) and keeps a chosen policy in the draft (§6.9)", () => {
    // The card opened on a block with "Nobody (Desktop only)"; another writer
    // then removed the block, and this tab's switch created a new one.
    const block = { modeCeiling: 'auto', defaultPolicy: 'cli_only' }
    const shown = view(tabWith('foo', 4, block))
    const { result, rerender } = renderCard(propsOf(shown))
    act(() => result.current.edit())
    act(() => result.current.setSwitch('slack', false))

    // The switch read the Host without the block, at generation 5.
    const stored = at(6, host('foo', { modeCeiling: 'manual' }))
    rerender(propsOf(shown, { switchEvent: switchRun(1, stored, 5, { created: true }) }))

    expect(result.current.state.base).toEqual({
      block: { modeCeiling: 'manual' },
      blockExists: true,
      generation: 4,
    })
    expect(result.current.state.draft.policy, 'the chosen policy stays').toBe('cli_only')
    expect(result.current.isDirty).toBe(true)
    expect(result.current.saveInput?.policy).toBe('cli_only')
  })

  it('the card holds one notice: a switch outcome replaces "changed elsewhere", data from elsewhere replaces the switch\'s, and an edit ends either', () => {
    const tab = tabWith('foo', 4, { modeCeiling: 'auto' })
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())

    // Another writer's load changes what the clean card showed.
    rerender(propsOf(load(tab, at(5, host('foo', { modeCeiling: 'allow_all' })))))
    expect(result.current.state.changedElsewhere).toBe(true)
    expect(result.current.state.switchNotice).toBeNull()

    // This tab's switch: its stored Host as new data with its event. Only the
    // highest mode moved, so its notice takes the slot.
    const switched = at(6, host('foo', { modeCeiling: 'manual' }))
    expect(tab.applyWrite(['settings'], switched)).toBe(true)
    const switchEvent = switchRun(1, switched, 5)
    rerender(propsOf(view(tab), { switchEvent }))
    expect(result.current.state.changedElsewhere).toBe(false)
    expect(result.current.state.switchNotice).toBe('saved')

    // The notice load brings the same values: the notice stays.
    rerender(propsOf(load(tab, at(6, host('foo', { modeCeiling: 'manual' }))), { switchEvent }))
    expect(result.current.state.switchNotice).toBe('saved')

    // Another writer's load again.
    const other = load(tab, at(7, host('foo', { modeCeiling: 'auto' })))
    rerender(propsOf(other, { switchEvent }))
    expect(result.current.state.changedElsewhere).toBe(true)
    expect(result.current.state.switchNotice).toBeNull()

    const found = at(8, host('foo', { modeCeiling: 'manual' }))
    rerender(propsOf(other, { switchEvent: switchRun(2, found, 8, { kind: 'already' }) }))
    expect(result.current.state.changedElsewhere).toBe(false)
    expect(result.current.state.switchNotice).toBe('already')
    act(() => result.current.setSwitch('slack', false))
    expect(result.current.state.changedElsewhere).toBe(false)
    expect(result.current.state.switchNotice).toBeNull()
  })

  it('a per-tool save moves the generation only from an equal read generation (D3g)', () => {
    /** The base generation of a dirty card at `base` after a save that read `read` and stored `stored`. */
    function generationAfter(
      base: number | undefined,
      read: number | undefined,
      stored: number | undefined
    ): number | undefined {
      const data = host('foo', { modeCeiling: 'manual' })
      const tab = createApprovalTabState('foo')
      const shown = load(tab, base === undefined ? data : at(base, data))
      const { result, rerender } = renderCard(propsOf(shown))
      act(() => result.current.edit())
      act(() => result.current.setHighestMode('auto'))
      // The save created a block with "Nobody (Desktop only)": the draft's
      // policy shows that the card took the write.
      act(() => result.current.setPolicy('designated_approvers'))
      const saved = host('foo', { modeCeiling: 'manual', defaultPolicy: 'cli_only' })
      const write = toolsSave(1, stored === undefined ? saved : at(stored, saved), read, {
        created: true,
      })
      rerender(propsOf(shown, { ownToolsWrite: write }))
      expect(result.current.state.base.block, 'the card took the write').toEqual({
        modeCeiling: 'manual',
        defaultPolicy: 'cli_only',
      })
      return result.current.state.base.generation
    }

    expect(generationAfter(4, 4, 5)).toBe(5)
    expect(generationAfter(4, 3, 5)).toBe(4)
    // A save decided by a re-read carries no read generation.
    expect(generationAfter(4, undefined, 5)).toBe(4)
    expect(generationAfter(4, 4, undefined)).toBe(4)
    // Two unknown generations are not equal ones.
    expect(generationAfter(undefined, undefined, 5)).toBeUndefined()
  })

  it("a raise-guard stop takes the read's generation and keeps the draft", () => {
    const block = { modeCeiling: 'auto' }
    const { result } = renderCard(propsOf(view(tabWith('foo', 4, block))))
    act(() => result.current.edit())
    act(() => result.current.setHighestMode('allow_all'))

    act(() => result.current.applyGuardStop(6))

    expect(result.current.state.base).toEqual({ block, blockExists: true, generation: 6 })
    expect(result.current.state.draft.highestMode).toBe('allow_all')
    expect(result.current.state.editing).toBe(true)
  })

  it('a switch that created the block ends inheriting and shows the stored policy when none was chosen', () => {
    const tab = tabWith('foo', 3)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())
    act(() => result.current.setHighestMode('auto'))
    expect(result.current.saveInput).toBeNull()

    // This tab's switch created the block; the policy stays unset.
    const written = at(4, host('foo', { modeCeiling: 'manual' }))
    expect(tab.applyWrite(['settings'], written)).toBe(true)
    rerender(propsOf(view(tab), { switchEvent: switchRun(1, written, 3, { created: true }) }))

    expect(result.current.state.base).toEqual({
      block: { modeCeiling: 'manual' },
      blockExists: true,
      generation: 4,
    })
    expect(result.current.state.draft.policy).toBe('channel_users')
    expect(result.current.state.draft.highestMode).toBe('manual')
    expect(result.current.saveInput?.policy).toBe('channel_users')
  })

  it("O-1 a per-tool first save moves a dirty card's base existence, generation and defaultPolicy to the write's Host, and nothing else", () => {
    const tab = tabWith('foo', 3)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())
    act(() => result.current.setHighestMode('auto'))

    // This tab's per-tool first save stored "Nobody (Desktop only)".
    const written = at(4, host('foo', { defaultPolicy: 'cli_only', tools: { http_request: true } }))
    expect(tab.applyWrite(['tools', 'settings'], written)).toBe(true)
    rerender(propsOf(view(tab), { ownToolsWrite: toolsSave(1, written, 3, { created: true }) }))

    expect(result.current.state.base).toEqual({
      block: { defaultPolicy: 'cli_only' },
      blockExists: true,
      generation: 4,
    })
    expect(cardSettingsOf(result.current.state.base.block).highestMode).toBe('fixed_channels_only')
    expect(result.current.state.draft.highestMode).toBe('auto')
    expect(result.current.state.draft.policy).toBe('cli_only')
    expect(result.current.isDirty).toBe(true)
  })

  it('O-1 partner: a policy the admin chose stays in the draft', () => {
    const tab = tabWith('foo', 3)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())
    act(() => result.current.setPolicy('channel_users'))

    const written = at(4, host('foo', { defaultPolicy: 'cli_only', tools: { http_request: true } }))
    expect(tab.applyWrite(['tools', 'settings'], written)).toBe(true)
    rerender(propsOf(view(tab), { ownToolsWrite: toolsSave(1, written, 3, { created: true }) }))

    expect(result.current.state.base.block).toEqual({ defaultPolicy: 'cli_only' })
    expect(result.current.state.draft.policy).toBe('channel_users')
    expect(result.current.isDirty).toBe(true)
  })

  it('M-B1-3 order: a clean card in Edit reseeds before the own-tab block rule and stays clean', () => {
    const tab = tabWith('foo', 3)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())
    expect(result.current.isDirty).toBe(false)

    // Data and write come in one render after a per-tool first save stored cli_only.
    const written = at(4, host('foo', { defaultPolicy: 'cli_only', tools: { http_request: true } }))
    expect(tab.applyWrite(['tools', 'settings'], written)).toBe(true)
    const shown = view(tab)
    rerender(propsOf(shown, { ownToolsWrite: toolsSave(1, written, 3, { created: true }) }))

    expect(result.current.isDirty).toBe(false)
    expect(result.current.state.draft.policy).toBe('cli_only')
    expect(result.current.state.base).toEqual({
      block: approvalBlockOf(shown.host),
      blockExists: true,
      generation: 4,
    })
    expect(result.current.state.base.block).toEqual({
      defaultPolicy: 'cli_only',
      tools: { http_request: true },
    })
  })

  it("§6.9 step 3: a block-creating write while a save runs is held, and its rule applies once no save runs, with the write's own Host", () => {
    const tab = tabWith('foo', 3)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())
    act(() => result.current.setHighestMode('auto'))
    act(() => result.current.setPolicy('channel_users'))
    const base = result.current.state.base

    // This tab's per-tool first save stores "Nobody (Desktop only)" while the card's save runs.
    const written = at(4, host('foo', { defaultPolicy: 'cli_only', tools: { http_request: true } }))
    const ownToolsWrite = toolsSave(1, written, 3, { created: true })
    expect(tab.applyWrite(['tools', 'settings'], written)).toBe(true)
    rerender(propsOf(view(tab), { ownToolsWrite, saving: true }))
    expect(result.current.state.base, 'held while the save runs').toEqual(base)
    // A newer load brings another writer's change before the save settles.
    const newer = load(tab, at(6, host('foo', { defaultPolicy: 'designated_approvers' })))
    rerender(propsOf(newer, { ownToolsWrite, saving: true }))
    expect(result.current.state.base).toEqual(base)

    rerender(propsOf(view(tab), { ownToolsWrite }))
    expect(result.current.state.base, "the write's Host, not the newer load's").toEqual({
      block: { defaultPolicy: 'cli_only' },
      blockExists: true,
      generation: 4,
    })
    expect(result.current.state.draft.policy, 'the chosen policy stays').toBe('channel_users')
    expect(result.current.state.draft.highestMode).toBe('auto')
    expect(result.current.isDirty).toBe(true)
  })

  it('§6.9 step 3 partner: a held write does nothing to a card whose save closed it', () => {
    const tab = tabWith('foo', 3)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())
    act(() => result.current.setHighestMode('auto'))
    act(() => result.current.setPolicy('channel_users'))

    const written = at(4, host('foo', { defaultPolicy: 'cli_only', tools: { http_request: true } }))
    const ownToolsWrite = toolsSave(1, written, 3, { created: true })
    expect(tab.applyWrite(['tools', 'settings'], written)).toBe(true)
    rerender(propsOf(view(tab), { ownToolsWrite, saving: true }))
    // A newer load lands before the save settles, and the save closes the card.
    const newer = load(tab, at(6, host('foo', { defaultPolicy: 'designated_approvers' })))
    rerender(propsOf(newer, { ownToolsWrite, saving: true }))
    act(() => result.current.close(result.current.state.editSession))
    rerender(propsOf(newer, { ownToolsWrite }))

    expect(result.current.state.editing).toBe(false)
    expect(result.current.isDirty).toBe(false)
    expect(result.current.state.base, "the newer load's, not the held write's").toEqual({
      block: { defaultPolicy: 'designated_approvers' },
      blockExists: true,
      generation: 6,
    })
  })
})

describe("useModesCard — the display state's late-answer window (Task 8 carry)", () => {
  const LATE_WRITE = at(4, host('foo', { modeCeiling: 'manual' }))

  /**
   * A load that started before this tab's settings write settled reads
   * generation 5, where the block is gone again; the write's answer, of
   * generation 4, lands after it. The composed Host then has a block (the
   * write's existence) whose settings come from the load (none), and the
   * settings source is the load: no block, generation 5.
   */
  function lateAnswer(tab: ApprovalTabState): ApprovalDisplayView {
    const started = tab.startLoad()
    expect(tab.applyLoad(started, at(5, host('foo')))).toBe(true)
    expect(tab.applyWrite(['settings'], LATE_WRITE)).toBe(true)
    const shown = view(tab)
    expect(shown.host.spec?.approval).toEqual({})
    expect(shown.settingsSource).toEqual({ blockExists: false, generation: 5 })
    return shown
  }

  it('a card mounted in the window takes no block from the composed Host: its base is inheriting', () => {
    const { result } = renderCard(propsOf(lateAnswer(createApprovalTabState('foo'))))

    expect(result.current.state.base).toEqual({
      block: undefined,
      blockExists: false,
      generation: 5,
    })
    expect(result.current.state.draft.policy).toBeNull()
  })

  it('an open clean card that takes the window as new data stays inheriting and clean', () => {
    const tab = tabWith('foo', 3, { modeCeiling: 'auto' })
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())

    const shown = lateAnswer(tab)
    rerender(propsOf(shown))

    expect(result.current.state.stored).toBe(shown.host)
    expect(result.current.state.base).toEqual({
      block: undefined,
      blockExists: false,
      generation: 5,
    })
    expect(result.current.state.draft.policy).toBeNull()
    expect(result.current.isDirty).toBe(false)
    // As on any agent with no settings: Save needs a policy, and is a first save.
    expect(result.current.saveInput).toBeNull()
  })

  it('a creating switch answer that comes after a newer load is applied to a dirty card', () => {
    // The card's base is still the data before the switch, so the write is not
    // older than it. Its own Host gives the base; the source says no block, so
    // the next Save stops at the inheritance check and writes nothing (spec
    // §6.9 step 3 and "When a write of this instance creates the block").
    const tab = tabWith('foo', 3)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())
    act(() => result.current.setHighestMode('auto'))
    expect(result.current.isDirty).toBe(true)

    const shown = lateAnswer(tab)
    rerender(propsOf(shown, { switchEvent: switchRun(1, LATE_WRITE, 3, { created: true }) }))

    expect(shown.settingsSource.blockExists).toBe(false)
    expect(result.current.state.base).toEqual({
      block: { modeCeiling: 'manual' },
      blockExists: true,
      generation: 4,
    })
    expect(result.current.state.draft.highestMode).toBe('manual')
    expect(result.current.state.draft.policy).toBe('channel_users')
    expect(result.current.state.switchNotice).toBe('saved')
    expect(result.current.state.changedElsewhere).toBe(false)
  })

  it('a clean card in Edit takes the same answer from the write, not from the newer load', () => {
    // Load and write come in one render. The data step leaves the base
    // generation at the one before both, so the write is applied by its own rule.
    const tab = tabWith('foo', 3)
    const { result, rerender } = renderCard(propsOf(view(tab)))
    act(() => result.current.edit())

    const switchEvent = switchRun(1, LATE_WRITE, 3, { created: true })
    rerender(propsOf(lateAnswer(tab), { switchEvent }))

    expect(result.current.state.base).toEqual({
      block: { modeCeiling: 'manual' },
      blockExists: true,
      generation: 4,
    })
    expect(result.current.state.draft.highestMode).toBe('manual')
    expect(result.current.state.draft.policy).toBe('channel_users')
    expect(result.current.isDirty).toBe(false)
  })
})

describe('parseListedPeople', () => {
  it('drops blank lines, whitespace-only ones included, and keeps every other entry as typed', () => {
    expect(parseListedPeople('U1\n\n   \r\nU2\r\n', 'slack')).toEqual({
      entries: ['U1', 'U2'],
      errors: [],
      hints: [],
    })
  })

  it('an entry with a space or an invisible character gets the error, at its own line', () => {
    expect(parseListedPeople('\n123 456', 'telegram').errors).toEqual([
      { line: 2, message: LISTED_ID_SPACES_ERROR },
    ])
    expect(parseListedPeople(' 123', 'telegram').errors).toEqual([
      { line: 1, message: LISTED_ID_SPACES_ERROR },
    ])
    // A Unicode format character (zero-width space) and a separator (no-break space).
    expect(parseListedPeople('U1​', 'slack').errors).toEqual([
      { line: 1, message: LISTED_ID_SPACES_ERROR },
    ])
    expect(parseListedPeople('U1 X', 'slack').errors).toEqual([
      { line: 1, message: LISTED_ID_SPACES_ERROR },
    ])
    expect(parseListedPeople('123 456', 'telegram').entries).toEqual(['123 456'])
  })

  it.each([
    ['a control character', 'U1\u0001X'],
    ['a delete character', 'U1\u007fX'],
    ['a C1 control character', 'U1\u0085X'],
    ['a combining grapheme joiner', 'U1\u034fX'],
    ['a variation selector', 'U1\ufe0fX'],
    ['a supplementary variation selector', 'U1\u{e0100}X'],
    ['a Hangul filler', 'U1\u3164X'],
  ])('an entry with %s gets the error, at its own line', (_name, entry) => {
    const parsed = parseListedPeople(`U0ABC123\n${entry}`, 'slack')
    expect(parsed.errors).toEqual([{ line: 2, message: LISTED_ID_SPACES_ERROR }])
    expect(parsed.entries).toEqual(['U0ABC123', entry])
  })

  it('a normal ID with a letter outside ASCII gets only the hint, not the error', () => {
    expect(parseListedPeople('29:1ñandú', 'teams').errors).toEqual([])
    expect(parseListedPeople('josé@example.com', 'email')).toEqual({
      entries: ['josé@example.com'],
      errors: [],
      hints: [],
    })
    expect(parseListedPeople('ñandú', 'slack')).toEqual({
      entries: ['ñandú'],
      errors: [],
      hints: [{ line: 1, message: LISTED_ID_HINTS.slack }],
    })
  })

  it('a repeated entry gets the error at the repeat', () => {
    expect(parseListedPeople('U1\nU2\nU1', 'slack')).toEqual({
      entries: ['U1', 'U2', 'U1'],
      errors: [{ line: 3, message: LISTED_ID_REPEAT_ERROR }],
      hints: [],
    })
  })

  it('Telegram: an entry that is not digits gets the hint', () => {
    expect(parseListedPeople('123456789', 'telegram').hints).toEqual([])
    expect(parseListedPeople('123456789\n@alice', 'telegram')).toEqual({
      entries: ['123456789', '@alice'],
      errors: [],
      hints: [{ line: 2, message: LISTED_ID_HINTS.telegram }],
    })
  })

  it('Slack: an entry that is not a U or W member ID gets the hint', () => {
    expect(parseListedPeople('U0ABC123\nW0ABC123', 'slack').hints).toEqual([])
    expect(parseListedPeople('u0abc123\nalice', 'slack').hints).toEqual([
      { line: 1, message: LISTED_ID_HINTS.slack },
      { line: 2, message: LISTED_ID_HINTS.slack },
    ])
  })

  it('email: an entry without @ gets the hint', () => {
    expect(parseListedPeople('alice@example.com', 'email').hints).toEqual([])
    expect(parseListedPeople('alice.example.com', 'email').hints).toEqual([
      { line: 1, message: LISTED_ID_HINTS.email },
    ])
  })

  it('Teams: an entry with a character outside ASCII gets the hint', () => {
    expect(parseListedPeople('29:1aBcD-fixture', 'teams')).toEqual({
      entries: ['29:1aBcD-fixture'],
      errors: [],
      hints: [],
    })
    expect(parseListedPeople('29:1ñandú', 'teams').hints).toEqual([
      { line: 1, message: LISTED_ID_HINTS.teams },
    ])
  })

  it.each([
    ['an email address', 'ana@example.com'],
    ['a Microsoft Entra object ID', '00000000-0000-0000-0000-000000000000'],
    ["a bot's ID", '28:fixture-bot'],
    ['the prefix alone', '29:'],
  ])('Teams: %s gets the hint, not the error', (_name, entry) => {
    expect(parseListedPeople(entry, 'teams')).toEqual({
      entries: [entry],
      errors: [],
      hints: [{ line: 1, message: LISTED_ID_HINTS.teams }],
    })
  })
})

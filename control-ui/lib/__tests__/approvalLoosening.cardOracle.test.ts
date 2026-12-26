/**
 * Oracle for the Modes and channels card's loosening rule (spec §6.6 "Card
 * changes", §7 "A6 — oracle, added", "Loosening oracle for the card").
 *
 * The oracle is mcp-host's recorded outcome table,
 * mcp-host/test/fixtures/wire/mcp-host-approval-reach.json. mcp-host's
 * producer test computes each row with its own readers: for one ceiling,
 * channel switch, policy, `enabled`, owner (listed or not) and channel type,
 * the highest mode a session can run at. This file reads the modes from the
 * rows and ranks them with its own table. It never calls the outcome function
 * or its helpers (`reachableMode`, `effectiveApproval`, `modeRank`).
 *
 * How the oracle reads the table:
 * - A state names one label of the table per setting: the ceiling, the policy,
 *   and each messaging channel's switch and `enabled`.
 * - A state's block is composed from rows, never written by hand:
 *   `modeCeiling` and `defaultPolicy` come from the Desktop (rpc) row of that
 *   ceiling and policy, and each `channels.<type>` from that channel's own row.
 * - Every messaging row lists the table's listed owner, so a messaging
 *   channel's owners are that person and anyone not listed (`null`). Desktop
 *   has no list: its owner is anyone (`null`).
 * - Assumption: a channel's mode depends on the ceiling, the policy and its own
 *   channel entry only, which is how the table lays out its inputs. A state's
 *   mode on a channel is therefore the mode of that channel's row.
 * - A first save (no block before) is measured from the rows of the code
 *   defaults: every label absent or unset.
 *
 * The function's lines must equal the (channel, owner) pairs whose mode rises,
 * each with the row's mode before (`now`) and after (`after`). One named
 * exception: on a first save, each of Telegram, Slack and Teams is listed with
 * `now: 'cluster_default'` for each owner whose mode after the save is above
 * Manual, whatever the code-default rows say, because the cluster default the
 * save replaces cannot be read.
 */
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ApprovalMode, SessionChannelType } from '../approvalEffective'
import {
  type CardLooseningLine,
  cardLinesConfirmed,
  cardLooseningLines,
  cardLowerings,
} from '../approvalLoosening'

const REACH_FILE = resolve(
  __dirname,
  '../../../mcp-host/test/fixtures/wire/mcp-host-approval-reach.json'
)
type ReachRow = {
  ceiling: string
  channelSwitch: string
  policy: string
  enabled: string
  owner: 'listed' | 'not_listed'
  channelType: SessionChannelType
  block: Record<string, unknown>
  cap: ApprovalMode
  mode: ApprovalMode
}
const REACH = JSON.parse(readFileSync(REACH_FILE, 'utf8')) as {
  _source: { listedOwner: string }
  rows: ReachRow[]
}
const LISTED_OWNER = REACH._source.listedOwner

/** The oracle's own order of modes. */
const RANK: Record<ApprovalMode, number> = { manual: 0, auto: 1, allow_all: 2 }

const MESSAGING = ['email', 'telegram', 'slack', 'teams'] as const
type Messaging = (typeof MESSAGING)[number]
const CHANNELS: readonly SessionChannelType[] = ['rpc', ...MESSAGING]
/** The chat types whose "Now" a first save cannot read (spec §6.6). */
const CLUSTER_DEFAULT_CHANNELS: ReadonlySet<SessionChannelType> = new Set([
  'telegram',
  'slack',
  'teams',
])

function labelsOf(field: 'ceiling' | 'channelSwitch' | 'policy' | 'enabled'): string[] {
  return [...new Set(REACH.rows.map(row => row[field]))]
}
const CEILINGS = labelsOf('ceiling')
const SWITCHES = labelsOf('channelSwitch')
const POLICIES = labelsOf('policy')
const ENABLED = labelsOf('enabled')

const INDEX = new Map<string, ReachRow>()
for (const row of REACH.rows) {
  INDEX.set(
    JSON.stringify([
      row.ceiling,
      row.channelSwitch,
      row.policy,
      row.enabled,
      row.owner,
      row.channelType,
    ]),
    row
  )
}

function rowOf(
  ceiling: string,
  channelSwitch: string,
  policy: string,
  enabled: string,
  owner: 'listed' | 'not_listed',
  channelType: SessionChannelType
): ReachRow {
  const key = JSON.stringify([ceiling, channelSwitch, policy, enabled, owner, channelType])
  const row = INDEX.get(key)
  if (row === undefined) throw new Error(`no row of the reach table for ${key}`)
  return row
}

type ChannelLabels = { channelSwitch: string; enabled: string }
type State = { ceiling: string; policy: string; channels: Record<Messaging, ChannelLabels> }

/** The code defaults' labels: nothing stored. */
const NOTHING_STORED = {
  ceiling: 'absent',
  channelSwitch: 'absent',
  policy: 'unset',
  enabled: 'absent',
}

/** The Desktop row of a ceiling and policy; Desktop rows have no channel entry. */
function desktopRow(ceiling: string, policy: string): ReachRow {
  return rowOf(ceiling, 'absent', policy, 'absent', 'not_listed', 'rpc')
}

function channelRow(state: State, type: Messaging, owner: 'listed' | 'not_listed'): ReachRow {
  const { channelSwitch, enabled } = state.channels[type]
  return rowOf(state.ceiling, channelSwitch, state.policy, enabled, owner, type)
}

/** A state's block, composed from the table's rows. */
function blockOf(state: State): Record<string, unknown> {
  const block: Record<string, unknown> = structuredClone(
    desktopRow(state.ceiling, state.policy).block
  )
  const channels: Record<string, unknown> = {}
  for (const type of MESSAGING) {
    const rowChannels = channelRow(state, type, 'listed').block.channels as Record<string, unknown>
    channels[type] = structuredClone(rowChannels[type])
  }
  block.channels = channels
  return block
}

function ownersOf(channel: SessionChannelType): Array<string | null> {
  return channel === 'rpc' ? [null] : [LISTED_OWNER, null]
}

/** The table's mode of a state (or of the code defaults) for one channel and owner. */
function tableMode(
  state: State | 'code_defaults',
  channel: SessionChannelType,
  owner: string | null
): ApprovalMode {
  if (state === 'code_defaults') {
    // Nobody is listed when nothing is stored.
    const { ceiling, channelSwitch, policy, enabled } = NOTHING_STORED
    return rowOf(ceiling, channelSwitch, policy, enabled, 'not_listed', channel).mode
  }
  if (channel === 'rpc') return desktopRow(state.ceiling, state.policy).mode
  return channelRow(state, channel, owner === null ? 'not_listed' : 'listed').mode
}

type Expected = {
  /** Every line the function must return, as [channel, owner, now, after] keys. */
  lines: string[]
  /** Lines listed only under the first-save exception, where the table shows no rise. */
  excused: number
}

function lineKey(line: CardLooseningLine): string {
  return JSON.stringify([line.channel, line.owner, line.now, line.after])
}

function oracle(before: State | undefined, after: State): Expected {
  const lines: string[] = []
  let excused = 0
  for (const channel of CHANNELS) {
    for (const owner of ownersOf(channel)) {
      const now = tableMode(before ?? 'code_defaults', channel, owner)
      const then = tableMode(after, channel, owner)
      const rises = RANK[then] > RANK[now]
      if (before === undefined && CLUSTER_DEFAULT_CHANNELS.has(channel)) {
        const listed = RANK[then] > RANK.manual
        // The exception may only add lines: a rise the table shows is listed.
        if (rises) expect(listed).toBe(true)
        if (listed) {
          lines.push(JSON.stringify([channel, owner, 'cluster_default', then]))
          if (!rises) excused += 1
        }
        continue
      }
      if (rises) lines.push(JSON.stringify([channel, owner, now, then]))
    }
  }
  return { lines: lines.sort(), excused }
}

function linesOf(before: State | undefined, after: State): string[] {
  return cardLooseningLines({
    before: before === undefined ? undefined : blockOf(before),
    after: blockOf(after),
  })
    .map(lineKey)
    .sort()
}

function uniformState(ceiling: string, policy: string, channel: ChannelLabels): State {
  const channels = {} as Record<Messaging, ChannelLabels>
  for (const type of MESSAGING) channels[type] = { ...channel }
  return { ceiling, policy, channels }
}

type SettingKind = 'ceiling' | 'policy' | 'channelSwitch' | 'enabled'

/** Every state whose channels share labels, and each neighbour that differs in one setting. */
function singleSettingPairs(): Array<{ kind: SettingKind; a: State; b: State }> {
  const pairs: Array<{ kind: SettingKind; a: State; b: State }> = []
  for (const ceiling of CEILINGS) {
    for (const policy of POLICIES) {
      for (const channelSwitch of SWITCHES) {
        for (const enabled of ENABLED) {
          const base = uniformState(ceiling, policy, { channelSwitch, enabled })
          for (const other of CEILINGS.filter(c => c !== ceiling)) {
            pairs.push({ kind: 'ceiling', a: base, b: { ...base, ceiling: other } })
          }
          for (const other of POLICIES.filter(p => p !== policy)) {
            pairs.push({ kind: 'policy', a: base, b: { ...base, policy: other } })
          }
          for (const type of MESSAGING) {
            for (const other of SWITCHES.filter(s => s !== channelSwitch)) {
              const channels = { ...base.channels, [type]: { channelSwitch: other, enabled } }
              pairs.push({ kind: 'channelSwitch', a: base, b: { ...base, channels } })
            }
            for (const other of ENABLED.filter(e => e !== enabled)) {
              const channels = { ...base.channels, [type]: { channelSwitch, enabled: other } }
              pairs.push({ kind: 'enabled', a: base, b: { ...base, channels } })
            }
          }
        }
      }
    }
  }
  return pairs
}

const stateArb: fc.Arbitrary<State> = fc.record({
  ceiling: fc.constantFrom(...CEILINGS),
  policy: fc.constantFrom(...POLICIES),
  channels: fc.record({
    email: fc.record({
      channelSwitch: fc.constantFrom(...SWITCHES),
      enabled: fc.constantFrom(...ENABLED),
    }),
    telegram: fc.record({
      channelSwitch: fc.constantFrom(...SWITCHES),
      enabled: fc.constantFrom(...ENABLED),
    }),
    slack: fc.record({
      channelSwitch: fc.constantFrom(...SWITCHES),
      enabled: fc.constantFrom(...ENABLED),
    }),
    teams: fc.record({
      channelSwitch: fc.constantFrom(...SWITCHES),
      enabled: fc.constantFrom(...ENABLED),
    }),
  }),
})

function settingsThatDiffer(a: State, b: State): number {
  let count = (a.ceiling !== b.ceiling ? 1 : 0) + (a.policy !== b.policy ? 1 : 0)
  for (const type of MESSAGING) {
    if (a.channels[type].channelSwitch !== b.channels[type].channelSwitch) count += 1
    if (a.channels[type].enabled !== b.channels[type].enabled) count += 1
  }
  return count
}

describe('the reach table, as this oracle reads it', () => {
  it('has the labels the oracle composes, and nothing stored is the empty block', () => {
    expect([CEILINGS.length, SWITCHES.length, POLICIES.length, ENABLED.length]).toEqual([
      4, 3, 5, 3,
    ])
    const { ceiling, policy } = NOTHING_STORED
    expect(desktopRow(ceiling, policy).block).toEqual({})
    // Every row of a ceiling and policy stores the same ceiling and policy as
    // the Desktop row the composed block takes them from.
    for (const row of REACH.rows) {
      const { channels: _channels, ...shared } = row.block
      expect(shared).toEqual(desktopRow(row.ceiling, row.policy).block)
    }
  })
})

describe('cardLooseningLines: oracle', () => {
  it('single setting: the lines are the (channel, owner) pairs whose table mode rises', () => {
    const risesByKind: Record<SettingKind, number> = {
      ceiling: 0,
      policy: 0,
      channelSwitch: 0,
      enabled: 0,
    }
    let pairsWithNoLine = 0
    let checked = 0
    for (const { kind, a, b } of singleSettingPairs()) {
      for (const [before, after] of [
        [a, b],
        [b, a],
      ] as const) {
        const expected = oracle(before, after)
        expect(linesOf(before, after), JSON.stringify({ kind, before, after })).toEqual(
          expected.lines
        )
        if (expected.lines.length > 0) risesByKind[kind] += 1
        else pairsWithNoLine += 1
        checked += 1
      }
    }
    expect(checked).toBe(180 * 23 * 2)
    for (const kind of Object.keys(risesByKind) as SettingKind[]) {
      expect(risesByKind[kind], kind).toBeGreaterThan(0)
    }
    expect(pairsWithNoLine).toBeGreaterThan(0)
  })

  it('several settings: generated pairs match the table (numRuns 200)', () => {
    let several = 0
    fc.assert(
      fc.property(stateArb, stateArb, (before, after) => {
        if (settingsThatDiffer(before, after) >= 2) several += 1
        expect(linesOf(before, after)).toEqual(oracle(before, after).lines)
      }),
      { numRuns: 200 }
    )
    expect(several).toBeGreaterThan(100)
  })

  it('first save: the table rises from the code defaults, plus the named exception', () => {
    let excused = 0
    for (const { b } of singleSettingPairs()) {
      const expected = oracle(undefined, b)
      expect(linesOf(undefined, b), JSON.stringify(b)).toEqual(expected.lines)
      excused += expected.excused
    }
    fc.assert(
      fc.property(stateArb, after => {
        const expected = oracle(undefined, after)
        expect(linesOf(undefined, after)).toEqual(expected.lines)
        excused += expected.excused
      }),
      { numRuns: 200 }
    )
    // Coverage partner: the exception excuses at least one case.
    expect(excused).toBeGreaterThan(0)
  })
})

describe('cardLooseningLines: named cases', () => {
  it('on a first save, Telegram, Slack and Teams are listed with now cluster_default', () => {
    const after = { modeCeiling: 'auto', defaultPolicy: 'channel_users' }
    expect(cardLooseningLines({ before: undefined, after })).toEqual([
      { channel: 'telegram', owner: null, now: 'cluster_default', after: 'auto' },
      { channel: 'slack', owner: null, now: 'cluster_default', after: 'auto' },
      { channel: 'teams', owner: null, now: 'cluster_default', after: 'auto' },
    ])
    // The same block saved over a stored empty block lowers those three, and
    // Desktop, from Allow all to Auto.
    expect(cardLooseningLines({ before: {}, after })).toEqual([])
    expect(cardLowerings({ before: {}, after }).leftAllowAll).toBe(true)
    // A first save that leaves every chat at Manual lists no line.
    expect(
      cardLooseningLines({
        before: undefined,
        after: { modeCeiling: 'manual', defaultPolicy: 'cli_only' },
      })
    ).toEqual([])
  })

  it.each(['manual', 'auto'] as const)(
    '%s → no stored ceiling lists Desktop, Telegram, Slack and Teams, not email',
    now => {
      expect(cardLooseningLines({ before: { modeCeiling: now }, after: {} })).toEqual([
        { channel: 'rpc', owner: null, now, after: 'allow_all' },
        { channel: 'telegram', owner: null, now, after: 'allow_all' },
        { channel: 'slack', owner: null, now, after: 'allow_all' },
        { channel: 'teams', owner: null, now, after: 'allow_all' },
      ])
      // Under "Nobody (Desktop only)" the other channels stay at Manual.
      const nobody = { defaultPolicy: 'cli_only' }
      expect(
        cardLooseningLines({ before: { ...nobody, modeCeiling: now }, after: nobody })
      ).toEqual([{ channel: 'rpc', owner: null, now, after: 'allow_all' }])
    }
  )

  const PERSON_A = 'person-a@example.test'
  const PERSON_B = 'person-b@example.test'
  const onlyListed = (people: string[]) => ({
    modeCeiling: 'auto',
    defaultPolicy: 'designated_approvers',
    channels: { slack: { approvers: people } },
  })

  it('an added person yields a line for that owner', () => {
    expect(
      cardLooseningLines({
        before: onlyListed([PERSON_A]),
        after: onlyListed([PERSON_A, PERSON_B]),
      })
    ).toEqual([{ channel: 'slack', owner: PERSON_B, now: 'manual', after: 'auto' }])
  })

  it('an added empty owner yields no line, an added real id does (the partner)', () => {
    expect(
      cardLooseningLines({
        before: onlyListed([PERSON_A]),
        after: onlyListed([PERSON_A, '']),
      })
    ).toEqual([])
    expect(
      cardLooseningLines({
        before: onlyListed([PERSON_A]),
        after: onlyListed([PERSON_A, PERSON_B]),
      })
    ).toEqual([{ channel: 'slack', owner: PERSON_B, now: 'manual', after: 'auto' }])
  })

  it('a removed person yields none', () => {
    const input = { before: onlyListed([PERSON_A, PERSON_B]), after: onlyListed([PERSON_A]) }
    expect(cardLooseningLines(input)).toEqual([])
    // The removed person was measured: their chats fall to Manual.
    expect(cardLowerings(input).toManual).toBe(true)
  })
})

describe('cardLowerings', () => {
  it('Auto to Manual gives toManual and not leftAllowAll', () => {
    expect(
      cardLowerings({ before: { modeCeiling: 'auto' }, after: { modeCeiling: 'manual' } })
    ).toEqual({ toManual: true, leftAllowAll: false })
  })

  it('no stored ceiling to Auto gives leftAllowAll for Telegram, Slack and Teams', () => {
    expect(cardLowerings({ before: {}, after: { modeCeiling: 'auto' } })).toEqual({
      toManual: false,
      leftAllowAll: true,
    })
  })

  it('B1 Ruling 34: a first save claims no Telegram, Slack or Teams lowering, and measures Desktop and email from the code defaults', () => {
    // Before a first save Telegram, Slack and Teams read the cluster default,
    // which the page cannot read; Desktop could go up to Allow all, and email
    // ran at Manual.
    expect(
      cardLowerings({
        before: undefined,
        after: { modeCeiling: 'auto', defaultPolicy: 'channel_users' },
      })
    ).toEqual({ toManual: false, leftAllowAll: false })
    expect(
      cardLowerings({
        before: undefined,
        after: { modeCeiling: 'allow_all', defaultPolicy: 'cli_only' },
      }),
      'Telegram, Slack and Teams end at Manual'
    ).toEqual({ toManual: false, leftAllowAll: false })
    expect(
      cardLowerings({
        before: undefined,
        after: { modeCeiling: 'manual', defaultPolicy: 'cli_only' },
      }),
      'Desktop ends at Manual too'
    ).toEqual({ toManual: true, leftAllowAll: false })
    // Partner: the same changes from a block that stored Allow all.
    expect(
      cardLowerings({
        before: { modeCeiling: 'allow_all', defaultPolicy: 'channel_users' },
        after: { modeCeiling: 'auto', defaultPolicy: 'channel_users' },
      })
    ).toEqual({ toManual: false, leftAllowAll: true })
    expect(
      cardLowerings({
        before: { modeCeiling: 'allow_all', defaultPolicy: 'channel_users' },
        after: { modeCeiling: 'manual', defaultPolicy: 'cli_only' },
      })
    ).toEqual({ toManual: true, leftAllowAll: true })
  })

  it("Allow all → no stored ceiling lowers only email, and only when email's switch is on", () => {
    expect(cardLowerings({ before: { modeCeiling: 'allow_all' }, after: {} })).toEqual({
      toManual: false,
      leftAllowAll: false,
    })
    const channels = { email: { allowModeChange: true } }
    expect(
      cardLowerings({ before: { modeCeiling: 'allow_all', channels }, after: { channels } })
    ).toEqual({ toManual: true, leftAllowAll: false })
  })

  it('a raise gives neither', () => {
    const input = { before: { modeCeiling: 'manual' }, after: { modeCeiling: 'auto' } }
    expect(cardLowerings(input)).toEqual({ toManual: false, leftAllowAll: false })
    // The raise was measured: it has lines.
    expect(cardLooseningLines(input).length).toBeGreaterThan(0)
  })
})

describe('cardLinesConfirmed', () => {
  const telegram: CardLooseningLine = {
    channel: 'telegram',
    owner: null,
    now: 'auto',
    after: 'allow_all',
  }
  const desktop: CardLooseningLine = { channel: 'rpc', owner: null, now: 'manual', after: 'auto' }

  it('holds when every line at the write was confirmed, even with a confirmed line gone', () => {
    expect(cardLinesConfirmed([telegram, desktop], [desktop, telegram])).toBe(true)
    expect(cardLinesConfirmed([telegram, desktop], [telegram])).toBe(true)
    expect(cardLinesConfirmed([], [])).toBe(true)
  })

  it('fails when a line at the write differs in channel, owner, now or after', () => {
    expect(cardLinesConfirmed([telegram], [telegram, desktop])).toBe(false)
    expect(cardLinesConfirmed([telegram], [{ ...telegram, channel: 'slack' }])).toBe(false)
    expect(cardLinesConfirmed([telegram], [{ ...telegram, owner: 'person-a@example.test' }])).toBe(
      false
    )
    expect(cardLinesConfirmed([telegram], [{ ...telegram, now: 'manual' }])).toBe(false)
    expect(cardLinesConfirmed([desktop], [{ ...desktop, after: 'allow_all' }])).toBe(false)
    // Partner: the identical line passes.
    expect(cardLinesConfirmed([telegram], [{ ...telegram }])).toBe(true)
  })
})

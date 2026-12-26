import { describe, expect, it } from 'vitest'
import type { ApprovalConfig } from '../../extensions/approvalTypes'
import {
  type ApprovalConfigSnapshot,
  approvalModeConfigWarnings,
  effectiveApprovalMode,
  normalizeApprovalMode,
  parseApprovalModeCommand,
  readChannelCap,
  readModeCeiling,
  requestedApprovalMode,
} from '../approvalMode'

/** A session owner. No snapshot in these readers sets a policy that limits one. */
const OWNER = 'session-owner'

describe('approval mode readers', () => {
  const x: ApprovalConfig = { defaultPolicy: 'cli_only', channels: {} }

  function snap(channels: ApprovalConfig['channels'] | null): ApprovalConfigSnapshot {
    return {
      effective: { defaultPolicy: 'channel_users', channels: {} },
      hostSpec: {
        defaultPolicy: 'cli_only',
        channels: channels === null ? (null as unknown as ApprovalConfig['channels']) : channels,
      },
      hostLoaded: true,
    }
  }

  it('takes the minimum of stored, ceiling and cap, and reads host spec only', () => {
    const modes = ['manual', 'auto', 'allow_all'] as const
    const rank = { manual: 0, auto: 1, allow_all: 2 }
    for (const s of modes)
      for (const c of modes)
        for (const k of modes)
          expect(effectiveApprovalMode(s, c, k)).toBe(
            [s, c, k].sort((a, b) => rank[a] - rank[b])[0]
          )
    expect(normalizeApprovalMode('yolo')).toBe('manual')
    const env: ApprovalConfig = {
      defaultPolicy: 'channel_users',
      channels: {},
      modeCeiling: 'manual',
    }
    // env ignored: a loaded Host with no spec.approval has no ceiling, so
    // Slack and rpc sessions read allow_all, not the env's manual, and an
    // email session reads manual.
    expect(
      readModeCeiling({ effective: env, hostSpec: undefined, hostLoaded: true }, 'slack')
    ).toBe('allow_all')
    expect(readModeCeiling({ effective: env, hostSpec: undefined, hostLoaded: true }, 'rpc')).toBe(
      'allow_all'
    )
    expect(
      readModeCeiling({ effective: env, hostSpec: undefined, hostLoaded: true }, 'email')
    ).toBe('manual')
    expect(
      readModeCeiling({ effective: env, hostSpec: undefined, hostLoaded: false }, 'slack')
    ).toBe('manual')
    expect(
      readModeCeiling(
        {
          effective: x,
          hostSpec: { ...x, modeCeiling: 'allow_all' },
          hostLoaded: true,
        },
        'rpc'
      )
    ).toBe('allow_all')
    expect(
      readChannelCap(snap({ email: { enabled: true, allowModeChange: true } }), 'email', OWNER)
    ).toBe('allow_all')
    expect(readChannelCap(snap({ email: { enabled: true } }), 'email', OWNER)).toBe('manual')
    expect(
      readChannelCap(snap({ email: { enabled: true, allowModeChange: false } }), 'email', OWNER)
    ).toBe('manual')
    expect(
      readChannelCap(snap({ teams: { enabled: true, allowModeChange: true } }), 'teams', OWNER)
    ).toBe('allow_all')
    expect(readChannelCap(snap({ teams: { enabled: true } }), 'teams', OWNER)).toBe('allow_all')
    expect(
      readChannelCap(snap({ teams: { enabled: true, allowModeChange: false } }), 'teams', OWNER)
    ).toBe('manual')
    expect(readChannelCap(snap(null), 'telegram', OWNER)).toBe('manual')
    expect(readChannelCap(snap({}), undefined, OWNER)).toBe('manual')
    expect(readChannelCap(snap({}), 'rpc', OWNER)).toBe('allow_all')
    expect(parseApprovalModeCommand('  Approval-Mode allow-all ')).toBe('allow_all')
    expect(parseApprovalModeCommand('please approval-mode auto')).toBeNull()
    expect(parseApprovalModeCommand('constructor')).toBeNull()
    expect(parseApprovalModeCommand('__proto__')).toBeNull()
  })

  // The raw value a dev-mode CLERUM_APPROVAL_CONFIG, or any path that skips the
  // apiserver schema, can carry. Cast through unknown on purpose.
  function rawSnap(approval: Record<string, unknown> | undefined): ApprovalConfigSnapshot {
    return {
      effective: undefined,
      hostSpec: approval as unknown as ApprovalConfig,
      hostLoaded: true,
    }
  }

  it.each([
    // [label, hostSpec.approval, channel type, expected cap]
    ['email with no field', { channels: { email: { enabled: true } } }, 'email', 'manual'],
    ['email with no block', { channels: {} }, 'email', 'manual'],
    ['email with no channels', {}, 'email', 'manual'],
    ['email with no approval', undefined, 'email', 'manual'],
    [
      'email explicit true',
      { channels: { email: { allowModeChange: true } } },
      'email',
      'allow_all',
    ],
    [
      'email explicit false',
      { channels: { email: { allowModeChange: false } } },
      'email',
      'manual',
    ],
    [
      'telegram with no field',
      { channels: { telegram: { enabled: true } } },
      'telegram',
      'allow_all',
    ],
    ['telegram with no block', { channels: {} }, 'telegram', 'allow_all'],
    ['slack with no channels', {}, 'slack', 'allow_all'],
    ['teams with no approval', undefined, 'teams', 'allow_all'],
  ] as const)('channel switch default: %s', (_label, approval, channelType, expected) => {
    expect(readChannelCap(rawSnap(approval), channelType, OWNER)).toBe(expected)
  })

  it.each([
    ['channels null', { channels: null }, 'telegram'],
    ['channels array', { channels: [] }, 'slack'],
    ['channels string', { channels: 'telegram' }, 'teams'],
    ['entry false', { channels: { telegram: false } }, 'telegram'],
    ['entry string', { channels: { slack: 'off' } }, 'slack'],
    ['entry null', { channels: { teams: null } }, 'teams'],
    ['entry array', { channels: { telegram: [] } }, 'telegram'],
    ['field string "false"', { channels: { telegram: { allowModeChange: 'false' } } }, 'telegram'],
    ['field string "true"', { channels: { slack: { allowModeChange: 'true' } } }, 'slack'],
    ['field 0', { channels: { teams: { allowModeChange: 0 } } }, 'teams'],
    ['field 1', { channels: { telegram: { allowModeChange: 1 } } }, 'telegram'],
    ['field null', { channels: { telegram: { allowModeChange: null } } }, 'telegram'],
  ] as const)('malformed channel config reads manual: %s', (_label, approval, channelType) => {
    expect(readChannelCap(rawSnap(approval), channelType, OWNER)).toBe('manual')
  })
})

type MessagingChannel = 'telegram' | 'slack' | 'teams' | 'email'

const POLICY_CHANNELS: readonly MessagingChannel[] = ['telegram', 'slack', 'teams', 'email']

/** Each approver entry is the sender id that channel reports, which is the session owner. */
const APPROVER: Record<MessagingChannel, string> = {
  telegram: '111111111',
  slack: 'U0APPROVER',
  teams: '29:approver-id',
  email: 'approver@example.test',
}

const NON_APPROVER: Record<MessagingChannel, string> = {
  telegram: '222222222',
  slack: 'U0OTHER',
  teams: '29:other-id',
  email: 'other@example.test',
}

function approverChannels(): Record<string, unknown> {
  return Object.fromEntries(
    POLICY_CHANNELS.map(channel => [
      channel,
      { enabled: true, approvers: [APPROVER[channel]], allowModeChange: true },
    ])
  )
}

/** `effective` and `hostSpec` are the same object, as a Host CR publishes them. */
function policySnap(
  defaultPolicy: unknown,
  channels: unknown = approverChannels()
): ApprovalConfigSnapshot {
  const approval = {
    defaultPolicy,
    modeCeiling: 'allow_all',
    channels,
  } as unknown as ApprovalConfig
  return { effective: approval, hostSpec: approval, hostLoaded: true }
}

describe('approver policy in the channel cap', () => {
  it.each(POLICY_CHANNELS)(
    'cli_only caps every %s session at manual, a listed approver included',
    channel => {
      // Control: the same channels with no policy check leave the switch on.
      expect(readChannelCap(policySnap('channel_users'), channel, NON_APPROVER[channel])).toBe(
        'allow_all'
      )

      expect(readChannelCap(policySnap('cli_only'), channel, APPROVER[channel])).toBe('manual')
      expect(readChannelCap(policySnap('cli_only'), channel, NON_APPROVER[channel])).toBe('manual')
    }
  )

  it('cli_only leaves an rpc session at allow_all', () => {
    expect(readChannelCap(policySnap('cli_only'), 'telegram', APPROVER.telegram)).toBe('manual')
    expect(readChannelCap(policySnap('cli_only'), 'rpc', 'desktop-user')).toBe('allow_all')
    expect(readChannelCap(policySnap('designated_approvers'), 'rpc', 'desktop-user')).toBe(
      'allow_all'
    )
  })

  it.each(POLICY_CHANNELS)(
    'designated_approvers keeps a listed %s owner at allow_all and caps any other owner',
    channel => {
      const snap = policySnap('designated_approvers')
      expect(readChannelCap(snap, channel, APPROVER[channel])).toBe('allow_all')
      expect(readChannelCap(snap, channel, NON_APPROVER[channel])).toBe('manual')
    }
  )

  it.each([
    ['absent', undefined],
    ['null', null],
    ['empty', ''],
    ['channel_users', 'channel_users'],
  ])('policy %s adds nothing to the switch', (_label, policy) => {
    expect(readChannelCap(policySnap('designated_approvers'), 'slack', NON_APPROVER.slack)).toBe(
      'manual'
    )
    expect(readChannelCap(policySnap(policy), 'slack', NON_APPROVER.slack)).toBe('allow_all')
    expect(readChannelCap(policySnap(policy), 'email', NON_APPROVER.email)).toBe('allow_all')
  })

  it('designated_approvers caps a listed approver whose channel block sets enabled: false', () => {
    const channels = {
      telegram: { enabled: false, approvers: [APPROVER.telegram], allowModeChange: true },
    }
    expect(readChannelCap(policySnap('designated_approvers'), 'telegram', APPROVER.telegram)).toBe(
      'allow_all'
    )
    expect(
      readChannelCap(policySnap('designated_approvers', channels), 'telegram', APPROVER.telegram)
    ).toBe('manual')
  })

  it('designated_approvers reads an absent enabled as enabled', () => {
    const channels = { telegram: { approvers: [APPROVER.telegram], allowModeChange: true } }
    const snap = policySnap('designated_approvers', channels)
    expect(readChannelCap(snap, 'telegram', APPROVER.telegram)).toBe('allow_all')
    expect(readChannelCap(snap, 'telegram', NON_APPROVER.telegram)).toBe('manual')
  })

  it('designated_approvers caps every Teams owner when the Host lists no Teams approvers', () => {
    const channels = {
      telegram: { enabled: true, approvers: [APPROVER.telegram], allowModeChange: true },
    }
    const snap = policySnap('designated_approvers', channels)
    expect(readChannelCap(snap, 'telegram', APPROVER.telegram)).toBe('allow_all')
    expect(readChannelCap(snap, 'teams', APPROVER.teams)).toBe('manual')
  })

  // Email approver matching is exact, case included, by decision.
  it('designated_approvers caps an email owner whose case differs from the listed approver', () => {
    const snap = policySnap('designated_approvers')
    const owner = 'Approver@example.test'
    expect(owner.toLowerCase()).toBe(APPROVER.email)
    expect(readChannelCap(snap, 'email', APPROVER.email)).toBe('allow_all')
    expect(readChannelCap(snap, 'email', owner)).toBe('manual')
  })

  it.each([
    ['an unknown string', 'admins_only'],
    ['a different case', 'CLI_ONLY'],
    ['a non-string', 7],
  ])('an invalid policy (%s) caps every messaging owner, a listed approver included', (_l, p) => {
    for (const channel of POLICY_CHANNELS) {
      expect(readChannelCap(policySnap(p), channel, APPROVER[channel])).toBe('manual')
    }
    expect(readChannelCap(policySnap(p), 'rpc', 'desktop-user')).toBe('allow_all')
  })

  it('designated_approvers caps without throwing when channels is absent or malformed', () => {
    const absent = { defaultPolicy: 'designated_approvers' } as unknown as ApprovalConfig
    expect(
      readChannelCap(
        { effective: absent, hostSpec: undefined, hostLoaded: false },
        'telegram',
        APPROVER.telegram
      )
    ).toBe('manual')
    const stringApprovers = {
      telegram: { enabled: true, approvers: `${APPROVER.telegram}9`, allowModeChange: true },
    }
    expect(
      readChannelCap(
        policySnap('designated_approvers', stringApprovers),
        'telegram',
        APPROVER.telegram
      )
    ).toBe('manual')
  })

  it('designated_approvers caps an empty or unknown owner, even when approvers lists an empty id', () => {
    const channels = { telegram: { enabled: true, approvers: [''], allowModeChange: true } }
    const snap = policySnap('designated_approvers', channels)
    expect(readChannelCap(snap, 'telegram', '')).toBe('manual')
    expect(readChannelCap(snap, 'telegram', undefined)).toBe('manual')
    expect(readChannelCap(policySnap('channel_users', channels), 'telegram', undefined)).toBe(
      'allow_all'
    )
  })

  it('reads the policy from the policy in force and the switch from the Host spec', () => {
    const configMap = policySnap('designated_approvers').effective
    // A ConfigMap policy with no Host spec: the switch keeps its default.
    expect(
      readChannelCap(
        { effective: configMap, hostSpec: undefined, hostLoaded: false },
        'telegram',
        APPROVER.telegram
      )
    ).toBe('allow_all')
    expect(
      readChannelCap(
        { effective: configMap, hostSpec: undefined, hostLoaded: false },
        'telegram',
        NON_APPROVER.telegram
      )
    ).toBe('manual')
    // A Host spec policy that is not the one in force adds nothing.
    expect(
      readChannelCap(
        {
          effective: policySnap('channel_users').effective,
          hostSpec: configMap,
          hostLoaded: true,
        },
        'telegram',
        NON_APPROVER.telegram
      )
    ).toBe('allow_all')
  })

  it('keeps the switch first: allowModeChange false caps a listed approver too', () => {
    const channels = {
      slack: { enabled: true, approvers: [APPROVER.slack], allowModeChange: false },
    }
    expect(
      readChannelCap(policySnap('designated_approvers', channels), 'slack', APPROVER.slack)
    ).toBe('manual')
  })
})

describe('approval mode config warnings', () => {
  function warnings(approval: unknown): string[] {
    return approvalModeConfigWarnings(approval as ApprovalConfig | undefined).map(w => w.field)
  }

  it('names nothing for an absent or well-formed approval block', () => {
    expect(warnings(undefined)).toEqual([])
    expect(warnings({ defaultPolicy: 'cli_only', channels: {} })).toEqual([])
    expect(
      warnings({
        defaultPolicy: 'channel_users',
        modeCeiling: 'allow_all',
        channels: {
          telegram: { enabled: true, allowModeChange: false },
          email: { enabled: true },
          slack: { allowModeChange: true },
          teams: {},
        },
      })
    ).toEqual([])
  })

  it('names each malformed mode field', () => {
    expect(warnings({ modeCeiling: 'yolo', channels: {} })).toEqual(['modeCeiling'])
    expect(warnings({ modeCeiling: null, channels: {} })).toEqual(['modeCeiling'])
    expect(warnings({ channels: null })).toEqual(['channels'])
    expect(warnings({ channels: [] })).toEqual(['channels'])
    expect(
      warnings({
        channels: {
          telegram: false,
          email: { allowModeChange: 'false' },
          slack: { allowModeChange: null },
          teams: { allowModeChange: true },
        },
      })
    ).toEqual([
      'channels.telegram',
      'channels.email.allowModeChange',
      'channels.slack.allowModeChange',
    ])
  })
})

describe('ceiling default', () => {
  function loaded(hostSpec: unknown): ApprovalConfigSnapshot {
    return { effective: undefined, hostSpec: hostSpec as ApprovalConfig, hostLoaded: true }
  }

  // The absent-ceiling default of each channel. Desktop (rpc), Telegram,
  // Slack and Teams read allow_all; every other channel, and a session with
  // no channel type, reads manual.
  const ABSENT_BY_CHANNEL: ReadonlyArray<readonly [string | undefined, 'manual' | 'allow_all']> = [
    ['telegram', 'allow_all'],
    ['slack', 'allow_all'],
    ['teams', 'allow_all'],
    ['rpc', 'allow_all'],
    ['email', 'manual'],
    ['cli', 'manual'],
    ['internal', 'manual'],
    ['desktop', 'manual'],
    [undefined, 'manual'],
  ]
  const CHANNELS = ABSENT_BY_CHANNEL.map(([channel]) => channel)

  it.each(ABSENT_BY_CHANNEL)(
    'reads an absent ceiling on a loaded Host for channel %s as %s, and each mode as itself',
    (channel, absent) => {
      expect(readModeCeiling(loaded(undefined), channel)).toBe(absent)
      expect(readModeCeiling(loaded({}), channel)).toBe(absent)
      expect(
        readModeCeiling(loaded({ defaultPolicy: 'channel_users', channels: {} }), channel)
      ).toBe(absent)
      for (const mode of ['manual', 'auto', 'allow_all'] as const) {
        expect(readModeCeiling(loaded({ modeCeiling: mode }), channel)).toBe(mode)
      }
    }
  )

  it('reads manual for a present ceiling that is not a mode', () => {
    for (const ceiling of [null, 'ALLOW_ALL', 7]) {
      const spec = { modeCeiling: ceiling }
      for (const channel of CHANNELS) {
        expect(readModeCeiling(loaded(spec), channel)).toBe('manual')
      }
      // Witness: the same values are the ones an operator is warned about.
      expect(
        approvalModeConfigWarnings(spec as unknown as ApprovalConfig).map(w => w.field)
      ).toEqual(['modeCeiling'])
    }
  })

  it('reads manual for a hostSpec that is not an object', () => {
    for (const hostSpec of [[], 'manual', 7, null]) {
      for (const channel of CHANNELS) {
        expect(readModeCeiling(loaded(hostSpec), channel)).toBe('manual')
      }
    }
  })

  it('ignores the effective policy: the ceiling and the switch come from the Host spec', () => {
    const effective: ApprovalConfig = {
      defaultPolicy: 'cli_only',
      modeCeiling: 'manual',
      channels: {},
    }
    const noSpec: ApprovalConfigSnapshot = { effective, hostSpec: undefined, hostLoaded: true }
    expect(readModeCeiling(noSpec, 'slack')).toBe('allow_all')
    expect(readModeCeiling(noSpec, 'rpc')).toBe('allow_all')
    expect(readModeCeiling(noSpec, 'email')).toBe('manual')
    // The approver policy still reads `effective`: cli_only caps Slack.
    expect(readChannelCap(noSpec, 'slack', OWNER)).toBe('manual')
    expect(
      readModeCeiling(
        {
          effective: { ...effective, modeCeiling: 'allow_all' },
          hostSpec: { ...effective, defaultPolicy: 'channel_users', modeCeiling: 'manual' },
          hostLoaded: true,
        },
        'slack'
      )
    ).toBe('manual')
  })
})

describe('an unread Host keeps the manual ceiling', () => {
  it('reads manual until the Host is loaded, whatever the spec says', () => {
    const spec: ApprovalConfig = {
      defaultPolicy: 'channel_users',
      channels: {},
      modeCeiling: 'allow_all',
    }
    for (const hostSpec of [undefined, {} as ApprovalConfig, spec]) {
      const unread: ApprovalConfigSnapshot = { effective: spec, hostSpec, hostLoaded: false }
      expect(readModeCeiling(unread, 'slack')).toBe('manual')
      expect(readModeCeiling(unread, 'rpc')).toBe('manual')
      // The same snapshot with the flag flipped is the channel's default or
      // the spec's ceiling.
      expect(readModeCeiling({ ...unread, hostLoaded: true }, 'slack')).toBe('allow_all')
      expect(readModeCeiling({ ...unread, hostLoaded: true }, 'rpc')).toBe('allow_all')
      expect(readModeCeiling({ ...unread, hostLoaded: true }, 'email')).toBe(
        hostSpec === spec ? 'allow_all' : 'manual'
      )
    }
  })
})

describe('an absent ceiling lets only Desktop, Telegram, Slack and Teams sessions run above manual', () => {
  const absentCeiling: ApprovalConfigSnapshot = {
    effective: { defaultPolicy: 'channel_users', channels: {} },
    hostSpec: { defaultPolicy: 'channel_users', channels: {} },
    hostLoaded: true,
  }

  function run(
    snapshot: ApprovalConfigSnapshot,
    channel: string,
    stored: unknown
  ): ReturnType<typeof effectiveApprovalMode> {
    return effectiveApprovalMode(
      requestedApprovalMode(channel, stored),
      readModeCeiling(snapshot, channel),
      readChannelCap(snapshot, channel, OWNER)
    )
  }

  it('runs an rpc session at the mode it stored, manual when it stored none', () => {
    expect(readModeCeiling(absentCeiling, 'rpc')).toBe('allow_all')
    expect(run(absentCeiling, 'rpc', 'allow_all')).toBe('allow_all')
    expect(run(absentCeiling, 'rpc', 'auto')).toBe('auto')
    expect(run(absentCeiling, 'rpc', undefined)).toBe('manual')
  })

  it('runs a Telegram session that stored auto by the old command at allow_all', () => {
    expect(run(absentCeiling, 'telegram', 'auto')).toBe('allow_all')
  })

  it('keeps email at manual with no switch, and with the switch on and a stored auto', () => {
    expect(run(absentCeiling, 'email', 'auto')).toBe('manual')
    const emailOn: ApprovalConfigSnapshot = {
      ...absentCeiling,
      hostSpec: {
        defaultPolicy: 'channel_users',
        channels: { email: { enabled: true, allowModeChange: true } },
      },
    }
    // Witness: the switch is on, so the cap is not what holds email at manual.
    expect(readChannelCap(emailOn, 'email', OWNER)).toBe('allow_all')
    expect(run(emailOn, 'email', 'auto')).toBe('manual')
    expect(run(emailOn, 'email', 'allow_all')).toBe('manual')
  })
})

describe('Telegram, Slack and Teams ask for allow_all whatever is stored', () => {
  const STORED: readonly unknown[] = ['manual', 'auto', 'allow_all', undefined, 'x']

  it('asks for allow_all on a fixed channel and for the stored mode elsewhere', () => {
    for (const stored of STORED) {
      for (const channel of ['telegram', 'slack', 'teams']) {
        expect(requestedApprovalMode(channel, stored)).toBe('allow_all')
      }
      for (const channel of ['rpc', 'email', undefined]) {
        expect(requestedApprovalMode(channel, stored)).toBe(normalizeApprovalMode(stored))
      }
    }
  })

  it('stays under the ceiling and the channel cap', () => {
    const requested = requestedApprovalMode('telegram', 'manual')
    expect(effectiveApprovalMode(requested, 'auto', 'allow_all')).toBe('auto')

    const switchOff: ApprovalConfigSnapshot = {
      effective: { defaultPolicy: 'channel_users', channels: {} },
      hostSpec: {
        defaultPolicy: 'channel_users',
        channels: { telegram: { enabled: true, allowModeChange: false } },
      },
      hostLoaded: true,
    }
    const switchCap = readChannelCap(switchOff, 'telegram', OWNER)
    expect(switchCap).toBe('manual')
    expect(
      effectiveApprovalMode(requested, readModeCeiling(switchOff, 'telegram'), switchCap)
    ).toBe('manual')

    const cliOnly = policySnap('cli_only')
    const policyCap = readChannelCap(cliOnly, 'slack', APPROVER.slack)
    expect(policyCap).toBe('manual')
    expect(
      effectiveApprovalMode(requestedApprovalMode('slack', 'allow_all'), 'allow_all', policyCap)
    ).toBe('manual')
  })

  it('runs two Telegram group sessions of one chat at allow_all, each under its owner cap', () => {
    const open = policySnap('channel_users')
    for (const owner of [APPROVER.telegram, NON_APPROVER.telegram]) {
      expect(
        effectiveApprovalMode(
          requestedApprovalMode('telegram', 'manual'),
          readModeCeiling(open, 'telegram'),
          readChannelCap(open, 'telegram', owner)
        )
      ).toBe('allow_all')
    }
    const designated = policySnap('designated_approvers')
    expect(readChannelCap(designated, 'telegram', APPROVER.telegram)).toBe('allow_all')
    expect(readChannelCap(designated, 'telegram', NON_APPROVER.telegram)).toBe('manual')
  })
})

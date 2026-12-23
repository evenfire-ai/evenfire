import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { config } from '../src/config.js'
import {
  hasActiveFixedModeChannel,
  hostApprovalCappingWarnings,
  hostSpecValidationLogger,
} from '../src/routes/admin/hostSpecValidation.js'
import { addTelegramTargetAssociation } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import type { TelegramApprovalTarget } from '../src/services/workflowApprovalMediumTelegramVerificationService.js'
import { withPersonHoldingAgent } from './helpers/personWithAgent.js'
import { MockGateway } from './mockGateway.js'

// While a Host has an active Telegram, Slack or Teams channel, mcp-host
// runs those sessions at allow_all. control-api accepts a Host write that would
// cap them again, through a lower ceiling, a more restricting approver policy
// or allowModeChange false for one of those channels, with one warning per
// change. Only a change for the worse against the stored spec is checked, and
// the channel list is read once, only when there is one. A failed list answers
// approval_channels_unchecked for each checked change instead.

const ACTIVE = 'while a Telegram, Slack or Teams channel is active for this Host'
const CEILING_WARNING = {
  code: 'approval_ceiling_lowered',
  field: 'spec.approval.modeCeiling',
  message: `spec.approval.modeCeiling is lowered ${ACTIVE}: the Telegram, Slack and Teams sessions of this Host will get approval cards again`,
}
const CHANNELS_UNCHECKED_WARNING = {
  code: 'approval_channels_unchecked',
  field: 'spec.approval.modeCeiling',
  message:
    'spec.approval.modeCeiling is lowered, and control-api could not check whether a Telegram, Slack or Teams channel is active for this Host: if one is, its sessions will get approval cards again',
}
const POLICY_WARNING = {
  code: 'approval_policy_restricted',
  field: 'spec.approval.defaultPolicy',
  message: `spec.approval.defaultPolicy limits who runs above Manual ${ACTIVE}: the Telegram, Slack and Teams sessions of owners it does not allow will get approval cards again`,
}
const UNCHECKED_POLICY = {
  code: 'approval_channels_unchecked',
  field: 'spec.approval.defaultPolicy',
  message:
    'spec.approval.defaultPolicy limits who runs above Manual, and control-api could not check whether a Telegram, Slack or Teams channel is active for this Host: if one is, the sessions of owners it does not allow will get approval cards again',
}
type Channel = 'telegram' | 'slack' | 'teams'
const switchWarning = (channel: Channel, Type: string) => ({
  code: 'approval_channel_capped',
  field: `spec.approval.channels.${channel}.allowModeChange`,
  message: `spec.approval.channels.${channel}.allowModeChange is false ${ACTIVE}: the ${Type} sessions of this Host will get approval cards again`,
})
const uncheckedSwitch = (channel: Channel, Type: string) => ({
  code: 'approval_channels_unchecked',
  field: `spec.approval.channels.${channel}.allowModeChange`,
  message: `spec.approval.channels.${channel}.allowModeChange is false, and control-api could not check whether a Telegram, Slack or Teams channel is active for this Host: if one is, its ${Type} sessions will get approval cards again`,
})
const CHANNEL_TYPES: Array<[Channel, string]> = [
  ['telegram', 'Telegram'],
  ['slack', 'Slack'],
  ['teams', 'Teams'],
]

const HOST = 'agent-a'

function lookupReturning(active: boolean) {
  return vi.fn(async (_hostName: string) => active)
}

function lookupRejecting() {
  return vi.fn(async (_hostName: string): Promise<boolean> => {
    throw new Error('communicationchannels list failed')
  })
}

function spec(approval?: unknown): Record<string, unknown> {
  return approval === undefined ? { contextRef: 'ctx-a' } : { contextRef: 'ctx-a', approval }
}

/** The warnings the check answers for this write. */
function cappingWarnings(
  stored: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
  lookup: (hostName: string) => Promise<boolean>
) {
  return hostApprovalCappingWarnings({
    incoming,
    stored,
    hostName: HOST,
    hasActiveFixedModeChannel: lookup,
  })
}

const channelsNamespace = config.communicationChannelsNamespace

// Entry shapes follow charts/clerum-crds/crds/communicationchannel.yaml:
// spec.hostRef is required (:42-43); telegram items require channelId and
// chatType (:101-103); email items channelId and emails (:159-161); slack items
// channelId (:179-180); teams items channelId and tenantId (:256-258).
const telegramEntry = {
  channelId: '-1001234567890',
  chatType: 'group',
  title: 'Release room',
  confirmedByUserId: 'user-1',
  confirmedAt: '2026-12-01T10:00:00.000Z',
}
const slackEntry = { channelId: 'C0123ABCD', workspaceId: 'T0123ABCD', userIds: ['U0123ABCD'] }
const teamsEntry = {
  channelId: '19:release@thread.tacv2',
  tenantId: '21e08d37-8d53-4144-87cb-557b8298aed3',
}
const emailEntry = { channelId: 'support-inbox', emails: ['ops@example.com'] }

async function seedChannel(
  gateway: MockGateway,
  name: string,
  channelSpec: Record<string, unknown>,
  namespace = channelsNamespace
) {
  await gateway.createResource(
    'communicationchannels',
    { metadata: { name }, spec: channelSpec },
    namespace
  )
}

function telegramTarget(channelName: string): TelegramApprovalTarget {
  return {
    id: `telegram:${channelName}`,
    medium: 'telegram',
    agentName: HOST,
    channelName,
    channelNamespace: channelsNamespace,
    botLabel: 'Release bot',
    botUsername: null,
    botDeepLink: null,
    replyOnlyWhenMentioned: false,
    status: 'ready',
  }
}

describe('hostApprovalCappingWarnings', () => {
  it('lowering the ceiling is accepted with a warning while a Telegram, Slack or Teams channel is active', async () => {
    const lowered: Array<[unknown, unknown]> = [
      [undefined, { modeCeiling: 'manual' }],
      [undefined, { modeCeiling: 'auto' }],
      [{ modeCeiling: 'allow_all' }, { modeCeiling: 'auto' }],
      [{ modeCeiling: 'auto' }, { modeCeiling: 'manual' }],
      [{ defaultPolicy: 'channel_users' }, { defaultPolicy: 'channel_users', modeCeiling: 'auto' }],
    ]
    for (const [stored, incoming] of lowered) {
      const lookup = lookupReturning(true)
      await expect(cappingWarnings(spec(stored), spec(incoming), lookup)).resolves.toEqual([
        CEILING_WARNING,
      ])
      // The lookup decides whether to warn.
      expect(lookup).toHaveBeenCalledTimes(1)
      expect(lookup).toHaveBeenCalledWith(HOST)
    }

    // Raising, or leaving the ceiling as stored, carries no warning.
    const accepted: Array<[unknown, unknown]> = [
      [{ modeCeiling: 'auto' }, { modeCeiling: 'auto' }], // equal
      [undefined, { modeCeiling: 'allow_all' }], // equal to the unset ceiling
      [{ modeCeiling: 'manual' }, { modeCeiling: 'auto' }], // raised
      [{ modeCeiling: 'auto' }, { modeCeiling: 'allow_all' }], // raised
      [{ modeCeiling: 'manual' }, {}], // removed: the check ranks unset as allow_all
      [{ modeCeiling: 'manual' }, undefined], // approval block removed
      [{ modeCeiling: 'manual' }, { modeCeiling: 'manual' }], // stored low, re-saved
    ]
    for (const [stored, incoming] of accepted) {
      const lookup = lookupReturning(true)
      await expect(cappingWarnings(spec(stored), spec(incoming), lookup)).resolves.toEqual([])
      expect(lookup).not.toHaveBeenCalled()
    }

    // R72: several checked changes in one write give one warning per change,
    // in a fixed order, from one lookup.
    const several = lookupReturning(true)
    await expect(
      cappingWarnings(
        spec(undefined),
        spec({
          modeCeiling: 'manual',
          defaultPolicy: 'cli_only',
          channels: {
            telegram: { allowModeChange: false },
            slack: { allowModeChange: false },
            teams: { allowModeChange: false },
          },
        }),
        several
      )
    ).resolves.toEqual([
      CEILING_WARNING,
      POLICY_WARNING,
      switchWarning('telegram', 'Telegram'),
      switchWarning('slack', 'Slack'),
      switchWarning('teams', 'Teams'),
    ])
    expect(several).toHaveBeenCalledTimes(1)

    // R77: a stored approval block written past the schema is read the way
    // mcp-host reads it, and nothing throws. A non-object approval block reads
    // as unset, so a lower ceiling is checked, and warns.
    for (const storedApproval of [[], null, 'x']) {
      const lookup = lookupReturning(true)
      await expect(
        cappingWarnings(spec(storedApproval), spec({ modeCeiling: 'manual' }), lookup)
      ).resolves.toEqual([CEILING_WARNING])
      expect(lookup).toHaveBeenCalledTimes(1)
    }

    // A stored ceiling that is not a mode reads manual: nothing is lowered.
    for (const storedCeiling of ['bogus', null, 7]) {
      const lookup = lookupReturning(true)
      await expect(
        cappingWarnings(
          spec({ modeCeiling: storedCeiling }),
          spec({ modeCeiling: 'manual' }),
          lookup
        )
      ).resolves.toEqual([])
      expect(lookup).not.toHaveBeenCalled()
    }

    // A non-object channels block or channel entry already caps that channel,
    // so allowModeChange false is no change for the worse.
    const alreadyCapped: Array<[unknown, Channel]> = [
      [{ channels: 'x' }, 'slack'],
      [{ channels: { slack: 7 } }, 'slack'],
      [{ channels: { telegram: 7 } }, 'telegram'],
      [{ channels: { teams: [] } }, 'teams'],
    ]
    for (const [storedApproval, channel] of alreadyCapped) {
      const lookup = lookupReturning(true)
      await expect(
        cappingWarnings(
          spec(storedApproval),
          spec({ channels: { [channel]: { allowModeChange: false } } }),
          lookup
        )
      ).resolves.toEqual([])
      expect(lookup).not.toHaveBeenCalled()
    }
  })

  it('U11 a more restricting policy is accepted with approval_policy_restricted', async () => {
    const restricted: Array<[unknown, unknown]> = [
      [undefined, 'designated_approvers'],
      [undefined, 'cli_only'],
      ['channel_users', 'cli_only'],
      ['designated_approvers', 'cli_only'],
      ['channel_users', 'nope'],
    ]
    for (const [storedPolicy, incomingPolicy] of restricted) {
      const lookup = lookupReturning(true)
      const stored = storedPolicy === undefined ? {} : { defaultPolicy: storedPolicy }
      await expect(
        cappingWarnings(spec(stored), spec({ defaultPolicy: incomingPolicy }), lookup),
        `${String(storedPolicy)} -> ${String(incomingPolicy)}`
      ).resolves.toEqual([POLICY_WARNING])
      expect(lookup).toHaveBeenCalledTimes(1)
      expect(lookup).toHaveBeenCalledWith(HOST)
    }

    for (const storedPolicy of [undefined, null, 'channel_users', '']) {
      for (const incomingPolicy of ['cli_only', 'designated_approvers', 'bogus']) {
        const lookup = lookupReturning(true)
        const stored = storedPolicy === undefined ? {} : { defaultPolicy: storedPolicy }
        await expect(
          cappingWarnings(spec(stored), spec({ defaultPolicy: incomingPolicy }), lookup)
        ).resolves.toEqual([POLICY_WARNING])
        expect(lookup).toHaveBeenCalledTimes(1)
      }
    }

    const accepted: Array<[unknown, unknown]> = [
      [{ defaultPolicy: 'cli_only' }, { defaultPolicy: 'cli_only' }],
      [{ defaultPolicy: 'cli_only' }, { defaultPolicy: 'designated_approvers' }],
      [{ defaultPolicy: 'cli_only' }, { defaultPolicy: 'channel_users' }],
      [{ defaultPolicy: 'cli_only' }, {}],
      [
        {
          defaultPolicy: 'designated_approvers',
          channels: { telegram: { approvers: ['user-1'] } },
        },
        {
          defaultPolicy: 'designated_approvers',
          channels: { telegram: { approvers: ['user-1', 'user-2'] } },
        },
      ],
      [
        { defaultPolicy: 'designated_approvers', channels: { slack: { approvers: ['user-1'] } } },
        { defaultPolicy: 'designated_approvers', channels: { slack: { approvers: [] } } },
      ],
    ]
    for (const [stored, incoming] of accepted) {
      const lookup = lookupReturning(true)
      await expect(cappingWarnings(spec(stored), spec(incoming), lookup)).resolves.toEqual([])
      expect(lookup).not.toHaveBeenCalled()
    }

    // F-02: cli_only, or a value mcp-host does not know, refuses every owner;
    // designated_approvers lets listed approvers through. Moving from
    // designated_approvers to either is a change for the worse.
    const designatedChannels = { telegram: { approvers: ['user-1'] } }
    for (const incomingPolicy of ['cli_only', 'bogus']) {
      const lookup = lookupReturning(true)
      await expect(
        cappingWarnings(
          spec({ defaultPolicy: 'designated_approvers', channels: designatedChannels }),
          spec({ defaultPolicy: incomingPolicy, channels: designatedChannels }),
          lookup
        )
      ).resolves.toEqual([POLICY_WARNING])
      expect(lookup).toHaveBeenCalledTimes(1)
    }
  })

  it('approver policies are ranked: open, then designated_approvers, then cli_only or unknown', async () => {
    const values: Record<string, unknown> = {
      none: undefined,
      empty: {},
      blank: { defaultPolicy: '' },
      null: { defaultPolicy: null },
      channel_users: { defaultPolicy: 'channel_users' },
      designated_approvers: { defaultPolicy: 'designated_approvers' },
      cli_only: { defaultPolicy: 'cli_only' },
      bogus: { defaultPolicy: 'bogus' },
    }
    const restrictedFrom: Record<string, string[]> = {
      none: ['designated_approvers', 'cli_only', 'bogus'],
      empty: ['designated_approvers', 'cli_only', 'bogus'],
      blank: ['designated_approvers', 'cli_only', 'bogus'],
      null: ['designated_approvers', 'cli_only', 'bogus'],
      channel_users: ['designated_approvers', 'cli_only', 'bogus'],
      designated_approvers: ['cli_only', 'bogus'],
      cli_only: [],
      bogus: [],
    }
    let restrictedCells = 0
    for (const [storedName, stored] of Object.entries(values)) {
      for (const [incomingName, incoming] of Object.entries(values)) {
        const lookup = lookupReturning(true)
        const result = await cappingWarnings(spec(stored), spec(incoming), lookup)
        if (restrictedFrom[storedName].includes(incomingName)) {
          restrictedCells += 1
          expect(result, `${storedName} -> ${incomingName}`).toEqual([POLICY_WARNING])
          expect(lookup).toHaveBeenCalledTimes(1)
        } else {
          expect(result, `${storedName} -> ${incomingName}`).toEqual([])
          expect(lookup).not.toHaveBeenCalled()
        }
      }
    }
    // Witness: the restricting half of the matrix ran.
    expect(restrictedCells).toBe(17)
  })

  it('U11 allowModeChange false is accepted with approval_channel_capped for Telegram, Slack and Teams, and email is not checked', async () => {
    for (const [channel, Type] of CHANNEL_TYPES) {
      const fromStates: unknown[] = [
        undefined,
        { channels: {} },
        { channels: { [channel]: { enabled: true } } },
        { channels: { [channel]: { allowModeChange: true } } },
      ]
      for (const stored of fromStates) {
        const lookup = lookupReturning(true)
        await expect(
          cappingWarnings(
            spec(stored),
            spec({ channels: { [channel]: { enabled: true, allowModeChange: false } } }),
            lookup
          )
        ).resolves.toEqual([switchWarning(channel, Type)])
        expect(lookup).toHaveBeenCalledTimes(1)
      }

      // R67: a stored false re-saved is no change for the worse.
      const resaved = lookupReturning(true)
      await expect(
        cappingWarnings(
          spec({ channels: { [channel]: { allowModeChange: false } } }),
          spec({ channels: { [channel]: { allowModeChange: false } } }),
          resaved
        )
      ).resolves.toEqual([])
      expect(resaved).not.toHaveBeenCalled()
    }

    // R66: email false is not checked. The same lookup answers true for a
    // Telegram change in the same spec variant, so the empty answer is not the lookup's.
    const lookup = lookupReturning(true)
    const emailOff = { channels: { email: { allowModeChange: false } } }
    await expect(cappingWarnings(spec(undefined), spec(emailOff), lookup)).resolves.toEqual([])
    expect(lookup).not.toHaveBeenCalled()
    await expect(
      cappingWarnings(
        spec(undefined),
        spec({
          channels: { email: { allowModeChange: false }, telegram: { allowModeChange: false } },
        }),
        lookup
      )
    ).resolves.toEqual([switchWarning('telegram', 'Telegram')])
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  const switchOff = (channel: Channel) => ({ channels: { [channel]: { allowModeChange: false } } })
  it.each([
    {
      label: 'ceiling',
      stored: { modeCeiling: 'auto' },
      incoming: { modeCeiling: 'manual' },
      listFails: false,
      expected: CEILING_WARNING,
    },
    {
      label: 'policy',
      stored: undefined,
      incoming: { defaultPolicy: 'cli_only' },
      listFails: false,
      expected: POLICY_WARNING,
    },
    ...CHANNEL_TYPES.map(([channel, Type]) => ({
      label: `${Type} switch`,
      stored: undefined,
      incoming: switchOff(channel),
      listFails: false,
      expected: switchWarning(channel, Type),
    })),
    {
      label: 'ceiling, failed list',
      stored: { modeCeiling: 'auto' },
      incoming: { modeCeiling: 'manual' },
      listFails: true,
      expected: CHANNELS_UNCHECKED_WARNING,
    },
    {
      label: 'policy, failed list',
      stored: undefined,
      incoming: { defaultPolicy: 'cli_only' },
      listFails: true,
      expected: UNCHECKED_POLICY,
    },
    ...CHANNEL_TYPES.map(([channel, Type]) => ({
      label: `${Type} switch, failed list`,
      stored: undefined,
      incoming: switchOff(channel),
      listFails: true,
      expected: uncheckedSwitch(channel, Type),
    })),
  ])(
    'U18 (control-api half) each warning code alone: $label',
    async ({ stored, incoming, listFails, expected }) => {
      const warn = vi.spyOn(hostSpecValidationLogger, 'warn').mockImplementation(() => undefined)
      try {
        const lookup = listFails ? lookupRejecting() : lookupReturning(true)
        await expect(cappingWarnings(spec(stored), spec(incoming), lookup)).resolves.toEqual([
          expected,
        ])
        expect(lookup).toHaveBeenCalledTimes(1)
        expect(lookup).toHaveBeenCalledWith(HOST)
      } finally {
        warn.mockRestore()
      }
    }
  )

  it('warns in the order ceiling, policy, Telegram, Slack, Teams, with one channel list read', async () => {
    const lookup = lookupReturning(true)
    await expect(
      cappingWarnings(
        spec({ modeCeiling: 'allow_all' }),
        // Its key order is not the warning order.
        spec({
          modeCeiling: 'auto',
          defaultPolicy: 'cli_only',
          channels: {
            teams: { allowModeChange: false },
            slack: { allowModeChange: false },
            telegram: { allowModeChange: false },
          },
        }),
        lookup
      )
    ).resolves.toEqual([
      CEILING_WARNING,
      POLICY_WARNING,
      switchWarning('telegram', 'Telegram'),
      switchWarning('slack', 'Slack'),
      switchWarning('teams', 'Teams'),
    ])
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it('no active channel, no warning', async () => {
    const candidates: unknown[] = [
      { modeCeiling: 'manual' },
      { defaultPolicy: 'cli_only' },
      { channels: { telegram: { allowModeChange: false } } },
      { channels: { slack: { allowModeChange: false } } },
      { channels: { teams: { allowModeChange: false } } },
    ]
    for (const incoming of candidates) {
      const lookup = lookupReturning(false)
      await expect(cappingWarnings(spec(undefined), spec(incoming), lookup)).resolves.toEqual([])
      // The change was checked: the lookup ran and answered false.
      expect(lookup).toHaveBeenCalledTimes(1)
      expect(lookup).toHaveBeenCalledWith(HOST)
    }

    const raised = lookupReturning(false)
    await expect(
      cappingWarnings(
        spec({ defaultPolicy: 'designated_approvers' }),
        spec({ defaultPolicy: 'cli_only' }),
        raised
      )
    ).resolves.toEqual([])
    expect(raised).toHaveBeenCalledTimes(1)
  })

  it('a Host that already stores the capping values saves with no warning and reads no list', async () => {
    const capped = {
      modeCeiling: 'manual',
      defaultPolicy: 'cli_only',
      channels: { telegram: { allowModeChange: false } },
    }
    const resaved = lookupReturning(true)
    await expect(cappingWarnings(spec(capped), spec(capped), resaved)).resolves.toEqual([])
    expect(resaved).not.toHaveBeenCalled()

    // Partner: on that stored spec, turning Slack's switch off is checked.
    const slackOff = lookupReturning(true)
    await expect(
      cappingWarnings(
        spec(capped),
        spec({
          ...capped,
          channels: { ...capped.channels, slack: { allowModeChange: false } },
        }),
        slackOff
      )
    ).resolves.toEqual([switchWarning('slack', 'Slack')])
    expect(slackOff).toHaveBeenCalledTimes(1)
  })

  it('create uses the unset baseline', async () => {
    const lookup = lookupReturning(true)
    await expect(
      hostApprovalCappingWarnings({
        incoming: spec({ modeCeiling: 'auto' }),
        stored: undefined,
        hostName: HOST,
        hasActiveFixedModeChannel: lookup,
      })
    ).resolves.toEqual([CEILING_WARNING])
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(lookup).toHaveBeenCalledWith(HOST)
    // The policy is checked on create too.
    await expect(
      cappingWarnings(undefined, spec({ modeCeiling: 'auto', defaultPolicy: 'cli_only' }), lookup)
    ).resolves.toEqual([CEILING_WARNING, POLICY_WARNING])
  })

  it('no candidate, no channel list', async () => {
    const lookup = lookupReturning(true)
    const unchanged: unknown[] = [
      undefined,
      {},
      { modeCeiling: 'allow_all', defaultPolicy: 'channel_users' },
      {
        modeCeiling: 'manual',
        defaultPolicy: 'cli_only',
        channels: {
          telegram: { enabled: true, allowModeChange: false },
          slack: { allowModeChange: false },
          teams: { allowModeChange: false },
          email: { allowModeChange: true },
        },
        tools: { cron_manage: true },
      },
    ]
    for (const approval of unchanged) {
      await expect(cappingWarnings(spec(approval), spec(approval), lookup)).resolves.toEqual([])
    }
    expect(lookup).toHaveBeenCalledTimes(0)

    // Witness: the same spy counts a call as soon as the write has a checked change.
    await expect(
      cappingWarnings(spec({ modeCeiling: 'auto' }), spec({ modeCeiling: 'manual' }), lookup)
    ).resolves.toEqual([CEILING_WARNING])
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  describe('a failed channel list', () => {
    it('accepts a write that only lowers the ceiling, logs the failure and warns that the channels were not checked', async () => {
      const warn = vi.spyOn(hostSpecValidationLogger, 'warn').mockImplementation(() => undefined)
      try {
        for (const [stored, incoming] of [
          [undefined, spec({ modeCeiling: 'manual' })],
          [spec({ modeCeiling: 'allow_all' }), spec({ modeCeiling: 'auto' })],
          [spec({ modeCeiling: 'auto', tools: {} }), spec({ modeCeiling: 'manual', tools: {} })],
        ] as const) {
          warn.mockClear()
          const lookup = lookupRejecting()
          await expect(cappingWarnings(stored, incoming, lookup)).resolves.toEqual([
            CHANNELS_UNCHECKED_WARNING,
          ])
          expect(lookup).toHaveBeenCalledTimes(1)
          expect(lookup).toHaveBeenCalledWith(HOST)
          expect(warn).toHaveBeenCalledTimes(1)
          expect(warn).toHaveBeenCalledWith(
            {
              event: 'host_approval_channel_lookup_failed',
              hostName: HOST,
              err: 'communicationchannels list failed',
            },
            expect.any(String)
          )
        }
      } finally {
        warn.mockRestore()
      }
    })

    it("U11 a failed channel list answers approval_channels_unchecked for every checked change, with that change's field, and logs the failure", async () => {
      const warn = vi.spyOn(hostSpecValidationLogger, 'warn').mockImplementation(() => undefined)
      try {
        const lookup = lookupRejecting()
        await expect(
          cappingWarnings(
            spec({ modeCeiling: 'allow_all' }),
            spec({
              modeCeiling: 'auto',
              defaultPolicy: 'cli_only',
              channels: {
                teams: { allowModeChange: false },
                slack: { allowModeChange: false },
                telegram: { allowModeChange: false },
              },
            }),
            lookup
          )
        ).resolves.toEqual([
          CHANNELS_UNCHECKED_WARNING,
          UNCHECKED_POLICY,
          uncheckedSwitch('telegram', 'Telegram'),
          uncheckedSwitch('slack', 'Slack'),
          uncheckedSwitch('teams', 'Teams'),
        ])
        expect(lookup).toHaveBeenCalledTimes(1)
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({
            event: 'host_approval_channel_lookup_failed',
            hostName: HOST,
          }),
          expect.any(String)
        )

        // A policy or switch change, with or without a lower ceiling, answers
        // the unchecked warning of each change.
        const candidates: Array<[unknown, unknown[]]> = [
          [{ defaultPolicy: 'cli_only' }, [UNCHECKED_POLICY]],
          [
            { channels: { slack: { allowModeChange: false } } },
            [uncheckedSwitch('slack', 'Slack')],
          ],
          [
            { modeCeiling: 'manual', defaultPolicy: 'designated_approvers' },
            [CHANNELS_UNCHECKED_WARNING, UNCHECKED_POLICY],
          ],
          [
            { modeCeiling: 'manual', channels: { teams: { allowModeChange: false } } },
            [CHANNELS_UNCHECKED_WARNING, uncheckedSwitch('teams', 'Teams')],
          ],
        ]
        for (const [incoming, expected] of candidates) {
          const candidateLookup = lookupRejecting()
          await expect(
            cappingWarnings(spec(undefined), spec(incoming), candidateLookup)
          ).resolves.toEqual(expected)
          expect(candidateLookup).toHaveBeenCalledTimes(1)
        }
      } finally {
        warn.mockRestore()
      }
    })
  })
})

describe('hasActiveFixedModeChannel', () => {
  const crdPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../charts/clerum-crds/crds/communicationchannel.yaml'
  )

  it('reads the fields the CommunicationChannel CRD declares', () => {
    const crd = parse(readFileSync(crdPath, 'utf8')) as {
      spec: {
        versions: Array<{
          schema: {
            openAPIV3Schema: {
              properties: {
                spec: {
                  required: string[]
                  properties: Record<string, { type?: string; items?: { required?: string[] } }>
                }
              }
            }
          }
        }>
      }
    }
    const channelSpec = crd.spec.versions[0]!.schema.openAPIV3Schema.properties.spec
    expect(channelSpec.required).toContain('hostRef')
    expect(channelSpec.properties.hostRef?.type).toBe('string')
    for (const key of ['telegram', 'slack', 'teams', 'email']) {
      expect(channelSpec.properties[key]?.type).toBe('array')
    }
    expect(channelSpec.properties.telegram?.items?.required).toEqual(['channelId', 'chatType'])
    expect(channelSpec.properties.slack?.items?.required).toEqual(['channelId'])
    expect(channelSpec.properties.teams?.items?.required).toEqual(['channelId', 'tenantId'])
    expect(channelSpec.properties.email?.items?.required).toEqual(['channelId', 'emails'])
  })

  it('answers false with no active Telegram, Slack or Teams channel', async () => {
    const gateway = new MockGateway(channelsNamespace)
    const active = () => hasActiveFixedModeChannel(gateway, channelsNamespace, HOST)

    // No CR at all.
    await expect(active()).resolves.toBe(false)

    // A CR of another Host, and a CR of this Host in another namespace.
    await seedChannel(gateway, 'agent-b-telegram', {
      hostRef: 'agent-b',
      telegram: [telegramEntry],
    })
    await seedChannel(
      gateway,
      'agent-a-elsewhere',
      { hostRef: HOST, telegram: [telegramEntry] },
      'other-channels'
    )
    await expect(active()).resolves.toBe(false)

    // A CR of this Host whose Telegram, Slack and Teams arrays are empty: the
    // shape POST /admin/communication-channels stores before any confirmation.
    await seedChannel(gateway, 'agent-a-empty', {
      hostRef: HOST,
      telegram: [],
      slack: [],
      teams: [],
      telegramSettings: { botHandle: '@release_bot' },
      credentialsSecretRef: { name: 'cc-agent-a-empty-credentials' },
    })
    await expect(active()).resolves.toBe(false)

    // An Email CR that is ready for Telegram and has no confirmed conversation:
    // the Email list is non-empty, and still not active.
    await seedChannel(gateway, 'agent-a-email', {
      hostRef: HOST,
      access: { mode: 'members', users: ['user-1'], teams: [] },
      credentialsSecretRef: { name: 'cc-agent-a-email-credentials' },
      telegramSettings: { botHandle: '@release_bot' },
      email: [emailEntry],
    })
    // Three CRs in the channels namespace: agent-b's, and agent-a's empty and Email CRs.
    expect(await gateway.listResource('communicationchannels', channelsNamespace)).toHaveLength(3)
    await expect(active()).resolves.toBe(false)

    // The Telegram confirmation producer appends one entry to that same CR, and
    // the result flips: a Telegram-only Host is active.
    await withPersonHoldingAgent(HOST, () =>
      addTelegramTargetAssociation(gateway as never, telegramTarget('agent-a-email'), {
        userId: 'user-1',
        providerUserId: 'telegram-user-1',
        providerChannelId: '-1001234567890',
        providerChannelType: 'group',
        providerChannelTitle: 'Release room',
      })
    )
    const confirmed = (await gateway.getResource(
      'communicationchannels',
      'agent-a-email',
      channelsNamespace
    )) as { spec: { telegram: Array<Record<string, unknown>> } }
    expect(confirmed.spec.telegram).toEqual([
      expect.objectContaining({ channelId: '-1001234567890', chatType: 'group' }),
    ])
    await expect(active()).resolves.toBe(true)
  })

  it('one Teams entry makes the Host active', async () => {
    const gateway = new MockGateway(channelsNamespace)
    await seedChannel(gateway, 'agent-a-teams', { hostRef: HOST, email: [emailEntry], teams: [] })
    await expect(hasActiveFixedModeChannel(gateway, channelsNamespace, HOST)).resolves.toBe(false)
    await seedChannel(gateway, 'agent-a-teams-confirmed', { hostRef: HOST, teams: [teamsEntry] })
    await expect(hasActiveFixedModeChannel(gateway, channelsNamespace, HOST)).resolves.toBe(true)
  })

  it.each([
    ['a workspace', { slackSettings: { workspaceId: 'T0123ABCD' } }, true],
    ['a bot handle', { slackSettings: { botHandle: 'release-bot' } }, true],
    [
      'settings and an old list',
      { slackSettings: { workspaceId: 'T0123ABCD' }, slack: [slackEntry] },
      true,
    ],
    ['an old list alone', { slack: [slackEntry] }, false],
    ['blank settings', { slackSettings: { workspaceId: ' ', botHandle: '' } }, false],
    ['reply settings alone', { slackSettings: { replyInThreads: false } }, false],
  ])('a Slack channel with %s', async (_name, slackSpec, active) => {
    const gateway = new MockGateway(channelsNamespace)
    await seedChannel(gateway, 'agent-a-slack', { hostRef: HOST, ...slackSpec })
    const list = vi.spyOn(gateway, 'listResource')
    await expect(hasActiveFixedModeChannel(gateway, channelsNamespace, HOST)).resolves.toBe(active)
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('counts a Telegram entry channel-reader would not poll as active (R85)', async () => {
    // A blank channelId (only a direct apiserver write gets past control-api).
    const blank = new MockGateway(channelsNamespace)
    await seedChannel(blank, 'agent-a-blank', {
      hostRef: HOST,
      telegram: [{ ...telegramEntry, channelId: '' }],
    })
    await expect(hasActiveFixedModeChannel(blank, channelsNamespace, HOST)).resolves.toBe(true)

    // Telegram entries with no Telegram settings and no credentials reference.
    const bare = new MockGateway(channelsNamespace)
    await seedChannel(bare, 'agent-a-bare', { hostRef: HOST, telegram: [telegramEntry] })
    await expect(hasActiveFixedModeChannel(bare, channelsNamespace, HOST)).resolves.toBe(true)
  })

  it('lists the one namespace it is given', async () => {
    const gateway = new MockGateway(channelsNamespace)
    const list = vi.spyOn(gateway, 'listResource')
    await hasActiveFixedModeChannel(gateway, channelsNamespace, HOST)
    expect(list).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledWith('communicationchannels', channelsNamespace, undefined)
  })

  it('forwards an abort signal to the channel list', async () => {
    const gateway = new MockGateway(channelsNamespace)
    const list = vi.spyOn(gateway, 'listResource')
    const signal = AbortSignal.timeout(1_000)
    await hasActiveFixedModeChannel(gateway, channelsNamespace, HOST, signal)
    expect(list).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledWith('communicationchannels', channelsNamespace, signal)
  })
})

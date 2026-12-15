import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { config } from '../src/config.js'
import {
  type HostWriteWarning,
  hasActiveFixedModeChannel,
  hostApprovalLockIssue,
  hostSpecValidationLogger,
} from '../src/routes/admin/hostSpecValidation.js'
import { addTelegramTargetAssociation } from '../src/services/workflowApprovalMediumTelegramTargetAssociationService.js'
import type { TelegramApprovalTarget } from '../src/services/workflowApprovalMediumTelegramVerificationService.js'
import { MockGateway } from './mockGateway.js'

// While a Host has an active Telegram, Slack or Teams channel, mcp-host
// runs those sessions at allow_all. control-api refuses a Host write that would
// cap them again through a more restricting approver policy or allowModeChange
// false for one of those channels. A lower ceiling is accepted with a warning
// (owner decision M2 on #1828): it is the kill switch. Only a change for the
// worse against the stored spec is a candidate, and the channel list is read
// once, only when there is one. A failed list stops a write with a refusal
// candidate; one that only lowers the ceiling is accepted with a warning that
// the channels were not checked.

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
const POLICY_ERROR = {
  field: 'spec.approval.defaultPolicy',
  message: `spec.approval.defaultPolicy cannot restrict approvers ${ACTIVE}`,
}
const switchError = (channel: 'telegram' | 'slack' | 'teams') => ({
  field: `spec.approval.channels.${channel}.allowModeChange`,
  message: `spec.approval.channels.${channel}.allowModeChange cannot be false ${ACTIVE}`,
})

const HOST = 'agent-a'

function lookupReturning(active: boolean) {
  return vi.fn(async (_hostName: string) => active)
}

function spec(approval?: unknown): Record<string, unknown> {
  return approval === undefined ? { contextRef: 'ctx-a' } : { contextRef: 'ctx-a', approval }
}

/** The lock's answer and the warnings it pushed. */
async function lockIssue(
  stored: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
  lookup: (hostName: string) => Promise<boolean>
) {
  const warnings: HostWriteWarning[] = []
  const issue = await hostApprovalLockIssue({
    incoming,
    stored,
    hostName: HOST,
    hasActiveFixedModeChannel: lookup,
    warnings,
  })
  return { issue, warnings }
}

/** Accepted with nothing to warn of. */
const ACCEPTED = { issue: null, warnings: [] }
/** Accepted, with the lowered-ceiling warning. */
const WARNED = { issue: null, warnings: [CEILING_WARNING] }
/** Refused with these errors, and no warning. */
function refused(...errors: unknown[]) {
  return { issue: { errors }, warnings: [] }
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

describe('hostApprovalLockIssue', () => {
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
      await expect(lockIssue(spec(stored), spec(incoming), lookup)).resolves.toEqual(WARNED)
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
      [{ modeCeiling: 'manual' }, {}], // removed: the lock ranks unset as allow_all
      [{ modeCeiling: 'manual' }, undefined], // approval block removed
      [{ modeCeiling: 'manual' }, { modeCeiling: 'manual' }], // stored low, re-saved
    ]
    for (const [stored, incoming] of accepted) {
      const lookup = lookupReturning(true)
      await expect(lockIssue(spec(stored), spec(incoming), lookup)).resolves.toEqual(ACCEPTED)
      expect(lookup).not.toHaveBeenCalled()
    }

    // R72: several candidates in one write give one error per refused field, in
    // a fixed order. The lower ceiling in the same write adds no error and,
    // since the write is refused, no warning.
    const several = lookupReturning(true)
    await expect(
      lockIssue(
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
    ).resolves.toEqual(
      refused(POLICY_ERROR, switchError('telegram'), switchError('slack'), switchError('teams'))
    )
    expect(several).toHaveBeenCalledTimes(1)

    // R77: a stored approval block written past the schema is read the way
    // mcp-host reads it, and nothing throws. A non-object approval block reads
    // as unset, so a lower ceiling is a candidate, and warns.
    for (const storedApproval of [[], null, 'x']) {
      const lookup = lookupReturning(true)
      await expect(
        lockIssue(spec(storedApproval), spec({ modeCeiling: 'manual' }), lookup)
      ).resolves.toEqual(WARNED)
      expect(lookup).toHaveBeenCalledTimes(1)
    }

    // A stored ceiling that is not a mode reads manual: nothing is lowered.
    for (const storedCeiling of ['bogus', null, 7]) {
      const lookup = lookupReturning(true)
      await expect(
        lockIssue(spec({ modeCeiling: storedCeiling }), spec({ modeCeiling: 'manual' }), lookup)
      ).resolves.toEqual(ACCEPTED)
      expect(lookup).not.toHaveBeenCalled()
    }

    // A non-object channels block or channel entry already caps that channel,
    // so allowModeChange false is no candidate.
    const alreadyCapped: Array<[unknown, 'telegram' | 'slack' | 'teams']> = [
      [{ channels: 'x' }, 'slack'],
      [{ channels: { slack: 7 } }, 'slack'],
      [{ channels: { telegram: 7 } }, 'telegram'],
      [{ channels: { teams: [] } }, 'teams'],
    ]
    for (const [storedApproval, channel] of alreadyCapped) {
      const lookup = lookupReturning(true)
      await expect(
        lockIssue(
          spec(storedApproval),
          spec({ channels: { [channel]: { allowModeChange: false } } }),
          lookup
        )
      ).resolves.toEqual(ACCEPTED)
      expect(lookup).not.toHaveBeenCalled()
    }
  })

  it('a more restricting approver policy is refused', async () => {
    for (const storedPolicy of [undefined, null, 'channel_users', '']) {
      for (const incomingPolicy of ['cli_only', 'designated_approvers', 'bogus']) {
        const lookup = lookupReturning(true)
        const stored = storedPolicy === undefined ? {} : { defaultPolicy: storedPolicy }
        await expect(
          lockIssue(spec(stored), spec({ defaultPolicy: incomingPolicy }), lookup)
        ).resolves.toEqual(refused(POLICY_ERROR))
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
      await expect(lockIssue(spec(stored), spec(incoming), lookup)).resolves.toEqual(ACCEPTED)
      expect(lookup).not.toHaveBeenCalled()
    }

    // F-02: cli_only, or a value mcp-host does not know, refuses every owner;
    // designated_approvers lets listed approvers through. Moving from
    // designated_approvers to either is a change for the worse.
    const designatedChannels = { telegram: { approvers: ['user-1'] } }
    for (const incomingPolicy of ['cli_only', 'bogus']) {
      const lookup = lookupReturning(true)
      await expect(
        lockIssue(
          spec({ defaultPolicy: 'designated_approvers', channels: designatedChannels }),
          spec({ defaultPolicy: incomingPolicy, channels: designatedChannels }),
          lookup
        )
      ).resolves.toEqual(refused(POLICY_ERROR))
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
    const refusedFrom: Record<string, string[]> = {
      none: ['designated_approvers', 'cli_only', 'bogus'],
      empty: ['designated_approvers', 'cli_only', 'bogus'],
      blank: ['designated_approvers', 'cli_only', 'bogus'],
      null: ['designated_approvers', 'cli_only', 'bogus'],
      channel_users: ['designated_approvers', 'cli_only', 'bogus'],
      designated_approvers: ['cli_only', 'bogus'],
      cli_only: [],
      bogus: [],
    }
    let refusedCells = 0
    for (const [storedName, stored] of Object.entries(values)) {
      for (const [incomingName, incoming] of Object.entries(values)) {
        const lookup = lookupReturning(true)
        const result = await lockIssue(spec(stored), spec(incoming), lookup)
        if (refusedFrom[storedName].includes(incomingName)) {
          refusedCells += 1
          expect(result, `${storedName} -> ${incomingName}`).toEqual(refused(POLICY_ERROR))
          expect(lookup).toHaveBeenCalledTimes(1)
        } else {
          expect(result, `${storedName} -> ${incomingName}`).toEqual(ACCEPTED)
          expect(lookup).not.toHaveBeenCalled()
        }
      }
    }
    // Witness: the refused half of the matrix ran.
    expect(refusedCells).toBe(17)
  })

  it('allowModeChange false is refused for Telegram, Slack and Teams only', async () => {
    for (const channel of ['telegram', 'slack', 'teams'] as const) {
      const fromStates: unknown[] = [
        undefined,
        { channels: {} },
        { channels: { [channel]: { enabled: true } } },
        { channels: { [channel]: { allowModeChange: true } } },
      ]
      for (const stored of fromStates) {
        const lookup = lookupReturning(true)
        await expect(
          lockIssue(
            spec(stored),
            spec({ channels: { [channel]: { enabled: true, allowModeChange: false } } }),
            lookup
          )
        ).resolves.toEqual(refused(switchError(channel)))
        expect(lookup).toHaveBeenCalledTimes(1)
      }

      // R67: a stored false re-saved is no change for the worse.
      const resaved = lookupReturning(true)
      await expect(
        lockIssue(
          spec({ channels: { [channel]: { allowModeChange: false } } }),
          spec({ channels: { [channel]: { allowModeChange: false } } }),
          resaved
        )
      ).resolves.toEqual(ACCEPTED)
      expect(resaved).not.toHaveBeenCalled()
    }

    // R66: email false is no candidate. The same lookup answers true for a
    // Telegram candidate in the same spec variant, so the null is not the lookup's.
    const lookup = lookupReturning(true)
    const emailOff = { channels: { email: { allowModeChange: false } } }
    await expect(lockIssue(spec(undefined), spec(emailOff), lookup)).resolves.toEqual(ACCEPTED)
    expect(lookup).not.toHaveBeenCalled()
    await expect(
      lockIssue(
        spec(undefined),
        spec({
          channels: { email: { allowModeChange: false }, telegram: { allowModeChange: false } },
        }),
        lookup
      )
    ).resolves.toEqual(refused(switchError('telegram')))
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  it('no active Telegram, Slack or Teams channel, no refusal and no warning', async () => {
    const candidates: unknown[] = [
      { modeCeiling: 'manual' },
      { defaultPolicy: 'cli_only' },
      { channels: { telegram: { allowModeChange: false } } },
      { channels: { slack: { allowModeChange: false } } },
      { channels: { teams: { allowModeChange: false } } },
    ]
    for (const incoming of candidates) {
      const lookup = lookupReturning(false)
      await expect(lockIssue(spec(undefined), spec(incoming), lookup)).resolves.toEqual(ACCEPTED)
      // The candidate was evaluated: the lookup ran and answered false.
      expect(lookup).toHaveBeenCalledTimes(1)
      expect(lookup).toHaveBeenCalledWith(HOST)
    }

    const raised = lookupReturning(false)
    await expect(
      lockIssue(
        spec({ defaultPolicy: 'designated_approvers' }),
        spec({ defaultPolicy: 'cli_only' }),
        raised
      )
    ).resolves.toEqual(ACCEPTED)
    expect(raised).toHaveBeenCalledTimes(1)
  })

  it('create uses the unset baseline', async () => {
    const lookup = lookupReturning(true)
    const warnings: HostWriteWarning[] = []
    await expect(
      hostApprovalLockIssue({
        incoming: spec({ modeCeiling: 'auto' }),
        stored: undefined,
        hostName: HOST,
        hasActiveFixedModeChannel: lookup,
        warnings,
      })
    ).resolves.toBeNull()
    expect(warnings).toEqual([CEILING_WARNING])
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(lookup).toHaveBeenCalledWith(HOST)
    // The other two items are still refused on create.
    await expect(
      lockIssue(undefined, spec({ modeCeiling: 'auto', defaultPolicy: 'cli_only' }), lookup)
    ).resolves.toEqual(refused(POLICY_ERROR))
  })

  it('the warning goes into the sink the caller passes, beside what it holds', async () => {
    const stale = {
      code: 'stale_model_assigned' as const,
      provider: 'claude',
      model: 'claude-sonnet-4-5',
      field: 'spec.model.name',
    }
    const warnings: HostWriteWarning[] = [stale]
    await expect(
      hostApprovalLockIssue({
        incoming: spec({ modeCeiling: 'manual' }),
        stored: spec({ modeCeiling: 'auto' }),
        hostName: HOST,
        hasActiveFixedModeChannel: lookupReturning(true),
        warnings,
      })
    ).resolves.toBeNull()
    expect(warnings).toEqual([stale, CEILING_WARNING])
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
      await expect(lockIssue(spec(approval), spec(approval), lookup)).resolves.toEqual(ACCEPTED)
    }
    expect(lookup).toHaveBeenCalledTimes(0)

    // Witness: the same spy counts a call as soon as the write has a candidate.
    await expect(
      lockIssue(spec({ modeCeiling: 'auto' }), spec({ modeCeiling: 'manual' }), lookup)
    ).resolves.toEqual(WARNED)
    expect(lookup).toHaveBeenCalledTimes(1)
  })

  describe('a failed channel list', () => {
    const listFailed = () =>
      vi.fn(async (_hostName: string): Promise<boolean> => {
        throw new Error('communicationchannels list failed')
      })

    it('accepts a write that only lowers the ceiling, logs the failure and warns that the channels were not checked', async () => {
      const warn = vi.spyOn(hostSpecValidationLogger, 'warn').mockImplementation(() => undefined)
      try {
        for (const [stored, incoming] of [
          [undefined, spec({ modeCeiling: 'manual' })],
          [spec({ modeCeiling: 'allow_all' }), spec({ modeCeiling: 'auto' })],
          [spec({ modeCeiling: 'auto', tools: {} }), spec({ modeCeiling: 'manual', tools: {} })],
        ] as const) {
          warn.mockClear()
          const lookup = listFailed()
          await expect(lockIssue(stored, incoming, lookup)).resolves.toEqual({
            issue: null,
            warnings: [CHANNELS_UNCHECKED_WARNING],
          })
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

    it('still stops a write with a refusal candidate, with or without a lower ceiling', async () => {
      const candidates: unknown[] = [
        { defaultPolicy: 'cli_only' },
        { channels: { slack: { allowModeChange: false } } },
        { modeCeiling: 'manual', defaultPolicy: 'designated_approvers' },
        { modeCeiling: 'manual', channels: { teams: { allowModeChange: false } } },
      ]
      for (const incoming of candidates) {
        const lookup = listFailed()
        const warnings: HostWriteWarning[] = []
        await expect(
          hostApprovalLockIssue({
            incoming: spec(incoming),
            stored: spec(undefined),
            hostName: HOST,
            hasActiveFixedModeChannel: lookup,
            warnings,
          })
        ).rejects.toThrow('communicationchannels list failed')
        // The candidate was evaluated: the lookup ran and threw.
        expect(lookup).toHaveBeenCalledTimes(1)
        expect(warnings).toEqual([])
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

  it('no active Telegram, Slack or Teams channel, no refusal', async () => {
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

    // An Email-only CR: the list is non-empty, and still not active.
    await seedChannel(gateway, 'agent-a-email', { hostRef: HOST, email: [emailEntry] })
    // Three CRs in the channels namespace: agent-b's, and agent-a's empty and Email CRs.
    expect(await gateway.listResource('communicationchannels', channelsNamespace)).toHaveLength(3)
    await expect(active()).resolves.toBe(false)

    // The Telegram confirmation producer appends one entry to that same CR, and
    // the result flips: a Telegram-only Host is active.
    await addTelegramTargetAssociation(gateway as never, telegramTarget('agent-a-email'), {
      userId: 'user-1',
      providerUserId: 'telegram-user-1',
      providerChannelId: '-1001234567890',
      providerChannelType: 'group',
      providerChannelTitle: 'Release room',
    })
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

  it('one Slack or Teams entry makes the Host active', async () => {
    for (const [key, entry] of [
      ['slack', slackEntry],
      ['teams', teamsEntry],
    ] as const) {
      const gateway = new MockGateway(channelsNamespace)
      await seedChannel(gateway, `agent-a-${key}`, {
        hostRef: HOST,
        email: [emailEntry],
        [key]: [],
      })
      await expect(hasActiveFixedModeChannel(gateway, channelsNamespace, HOST)).resolves.toBe(false)
      await seedChannel(gateway, `agent-a-${key}-confirmed`, { hostRef: HOST, [key]: [entry] })
      await expect(hasActiveFixedModeChannel(gateway, channelsNamespace, HOST)).resolves.toBe(true)
    }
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
    expect(list).toHaveBeenCalledWith('communicationchannels', channelsNamespace)
  })
})

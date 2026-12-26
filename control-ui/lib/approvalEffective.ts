/**
 * Effective values of an agent's `spec.approval` block. Every comparison the
 * Approvals tab makes (base check, prune check, loosening, display) normalizes
 * through `effectiveApproval` first, so an absent key and its default compare
 * equal. The rules mirror how mcp-host reads the block; the parity test in
 * `__tests__/approvalEffective.parity.test.ts` pins them to its readers.
 */
import { isPlainObject } from './unknownValue'

export type EffectiveChannel = {
  allowModeChange: boolean
  enabled: boolean
  approvers: string[]
}

export type ApprovalMode = 'manual' | 'auto' | 'allow_all'

/**
 * The channel types a session runs on, as mcp-host's readers take them.
 * `rpc` is Desktop: mcp-host has no separate desktop channel type.
 */
export const SESSION_CHANNEL_TYPES = ['rpc', 'email', 'telegram', 'slack', 'teams'] as const
export type SessionChannelType = (typeof SESSION_CHANNEL_TYPES)[number]

/**
 * Channels whose sessions ask for allow_all and have no approval step there
 * (mcp-host's `FIXED_MODE_CHANNEL_TYPES`). Pinned by the parity test.
 */
export const FIXED_MODE_CHANNEL_TYPES: ReadonlySet<SessionChannelType> = new Set([
  'telegram',
  'slack',
  'teams',
])

export type EffectiveApproval = {
  /**
   * The ceiling Desktop sessions run under: the stored mode, allow_all when
   * `modeCeiling` is absent, and manual when it is not a mode. `ceilings` has
   * every channel's.
   */
  modeCeiling: ApprovalMode
  /**
   * Whether the block stores `modeCeiling` (any value). When it does not,
   * the ceiling differs by channel (`ceilings`).
   */
  modeCeilingSet: boolean
  /**
   * The ceiling each session channel runs under, as mcp-host's
   * `readModeCeiling` reads a Host it has loaded. An absent `modeCeiling`
   * (or no block) is allow_all for Desktop, Telegram, Slack and Teams and
   * manual for email; a present value that is not a mode is manual for all.
   */
  ceilings: Record<SessionChannelType, ApprovalMode>
  policy: 'open' | 'cli_only' | 'designated_approvers' | { unknown: string }
  channels: Record<'telegram' | 'email' | 'slack' | 'teams', EffectiveChannel>
  tools: Record<string, boolean>
  /** null is the code default (absent or blank). */
  shellClassifierModel: string | null
}

const CHANNEL_TYPES = ['telegram', 'email', 'slack', 'teams'] as const

/**
 * `allowModeChange` when absent. Email identity is the From address, which a
 * sender can forge, so email raises only on an explicit true. Pinned to
 * mcp-host's `readChannelSwitch` by the parity test.
 */
const CHANNEL_SWITCH_DEFAULT: Record<(typeof CHANNEL_TYPES)[number], boolean> = {
  telegram: true,
  email: false,
  slack: true,
  teams: true,
}

/**
 * A Host's `spec.approval`, as mcp-host reads it (`host.spec.approval ||
 * CLERUM_APPROVAL_CONFIG`): absent, null, or not an object is no block (the
 * agent inherits); `{}` is a block of its own. The save protocol and the
 * Approvals tab's display state both read the block through this, so they
 * agree on what a block is.
 */
export function approvalBlockOf(host: unknown): Record<string, unknown> | undefined {
  const spec = isPlainObject(host) ? host.spec : undefined
  const block = isPlainObject(spec) ? spec.approval : undefined
  return isPlainObject(block) ? block : undefined
}

function readPolicy(value: unknown): EffectiveApproval['policy'] {
  if (value === undefined || value === null || value === '' || value === 'channel_users') {
    return 'open'
  }
  if (value === 'cli_only' || value === 'designated_approvers') return value
  // An unknown policy refuses like cli_only; keep the raw value for display.
  return { unknown: typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value)) }
}

function readChannel(channels: unknown, type: (typeof CHANNEL_TYPES)[number]): EffectiveChannel {
  // A malformed value (non-object channels or entry, non-boolean field) is
  // what mcp-host refuses or caps at manual, so it reads as off / no approvers.
  if (channels !== undefined && !isPlainObject(channels)) {
    return { allowModeChange: false, enabled: false, approvers: [] }
  }
  const entry = channels?.[type]
  if (entry === undefined) {
    return { allowModeChange: CHANNEL_SWITCH_DEFAULT[type], enabled: true, approvers: [] }
  }
  if (!isPlainObject(entry)) {
    return { allowModeChange: false, enabled: false, approvers: [] }
  }
  const { allowModeChange, enabled, approvers } = entry
  const approversValid =
    approvers === undefined ||
    (Array.isArray(approvers) && approvers.every(a => typeof a === 'string'))
  return {
    allowModeChange:
      allowModeChange === undefined ? CHANNEL_SWITCH_DEFAULT[type] : allowModeChange === true,
    enabled: enabled === undefined ? true : enabled === true,
    // Exact strings: never trimmed. Deduplicated and sorted to compare as a set.
    approvers:
      approversValid && Array.isArray(approvers) ? [...new Set(approvers as string[])].sort() : [],
  }
}

/** Booleans stay as stored; absent and null stay absent. */
function readTools(tools: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  if (!isPlainObject(tools)) return out
  for (const [name, value] of Object.entries(tools)) {
    if (typeof value === 'boolean') out[name] = value
  }
  return out
}

export function effectiveApproval(
  block: Record<string, unknown> | null | undefined
): EffectiveApproval {
  const b = isPlainObject(block) ? block : {}
  const ceiling = b.modeCeiling
  const modeCeilingSet = ceiling !== undefined
  const stored: ApprovalMode = ceiling === 'auto' || ceiling === 'allow_all' ? ceiling : 'manual'
  const ceilings = {} as EffectiveApproval['ceilings']
  for (const type of SESSION_CHANNEL_TYPES) {
    const absent = type === 'rpc' || FIXED_MODE_CHANNEL_TYPES.has(type) ? 'allow_all' : 'manual'
    ceilings[type] = modeCeilingSet ? stored : absent
  }
  const model = b.shellClassifierModel
  const channels = {} as EffectiveApproval['channels']
  for (const type of CHANNEL_TYPES) channels[type] = readChannel(b.channels, type)
  return {
    modeCeiling: ceilings.rpc,
    modeCeilingSet,
    ceilings,
    policy: readPolicy(b.defaultPolicy),
    channels,
    tools: readTools(b.tools),
    shellClassifierModel:
      typeof model === 'string' && model.trim().length > 0 ? model.trim() : null,
  }
}

/**
 * Three-valued: absent, true and false are distinct. Equal when the key sets
 * and values match. `null` reads as absent, as the gate's `override ?? default`
 * does. Any other non-boolean value (outside the CRD schema) is its own value,
 * equal only to itself: the gate treats it as neither true, false nor absent,
 * and calling it a change is the safe side for loosening.
 */
export function toolsEqual(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined
): boolean {
  const present = (m: Record<string, unknown> | undefined): Map<string, unknown> =>
    new Map(Object.entries(m ?? {}).filter(([, v]) => v !== null && v !== undefined))
  const ma = present(a)
  const mb = present(b)
  if (ma.size !== mb.size) return false
  for (const [k, v] of ma) {
    if (!mb.has(k) || !Object.is(mb.get(k), v)) return false
  }
  return true
}

export type MessagingChannel = keyof EffectiveApproval['channels']

/** 'fixed_channels_only': no stored modeCeiling ("Allow all in Telegram, Slack and Teams only"). */
export type HighestMode = ApprovalMode | 'fixed_channels_only'

/** The settings the Modes and channels card owns, on effective values. */
export type CardSettings = {
  highestMode: HighestMode
  policy: EffectiveApproval['policy']
  channels: Record<MessagingChannel, EffectiveChannel>
}

/**
 * The card's settings of a block. An absent ceiling is `fixed_channels_only`;
 * a present value that is not a mode is `manual`. Each channel's listed
 * people are a set of exact strings (sorted, without duplicates).
 */
export function cardSettingsOf(block: Record<string, unknown> | undefined): CardSettings {
  const effective = effectiveApproval(block)
  return {
    highestMode: effective.modeCeilingSet ? effective.modeCeiling : 'fixed_channels_only',
    policy: effective.policy,
    channels: effective.channels,
  }
}

/**
 * Paths of the owned settings that differ, on effective values. The strings
 * are the ones `unstoredLeaves` (hostApprovalSave.ts) uses.
 */
export function cardSettingDifferences(a: CardSettings, b: CardSettings): string[] {
  const paths: string[] = []
  if (a.highestMode !== b.highestMode) paths.push('modeCeiling')
  if (JSON.stringify(a.policy) !== JSON.stringify(b.policy)) paths.push('defaultPolicy')
  for (const type of Object.keys(a.channels) as MessagingChannel[]) {
    for (const field of ['allowModeChange', 'approvers', 'enabled'] as const) {
      if (JSON.stringify(a.channels[type][field]) !== JSON.stringify(b.channels[type][field])) {
        paths.push(`channels.${type}.${field}`)
      }
    }
  }
  return paths
}

export function modeRank(mode: ApprovalMode): 0 | 1 | 2 {
  return mode === 'allow_all' ? 2 : mode === 'auto' ? 1 : 0
}

/**
 * The mode a session on `channel` can reach: the lower of the channel's
 * ceiling and its cap. Desktop (`rpc`) has no cap. A messaging channel is
 * capped at manual when its switch is off; otherwise by the policy: `open`
 * allows allow_all, `cli_only` and an unknown policy cap at manual, and
 * `designated_approvers` allows allow_all only when the channel is enabled
 * and lists `owner`. `owner` undefined or '' is anyone not listed. Pinned to every
 * row of mcp-host's mcp-host-approval-reach.json by the reach test.
 */
export function reachableMode(
  block: Record<string, unknown>,
  channel: SessionChannelType,
  owner: string | undefined
): ApprovalMode {
  const effective = effectiveApproval(block)
  const ceiling = effective.ceilings[channel]
  let cap: ApprovalMode = 'allow_all'
  if (channel !== 'rpc') {
    const settings = effective.channels[channel]
    if (!settings.allowModeChange) {
      cap = 'manual'
    } else if (effective.policy === 'open') {
      cap = 'allow_all'
    } else if (effective.policy === 'designated_approvers') {
      // An empty owner never runs above Manual (as mcp-host's readChannelCap).
      cap =
        settings.enabled &&
        owner !== undefined &&
        owner !== '' &&
        settings.approvers.includes(owner)
          ? 'allow_all'
          : 'manual'
    } else {
      cap = 'manual'
    }
  }
  return modeRank(ceiling) <= modeRank(cap) ? ceiling : cap
}

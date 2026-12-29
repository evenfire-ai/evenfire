import {
  type ApprovalMode,
  type MessagingChannel,
  type SessionChannelType,
  cardSettingsOf,
  effectiveApproval,
  reachableMode,
} from '@lib/approvalEffective'
import {
  MODE_LABELS,
  RESULT_CEILING_MANUAL,
  RESULT_CEILING_MANUAL_FIXED_CHANNELS,
  RESULT_LISTED_BLOCKED,
  RESULT_NONE_LISTED,
  RESULT_POLICY_NOBODY,
  RESULT_POLICY_UNKNOWN,
  RESULT_SWITCH_OFF,
  resultClusterDefaultText,
  resultDesktopText,
  resultEmailClusterDefaultText,
  resultEmailListedText,
  resultEmailText,
  resultEveryoneText,
  resultListedText,
} from './constants'

/** One line per chat type, in the order the card shows them. */
export const RESULT_CHANNELS: readonly SessionChannelType[] = [
  'rpc',
  'telegram',
  'slack',
  'teams',
  'email',
]

/** The reasons of spec section 6.2, in the order the first that applies is shown. */
export type ResultReason =
  | 'ceiling_manual'
  | 'switch_off'
  | 'policy_nobody'
  | 'policy_unknown'
  | 'listed_blocked'
  | 'none_listed'

export type ResultLine = {
  channel: SessionChannelType
  reason: ResultReason | null
  /** Mode for anyone not listed; null = depends on the cluster default. */
  anyone: ApprovalMode | null
  /** Mode for a listed person; equals `anyone` outside "Only listed people". */
  listed: ApprovalMode | null
  text: string
}

const REASON_TEXT: Record<Exclude<ResultReason, 'ceiling_manual'>, string> = {
  switch_off: RESULT_SWITCH_OFF,
  policy_nobody: RESULT_POLICY_NOBODY,
  policy_unknown: RESULT_POLICY_UNKNOWN,
  listed_blocked: RESULT_LISTED_BLOCKED,
  none_listed: RESULT_NONE_LISTED,
}

/**
 * The Result line of one chat type. Every mode in it comes from
 * `reachableMode`; this function only picks the reason and the wording.
 * `policyFromClusterDefault` is an agent with no approval settings: the
 * policy is the cluster default's, which the page cannot show, so only the
 * first two reasons apply and the modes depend on it.
 */
export function resultLineOf(
  block: Record<string, unknown>,
  channel: SessionChannelType,
  options?: { policyFromClusterDefault?: boolean }
): ResultLine {
  const effective = effectiveApproval(block)
  const ceiling = effective.ceilings[channel]
  const fromClusterDefault = options?.policyFromClusterDefault === true
  const isEmail = channel === 'email'

  if (ceiling === 'manual') {
    const fixedChoice = cardSettingsOf(block).highestMode === 'fixed_channels_only'
    return line(
      channel,
      'ceiling_manual',
      block,
      fixedChoice ? RESULT_CEILING_MANUAL_FIXED_CHANNELS : RESULT_CEILING_MANUAL
    )
  }
  if (channel === 'rpc') {
    return line(channel, null, block, resultDesktopText(MODE_LABELS[ceiling]))
  }

  const settings = effective.channels[channel as MessagingChannel]
  const listedPeople = settings.approvers.filter(id => id !== '')
  let reason: ResultReason | null = null
  if (!settings.allowModeChange) {
    reason = 'switch_off'
  } else if (!fromClusterDefault) {
    if (effective.policy === 'cli_only') reason = 'policy_nobody'
    else if (typeof effective.policy === 'object') reason = 'policy_unknown'
    else if (effective.policy === 'designated_approvers') {
      if (!settings.enabled) reason = 'listed_blocked'
      else if (listedPeople.length === 0) reason = 'none_listed'
    }
  }
  if (reason !== null) return line(channel, reason, block, REASON_TEXT[reason])

  if (fromClusterDefault) {
    const mode = MODE_LABELS[ceiling]
    return {
      channel,
      reason: null,
      anyone: null,
      listed: null,
      text: isEmail ? resultEmailClusterDefaultText(mode) : resultClusterDefaultText(mode),
    }
  }

  const anyone = reachableMode(block, channel, undefined)
  if (effective.policy === 'designated_approvers') {
    const listed = reachableMode(block, channel, listedPeople[0])
    const mode = MODE_LABELS[listed]
    return {
      channel,
      reason: null,
      anyone,
      listed,
      text: isEmail
        ? resultEmailListedText(mode, listedPeople.length)
        : resultListedText(mode, listedPeople.length),
    }
  }
  const mode = MODE_LABELS[anyone]
  return {
    channel,
    reason: null,
    anyone,
    listed: anyone,
    text: isEmail ? resultEmailText(mode) : resultEveryoneText(mode),
  }
}

/** A line whose reason (or Desktop) fixes the text; the modes still come from `reachableMode`. */
function line(
  channel: SessionChannelType,
  reason: ResultReason | null,
  block: Record<string, unknown>,
  text: string
): ResultLine {
  const anyone = reachableMode(block, channel, undefined)
  return { channel, reason, anyone, listed: anyone, text }
}

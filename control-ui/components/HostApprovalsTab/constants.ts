import {
  BLOCK_CREATED_SAVE_AGAIN_TEXT,
  CLUSTER_DEFAULT_TEXT,
  FIRST_SAVE_POLICY_OPTIONS,
  RECONFIRM_NOT_SENT_MESSAGE,
  SAVE_REFUSED_TEXT,
} from '@components/HostApprovalSection/constants'
import type { ApprovalCeiling, FirstSavePolicy } from '@components/HostApprovalSection/types'
import type {
  EffectiveApproval,
  HighestMode,
  MessagingChannel,
  SessionChannelType,
} from '@lib/approvalEffective'
import {
  APPROVAL_CREATED_ELSEWHERE_MESSAGE,
  type CardPolicyChoice,
  IN_FLIGHT_RAISE_MESSAGE,
  type OffSwitchOutcome,
  RAISE_GUARD_TOAST,
  SWITCH_RAN_TOAST,
  type SettingsSaveOutcome,
  TOOLS_CHANGED_MESSAGE,
  type ToolsSaveOutcome,
  approvalWarningSentences,
  fieldsUnsupportedMessage,
  notStoredMessage,
  offSwitchCommandOf,
} from '@lib/hostApprovalSave'
import type { ContinuationToast, FailedOffSwitch, ModesCardSettleInfo } from './types'

/** Shown while the agent has no `spec.approval` of its own. */
export const INHERITING_BANNER_TEXT =
  'This agent has no approval settings of its own. It uses the cluster default, which this page cannot show. Your first save here replaces it for this agent.'

/** What the manifest banner says of the values when only the manifest's existence is known (server-side apply). */
export const MANIFEST_VALUES_NOT_SHOWN = 'set by a manifest (values not shown)'

/** The longest values text the manifest banner shows; a larger block ends in an ellipsis. */
export const MANIFEST_VALUES_CAP = 200

/**
 * The manifest banner. `values` is the manifest's approval values as text
 * (see `manifestValuesText`), or null when the manifest left none to read
 * (server-side apply): that sentence says the values are not shown.
 */
export function manifestBannerText(values: string | null): string {
  if (values === null) {
    return `A deployment manifest also sets these settings. The next deploy puts them back; they are ${MANIFEST_VALUES_NOT_SHOWN}. Change the manifest too.`
  }
  return `A deployment manifest also sets these settings. The next deploy puts back: ${values}. Change the manifest too.`
}

/** The status the tab shows while it loads an agent with nothing to show yet. */
export const LOADING_LABEL = 'Loading approval settings'

/** The tab's banner for its newest load's failure, followed by Retry. */
export function loadErrorText(message: string): string {
  return `Could not load the approval settings: ${message}`
}

/** A load whose answer holds no Host of the agent asked for: shown like a failed load. */
export const NOT_THIS_AGENT_MESSAGE = "the answer did not hold this agent's settings."

// ── Modes and channels ─────────────────────────────────────────────────────

/** The card that shows and edits the approval settings (spec section 6.2). */
export const MODES_CARD_TITLE = 'Modes and channels'
export const EDIT_LABEL = 'Edit'
export const HIGHEST_MODE_LABEL = 'Highest mode'

export const MODE_LABELS: Readonly<Record<ApprovalCeiling, string>> = {
  manual: 'Manual',
  auto: 'Auto',
  allow_all: 'Allow all',
}

/**
 * The highest mode of an agent that stores no `modeCeiling` (or no approval
 * settings): mcp-host reads the ceiling per channel, Allow all for Telegram,
 * Slack and Teams and Manual for Desktop and email.
 */
export const FIXED_CHANNELS_ONLY_LABEL = 'Allow all in Telegram, Slack and Teams only'

/** The first note under `FIXED_CHANNELS_ONLY_LABEL` in the read view. */
export const FIXED_CHANNELS_ONLY_NOTE =
  "Up to each channel's cap. Desktop and email stay at Manual."

/**
 * What Allow all lets run in a Telegram, Slack or Teams session, where there
 * is no approval step.
 */
export const FIXED_CHANNEL_ALLOW_ALL_DESCRIPTION =
  "Telegram, Slack and Teams: gated calls run with no card, including tools set to Required. There is no approval step, so a guardrail 'ask' rule and creating or enabling a schedule on a stateless agent are refused."

/** Auto's full description, in the card's read view. */
export const AUTO_DESCRIPTION =
  'Read-only shell runs after a model check. http_request runs with no card; unless your platform team set an HTTP allowlist, it can reach any public address. git_read runs with no card when it returns only names and metadata.'

/**
 * Allow all's full description, in the card's read view. Telegram, Slack and
 * Teams have no approval step at Allow all; Desktop and email keep the cards
 * of cron_manage and guardrail 'ask' rules.
 */
export const ALLOW_ALL_DESCRIPTION =
  "Gated calls run with no card, including tools set to Required. In Desktop and email, cron_manage asks whenever Manual would and guardrail 'ask' rules still ask. Telegram, Slack and Teams have no approval step, so there a guardrail 'ask' rule and creating or enabling a schedule on a stateless agent are refused. For single-user agents."

/**
 * Manual's description. `skip` is the Skip list; the tools that never ask
 * follow it in a list, from the same mcp-host producer fixture as the off
 * switch's message.
 */
export function manualDescription(skip: string): string {
  return `Gated tool calls ask, except tools set to Skip (${skip}), tools that never ask (listed below), and approvals chats already gave.`
}

/** The Skip list of an agent with approval settings and no Skip override. */
export const NO_SKIP_TEXT = 'none'

/**
 * The Skip list of an agent with no approval settings of its own: mcp-host
 * then reads the tools from the cluster default. Manual's "Details" in the
 * edit view shows it.
 */
export const CLUSTER_DEFAULT_SKIP_TEXT = 'any the cluster default sets to Skip, not shown here'

export function neverAskSummary(count: number): string {
  return `Tools that never ask (${count})`
}

/** The shell judge row; shown only in Auto and Allow all. */
export const JUDGE_LABEL = 'Shell judge'
export const JUDGE_NOTE = 'Which model judges shell commands in Auto.'
/** The judge row's model when `shellClassifierModel` is absent. */
export const JUDGE_DEFAULT_MODEL = 'default'

/** The channel order of the tab's layout. */
export const CHANNEL_ORDER = ['telegram', 'slack', 'teams', 'email'] as const

export const CHANNEL_LABELS: Readonly<Record<(typeof CHANNEL_ORDER)[number], string>> = {
  telegram: 'Telegram',
  slack: 'Slack',
  teams: 'Teams',
  email: 'Email',
}

/** Each Result line's chat type: Desktop is every session over the RPC channel. */
export const RESULT_CHANNEL_LABELS: Readonly<Record<SessionChannelType, string>> = {
  rpc: 'Desktop',
  ...CHANNEL_LABELS,
}

/**
 * The card's settings are the agent's approval settings for each channel
 * type, not the channels connected to it: a type with no entry still takes
 * its default, as mcp-host reads it.
 */
export const CHANNEL_SETTINGS_NOTE =
  'Settings for each channel type, whether or not this agent has that channel connected.'

// ── Who can run above Manual from a channel ──────────────────────────────

/**
 * The policy, and under `designated_approvers` each channel's `approvers`
 * and `enabled`, decide whose channel sessions may run above Manual: a
 * Telegram, Slack or Teams session at Allow all, or an email session that
 * stored a higher mode (mcp-host approverPolicy.ts). mcp-host reads
 * `approvers` and `enabled` under no other policy.
 */
export const WHO_CAN_RAISE_LABEL = 'Who can run above Manual from a channel'
export const DESIGNATED_APPROVERS_LABEL = 'Only listed people'
/** A channel's `enabled: false` under `designated_approvers`: its listed people run at Manual too. */
export const BLOCKED_FOR_LISTED_TEXT = 'Blocked for listed people'
/** A listed email address is matched on the From address. */
export const EMAIL_APPROVER_NOTE = 'Anyone who can send mail as this address counts.'

/** The Result section of the card: one line per chat type. */
export const RESULT_LABEL = 'Result'

/**
 * The line under a channel's Result line, in the read view, under "Only
 * listed people": the people listed for that channel type, and for email who
 * counts as one of them.
 */
export function listedPeopleNote(people: readonly string[], email: boolean): string {
  const listed = `Listed: ${people.join(', ')}`
  return email ? `${listed}. ${EMAIL_APPROVER_NOTE}` : listed
}

function firstSavePolicyLabel(value: FirstSavePolicy): string {
  // Both policies have an option. Were one dropped, the raw value shows: a
  // wrong label never stands in for it.
  return FIRST_SAVE_POLICY_OPTIONS.find(option => option.value === value)?.label ?? value
}

/**
 * The policy as an admin reads it, with the first-save dialog's labels. An
 * unknown value runs every channel session at Manual in mcp-host, as
 * `cli_only` does (lib/approvalEffective).
 */
export function policyText(policy: EffectiveApproval['policy']): string {
  if (typeof policy === 'object') {
    return `Unknown policy "${policy.unknown}": nobody (Desktop only)`
  }
  if (policy === 'designated_approvers') return DESIGNATED_APPROVERS_LABEL
  return firstSavePolicyLabel(policy === 'open' ? 'channel_users' : 'cli_only')
}

// ── Modes and channels: the edit view ──────────────────────────────────────

/**
 * Each highest mode's one line in the edit view (spec section 6.2). For the
 * first three, "Details" discloses the full description the read view shows.
 */
export const HIGHEST_MODE_LINES: Readonly<Record<HighestMode, string>> = {
  manual: 'Gated tool calls ask, with exceptions.',
  auto: 'Read-only shell runs after a model check.',
  allow_all: 'Gated calls run with no card, including tools set to Required.',
  fixed_channels_only: 'Desktop and email stay at Manual.',
}

/** The highest-mode radios, in the order the edit view shows them. */
export const HIGHEST_MODE_CHOICES: ReadonlyArray<{ value: HighestMode; label: string }> = [
  { value: 'manual', label: MODE_LABELS.manual },
  { value: 'auto', label: MODE_LABELS.auto },
  { value: 'allow_all', label: MODE_LABELS.allow_all },
  { value: 'fixed_channels_only', label: FIXED_CHANNELS_ONLY_LABEL },
]

export const DETAILS_LABEL = 'Details'

/**
 * The policy radios (spec section 6.2): each writes `defaultPolicy`, and the
 * line under each says who runs above Manual from a channel under it.
 */
export const POLICY_CHOICES: ReadonlyArray<{
  value: CardPolicyChoice
  label: string
  description: string
}> = [
  {
    value: 'channel_users',
    label: firstSavePolicyLabel('channel_users'),
    description: "No limit by person. Each channel's switch decides.",
  },
  {
    value: 'designated_approvers',
    label: DESIGNATED_APPROVERS_LABEL,
    description:
      "Sessions of the people listed for a channel type may run above Manual where that channel allows it. Everyone else's sessions there run at Manual.",
  },
  {
    value: 'cli_only',
    label: firstSavePolicyLabel('cli_only'),
    description:
      'Every Telegram, Slack, Teams and email chat runs at Manual. Tool approval cards there tell people to approve through the CLI, and workflow cards through the configured approval channel.',
  },
]

/** The policy group on an agent with no approval settings of its own, where no radio is checked. */
export const INHERITED_POLICY_TEXT = `${CLUSTER_DEFAULT_TEXT} Choose one to save.`

/** The policy group for a stored policy that is none of the three, where no radio is checked. */
export function unknownPolicyChoiceText(value: string): string {
  return `${policyText({ unknown: value })}. Choose a policy to save.`
}

/** The channel table's column headers. */
export const CHANNEL_COLUMN_LABEL = 'Channel'
export const MAY_RUN_ABOVE_MANUAL_LABEL = 'May run above Manual'
/** Shown only while "Only listed people" is chosen. */
export const LISTED_PEOPLE_LABEL = 'Listed people'

/** The hint under each channel's "Listed people" text area. */
export const LISTED_PEOPLE_HINTS: Readonly<Record<MessagingChannel, string>> = {
  telegram: 'One Telegram user ID per line.',
  slack: 'One Slack member ID per line.',
  teams: 'One Teams user ID per line, as the bot receives it.',
  email: `One address per line, exactly as the From header has it. Capital letters count. ${EMAIL_APPROVER_NOTE}`,
}

/** Under the channel table: what each channel's switch does. */
export const CHANNEL_SWITCH_NOTE =
  'Telegram, Slack, Teams: on runs chats at the highest mode, for the people the policy allows; off keeps them at Manual. Email: on lets a sender raise their own chat by sending "approval-mode auto" or "approval-mode allow-all", up to the highest mode.'

export const HOW_TO_FIND_IDS_LABEL = 'How to find these IDs'

/**
 * A channel whose stored `enabled` is false, under "Only listed people": no
 * control sets `enabled` (decision 18); "Unblock" removes it from the draft.
 */
export const BLOCKED_ROW_TEXT = `${BLOCKED_FOR_LISTED_TEXT}. Set outside this page: the people listed here stay at Manual.`
export const UNBLOCK_LABEL = 'Unblock'
export const UNBLOCKED_TEXT = 'Unblocked. Save to apply.'

export const CANCEL_LABEL = 'Cancel'
export const SAVE_LABEL = 'Save'

// ── Modes and channels: the dialog and the save ────────────────────────────

/**
 * The card's confirmation dialog (spec section 6.6, "Card changes"). It takes
 * the per-tool dialog's title and buttons; this is its own description.
 */
export const CARD_LOOSENING_DESCRIPTION =
  'This save lets these chats run at a higher mode. Check each line before you save.'

/**
 * The description of a first save's dialog when no row qualifies (spec
 * section 6.6, "First save on an inheriting Host"): the highest mode is
 * Manual, or the policy is "Nobody (Desktop only)" and Desktop does not rise.
 */
export const CARD_FIRST_SAVE_DESCRIPTION =
  'This save gives this agent its own approval settings, in place of the cluster default.'

/** The dialog table's columns after `CHANNEL_COLUMN_LABEL`; each cell is a Result line. */
export const NOW_COLUMN_LABEL = 'Now'
export const AFTER_SAVE_COLUMN_LABEL = 'After save'

/**
 * A first save's "Now" for Telegram, Slack and Teams: it depends on the
 * cluster default's policy, which the page cannot read.
 */
export const CLUSTER_DEFAULT_NOW_TEXT = 'Depends on the cluster default (not shown here)'

/**
 * Under a dialog row whose listed people gained entries: the new IDs, so a
 * swap of one person for another, which leaves the line unchanged, still shows.
 */
export function addedPeopleText(people: readonly string[]): string {
  return `Added: ${people.join(', ')}`
}

/**
 * When the Desktop or the email row rises: a session keeps the mode it chose
 * across changes of settings, so earlier raises return at once.
 */
export function earlierRaisesNote(mode: string): string {
  return `Chats that chose a higher mode earlier go back to it at once, up to ${mode}.`
}

/** When the email row rises under "Only listed people". */
export const EMAIL_LISTED_RAISE_NOTE = 'Anyone who can send mail as a listed address counts.'
/** When the email row rises under "Everyone". */
export const EMAIL_EVERYONE_RAISE_NOTE =
  'Anyone who can send mail as an address this agent accepts can raise their own chat.'

/** Every first save's dialog: the cluster default it replaces cannot be read. */
export const CLUSTER_DEFAULT_REPLACED_NOTE =
  'This replaces the cluster default for this agent. The cluster rules may have been stricter than the values shown. Per-tool overrides the cluster default set no longer apply, so a tool it set to Required may now run without a card.'

/** The success toast of a card save in the tab that ran it (spec section 6.9 step 10). */
export const MODES_SAVED_TOAST = 'Modes and channels saved.'

/**
 * Spec section 6.9 step 4, for `{ kind: 'conflict' }`: the card already holds
 * the latest values as `stored`, so Cancel shows them with no reload.
 */
export const CARD_CONFLICT_MESSAGE =
  'These settings were changed elsewhere since you opened them. Nothing was saved. Press Cancel to see the latest; your draft stays here until you do.'

/** Spec section 6.9 step 10: a saved change lowers a channel's outcome to Manual. */
export const LOWERED_TO_MANUAL_SENTENCE = 'Approvals that chats already gave apply again at Manual.'
/** Spec section 6.9 step 10: Telegram, Slack or Teams leave Allow all. */
export const LEFT_ALLOW_ALL_SENTENCE =
  'In Telegram, Slack and Teams, calls that Allow all refused now ask in the chat.'

/** The lead of a 422 shown field by field (spec section 6.9 step 11): the per-tool section's own. */
export { SAVE_REFUSED_TEXT }

/** One field of a refused save: `field: message`, or the message alone without a field. */
export function refusedFieldText({ field, message }: { field: string; message: string }): string {
  return field ? `${field}: ${message}` : message
}

/** A `not_stored` setting's stored value as the message names it; an absent ceiling is "not set". */
function storedNowValue(value: unknown): string {
  if (value === null || value === undefined) return 'not set'
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/** Spec section 6.9 step 9: what is live for each setting the cluster did not store. */
export function storedNowText(fields: readonly string[], live: Record<string, unknown>): string {
  return `Stored now: ${fields.map(field => `${field}: ${storedNowValue(live[field])}`).join('; ')}`
}

/**
 * The tab's load banner offers it after a failed load; the card's error
 * banner offers it after an `error`, while its edit session is open.
 */
export const RETRY_LABEL = 'Retry'

// ── Set to Manual now ──────────────────────────────────────────────────────

export const SET_MANUAL_LABEL = 'Set to Manual now'
/** The switch's text in every tab of the agent while a run goes on. */
export const SETTING_MANUAL_LABEL = 'Setting Manual…'

/** The static line under the switch. */
export const APPROVALS_OFF_NOTE =
  'Has no effect if your platform team turned approvals off for the cluster.'
export const HOW_TO_CHANGE_LABEL = 'How approvals work'

/**
 * The approvals how-to, which keeps these anchors. The
 * link is on `main`, as `TEAMS_SETUP_GUIDE_URL` is (app/constants/teams.ts).
 */
const APPROVALS_HOW_TO_URL =
  'https://github.com/evenfire-ai/evenfire/blob/main/docs/how-to/configure-approvals.md'
/** "How approvals work": the how-to's Approval modes section, which sets each of them on the Host. */
export const HOW_TO_CHANGE_URL = `${APPROVALS_HOW_TO_URL}#approval-modes`
/** The how-to's kill-switch section, which says what the switch does not stop. */
export const KILL_SWITCH_HOW_TO_URL = `${APPROVALS_HOW_TO_URL}#kill-switch`
/** "How to find these IDs", beside the card's listed people: the how-to's section on the policy. */
export const HOW_TO_FIND_IDS_URL = `${APPROVALS_HOW_TO_URL}#approver-policy`

/** The per-tool section's anchor, which the switch's message links to. */
export const PER_TOOL_SECTION_ID = 'approval-per-tool-overrides'

// The switch's success message, in the order it reads. The tab puts the
// lists between these parts and links two of them.
export const MANUAL_SAVED_TEXT = 'Manual is saved.'
/** Only for "Already Manual": no attempt of the run may have written. */
export const ALREADY_MANUAL_TEXT = 'It was already Manual.'
export const APPLIED_AT_NEXT_CALL_TEXT = 'Running chats apply it at their next tool call.'
export const STILL_RUNNING_TEXT = 'Still running without a card'
export const SKIP_TOOLS_TEXT = 'tools set to Skip'
/**
 * The success message's never-ask list is "listed below", in the read view's
 * disclosure, as for the Manual row: about 50 tools, each with its
 * conditions, do not read well inline.
 */
export const NEVER_ASK_LISTED_BELOW_TEXT = 'tools that never ask (listed below)'
export const CHATS_ALREADY_GAVE_TEXT =
  "approvals chats already gave: 'Always allow' for every tool except shell, in every chat; 'Always allow' for shell and approvals for the rest of a task on shell_exec, http_request and git_read, in chats that were already in Manual (a shell approval also covers git_read); cron_manage approvals, in every chat; and scheduled tasks (on stateless agents they still ask before creating or enabling another schedule)."
export const NO_EFFECT_WHEN_OFF_TEXT =
  'This has no effect if your platform team turned approvals off for the cluster.'

/**
 * Spec §6.3 B1: what the switch's success message adds after "Running chats
 * apply it at their next tool call." when its own write created the agent's
 * approval block (`created`). Step 7's text from "Still running without a
 * card" follows it.
 */
export const CREATED_BLOCK_TEXT =
  'This agent now has its own approval settings, which replace the cluster default: per-tool overrides the cluster default set no longer apply, so a tool it set to Required may now run without a card, and "Who can run above Manual from a channel" is now "Everyone". Review both before you raise the highest mode again.'

/**
 * Spec §6.3 B1: what the switch's older-CRD failure adds after B0's older-CRD
 * message (`fallback: null`), in place of a command. That save sends no field
 * the older CRD lacks.
 */
export const OLDER_CRD_HINT_TEXT =
  'Until then, choosing "Nobody (Desktop only)" in Modes and channels puts every chat at Manual.'

/** `text` ending its own sentence: a full stop is added only when it has none. */
function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`
}

/** A failed switch that sent nothing that may have stored Manual. */
const MANUAL_NOT_SAVED_TEXT = 'Manual was not saved.'
/**
 * A failed switch that may have stored Manual: after a PUT whose answer was
 * lost, timed out, a server error or a 2xx with no Host, or a run that threw,
 * whose progress the tab cannot know. The message does not say Manual was not
 * saved, and asks for a reload, which shows the stored ceiling.
 */
const MANUAL_MAY_HAVE_SAVED_TEXT = 'Manual may have been saved. Reload to check.'

/**
 * The hint after an older-CRD failure, which is the only failure with no
 * command (`fallback: null`, spec §6.3 B0 and B1).
 */
function olderCrdHint(outcome: FailedOffSwitch): string[] {
  return outcome.fallback === null ? [OLDER_CRD_HINT_TEXT] : []
}

/**
 * A run that waited for a raise of this page until its budget ended (spec
 * §6.3 B1, D5w). Its message is the whole failure text: "Manual was not
 * saved." would contradict the ceiling its read found Manual.
 */
function isInFlightRaise(outcome: FailedOffSwitch): boolean {
  return outcome.message === IN_FLIGHT_RAISE_MESSAGE
}

/**
 * A failed switch with its last error, in the tab that ran it, and the
 * older-CRD hint after that failure. After a wait for a raise of this page
 * that outlasted the budget, the message alone. It names no agent: only a
 * continuation does.
 */
export function offSwitchFailedText(outcome: FailedOffSwitch): string {
  if (isInFlightRaise(outcome)) return outcome.message
  const lead = outcome.mayHaveSaved ? MANUAL_MAY_HAVE_SAVED_TEXT : MANUAL_NOT_SAVED_TEXT
  return [lead, asSentence(outcome.message), ...olderCrdHint(outcome)].join(' ')
}

/** What comes before a kubectl command that sets Manual: the how-to's, or the merge patch. */
export const OFF_SWITCH_FALLBACK_INTRO = 'To set Manual by hand, run:'

/**
 * Spec §6.3 B1: the line under the merge patch that adds the block. `kubectl
 * patch` has no strict validation of its own, so on a Host CRD that lacks
 * modeCeiling the command can store the empty block control-api refuses.
 */
export const MERGE_PATCH_CAVEAT =
  'This command needs a Host CRD that declares modeCeiling. On an older CRD it can leave empty approval settings, which replace the cluster default. Apply the current CRDs first.'

/**
 * Spec §6.3 B1 ("Empty settings remain"): what comes before the command that
 * removes an empty block the switch may have left behind.
 */
export const REMOVE_BLOCK_INTRO =
  'To remove the empty approval settings and go back to the cluster default, run:'

/** Spec §6.3 B1: the line under the command that removes an empty block. */
export const REMOVE_BLOCK_RELOAD_LINE =
  'Reload this page first: if the agent shows no approval settings of its own, there is nothing to remove.'

/**
 * A failed switch's command with the intro before it and the line under it,
 * by what the command does (spec §6.3 B1). The tab and the root toast show
 * each command this way, so "To set Manual by hand, run:" never precedes the
 * command that removes an empty block.
 */
export function offSwitchCommandLines(command: string): { intro: string; line: string | null } {
  switch (offSwitchCommandOf(command)) {
    case 'remove_block':
      return { intro: REMOVE_BLOCK_INTRO, line: REMOVE_BLOCK_RELOAD_LINE }
    case 'create_block':
      return { intro: OFF_SWITCH_FALLBACK_INTRO, line: MERGE_PATCH_CAVEAT }
    case 'add_ceiling':
      return { intro: OFF_SWITCH_FALLBACK_INTRO, line: null }
  }
}

/** A failed switch's command in a toast: its intro, the command, and its line. */
function offSwitchCommandParts(command: string): string[] {
  const { intro, line } = offSwitchCommandLines(command)
  return [intro, command, ...(line === null ? [] : [line])]
}

// ── Toasts ─────────────────────────────────────────────────────────────────

/**
 * The success toast of a save in the tab that ran it. It names no agent: the
 * tab shows it. Only a continuation's toast names the agent, so a save that
 * reports in the tab after the tab is gone cannot pass for a continuation.
 */
export const TOOLS_SAVED_TOAST = 'Per-tool overrides saved.'

/**
 * How long a per-tool continuation's warning or error, and a failed switch's
 * toast in the tab that ran it, stay: longer than Toast's default success, to be read. A
 * switch's failure continuation stays longer still (below).
 */
export const CONTINUATION_PROBLEM_DURATION_MS = 8000

/**
 * How long the root toast of a switch that failed after its tab was left
 * stays. It carries the kubectl fallback, which no tab shows
 * then, so it stays long enough to copy; Toast has no persistent mode. The
 * older-CRD failure, which has no command, stays as long.
 */
export const SWITCH_FAILURE_CONTINUATION_DURATION_MS = 30_000

/**
 * How long the root toast of a switch that saved Manual, or found it, after
 * its tab was left stays. It carries the success message's caveat on what
 * still runs without a card and, on an agent a manifest sets, the manifest
 * warning, which Toast's 3.5 s default leaves no time to read.
 */
export const SWITCH_SUCCESS_CONTINUATION_DURATION_MS = 15_000

function problem(message: string, tone: 'warning' | 'error' = 'error'): ContinuationToast {
  return { message, options: { tone, durationMs: CONTINUATION_PROBLEM_DURATION_MS } }
}

/**
 * Why a save that stopped wrote nothing, as the section words it. A block
 * that a write of this tab created for the save's agent while the save ran is
 * step 3's own case (`createdHere`, spec section 6.9 step 3; B1 Ruling 45).
 */
function stopReason(
  outcome: Extract<
    ToolsSaveOutcome,
    { kind: 'conflict' | 'created_elsewhere' | 'unsupported' | 'refused' | 'error' | 'gave_up' }
  >,
  createdHere: boolean
): string {
  switch (outcome.kind) {
    case 'conflict':
      return TOOLS_CHANGED_MESSAGE
    case 'created_elsewhere':
      return createdHere ? BLOCK_CREATED_SAVE_AGAIN_TEXT : APPROVAL_CREATED_ELSEWHERE_MESSAGE
    case 'unsupported':
      return fieldsUnsupportedMessage(outcome.fields)
    case 'refused':
      return `${SAVE_REFUSED_TEXT} ${outcome.errors
        .map(({ field, message }) => (field ? `${field}: ${message}` : message))
        .join('; ')}`
    case 'error':
    case 'gave_up':
      return outcome.message
  }
}

/**
 * The root toast for a save whose tab unmounted or now shows another agent:
 * every outcome, named after the agent. A save whose answer carried approval
 * warnings adds step 10's sentence for each (spec §6.9, §7 L6), as a warning
 * that stays as long as a continuation's problem; no section shows them then.
 * A stop at the inheritance check after a block-creating write of this tab
 * for that agent since Save (`createdHere`, as the section decided it) gives
 * step 3's own text, `BLOCK_CREATED_SAVE_AGAIN_TEXT` (B1 Ruling 45).
 */
export function continuationToast(
  host: string,
  outcome: ToolsSaveOutcome,
  { createdHere }: { createdHere: boolean }
): ContinuationToast {
  switch (outcome.kind) {
    case 'saved': {
      const saved = `Per-tool overrides saved for agent ${host}.`
      // An outcome without `approvalWarnings` is a save whose answer carried none.
      const sentences = approvalWarningSentences(outcome.approvalWarnings ?? [])
      if (sentences.length > 0) return problem([saved, ...sentences].join(' '), 'warning')
      return { message: saved, options: { tone: 'success' } }
    }
    case 'maybe':
      return problem(`Per-tool overrides for agent ${host}: ${outcome.message}`, 'warning')
    case 'reconfirm':
      return problem(`Per-tool overrides for agent ${host}: ${RECONFIRM_NOT_SENT_MESSAGE}`)
    case 'not_stored':
      return problem(`Per-tool overrides for agent ${host}: ${notStoredMessage(outcome.fields)}`)
    default:
      return problem(
        `Per-tool overrides for agent ${host} were not saved. ${stopReason(outcome, createdHere)}`
      )
  }
}

/**
 * Why a card save that stopped wrote nothing, in a root toast: the card's own
 * words, except where they point at the card on screen. A conflict says what
 * PR A's continuation says, since no Cancel shows the latest then. A block
 * that a write of this tab created while the save ran is step 3's own case
 * (`createdHere`, B1 Ruling 40).
 */
function cardStopReason(
  outcome: Extract<
    SettingsSaveOutcome,
    {
      kind: 'conflict' | 'created_elsewhere' | 'unsupported' | 'refused' | 'error' | 'gave_up'
    }
  >,
  createdHere: boolean
): string {
  switch (outcome.kind) {
    case 'conflict':
      return TOOLS_CHANGED_MESSAGE
    case 'created_elsewhere':
      return createdHere ? BLOCK_CREATED_SAVE_AGAIN_TEXT : APPROVAL_CREATED_ELSEWHERE_MESSAGE
    case 'unsupported':
      return fieldsUnsupportedMessage(outcome.fields)
    case 'refused':
      return `${SAVE_REFUSED_TEXT} ${outcome.errors.map(refusedFieldText).join('; ')}`
    case 'error':
    case 'gave_up':
      return outcome.message
  }
}

/**
 * The root toast for a card save that no card on screen can show (spec
 * section 6.9, row B10): the tab unmounted or shows another agent, or the
 * card that ran it is gone. Every outcome is named after the agent.
 *
 * - A save carries `notice`, the sentences the card's notice would have
 *   shown: the approval warnings of its answer (§7 L6), the lowering
 *   sentences of step 10 and, on a manifest-managed agent, the manifest
 *   warning. With any, it is a warning that stays as long as a
 *   continuation's problem.
 * - The raise guard's stop (`generation_moved`) is `RAISE_GUARD_TOAST`
 *   (§6.9 step 6), since no dialog can ask again, and a save a switch run
 *   stopped (`switch_ran`) is `SWITCH_RAN_TOAST` (§6.3 B1): the shorter
 *   forms, after the third opening, as no draft and no result are on
 *   screen then (§11).
 * - A stop at the inheritance check whose block a write of this tab created
 *   while the save ran (`createdHere`) gives step 3's own text,
 *   `BLOCK_CREATED_SAVE_AGAIN_TEXT`, after the refusal opening (§6.9 step
 *   10; B1 Ruling 40).
 */
export function cardContinuationToast(
  host: string,
  outcome: SettingsSaveOutcome,
  { notice, createdHere }: Pick<ModesCardSettleInfo, 'notice' | 'createdHere'>
): ContinuationToast {
  switch (outcome.kind) {
    case 'saved': {
      const saved = `Modes and channels saved for agent ${host}.`
      if (notice.length > 0) return problem([saved, ...notice].join(' '), 'warning')
      return { message: saved, options: { tone: 'success' } }
    }
    case 'generation_moved':
      return problem(`Modes and channels for agent ${host}: ${RAISE_GUARD_TOAST}`)
    case 'switch_ran':
      return problem(`Modes and channels for agent ${host}: ${SWITCH_RAN_TOAST}`)
    case 'reconfirm':
      return problem(`Modes and channels for agent ${host}: ${RECONFIRM_NOT_SENT_MESSAGE}`)
    case 'maybe':
      return problem(`Modes and channels for agent ${host}: ${outcome.message}`, 'warning')
    case 'not_stored':
      return problem(
        `Modes and channels for agent ${host}: ${notStoredMessage(outcome.fields)} ${storedNowText(outcome.fields, outcome.live)}`
      )
    case 'conflict':
    case 'created_elsewhere':
    case 'unsupported':
    case 'refused':
    case 'error':
    case 'gave_up':
      return problem(
        `Modes and channels for agent ${host} were not saved. ${cardStopReason(outcome, createdHere)}`
      )
  }
}

/**
 * A failed switch always also goes to the root toast. In the tab that ran it,
 * which shows the failure itself, the toast names no agent.
 */
export function offSwitchFailedToast(outcome: FailedOffSwitch): ContinuationToast {
  return problem(offSwitchFailedText(outcome))
}

/**
 * The success message's caveat, short for a toast: what Manual still lets run
 * without a card, every kind the message lists, and where the agent's tools
 * are listed. A success never reads as "nothing runs unattended now".
 */
export const SWITCH_TOAST_STILL_RUNNING_TEXT = `${STILL_RUNNING_TEXT}: ${SKIP_TOOLS_TEXT}, tools that never ask, approvals chats already gave and scheduled tasks; the agent's Approvals tab lists the tools.`

/**
 * The root toast for a switch whose tab unmounted or now shows another
 * agent: every outcome, named after the agent. A success says
 * what still runs without a card, and adds the manifest warning
 * (`switchManifestWarning`) when a manifest sets the agent's settings, so it
 * stays longer than other successes (`SWITCH_SUCCESS_CONTINUATION_DURATION_MS`).
 * A success whose write created the agent's block adds `CREATED_BLOCK_TEXT`,
 * and one whose answer carried approval warnings adds the page's sentence for
 * each code, as the tab's result does (spec §6.3 B1, D11).
 * A failure carries the kubectl fallback when it has one, since no tab shows
 * it, with that command's own intro and line (`offSwitchCommandLines`, spec
 * §6.3 B1), and stays longer than other problems
 * (`SWITCH_FAILURE_CONTINUATION_DURATION_MS`). The older-CRD failure has none
 * (`fallback: null`): on that cluster the command stores nothing either. It
 * carries the older-CRD hint instead. The failure after a wait for a raise of
 * this page reads `For agent <host>: <IN_FLIGHT_RAISE_MESSAGE>`, then the
 * command, with no "Manual was not saved." lead (spec §6.3 B1, D5w).
 */
export function offSwitchContinuationToast(
  host: string,
  outcome: OffSwitchOutcome,
  manifestWarning: string | null
): ContinuationToast {
  const after = [SWITCH_TOAST_STILL_RUNNING_TEXT, ...(manifestWarning ? [manifestWarning] : [])]
  switch (outcome.kind) {
    case 'saved':
      return {
        message: [
          `Manual is saved for agent ${host}.`,
          APPLIED_AT_NEXT_CALL_TEXT,
          ...(outcome.created ? [CREATED_BLOCK_TEXT] : []),
          ...approvalWarningSentences(outcome.warnings),
          ...after,
        ].join(' '),
        options: { tone: 'success', durationMs: SWITCH_SUCCESS_CONTINUATION_DURATION_MS },
      }
    case 'already':
      return {
        message: [
          `Manual is saved for agent ${host}.`,
          ALREADY_MANUAL_TEXT,
          APPLIED_AT_NEXT_CALL_TEXT,
          ...after,
        ].join(' '),
        options: { tone: 'success', durationMs: SWITCH_SUCCESS_CONTINUATION_DURATION_MS },
      }
    case 'failed': {
      const command = outcome.fallback !== null ? offSwitchCommandParts(outcome.fallback) : []
      const options = {
        tone: 'error',
        durationMs: SWITCH_FAILURE_CONTINUATION_DURATION_MS,
      } as const
      if (isInFlightRaise(outcome)) {
        return { message: [`For agent ${host}:`, outcome.message, ...command].join(' '), options }
      }
      const lead = outcome.mayHaveSaved
        ? `Manual may have been saved for agent ${host}. Reload to check.`
        : `Manual was not saved for agent ${host}.`
      const sentences = [lead, asSentence(outcome.message), ...olderCrdHint(outcome)]
      return { message: [...sentences, ...command].join(' '), options }
    }
  }
}

/**
 * The Modes and channels card's Result lines (spec section 6.2, "Result").
 * Each line says which mode a chat type runs at and why; the first reason that
 * applies, in the order of `ResultReason`, is the one shown.
 */
export const RESULT_CEILING_MANUAL = 'Manual: the highest mode is Manual'
export const RESULT_CEILING_MANUAL_FIXED_CHANNELS =
  'Manual: the highest mode keeps Desktop and email at Manual'
export const RESULT_SWITCH_OFF = 'Manual: "May run above Manual" is off'
export const RESULT_POLICY_NOBODY = 'Manual: the policy is Nobody (Desktop only)'
export const RESULT_POLICY_UNKNOWN = 'Manual: the stored policy is unknown'
export const RESULT_LISTED_BLOCKED = 'Manual: listed people are blocked'
export const RESULT_NONE_LISTED = 'Manual: no one is listed'

/** Desktop: every session over the RPC channel. */
export const resultDesktopText = (mode: string): string =>
  `Each chat runs at the mode its user chose, up to ${mode}`

/** Telegram, Slack and Teams. */
export const resultEveryoneText = (mode: string): string => `${mode} for everyone`
export const resultListedText = (mode: string, count: number): string =>
  `${mode} for ${listedPeopleCount(count)}, Manual for everyone else`
export const resultClusterDefaultText = (mode: string): string =>
  `${mode} for anyone the cluster default allows (not shown here)`

/** Email: a sender raises their own chat by command. */
const EMAIL_EARLIER_RAISES = 'Earlier raises apply again.'
export const resultEmailText = (mode: string): string =>
  `Manual, until a sender raises their own chat by command (up to ${mode}). ${EMAIL_EARLIER_RAISES}`
export const resultEmailListedText = (mode: string, count: number): string =>
  `Manual, until one of ${listedPeopleCount(count)} raises their own chat by command (up to ${mode}). ${EMAIL_EARLIER_RAISES}`
export const resultEmailClusterDefaultText = (mode: string): string =>
  `Manual, until a sender the cluster default allows raises their own chat by command (up to ${mode}). ${EMAIL_EARLIER_RAISES}`

/** "1 listed person", "2 listed people". */
function listedPeopleCount(count: number): string {
  return count === 1 ? '1 listed person' : `${count} listed people`
}

/**
 * The Modes and channels card's "Listed people" (spec section 6.2): the error
 * for an entry with whitespace, or a Unicode format, separator, control or
 * default-ignorable character (`listedPeople.ts`), and the one for a repeated
 * entry. Either blocks Save for a list the admin changed.
 */
export const LISTED_ID_SPACES_ERROR = 'An ID cannot contain spaces or invisible characters.'
export const LISTED_ID_REPEAT_ERROR = 'This ID is listed twice.'

/**
 * The hint for an entry that does not look like the channel's ID form (spec
 * section 6.2). It does not block Save. Email takes "an": the spec's template
 * reads "a <...>" for all four.
 */
export const LISTED_ID_HINTS: Record<MessagingChannel, string> = {
  telegram: 'This does not look like a Telegram user ID. It is saved as typed.',
  slack: 'This does not look like a Slack member ID. It is saved as typed.',
  teams: 'This does not look like a Teams user ID. It is saved as typed.',
  email: 'This does not look like an email address. It is saved as typed.',
}

/**
 * Shown while the card is open in Edit, clean, and took values that differ
 * from what it showed and that did not come with a write of this tab (spec
 * section 6.9, card state; `ModesCardState.changedElsewhere`).
 */
export const CHANGED_ELSEWHERE_TEXT =
  'These settings were just changed elsewhere. The card shows the latest.'

/**
 * Shown while the card is open in Edit after a "Set to Manual now" run of
 * this tab moved its highest mode (spec section 6.3 B1, D5;
 * `ModesCardState.switchNotice`), for each way the run ended: it stored
 * Manual, or found it ("Already Manual"). It takes the place of
 * `CHANGED_ELSEWHERE_TEXT`, unless the run's stored Host brought a clean card
 * another writer's change, which keeps that text (B1 Ruling 37); the two never
 * show together.
 */
export const SWITCH_NOTICES: Readonly<Record<'saved' | 'already', string>> = {
  saved: 'Highest mode was set to Manual just now.',
  already: 'Highest mode is Manual.',
}

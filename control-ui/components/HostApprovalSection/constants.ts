import type { LooseningItem, LooseningRule } from '@/lib/approvalLoosening'
import { NATIVE_TOOLS } from '@/lib/approvalNativeTools'
import type { ApprovalToolsDraft, FirstSavePolicy, LooseningItemSubject } from './types'

/** Shown while the draft differs from the base. */
export const UNSAVED_CHANGES_TEXT = 'Unsaved changes'

/** The per-tool rows of an agent that has no approval settings of its own. */
export const CLUSTER_DEFAULT_TEXT = 'Set by the cluster default (not shown here).'

export const NO_OVERRIDES_TEXT =
  'No per-tool overrides configured. All tools use their built-in approval defaults.'

/**
 * What an explicit Required adds over the tool's own default. In
 * Auto, an admin's Required shows a card for every call of these tools
 * (`decideApproval`'s `admin_forced` cause), where their default lets
 * http_request run, sends shell commands to the model check, and runs a
 * git_read call that returns only names, ids and metadata.
 */
export const EXPLICIT_REQUIRED_NOTES: Readonly<Record<string, string>> = {
  shell_exec: 'Auto asks on every shell command',
  http_request: 'Auto asks on every HTTP request',
  git_read: 'Auto asks on every git_read call',
}

/** The first save on an agent with no approval settings of its own. */
export const FIRST_SAVE_DIALOG_TITLE = 'Give this agent its own approval settings'
export const FIRST_SAVE_DIALOG_DESCRIPTION =
  'This agent has no approval settings of its own. This save gives it its own, with the policy you choose here.'
/**
 * The first-save dialog's two warnings. With no approval config at all, or
 * the policy `cli_only`, mcp-host words a channel's tool and cron cards for
 * the CLI and its workflow cards for "the configured approval channel"; with
 * any other policy, both for the channel itself (stateMachine.ts
 * approvalNotificationBody).
 */
export const FIRST_SAVE_NOTES: readonly string[] = [
  'The cluster rules stop applying for this agent and may have been stricter than the values shown.',
  'Channel approval cards may change their wording: with "Nobody (Desktop only)", or with no approval settings anywhere, tool cards tell people to approve through the CLI, and workflow cards through the configured approval channel.',
]
/**
 * The policy's question, as the Approvals tab's section asks it: mcp-host
 * reads `defaultPolicy` to decide whose channel sessions may run above Manual
 * (approverPolicy.ts) and how to word a channel's approval card.
 */
export const FIRST_SAVE_POLICY_LABEL = 'Who can run above Manual from a channel'
/**
 * The per-tool first save offers two policies: "Only listed people" needs
 * listed people, which only the Modes and channels card adds. The card offers
 * all three.
 */
export const FIRST_SAVE_POLICY_OPTIONS: ReadonlyArray<{ value: FirstSavePolicy; label: string }> = [
  { value: 'channel_users', label: 'Everyone' },
  { value: 'cli_only', label: 'Nobody (Desktop only)' },
]

/**
 * Spec section 6.9 step 3: a save whose inheritance check found the block
 * that a write of this tab instance created while the save ran (the switch,
 * the card's first save or the per-tool first save). It shows in place of
 * `APPROVAL_CREATED_ELSEWHERE_MESSAGE`, and the draft is kept.
 */
export const BLOCK_CREATED_SAVE_AGAIN_TEXT =
  'This agent now has its own approval settings. Save again.'

/**
 * A save the write found looser than the admin confirmed (`reconfirm`),
 * when the loosening dialog cannot ask again: the section has unmounted, shows
 * another agent, or the save's edit session is no longer the open one. Nothing
 * was written. The section shows it on the same agent; the tab's root toast
 * can use it elsewhere.
 */
export const RECONFIRM_NOT_SENT_MESSAGE =
  "The save was not sent: this agent's approval settings changed while it was saving, so its changes need confirming again. Make the changes again and save."

/**
 * The lead of a 422 shown field by field (spec section 6.4 step 11). The
 * Modes and channels card and the tab's root toasts use it too (section 6.9
 * step 11).
 */
export const SAVE_REFUSED_TEXT = 'The save was refused:'

export const LOOSENING_DIALOG_TITLE = 'Confirm looser approval'
export const LOOSENING_DIALOG_DESCRIPTION =
  'This save loosens approval on this agent. Check each change before you save.'
export const LOOSENING_CONFIRM_LABEL = 'Save these changes'
export const LOOSENING_CANCEL_LABEL = 'Back to editing'

/** A loosening item's label when its path is the first save's policy. */
export const POLICY_ITEM_LABEL = 'Policy'

/** A custom row's tool has no known default here. */
const UNKNOWN_DEFAULT_TEXT =
  'As for every custom row, its default is not known here: calls may run without an approval card.'

/**
 * The same for a custom row named like an MCP server tool, in the words of
 * `CUSTOM_TOOL_HINT`: mcp-host decides an MCP server tool before it reads
 * overrides, and the section cannot tell whether the name is one.
 */
const MCP_NAME_UNKNOWN_DEFAULT_TEXT =
  'A row has no effect on an MCP server tool (names with __). If this names another tool, its default is not known here, as for every custom row: calls may run without an approval card.'

/** In Auto, what a tool's default does that its explicit Required did not. */
const DEFAULT_IN_AUTO_TEXT: Readonly<Record<string, string>> = {
  shell_exec:
    'Back to Default: in Auto, shell commands can run after a model check instead of asking every time.',
  http_request:
    'Back to Default: in Auto, HTTP requests run with no card instead of asking every time.',
  git_read:
    'Back to Default: in Auto, git_read calls that return only names, ids and metadata run with no card instead of asking every time.',
}

/**
 * What each loosening rule (lib/approvalLoosening) lets happen without a
 * person, as the loosening dialog and the rows' marks say it.
 */
export const LOOSENING_RULE_TEXT: Readonly<
  Record<LooseningRule, (subject: LooseningItemSubject) => string>
> = {
  tool_to_skip: () => 'Set to Skip: calls can run without an approval card.',
  required_to_default: () =>
    'Back to Default, which never asks: calls can run without an approval card.',
  explicit_required_to_default_above_manual: ({ name }) =>
    DEFAULT_IN_AUTO_TEXT[name] ??
    'Back to Default: in Auto, calls can run without an approval card.',
  conditional_default_change: ({ conditions }) =>
    conditions
      ? `Back to Default, which does not always ask. ${conditions}`
      : 'Back to Default, which does not always ask.',
  // Only custom rows fall under this rule, so a name with `__` here is no
  // native tool: mcp-host's MCP naming (`isMcpToolName`).
  custom_row_unknown_default: ({ name, removed }) =>
    `${removed ? 'Required removed.' : 'Set to Skip.'} ${
      name.includes('__') ? MCP_NAME_UNKNOWN_DEFAULT_TEXT : UNKNOWN_DEFAULT_TEXT
    }`,
  leader_required_removed: ({ name }) => {
    const leaders = NATIVE_TOOLS.find(tool => tool.name === name)?.follows ?? []
    const noneOf = leaders.length === 2 ? 'neither of them' : 'none of them'
    return `${name} asks whenever ${leaders.join(' or ')} is Required. This save leaves ${noneOf} Required, so ${name} calls can run without an approval card.`
  },
  // An open policy adds no approver check, so the channel switch decides,
  // and mcp-host words channel cards for the channel.
  policy_open_on_first_save: () =>
    "Everyone's sessions in a channel can run above Manual where that channel allows it, and approval cards in channels tell people to approve there. The cluster default this replaces may have been stricter.",
}

const TOOLS_PATH_PREFIX = 'tools.'

/** A loosening item's label: the tool's name, or "Policy" for the first save's policy. */
export function looseningItemLabel(item: LooseningItem): string {
  return item.path.startsWith(TOOLS_PATH_PREFIX)
    ? item.path.slice(TOOLS_PATH_PREFIX.length)
    : POLICY_ITEM_LABEL
}

/** A loosening item's text, for the draft that holds the change. */
export function looseningItemText(item: LooseningItem, draft: ApprovalToolsDraft): string {
  const name = looseningItemLabel(item)
  return LOOSENING_RULE_TEXT[item.rule]({
    name,
    removed: !Object.hasOwn(draft, name),
    conditions: NATIVE_TOOLS.find(tool => tool.name === name)?.conditional?.conditions,
  })
}

/**
 * The hint under "Tool name" when adding a row for a tool with none in the
 * list. mcp-host decides an MCP server tool before it reads overrides
 * (`mcpApprovalGateController.ts`), so a row for one never takes effect.
 */
export const CUSTOM_TOOL_HINT =
  'For a tool with no row above. A row here has no effect on MCP server tools (names with __).'

/**
 * Loosening items for an Approvals save.
 *
 * A change loosens when, after it, some tool call can happen without a person
 * where it needed one before. The per-tool save lists every item in a dialog,
 * and computes the items again at the write (`saveTools`, step 6).
 * `looseningItemsConfirmed` is that step's check: every item at the write must
 * be among the items the admin confirmed. `sameLooseningItems` compares two
 * lists as sets.
 *
 * The Approvals tab writes only `tools` and a first save's policy, so only
 * those rules are here. Rules for the ceiling, the channel switches, the
 * policy and the approvers come with the editors that write them.
 *
 * `__tests__/approvalLoosening.oracle.test.ts` pins the tool rules to
 * mcp-host's own answers (mcp-host/test/fixtures/wire/mcp-host-approval-asks.json).
 * The function misses no loosening. Over the tools mcp-host registers, it is
 * stricter than mcp-host only where `TOOL_LOOSENING_EXCEPTIONS` says why. It
 * does not see which tools a Host registers, so it also lists items for a
 * tool the Host lacks: git_read without a safe git (a follower item too),
 * desktop tools without a desktop. That is outside the exceptions, which the
 * oracle checks against the recorded registry, where those tools exist.
 *
 * A tool can follow another's Required (`TOOL_FOLLOWS`): git_read asks
 * whenever shell_exec or file_read is Required, as its own Required would make
 * it. The rules therefore read each tool's effective override, and a save that
 * removes the last such Required lists the follower on its own path
 * (`leader_required_removed`), even though the save does not edit it.
 */
import { NATIVE_TOOLS, type NativeToolMeta } from '@/components/HostApprovalSection/constants'
import { type EffectiveApproval, effectiveApproval } from './approvalEffective'
import { isPlainObject } from './unknownValue'

export const LOOSENING_RULES = [
  'tool_to_skip',
  'required_to_default',
  'explicit_required_to_default_above_manual',
  'conditional_default_change',
  'custom_row_unknown_default',
  'leader_required_removed',
  'policy_open_on_first_save',
] as const

export type LooseningRule = (typeof LOOSENING_RULES)[number]

export type LooseningItem = { path: string; rule: LooseningRule }

export type ToolLooseningException = {
  id: 'custom_row_unknown_default' | 'cron_manage_conditional_default' | 'unresolved_mcp_skip_row'
  reason: string
}

/**
 * Where the function may list an item that mcp-host's asks table does not
 * show as loosening. Each exception makes the function stricter, never laxer.
 * The oracle test requires every such item to fall under one of them, and
 * each of them to excuse at least one case.
 */
export const TOOL_LOOSENING_EXCEPTIONS: ReadonlyArray<ToolLooseningException> = [
  {
    id: 'custom_row_unknown_default',
    reason:
      'A custom row names a tool with no native row, so its default is unknown here. Removing a Required custom row and any change to Skip are items. ' +
      'mcp-host answers for one plain custom name, whose default never asks, so Default → Skip shows no loosening there; the real tool behind a row may ask by default. ' +
      "This also covers removing a Required row whose name contains `__` and does not resolve to a native tool: the loosening rules count it as removing a Required custom row, while mcp-host ignores an MCP name's override.",
  },
  {
    id: 'cron_manage_conditional_default',
    reason:
      "cron_manage's default is conditional: it asks unless the Host is stateless and forbids schedules, and this function does not receive those Host facts. " +
      'The conditional rule lists two changes on every Host, so the function is stricter wherever the Host facts make a change harmless. ' +
      '(1) Required → Default loosens only on a stateless Host that forbids schedules; wherever the default asks, including every Host that is not stateless, it changes nothing but is listed. ' +
      '(2) Default → Skip changes nothing on a stateless Host that forbids schedules, where the default never asks, but is listed. ' +
      'On a stateless Host, this exception includes cron_manage set to Required, whose move back to Default is case (1).',
  },
  {
    id: 'unresolved_mcp_skip_row',
    reason:
      'A row whose name contains `__` and does not resolve to a native tool never takes effect: the gate asks for an MCP name before it reads overrides (mcpApprovalGateController.ts:169-178). ' +
      'The function still lists a change to Skip on such a row, as for any custom row, because the section cannot tell whether the name resolves on this Host.',
  },
]

/**
 * In auto, an explicit Required gives these tools the `admin_forced` cause and
 * a card, while their default gives `ordinary`: http_request runs, shell goes
 * to the judge, and a git_read call that returns only names, ids and metadata
 * runs (decideApproval.ts, cells A2, A3 and A9). Other Required tools ask
 * either way.
 */
const EXPLICIT_REQUIRED_ASKS_IN_AUTO: ReadonlySet<string> = new Set([
  'shell_exec',
  'http_request',
  'git_read',
])

/**
 * Each tool, by name, and the tools whose Required override it follows: the
 * `follows` of its native row, mcp-host's `approvalAlso`
 * (nativeApprovalCause.ts). A `true` on one of them gives the follower
 * exactly the answers of its own `true`; a `false` or no override changes
 * nothing. The oracle pins this map to the producer fixture's `follows`.
 * json_transform follows file_read only for a call with a file, and has no
 * entry: file_read Required → Default is an item on every Host anyway.
 */
export const TOOL_FOLLOWS: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  NATIVE_TOOLS.flatMap(tool => (tool.follows ? [[tool.name, tool.follows]] : []))
)

const NATIVE_BY_NAME: ReadonlyMap<string, NativeToolMeta> = new Map(
  NATIVE_TOOLS.map(tool => [tool.name, tool])
)

type Override = 'required' | 'default' | 'skip'

/** Whether a tool `name` follows is Required (a stored `true`) in these overrides. */
function leaderRequired(overrides: Map<string, unknown>, name: string): boolean {
  return (TOOL_FOLLOWS[name] ?? []).some(leader => overrides.get(leader) === true)
}

/**
 * A tool's override as its gate reads it: Required when a tool it follows is
 * Required, else its own.
 */
function effectiveOverride(
  overrides: Map<string, unknown>,
  name: string,
  side: 'before' | 'after'
): Override {
  return leaderRequired(overrides, name) ? 'required' : readOverride(overrides.get(name), side)
}

/**
 * A block's stored overrides by tool name. null and undefined values read as
 * absent, as the gate's `override ?? default` does. An absent block (an
 * inheriting Host, so the first save) or an absent `tools` has none: the code
 * defaults. A `tools` that is not an object is outside the CRD
 * schema, and it also reads as the code defaults. The gate reads an override
 * only through `Object.hasOwn(tools, toolName)` (mcpApprovalGateController.ts:196),
 * which finds no tool's override in such a value.
 */
function storedOverrides(block: unknown): Map<string, unknown> {
  const overrides = new Map<string, unknown>()
  if (!isPlainObject(block) || !isPlainObject(block.tools)) return overrides
  for (const [name, value] of Object.entries(block.tools)) {
    if (value !== null && value !== undefined) overrides.set(name, value)
  }
  return overrides
}

/** A stored value read on one side of the change. */
function readOverride(value: unknown, side: 'before' | 'after'): Override {
  if (value === undefined) return 'default'
  if (value === true) return 'required'
  if (value === false) return 'skip'
  // Outside the CRD schema, which types the values as boolean. The gate reads
  // a truthy value as asking and a falsy one as not. Take the side that can
  // only over-report: asking before the change, not asking after it.
  return side === 'before' ? 'required' : 'skip'
}

/** The rule one tool's change falls under, or null when it loosens nothing. */
function toolRule(
  name: string,
  from: Override,
  to: Override,
  ceiling: EffectiveApproval['modeCeiling']
): LooseningRule | null {
  if (from === to) return null
  const native = NATIVE_BY_NAME.get(name)
  if (native === undefined) {
    // A custom row, clerum__tool_call included: its default is unknown.
    return from === 'required' || to === 'skip' ? 'custom_row_unknown_default' : null
  }
  const asksByDefault = native.codeDefault === 'required' || native.conditional !== undefined
  if (to === 'skip') {
    // A change toward Skip loosens only on a tool that can ask before the
    // change: an explicit Required, or a default that asks. A tool that never
    // asks by default runs without a card both before and after a Default →
    // Skip change, and a dialog for a change that does nothing trains admins
    // to click through.
    return from === 'required' || asksByDefault ? 'tool_to_skip' : null
  }
  // Toward Required, or Skip → Default, never loosens.
  if (from !== 'required' || to !== 'default') return null
  if (native.conditional !== undefined) return 'conditional_default_change'
  if (!asksByDefault) return 'required_to_default'
  // Under an Auto or Allow all ceiling a chat can run in Auto, where an
  // explicit Required on these tools always asks and their default need not:
  // http_request runs, and a shell command goes to the judge, which may ask.
  // Under a Manual ceiling both ask.
  if (EXPLICIT_REQUIRED_ASKS_IN_AUTO.has(name) && ceiling !== 'manual') {
    return 'explicit_required_to_default_above_manual'
  }
  return null
}

/**
 * The loosening items of a save, at most one per path, in path order.
 *
 * - `before` is the stored block the save is built on: `undefined` for an
 *   inheriting Host, which reads as the code defaults.
 * - `after` is the block the save writes.
 * - `ceiling` is the ceiling Desktop chats run under at the write: the stored
 *   one, or allow_all when none is stored. A per-tool save never changes it.
 * - `firstSave` adds the first save's policy rule. The save protocol keeps it
 *   aligned with `before === undefined`: its inheritance check stops a save
 *   whose block appeared or disappeared since the section's base
 *   (`saveTools`, step 3). The function does not check the pair.
 *
 * Paths are independent except where a tool follows another's Required
 * (`TOOL_FOLLOWS`). Each tool is judged on its effective override: a
 * follower whose own override the save changes keeps its own rule, and one
 * whose own override is unchanged gets `leader_required_removed` when the
 * save removes the Required it followed. Without followers involved, the items
 * of a multi-path save are the union of its single-path items.
 *
 * One cross-tool effect is registration, not asking:
 * - On a Host with a GFS download store, `tools.shell_exec: false` unregisters
 *   `clerum__gfs_download`. That tightens: a call that cannot happen neither
 *   asks nor runs.
 * - shell_exec Skip → Default registers the never-asking download tool again.
 *   Loosening is defined over calls that can happen both before and after a
 *   change, so that is outside it.
 * A shell_exec change is therefore never an item for `clerum__gfs_download`.
 */
export function looseningItems(input: {
  before: Record<string, unknown> | undefined
  after: Record<string, unknown>
  ceiling: 'manual' | 'auto' | 'allow_all'
  firstSave: boolean
}): LooseningItem[] {
  const before = storedOverrides(input.before)
  const after = storedOverrides(input.after)
  const items: LooseningItem[] = []
  for (const name of new Set([...before.keys(), ...after.keys(), ...Object.keys(TOOL_FOLLOWS)])) {
    const was = before.get(name)
    const is = after.get(name)
    const from = effectiveOverride(before, name, 'before')
    const to = effectiveOverride(after, name, 'after')
    // Unchanged, A→B→A included (decision 13).
    if (Object.is(was, is)) {
      // A follower the save leaves alone loosens when the Required it followed goes.
      const followed = leaderRequired(before, name) && !leaderRequired(after, name)
      if (followed && toolRule(name, 'required', to, input.ceiling) !== null) {
        items.push({ path: `tools.${name}`, rule: 'leader_required_removed' })
      }
      continue
    }
    const rule = toolRule(name, from, to, input.ceiling)
    if (rule !== null) items.push({ path: `tools.${name}`, rule })
  }
  // The open policy counts on a first save even though it is the code default:
  // the cluster default it replaces may have been stricter.
  if (input.firstSave && effectiveApproval(input.after).policy === 'open') {
    items.push({ path: 'defaultPolicy', rule: 'policy_open_on_first_save' })
  }
  return items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/** An item's identity: its path and rule. */
function itemKey(item: LooseningItem): string {
  return JSON.stringify([item.path, item.rule])
}

/**
 * Whether every item at the write is among the items the admin confirmed
 * (`saveTools`, step 6). A confirmed item that is gone by the write does not count
 * against it.
 */
export function looseningItemsConfirmed(
  confirmed: LooseningItem[],
  atWrite: LooseningItem[]
): boolean {
  const keys = new Set(confirmed.map(itemKey))
  return atWrite.every(item => keys.has(itemKey(item)))
}

/** Whether two item lists hold the same items, by path and rule, in any order. */
export function sameLooseningItems(a: LooseningItem[], b: LooseningItem[]): boolean {
  const left = new Set(a.map(itemKey))
  const right = new Set(b.map(itemKey))
  return left.size === right.size && [...left].every(key => right.has(key))
}

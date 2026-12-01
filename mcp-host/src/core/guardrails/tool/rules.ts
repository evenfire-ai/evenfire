/**
 * Permission-rule engine (spec §6.1) — the tool lane's declarative contributors.
 *
 * Matches a resolved tool call on provenance + typed argument predicates and
 * produces `allow`/`ask`/`deny` contributions. All matching rules contribute;
 * array order is NEVER security precedence (the engine aggregates, spec §3).
 * Unmatched default: non-empty rules → `ask`; absent → `no_decision` (spec §3).
 *
 * NOTE (spec §6.1): an `allow` is an affirmative grant over the WHOLE call — a
 * rule that pins only some arguments still permits arbitrary values in the rest.
 */
import { posix as pathPosix } from 'path'
import type { FileReads } from '../../interfaces'
import type { GuardrailRule } from '../config'
import type { Contributor } from '../types'
import { type ArgumentPredicate, evaluatePredicate, isUnder } from './predicates'
import type { ToolIdentity } from './provenance'

const DEFAULT_MAX_RULES = 100
const MAX_WILDCARD_LEN = 256

/** A rule set compiled + validated at admission (spec §5 limits, §6.1 predicates). */
export interface CompiledRules {
  readonly rules: readonly GuardrailRule[]
  readonly hasRules: boolean
}

/**
 * Compile + validate the raw rules. Malformed input fails closed at admission
 * (spec §3): this throws, and the caller must reject the config rather than run
 * a partially-valid rule set (spec §5: a malformed policy never replaces the
 * last valid one).
 */
export function compileRules(
  rules: readonly GuardrailRule[] | undefined,
  maxRules = DEFAULT_MAX_RULES
): CompiledRules {
  const list = rules ?? []
  if (list.length > maxRules)
    throw new Error(`too many guardrail rules: ${list.length} > ${maxRules}`)
  const ids = new Set<string>()
  for (const r of list) {
    if (!r.id) throw new Error('guardrail rule missing id')
    if (ids.has(r.id)) throw new Error(`duplicate guardrail rule id: ${r.id}`)
    ids.add(r.id)
    if (r.action !== 'allow' && r.action !== 'ask' && r.action !== 'deny') {
      throw new Error(`invalid rule action for ${r.id}: ${String(r.action)}`)
    }
    if (!r.match?.tool?.provenance) throw new Error(`rule ${r.id} missing match.tool.provenance`)
    if (r.match.tool.provenance !== 'native' && r.match.tool.provenance !== 'mcp') {
      throw new Error(`rule ${r.id} invalid provenance: ${r.match.tool.provenance}`)
    }
    for (const a of r.match.arguments ?? []) validateArgumentShape(r.id, a)
  }
  return { rules: list, hasRules: list.length > 0 }
}

function validateArgumentShape(
  ruleId: string,
  a: NonNullable<GuardrailRule['match']['arguments']>[number]
): void {
  if (!a || typeof a !== 'object')
    throw new Error(`rule ${ruleId} has a malformed argument predicate`)
  if (!['path', 'url', 'command', 'json'].includes(a.type)) {
    throw new Error(`rule ${ruleId} invalid predicate type: ${a.type}`)
  }
  if (typeof a.pointer !== 'string' || (a.pointer !== '' && !a.pointer.startsWith('/'))) {
    throw new Error(`rule ${ruleId} invalid JSON Pointer: ${String(a.pointer)}`)
  }
  if (typeof a.op !== 'string' || !a.op) throw new Error(`rule ${ruleId} missing predicate op`)
}

/** Anchored wildcard match: only `*` (any run) and `?` (one char) — no regex (spec §6.1). */
function matchWildcard(pattern: string, value: string): boolean {
  if (pattern.length > MAX_WILDCARD_LEN) return false
  if (!pattern.includes('*') && !pattern.includes('?')) return pattern === value
  const re = new RegExp(
    '^' +
      pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&') // escape regex metachars (keep * and ?)
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.') +
      '$'
  )
  return re.test(value)
}

/** Does a rule's tool matcher apply to this resolved identity? */
function toolMatches(rule: GuardrailRule, identity: ToolIdentity): boolean {
  const m = rule.match.tool
  if (m.provenance !== identity.provenance) return false
  if (m.server !== undefined && !matchWildcard(m.server, identity.server ?? '')) return false
  if (m.name !== undefined && !matchWildcard(m.name, identity.name)) return false
  return true
}

/**
 * Evaluate the compiled rules against a resolved call, returning one `pre`
 * `host_rule` contributor per matching rule. All predicates on a rule must match
 * (AND). A predicate that throws (malformed) propagates → the boundary
 * fail-closes.
 */
export function evaluateRules(
  compiled: CompiledRules,
  identity: ToolIdentity,
  args: Record<string, unknown>
): Array<Contributor<Record<string, unknown>, string>> {
  const out: Array<Contributor<Record<string, unknown>, string>> = []
  for (const rule of compiled.rules) {
    if (!toolMatches(rule, identity)) continue
    const predicates = (rule.match.arguments ?? []) as ArgumentPredicate[]
    const allMatch = predicates.every(p => evaluatePredicate(args, p))
    if (!allMatch) continue
    out.push(ruleContribution(rule))
  }
  return out
}

function ruleContribution(rule: GuardrailRule): Contributor<Record<string, unknown>, string> {
  return {
    phase: 'pre',
    source: 'host_rule',
    sourceId: rule.id,
    decision: rule.action,
    reasonCode: rule.reasonCode ?? `rule:${rule.id}`,
  }
}

const FILE_READ_IDENTITY: ToolIdentity = { provenance: 'native', name: 'file_read' }
const FILE_READ_PATH_POINTER = '/path'

/** The unmatched default `file_read {path}` gets from a non-empty rule set. */
const UNMATCHED_FILE_READ: Contributor<Record<string, unknown>, string> = {
  phase: 'pre',
  source: 'current',
  sourceId: 'unmatched',
  decision: 'ask',
  reasonCode: 'unmatched_ask',
}

/**
 * The predicates that read the path: at `/path`, or on the whole arguments
 * (pointer `''`), which for `file_read` are `{path}`.
 */
function pathPredicates(rule: GuardrailRule): ArgumentPredicate[] {
  return ((rule.match.arguments ?? []) as ArgumentPredicate[]).filter(
    p => p.pointer === FILE_READ_PATH_POINTER || p.pointer === ''
  )
}

function isStrictFileReadRule(rule: GuardrailRule): boolean {
  return (rule.action === 'ask' || rule.action === 'deny') && toolMatches(rule, FILE_READ_IDENTITY)
}

/** The `path` of a whole-arguments value `{path}`, as an `equals` / `one_of` value. */
function pathOf(v: unknown): unknown {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>).path
    : undefined
}

/** A path string that starts with a URL scheme, such as `c:/x/y`, parses as a URL. */
const URL_SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:/

/**
 * Whether a predicate that reads the path can match some path strictly inside
 * `base`, which `file_read {path: base}` alone does not test. `outside` and
 * `exists` need no clause: when they match a path inside `base`, they match
 * `base` itself.
 *
 * Shapes that never match a path string count for no directory: on the whole
 * arguments `{path}`, anything other than an `equals` / `one_of` value naming
 * the path (`contains`, `path`, `url` and `command` evaluate an object); on
 * `/path`, a `command` predicate, and a json value that is not a string.
 */
function canMatchInside(p: ArgumentPredicate, base: string): boolean {
  const inside = (v: unknown): boolean => typeof v === 'string' && isUnder(v, base)
  if (p.pointer === '') {
    if (p.type === 'json' && p.op === 'equals') return inside(pathOf(p.value))
    if (p.type === 'json' && p.op === 'one_of') {
      return Array.isArray(p.value) && p.value.some(v => inside(pathOf(v)))
    }
    return false
  }
  if (p.type === 'path') return (p.op === 'equals' || p.op === 'under') && inside(p.value)
  // A file inside `base` parses as a URL only when `base` starts with a scheme
  // (`c:/x/y`, while `c:` itself has an empty pathname).
  if (p.type === 'url') return URL_SCHEME_PREFIX.test(pathPosix.normalize(base))
  if (p.type !== 'json') return false
  if (p.op === 'equals') return inside(p.value)
  if (p.op === 'one_of') return Array.isArray(p.value) && p.value.some(inside)
  // A substring may occur in any path below `base`.
  return p.op === 'contains' && typeof p.value === 'string'
}

/**
 * Whether a predicate that reads the path can match `file_read {path}` for
 * some workspace path. The shapes `canMatchInside` rules out for every
 * directory are ruled out here too. A `url` predicate stays: a workspace
 * directory named `c:` holds files that parse as URLs. An op this function
 * does not know stays, so a malformed rule is not dropped.
 */
function canMatchSomePath(p: ArgumentPredicate): boolean {
  if (p.pointer === '') {
    if (p.type !== 'json') return false
    if (p.op === 'equals') return typeof pathOf(p.value) === 'string'
    if (p.op === 'one_of') {
      return Array.isArray(p.value) && p.value.some(v => typeof pathOf(v) === 'string')
    }
    return p.op !== 'contains'
  }
  if (p.type === 'command') return false
  if (p.type !== 'json') return true
  if (p.op === 'equals' || p.op === 'contains') return typeof p.value === 'string'
  if (p.op === 'one_of') return Array.isArray(p.value) && p.value.some(v => typeof v === 'string')
  return true
}

/**
 * Whether `path` names the workspace root. Path predicates are lexical, so no
 * workspace path is "under" `.`: a subtree there is the whole workspace.
 */
function isWorkspaceRoot(path: string): boolean {
  const normalized = pathPosix.normalize(path)
  return normalized === '.' || normalized === './'
}

/**
 * Whether `rule` matches `file_read {path}` for every file under `base`, or
 * for every workspace file when `base` is undefined. Only shapes that provably
 * hold count, so any other rule leaves room for a file no rule matches.
 */
function matchesEveryFile(rule: GuardrailRule, base: string | undefined): boolean {
  if (!toolMatches(rule, FILE_READ_IDENTITY)) return false
  return ((rule.match.arguments ?? []) as ArgumentPredicate[]).every(p => {
    if (p.pointer !== FILE_READ_PATH_POINTER) {
      // The whole arguments, or a part of the path, depend on the path.
      if (p.pointer === '' || p.pointer.startsWith(`${FILE_READ_PATH_POINTER}/`)) return false
      return evaluatePredicate({ path: base ?? '.' }, p)
    }
    if (p.type === 'json') return p.op === 'exists'
    if (p.type !== 'path' || base === undefined || typeof p.value !== 'string') return false
    if (p.op === 'under') return isUnder(base, p.value)
    // Disjoint trees: no file under `base` is under the value.
    if (p.op === 'outside') return !isUnder(base, p.value) && !isUnder(p.value, base)
    return false
  })
}

/**
 * What the Host's `file_read` rules give each read a native tool declares
 * (`Tool.fileReads`). A read the tool does not declare is not covered.
 *
 * - Each declared path P gets `file_read {path: P}`'s contributions, allow rules
 *   included, or the unmatched default when none matches.
 * - With `subtrees`, P may be a directory whose whole subtree the tool reads,
 *   so every ask/deny `file_read` rule naming a path inside P also contributes,
 *   and the unmatched default too unless one rule matches every file in P. A
 *   subtree at the workspace root is read as the whole workspace.
 * - A whole-workspace read takes every ask/deny `file_read` rule with a
 *   predicate on the path (`/path`, or the whole arguments `''`) that can match
 *   some path string, whatever its value: some file in the workspace may match
 *   it. It also takes every rule it can prove matches every file, and the
 *   unmatched default when there is none.
 *
 * Hooks are not consulted: they see the real tool call under its own name, so
 * a hook's `file_read` policy does not reach these reads. Empty when the Host
 * has no rules.
 */
export function evaluateDerivedFileReads(
  compiled: CompiledRules,
  reads: FileReads
): Array<Contributor<Record<string, unknown>, string>> {
  if (!compiled.hasRules) return []
  const out: Array<Contributor<Record<string, unknown>, string>> = []
  let wholeWorkspace = reads.wholeWorkspace === true
  for (const path of reads.paths) {
    const direct = evaluateRules(compiled, FILE_READ_IDENTITY, { path })
    out.push(...(direct.length > 0 ? direct : [UNMATCHED_FILE_READ]))
    if (!reads.subtrees) continue
    if (isWorkspaceRoot(path)) {
      wholeWorkspace = true
      continue
    }
    for (const rule of compiled.rules) {
      if (!isStrictFileReadRule(rule)) continue
      if (pathPredicates(rule).some(p => canMatchInside(p, path))) out.push(ruleContribution(rule))
    }
    if (!compiled.rules.some(rule => matchesEveryFile(rule, path))) out.push(UNMATCHED_FILE_READ)
  }
  if (wholeWorkspace) {
    let everyFileMatched = false
    for (const rule of compiled.rules) {
      const everyFile = matchesEveryFile(rule, undefined)
      everyFileMatched ||= everyFile
      if (
        everyFile ||
        (isStrictFileReadRule(rule) && pathPredicates(rule).some(canMatchSomePath))
      ) {
        out.push(ruleContribution(rule))
      }
    }
    if (!everyFileMatched) out.push(UNMATCHED_FILE_READ)
  }
  return out
}

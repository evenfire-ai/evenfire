/**
 * Tool-lane adapter (spec §6) — specializes the guardrail engine over tool
 * execution.
 *
 * `Input` = resolved-tool arguments; `Identity` = the real tool after
 * dynamic-bridge resolution (spec §6). Unlike the LLM lane (which uses the
 * wrap-around `guard(execute)`), the tool-use loop owns execution + suspension,
 * so this exposes a decision-only `decide()`; the loop acts on the decision
 * (deny → bounded error, ask → suspension, allow/no_decision → existing path).
 */
import type { FileReads } from '../../interfaces'
import { type CoreBoundaryDeps, evaluateBoundary } from '../boundary'
import type { GuardrailsConfig } from '../config'
import { aggregateDecision, pickPresentation } from '../decision'
import { type FetchLike, createHookFetcher } from '../hooks/hookFetcher'
import { RemoteToolHook, type ToolResultView } from '../hooks/remoteToolHook'
import type { HookDescriptor } from '../hooks/types'
import type { Contributor, ContributorSource, Decision } from '../types'
import type { ToolIdentity } from './provenance'
import { compileRules, evaluateDerivedFileReads, evaluateRules } from './rules'

export interface ToolLaneGuardrailDeps {
  getAuthToken?: () => string
  fetchImpl?: FetchLike
  /** Per-call hook deadline (§5 `limits.maxHookTimeoutMs`). Default in `createHookFetcher`. */
  timeoutMs?: number
}

/**
 * Build the tool-lane installed hooks (spec §6.2), ordered by `order`, split by
 * lifecycle point: `pre` (`PreToolUse` gate) and `post` (`PostToolUse` redaction).
 * A hook may subscribe to both.
 */
function buildToolLaneHooks(
  descriptors: HookDescriptor[] | undefined,
  deps: ToolLaneGuardrailDeps
): { pre: RemoteToolHook[]; post: RemoteToolHook[] } {
  const ordered = (descriptors ?? []).slice().sort((a, b) => a.order - b.order)
  const pre: RemoteToolHook[] = []
  const post: RemoteToolHook[] = []
  for (const d of ordered) {
    const hook = new RemoteToolHook(
      d,
      createHookFetcher({
        getAuthToken: deps.getAuthToken ?? (() => ''),
        fetchImpl: deps.fetchImpl,
        timeoutMs: deps.timeoutMs,
      })
    )
    if (d.lifecyclePoints.includes('pre_tool_use')) pre.push(hook)
    if (d.lifecyclePoints.includes('post_tool_use')) post.push(hook)
  }
  return { pre, post }
}

export type ToolLaneInput = Record<string, unknown>
export type ToolLaneResult = string

export interface ToolGuardrailDecision {
  decision: Decision
  reasonCode: string
  /** Arguments after any honored rewrites (spec §4.1). Phase 1 rules never rewrite. */
  effectiveInput: ToolLaneInput
  source: string
}

/** The tool-lane guardrail the loop consults before executing a tool. */
export interface ToolLaneGuardrail {
  decide(identity: ToolIdentity, input: ToolLaneInput): Promise<ToolGuardrailDecision>
  /**
   * The rule decision `file_read` would get for the files another native tool
   * call reads (`Tool.fileReads`). Synchronous, rules only: hooks are not called.
   * `source` is the source of the contribution whose reason is shown: `current`
   * for the unmatched default, as `file_read` itself reports it. `undefined`
   * when the Host has no rules.
   */
  derivedFileReadDecision(
    reads: FileReads
  ): { decision: Decision; reasonCode: string; source: ContributorSource } | undefined
  /**
   * PostToolUse redaction (spec §6.2 / §10 #3): transform the model-visible tool
   * result through the installed `post_tool_use` hooks, in order. Optional — a
   * guardrail with no post hooks omits it (the loop then leaves the result
   * untouched). Never denies/asks; a fail-closed redactor that's unavailable
   * withholds the content (§8.6).
   */
  transformResult?(
    identity: ToolIdentity,
    input: ToolLaneInput,
    result: ToolResultView
  ): Promise<ToolResultView>
}

/**
 * Build the tool-lane guardrail from the Host guardrails config. Returns
 * `undefined` when no rules are configured — the loop then behaves exactly as
 * today (no-config compatibility, spec §5).
 *
 * Compilation throws on a malformed rule set (spec §3/§5); the caller must
 * reject the config rather than run a partially-valid set.
 *
 * TODO(phase1): add the doom-loop guard (§6.4) as a `pre` contributor once the
 * gate is wired with per-task state.
 */
export function buildToolLaneGuardrail(
  config: GuardrailsConfig | undefined,
  hookDeps: ToolLaneGuardrailDeps = {}
): ToolLaneGuardrail | undefined {
  const compiled = compileRules(config?.rules, config?.limits?.maxRules)
  // The admin deadline applies to tool-lane hooks too; an explicit hookDeps value
  // (tests) still wins. NOTE: the per-point byte caps are deliberately NOT wired
  // here — that is a separate gap from the one this fixes.
  const hooks = buildToolLaneHooks(config?.hookDescriptors, {
    ...hookDeps,
    timeoutMs: hookDeps.timeoutMs ?? config?.limits?.maxHookTimeoutMs,
  })
  if (!compiled.hasRules && hooks.pre.length === 0 && hooks.post.length === 0) return undefined

  const deps: CoreBoundaryDeps<ToolLaneInput, ToolLaneResult, ToolIdentity> = {
    lane: 'tool',
    hasRules: compiled.hasRules, // unmatched default keys on RULES; a hook returning null is just no opinion.
    contributors: {
      async pre(input, identity) {
        const ruleContribs = evaluateRules(compiled, identity, input)
        const hookContribs = (
          await Promise.all(hooks.pre.map(h => h.preToolUse(identity, input)))
        ).filter((c): c is Contributor<ToolLaneInput, ToolLaneResult> => c !== null)
        return [...ruleContribs, ...hookContribs]
      },
      async post() {
        return [] // PostToolUse redaction is applied via `transformResult`, not the decision boundary.
      },
    },
  }

  const guardrail: ToolLaneGuardrail = {
    async decide(identity, input) {
      const e = await evaluateBoundary(deps, identity, input)
      return {
        decision: e.decision,
        reasonCode: e.reasonCode,
        effectiveInput: e.effectiveInput,
        source: e.source,
      }
    },
    derivedFileReadDecision(reads) {
      const contributions = evaluateDerivedFileReads(compiled, reads)
      if (contributions.length === 0) return undefined
      const decision = aggregateDecision(contributions)
      const shown = pickPresentation(contributions, decision)
      if (shown === undefined) throw new Error('derived file_read decision has no reason')
      return { decision, reasonCode: shown.reasonCode, source: shown.source }
    },
  }

  // Only expose `transformResult` when there are post hooks — a guardrail with none
  // leaves the loop's post-execution path byte-identical to today.
  if (hooks.post.length > 0) {
    guardrail.transformResult = async (identity, input, result) => {
      let current = result
      for (const hook of hooks.post) {
        const redacted = await hook.postToolUse(identity, input, current)
        if (redacted) current = redacted
      }
      return current
    }
  }
  return guardrail
}
